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

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it } from 'vite-plus/test'

import { type SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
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
    'verifies typed text with verify: true across inputs, passwords, multi-line contenteditable, and delayed editors',
    async () => {
      const snapshots = new SnapshotStore()
      const transports = new TransportRegistry({ transports: [new PlaywrightElectronTransport()] })
      const dispatcher = new Dispatcher({ sessions, snapshots, transports })
      dispatcher.registerAll([
        launchTool,
        snapshotTool,
        keyboardTypeTool,
        typeIntoEditorTool,
        getTextTool,
        stopTool,
      ])

      const launched = await dispatcher.dispatch('electron_launch', { main: FIXTURE_MAIN })
      const sessionId = (launched as SuccessResponse & { session_id: string }).session_id
      const session = sessions.get(sessionId)?.session
      if (session === undefined) throw new Error('launch returned no session')

      // Inject a password input and a 60ms delayed-render editor into the live fixture DOM.
      await session.evaluate(
        'renderer',
        `const pw = document.createElement('input');
        pw.id = 'pw';
        pw.type = 'password';
        document.body.appendChild(pw);
        const delayed = document.createElement('div');
        delayed.id = 'delayed-editor';
        delayed.tabIndex = 0;
        delayed.setAttribute('role', 'textbox');
        delayed.style.cssText = 'border: 1px solid #ccc; min-height: 2em';
        let buf = '';
        delayed.addEventListener('keydown', (e) => {
          if (e.key.length === 1) {
            e.preventDefault();
            buf += e.key;
            const snap = buf;
            setTimeout(() => { delayed.textContent = snap; }, 60);
          }
        });
        document.body.appendChild(delayed);
        return true;`,
      )

      // 1. Exact input typing with verify: true
      const exact = await dispatcher.dispatch('electron_keyboard_type', {
        sessionId,
        selector: '#name',
        text: 'Ada Lovelace',
        verify: true,
      })
      expect(exact).toMatchObject({ ok: true, typed: 12 })
      expect((exact as Record<string, unknown>)['effect_verified']).toBeUndefined()

      // 2. Password input falls back to effect_verified: false without reading value
      const pw = await dispatcher.dispatch('electron_keyboard_type', {
        sessionId,
        selector: '#pw',
        text: 's3cr3t',
        verify: true,
      })
      expect(pw).toMatchObject({ ok: true, typed: 6, effect_verified: false })

      // 3. Multi-line contenteditable via electron_type_into_editor with verify: true
      const multi = await dispatcher.dispatch('electron_type_into_editor', {
        sessionId,
        selector: '#editor',
        text: 'line1\nline2',
        verify: true,
      })
      expect(multi).toMatchObject({ ok: true, typed: 11 })

      // 4. Delayed-render editor settles via mismatch poll without duplicating text
      const delayed = await dispatcher.dispatch('electron_type_into_editor', {
        sessionId,
        selector: '#delayed-editor',
        text: 'async',
        verify: true,
      })
      expect(delayed).toMatchObject({ ok: true, typed: 5 })
      const content = (await dispatcher.dispatch('electron_get_text', {
        sessionId,
        selector: '#delayed-editor',
      })) as SuccessResponse & { text: string }
      expect(content.text).toBe('async')

      const stopped = await dispatcher.dispatch('electron_stop', { sessionId })
      expect(stopped.ok).toBe(true)
    },
    60_000,
  )
})
