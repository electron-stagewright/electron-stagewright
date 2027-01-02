/**
 * Main-process native UI operations for {@link PlaywrightSession}: application menu,
 * notification capture, and launch-instrumented system tray inspection/events (ADR-019/020).
 *
 * @module
 */

import process from 'node:process'

import { StagewrightError } from '../errors/registry.js'
import {
  CANONICAL_KEY_ALIASES,
  MAC_LIFECYCLE_ROLES,
  MAC_NON_NATIVE_ROLES,
  MAC_RESPONDER_ROLE_METHODS,
  parseWindowKey,
} from './key-accelerator.js'
import {
  MENU_CLICK_REGISTRY_GLOBAL,
  NOTIFICATION_REGISTRY_GLOBAL,
  TRAY_REGISTRY_GLOBAL,
} from './native-instrumentation.js'
import type { PWElectronApp } from './playwright-electron-api.js'
import type {
  KeyPressOutcome,
  MenuInvokeResult,
  NativeMenu,
  NativeMenuItem,
  NativeNotification,
  NativeTray,
  NotificationCaptureFilter,
  TrayEventName,
  TrayInvokeResult,
} from './types.js'

export async function readApplicationMenu(app: PWElectronApp): Promise<NativeMenu | null> {
  // The serializer runs in the Electron MAIN process via Playwright's electronApp.evaluate. It MUST be
  // fully self-contained (no closure refs) — Playwright source-extracts the function — so the recursive
  // walker is declared inline. It reads only the data fields (the click handler and Electron-internal
  // refs are never touched), so the result is JSON-serialisable, and surfaces `role` so role-based
  // items with no explicit label stay findable.
  return app.evaluate<NativeMenu | null>((electron) => {
    const menuModule = (electron as { Menu?: { getApplicationMenu?: () => unknown } }).Menu
    const root =
      menuModule !== undefined && typeof menuModule.getApplicationMenu === 'function'
        ? menuModule.getApplicationMenu()
        : null
    if (root === null || root === undefined) return null
    interface RawItem {
      id?: unknown
      label?: unknown
      role?: unknown
      type?: unknown
      accelerator?: unknown
      userAccelerator?: unknown
      getDefaultRoleAccelerator?: () => unknown
      enabled?: unknown
      visible?: unknown
      checked?: unknown
      sublabel?: unknown
      toolTip?: unknown
      submenu?: { items?: unknown } | undefined
    }
    const str = (v: unknown): string => (typeof v === 'string' ? v : '')
    function serializeItem(raw: RawItem): NativeMenuItem {
      const rawType = str(raw.type)
      const type: NativeMenuItem['type'] =
        rawType === 'separator' ||
        rawType === 'submenu' ||
        rawType === 'checkbox' ||
        rawType === 'radio' ||
        rawType === 'header' ||
        rawType === 'palette'
          ? rawType
          : 'normal'
      const item: {
        id?: string
        label: string
        role?: string
        type: NativeMenuItem['type']
        accelerator?: string
        enabled: boolean
        visible: boolean
        checked?: boolean
        sublabel?: string
        toolTip?: string
        submenu?: NativeMenuItem[]
      } = {
        label: str(raw.label),
        type,
        enabled: raw.enabled !== false,
        visible: raw.visible !== false,
      }
      if (typeof raw.id === 'string' && raw.id !== '') item.id = raw.id
      if (typeof raw.role === 'string' && raw.role !== '') item.role = raw.role
      const effectiveAccelerator =
        str(raw.userAccelerator) ||
        str(raw.accelerator) ||
        (typeof raw.getDefaultRoleAccelerator === 'function'
          ? str(raw.getDefaultRoleAccelerator())
          : '')
      if (effectiveAccelerator !== '') item.accelerator = effectiveAccelerator
      if (item.type === 'checkbox' || item.type === 'radio') item.checked = raw.checked === true
      if (typeof raw.sublabel === 'string' && raw.sublabel !== '') item.sublabel = raw.sublabel
      if (typeof raw.toolTip === 'string' && raw.toolTip !== '') item.toolTip = raw.toolTip
      const subItems = raw.submenu?.items
      if (Array.isArray(subItems)) item.submenu = subItems.map((s) => serializeItem(s as RawItem))
      return item
    }
    const items = (root as { items?: unknown }).items
    return { items: Array.isArray(items) ? items.map((i) => serializeItem(i as RawItem)) : [] }
  })
}

export async function invokeApplicationMenu(
  app: PWElectronApp,
  path: readonly string[],
): Promise<MenuInvokeResult> {
  // The walker runs in the Electron MAIN process via electronApp.evaluate and MUST be self-contained
  // (no closure refs). It resolves the path in the LIVE menu (matching each segment by label OR role,
  // like the read), refuses a disabled item, then calls the app's own `click` handler. A throwing
  // handler is re-surfaced as a clean error rather than a raw app stack.
  return app.evaluate<MenuInvokeResult>(
    (electron, payload) => {
      const mod = electron as {
        Menu?: { getApplicationMenu?: () => unknown }
        BrowserWindow?: { getFocusedWindow?: () => unknown; getAllWindows?: () => unknown[] }
      }
      const arg = payload?.arg as { path?: readonly string[]; menuClickKey?: string } | undefined
      const segments = (arg?.path ?? []) as readonly string[]
      const menuClickKey = arg?.menuClickKey
      const clickRegistry =
        typeof menuClickKey === 'string'
          ? (globalThis as Record<string, unknown>)[menuClickKey]
          : undefined
      const root =
        mod.Menu !== undefined && typeof mod.Menu.getApplicationMenu === 'function'
          ? mod.Menu.getApplicationMenu()
          : null
      if (root === null || root === undefined) return { invoked: false, reason: 'not_found' }
      interface RawItem {
        label?: unknown
        role?: unknown
        type?: unknown
        enabled?: unknown
        visible?: unknown
        click?: unknown
        submenu?: unknown
      }
      const stripMnemonic = (value: string): string => value.replace(/&(.)/g, '$1')
      const submenuItems = (raw: RawItem): readonly unknown[] | null => {
        const submenu = raw.submenu
        if (submenu === null || typeof submenu !== 'object') return null
        const nested = (submenu as { items?: unknown }).items
        return Array.isArray(nested) ? nested : null
      }
      const isElectronMenuItem = (raw: RawItem): boolean => {
        const keys = Object.keys(raw as Record<string, unknown>)
        return keys.includes('commandId') || keys.includes('userAccelerator')
      }
      const hasAppDefinedClick = (raw: RawItem): boolean => {
        if (typeof raw.click !== 'function') return false
        if (clickRegistry instanceof WeakMap && clickRegistry.has(raw as object)) {
          const entry = clickRegistry.get(raw as object)
          if (entry === true) return true
          if (entry === false) return false
          return raw.click !== entry
        }
        if (!isElectronMenuItem(raw)) return true
        // Electron 45+ uses a fixed native MenuItem property layout, so key order cannot tell an
        // inert item from a handler. Without launch-time registry data (uninstrumented session or
        // imperatively constructed MenuItem), invoke raw.click rather than running the <= 44 check.
        const electronVersion =
          typeof process !== 'undefined' && process.versions !== undefined
            ? process.versions.electron
            : undefined
        const electronMajor =
          typeof electronVersion === 'string'
            ? Number.parseInt(electronVersion.split('.')[0] ?? '', 10)
            : Number.NaN
        if (!Number.isNaN(electronMajor) && electronMajor >= 45) return true
        // Electron <= 44 installs a default MenuItem.click wrapper after userAccelerator; when the
        // app supplied a click option, Electron preserves that property slot before submenu.
        const keys = Object.keys(raw as Record<string, unknown>)
        const clickIndex = keys.indexOf('click')
        const submenuIndex = keys.indexOf('submenu')
        return clickIndex !== -1 && submenuIndex !== -1 && clickIndex < submenuIndex
      }
      const MAX_PATH_VISITS = 2000
      let pathVisits = 0
      const inStack = new Set<object>()
      const walkInvokePath = (
        list: readonly unknown[],
        index: number,
        disabledAncestor: boolean,
      ): { item: RawItem; disabled: boolean } | null => {
        const seg = segments[index]
        if (seg === undefined || pathVisits >= MAX_PATH_VISITS) return null
        const visible = (list as RawItem[]).filter((i) => i.visible !== false)
        const segLower = seg.toLowerCase()
        const exact: RawItem[] = []
        const fuzzy: RawItem[] = []
        for (const candidate of visible) {
          if (candidate.label === seg || candidate.role === seg) {
            exact.push(candidate)
          } else {
            const label = typeof candidate.label === 'string' ? candidate.label : ''
            const role = typeof candidate.role === 'string' ? candidate.role : ''
            if (stripMnemonic(label) === seg || (role !== '' && role.toLowerCase() === segLower)) {
              fuzzy.push(candidate)
            }
          }
        }
        const ordered = [...exact, ...fuzzy]
        if (index === segments.length - 1) {
          const leaf = ordered[0]
          if (leaf === undefined) return null
          return { item: leaf, disabled: disabledAncestor || leaf.enabled === false }
        }
        for (const candidate of ordered) {
          if (pathVisits >= MAX_PATH_VISITS) return null
          if (inStack.has(candidate as object)) continue
          const nested = submenuItems(candidate)
          if (nested === null) continue
          pathVisits += 1
          inStack.add(candidate as object)
          const found = walkInvokePath(
            nested,
            index + 1,
            disabledAncestor || candidate.enabled === false,
          )
          inStack.delete(candidate as object)
          if (found !== null) return found
        }
        return null
      }
      const rootItems = (root as { items?: unknown }).items
      const resolved =
        segments.length > 0 && Array.isArray(rootItems) ? walkInvokePath(rootItems, 0, false) : null
      if (resolved === null) return { invoked: false, reason: 'not_found' }
      if (resolved.disabled) return { invoked: false, reason: 'disabled' }
      const item = resolved.item
      if (typeof item.role === 'string' && item.role !== '')
        return { invoked: false, reason: 'role' }
      if (item.type === 'submenu' || submenuItems(item) !== null)
        return { invoked: false, reason: 'submenu' }
      if (item.type === 'separator') return { invoked: false, reason: 'separator' }
      if (hasAppDefinedClick(item)) {
        // In parallel smoke runs the app may not be frontmost, so Electron can report no focused
        // window even though the menu belongs to a live single-window app. Fall back to the first app
        // window so handlers that use their `window` argument remain deterministic.
        const focusedWindow =
          mod.BrowserWindow !== undefined &&
          typeof mod.BrowserWindow.getFocusedWindow === 'function'
            ? mod.BrowserWindow.getFocusedWindow()
            : undefined
        const windows =
          mod.BrowserWindow !== undefined && typeof mod.BrowserWindow.getAllWindows === 'function'
            ? mod.BrowserWindow.getAllWindows()
            : []
        const win = focusedWindow ?? windows[0]
        const focusedWebContents =
          win !== null &&
          typeof win === 'object' &&
          'webContents' in win &&
          (win as { webContents?: unknown }).webContents !== undefined
            ? (win as { webContents?: unknown }).webContents
            : undefined
        const clickFn = item.click as (
          event: unknown,
          focusedWindow: unknown,
          focusedWebContents: unknown,
        ) => void
        try {
          clickFn({}, win ?? undefined, focusedWebContents)
        } catch (err) {
          throw new Error(
            'menu item handler threw: ' + (err instanceof Error ? err.message : String(err)),
          )
        }
        const label = typeof item.label === 'string' ? item.label : ''
        return typeof item.role === 'string' && item.role !== ''
          ? { invoked: true, label, role: item.role }
          : { invoked: true, label }
      }
      return { invoked: false, reason: 'no_handler' }
    },
    { body: '', arg: { path, menuClickKey: MENU_CLICK_REGISTRY_GLOBAL } },
  )
}

interface WindowKeyEvalResult {
  readonly dispatched: boolean
  readonly menuItem?: KeyPressOutcome['menuItem']
  readonly reason?: 'target_not_found' | 'no_web_contents' | 'unsupported_role' | 'focus_timeout'
  readonly role?: string
}

/**
 * Dispatch a key chord at the native Electron window/application-menu level.
 *
 * On macOS, `webContents.sendInputEvent` does not trigger `NSMenu` shortcuts, so matched
 * enabled menu items dispatch directly through the menu/responder/lifecycle APIs and unmatched
 * keys fall back to `sendInputEvent`. On Linux/Windows, the target window and webContents are
 * focused before `sendInputEvent` so Electron's Views accelerator table handles the chord.
 */
export async function sendWindowKey(
  app: PWElectronApp,
  targetId: string | undefined,
  key: string,
  platformOverride?: NodeJS.Platform,
  focusTimeoutMs?: number,
): Promise<KeyPressOutcome> {
  const platform = platformOverride ?? process.platform
  const parsed = parseWindowKey(key, platform)
  const boundedFocusTimeoutMs = Math.max(0, focusTimeoutMs ?? 500)
  const result = await app.evaluate<WindowKeyEvalResult>(
    async (electron, payload) => {
      const mod = electron as {
        app?: { quit?: () => void; hide?: () => void }
        Menu?: { getApplicationMenu?: () => unknown }
        BrowserWindow?: {
          fromWebContents?: (wc: unknown) => unknown
          getFocusedWindow?: () => unknown
          getAllWindows?: () => unknown[]
        }
        webContents?: {
          fromDevToolsTargetId?: (id: string) => unknown
          getFocusedWebContents?: () => unknown
        }
      }
      const arg = payload?.arg as {
        targetId?: string
        parsed: {
          keyCode: string
          modifiers: readonly string[]
          canonicalKey: string
          canonicalModifiers: readonly string[]
          shiftKey: boolean
          ctrlKey: boolean
          altKey: boolean
          metaKey: boolean
        }
        platform: string
        focusTimeoutMs: number
        keyAliases: Record<string, string>
        nonNativeRoles: readonly string[]
        responderRoleMethods: Record<string, string>
        lifecycleRoles: readonly string[]
        menuClickKey: string
      }

      const allWindows =
        typeof mod.BrowserWindow?.getAllWindows === 'function'
          ? mod.BrowserWindow.getAllWindows()
          : []
      const focusedWin =
        typeof mod.BrowserWindow?.getFocusedWindow === 'function'
          ? mod.BrowserWindow.getFocusedWindow()
          : null

      interface RawWebContents {
        hostWebContents?: RawWebContents | null
        isDestroyed?: () => boolean
        focus?: () => void
        sendInputEvent?: (ev: Record<string, unknown>) => void
        [key: string]: unknown
      }
      interface RawBrowserWindow {
        webContents?: RawWebContents
        isDestroyed?: () => boolean
        focus?: () => void
        close?: () => void
        minimize?: () => void
        isFullScreen?: () => boolean
        setFullScreen?: (flag: boolean) => void
      }

      const wcDestroyed = (wc: RawWebContents | null | undefined): boolean =>
        wc === null ||
        wc === undefined ||
        (typeof wc.isDestroyed === 'function' && wc.isDestroyed())
      const winDestroyed = (w: RawBrowserWindow | null | undefined): boolean =>
        w === null || w === undefined || (typeof w.isDestroyed === 'function' && w.isDestroyed())

      let targetWc: RawWebContents | null = null
      if (typeof arg.targetId === 'string') {
        const lookedUp =
          typeof mod.webContents?.fromDevToolsTargetId === 'function'
            ? mod.webContents.fromDevToolsTargetId(arg.targetId)
            : null
        if (lookedUp === null || lookedUp === undefined) {
          return { dispatched: false, reason: 'target_not_found' }
        }
        targetWc = lookedUp as RawWebContents
      } else {
        const fallbackWin = (focusedWin ?? allWindows[0]) as RawBrowserWindow | undefined
        targetWc = fallbackWin?.webContents ?? null
      }
      if (wcDestroyed(targetWc)) {
        return { dispatched: false, reason: 'target_not_found' }
      }
      const liveTargetWc = targetWc as RawWebContents

      // Walk `<webview>` guests up to their host webContents solely to locate the owning BrowserWindow.
      const seenWc = new Set<object>()
      let hostWc: RawWebContents = liveTargetWc
      let hostDepth = 0
      while (
        hostWc.hostWebContents !== null &&
        hostWc.hostWebContents !== undefined &&
        hostDepth < 16 &&
        !seenWc.has(hostWc)
      ) {
        seenWc.add(hostWc)
        hostWc = hostWc.hostWebContents
        hostDepth += 1
      }
      const win = ((typeof mod.BrowserWindow?.fromWebContents === 'function'
        ? mod.BrowserWindow.fromWebContents(hostWc)
        : null) ??
        (arg.targetId === undefined
          ? (focusedWin ?? allWindows[0] ?? null)
          : null)) as RawBrowserWindow | null

      const stripMnemonic = (s: string): string => s.replace(/&(.)/g, '$1')
      const str = (v: unknown): string => (typeof v === 'string' ? v : '')

      const parseAccel = (
        accel: string,
      ): { canonicalKey: string; canonicalModifiers: string[] } | null => {
        if (accel.length === 0) return null
        let rawMods: string[]
        let rawKey: string
        if (accel === '+') {
          rawMods = []
          rawKey = '+'
        } else if (accel.endsWith('++')) {
          const prefix = accel.slice(0, -2)
          if (prefix.length === 0) return null
          rawMods = prefix.split('+')
          if (rawMods.some((m) => m.length === 0)) return null
          rawKey = '+'
        } else {
          const parts = accel.split('+')
          if (parts.some((p) => p.length === 0)) return null
          rawKey = parts[parts.length - 1] ?? ''
          rawMods = parts.slice(0, -1)
        }
        const modSet = new Set<string>()
        for (const m of rawMods) {
          switch (m.toLowerCase()) {
            case 'cmdorctrl':
            case 'commandorcontrol':
            case 'controlormeta':
              modSet.add(arg.platform === 'darwin' ? 'meta' : 'control')
              break
            case 'cmd':
            case 'command':
            case 'meta':
            case 'super':
              modSet.add('meta')
              break
            case 'ctrl':
            case 'control':
              modSet.add('control')
              break
            case 'alt':
            case 'option':
              modSet.add('alt')
              break
            case 'shift':
              modSet.add('shift')
              break
            case 'altgr':
              modSet.add('altgr')
              break
            default:
              return null
          }
        }
        let canonicalKey: string | null = null
        const keyLetter = /^Key([A-Za-z])$/.exec(rawKey)
        const digitKey = /^Digit([0-9])$/.exec(rawKey)
        const fnKey = /^f([1-9]|1\d|2[0-4])$/i.exec(rawKey)
        const numpadKey = /^(?:num|numpad)([0-9])$/i.exec(rawKey)
        const rawLower = rawKey.toLowerCase()
        const aliasHit = Object.prototype.hasOwnProperty.call(arg.keyAliases, rawLower)
          ? arg.keyAliases[rawLower]
          : undefined
        if (keyLetter?.[1] !== undefined) canonicalKey = keyLetter[1].toLowerCase()
        else if (digitKey?.[1] !== undefined) canonicalKey = digitKey[1]
        else if (aliasHit !== undefined) canonicalKey = aliasHit
        else if (fnKey?.[1] !== undefined) canonicalKey = `f${fnKey[1]}`
        else if (numpadKey?.[1] !== undefined) canonicalKey = `num${numpadKey[1]}`
        else if (rawKey.length === 1) {
          const code = rawKey.charCodeAt(0)
          if (code >= 0x21 && code <= 0x7e) canonicalKey = rawKey.toLowerCase()
        }
        if (canonicalKey === null) return null
        return { canonicalKey, canonicalModifiers: [...modSet].sort() }
      }

      const sameList = (a: readonly string[], b: readonly string[]): boolean => {
        if (a.length !== b.length) return false
        for (let i = 0; i < a.length; i += 1) {
          if (a[i] !== b[i]) return false
        }
        return true
      }

      const accelMatches = (accelStr: string): boolean => {
        const accel = parseAccel(accelStr)
        if (accel === null) return false
        if (
          accel.canonicalKey === arg.parsed.canonicalKey &&
          sameList(accel.canonicalModifiers, arg.parsed.canonicalModifiers)
        ) {
          return true
        }
        if (
          arg.platform === 'darwin' &&
          accel.canonicalKey === '+' &&
          (arg.parsed.canonicalKey === '+' || arg.parsed.canonicalKey === '=')
        ) {
          const pNoShift = arg.parsed.canonicalModifiers.filter((m) => m !== 'shift')
          const aNoShift = accel.canonicalModifiers.filter((m) => m !== 'shift')
          return sameList(pNoShift, aNoShift)
        }
        return false
      }

      interface RawMenuItem {
        label?: unknown
        role?: unknown
        accelerator?: unknown
        userAccelerator?: unknown
        getDefaultRoleAccelerator?: () => unknown
        enabled?: unknown
        visible?: unknown
        acceleratorWorksWhenHidden?: unknown
        registerAccelerator?: unknown
        click?: unknown
        submenu?: { items?: unknown } | null
      }

      const root =
        typeof mod.Menu?.getApplicationMenu === 'function' ? mod.Menu.getApplicationMenu() : null
      let matchedItem: RawMenuItem | null = null
      let matchedAccel = ''
      const MAX_MENU_DEPTH = 32
      const MAX_MENU_NODES = 10_000
      const visitedMenuNodes = new Set<object>()
      let visitedMenuCount = 0
      const walkMenu = (items: unknown, depth: number): void => {
        if (
          !Array.isArray(items) ||
          matchedItem !== null ||
          depth > MAX_MENU_DEPTH ||
          visitedMenuCount >= MAX_MENU_NODES
        ) {
          return
        }
        for (const raw of items as RawMenuItem[]) {
          if (matchedItem !== null || visitedMenuCount >= MAX_MENU_NODES) return
          if (raw === null || typeof raw !== 'object') continue
          if (visitedMenuNodes.has(raw as object)) continue
          visitedMenuNodes.add(raw as object)
          visitedMenuCount += 1
          if (raw.enabled === false) continue
          const subItems = raw.submenu?.items
          if (Array.isArray(subItems)) {
            if (raw.visible === false) continue
            if (raw.submenu !== null && typeof raw.submenu === 'object') {
              if (visitedMenuNodes.has(raw.submenu as object)) continue
              visitedMenuNodes.add(raw.submenu as object)
            }
            walkMenu(subItems, depth + 1)
            continue
          }
          // Electron documents `acceleratorWorksWhenHidden` as macOS-only and
          // `registerAccelerator: false` as Linux/Windows-only.
          if (raw.visible === false) {
            if (arg.platform !== 'darwin' || raw.acceleratorWorksWhenHidden !== true) continue
          }
          if (arg.platform !== 'darwin' && raw.registerAccelerator === false) continue
          const effAccel =
            str(raw.userAccelerator) ||
            str(raw.accelerator) ||
            (typeof raw.getDefaultRoleAccelerator === 'function'
              ? str(raw.getDefaultRoleAccelerator())
              : '')
          if (effAccel !== '' && accelMatches(effAccel)) {
            matchedItem = raw
            matchedAccel = effAccel
            return
          }
        }
      }
      if (root !== null && root !== undefined) {
        walkMenu((root as { items?: unknown }).items, 0)
      }

      const menuItem: KeyPressOutcome['menuItem'] =
        matchedItem !== null
          ? {
              label: stripMnemonic(str((matchedItem as RawMenuItem).label)),
              ...(str((matchedItem as RawMenuItem).role) !== ''
                ? { role: str((matchedItem as RawMenuItem).role) }
                : {}),
              ...(matchedAccel !== '' ? { accelerator: matchedAccel } : {}),
            }
          : null

      const sendInput = (): boolean => {
        if (wcDestroyed(liveTargetWc) || typeof liveTargetWc.sendInputEvent !== 'function') {
          return false
        }
        liveTargetWc.sendInputEvent({
          type: 'keyDown',
          keyCode: arg.parsed.keyCode,
          modifiers: [...arg.parsed.modifiers],
        })
        if (!wcDestroyed(liveTargetWc)) {
          liveTargetWc.sendInputEvent({
            type: 'keyUp',
            keyCode: arg.parsed.keyCode,
            modifiers: [...arg.parsed.modifiers],
          })
        }
        return true
      }

      const invokeClickSanitized = (
        clickFn: (e: unknown, w: unknown, wc: unknown) => void,
        clickEvent: unknown,
      ): void => {
        try {
          clickFn(
            clickEvent,
            winDestroyed(win) ? undefined : (win ?? undefined),
            wcDestroyed(liveTargetWc) ? undefined : liveTargetWc,
          )
        } catch (err) {
          throw new Error(
            'menu item handler threw: ' + (err instanceof Error ? err.message : String(err)),
          )
        }
      }

      if (arg.platform === 'darwin') {
        if (matchedItem !== null) {
          const item = matchedItem as RawMenuItem
          const role = str(item.role)
          const roleLower = role.toLowerCase()
          const clickEvent = {
            triggeredByAccelerator: true,
            shiftKey: arg.parsed.shiftKey,
            ctrlKey: arg.parsed.ctrlKey,
            altKey: arg.parsed.altKey,
            metaKey: arg.parsed.metaKey,
          }
          if (Object.prototype.hasOwnProperty.call(arg.responderRoleMethods, roleLower)) {
            if (wcDestroyed(liveTargetWc)) {
              return { dispatched: false, reason: 'target_not_found' }
            }
            const method = arg.responderRoleMethods[roleLower]
            const fn = typeof method === 'string' ? liveTargetWc[method] : undefined
            if (typeof fn !== 'function') {
              return { dispatched: false, reason: 'unsupported_role', role }
            }
            ;(fn as () => void).call(liveTargetWc)
            return { dispatched: true, menuItem }
          }
          if (arg.lifecycleRoles.includes(roleLower)) {
            if (roleLower === 'quit') {
              if (typeof mod.app?.quit !== 'function') {
                return { dispatched: false, reason: 'unsupported_role', role }
              }
              setImmediate(() => {
                try {
                  mod.app?.quit?.()
                } catch {
                  // Ignore shutdown races after app.evaluate has returned.
                }
              })
              return { dispatched: true, menuItem }
            }
            if (roleLower === 'close') {
              if (winDestroyed(win) || typeof win?.close !== 'function') {
                return { dispatched: false, reason: 'target_not_found' }
              }
              const targetWin = win
              setImmediate(() => {
                try {
                  if (!winDestroyed(targetWin)) targetWin.close?.()
                } catch {
                  // Ignore races if the window closed before setImmediate fired.
                }
              })
              return { dispatched: true, menuItem }
            }
            if (roleLower === 'minimize') {
              if (winDestroyed(win) || typeof win?.minimize !== 'function') {
                return { dispatched: false, reason: 'target_not_found' }
              }
              win.minimize()
              return { dispatched: true, menuItem }
            }
            if (roleLower === 'togglefullscreen') {
              if (
                winDestroyed(win) ||
                typeof win?.setFullScreen !== 'function' ||
                typeof win?.isFullScreen !== 'function'
              ) {
                return { dispatched: false, reason: 'target_not_found' }
              }
              win.setFullScreen(!win.isFullScreen())
              return { dispatched: true, menuItem }
            }
            if (roleLower === 'hide') {
              if (typeof mod.app?.hide !== 'function') {
                return { dispatched: false, reason: 'unsupported_role', role }
              }
              mod.app.hide()
              return { dispatched: true, menuItem }
            }
          }
          if (roleLower === '' || arg.nonNativeRoles.includes(roleLower)) {
            if (typeof item.click === 'function') {
              invokeClickSanitized(
                item.click as (e: unknown, w: unknown, wc: unknown) => void,
                clickEvent,
              )
            } else if (roleLower !== '') {
              return { dispatched: false, reason: 'unsupported_role', role }
            }
            return { dispatched: true, menuItem }
          }
          // Other built-in macOS roles (about, services, hideothers, etc.): only run click if
          // launch-time instrumentation positively recorded an app-defined handler on this item.
          const clickRegistry = (globalThis as Record<string, unknown>)[arg.menuClickKey]
          let hasAppClick = false
          if (
            typeof item.click === 'function' &&
            clickRegistry instanceof WeakMap &&
            clickRegistry.has(item as object)
          ) {
            const entry = clickRegistry.get(item as object)
            hasAppClick = entry === true || (entry !== false && item.click !== entry)
          }
          if (!hasAppClick) {
            return { dispatched: false, reason: 'unsupported_role', role }
          }
          invokeClickSanitized(
            item.click as (e: unknown, w: unknown, wc: unknown) => void,
            clickEvent,
          )
          return { dispatched: true, menuItem }
        }
        if (!sendInput()) return { dispatched: false, reason: 'no_web_contents' }
        return { dispatched: true, menuItem: null }
      }

      // Linux / Windows: focus the target window + webContents before sendInputEvent so Views
      // routes menu commands to the intended surface.
      if (!winDestroyed(win)) win?.focus?.()
      if (wcDestroyed(liveTargetWc)) return { dispatched: false, reason: 'target_not_found' }
      liveTargetWc.focus?.()
      const hasFocusQueries =
        typeof mod.BrowserWindow?.getFocusedWindow === 'function' ||
        typeof mod.webContents?.getFocusedWebContents === 'function'
      const readFocus = () => ({
        fw:
          typeof mod.BrowserWindow?.getFocusedWindow === 'function'
            ? (mod.BrowserWindow.getFocusedWindow() ?? null)
            : null,
        fwc:
          typeof mod.webContents?.getFocusedWebContents === 'function'
            ? (mod.webContents.getFocusedWebContents() ?? null)
            : null,
      })
      const isFocused = (): boolean => {
        if (!hasFocusQueries) return true
        const { fw, fwc } = readFocus()
        const winOk =
          win === null || typeof mod.BrowserWindow?.getFocusedWindow !== 'function' || fw === win
        const wcOk =
          typeof mod.webContents?.getFocusedWebContents !== 'function' || fwc === liveTargetWc
        return winOk && wcOk
      }
      if (!isFocused()) {
        const deadline = Date.now() + arg.focusTimeoutMs
        while (!isFocused() && Date.now() < deadline) {
          if (wcDestroyed(liveTargetWc) || (win !== null && winDestroyed(win))) {
            return { dispatched: false, reason: 'target_not_found' }
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      if (wcDestroyed(liveTargetWc) || (win !== null && winDestroyed(win))) {
        return { dispatched: false, reason: 'target_not_found' }
      }
      if (!isFocused()) {
        const { fw, fwc } = readFocus()
        const anotherFocused =
          (fw !== null && win !== null && fw !== win) || (fwc !== null && fwc !== liveTargetWc)
        if (allWindows.length > 1 || anotherFocused) {
          return { dispatched: false, reason: 'focus_timeout' }
        }
      }
      if (!sendInput()) return { dispatched: false, reason: 'no_web_contents' }
      return { dispatched: true, menuItem }
    },
    {
      body: '',
      arg: {
        ...(targetId !== undefined ? { targetId } : {}),
        parsed,
        platform,
        focusTimeoutMs: boundedFocusTimeoutMs,
        keyAliases: CANONICAL_KEY_ALIASES,
        nonNativeRoles: MAC_NON_NATIVE_ROLES,
        responderRoleMethods: MAC_RESPONDER_ROLE_METHODS,
        lifecycleRoles: MAC_LIFECYCLE_ROLES,
        menuClickKey: MENU_CLICK_REGISTRY_GLOBAL,
      },
    },
  )

  if (!result.dispatched) {
    if (result.reason === 'target_not_found' || result.reason === 'no_web_contents') {
      throw new StagewrightError(
        'REF_NOT_FOUND',
        'The active window or webContents could not be resolved for window-level key dispatch.',
        { key, reason: result.reason },
      )
    }
    if (result.reason === 'unsupported_role') {
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        `Built-in macOS menu role "${result.role ?? ''}" cannot be triggered synthetically without an app-defined click handler.`,
        { key, role: result.role },
      )
    }
    if (result.reason === 'focus_timeout') {
      throw new StagewrightError(
        'WAIT_TIMEOUT',
        'Timed out waiting for the target window and webContents to take focus before dispatching the window key.',
        { key },
      )
    }
  }

  return { menuItem: result.menuItem ?? null }
}

// --- Native notifications: capture each shown notification via a main-process prototype hook. ---

export async function startNativeNotificationCapture(
  app: PWElectronApp,
  filter?: NotificationCaptureFilter,
): Promise<void> {
  const titleContains = filter?.titleContains
  // Adopt-or-install. When the session was launched with `instrumentNative`, the launch shim already
  // installed the notification hook at t=0 (so startup notifications are already buffered) — arming just
  // ADOPTS that state: it sets the read-time filter, snapshots `armedSeq` (records before it are t=0 /
  // beforeArm), re-activates, and NEVER re-patches or resets the buffer. Otherwise it installs the hook
  // inline now. The inline installer MUST mirror NOTIFICATION_HOOK_BODY's record shape exactly (same
  // fields, same `_seq`/`needle`/`armedSeq`/`active` state) so `capturedNotifications` reads either path
  // identically — keep the two in sync. Self-contained (B5); records UNFILTERED (the filter applies at
  // read time). A prototype patch (not a constructor swap) survives `const { Notification } = require(...)`.
  await app.evaluate<void>(
    (electron, payload) => {
      const arg = payload?.arg as { key?: string; titleContains?: unknown } | undefined
      const key = arg?.key ?? ''
      const g = globalThis as unknown as Record<string, unknown>
      if (g[key] === undefined) {
        const proto = (electron as { Notification?: { prototype?: Record<string, unknown> } })
          .Notification?.prototype
        if (proto !== undefined && typeof proto['show'] === 'function') {
          const CAP = 1000
          const buffer: Array<Record<string, unknown>> = []
          const origShow = proto['show'] as (...args: unknown[]) => unknown
          const st: {
            buffer: Array<Record<string, unknown>>
            origShow: (...args: unknown[]) => unknown
            patchedShow?: (...args: unknown[]) => unknown
            active: boolean
            needle?: string
            nextSeq: number
            armedSeq?: number
          } = { buffer, origShow, active: true, nextSeq: 0 }
          const patchedShow = function (this: Record<string, unknown>, ...a: unknown[]): unknown {
            const result = origShow.apply(this, a)
            if (!st.active) return result
            try {
              const title = typeof this['title'] === 'string' ? (this['title'] as string) : ''
              const rec: Record<string, unknown> = { title, at: Date.now(), _seq: st.nextSeq++ }
              if (typeof this['body'] === 'string' && this['body'] !== '')
                rec['body'] = this['body']
              if (typeof this['subtitle'] === 'string' && this['subtitle'] !== '')
                rec['subtitle'] = this['subtitle']
              if (typeof this['silent'] === 'boolean') rec['silent'] = this['silent']
              const u = this['urgency']
              if (u === 'normal' || u === 'critical' || u === 'low') rec['urgency'] = u
              buffer.push(rec)
              if (buffer.length > CAP) buffer.shift()
            } catch {
              // Recording must never break the app's own notification.
            }
            return result
          }
          st.patchedShow = patchedShow
          proto['show'] = patchedShow
          g[key] = st
        }
      }
      const state = g[key] as
        | { needle?: unknown; active?: boolean; nextSeq?: number; armedSeq?: number }
        | undefined
      if (state !== undefined) {
        state.needle = typeof arg?.titleContains === 'string' ? arg.titleContains : undefined
        state.active = true
        state.armedSeq = typeof state.nextSeq === 'number' ? state.nextSeq : 0
      }
    },
    { body: '', arg: { key: NOTIFICATION_REGISTRY_GLOBAL, titleContains } },
  )
}

export async function readCapturedNotifications(
  app: PWElectronApp,
): Promise<readonly NativeNotification[]> {
  return app.evaluate<NativeNotification[]>(
    (_electron, payload) => {
      const key = (payload?.arg as { key?: string } | undefined)?.key ?? ''
      const state = (globalThis as unknown as Record<string, unknown>)[key] as
        | { buffer?: unknown; needle?: unknown; armedSeq?: unknown }
        | undefined
      const buffer = state?.buffer
      if (!Array.isArray(buffer)) return []
      // The hook records UNFILTERED; apply `titleContains` here so pre-arm (t=0) and post-arm records
      // filter uniformly. Rebuild each output object (the internal `_seq` never crosses the wire) and tag
      // a record shown before the arm snapshot as `beforeArm`.
      const needle = typeof state?.needle === 'string' ? (state.needle as string) : undefined
      const armedSeq = typeof state?.armedSeq === 'number' ? (state.armedSeq as number) : undefined
      const out: NativeNotification[] = []
      for (const raw of buffer as Array<Record<string, unknown>>) {
        const title = typeof raw['title'] === 'string' ? (raw['title'] as string) : ''
        if (needle !== undefined && !title.includes(needle)) continue
        const rec: Record<string, unknown> = {
          title,
          at: typeof raw['at'] === 'number' ? raw['at'] : 0,
        }
        // Mirror the recorders' emptiness guard so the reader stays in sync with the record shape.
        if (typeof raw['body'] === 'string' && raw['body'] !== '') rec['body'] = raw['body']
        if (typeof raw['subtitle'] === 'string' && raw['subtitle'] !== '')
          rec['subtitle'] = raw['subtitle']
        if (typeof raw['silent'] === 'boolean') rec['silent'] = raw['silent']
        const u = raw['urgency']
        if (u === 'normal' || u === 'critical' || u === 'low') rec['urgency'] = u
        if (
          armedSeq !== undefined &&
          typeof raw['_seq'] === 'number' &&
          (raw['_seq'] as number) < armedSeq
        ) {
          rec['beforeArm'] = true
        }
        out.push(rec as unknown as NativeNotification)
      }
      return out
    },
    { body: '', arg: { key: NOTIFICATION_REGISTRY_GLOBAL } },
  )
}

export async function stopNativeNotificationCapture(app: PWElectronApp): Promise<void> {
  await app.evaluate<void>(
    (electron, payload) => {
      const key = (payload?.arg as { key?: string } | undefined)?.key ?? ''
      const g = globalThis as unknown as Record<string, unknown>
      const state = g[key] as
        | { origShow?: unknown; patchedShow?: unknown; active?: boolean }
        | undefined
      if (state === undefined) return
      state.active = false
      // Restore the original show only when it is still OUR patch (never clobber a later app patch
      // stacked on top), then drop the buffer. On an instrumented session this also tears down the
      // launch-installed t=0 hook — a subsequent re-arm installs fresh (t=0 is already past).
      const proto = (electron as { Notification?: { prototype?: Record<string, unknown> } })
        .Notification?.prototype
      if (
        proto !== undefined &&
        typeof state.origShow === 'function' &&
        typeof state.patchedShow === 'function' &&
        proto['show'] === state.patchedShow
      ) {
        proto['show'] = state.origShow
      }
      delete g[key]
    },
    { body: '', arg: { key: NOTIFICATION_REGISTRY_GLOBAL } },
  )
}

export async function readNativeTrays(
  app: PWElectronApp,
  instrumented: boolean,
): Promise<readonly NativeTray[] | null> {
  if (!instrumented) return null
  return app.evaluate<NativeTray[]>(
    (_electron, payload) => {
      const key = (payload?.arg as { key?: string } | undefined)?.key ?? ''
      const registry = (globalThis as unknown as Record<string, unknown>)[key]
      if (!Array.isArray(registry)) return []
      // The shim stores { inst, rec } entries; the rec is the JSON-serialisable NativeTray.
      return registry
        .map((entry) => (entry as { rec?: unknown }).rec)
        .filter((rec): rec is NativeTray => rec !== null && typeof rec === 'object')
    },
    { body: '', arg: { key: TRAY_REGISTRY_GLOBAL } },
  )
}

export async function invokeNativeTrayEvent(
  app: PWElectronApp,
  instrumented: boolean,
  id: number,
  event: TrayEventName,
): Promise<TrayInvokeResult | null> {
  if (!instrumented) return null
  // The body runs in the Electron MAIN process via electronApp.evaluate and MUST be self-contained (B5,
  // no closure refs). It finds the live Tray by its registry id, refuses when the tray is gone or has no
  // listener for the event, synthesizes the (event, bounds, position) args a real tray click carries,
  // then emits — re-surfacing a throwing app handler as a clean error rather than a raw stack.
  return app.evaluate<TrayInvokeResult>(
    (_electron, payload) => {
      const arg = payload?.arg as { key?: string; id?: number; event?: string } | undefined
      const key = arg?.key ?? ''
      const targetId = arg?.id
      const eventName = arg?.event ?? ''
      if (typeof targetId !== 'number') return { emitted: false, reason: 'not_found' }
      const registry = (globalThis as unknown as Record<string, unknown>)[key]
      if (!Array.isArray(registry)) return { emitted: false, reason: 'not_found' }
      const entry = registry.find((e) => (e as { rec?: { id?: unknown } }).rec?.id === targetId) as
        | { inst?: unknown; rec?: unknown }
        | undefined
      if (entry === undefined || entry.inst === null || typeof entry.inst !== 'object') {
        return { emitted: false, reason: 'not_found' }
      }
      const inst = entry.inst as {
        emit?: (event: string, ...args: unknown[]) => boolean
        listenerCount?: (event: string) => number
        getBounds?: () => unknown
      }
      if (typeof inst.emit !== 'function') return { emitted: false, reason: 'not_found' }
      // Use the tray's real bounds when available so a handler that positions a popup/window at the tray
      // behaves faithfully; getBounds can throw on a destroyed tray / headless platform, so fall back.
      let bounds: unknown = { x: 0, y: 0, width: 0, height: 0 }
      try {
        if (typeof inst.getBounds === 'function') {
          const b = inst.getBounds()
          if (b !== null && typeof b === 'object') bounds = b
        }
      } catch {
        // Fall back to zero bounds.
      }
      // EventEmitter.emit returns true iff the event had listeners — the honest source of truth for "did
      // the app's handler run?". A false return means the tray registered no handler for this event, so
      // the fire was inert: report no_listener rather than claim a successful fire (the tray analog of
      // menu no_handler). Our event set never includes 'error', so emit-with-no-listeners is a safe no-op
      // (it does not throw). A throwing handler is re-surfaced as a clean error, not a raw app stack.
      let hadListeners: boolean
      try {
        hadListeners = inst.emit(eventName, {}, bounds, { x: 0, y: 0 }) === true
      } catch (err) {
        throw new Error('tray handler threw: ' + (err instanceof Error ? err.message : String(err)))
      }
      if (!hadListeners) return { emitted: false, reason: 'no_listener' }
      // Read the tray's record back AFTER the handler ran (the setter patches keep `rec` current), so a
      // handler that mutated its own tray is observable in one call. Re-find the registry entry instead
      // of using the pre-emit reference: the handler might have called tray.destroy(), which removes the
      // entry and should be reported as `tray: null` rather than a stale pre-destroy record.
      const afterEntry = registry.find(
        (e) => (e as { rec?: { id?: unknown } }).rec?.id === targetId,
      ) as { rec?: unknown } | undefined
      const rec = afterEntry?.rec
      const tray = rec !== null && typeof rec === 'object' ? (rec as NativeTray) : null
      return { emitted: true, id: targetId, event: eventName as TrayEventName, tray }
    },
    { body: '', arg: { key: TRAY_REGISTRY_GLOBAL, id, event } },
  )
}
