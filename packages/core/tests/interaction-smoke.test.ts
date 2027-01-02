/**
 * Real-Electron interaction smoke — drives the interaction tools against an
 * actual Electron renderer through the real PlaywrightElectronTransport, proving
 * end-to-end that `[data-sw-ref]` resolution + Playwright actionability work
 * against a live app (not just the fake transport).
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1` (and `electron` + `playwright` are
 * installed with their binaries). Skipped by default so `pnpm test` stays fast
 * and headless-CI-safe. Run it locally with:
 *
 *   pnpm -F @electron-stagewright/core add -D electron playwright
 *   pnpm test:real
 *
 * @module
 */

import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it } from 'vite-plus/test'

import { type ErrorResponse, type SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { EVAL_TOOLS } from '../src/tools/eval/index.js'
import { PlaywrightElectronTransport } from '../src/transports/index.js'
import {
  checkTool,
  clickTool,
  keyboardTypeTool,
  selectOptionTool,
  typeIntoEditorTool,
  typeTool,
} from '../src/tools/interaction/index.js'
import { launchTool, stopTool } from '../src/tools/lifecycle/index.js'
import { getTextTool } from '../src/tools/read/index.js'
import { snapshotTool } from '../src/tools/snapshot/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'minimal-electron',
  'main.js',
)

interface SnapshotEntryShape {
  readonly ref: number | null
  readonly name: string
  readonly state: { readonly checked: boolean | null }
}

const sessions = new SessionManager()

afterAll(async () => {
  await sessions.disposeAll()
})

describe('interaction smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'clicks, types, checks, and selects against a live renderer',
    async () => {
      const snapshots = new SnapshotStore()
      const transports = new TransportRegistry({ transports: [new PlaywrightElectronTransport()] })
      const dispatcher = new Dispatcher({ sessions, snapshots, transports })
      dispatcher.registerAll([
        launchTool,
        snapshotTool,
        clickTool,
        typeTool,
        checkTool,
        selectOptionTool,
        stopTool,
      ])

      const launched = await dispatcher.dispatch('electron_launch', { main: FIXTURE_MAIN })
      const sessionId = (launched as SuccessResponse & { session_id: string }).session_id

      // Seed the per-session snapshot baseline so the ref-freshness guard has a view.
      await dispatcher.dispatch('electron_snapshot', { sessionId })

      const clicked = await dispatcher.dispatch('electron_click', { sessionId, selector: '#ping' })
      expect(clicked.ok).toBe(true)

      const typed = await dispatcher.dispatch('electron_type', {
        sessionId,
        selector: '#name',
        text: 'Ada',
      })
      expect(typed.ok).toBe(true)

      const selected = (await dispatcher.dispatch('electron_select_option', {
        sessionId,
        selector: '#fruit',
        values: ['pear'],
      })) as SuccessResponse & { selected: readonly string[] }
      expect(selected.selected).toEqual(['pear'])

      const checked = await dispatcher.dispatch('electron_check', { sessionId, selector: '#agree' })
      expect(checked.ok).toBe(true)

      // Re-snapshot: the checkbox's live checked state must reflect the real click.
      const after = (await dispatcher.dispatch('electron_snapshot', {
        sessionId,
      })) as SuccessResponse & { snapshot: { entries: readonly SnapshotEntryShape[] } }
      const agree = after.snapshot.entries.find((entry) => entry.state.checked === true)
      expect(agree).toBeDefined()

      const stopped = await dispatcher.dispatch('electron_stop', { sessionId })
      expect(stopped.ok).toBe(true)
      expect(sessions.size).toBe(0)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'rejects a swallowed editor input with TYPE_NO_EFFECT and lands text via type_into_editor',
    async () => {
      const snapshots = new SnapshotStore()
      const transports = new TransportRegistry({ transports: [new PlaywrightElectronTransport()] })
      const dispatcher = new Dispatcher({ sessions, snapshots, transports })
      dispatcher.registerAll([
        launchTool,
        snapshotTool,
        clickTool,
        keyboardTypeTool,
        typeIntoEditorTool,
        getTextTool,
        stopTool,
      ])

      const launched = await dispatcher.dispatch('electron_launch', { main: FIXTURE_MAIN })
      const sessionId = (launched as SuccessResponse & { session_id: string }).session_id
      await dispatcher.dispatch('electron_snapshot', { sessionId })

      // Force-focus typing into the self-clearing hidden textarea must NOT report a false
      // success: the keystrokes are swallowed, so the effect-check surfaces TYPE_NO_EFFECT.
      const swallowed = await dispatcher.dispatch('electron_keyboard_type', {
        sessionId,
        selector: '#dead-editor',
        text: 'ignored',
        force: true,
      })
      expect(swallowed.ok).toBe(false)
      expect((swallowed as { code: string }).code).toBe('TYPE_NO_EFFECT')

      // The reliable path: click the editor content area, then type into the focused element.
      const typed = await dispatcher.dispatch('electron_type_into_editor', {
        sessionId,
        selector: '#editor',
        text: 'hello',
      })
      expect(typed.ok).toBe(true)

      const content = (await dispatcher.dispatch('electron_get_text', {
        sessionId,
        selector: '#editor',
      })) as SuccessResponse & { text: string }
      expect(content.text).toContain('hello')

      const stopped = await dispatcher.dispatch('electron_stop', { sessionId })
      expect(stopped.ok).toBe(true)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'checks native, ARIA, and label controls consistently across Playwright and CDP',
    async () => {
      const electronPath = (await import('electron')).default as unknown as string
      const snapshots = new SnapshotStore()
      const transports = new TransportRegistry()
      const dispatcher = new Dispatcher({ sessions, snapshots, transports, allowEval: true })
      dispatcher.registerAll([launchTool, snapshotTool, checkTool, stopTool, ...EVAL_TOOLS])

      const injectControls = `
        const box = document.createElement('div');
        box.id = 'smoke-check-controls';
        box.innerHTML = \`
          <input id="smoke-native" type="checkbox">
          <div id="smoke-aria-cb" role="checkbox" aria-checked="false" tabindex="0" style="display:inline-block;padding:6px 12px;">ARIA CB</div>
          <button id="smoke-switch" type="button" role="switch" aria-checked="false" style="padding:6px 12px;">Switch</button>
          <label id="smoke-label" style="display:inline-block;padding:6px 12px;"><input id="smoke-label-cb" type="checkbox">Label CB</label>
          <button id="smoke-delayed" type="button" role="switch" aria-checked="false" style="padding:6px 12px;">Delayed</button>
          <button id="smoke-dead" type="button" role="switch" aria-checked="false" style="padding:6px 12px;">Dead</button>
        \`;
        document.body.appendChild(box);
        const toggleAria = (el) => {
          el.setAttribute('aria-checked', el.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
        };
        document.getElementById('smoke-aria-cb').addEventListener('click', (e) => toggleAria(e.currentTarget));
        document.getElementById('smoke-switch').addEventListener('click', (e) => toggleAria(e.currentTarget));
        document.getElementById('smoke-delayed').addEventListener('click', (e) => {
          const el = e.currentTarget;
          setTimeout(() => toggleAria(el), 100);
        });
        return true;
      `

      const setInitialState = (selector: string, initial: boolean) => `
        const el = document.querySelector(${JSON.stringify(selector)});
        const target = el.tagName === 'LABEL' ? el.control : el;
        if (target.tagName === 'INPUT') target.checked = ${String(initial)};
        else target.setAttribute('aria-checked', ${JSON.stringify(String(initial))});
        return true;
      `

      const readLiveState = (selector: string) => `
        const el = document.querySelector(${JSON.stringify(selector)});
        const target = el.tagName === 'LABEL' ? el.control : el;
        return target.tagName === 'INPUT' ? target.checked : target.getAttribute('aria-checked') === 'true';
      `

      const matrixSelectors = ['#smoke-native', '#smoke-aria-cb', '#smoke-switch', '#smoke-label']
      const runMatrix = async (sessionId: string): Promise<Record<string, boolean>> => {
        await dispatcher.dispatch('electron_eval_renderer', { sessionId, code: injectControls })
        const observed: Record<string, boolean> = {}
        for (const selector of matrixSelectors) {
          for (const initial of [false, true]) {
            for (const target of [true, false]) {
              await dispatcher.dispatch('electron_eval_renderer', {
                sessionId,
                code: setInitialState(selector, initial),
              })
              const res = (await dispatcher.dispatch('electron_check', {
                sessionId,
                selector,
                checked: target,
              })) as SuccessResponse & { checked: boolean }
              expect(res.ok, `${selector} ${String(initial)} -> ${String(target)}`).toBe(true)
              expect(res.checked).toBe(target)
              const live = (await dispatcher.dispatch('electron_eval_renderer', {
                sessionId,
                code: readLiveState(selector),
              })) as SuccessResponse & { result: boolean }
              expect(live.result).toBe(target)
              observed[`${selector}:${String(initial)}->${String(target)}`] = live.result
            }
          }
        }
        return observed
      }

      // 1. Playwright transport
      let pwSessionId: string | undefined
      let pwObserved: Record<string, boolean>
      try {
        const launched = (await dispatcher.dispatch('electron_launch', {
          main: FIXTURE_MAIN,
        })) as SuccessResponse & { session_id: string }
        expect(launched.ok).toBe(true)
        pwSessionId = launched.session_id
        pwObserved = await runMatrix(pwSessionId)
      } finally {
        if (pwSessionId !== undefined) {
          await dispatcher.dispatch('electron_stop', { sessionId: pwSessionId })
        }
      }

      // 2. CDP packaged transport
      const profileDir = mkdtempSync(path.join(os.tmpdir(), 'stagewright-check-smoke-'))
      let cdpSessionId: string | undefined
      try {
        const launched = (await dispatcher.dispatch('electron_launch', {
          executablePath: electronPath,
          args: [FIXTURE_MAIN, `--stagewright-fixture-profile=${profileDir}`],
          timeoutMs: 30_000,
          readyTimeoutMs: 10_000,
        })) as SuccessResponse & { session_id: string; transport: string }
        expect(launched.ok).toBe(true)
        expect(launched.transport).toBe('cdp')
        cdpSessionId = launched.session_id

        const cdpObserved = await runMatrix(cdpSessionId)
        expect(cdpObserved).toEqual(pwObserved)

        // CDP delayed switch (~100 ms) succeeds within the confirmation settle budget.
        const delayed = (await dispatcher.dispatch('electron_check', {
          sessionId: cdpSessionId,
          selector: '#smoke-delayed',
          checked: true,
        })) as SuccessResponse & { checked: boolean }
        expect(delayed).toMatchObject({ ok: true, checked: true })
        const delayedLive = (await dispatcher.dispatch('electron_eval_renderer', {
          sessionId: cdpSessionId,
          code: readLiveState('#smoke-delayed'),
        })) as SuccessResponse & { result: boolean }
        expect(delayedLive.result).toBe(true)

        // CDP dead switch returns CHECK_NOT_CONFIRMED with details.actual.
        const dead = (await dispatcher.dispatch('electron_check', {
          sessionId: cdpSessionId,
          selector: '#smoke-dead',
          checked: true,
        })) as ErrorResponse
        expect(dead.ok).toBe(false)
        expect(dead.code).toBe('CHECK_NOT_CONFIRMED')
        expect(dead.details).toMatchObject({
          selector: '#smoke-dead',
          requested: true,
          actual: false,
        })
      } finally {
        if (cdpSessionId !== undefined) {
          await dispatcher.dispatch('electron_stop', { sessionId: cdpSessionId })
        }
        rmSync(profileDir, { recursive: true, force: true })
      }
    },
    120_000,
  )
})
