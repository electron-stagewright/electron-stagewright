/**
 * Real-Electron network smoke (ADR-016) — drives the actual Playwright transport network-capture seam
 * (`page.on('requestfinished'|'requestfailed')`) against a live app that periodically fetches an
 * allowlisted URL. Asserts an armed capture observes the request and reads it back.
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1` (with `electron` + `playwright` installed). Skipped by
 * default so `pnpm test` stays fast and headless-CI-safe. No eval opt-in is needed — network capture
 * rides the transport seam, not main-process eval.
 *
 * @module
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createServer } from '@electron-stagewright/core'
import { afterAll, describe, expect, it } from 'vite-plus/test'

import networkPlugin from '../src/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_MAIN = path.join(TESTS_DIR, 'fixtures', 'network-app', 'main.js')
const CUSTOM_SCHEME_MAIN = path.join(TESTS_DIR, 'fixtures', 'custom-scheme-app', 'main.js')

type Server = Awaited<ReturnType<typeof createServer>>

const closers: Array<() => Promise<void>> = []
afterAll(async () => {
  await Promise.all(closers.splice(0).map((c) => c().catch(() => undefined)))
})

interface NetworkEventLike {
  readonly url: string
  readonly method: string
  readonly status?: number
  readonly failure?: string
  readonly responseHeaders?: Readonly<Record<string, string>>
  readonly responseBody?: string
  readonly responseBodyBytes?: number
}
interface CapturedRead {
  readonly ok: boolean
  readonly count: number
  readonly events: ReadonlyArray<NetworkEventLike>
}

/** Poll network_captured until an event satisfying `done` lands or the budget runs out. */
async function waitForCapture(
  server: Server,
  sessionId: string,
  done: (read: CapturedRead) => boolean,
  budgetMs = 10_000,
): Promise<CapturedRead> {
  const deadline = Date.now() + budgetMs
  for (;;) {
    const read = (await server.dispatcher.dispatch('network_captured', {
      sessionId,
    })) as unknown as CapturedRead
    if (read.ok && done(read)) return read
    if (Date.now() >= deadline) return read
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

interface EvalFetchResult {
  readonly status?: number
  readonly body?: string
  readonly error?: string
}

async function evalFetch(
  server: Server,
  sessionId: string,
  url: string,
  init?: RequestInit,
): Promise<EvalFetchResult> {
  const res = (await server.dispatcher.dispatch('electron_eval_renderer', {
    sessionId,
    code: `
      try {
        const res = await fetch(${JSON.stringify(url)}, ${JSON.stringify(init ?? {})})
        return { status: res.status, body: await res.text() }
      } catch (err) {
        return { error: err instanceof Error ? \`\${err.name}: \${err.message}\` : String(err) }
      }
    `,
  })) as { ok: boolean; result?: EvalFetchResult }
  expect(res.ok).toBe(true)
  return res.result ?? {}
}

async function verifyCustomSchemeCors(server: Server, sessionId: string): Promise<void> {
  expect(
    await server.dispatcher.dispatch('electron_wait_for_selector', {
      sessionId,
      selector: '#ready',
    }),
  ).toMatchObject({ ok: true })

  expect(
    await server.dispatcher.dispatch('network_capture_start', {
      sessionId,
      urls: ['stagewright.invalid/api/'],
    }),
  ).toMatchObject({ ok: true, capturing: true })

  for (const stub of [
    {
      urls: ['/api/get'],
      methods: ['GET'],
      status: 200,
      contentType: 'text/plain',
      body: 'ok-get',
    },
    {
      urls: ['/api/auth'],
      methods: ['GET'],
      status: 200,
      contentType: 'text/plain',
      body: 'ok-auth',
    },
    {
      urls: ['/api/post'],
      methods: ['POST'],
      status: 200,
      contentType: 'application/json',
      body: '{"ok":true}',
    },
    {
      urls: ['/api/cred'],
      methods: ['GET'],
      status: 200,
      contentType: 'text/plain',
      body: 'ok-cred',
    },
    {
      urls: ['/api/once'],
      methods: ['POST'],
      times: 1,
      status: 201,
      contentType: 'text/plain',
      body: 'created-once',
    },
    {
      urls: ['/api/deny'],
      methods: ['GET'],
      status: 200,
      headers: { 'access-control-allow-origin': 'https://denied.invalid' },
      body: 'denied',
    },
  ]) {
    expect(await server.dispatcher.dispatch('network_stub', { sessionId, ...stub })).toMatchObject({
      ok: true,
    })
  }

  expect(await evalFetch(server, sessionId, 'https://stagewright.invalid/api/get')).toEqual({
    status: 200,
    body: 'ok-get',
  })
  expect(
    await evalFetch(server, sessionId, 'https://stagewright.invalid/api/auth', {
      headers: { Authorization: 'Bearer tok' },
    }),
  ).toEqual({
    status: 200,
    body: 'ok-auth',
  })
  expect(
    await evalFetch(server, sessionId, 'https://stagewright.invalid/api/post', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"a":1}',
    }),
  ).toEqual({
    status: 200,
    body: '{"ok":true}',
  })
  expect(
    await evalFetch(server, sessionId, 'https://stagewright.invalid/api/cred', {
      credentials: 'include',
    }),
  ).toEqual({
    status: 200,
    body: 'ok-cred',
  })

  expect(
    await evalFetch(server, sessionId, 'https://stagewright.invalid/api/once', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }),
  ).toEqual({
    status: 201,
    body: 'created-once',
  })
  const secondOnce = await evalFetch(server, sessionId, 'https://stagewright.invalid/api/once', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  expect(secondOnce.error).toMatch(/Failed to fetch/i)

  const denied = await evalFetch(server, sessionId, 'https://stagewright.invalid/api/deny')
  expect(denied.error).toMatch(/Failed to fetch/i)

  const captured = await waitForCapture(server, sessionId, (r) =>
    r.events.some(
      (e) => e.url.includes('/api/get') && e.method.toUpperCase() === 'GET' && e.status === 200,
    ),
  )
  const getEvent = captured.events.find(
    (e) => e.url.includes('/api/get') && e.method.toUpperCase() === 'GET' && e.status === 200,
  )
  expect(getEvent?.responseHeaders?.['access-control-allow-origin']).toBe('app://stagewright-test')
}

describe('network plugin smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'captures a real renderer request through the Playwright transport seam',
    async () => {
      const server = await createServer({ plugins: [networkPlugin] })
      closers.push(() => server.close())

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      expect(launched.ok).toBe(true)
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      expect(
        await server.dispatcher.dispatch('network_capture_start', {
          sessionId,
          urls: ['/api/'],
        }),
      ).toMatchObject({ ok: true, capturing: true })

      const captured = await waitForCapture(server, sessionId, (r) => r.count >= 1)
      expect(captured.ok).toBe(true)
      expect(captured.count).toBeGreaterThanOrEqual(1)
      expect(captured.events[0]?.url).toContain('/api/')

      expect(await server.dispatcher.dispatch('network_capture_stop', { sessionId })).toMatchObject(
        {
          ok: true,
          stopped: true,
        },
      )
      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'stubs a real request (the fixture URL never resolves, so a 200 capture proves the stub fired) and still captures it',
    async () => {
      const server = await createServer({ plugins: [networkPlugin] })
      closers.push(() => server.close())

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      // Capture, then stub the fixture's (unresolvable) /api/probe with a 200. Without the stub the
      // request fails (DNS); a captured event with status 200 proves the stub fulfilled it AND that a
      // stubbed request is still captured (fold F).
      await server.dispatcher.dispatch('network_capture_start', { sessionId, urls: ['/api/'] })
      expect(
        await server.dispatcher.dispatch('network_stub', {
          sessionId,
          urls: ['/api/probe'],
          status: 200,
          contentType: 'text/plain',
          body: 'STUBBED',
        }),
      ).toMatchObject({ ok: true, stubbed: ['/api/probe'] })

      const stubbed = await waitForCapture(server, sessionId, (r) =>
        r.events.some((e) => e.status === 200),
      )
      const ok = stubbed.events.find((e) => e.status === 200)
      expect(ok, 'a stubbed (200) request should have been captured').toBeDefined()
      expect(ok?.url).toContain('/api/probe')

      expect(await server.dispatcher.dispatch('network_unstub', { sessionId })).toMatchObject({
        ok: true,
        unstubbed: 'all',
      })
      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'captures a response body when captureBodies is on (stubbed JSON over the unresolvable URL)',
    async () => {
      const server = await createServer({ plugins: [networkPlugin] })
      closers.push(() => server.close())

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      // Capture WITH bodies, then stub /api/probe with a JSON 200 body. The captured event should
      // carry the decoded responseBody — proving the body-capture path end-to-end on real Electron.
      await server.dispatcher.dispatch('network_capture_start', {
        sessionId,
        urls: ['/api/'],
        captureBodies: true,
      })
      await server.dispatcher.dispatch('network_stub', {
        sessionId,
        urls: ['/api/probe'],
        status: 200,
        contentType: 'application/json',
        body: '{"stub":true}',
      })

      const captured = await waitForCapture(server, sessionId, (r) =>
        r.events.some((e) => e.responseBody !== undefined),
      )
      const withBody = captured.events.find((e) => e.responseBody !== undefined)
      expect(withBody, 'a captured event should carry a response body').toBeDefined()
      expect(withBody?.responseBody).toContain('"stub":true')

      expect(await server.dispatcher.dispatch('network_unstub', { sessionId })).toMatchObject({
        ok: true,
      })
      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'handles cross-origin CORS headers and preflights on custom-scheme pages across launch and CDP attach',
    async () => {
      const server = await createServer({
        plugins: [networkPlugin],
        allowEval: { main: false, renderer: true },
      })
      closers.push(() => server.close())

      // 1. Playwright launch parity check.
      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: CUSTOM_SCHEME_MAIN,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      expect(launched.ok).toBe(true)
      const launchSessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof launchSessionId !== 'string') throw new Error('launch returned no session id')
      try {
        await verifyCustomSchemeCors(server, launchSessionId)
      } finally {
        await server.dispatcher.dispatch('electron_stop', { sessionId: launchSessionId })
      }

      // 2. CDP attach parity check + explicit OPTIONS override.
      const electronPath = createRequire(path.join(TESTS_DIR, '../../core/package.json'))(
        'electron',
      ) as string
      const proc: ChildProcess = spawn(
        electronPath,
        [CUSTOM_SCHEME_MAIN, '--remote-debugging-port=0'],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      )
      let attachSessionId: string | undefined
      try {
        const cdpUrl = await new Promise<string>((resolve, reject) => {
          let stderr = ''
          const timer = setTimeout(
            () => reject(new Error(`No DevTools endpoint:\n${stderr}`)),
            20_000,
          )
          proc.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString()
            const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr)
            if (match?.[1] !== undefined) {
              clearTimeout(timer)
              resolve(match[1])
            }
          })
        })
        const attached = (await server.dispatcher.dispatch('electron_attach', {
          cdpUrl,
        })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
        expect(attached.ok).toBe(true)
        attachSessionId = attached.session_id ?? attached._meta?.session_id
        if (typeof attachSessionId !== 'string') throw new Error('attach returned no session id')

        await verifyCustomSchemeCors(server, attachSessionId)

        // Fresh URL avoids Chromium's default 5s preflight cache.
        expect(
          await server.dispatcher.dispatch('network_stub', {
            sessionId: attachSessionId,
            urls: ['/api/blocked'],
            methods: ['POST'],
            status: 200,
            body: 'should-not-run',
          }),
        ).toMatchObject({ ok: true })
        expect(
          await server.dispatcher.dispatch('network_stub', {
            sessionId: attachSessionId,
            urls: ['/api/blocked'],
            methods: ['OPTIONS'],
            status: 403,
          }),
        ).toMatchObject({ ok: true })

        const blocked = await evalFetch(
          server,
          attachSessionId,
          'https://stagewright.invalid/api/blocked',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          },
        )
        expect(blocked.error).toMatch(/Failed to fetch/i)

        const afterBlocked = (await server.dispatcher.dispatch('network_captured', {
          sessionId: attachSessionId,
        })) as unknown as CapturedRead
        expect(
          afterBlocked.events.some(
            (e) =>
              e.url.includes('/api/blocked') &&
              e.method.toUpperCase() === 'POST' &&
              e.status === 200,
          ),
        ).toBe(false)
      } finally {
        if (attachSessionId !== undefined) {
          await server.dispatcher
            .dispatch('electron_detach', { sessionId: attachSessionId })
            .catch(() => undefined)
        }
        if (proc.exitCode === null) proc.kill('SIGKILL')
      }
    },
    120_000,
  )
})
