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
import type { PostActionObservation } from '../src/tools/observe-action.js'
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
    'observes delayed 500 + DOM update + uncaught error and full navigation on click({ observe: true })',
    async () => {
      const snapshots = new SnapshotStore()
      const transports = new TransportRegistry({ transports: [new PlaywrightElectronTransport()] })
      const dispatcher = new Dispatcher({ sessions, snapshots, transports })
      dispatcher.registerAll([launchTool, snapshotTool, clickTool, stopTool])

      const launched = await dispatcher.dispatch('electron_launch', { main: FIXTURE_MAIN })
      const sessionId = (launched as SuccessResponse & { session_id: string }).session_id
      const managed = sessions.resolve(sessionId)

      await managed.session.startNetworkCapture({ urls: ['https://observe.local/api/'] })
      await managed.session.stubNetwork({
        urls: ['https://observe.local/api/fail'],
        fulfill: {
          status: 500,
          contentType: 'application/json',
          headers: { 'x-secret': 'never-expose' },
          body: '{"secret":"never-expose"}',
        },
        delayMs: 60,
      })
      await managed.session.evaluate(
        'renderer',
        `
        const btn = document.createElement('button');
        btn.id = 'observe-trigger';
        btn.textContent = 'Trigger';
        btn.addEventListener('click', () => {
          fetch('https://observe.local/api/fail').then(() => {
            const h = document.createElement('h2');
            h.textContent = 'Request failed banner';
            document.body.appendChild(h);
          });
          setTimeout(() => {
            throw new Error('observe-smoke-uncaught');
          }, 0);
        });
        document.body.appendChild(btn);

        const navBtn = document.createElement('button');
        navBtn.id = 'observe-nav';
        navBtn.textContent = 'Navigate';
        navBtn.addEventListener('click', () => {
          const next = new URL(location.href);
          next.searchParams.set('observed-nav', '1');
          location.assign(next.href);
        });
        document.body.appendChild(navBtn);
        return true;
        `,
      )
      await dispatcher.dispatch('electron_snapshot', { sessionId })

      const clicked = (await dispatcher.dispatch('electron_click', {
        sessionId,
        selector: '#observe-trigger',
        observe: true,
      })) as SuccessResponse & { observation?: PostActionObservation }
      expect(clicked.ok).toBe(true)
      expect(clicked.observation?.kind).toBe('diff')
      expect(clicked.observation?.network_settled).toBe(true)
      expect(clicked.observation?.diff_text).toContain('Request failed banner')
      expect(
        clicked.observation?.errors.some(
          (e) => e.type === 'pageerror' && e.text.includes('observe-smoke-uncaught'),
        ),
      ).toBe(true)
      expect(clicked.observation?.failed_requests).toEqual([
        expect.objectContaining({
          method: 'GET',
          url: 'https://observe.local/api/fail',
          status: 500,
        }),
      ])
      expect(JSON.stringify(clicked.observation?.failed_requests)).not.toContain('never-expose')

      const navigated = (await dispatcher.dispatch('electron_click', {
        sessionId,
        selector: '#observe-nav',
        observe: true,
      })) as SuccessResponse & { observation?: PostActionObservation }
      expect(navigated.ok).toBe(true)
      expect(navigated.observation?.renderer_reloaded).toBe(true)
      expect(navigated.observation?.kind).toBe('full')
      expect(navigated.observation?.url_changed).toBe(true)
      expect(navigated.observation?.url).toContain('observed-nav=1')

      const stopped = await dispatcher.dispatch('electron_stop', { sessionId })
      expect(stopped.ok).toBe(true)
    },
    60_000,
  )
})
