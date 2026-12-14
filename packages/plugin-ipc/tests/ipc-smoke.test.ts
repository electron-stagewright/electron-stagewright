/**
 * Real-Electron IPC smoke (ADR-010) — runs the actual INSTRUMENT_BODY shim against a live main
 * process via the real transport's `evaluate('main', …)`. Launches a fixture that registers
 * `ipcMain.handle('ping')` BEFORE capture starts, so this exercises re-wrapping an already-
 * registered handler, invoking it from main, and reading the captured event back.
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1` (with `electron` + `playwright` installed). Skipped by
 * default so `pnpm test` stays fast and headless-CI-safe. The server permits main eval because IPC
 * instrumentation runs main-process JS.
 *
 * @module
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createServer } from '@electron-stagewright/core'
import { afterAll, describe, expect, it } from 'vite-plus/test'

import ipcPlugin from '../src/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_MAIN = path.join(TESTS_DIR, 'fixtures', 'ipc-app', 'main.js')

const closers: Array<() => Promise<void>> = []
const spawnedChildren: ChildProcess[] = []
afterAll(async () => {
  await Promise.all(closers.splice(0).map((c) => c().catch(() => undefined)))
  for (const child of spawnedChildren.splice(0)) {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
})

/** Spawn the IPC fixture and resolve once Chromium is listening so inspector inject lands cleanly. */
async function spawnReadyFixture(): Promise<ChildProcess> {
  // The plugin package does not depend on electron; resolve the binary through core, which does.
  const electronPath = createRequire(path.join(TESTS_DIR, '../../core/package.json'))(
    'electron',
  ) as string
  const args = [FIXTURE_MAIN, '--remote-debugging-port=0']
  if (process.platform === 'win32') args.push('--inspect=9229')
  const proc = spawn(electronPath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  spawnedChildren.push(proc)
  await new Promise<void>((resolve, reject) => {
    let stderr = ''
    const timer = setTimeout(() => reject(new Error(`Electron never started:\n${stderr}`)), 20_000)
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.includes('DevTools listening on')) {
        clearTimeout(timer)
        resolve()
      }
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Electron exited (${code}) during startup:\n${stderr}`))
    })
  })
  return proc
}

describe('ipc plugin smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'captures and invokes a real ipcMain.handle channel, then restores on stop',
    async () => {
      const server = await createServer({
        plugins: [ipcPlugin],
        allowEval: { main: true, renderer: false },
      })
      closers.push(() => server.close())

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      expect(launched.ok).toBe(true)
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      expect(
        await server.dispatcher.dispatch('ipc_capture_start', { sessionId, channels: ['ping'] }),
      ).toMatchObject({ ok: true, capturing: true })

      // Invoke the registered handle channel from main and confirm its real result.
      expect(
        await server.dispatcher.dispatch('ipc_invoke', {
          sessionId,
          channel: 'ping',
          args: [{ x: 1 }],
        }),
      ).toMatchObject({ ok: true, result: { pong: { x: 1 } } })

      // The invoke went through the wrapped (re-wrapped existing) handler, so it was captured.
      const captured = (await server.dispatcher.dispatch('ipc_captured', {
        sessionId,
        channel: 'ping',
      })) as unknown as { ok: boolean; count: number }
      expect(captured.ok).toBe(true)
      expect(captured.count).toBeGreaterThanOrEqual(1)

      expect(await server.dispatcher.dispatch('ipc_capture_stop', { sessionId })).toMatchObject({
        ok: true,
        stopped: true,
      })
      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'delivers a deep link via electron_open_url and stubs shell.openExternal via ipc_main_stub',
    async () => {
      const server = await createServer({
        toolProfile: 'testing',
        plugins: [ipcPlugin],
        allowEval: { main: true, renderer: false },
      })
      closers.push(() => server.close())

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      expect(launched.ok).toBe(true)
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      // 1) Deep link delivery updates the renderer DOM without ad hoc eval.
      expect(
        await server.dispatcher.dispatch('electron_open_url', {
          sessionId,
          url: 'stagewright-test://open/item/42',
          mode: 'event',
          skipProtocolCheck: true,
        }),
      ).toMatchObject({
        ok: true,
        handled: true,
        mode: 'event',
        scheme: 'stagewright-test',
      })

      expect(
        await server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#deep-link',
          equals: 'stagewright-test://open/item/42',
          timeoutMs: 5000,
        }),
      ).toMatchObject({ ok: true })

      // 2) Stub shell.openExternal so no real browser opens, record the call, then clear.
      expect(
        await server.dispatcher.dispatch('ipc_main_stub', {
          sessionId,
          module: 'shell',
          method: 'openExternal',
          response: null,
        }),
      ).toMatchObject({ ok: true, stubbed: 'shell.openExternal' })

      expect(
        await server.dispatcher.dispatch('ipc_invoke', {
          sessionId,
          channel: 'open-external',
          args: ['https://example.com/no-browser'],
        }),
      ).toMatchObject({ ok: true, result: { opened: 'https://example.com/no-browser' } })

      expect(
        await server.dispatcher.dispatch('ipc_main_stub', {
          sessionId,
          action: 'calls',
          module: 'shell',
          method: 'openExternal',
        }),
      ).toMatchObject({
        ok: true,
        count: 1,
        calls: [
          {
            module: 'shell',
            method: 'openExternal',
            args: ['https://example.com/no-browser'],
          },
        ],
      })

      expect(
        await server.dispatcher.dispatch('ipc_main_stub', {
          sessionId,
          action: 'clear',
        }),
      ).toMatchObject({ ok: true, restored: ['shell.openExternal'], active_stubs: [] })

      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'restores ipcMain handlers and clears stubs when detaching an injected app',
    async () => {
      const proc = await spawnReadyFixture()
      const server = await createServer({
        plugins: [ipcPlugin],
        toolProfile: 'full',
        allowEval: { main: true, renderer: false },
      })
      closers.push(() => server.close())

      try {
        const first = (await server.dispatcher.dispatch('electron_inject', {
          pid: proc.pid,
        })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
        expect(first.ok).toBe(true)
        const sessionId1 = first.session_id ?? first._meta?.session_id
        if (typeof sessionId1 !== 'string') throw new Error('inject returned no session id')

        expect(
          await server.dispatcher.dispatch('ipc_capture_start', {
            sessionId: sessionId1,
            channels: ['ping'],
          }),
        ).toMatchObject({ ok: true, capturing: true })
        expect(
          await server.dispatcher.dispatch('ipc_stub', {
            sessionId: sessionId1,
            channel: 'ping',
            response: { stubbed: true },
          }),
        ).toMatchObject({ ok: true, stubbed: 'ping' })
        expect(
          await server.dispatcher.dispatch('ipc_invoke', {
            sessionId: sessionId1,
            channel: 'ping',
            args: [{ x: 1 }],
          }),
        ).toMatchObject({ ok: true, result: { stubbed: true } })

        // Detach WITHOUT calling ipc_capture_stop — onSessionEnding must restore the app.
        expect(
          await server.dispatcher.dispatch('electron_detach', { sessionId: sessionId1 }),
        ).toMatchObject({ ok: true, detached: true })
        expect(proc.exitCode).toBeNull()

        // Re-inject into the still-running app: the stub and __swIpc state must be gone.
        const second = (await server.dispatcher.dispatch('electron_inject', {
          pid: proc.pid,
        })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
        expect(second.ok).toBe(true)
        const sessionId2 = second.session_id ?? second._meta?.session_id
        if (typeof sessionId2 !== 'string') throw new Error('second inject returned no session id')

        expect(
          await server.dispatcher.dispatch('ipc_invoke', {
            sessionId: sessionId2,
            channel: 'ping',
            args: [{ x: 2 }],
          }),
        ).toMatchObject({ ok: true, result: { pong: { x: 2 } } })
        expect(
          await server.dispatcher.dispatch('electron_eval_main', {
            sessionId: sessionId2,
            code: 'return typeof globalThis.__swIpc',
          }),
        ).toMatchObject({ ok: true, result: 'undefined' })

        expect(
          await server.dispatcher.dispatch('electron_detach', { sessionId: sessionId2 }),
        ).toMatchObject({ ok: true, detached: true })
      } finally {
        if (proc.exitCode === null) proc.kill('SIGKILL')
      }
    },
    60_000,
  )
})
