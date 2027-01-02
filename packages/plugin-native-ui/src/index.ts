/**
 * `@electron-stagewright/plugin-native-ui` — read, assert, invoke, capture, and inspect an Electron
 * app's **native chrome**: the application menu (the macOS menu bar / app menu), the notifications it
 * shows, and launch-time system-tray state, for agent-driven testing (ADR-019, built on the ADR-004
 * plugin contract). Ask "is the *Save* item enabled?", "did *Dark Mode* get checked under *View*?",
 * trigger the action, assert that the app showed a notification, and read tray tooltip/menu state or fire
 * tray events — state, actions, and events that live in the Electron main process, outside the DOM the
 * agent already reads, without agent-supplied JavaScript.
 *
 * Like the network, clock, and storage plugins, the tools ride a dedicated TRANSPORT SEAM (a fixed
 * main-process serializer/walker over `Menu.getApplicationMenu()`, a fixed
 * `Notification.prototype.show` hook, and the opt-in launch-time `Tray` hook from ADR-020), not eval, so
 * this plugin is NOT `--allow-eval` gated. It IS gated on the transport's `canAccessNativeUI` capability
 * (`native.UNSUPPORTED` otherwise). Tools (namespaced by the loader): `native_menu`,
 * `native_notifications`, `native_tray`, `native_file_dialog`.
 *
 * Reading the menu, notification capture, and tray read are observation of app chrome — not a secret
 * surface (menu labels, shown notification text, and tray labels are no more sensitive than user-visible
 * DOM text). Invoking a menu item or tray event modifies app behaviour by firing the app's own handler,
 * bounded by the same capability and plugin opt-in. The application menu is cross-platform (Electron's
 * `Menu` API); the macOS menu bar is its most prominent surface.
 *
 * @module
 */

import {
  defineTool,
  makeError,
  makePluginError,
  makeSuccess,
  readPackageVersion,
  type AnyToolDefinition,
  type NativeMenu,
  type NativeMenuItem,
  type NotificationCaptureFilter,
  type StagewrightPlugin,
  type ToolContext,
  type ToolResult,
  type TransportSession,
} from '@electron-stagewright/core'
import {
  createSessionCleanup,
  requireTransportCapability,
  sessionIdField,
  stripMenuMnemonic,
} from '@electron-stagewright/core/plugin-sdk'
import { posix, win32 } from 'node:path'

import { z } from 'zod'

/** Plugin namespace — must match {@link nativeUiPlugin.name}; the loader prefixes its tools with it. */
const NATIVE_NAMESPACE = 'native'
/** Plugin package version advertised by `electron_plugins`; read from package.json so it cannot drift. */
const NATIVE_PLUGIN_VERSION = readPackageVersion(import.meta.url)
const NATIVE_INTROSPECTION = {
  requirements: { transportCapabilities: ['canAccessNativeUI'] },
} as const

/** The envelope meta a plugin tool threads into `makeSuccess` / `makePluginError`. */
interface PluginMeta {
  readonly startedAt: number
  readonly now: () => number
  readonly session_id?: string
}

/**
 * Resolve the session + assert its transport can access the native UI (`canAccessNativeUI`). Returns the
 * session, or the plugin-error envelope to return instead. Not eval-gated — this is a transport seam.
 */
function requireNativeUI(
  ctx: ToolContext,
  sessionId: string | undefined,
  meta: PluginMeta,
): { session: TransportSession; sessionId: string } | { error: ToolResult } {
  const managed = ctx.sessions.resolve(sessionId)
  const capability = requireTransportCapability(
    managed.transport.capabilities,
    'canAccessNativeUI',
    () =>
      makePluginError('native.UNSUPPORTED', {
        ...meta,
        session_id: managed.id,
        message:
          'This session’s transport cannot access the native UI; use the default Playwright launch transport.',
      }),
  )
  if (!capability.supported) {
    return {
      error: capability.fallback,
    }
  }
  return { session: managed.session, sessionId: managed.id }
}

/**
 * Whether `value` is a fixed absolute path. On Windows, `isAbsolute` also accepts "\\dir" and "/dir",
 * which resolve against the app's current drive, so a drive letter or UNC share is required there.
 */
export function isAnswerPath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  if (value.includes('\0')) return false
  if (platform === 'win32') return win32.isAbsolute(value) && /^([a-zA-Z]:[\\/]|\\\\)/.test(value)
  return posix.isAbsolute(value)
}

/** Build a fresh native-UI plugin whose notification state belongs to one server instance. */
export function createNativeUiPlugin(): StagewrightPlugin {
  type CapturePhase = 'starting' | 'active' | 'stopping'
  const notificationCaptures = new Map<string, CapturePhase>()
  let disposed = false
  const sessionCleanup = createSessionCleanup(
    (sessionId) => notificationCaptures.delete(sessionId),
    () => {
      disposed = true
      notificationCaptures.clear()
    },
  )

  /** Hard visit budget per path-resolution pass so duplicate-sibling submenus cannot blow up exponentially. */
  const MAX_PATH_VISITS = 2000

  /** Walk a label/role path through the menu tree; prefer visible paths first, then fall back to all items. */
  function walkPath(
    items: readonly NativeMenuItem[],
    path: readonly string[],
    index: number,
    visibleOnly: boolean,
    budget: { visited: number },
    inStack: Set<object>,
  ): NativeMenuItem | null {
    const segment = path[index]
    if (segment === undefined || budget.visited >= MAX_PATH_VISITS) return null
    const pool = visibleOnly ? items.filter((i) => i.visible !== false) : items
    const segLower = segment.toLowerCase()
    const exact: NativeMenuItem[] = []
    const fuzzy: NativeMenuItem[] = []
    for (const item of pool) {
      if (item.label === segment || item.role === segment) {
        exact.push(item)
      } else if (
        stripMenuMnemonic(item.label) === segment ||
        (item.role !== undefined && item.role.toLowerCase() === segLower)
      ) {
        fuzzy.push(item)
      }
    }
    const ordered = [...exact, ...fuzzy]
    if (index === path.length - 1) return ordered[0] ?? null
    for (const candidate of ordered) {
      if (budget.visited >= MAX_PATH_VISITS) return null
      if (candidate.submenu === undefined || inStack.has(candidate)) continue
      budget.visited += 1
      inStack.add(candidate)
      const found = walkPath(candidate.submenu, path, index + 1, visibleOnly, budget, inStack)
      inStack.delete(candidate)
      if (found !== null) return found
    }
    return null
  }

  function findByPath(menu: NativeMenu | null, path: readonly string[]): NativeMenuItem | null {
    if (menu === null || path.length === 0) return null
    return (
      walkPath(menu.items, path, 0, true, { visited: 0 }, new Set()) ??
      walkPath(menu.items, path, 0, false, { visited: 0 }, new Set())
    )
  }

  const sessionField = sessionIdField

  /** A non-empty label/role path from the top of the menu down to the target item (shared by find + invoke). */
  const pathSchema = z
    .array(z.string().min(1).max(512))
    .min(1)
    .max(16)
    .describe('Labels or roles from the top of the menu down to the target item.')

  const menuTool: AnyToolDefinition = defineTool({
    name: 'menu',
    title: 'Inspect or invoke the application menu',
    description: [
      'Inspect or invoke the Electron application menu (no eval). action="list" (default) returns the full',
      'menu tree ({ ok, menu }); action="item" resolves one item by `path` ({ ok, found, item? });',
      'action="invoke" triggers an item handler by `path` ({ ok, invoked, label?, role?, reason? }).',
      'Errors: native.UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      action: z
        .enum(['list', 'item', 'invoke'])
        .optional()
        .describe('Menu operation: "list" (default), "item", or "invoke".'),
      path: pathSchema.optional().describe('Label/role path (required for item/invoke).'),
      ...sessionField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const errMeta: PluginMeta = {
        ...meta,
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      }
      const action = args.action ?? 'list'
      if (action === 'list') {
        if (args.path !== undefined) {
          return makeError('BAD_ARGUMENT', {
            ...errMeta,
            message:
              'native_menu action "list" does not accept path; use action: "item" or "invoke".',
          })
        }
        const guard = requireNativeUI(ctx, args.sessionId, meta)
        if ('error' in guard) return guard.error
        const menu = await guard.session.getApplicationMenu()
        return makeSuccess({ menu }, { ...meta, session_id: guard.sessionId })
      }
      const menuPath = args.path
      if (menuPath === undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: `native_menu action "${action}" requires path.`,
        })
      }
      const guard = requireNativeUI(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
      if (action === 'item') {
        const menu = await guard.session.getApplicationMenu()
        const item = findByPath(menu, menuPath)
        return makeSuccess(item !== null ? { found: true, item } : { found: false }, sessionMeta)
      }
      const result = await guard.session.invokeApplicationMenuItem(menuPath)
      return makeSuccess(result, sessionMeta)
    },
  })

  const notificationsTool: AnyToolDefinition = defineTool({
    name: 'notifications',
    title: 'Capture or read native notifications',
    description: [
      'Manage native Notification capture (no eval). Call action="start" first to arm capture (optional',
      'titleContains; also drains beforeArm startup notifications on instrumentNative sessions);',
      'action="list" (default) reads captured notifications; action="stop" disarms and returns them.',
      'Returns: { ok, capturing } (start) or { ok, count, notifications } (list/stop).',
      'Errors: native.UNSUPPORTED, native.ALREADY_CAPTURING, native.NOT_CAPTURING, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      action: z
        .enum(['list', 'start', 'stop'])
        .optional()
        .describe('Notification operation: "list" (default), "start", or "stop".'),
      titleContains: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe('Filter captured notifications by title substring (action="start" only).'),
      ...sessionField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const errMeta: PluginMeta = {
        ...meta,
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      }
      const action = args.action ?? 'list'
      if (action !== 'start' && args.titleContains !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'titleContains is only valid with native_notifications action "start".',
        })
      }
      const guard = requireNativeUI(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
      if (action === 'start') {
        if (notificationCaptures.has(guard.sessionId)) {
          return makePluginError('native.ALREADY_CAPTURING', {
            ...sessionMeta,
            message: `Notification capture is already active on session ${guard.sessionId}; call native_notifications({ action: "stop" }) first.`,
          })
        }
        const filter: NotificationCaptureFilter =
          args.titleContains !== undefined ? { titleContains: args.titleContains } : {}
        // Reserve before awaiting so concurrent starts cannot double-arm the main-process hook.
        notificationCaptures.set(guard.sessionId, 'starting')
        try {
          await guard.session.startNotificationCapture(filter)
        } catch (err) {
          notificationCaptures.delete(guard.sessionId)
          throw err
        }
        if (disposed || !ctx.sessions.has(guard.sessionId)) {
          notificationCaptures.delete(guard.sessionId)
        } else {
          notificationCaptures.set(guard.sessionId, 'active')
        }
        return makeSuccess({ capturing: true }, sessionMeta)
      }
      if (notificationCaptures.get(guard.sessionId) !== 'active') {
        return makePluginError('native.NOT_CAPTURING', {
          ...sessionMeta,
          message:
            action === 'stop'
              ? `No active notification capture on session ${guard.sessionId}; nothing to stop.`
              : `No active notification capture on session ${guard.sessionId}; call native_notifications({ action: "start" }) first.`,
        })
      }
      if (action === 'stop') {
        notificationCaptures.set(guard.sessionId, 'stopping')
        try {
          const notifications = await guard.session.capturedNotifications()
          await guard.session.stopNotificationCapture()
          return makeSuccess({ count: notifications.length, notifications }, sessionMeta)
        } finally {
          notificationCaptures.delete(guard.sessionId)
        }
      }
      const notifications = await guard.session.capturedNotifications()
      return makeSuccess({ count: notifications.length, notifications }, sessionMeta)
    },
  })

  const trayEventSchema = z.enum([
    'click',
    'right-click',
    'double-click',
    'mouse-up',
    'mouse-down',
    'mouse-enter',
    'mouse-leave',
    'balloon-click',
  ])

  const trayTool: AnyToolDefinition = defineTool({
    name: 'tray',
    title: 'Inspect or invoke system-tray icons',
    description: [
      'Inspect or fire events on system-tray icons (requires electron_launch { main, instrumentNative: true }).',
      'action="list" (default) returns { ok, count, trays }; action="invoke" fires `event` on tray `id`',
      'and returns { ok, emitted, id?, event?, tray?, reason? }.',
      'Errors: native.NOT_INSTRUMENTED, native.UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      action: z
        .enum(['list', 'invoke'])
        .optional()
        .describe('Tray operation: "list" (default) or "invoke".'),
      id: z
        .number()
        .int()
        .nonnegative()
        .safe()
        .optional()
        .describe('Tray id (required for invoke).'),
      event: trayEventSchema.optional().describe('Tray event to fire (required for invoke).'),
      ...sessionField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const errMeta: PluginMeta = {
        ...meta,
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      }
      const action = args.action ?? 'list'
      if (action === 'list') {
        if (args.id !== undefined || args.event !== undefined) {
          return makeError('BAD_ARGUMENT', {
            ...errMeta,
            message: 'native_tray action "list" does not accept id or event; use action: "invoke".',
          })
        }
        const guard = requireNativeUI(ctx, args.sessionId, meta)
        if ('error' in guard) return guard.error
        const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
        const trays = await guard.session.getTrays()
        if (trays === null) {
          return makePluginError('native.NOT_INSTRUMENTED', {
            ...sessionMeta,
            message:
              'This session was not launched with native instrumentation; relaunch with electron_launch { instrumentNative: true } to read trays.',
          })
        }
        return makeSuccess({ count: trays.length, trays }, sessionMeta)
      }
      const { id, event } = args
      if (id === undefined || event === undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'native_tray action "invoke" requires both id and event.',
        })
      }
      const guard = requireNativeUI(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
      const result = await guard.session.invokeTrayEvent(id, event)
      if (result === null) {
        return makePluginError('native.NOT_INSTRUMENTED', {
          ...sessionMeta,
          message:
            'This session was not launched with native instrumentation; relaunch with electron_launch { instrumentNative: true } to invoke tray events.',
        })
      }
      return makeSuccess(result, sessionMeta)
    },
  })

  const answerPath = z
    .string()
    .min(1)
    .max(4096)
    .describe('Absolute path (on Windows, with a drive letter or a UNC share).')

  const fileDialogTool: AnyToolDefinition = defineTool({
    name: 'file_dialog',
    title: 'Control native open/save file dialogs',
    description: [
      'Intercept native open/save file dialogs (no eval). action="arm" queues FIFO `responses`',
      '({ kind: "open", paths } | { kind: "save", path } | { kind: "cancel" }, optional `append`);',
      'action="events" reads answered dialogs; action="disarm" restores OS pickers and returns events.',
      'Returns: { ok, armed, pending, hooked?, count?, events? }.',
      'Errors: ABSOLUTE_PATH_REQUIRED, native.UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      action: z
        .enum(['arm', 'events', 'disarm'])
        .describe('File-dialog action: "arm", "events", or "disarm".'),
      responses: z
        .array(
          z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('open'), paths: z.array(answerPath).min(1).max(100) }),
            z.object({ kind: z.literal('save'), path: answerPath }),
            z.object({ kind: z.literal('cancel') }),
          ]),
        )
        .max(100)
        .optional()
        .describe('FIFO answers for action="arm" (empty cancels every dialog).'),
      append: z
        .boolean()
        .optional()
        .describe('Append to queued answers instead of replacing (action="arm" only).'),
      ...sessionField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const errMeta: PluginMeta = {
        ...meta,
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      }
      if (args.action === 'arm') {
        if (args.responses === undefined) {
          return makeError('BAD_ARGUMENT', {
            ...errMeta,
            message: 'native_file_dialog action "arm" requires responses.',
          })
        }
        if (args.append === true && args.responses.length === 0) {
          return makeError('BAD_ARGUMENT', {
            ...errMeta,
            message:
              'native_file_dialog action "arm" with append: true requires at least one response.',
          })
        }
        const relative = args.responses
          .flatMap((response) =>
            response.kind === 'open'
              ? response.paths
              : response.kind === 'save'
                ? [response.path]
                : [],
          )
          .find((value) => !isAnswerPath(value))
        if (relative !== undefined) {
          return makeError('ABSOLUTE_PATH_REQUIRED', {
            ...errMeta,
            message: `Dialog answer paths must be absolute (on Windows, with a drive letter or a UNC share): ${relative}`,
            details: { path: relative },
          })
        }
        const guard = requireNativeUI(ctx, args.sessionId, meta)
        if ('error' in guard) return guard.error
        const result = await guard.session.armFileDialogs(args.responses, {
          append: args.append === true,
        })
        return makeSuccess({ ...result, armed: true }, { ...meta, session_id: guard.sessionId })
      }
      if (args.responses !== undefined || args.append !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: `native_file_dialog action "${args.action}" does not accept responses or append.`,
        })
      }
      const guard = requireNativeUI(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const state =
        args.action === 'events'
          ? await guard.session.fileDialogEvents()
          : await guard.session.disarmFileDialogs()
      return makeSuccess(
        { ...state, count: state.events.length },
        { ...meta, session_id: guard.sessionId },
      )
    },
  })

  return {
    name: NATIVE_NAMESPACE,
    version: NATIVE_PLUGIN_VERSION,
    coreVersionRange: '*',
    introspection: NATIVE_INTROSPECTION,
    errorCodes: {
      UNSUPPORTED: {
        http: 409,
        retryable: false,
        hint: 'This transport cannot access the native UI; use the default Playwright launch transport.',
      },
      ALREADY_CAPTURING: {
        http: 409,
        retryable: false,
        hint: 'Notification capture is already active on this session; call native_notifications({ action: "stop" }) first.',
      },
      NOT_CAPTURING: {
        http: 409,
        retryable: false,
        hint: 'No active notification capture on this session; call native_notifications({ action: "start" }) first.',
      },
      NOT_INSTRUMENTED: {
        http: 409,
        retryable: false,
        hint: 'This session was not launched with native instrumentation; relaunch with electron_launch { instrumentNative: true }.',
      },
    },
    tools: [menuTool, notificationsTool, trayTool, fileDialogTool],
    setup: (_config, context) => {
      sessionCleanup.setup(context)
    },
    teardown: async () => {
      // Forget every session's capture flag. The hook + buffer live in the transport session's main
      // process, which the server stops before plugin teardown.
      sessionCleanup.teardown()
    },
  }
}

/** API 1.1 descriptor; the loader creates a fresh plugin instance for every server. */
export const nativeUiPlugin: StagewrightPlugin = {
  name: NATIVE_NAMESPACE,
  version: NATIVE_PLUGIN_VERSION,
  coreVersionRange: '*',
  get tools() {
    return createNativeUiPlugin().tools ?? []
  },
  get errorCodes() {
    return createNativeUiPlugin().errorCodes ?? {}
  },
  introspection: NATIVE_INTROSPECTION,
  createInstance: createNativeUiPlugin,
}

export default nativeUiPlugin
