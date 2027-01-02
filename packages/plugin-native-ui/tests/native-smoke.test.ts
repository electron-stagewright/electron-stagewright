/**
 * Real-Electron native-UI smoke (ADR-019) — drives the actual Playwright transport native-UI seam
 * (`electronApp.evaluate` over `Menu.getApplicationMenu()`) end to end against a fixture that sets a
 * known application menu: reads the whole menu and asserts the interesting fields serialize — a checked
 * checkbox with an accelerator, a disabled item, and role-based items (`reload`, `quit`) found by role.
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1` (with `electron` + `playwright` installed). Skipped by
 * default so `pnpm test` stays fast and headless-CI-safe. No eval opt-in is needed — menu access rides
 * the transport seam (a fixed serializer/walker), not agent eval.
 *
 * @module
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createServer, type NativeMenu, type NativeMenuItem } from '@electron-stagewright/core'
import { afterAll, describe, expect, it } from 'vite-plus/test'

import nativeUiPlugin from '../src/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'menu-app',
  'main.js',
)

const closers: Array<() => Promise<void>> = []
afterAll(async () => {
  await Promise.all(closers.splice(0).map((c) => c().catch(() => undefined)))
})

interface MenuEnvelope {
  readonly ok: boolean
  readonly menu: NativeMenu | null
}

interface ItemEnvelope {
  readonly ok: boolean
  readonly found: boolean
  readonly item?: NativeMenuItem
}

interface InvokeEnvelope {
  readonly ok: boolean
  readonly invoked: boolean
  readonly reason?: string
}

describe('native-ui plugin smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'reads the menu/trays, invokes a menu item + a tray event with real side effects, and captures a notification',
    async () => {
      const server = await createServer({ plugins: [nativeUiPlugin] })
      closers.push(() => server.close())

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
        instrumentNative: true,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      expect(launched.ok).toBe(true)
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      // The whole menu reads back with a top-level View submenu.
      const full = (await server.dispatcher.dispatch('native_menu', {
        sessionId,
      })) as unknown as MenuEnvelope
      expect(full.ok).toBe(true)
      const view = full.menu?.items.find((i) => i.label === 'View')
      expect(view?.type).toBe('submenu')

      // The checkbox keeps its checked state + accelerator.
      const dark = (await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['View', 'Dark Mode'],
      })) as unknown as ItemEnvelope
      expect(dark.found).toBe(true)
      expect(dark.item?.type).toBe('checkbox')
      expect(dark.item?.checked).toBe(true)
      expect(dark.item?.accelerator).toContain('D')

      // The disabled item reports enabled:false.
      const frozen = (await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['View', 'Frozen'],
      })) as unknown as ItemEnvelope
      expect(frozen.item?.enabled).toBe(false)

      // Role-based items (no explicit label) are findable by role.
      const quit = (await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['Help', 'quit'],
      })) as unknown as ItemEnvelope
      expect(quit.found).toBe(true)
      expect(quit.item?.role).toBe('quit')

      // Invoking File > Mark fires its handler, which writes a sentinel into the page — proving the
      // handler actually ran, not just that invoked:true came back.
      const marked = (await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'invoke',
        path: ['File', 'Mark'],
      })) as unknown as InvokeEnvelope
      expect(marked.invoked).toBe(true)
      const sentinel = (await server.dispatcher.dispatch('electron_expect_text', {
        sessionId,
        selector: '#invoked',
        contains: 'INVOKED',
      })) as { ok?: boolean }
      expect(sentinel.ok).toBe(true)

      // A built-in role item cannot be invoked programmatically — it refuses with reason 'role'.
      const roleInvoke = (await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'invoke',
        path: ['Help', 'quit'],
      })) as unknown as InvokeEnvelope
      expect(roleInvoke.invoked).toBe(false)
      expect(roleInvoke.reason).toBe('role')

      // An item with no click option still carries Electron's default click wrapper — validate against
      // REAL Electron that the app-defined-click heuristic reports no_handler, not a false invoked:true
      // (the heuristic is otherwise only exercised against the fake menu in the unit tests).
      const inertInvoke = (await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'invoke',
        path: ['File', 'Inert'],
      })) as unknown as InvokeEnvelope
      expect(inertInvoke.invoked).toBe(false)
      expect(inertInvoke.reason).toBe('no_handler')

      // Notification capture end to end: arm, invoke File > Notify (which shows a real notification),
      // then read it back — proving the Notification.prototype.show hook records against real Electron.
      // Because the session was launched with instrumentNative, the t=0 startup notification (shown in
      // app.whenReady, before this arm) is ALSO captured and tagged beforeArm — the t=0 retrofit.
      expect(
        (
          (await server.dispatcher.dispatch('native_notifications', {
            sessionId,
            action: 'start',
          })) as { ok?: boolean }
        ).ok,
      ).toBe(true)
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'invoke',
        path: ['File', 'Notify'],
      })
      const captured = (await server.dispatcher.dispatch('native_notifications', {
        sessionId,
        action: 'stop',
      })) as unknown as {
        count: number
        notifications: Array<{ title: string; body?: string; beforeArm?: boolean }>
      }
      // Both the t=0 startup notification and the post-arm File > Notify one are present.
      expect(captured.count).toBe(2)
      const startup = captured.notifications.find((n) => n.title === 'Welcome back')
      expect(startup).toMatchObject({ body: 'Restored your session', beforeArm: true })
      const saved = captured.notifications.find((n) => n.title === 'Saved')
      expect(saved).toMatchObject({ body: 'All changes saved' })
      expect(saved).not.toHaveProperty('beforeArm') // shown after arming

      // The tray was created at STARTUP, before any agent could arm — proving launch-time
      // instrumentation (instrumentNative) catches the t=0 setup that an after-launch hook would miss.
      const trays = (await server.dispatcher.dispatch('native_tray', {
        sessionId,
      })) as unknown as {
        ok: boolean
        count: number
        trays: Array<{ toolTip?: string; menu?: { items: Array<{ label: string }> } }>
      }
      expect(trays.ok).toBe(true)
      expect(trays.count).toBe(1)
      expect(trays.trays[0]?.toolTip).toBe('Stagewright fixture tray')
      expect(trays.trays[0]?.menu?.items.some((i) => i.label === 'Tray Action')).toBe(true)

      // Firing the tray's click event runs the app's own tray.on('click') handler, which writes a sentinel
      // into the page — proving native_tray invoke reaches the real tray handler (the act half of trays).
      const trayInvoked = (await server.dispatcher.dispatch('native_tray', {
        sessionId,
        action: 'invoke',
        id: 0,
        event: 'click',
      })) as unknown as { ok: boolean; emitted: boolean }
      expect(trayInvoked.ok).toBe(true)
      expect(trayInvoked.emitted).toBe(true)
      const traySentinel = (await server.dispatcher.dispatch('electron_expect_text', {
        sessionId,
        selector: '#tray-clicked',
        contains: 'TRAY_CLICKED',
      })) as { ok?: boolean }
      expect(traySentinel.ok).toBe(true)

      // Firing an event the tray has no handler for is reported, not faked as a successful fire.
      const noListener = (await server.dispatcher.dispatch('native_tray', {
        sessionId,
        action: 'invoke',
        id: 0,
        event: 'double-click',
      })) as unknown as { emitted: boolean; reason?: string }
      expect(noListener.emitted).toBe(false)
      expect(noListener.reason).toBe('no_listener')

      // On an instrumented session the file-dialog hook predates the app's main.
      expect(
        await server.dispatcher.dispatch('native_file_dialog', {
          sessionId,
          action: 'arm',
          responses: [],
        }),
      ).toMatchObject({ ok: true, hooked: 'launch' })

      // Mnemonic matching ('File' -> '&File') and visible preference over hidden duplicate Preferences.
      const visiblePref = (await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['File', 'Preferences'],
      })) as unknown as ItemEnvelope
      expect(visiblePref.found).toBe(true)
      expect(visiblePref.item?.visible).toBe(true)
      const prefInvoke = (await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'invoke',
        path: ['File', 'Preferences'],
      })) as unknown as InvokeEnvelope
      expect(prefInvoke.invoked).toBe(true)
      expect(
        await server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#pref-clicked',
          contains: 'VISIBLE_PREF',
        }),
      ).toMatchObject({ ok: true })

      // Page-mode shortcut emits an actionable note and does not trigger the native Save handler.
      const pageSave = (await server.dispatcher.dispatch('electron_key', {
        sessionId,
        key: 'ControlOrMeta+S',
      })) as { ok: boolean; note?: string }
      expect(pageSave.ok).toBe(true)
      expect(pageSave.note).toContain('Save')
      expect(pageSave.note).toContain('target: "window"')
      const pageZoom = (await server.dispatcher.dispatch('electron_key', {
        sessionId,
        key: 'ControlOrMeta++',
      })) as { ok: boolean; note?: string }
      expect(pageZoom.ok).toBe(true)
      expect(pageZoom.note).toContain('target: "window"')
      expect(
        await server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#shortcut-saved',
          equals: '',
        }),
      ).toMatchObject({ ok: true })

      // Window-mode CmdOrCtrl+S triggers the native Save shortcut and reports menu_item.
      const winSave = (await server.dispatcher.dispatch('electron_key', {
        sessionId,
        key: 'CmdOrCtrl+S',
        target: 'window',
      })) as {
        ok: boolean
        target?: string
        menu_item?: { label: string; accelerator?: string } | null
      }
      expect(winSave).toMatchObject({
        ok: true,
        target: 'window',
        menu_item: { label: 'Save', accelerator: 'CmdOrCtrl+S' },
      })
      expect(
        await server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#shortcut-saved',
          contains: 'SAVED',
        }),
      ).toMatchObject({ ok: true })

      // Window-mode CmdOrCtrl+Plus triggers the built-in zoomIn role and changes webContents zoom.
      const winZoom = (await server.dispatcher.dispatch('electron_key', {
        sessionId,
        key: 'CmdOrCtrl+Plus',
        target: 'window',
      })) as { ok: boolean; target?: string; menu_item?: { role?: string } | null }
      expect(winZoom).toMatchObject({
        ok: true,
        target: 'window',
        menu_item: { role: 'zoomin' },
      })
      await server.dispatcher.dispatch('electron_click', { sessionId, selector: '#read-zoom' })
      expect(
        await server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#zoom-level',
          contains: '0.5',
        }),
      ).toMatchObject({ ok: true })

      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'answers the app’s open and save dialogs from the armed queue',
    async () => {
      const server = await createServer({ plugins: [nativeUiPlugin] })
      closers.push(() => server.close())
      const outDir = await mkdtemp(path.join(tmpdir(), 'stagewright-dialogs-'))
      closers.push(() => rm(outDir, { recursive: true, force: true }))
      const picked = path.join(outDir, 'dump.sql')
      const saved = path.join(outDir, 'export.csv')

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
      })) as { ok: boolean; session_id?: string }
      const sessionId = launched.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')
      const dispatch = (tool: string, args: Record<string, unknown> = {}) =>
        server.dispatcher.dispatch(tool, { sessionId, ...args })

      expect(
        await dispatch('native_file_dialog', {
          action: 'arm',
          responses: [
            { kind: 'open', paths: [picked] },
            { kind: 'save', path: saved },
          ],
        }),
      ).toMatchObject({ ok: true, armed: true, pending: 2, hooked: 'arm' })

      await dispatch('electron_click', { selector: '#open' })
      expect(
        await dispatch('electron_expect_text', { selector: '#picked', contains: 'dump.sql' }),
      ).toMatchObject({ ok: true })
      await dispatch('electron_click', { selector: '#save' })
      expect(
        await dispatch('electron_expect_text', { selector: '#saved', contains: 'export.csv' }),
      ).toMatchObject({ ok: true })
      expect(await readFile(saved, 'utf8')).toBe('id,name\n1,Ada\n')

      // Nothing left in the queue: the next dialog is cancelled instead of opening an OS picker.
      await dispatch('electron_click', { selector: '#open' })
      expect(
        await dispatch('electron_expect_text', { selector: '#picked', contains: 'CANCELLED' }),
      ).toMatchObject({ ok: true })

      expect(await dispatch('native_file_dialog', { action: 'events' })).toMatchObject({
        ok: true,
        armed: true,
        pending: 0,
        count: 3,
        events: [
          {
            kind: 'open',
            sync: false,
            window: 'Native menu fixture',
            options: {
              title: 'Import SQL',
              filters: [{ name: 'SQL', extensions: ['sql'] }],
              properties: ['openFile'],
            },
            answer: { kind: 'open', paths: [picked] },
          },
          {
            kind: 'save',
            sync: true,
            options: { title: 'Export', defaultPath: 'export.csv' },
            answer: { kind: 'save', path: saved },
          },
          { kind: 'open', answer: { kind: 'cancel' }, reason: 'queue_empty' },
        ],
      })

      expect(
        await dispatch('native_file_dialog', {
          action: 'arm',
          responses: [{ kind: 'save', path: 'relative/export.csv' }],
        }),
      ).toMatchObject({ ok: false, code: 'ABSOLUTE_PATH_REQUIRED' })

      expect(await dispatch('native_file_dialog', { action: 'disarm' })).toMatchObject({
        ok: true,
        armed: false,
        count: 3,
      })
      expect((await dispatch('electron_stop')).ok).toBe(true)
    },
    60_000,
  )
})
