/**
 * Real-Electron lifecycle smoke test — the first time the lifecycle tools drive
 * an actual Electron app through the real PlaywrightElectronTransport.
 *
 * Opt-in: this test only runs when `STAGEWRIGHT_E2E=1` is set (and `electron` +
 * `playwright` are installed with their binaries). It is skipped by default — in
 * CI without a display and in environments without Electron — so the regular
 * `pnpm test` stays fast and green. Run it locally with:
 *
 *   pnpm -F @electron-stagewright/core add -D electron playwright
 *   pnpm test:real
 *
 * @module
 */

import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it, vi } from 'vite-plus/test'

import { type SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { CDPTransport, PlaywrightElectronTransport } from '../src/transports/index.js'
import {
  infoTool,
  launchTool,
  statusTool,
  stopTool,
  windowsListTool,
} from '../src/tools/lifecycle/index.js'
import { snapshotTool } from '../src/tools/snapshot/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'minimal-electron',
  'main.js',
)
const UNNAVIGATED_FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'unnavigated-window-electron',
  'main.js',
)

const sessions = new SessionManager()

afterAll(async () => {
  // Safety net: never leave a launched Electron process orphaned.
  await sessions.disposeAll()
})

describe('lifecycle smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'reaps an owned process when its launch resolves after cancellation',
    async () => {
      const transport = new PlaywrightElectronTransport()
      const registry = new SessionManager()
      const dispatcher = new Dispatcher({
        sessions: registry,
        transports: new TransportRegistry({ transports: [transport] }),
      })
      dispatcher.register(launchTool)
      const launch = transport.launch.bind(transport)
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let launched!: () => void
      const ready = new Promise<void>((resolve) => {
        launched = resolve
      })
      let pid: number | undefined
      let live: Awaited<ReturnType<typeof launch>> | undefined
      vi.spyOn(transport, 'launch').mockImplementation(async (opts) => {
        live = await launch(opts)
        pid = await live.evaluate<number>('main', 'return process.pid')
        launched()
        await gate
        return live
      })
      const stopped = vi.spyOn(transport, 'stop')
      const controller = new AbortController()
      const pending = dispatcher.dispatch(
        'electron_launch',
        { main: FIXTURE_MAIN },
        { signal: controller.signal },
      )
      try {
        await Promise.race([
          ready,
          pending.then((result) => {
            throw new Error(`Launch ended before the test gate: ${JSON.stringify(result)}`)
          }),
        ])
        controller.abort()
        expect(await pending).toMatchObject({ code: 'OPERATION_CANCELLED' })
        release()
        await vi.waitFor(
          () => {
            const processId = pid
            if (processId === undefined) throw new Error('Expected the launched process id')
            expect(() => process.kill(processId, 0)).toThrow()
          },
          { timeout: 15000, interval: 50 },
        )
        expect(stopped).toHaveBeenCalledTimes(1)
        expect(registry.size).toBe(0)
      } finally {
        release()
        controller.abort()
        await pending
        await live?.dispose()
      }
    },
    60000,
  )

  it.skipIf(!RUN_E2E)(
    'launches the fixture, reports compact status and info, lists windows, and stops',
    async () => {
      const transports = new TransportRegistry({ transports: [new PlaywrightElectronTransport()] })
      const dispatcher = new Dispatcher({ sessions, transports })
      dispatcher.registerAll([
        launchTool,
        statusTool,
        infoTool,
        windowsListTool,
        snapshotTool,
        stopTool,
      ])

      const launched = await dispatcher.dispatch('electron_launch', { main: FIXTURE_MAIN })
      expect(launched.ok).toBe(true)
      const sessionId = (launched as SuccessResponse & { session_id: string }).session_id

      const status = (await dispatcher.dispatch('electron_status', {})) as SuccessResponse & {
        active_sessions: number
        sessions: Array<{ session_id: string; renderer_ready: boolean; active_surface?: unknown }>
      }
      expect(status.active_sessions).toBe(1)
      expect(status.sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ session_id: sessionId, renderer_ready: true }),
        ]),
      )

      const info = await dispatcher.dispatch('electron_info', { sessionId })
      expect(info.ok).toBe(true)
      expect(
        (info as SuccessResponse & { versions: { electron: string | null } }).versions.electron,
      ).toBeTruthy()

      const windows = await dispatcher.dispatch('electron_windows_list', { sessionId })
      expect((windows as SuccessResponse & { count: number }).count).toBeGreaterThanOrEqual(1)

      // Real renderer injection: the Rolldown walker bundle runs in the page and
      // returns the fixture's button as an interactive entry.
      const snapshot = await dispatcher.dispatch('electron_snapshot', { sessionId })
      expect(snapshot.ok).toBe(true)
      expect(
        (snapshot as SuccessResponse & { snapshot: { entries: readonly unknown[] } }).snapshot
          .entries.length,
      ).toBeGreaterThan(0)

      const stopped = await dispatcher.dispatch('electron_stop', { sessionId })
      expect(stopped.ok).toBe(true)
      expect(sessions.size).toBe(0)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'lists a startup BrowserWindow that defers loadFile until after creation',
    async () => {
      const transports = new TransportRegistry({ transports: [new PlaywrightElectronTransport()] })
      const dispatcher = new Dispatcher({ sessions, transports })
      dispatcher.registerAll([launchTool, windowsListTool, stopTool])

      const launched = await dispatcher.dispatch('electron_launch', {
        main: UNNAVIGATED_FIXTURE_MAIN,
      })
      expect(launched.ok).toBe(true)
      const sessionId = (launched as SuccessResponse & { session_id: string }).session_id

      const windows = (await dispatcher.dispatch('electron_windows_list', {
        sessionId,
      })) as SuccessResponse & {
        readonly count: number
        readonly windows: readonly { readonly id: string; readonly url?: string }[]
      }
      expect(windows.ok).toBe(true)
      expect(windows.count).toBeGreaterThanOrEqual(1)
      expect(windows.windows[0]?.id).toBeTruthy()
      expect(windows.windows[0]?.url).toMatch(/unnavigated-window-electron\/index\.html$/)

      const stopped = await dispatcher.dispatch('electron_stop', { sessionId })
      expect(stopped.ok).toBe(true)
      expect(sessions.size).toBe(0)
    },
    60_000,
  )

  // Windows adds no test key and has no test profile, so there the caller names the folder.
  it.skipIf(!RUN_E2E)(
    'keeps development and packaged launches out of the default profile, with data that persists',
    async () => {
      for (const mode of ['development', 'packaged'] as const) {
        const home = await realpath(await mkdtemp(path.join(tmpdir(), 'sw-test-profile-')))
        const appData =
          process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : home
        const windows = process.platform === 'win32'
        const profileParent = windows ? home : path.join(appData, 'stagewright')
        const callerArgs = windows ? [`--user-data-dir=${path.join(home, 'mine')}`] : []
        const env =
          process.platform === 'darwin' ? { CFFIXED_USER_HOME: home } : { XDG_CONFIG_HOME: home }
        const marker = path.join(appData, 'Electron', 'Local State')
        const registry = new SessionManager()
        const dispatcher = new Dispatcher({
          sessions: registry,
          transports: new TransportRegistry({
            transports: [new PlaywrightElectronTransport(), new CDPTransport()],
          }),
        })
        dispatcher.registerAll([launchTool, infoTool, stopTool])
        const target =
          mode === 'development'
            ? { main: FIXTURE_MAIN, args: callerArgs }
            : {
                executablePath: (await import('electron')).default as unknown as string,
                args: [...callerArgs, FIXTURE_MAIN],
              }
        const visit = async (body: string): Promise<{ dir: string; value: unknown }> => {
          const launched = (await dispatcher.dispatch('electron_launch', {
            ...target,
            env,
            timeoutMs: 30_000,
          })) as SuccessResponse & { user_data_path: string }
          const confirmed = windows ? 'custom' : 'test'
          expect(launched).toMatchObject({
            ok: true,
            user_data: mode === 'development' ? confirmed : 'unverified',
          })
          const { session } = registry.resolve(undefined)
          const value = await session.evaluate('renderer', body)
          if (mode === 'development') {
            const info = await dispatcher.dispatch('electron_info', {})
            expect(info).toMatchObject({ app: { user_data_path: expect.any(String) } })
            const { app } = info as unknown as { app: { user_data_path: string } }
            expect(await realpath(app.user_data_path)).toBe(await realpath(launched.user_data_path))
          }
          expect(await dispatcher.dispatch('electron_stop', {})).toMatchObject({ ok: true })
          return { dir: launched.user_data_path, value }
        }
        try {
          await mkdir(path.dirname(marker), { recursive: true })
          await writeFile(marker, 'untouched')

          const first = await visit("localStorage.setItem('saved', 'yes')")
          expect(path.dirname(first.dir)).toBe(profileParent)
          expect(await readdir(first.dir)).toContain('Local Storage')

          const second = await visit("return localStorage.getItem('saved')")
          expect(second).toEqual({ dir: first.dir, value: 'yes' })

          expect(await readFile(marker, 'utf8')).toBe('untouched')
          expect(await readdir(path.dirname(marker))).toEqual(['Local State'])
        } finally {
          await registry.disposeAll()
          await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        }
      }
    },
    180_000,
  )
})
