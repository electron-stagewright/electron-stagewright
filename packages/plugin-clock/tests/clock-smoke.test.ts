/**
 * Real-Electron clock smoke (ADR-017) — drives the actual Playwright transport clock seam
 * (`page.clock`) end to end: install a fake clock, freeze it at a known instant, read it back from the
 * page (proving Date.now() is frozen), then arm a 60s timer and advance the clock to fire it
 * deterministically (proving timers fire on demand, not on real wall-clock time). A second case checks
 * that Stagewright's own waits still end while the page clock is frozen.
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1` (with `electron` + `playwright` installed). Skipped by
 * default so `pnpm test` stays fast and headless-CI-safe. Clock control needs no eval opt-in — it rides
 * the transport seam; the second case opts in only to read the clock user code sees.
 *
 * @module
 */

import { rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createServer } from '@electron-stagewright/core'
import { afterAll, describe, expect, it } from 'vite-plus/test'

import clockPlugin from '../src/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'clock-app',
  'main.js',
)
/** A fixed instant the smoke freezes to and asserts (epoch ms). */
const FROZEN_MS = 1_700_000_000_000
/** Hang cap per call, far above every budget the frozen-clock case passes. */
const HANG_CAP_MS = 15_000

type Server = Awaited<ReturnType<typeof createServer>>

const closers: Array<() => Promise<void>> = []
afterAll(async () => {
  await Promise.all(closers.splice(0).map((c) => c().catch(() => undefined)))
})

interface Envelope {
  readonly ok: boolean
  readonly [key: string]: unknown
}

/** Find one element by role + accessible-name substring and return its ref. */
async function findRef(
  server: Server,
  sessionId: string,
  role: string,
  name: string,
): Promise<number> {
  const found = (await server.dispatcher.dispatch('electron_find', {
    sessionId,
    role,
    name_contains: name,
  })) as { matches?: ReadonlyArray<{ ref?: number | null }> }
  const ref = found.matches?.[0]?.ref
  if (ref == null) throw new Error(`could not find ${role} "${name}"`)
  return ref
}

describe('clock plugin smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'freezes Date.now() and fires a deferred timer by advancing the clock',
    async () => {
      const server = await createServer({ plugins: [clockPlugin] })
      closers.push(() => server.close())

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      expect(launched.ok).toBe(true)
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      // Install + freeze the clock at a known instant.
      expect(
        await server.dispatcher.dispatch('clock_control', { sessionId, action: 'install' }),
      ).toMatchObject({
        ok: true,
        installed: true,
      })
      expect(
        await server.dispatcher.dispatch('clock_control', {
          sessionId,
          action: 'set_fixed',
          time: FROZEN_MS,
        }),
      ).toMatchObject({ ok: true })

      // Read the (now frozen) clock from the page and assert Date.now() is pinned.
      const readRef = await findRef(server, sessionId, 'button', 'Read clock')
      expect(
        (
          (await server.dispatcher.dispatch('electron_click', {
            sessionId,
            ref: readRef,
          })) as Envelope
        ).ok,
      ).toBe(true)
      const now = (await server.dispatcher.dispatch('electron_get_text', {
        sessionId,
        selector: '#now',
      })) as Envelope
      expect(String(now['text'])).toContain(String(FROZEN_MS))

      // Arm a 60s timer (under the fake clock), then fire it by advancing — no real waiting.
      const startRef = await findRef(server, sessionId, 'button', 'Start timer')
      await server.dispatcher.dispatch('electron_click', { sessionId, ref: startRef })
      expect(
        await server.dispatcher.dispatch('clock_advance', { sessionId, ms: 60_000 }),
      ).toMatchObject({ ok: true, advancedMs: 60_000 })
      const fired = (await server.dispatcher.dispatch('electron_get_text', {
        sessionId,
        selector: '#fired',
      })) as Envelope
      expect(String(fired['text'])).toContain('FIRED')

      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'keeps Stagewright waits ending on real time while the page clock is frozen',
    async () => {
      const server = await createServer({
        plugins: [clockPlugin],
        toolProfile: 'full',
        allowEval: true,
      })
      closers.push(() => server.close())
      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
      })) as { session_id?: string; _meta?: { session_id?: string } }
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      const call = async (tool: string, args: Record<string, unknown>): Promise<Envelope> => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const hung = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${tool} hung: ${JSON.stringify(args)}`)),
            HANG_CAP_MS,
          )
        })
        try {
          const result = server.dispatcher.dispatch(tool, { sessionId, ...args })
          return (await Promise.race([result, hung])) as Envelope
        } finally {
          clearTimeout(timer)
        }
      }
      const appClock = async (): Promise<unknown> =>
        (await call('electron_eval_renderer', { code: 'return Date.now()' }))['result']

      expect(await call('clock_control', { action: 'install' })).toMatchObject({ ok: true })
      // Playwright refuses to pause at an instant the clock has already passed.
      for (const [action, time] of [
        ['set_fixed', FROZEN_MS],
        ['pause', FROZEN_MS + 86_400_000],
      ] as const) {
        expect(await call('clock_control', { action, time })).toMatchObject({ ok: true })
        expect(await appClock()).toBe(time)

        const ready = { ok: true, renderer_ready: true }
        expect(await call('electron_reload', {})).toMatchObject(ready)
        expect(await appClock()).toBe(time)
        expect(await call('electron_navigate', { path: `?q=${action}` })).toMatchObject(ready)

        const timedOut = { ok: false, code: 'WAIT_TIMEOUT' }
        const miss = { selector: '#nope', timeoutMs: 500 }
        expect(
          await call('electron_reload', { waitForSelector: '#nope', readyTimeoutMs: 1000 }),
        ).toMatchObject(timedOut)
        expect(await call('electron_wait_for_selector', miss)).toMatchObject(timedOut)
        expect(
          await call('electron_wait_for_event', { eventName: 'never', timeoutMs: 500 }),
        ).toMatchObject(timedOut)
        expect(
          await call('electron_expect_text', {
            selector: '#now',
            contains: 'never',
            timeoutMs: 500,
          }),
        ).toMatchObject({ ok: false, code: 'EXPECTATION_FAILED' })
        expect(await call('electron_scroll', miss)).toMatchObject({
          ok: false,
          code: 'SELECTOR_NO_MATCH',
        })
        const shot = await call('electron_screenshot', {})
        expect(shot).toMatchObject({ ok: true })
        await rm(String(shot['path']), { force: true })
        // The editor paints on page frames, so its text cannot show until the clock moves.
        const unverified = { ok: true, effect_verified: false }
        const typing = { selector: '#editor', text: 'x' }
        expect(await call('electron_type_into_editor', typing)).toMatchObject(unverified)
        expect(await call('electron_keyboard_type', typing)).toMatchObject(unverified)
        expect(await call('electron_type_into_editor', { ...typing, verify: true })).toMatchObject(
          unverified,
        )
        expect(await call('electron_keyboard_type', { ...typing, verify: true })).toMatchObject(
          unverified,
        )
        expect(await call('clock_advance', { ms: 100 })).toMatchObject({ ok: true })
        expect(await call('electron_get_text', { selector: '#editor' })).toMatchObject({
          text: 'startxxxx',
        })
      }

      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    120_000,
  )
})
