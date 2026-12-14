/**
 * Launch-time native instrumentation (ADR-020) — the shim-main mechanism for the Playwright transport.
 *
 * Electron keeps no registry of `Tray` instances and a tray is configured at app startup, so a hook
 * armed AFTER launch (the notification model) would miss it. To read tray state the hook must be in place
 * BEFORE the app's own main runs. When a session opts in (`LaunchOptions.instrumentNative`), the transport
 * launches a generated SHIM main (a `.cjs` written to a temp file) as `args[0]` instead of the app's real
 * main. The shim:
 *
 *   1. synchronously runs {@link TRAY_HOOK_BODY} against `require('electron')`, patching `Tray`
 *      (constructor wrap + prototype-setter patches + destroy cleanup) into a registry on
 *      `globalThis.__stagewright_trayRegistry`, then
 *   2. `import()`s the app's real main (which handles BOTH a CommonJS and an ESM main).
 *
 * Because (1) runs before (2), the real main's `require('electron').Tray` resolves to the patched class
 * even if the app destructures `const { Tray } = require('electron')` at import. The shim is fixed,
 * transport-owned code — it runs NO agent-supplied JavaScript. The hook logic is authored as a
 * self-contained source STRING ({@link TRAY_HOOK_BODY}) with no outer-scope refs, so it has no
 * dependencies to drop (the B5 concern that forces the renderer walker to be bundled does not apply), and
 * the SAME string is embedded in the shim AND unit-tested directly via `new Function`.
 *
 * @module
 */

import { pathToFileURL } from 'node:url'

/** The registry key the hook populates and {@link PlaywrightSession.getTrays} reads. */
export const TRAY_REGISTRY_GLOBAL = '__stagewright_trayRegistry'

/**
 * The tray-hook installer body. Given `electron` (the module) and `host` (the object to hang the registry
 * on — `globalThis` at runtime), it patches `electron.Tray` so every live tray and its tooltip / title /
 * image / context-menu state is recorded into `host[TRAY_REGISTRY_GLOBAL]` as `{ inst, rec }` entries
 * (the `rec` is the JSON-serialisable {@link NativeTray}); `destroy()` removes the entry. Exported as a
 * string so it is BOTH embedded in the launch shim and runnable in tests via `new Function('electron',
 * 'host', TRAY_HOOK_BODY)`.
 */
export const TRAY_HOOK_BODY = `
try {
  var OrigTray = electron && electron.Tray
  if (typeof OrigTray !== 'function') return
  var registry = []
  host[${JSON.stringify(TRAY_REGISTRY_GLOBAL)}] = registry
  var str = function (v) { return typeof v === 'string' ? v : '' }
  var serializeItem = function (raw) {
    if (raw === null || typeof raw !== 'object') return null
    var rawType = str(raw.type)
    var type =
      rawType === 'separator' || rawType === 'submenu' || rawType === 'checkbox' ||
      rawType === 'radio' || rawType === 'header' || rawType === 'palette' ? rawType : 'normal'
    var item = { label: str(raw.label), type: type, enabled: raw.enabled !== false, visible: raw.visible !== false }
    if (typeof raw.id === 'string' && raw.id !== '') item.id = raw.id
    if (typeof raw.role === 'string' && raw.role !== '') item.role = raw.role
    if (typeof raw.accelerator === 'string' && raw.accelerator !== '') item.accelerator = raw.accelerator
    if (item.type === 'checkbox' || item.type === 'radio') item.checked = raw.checked === true
    if (typeof raw.sublabel === 'string' && raw.sublabel !== '') item.sublabel = raw.sublabel
    if (typeof raw.toolTip === 'string' && raw.toolTip !== '') item.toolTip = raw.toolTip
    var sub = raw.submenu && raw.submenu.items
    if (Array.isArray(sub)) item.submenu = sub.map(serializeItem).filter(Boolean)
    return item
  }
  var serializeMenu = function (menu) {
    if (menu === null || typeof menu !== 'object' || !Array.isArray(menu.items)) return undefined
    return { items: menu.items.map(serializeItem).filter(Boolean) }
  }
  var nextId = 0
  var recFor = function (inst) {
    for (var i = 0; i < registry.length; i++) if (registry[i].inst === inst) return registry[i].rec
    var rec = { id: nextId++, hasImage: false }
    registry.push({ inst: inst, rec: rec })
    return rec
  }
  var removeFor = function (inst) {
    for (var i = 0; i < registry.length; i++) {
      if (registry[i].inst === inst) {
        registry.splice(i, 1)
        return
      }
    }
  }
  var patch = function (name, apply) {
    var orig = OrigTray.prototype[name]
    if (typeof orig !== 'function') return
    OrigTray.prototype[name] = function () {
      var result = orig.apply(this, arguments)
      try { apply(recFor(this), arguments) } catch (e) {}
      return result
    }
  }
  patch('setToolTip', function (rec, args) { if (typeof args[0] === 'string') rec.toolTip = args[0] })
  patch('setTitle', function (rec, args) { if (typeof args[0] === 'string') rec.title = args[0] })
  patch('setImage', function (rec, args) { rec.hasImage = args.length > 0 && args[0] != null })
  patch('setContextMenu', function (rec, args) {
    var menu = serializeMenu(args[0])
    if (menu !== undefined) rec.menu = menu; else delete rec.menu
  })
  var origDestroy = OrigTray.prototype.destroy
  if (typeof origDestroy === 'function') {
    OrigTray.prototype.destroy = function () {
      var result = origDestroy.apply(this, arguments)
      try { removeFor(this) } catch (e) {}
      return result
    }
  }
  try {
    var TrayWrapper = function () {
      var inst = new (Function.prototype.bind.apply(OrigTray, [null].concat(Array.prototype.slice.call(arguments))))()
      var rec = recFor(inst)
      if (arguments.length > 0 && arguments[0] != null) rec.hasImage = true
      return inst
    }
    TrayWrapper.prototype = OrigTray.prototype
    Object.setPrototypeOf(TrayWrapper, OrigTray)
    Object.defineProperty(electron, 'Tray', { value: TrayWrapper, configurable: true, writable: true })
  } catch (e) {}
} catch (e) {
  // Instrumentation must never break the app's launch.
}
`

/** The global key the notification hook installs its capture state on; read by the notification seam. */
export const NOTIFICATION_REGISTRY_GLOBAL = '__stagewright_notificationCapture'

/**
 * The notification-hook installer body, run by the launch shim at t=0 (before the app's main). Given
 * `electron` (the module) and `host` (the object to hang the capture state on — `globalThis` at runtime),
 * it patches `electron.Notification.prototype.show` so EVERY shown notification's data fields are recorded
 * into a bounded ring buffer on `host[NOTIFICATION_REGISTRY_GLOBAL]`. The notification seam's
 * `startNotificationCapture` ADOPTS this state when it exists (an instrumented session) and otherwise
 * installs an inline hook that MUST mirror this record shape exactly — keep the two in sync.
 *
 * It records UNFILTERED (the `titleContains` filter is unknown at t=0 and is applied at READ time by
 * {@link PlaywrightSession.capturedNotifications}). Each record carries an internal monotonic `_seq`; on
 * arm the seam snapshots `state.armedSeq`, so a record with `_seq < armedSeq` was shown BEFORE the agent
 * armed (a t=0 / startup notification) and is reported with `beforeArm: true`. The installer is idempotent
 * (`host[KEY]` already set ⇒ no-op), so the launch shim and a later arm never double-patch. It calls the
 * original `show` FIRST, so recording can never suppress the app's own notification. A prototype patch
 * (not a constructor swap) survives `const { Notification } = require('electron')`. Exported as a string so
 * it is BOTH embedded in the launch shim and runnable in tests via `new Function('electron', 'host', BODY)`.
 */
export const NOTIFICATION_HOOK_BODY = `
try {
  var Notif = electron && electron.Notification
  var proto = Notif && Notif.prototype
  if (!proto || typeof proto.show !== 'function') return
  var KEY = ${JSON.stringify(NOTIFICATION_REGISTRY_GLOBAL)}
  if (host[KEY] !== undefined) return
  var CAP = 1000
  var buffer = []
  var origShow = proto.show
  var state = { buffer: buffer, origShow: origShow, active: true, needle: undefined, nextSeq: 0, armedSeq: undefined }
  var patchedShow = function () {
    var result = origShow.apply(this, arguments)
    if (!state.active) return result
    try {
      var title = typeof this.title === 'string' ? this.title : ''
      var rec = { title: title, at: Date.now(), _seq: state.nextSeq++ }
      if (typeof this.body === 'string' && this.body !== '') rec.body = this.body
      if (typeof this.subtitle === 'string' && this.subtitle !== '') rec.subtitle = this.subtitle
      if (typeof this.silent === 'boolean') rec.silent = this.silent
      var u = this.urgency
      if (u === 'normal' || u === 'critical' || u === 'low') rec.urgency = u
      buffer.push(rec)
      if (buffer.length > CAP) buffer.shift()
    } catch (e) {}
    return result
  }
  state.patchedShow = patchedShow
  proto.show = patchedShow
  host[KEY] = state
} catch (e) {
  // Instrumentation must never break the app's own notification.
}
`

/** The global key the file-dialog hook keeps its queue and events on; read by the file-dialog seam. */
export const FILE_DIALOG_REGISTRY_GLOBAL = '__stagewright_fileDialogs'

/**
 * The file-dialog hook installer body. Given `electron`, `host` (`globalThis` at runtime) and `phase`
 * (`'launch'` from the shim, `'arm'` from the seam), it wraps the four `dialog` open/save functions.
 * Unarmed, they call the real dialog; armed, each call takes the next queued answer (FIFO), is cancelled
 * when the queue is empty or the next answer is of the other kind, and is recorded. Idempotent, and
 * runnable in tests via `new Function('electron', 'host', 'phase', FILE_DIALOG_HOOK_BODY)`.
 */
export const FILE_DIALOG_HOOK_BODY = `
try {
  var dialog = electron && electron.dialog
  if (!dialog || typeof dialog.showOpenDialog !== 'function') return
  var KEY = ${JSON.stringify(FILE_DIALOG_REGISTRY_GLOBAL)}
  if (host[KEY] !== undefined) return
  var CAP = 200
  var state = { armed: false, queue: [], events: [], hookedAt: phase }
  var pick = function (options) {
    var out = {}
    if (!options || typeof options !== 'object') return out
    var keys = ['title', 'defaultPath', 'buttonLabel', 'message', 'nameFieldLabel']
    keys.forEach(function (key) {
      if (typeof options[key] === 'string') out[key] = options[key]
    })
    if (Array.isArray(options.filters)) {
      out.filters = options.filters
        .filter(function (f) { return f && typeof f === 'object' })
        .map(function (f) {
          return {
            name: typeof f.name === 'string' ? f.name : '',
            extensions: Array.isArray(f.extensions)
              ? f.extensions.filter(function (e) { return typeof e === 'string' })
              : [],
          }
        })
    }
    if (Array.isArray(options.properties)) {
      out.properties = options.properties.filter(function (p) { return typeof p === 'string' })
    }
    return out
  }
  var next = function (kind) {
    var head = state.queue[0]
    if (head === undefined) return { answer: { kind: 'cancel' }, reason: 'queue_empty' }
    if (head.kind === 'cancel') { state.queue.shift(); return { answer: head } }
    if (head.kind !== kind) return { answer: { kind: 'cancel' }, reason: 'kind_mismatch' }
    state.queue.shift()
    return { answer: head }
  }
  var wrap = function (name, kind, sync) {
    var original = dialog[name]
    if (typeof original !== 'function') return
    dialog[name] = function () {
      if (!state.armed) return original.apply(this, arguments)
      var args = Array.prototype.slice.call(arguments)
      var hasWindow = args.length > 1 || (args[0] && typeof args[0].getTitle === 'function')
      var win = hasWindow ? args[0] : undefined
      var decided = next(kind)
      var event = { kind: kind, sync: sync, options: pick(hasWindow ? args[1] : args[0]), answer: decided.answer, at: Date.now() }
      try {
        if (win && typeof win.getTitle === 'function') event.window = win.getTitle()
      } catch (e) {}
      if (decided.reason) event.reason = decided.reason
      var answer = decided.answer
      var multi = event.options.properties && event.options.properties.indexOf('multiSelections') !== -1
      if (answer.kind === 'open' && answer.paths.length > 1 && !multi) event.warning = 'multiple_paths'
      state.events.push(event)
      if (state.events.length > CAP) state.events.shift()
      if (kind === 'open') {
        var paths = answer.kind === 'open' ? answer.paths.slice() : []
        if (sync) return answer.kind === 'open' ? paths : undefined
        return Promise.resolve({ canceled: answer.kind !== 'open', filePaths: paths })
      }
      var path = answer.kind === 'save' ? answer.path : ''
      if (sync) return path
      return Promise.resolve({ canceled: answer.kind !== 'save', filePath: path })
    }
  }
  wrap('showOpenDialog', 'open', false)
  wrap('showOpenDialogSync', 'open', true)
  wrap('showSaveDialog', 'save', false)
  wrap('showSaveDialogSync', 'save', true)
  host[KEY] = state
} catch (e) {
  // Instrumentation must never break the app's own dialogs.
}
`

/**
 * Arm body over `(electron, host, arg)`: install the hook unless the launch shim did, then queue
 * `arg.responses` (replacing the queue and events unless `arg.append`) and arm. Null without a dialog.
 */
export const ARM_FILE_DIALOGS_BODY = `
(function (electron, host, phase) {${FILE_DIALOG_HOOK_BODY}})(electron, host, 'arm')
var state = host[${JSON.stringify(FILE_DIALOG_REGISTRY_GLOBAL)}]
if (!state) return null
if (!arg.append) {
  state.queue = []
  state.events = []
}
arg.responses.forEach(function (response) { state.queue.push(response) })
state.armed = true
return { pending: state.queue.length, hooked: state.hookedAt }
`

/** State body over `(electron, host, arg)`; with `arg.disarm`, dialogs reach the OS again and it clears. */
export const FILE_DIALOG_STATE_BODY = `
var state = host[${JSON.stringify(FILE_DIALOG_REGISTRY_GLOBAL)}]
if (!state) return { armed: false, pending: 0, events: [] }
var result = { armed: state.armed, pending: state.queue.length, events: state.events.slice() }
if (arg.disarm) {
  state.armed = false
  state.queue = []
  state.events = []
  result.armed = false
}
return result
`

/** The global WeakMap key tracking MenuItem click registration (`true` or Electron's default wrapper ref). */
export const MENU_CLICK_REGISTRY_GLOBAL = '__stagewright_menuClickRegistry'

/**
 * The menu-click hook installer body, run by the launch shim at t=0.
 * Electron 45+ constructs MenuItem natively with a fixed own-property layout, so an inert item and
 * an item with an app-supplied `click` are indistinguishable after construction. Wrapping
 * `Menu.buildFromTemplate` (and `MenuItem` when configurable) records `true` when the app supplied
 * `click`, or Electron's initial default `click` reference otherwise, in a WeakMap on
 * `host[MENU_CLICK_REGISTRY_GLOBAL]` so post-creation `item.click = fn` assignments are still seen.
 */
export const MENU_HOOK_BODY = `
try {
  var Menu = electron && electron.Menu
  if (!Menu || typeof Menu.buildFromTemplate !== 'function') return
  var KEY = ${JSON.stringify(MENU_CLICK_REGISTRY_GLOBAL)}
  if (host[KEY] !== undefined) return
  var OrigMenuItem = electron && typeof electron.MenuItem === 'function' ? electron.MenuItem : null
  var registry = new WeakMap()
  var recordItem = function (item, hasAppClick) {
    if (!item || typeof item !== 'object' || registry.has(item)) return
    registry.set(item, hasAppClick ? true : typeof item.click === 'function' ? item.click : null)
  }
  var isMenuItemInstance = function (tmpl, item) {
    return tmpl === item || (OrigMenuItem !== null && tmpl instanceof OrigMenuItem)
  }
  var origBuild = Menu.buildFromTemplate
  var recordList = function (template, items) {
    if (!Array.isArray(template) || !Array.isArray(items)) return
    var hasReorderOrRole = false
    for (var k = 0; k < template.length; k++) {
      var entry = template[k]
      if (
        entry &&
        typeof entry === 'object' &&
        (entry.before || entry.after || entry.beforeGroupContaining || entry.afterGroupContaining || entry.role)
      ) {
        hasReorderOrRole = true
        break
      }
    }
    var aligned = !hasReorderOrRole && template.length === items.length
    var matched = new Array(template.length)
    if (aligned) {
      for (var a = 0; a < template.length; a++) matched[a] = items[a]
    } else {
      var used = new Set()
      // Pass 0: pre-constructed MenuItem instances passed verbatim into the template.
      for (var p0 = 0; p0 < template.length; p0++) {
        var t0 = template[p0]
        if (!t0 || typeof t0 !== 'object') continue
        for (var j0 = 0; j0 < items.length; j0++) {
          if (used.has(j0)) continue
          if (items[j0] === t0) {
            matched[p0] = items[j0]
            used.add(j0)
            break
          }
        }
      }
      // Pass 1: exact id matches first so id-less siblings cannot steal a reordered id item,
      // and entries with an explicit id never fall through to a wrong-id label match.
      for (var p1 = 0; p1 < template.length; p1++) {
        if (matched[p1] !== undefined) continue
        var t1 = template[p1]
        if (!t1 || typeof t1 !== 'object' || typeof t1.id !== 'string' || t1.id === '') continue
        for (var j1 = 0; j1 < items.length; j1++) {
          if (used.has(j1)) continue
          var c1 = items[j1]
          if (c1 && typeof c1 === 'object' && c1.id === t1.id) {
            matched[p1] = c1
            used.add(j1)
            break
          }
        }
      }
      // Pass 2: remaining entries without id — match roles (reserving their slot & submenus),
      // then label (+ optional type), then type-only entries (e.g. separators).
      for (var p2 = 0; p2 < template.length; p2++) {
        if (matched[p2] !== undefined) continue
        var t2 = template[p2]
        if (!t2 || typeof t2 !== 'object') continue
        if (typeof t2.id === 'string' && t2.id !== '') continue
        if (typeof t2.role === 'string' && t2.role !== '') {
          var wantRole = t2.role.toLowerCase()
          var wantLabel = typeof t2.label === 'string' && t2.label !== '' ? t2.label : null
          var fallbackRoleIdx = -1
          var fallbackLabelIdx = -1
          for (var j2 = 0; j2 < items.length; j2++) {
            if (used.has(j2)) continue
            var c2 = items[j2]
            if (!c2 || typeof c2 !== 'object') continue
            if (typeof c2.role === 'string' && c2.role.toLowerCase() === wantRole) {
              if (wantLabel !== null && c2.label === wantLabel) {
                matched[p2] = c2
                used.add(j2)
                fallbackRoleIdx = -2
                break
              }
              if (fallbackRoleIdx === -1) fallbackRoleIdx = j2
            } else if (wantLabel !== null && fallbackLabelIdx === -1 && c2.label === wantLabel) {
              fallbackLabelIdx = j2
            }
          }
          if (fallbackRoleIdx >= 0) {
            matched[p2] = items[fallbackRoleIdx]
            used.add(fallbackRoleIdx)
          } else if (fallbackRoleIdx === -1 && fallbackLabelIdx >= 0) {
            matched[p2] = items[fallbackLabelIdx]
            used.add(fallbackLabelIdx)
          }
          continue
        }
        if (typeof t2.label === 'string') {
          for (var j3 = 0; j3 < items.length; j3++) {
            if (used.has(j3)) continue
            var c3 = items[j3]
            if (!c3 || typeof c3 !== 'object') continue
            if (c3.label === t2.label && (typeof t2.type !== 'string' || c3.type === t2.type)) {
              matched[p2] = c3
              used.add(j3)
              break
            }
          }
          continue
        }
        if (typeof t2.type === 'string' && t2.type !== '') {
          for (var j4 = 0; j4 < items.length; j4++) {
            if (used.has(j4)) continue
            var c4 = items[j4]
            if (c4 && typeof c4 === 'object' && c4.type === t2.type) {
              matched[p2] = c4
              used.add(j4)
              break
            }
          }
        }
      }
    }
    for (var i = 0; i < template.length; i++) {
      var tmpl = template[i]
      var item = matched[i]
      if (!tmpl || typeof tmpl !== 'object' || !item || typeof item !== 'object') continue
      if (!isMenuItemInstance(tmpl, item)) {
        recordItem(item, typeof tmpl.click === 'function')
      }
      if (Array.isArray(tmpl.submenu) && item.submenu && Array.isArray(item.submenu.items)) {
        recordList(tmpl.submenu, item.submenu.items)
      }
    }
  }
  var patchedBuild = function (template) {
    var menu = origBuild.apply(this, arguments)
    try {
      if (menu && Array.isArray(menu.items)) recordList(template, menu.items)
    } catch (e) {}
    return menu
  }
  var buildPatched = false
  try {
    Menu.buildFromTemplate = patchedBuild
    buildPatched = Menu.buildFromTemplate === patchedBuild
  } catch (e) {}
  var menuItemPatched = false
  if (OrigMenuItem !== null) {
    try {
      var MenuItemWrapper = function (options) {
        var inst = new (Function.prototype.bind.apply(
          OrigMenuItem,
          [null].concat(Array.prototype.slice.call(arguments)),
        ))()
        try {
          recordItem(inst, Boolean(options && typeof options === 'object' && typeof options.click === 'function'))
        } catch (e) {}
        return inst
      }
      MenuItemWrapper.prototype = OrigMenuItem.prototype
      Object.setPrototypeOf(MenuItemWrapper, OrigMenuItem)
      Object.defineProperty(electron, 'MenuItem', { value: MenuItemWrapper, configurable: true, writable: true })
      menuItemPatched = electron.MenuItem === MenuItemWrapper
    } catch (e) {}
  }
  if (buildPatched || menuItemPatched) {
    host[KEY] = registry
  }
} catch (e) {
  // Instrumentation must never break the app's own menu construction.
}
`

/**
 * Build the self-contained shim-main source (CommonJS) that runs {@link TRAY_HOOK_BODY},
 * {@link NOTIFICATION_HOOK_BODY}, {@link FILE_DIALOG_HOOK_BODY}, and {@link MENU_HOOK_BODY}, then loads `realMainPath`. The real main is embedded as a `file://` URL
 * so the shim's dynamic `import()` resolves a CommonJS or an ESM main identically.
 */
export function buildInstrumentationShim(realMainPath: string): string {
  // The hook bodies are compile-time constants (no untrusted interpolation). `realMainPath` is the
  // operator's own preflighted launch entry (absolute, existing, inside --app-root); it is JSON-escaped
  // into a string LITERAL and written to a file Electron runs — it is never passed to `new Function`/eval.
  const realMainUrl = pathToFileURL(realMainPath).href
  return `'use strict'
// Stagewright launch-time native instrumentation shim. Generated per launch; do not edit.
try {
  (function (electron, host) {${TRAY_HOOK_BODY}})(require('electron'), globalThis)
} catch (e) {
  console.error('[stagewright] native tray instrumentation failed:', e)
}
try {
  (function (electron, host) {${NOTIFICATION_HOOK_BODY}})(require('electron'), globalThis)
} catch (e) {
  console.error('[stagewright] native notification instrumentation failed:', e)
}
try {
  (function (electron, host, phase) {${FILE_DIALOG_HOOK_BODY}})(require('electron'), globalThis, 'launch')
} catch (e) {
  console.error('[stagewright] native file-dialog instrumentation failed:', e)
}
try {
  (function (electron, host) {${MENU_HOOK_BODY}})(require('electron'), globalThis)
} catch (e) {
  console.error('[stagewright] native menu instrumentation failed:', e)
}
import(${JSON.stringify(realMainUrl)}).catch(function (err) {
  // The real main failed to load/execute. Exit non-zero so the launch fails fast and transparently:
  // continuing would leave Electron alive with no window, surfacing as a LAUNCH_TIMEOUT that hides the
  // real cause. The stderr above carries the original error for the operator.
  console.error('[stagewright] failed to load the instrumented app main:', err)
  process.exit(1)
})
`
}
