/**
 * Integration tests for the native-UI plugin (ADR-019) loaded into a real server. The session transport
 * is a FakeTransport whose FakeSession returns a canned application menu, so the plugin's orchestration —
 * the canAccessNativeUI gate, the relay to the seam, the path lookup (by label OR role), and the
 * null-menu case — is exercised without launching Electron. The real Menu.getApplicationMenu() serializer
 * is covered by the Playwright-session unit test and the gated real-Electron smoke.
 */

import type {
  NativeMenu,
  NativeNotification,
  NativeTray,
  StagewrightServer,
  TransportCapabilities,
} from '@electron-stagewright/core'
import { FakeSession, fullCapabilities, TestLifecycle } from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import packageJson from '../package.json' with { type: 'json' }
import nativeUiPlugin, { isAnswerPath } from '../src/index.js'

/** A representative menu: a top-level View submenu with a checked checkbox + a disabled item + a role. */
const SAMPLE_MENU: NativeMenu = {
  items: [
    {
      label: 'View',
      type: 'submenu',
      enabled: true,
      visible: true,
      submenu: [
        {
          label: 'Dark Mode',
          type: 'checkbox',
          enabled: true,
          visible: true,
          checked: true,
          accelerator: 'CmdOrCtrl+D',
        },
        { label: '', type: 'separator', enabled: true, visible: true },
        { label: 'Reload', role: 'reload', type: 'normal', enabled: false, visible: true },
      ],
    },
    {
      label: 'Help',
      type: 'submenu',
      enabled: true,
      visible: true,
      submenu: [{ label: 'Quit', role: 'quit', type: 'normal', enabled: true, visible: true }],
    },
  ],
}

const lifecycle = new TestLifecycle()
afterEach(() => lifecycle.cleanup())

async function open(
  session: FakeSession,
  opts: { capabilities?: TransportCapabilities } = {},
): Promise<StagewrightServer> {
  const { server } = await lifecycle.createPluginTestServer(nativeUiPlugin, {
    session,
    capabilities: opts.capabilities ?? fullCapabilities(),
  })
  return server
}

async function launch(server: StagewrightServer): Promise<string> {
  return lifecycle.launch(server)
}

describe('native-ui plugin', () => {
  it('advertises the package version through plugin introspection', async () => {
    const server = await open(new FakeSession())
    expect(await server.dispatcher.dispatch('electron_plugins', {})).toMatchObject({
      ok: true,
      plugins: [{ name: 'native', version: packageJson.version }],
    })
  })

  it('relays the application menu from the seam', async () => {
    const session = new FakeSession()
    session.applicationMenu = SAMPLE_MENU
    const server = await open(session)
    const sessionId = await launch(server)
    expect(await server.dispatcher.dispatch('native_menu', { sessionId })).toMatchObject({
      ok: true,
      menu: SAMPLE_MENU,
    })
  })

  it('returns menu null when the app has no application menu', async () => {
    const session = new FakeSession()
    session.applicationMenu = null
    const server = await open(session)
    const sessionId = await launch(server)
    expect(await server.dispatcher.dispatch('native_menu', { sessionId })).toMatchObject({
      ok: true,
      menu: null,
    })
  })

  it('finds an item by label path and reports its state', async () => {
    const session = new FakeSession()
    session.applicationMenu = SAMPLE_MENU
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['View', 'Dark Mode'],
      }),
    ).toMatchObject({
      ok: true,
      found: true,
      item: { label: 'Dark Mode', type: 'checkbox', checked: true, accelerator: 'CmdOrCtrl+D' },
    })
  })

  it('resolves a path segment by role when the label differs (role-based items)', async () => {
    const session = new FakeSession()
    session.applicationMenu = SAMPLE_MENU
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['Help', 'quit'],
      }),
    ).toMatchObject({ ok: true, found: true, item: { role: 'quit', enabled: true } })
  })

  it('reports found false for a path that does not resolve', async () => {
    const session = new FakeSession()
    session.applicationMenu = SAMPLE_MENU
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['View', 'Nonexistent'],
      }),
    ).toMatchObject({ ok: true, found: false })
  })

  it('reports found false for any path when the app has no menu', async () => {
    const session = new FakeSession()
    session.applicationMenu = null
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['View'],
      }),
    ).toMatchObject({ ok: true, found: false })
  })

  it('prefers visible items over hidden duplicates, falls back to hidden paths, strips mnemonics, and matches roles case-insensitively', async () => {
    const session = new FakeSession()
    session.applicationMenu = {
      items: [
        {
          label: '&File',
          type: 'submenu',
          enabled: true,
          visible: true,
          submenu: [
            {
              label: 'Preferences',
              id: 'hidden-pref',
              type: 'normal',
              enabled: true,
              visible: false,
            },
            {
              label: 'Preferences',
              id: 'visible-pref',
              type: 'normal',
              enabled: true,
              visible: true,
            },
            {
              label: 'Hidden Only',
              id: 'hidden-only',
              type: 'normal',
              enabled: true,
              visible: false,
            },
            {
              label: 'Copy && Paste',
              type: 'normal',
              enabled: true,
              visible: true,
            },
            {
              label: 'Zoom In',
              role: 'zoomin',
              type: 'normal',
              enabled: true,
              visible: true,
            },
            {
              label: '&Save',
              type: 'normal',
              enabled: true,
              visible: true,
            },
          ],
        },
        {
          label: '&File',
          type: 'submenu',
          enabled: true,
          visible: false,
          submenu: [
            {
              label: 'Secret',
              id: 'hidden-subtree-secret',
              type: 'normal',
              enabled: true,
              visible: false,
            },
          ],
        },
      ],
    }
    const server = await open(session)
    const sessionId = await launch(server)

    // Visible duplicate wins over earlier hidden duplicate.
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['File', 'Preferences'],
      }),
    ).toMatchObject({ ok: true, found: true, item: { id: 'visible-pref', visible: true } })

    // Hidden-only leaf remains inspectable via action="item".
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['File', 'Hidden Only'],
      }),
    ).toMatchObject({ ok: true, found: true, item: { id: 'hidden-only', visible: false } })

    // Hidden leaf inside a hidden submenu alongside a visible sibling submenu still resolves.
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['File', 'Secret'],
      }),
    ).toMatchObject({
      ok: true,
      found: true,
      item: { id: 'hidden-subtree-secret', visible: false },
    })

    // Mnemonic & stripping and && unescaping work cleanly.
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['File', 'Save'],
      }),
    ).toMatchObject({ ok: true, found: true, item: { label: '&Save' } })
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['File', 'Copy & Paste'],
      }),
    ).toMatchObject({ ok: true, found: true, item: { label: 'Copy && Paste' } })

    // Case-insensitive role match ('zoomIn' -> 'zoomin').
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['File', 'zoomIn'],
      }),
    ).toMatchObject({ ok: true, found: true, item: { role: 'zoomin' } })
  })

  it('bounds backtracking on adversarial deep duplicate-sibling menus and cyclic submenus', async () => {
    const session = new FakeSession()
    // Build a 16-level 3-way branching DAG (3^16 = 43,046,721 paths from 16 nodes) where every
    // node is "Dup" and the target leaf "Missing" does not exist. Without a visit budget this hangs.
    let node: NativeMenu['items'][number] = {
      label: 'Dup',
      type: 'normal',
      enabled: true,
      visible: true,
    }
    for (let depth = 0; depth < 15; depth += 1) {
      node = {
        label: 'Dup',
        type: 'submenu',
        enabled: true,
        visible: true,
        submenu: [node, node, node],
      }
    }
    session.applicationMenu = { items: [node] }
    const server = await open(session)
    const sessionId = await launch(server)

    const start = Date.now()
    const res = await server.dispatcher.dispatch('native_menu', {
      sessionId,
      action: 'item',
      path: [...Array.from({ length: 15 }, () => 'Dup'), 'Missing'],
    })
    expect(res).toMatchObject({ ok: true, found: false })
    expect(Date.now() - start).toBeLessThan(200)

    // Cyclic submenu terminates without RangeError
    const cyclic: {
      label: string
      type: 'submenu'
      enabled: boolean
      visible: boolean
      submenu: unknown[]
    } = {
      label: 'Loop',
      type: 'submenu',
      enabled: true,
      visible: true,
      submenu: [],
    }
    cyclic.submenu.push(cyclic)
    session.applicationMenu = { items: [cyclic] } as unknown as NativeMenu
    await expect(
      server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'item',
        path: ['Loop', 'Loop', 'Missing'],
      }),
    ).resolves.toMatchObject({ ok: true, found: false })
  })

  it('rejects missing, empty, or mismatched menu arguments with BAD_ARGUMENT', async () => {
    const session = new FakeSession()
    session.applicationMenu = SAMPLE_MENU
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_menu', { sessionId, action: 'item', path: [] }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('native_menu', { sessionId, action: 'item' }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'list',
        path: ['View'],
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('rejects a transport that cannot read the native UI with native.UNSUPPORTED', async () => {
    const server = await open(new FakeSession(), {
      capabilities: fullCapabilities({ canAccessNativeUI: false }),
    })
    const sessionId = await launch(server)
    for (const [tool, args] of [
      ['native_menu', { action: 'list' }],
      ['native_menu', { action: 'item', path: ['View'] }],
      ['native_menu', { action: 'invoke', path: ['View'] }],
      ['native_notifications', { action: 'start' }],
      ['native_notifications', { action: 'list' }],
      ['native_notifications', { action: 'stop' }],
      ['native_tray', { action: 'list' }],
      ['native_tray', { action: 'invoke', id: 0, event: 'click' }],
      ['native_file_dialog', { action: 'arm', responses: [] }],
      ['native_file_dialog', { action: 'events' }],
      ['native_file_dialog', { action: 'disarm' }],
    ] as const) {
      expect(await server.dispatcher.dispatch(tool, { sessionId, ...args })).toMatchObject({
        ok: false,
        code: 'native.UNSUPPORTED',
      })
    }
  })

  it('relays an invoke to the seam and echoes the success result', async () => {
    const session = new FakeSession()
    session.invokeResult = { invoked: true, label: 'Save', role: 'save' }
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'invoke',
        path: ['File', 'Save'],
      }),
    ).toMatchObject({ ok: true, invoked: true, label: 'Save', role: 'save' })
    expect(session.invokeCalls).toEqual([['File', 'Save']])
  })

  it('surfaces an invoke refusal reason verbatim', async () => {
    const session = new FakeSession()
    session.invokeResult = { invoked: false, reason: 'role' }
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_menu', {
        sessionId,
        action: 'invoke',
        path: ['Help', 'quit'],
      }),
    ).toMatchObject({ ok: true, invoked: false, reason: 'role' })
  })

  it('rejects an empty or missing invoke path with BAD_ARGUMENT', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_menu', { sessionId, action: 'invoke', path: [] }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('native_menu', { sessionId, action: 'invoke' }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(session.invokeCalls).toEqual([])
  })

  it('returns a wire-serialisable invoke result (no Map/Set/Date round-trip loss)', async () => {
    const session = new FakeSession()
    session.invokeResult = { invoked: true, label: 'Save', role: 'save' }
    const server = await open(session)
    const sessionId = await launch(server)
    const res = (await server.dispatcher.dispatch('native_menu', {
      sessionId,
      action: 'invoke',
      path: ['File', 'Save'],
    })) as unknown as Record<string, unknown>
    expect(JSON.parse(JSON.stringify(res))).toEqual(res)
  })

  it('returns a wire-serialisable menu payload (no Map/Set/Date round-trip loss)', async () => {
    // The menu tree is JSON.stringify'd before reaching the agent; assert it survives a round-trip
    // intact (the repo's documented Map-ships-empty defect class), mirroring the storage/network guards.
    const session = new FakeSession()
    session.applicationMenu = SAMPLE_MENU
    const server = await open(session)
    const sessionId = await launch(server)
    const res = (await server.dispatcher.dispatch('native_menu', { sessionId })) as unknown as {
      menu: unknown
    }
    expect(JSON.parse(JSON.stringify(res.menu))).toEqual(res.menu)
  })

  const SAMPLE_NOTIFICATIONS: NativeNotification[] = [
    { title: 'Saved', body: 'All changes saved', silent: false, at: 1000 },
    { title: 'Error', body: 'Could not connect', urgency: 'critical', at: 2000 },
  ]

  it('arms capture, relays the filter, reads, and stops', async () => {
    const session = new FakeSession()
    session.notifications = SAMPLE_NOTIFICATIONS
    const server = await open(session)
    const sessionId = await launch(server)

    expect(
      await server.dispatcher.dispatch('native_notifications', {
        sessionId,
        action: 'start',
        titleContains: 'Sav',
      }),
    ).toMatchObject({ ok: true, capturing: true })
    expect(session.notificationStartCalls).toEqual([{ titleContains: 'Sav' }])

    expect(await server.dispatcher.dispatch('native_notifications', { sessionId })).toMatchObject({
      ok: true,
      count: 2,
      notifications: SAMPLE_NOTIFICATIONS,
    })

    expect(
      await server.dispatcher.dispatch('native_notifications', { sessionId, action: 'stop' }),
    ).toMatchObject({ ok: true, count: 2, notifications: SAMPLE_NOTIFICATIONS })
    expect(session.notificationStopCalls).toBe(1)
  })

  it('arms with no filter (capture all) when titleContains is omitted', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('native_notifications', { sessionId, action: 'start' })
    expect(session.notificationStartCalls).toEqual([{}])
  })

  it('refuses titleContains on notification list/stop with BAD_ARGUMENT', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)
    for (const action of ['list', 'stop'] as const) {
      expect(
        await server.dispatcher.dispatch('native_notifications', {
          sessionId,
          action,
          titleContains: 'Sav',
        }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    }
  })

  it('refuses a double-arm with native.ALREADY_CAPTURING', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('native_notifications', { sessionId, action: 'start' })
    expect(
      await server.dispatcher.dispatch('native_notifications', { sessionId, action: 'start' }),
    ).toMatchObject({ ok: false, code: 'native.ALREADY_CAPTURING' })
    expect(session.notificationStartCalls).toHaveLength(1)
  })

  it('refuses read/stop before arming with native.NOT_CAPTURING', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)
    for (const action of ['list', 'stop'] as const) {
      expect(
        await server.dispatcher.dispatch('native_notifications', { sessionId, action }),
      ).toMatchObject({
        ok: false,
        code: 'native.NOT_CAPTURING',
      })
    }
    expect(session.notificationStopCalls).toBe(0)
  })

  it('can re-arm after a stop', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('native_notifications', { sessionId, action: 'start' })
    await server.dispatcher.dispatch('native_notifications', { sessionId, action: 'stop' })
    expect(
      await server.dispatcher.dispatch('native_notifications', { sessionId, action: 'start' }),
    ).toMatchObject({ ok: true, capturing: true })
  })

  it('returns a wire-serialisable notifications payload (no Map/Set/Date round-trip loss)', async () => {
    const session = new FakeSession()
    session.notifications = SAMPLE_NOTIFICATIONS
    const server = await open(session)
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('native_notifications', { sessionId, action: 'start' })
    const res = (await server.dispatcher.dispatch('native_notifications', {
      sessionId,
    })) as unknown as { notifications: unknown }
    expect(JSON.parse(JSON.stringify(res.notifications))).toEqual(res.notifications)
  })

  const SAMPLE_TRAYS: NativeTray[] = [
    { id: 0, hasImage: true, toolTip: 'Status: OK', menu: { items: [] } },
    { id: 1, hasImage: false, title: 'Second' },
  ]

  it('relays the trays from the seam', async () => {
    const session = new FakeSession()
    session.trays = SAMPLE_TRAYS
    const server = await open(session)
    const sessionId = await launch(server)
    expect(await server.dispatcher.dispatch('native_tray', { sessionId })).toMatchObject({
      ok: true,
      count: 2,
      trays: SAMPLE_TRAYS,
    })
  })

  it('returns native.NOT_INSTRUMENTED when the session was not instrumented', async () => {
    const session = new FakeSession()
    session.trays = null // a session not launched with instrumentNative
    const server = await open(session)
    const sessionId = await launch(server)
    expect(await server.dispatcher.dispatch('native_tray', { sessionId })).toMatchObject({
      ok: false,
      code: 'native.NOT_INSTRUMENTED',
    })
  })

  it('returns a wire-serialisable trays payload (no Map/Set/Date round-trip loss)', async () => {
    const session = new FakeSession()
    session.trays = SAMPLE_TRAYS
    const server = await open(session)
    const sessionId = await launch(server)
    const res = (await server.dispatcher.dispatch('native_tray', {
      sessionId,
    })) as unknown as { trays: unknown }
    expect(JSON.parse(JSON.stringify(res.trays))).toEqual(res.trays)
  })

  it('relays a tray-invoke to the seam and echoes the success result', async () => {
    const session = new FakeSession()
    session.trayInvokeResult = {
      emitted: true,
      id: 1,
      event: 'right-click',
      tray: { id: 1, hasImage: false, title: 'Second' },
    }
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_tray', {
        sessionId,
        action: 'invoke',
        id: 1,
        event: 'right-click',
      }),
    ).toMatchObject({ ok: true, emitted: true, id: 1, event: 'right-click' })
    expect(session.trayInvokeCalls).toEqual([[1, 'right-click']])
  })

  it('surfaces a tray-invoke refusal reason verbatim', async () => {
    const session = new FakeSession()
    session.trayInvokeResult = { emitted: false, reason: 'no_listener' }
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_tray', {
        sessionId,
        action: 'invoke',
        id: 0,
        event: 'click',
      }),
    ).toMatchObject({ ok: true, emitted: false, reason: 'no_listener' })
  })

  it('returns native.NOT_INSTRUMENTED when invoking on a non-instrumented session', async () => {
    const session = new FakeSession()
    session.trayInvokeResult = null // a session not launched with instrumentNative
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_tray', {
        sessionId,
        action: 'invoke',
        id: 0,
        event: 'click',
      }),
    ).toMatchObject({ ok: false, code: 'native.NOT_INSTRUMENTED' })
  })

  it('rejects bad tray arguments with BAD_ARGUMENT', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('native_tray', {
        sessionId,
        action: 'invoke',
        id: 0,
        event: 'triple-click',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('native_tray', {
        sessionId,
        action: 'invoke',
        id: 0,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('native_tray', {
        sessionId,
        action: 'list',
        id: 0,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(session.trayInvokeCalls).toEqual([])
  })

  it('returns a wire-serialisable tray-invoke result (no Map/Set/Date round-trip loss)', async () => {
    const session = new FakeSession()
    session.trayInvokeResult = {
      emitted: true,
      id: 0,
      event: 'click',
      tray: { id: 0, hasImage: true, toolTip: 'Status', menu: { items: [] } },
    }
    const server = await open(session)
    const sessionId = await launch(server)
    const res = (await server.dispatcher.dispatch('native_tray', {
      sessionId,
      action: 'invoke',
      id: 0,
      event: 'click',
    })) as unknown as Record<string, unknown>
    expect(JSON.parse(JSON.stringify(res))).toEqual(res)
  })

  describe('file dialogs', () => {
    const IN = process.platform === 'win32' ? 'C:\\data\\in.sql' : '/data/in.sql'
    const OUT = process.platform === 'win32' ? 'C:\\out\\export.csv' : '/out/export.csv'

    it('answers the app’s dialogs from the armed queue and reports them', async () => {
      const session = new FakeSession()
      const server = await open(session)
      const sessionId = await launch(server)
      expect(
        await server.dispatcher.dispatch('native_file_dialog', {
          sessionId,
          action: 'arm',
          responses: [
            { kind: 'open', paths: [IN] },
            { kind: 'save', path: OUT },
          ],
        }),
      ).toMatchObject({ ok: true, armed: true, pending: 2, hooked: 'arm' })

      // The app shows its dialogs.
      await expect(
        session.electronDialog['showOpenDialog']?.({ title: 'Import' }),
      ).resolves.toEqual({ canceled: false, filePaths: [IN] })
      expect(session.electronDialog['showSaveDialogSync']?.({})).toBe(OUT)
      await expect(session.electronDialog['showOpenDialog']?.({})).resolves.toMatchObject({
        canceled: true,
      })
      expect(session.osFileDialogs).toEqual([])

      const events = await server.dispatcher.dispatch('native_file_dialog', {
        sessionId,
        action: 'events',
      })
      expect(events).toMatchObject({
        ok: true,
        armed: true,
        pending: 0,
        count: 3,
        events: [
          { kind: 'open', sync: false, options: { title: 'Import' }, answer: { paths: [IN] } },
          { kind: 'save', sync: true, answer: { path: OUT } },
          { kind: 'open', answer: { kind: 'cancel' }, reason: 'queue_empty' },
        ],
      })
      expect(JSON.parse(JSON.stringify(events))).toEqual(events)

      expect(
        await server.dispatcher.dispatch('native_file_dialog', {
          sessionId,
          action: 'disarm',
        }),
      ).toMatchObject({ ok: true, armed: false, count: 3 })
      await session.electronDialog['showOpenDialog']?.({})
      expect(session.osFileDialogs).toEqual(['showOpenDialog'])
    })

    it('appends to the queue when asked', async () => {
      const session = new FakeSession()
      const server = await open(session)
      const sessionId = await launch(server)
      await server.dispatcher.dispatch('native_file_dialog', {
        sessionId,
        action: 'arm',
        responses: [{ kind: 'cancel' }],
      })
      expect(
        await server.dispatcher.dispatch('native_file_dialog', {
          sessionId,
          action: 'arm',
          responses: [{ kind: 'save', path: OUT }],
          append: true,
        }),
      ).toMatchObject({ pending: 2 })
    })

    it('accepts only fixed absolute paths, with a drive or share on Windows', () => {
      expect(isAnswerPath('/data/in.sql', 'darwin')).toBe(true)
      expect(isAnswerPath('data/in.sql', 'linux')).toBe(false)
      expect(isAnswerPath('C:\\data\\in.sql', 'win32')).toBe(true)
      expect(isAnswerPath('c:/data/in.sql', 'win32')).toBe(true)
      expect(isAnswerPath('\\\\server\\share\\in.sql', 'win32')).toBe(true)
      expect(isAnswerPath('\\data\\in.sql', 'win32')).toBe(false)
      expect(isAnswerPath('/data/in.sql', 'win32')).toBe(false)
      expect(isAnswerPath('C:data\\in.sql', 'win32')).toBe(false)
    })

    it('refuses relative paths with ABSOLUTE_PATH_REQUIRED and bad answers with BAD_ARGUMENT', async () => {
      const session = new FakeSession()
      const server = await open(session)
      const sessionId = await launch(server)
      for (const [responses, path] of [
        [[{ kind: 'open', paths: [IN, 'data/in.sql'] }], 'data/in.sql'],
        [[{ kind: 'cancel' }, { kind: 'save', path: './export.csv' }], './export.csv'],
      ] as const) {
        expect(
          await server.dispatcher.dispatch('native_file_dialog', {
            sessionId,
            action: 'arm',
            responses,
          }),
        ).toMatchObject({
          ok: false,
          code: 'ABSOLUTE_PATH_REQUIRED',
          hint: 'Use an absolute path.',
          details: { path },
        })
      }
      for (const responses of [[{ kind: 'open', paths: [] }], [{ kind: 'rename', path: OUT }]]) {
        expect(
          await server.dispatcher.dispatch('native_file_dialog', {
            sessionId,
            action: 'arm',
            responses,
          }),
        ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      }
      expect(
        await server.dispatcher.dispatch('native_file_dialog', { sessionId, action: 'arm' }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(
        await server.dispatcher.dispatch('native_file_dialog', {
          sessionId,
          action: 'arm',
          responses: [],
          append: true,
        }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(isAnswerPath('/data/in\0.sql', 'darwin')).toBe(false)
      expect(
        await server.dispatcher.dispatch('native_file_dialog', {
          sessionId,
          action: 'events',
          responses: [],
        }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(
        await server.dispatcher.dispatch('native_file_dialog', { sessionId, action: 'events' }),
      ).toMatchObject({ armed: false, pending: 0, count: 0 })
    })
  })
})
