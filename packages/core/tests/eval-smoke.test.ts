/**
 * Real-Electron eval smoke — proves the gated eval tools round-trip through the
 * real main-process and renderer evaluate channels when the server is started
 * with `--allow-eval` (modelled here by a dispatcher built with allowEval: true).
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1` (and `electron` + `playwright` are
 * installed with their binaries). Skipped by default. Run it locally with:
 *
 *   pnpm -F @electron-stagewright/core add -D electron playwright
 *   pnpm test:real
 *
 * @module
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it } from 'vite-plus/test'

import { type SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { EVAL_TOOLS } from '../src/tools/eval/index.js'
import { launchTool, stopTool } from '../src/tools/lifecycle/index.js'
import { waitForSelectorTool } from '../src/tools/wait/index.js'
import { PlaywrightElectronTransport } from '../src/transports/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'minimal-electron',
  'main.js',
)

const sessions = new SessionManager()

afterAll(async () => {
  await sessions.disposeAll()
})

describe('eval smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'evaluates in the main process and the renderer with --allow-eval',
    async () => {
      const transports = new TransportRegistry({ transports: [new PlaywrightElectronTransport()] })
      // allowEval: true models a server started with --allow-eval.
      const dispatcher = new Dispatcher({ sessions, transports, allowEval: true })
      dispatcher.registerAll([launchTool, stopTool, waitForSelectorTool, ...EVAL_TOOLS])

      const launched = await dispatcher.dispatch('electron_launch', { main: FIXTURE_MAIN })
      const sessionId = (launched as SuccessResponse & { session_id: string }).session_id

      const main = (await dispatcher.dispatch('electron_eval_main', {
        sessionId,
        code: 'return electronApp.app.getVersion()',
      })) as SuccessResponse & { result: unknown }
      expect(typeof main.result).toBe('string')
      expect((main.result as string).length).toBeGreaterThan(0)

      // The documented contract behind the blocked-require hint: arguments[0] is the electron module.
      const electronModule = (await dispatcher.dispatch('electron_eval_main', {
        sessionId,
        code: 'return [typeof arguments[0].dialog.showOpenDialog, arguments[0] === electronApp]',
      })) as SuccessResponse & { result: unknown }
      expect(electronModule.result).toEqual(['function', true])

      const renderer = (await dispatcher.dispatch('electron_eval_renderer', {
        sessionId,
        // A trailing line comment must not swallow the transport's wrapper.
        code: 'return document.title // trailing comment',
      })) as SuccessResponse & { result: unknown }
      expect(typeof renderer.result).toBe('string')

      // A reload during the call is a navigation, not a runtime error; a real throw stays one.
      const navigated = await dispatcher.dispatch('electron_eval_renderer', {
        sessionId,
        code: 'location.reload(); await new Promise((resolve) => setTimeout(resolve, 5000)); return 1',
      })
      expect(navigated).toMatchObject({ ok: false, code: 'RENDERER_NAVIGATED', retryable: true })
      // The suggested next action settles the reloaded page.
      await expect(
        dispatcher.dispatch('electron_wait_for_selector', { sessionId, selector: 'body' }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_eval_renderer', { sessionId, code: "throw new Error('x')" }),
      ).resolves.toMatchObject({ ok: false, code: 'EVAL_RUNTIME_ERROR' })

      const stopped = await dispatcher.dispatch('electron_stop', { sessionId })
      expect(stopped.ok).toBe(true)
      expect(sessions.size).toBe(0)
    },
    60_000,
  )
})
