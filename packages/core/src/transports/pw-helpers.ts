/**
 * Shared constants, surface metadata helpers, network/cookie converters, and process teardown
 * helpers for {@link PlaywrightElectronTransport} and {@link PlaywrightSession}.
 *
 * @module
 */

import { rm } from 'node:fs/promises'

import {
  bodyContentTypeAllowed,
  captureBodyField,
  headerValue,
  type BodyCapturePlan,
} from './network-filter.js'
import type {
  PWCookie,
  PWElectronApp,
  PWFrame,
  PWPage,
  PWRequest,
  PWResponse,
} from './playwright-electron-api.js'
import { killProcessTree, type KillProcessTree } from './process-tree.js'
import type {
  ClickOptions,
  InteractionOptions,
  NetworkEvent,
  NetworkStub,
  StorageCookie,
  SurfaceDescriptor,
  SurfaceKind,
  TransportId,
} from './types.js'

export const TRANSPORT_ID: TransportId = 'playwright-electron'

export type RendererTarget = PWPage | PWFrame
export type RendererCapability = keyof SurfaceDescriptor['capabilities']

export interface RootSurfaceMetadata {
  readonly webContentsId?: number
  readonly kind: SurfaceKind
  readonly parentWebContentsId?: number
  readonly title?: string
  readonly url?: string
}

export interface KnownSurface {
  readonly id: string
  readonly target: RendererTarget
  readonly rootPage: PWPage
  readonly kind: SurfaceKind
  readonly parentId?: string
  readonly title?: string
  readonly url?: string
  readonly originRelation?: 'same-origin' | 'cross-origin' | 'opaque'
  readonly capabilities: SurfaceDescriptor['capabilities']
  closed: boolean
}

export const SURFACE_CAPABILITIES: SurfaceDescriptor['capabilities'] = {
  snapshot: true,
  interaction: true,
  rendererEval: true,
}

/**
 * Resolve one CDP target id through Electron main-process metadata. BrowserWindow and
 * WebContentsView both report `getType() === 'window'`, so ownership is determined by
 * traversing each native window's `contentView` tree rather than guessing from URL/title.
 */
export const ROOT_SURFACE_METADATA_BODY = `
export const targetId = arg.targetId;
export const webContents = electronApp.webContents;
export const BrowserWindow = electronApp.BrowserWindow;
export const target = webContents.fromDevToolsTargetId(targetId);
if (!target) return { kind: 'other' };
export const windows = BrowserWindow.getAllWindows();
export const browserWindow = windows.find((window) => window.webContents.id === target.id);
export function findViewParent(view, parentWebContentsId) {
  const children = Array.isArray(view.children) ? view.children : [];
  for (const child of children) {
    const childWebContents = child.webContents;
    if (childWebContents) {
      if (childWebContents.id === target.id) return parentWebContentsId;
      const nested = findViewParent(child, childWebContents.id);
      if (nested !== undefined) return nested;
    } else {
      const nested = findViewParent(child, parentWebContentsId);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}
let viewParent;
for (const window of windows) {
  viewParent = findViewParent(window.contentView, window.webContents.id);
  if (viewParent !== undefined) break;
}
export const type = target.getType();
return {
  webContentsId: target.id,
  kind: browserWindow ? 'window' : type === 'webview' ? 'webview' : viewParent !== undefined ? 'webcontents_view' : 'other',
  ...(type === 'webview' && target.hostWebContents ? { parentWebContentsId: target.hostWebContents.id } : {}),
  ...(viewParent !== undefined ? { parentWebContentsId: viewParent } : {}),
  ...(target.getTitle() ? { title: target.getTitle() } : {}),
  ...(target.getURL() ? { url: target.getURL() } : {}),
};
`

/** Run an `(electron, host, arg)` instrumentation body in main against the real globals. */
export const onGlobalThis = (body: string): string =>
  `return (function (electron, host, arg) {\n${body}\n})(electronApp, globalThis, arg)`

/**
 * Default budget for a graceful `stop` before escalating to SIGKILL. A hung app
 * (dead renderer, dev-server-backed session) can ignore `app.close()` far past
 * the dispatcher's operation timeout; this bound guarantees a stop always
 * resolves with the process reaped.
 */
export const STOP_GRACEFUL_BUDGET_MS = 10_000
/** Bounded wait for Playwright's close() to settle after an escalation SIGKILL. */
export const POST_KILL_SETTLE_MS = 5_000

/**
 * Resolve `true` when `ms` elapses before `settled` resolves. `settled` must
 * never reject (callers attach their own catch). The timer never keeps the
 * process alive.
 */
export function timedOut(settled: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(true), ms)
    timer.unref?.()
    void settled.then(() => {
      clearTimeout(timer)
      resolve(false)
    })
  })
}

/**
 * Close `app`, escalating to SIGKILL when close() has not settled within `budget`, so a hung app is
 * always reaped. Resolves `true` when it escalated.
 */
export async function closeWithinBudget(
  app: PWElectronApp,
  budget: number,
  killTree: KillProcessTree = killProcessTree,
): Promise<boolean> {
  // The guarded promise never rejects so the timeout race stays clean.
  const closing = app.close().catch(() => {})
  if (!(await timedOut(closing, budget))) return false
  await killProcess(app, killTree)
  // Give Playwright a bounded window (never longer than the budget itself) to settle its handle.
  await timedOut(closing, Math.min(POST_KILL_SETTLE_MS, budget))
  return true
}

/** Kills the app's whole tree while its main process is still there to walk it from. */
export async function killProcess(app: PWElectronApp, killTree: KillProcessTree): Promise<void> {
  let pid: number | undefined
  let exited = false
  try {
    const proc = app.process()
    pid = proc.pid
    exited = (proc.exitCode ?? null) !== null || (proc.signalCode ?? null) !== null
  } catch {
    // No handle left; close() still releases Playwright-side resources.
  }
  if (pid !== undefined && (await killTree(pid, { exited }).catch(() => false))) return
  if (exited) return
  try {
    app.process().kill('SIGKILL')
  } catch {
    // Process already gone.
  }
}

/** Remove the launch-shim temp dir (best-effort, idempotent — a no-op when not instrumented). */
export async function removeShimDir(shimDir: string | undefined): Promise<void> {
  if (shimDir === undefined) return
  await rm(shimDir, { recursive: true, force: true }).catch(() => undefined)
}

/** Sleep helper for the window-recovery poll loop. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Total request duration in ms from Playwright's resource timing, or undefined when unavailable.
 * `timing().responseEnd` is the offset from request start; `-1` means "not measured".
 */
export function safeDurationMs(request: PWRequest): number | undefined {
  try {
    const responseEnd = request.timing().responseEnd
    return responseEnd >= 0 ? responseEnd : undefined
  } catch {
    return undefined
  }
}

/**
 * Capture the request body (synchronously, from `postData()`) into the event's `requestBody*` fields,
 * gated by the request's content-type. Returns an empty object when there is no body, the content-type
 * is not text-ish, or `postData()` throws — body capture never blocks recording the event.
 */
export function requestBodyFields(
  request: PWRequest,
  requestHeaders: Record<string, string>,
  plan: BodyCapturePlan,
): Pick<NetworkEvent, 'requestBody' | 'requestBodyBytes' | 'requestBodyTruncated'> {
  let postData: string | null
  try {
    postData = request.postData()
  } catch {
    return {}
  }
  if (postData === null || postData === '') return {}
  if (!bodyContentTypeAllowed(headerValue(requestHeaders, 'content-type'), plan.contentTypes)) {
    return {}
  }
  const captured = captureBodyField(Buffer.from(postData, 'utf8'), plan.mode, plan.maxBytes)
  return {
    ...(captured.body !== undefined ? { requestBody: captured.body } : {}),
    requestBodyBytes: captured.bytes,
    ...(captured.truncated ? { requestBodyTruncated: true } : {}),
  }
}

/**
 * Capture the response body (awaiting `response.body()`) into the event's `responseBody*` fields, gated
 * by the response content-type. Returns an empty object when the content-type is not text-ish or the
 * body read throws (already-consumed / no body) — a body failure records the event WITHOUT a body.
 */
export async function responseBodyFields(
  response: PWResponse,
  responseHeaders: Record<string, string>,
  plan: BodyCapturePlan,
): Promise<Pick<NetworkEvent, 'responseBody' | 'responseBodyBytes' | 'responseBodyTruncated'>> {
  if (!bodyContentTypeAllowed(headerValue(responseHeaders, 'content-type'), plan.contentTypes)) {
    return {}
  }
  let buf: Buffer
  try {
    buf = await response.body()
  } catch {
    return {}
  }
  const captured = captureBodyField(buf, plan.mode, plan.maxBytes)
  return {
    ...(captured.body !== undefined ? { responseBody: captured.body } : {}),
    responseBodyBytes: captured.bytes,
    ...(captured.truncated ? { responseBodyTruncated: true } : {}),
  }
}

/** A registered stub plus its remaining-use budget (`Infinity` when {@link NetworkStub.times} is unset). */
export interface ActiveStub {
  readonly stub: NetworkStub
  remaining: number
}

/** Map a Playwright cookie to the JSON-serialisable {@link StorageCookie} (conditional for exactOptional). */
export function pwCookieToStorage(c: PWCookie): StorageCookie {
  return {
    name: c.name,
    value: c.value,
    ...(c.domain !== undefined ? { domain: c.domain } : {}),
    ...(c.path !== undefined ? { path: c.path } : {}),
    ...(c.expires !== undefined ? { expires: c.expires } : {}),
    ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
    ...(c.secure !== undefined ? { secure: c.secure } : {}),
    ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
  }
}

/** Map a {@link StorageCookie} (agent input) onto a Playwright cookie for `addCookies`. */
export function storageCookieToPw(c: StorageCookie): PWCookie {
  return {
    name: c.name,
    value: c.value,
    ...(c.url !== undefined ? { url: c.url } : {}),
    ...(c.domain !== undefined ? { domain: c.domain } : {}),
    ...(c.path !== undefined ? { path: c.path } : {}),
    ...(c.expires !== undefined ? { expires: c.expires } : {}),
    ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
    ...(c.secure !== undefined ? { secure: c.secure } : {}),
    ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
  }
}

/** Map the transport-neutral interaction options onto Playwright's action options. */
export function toActionOptions(opts: InteractionOptions): { force?: boolean; timeout?: number } {
  return {
    ...(opts.force !== undefined ? { force: opts.force } : {}),
    ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
  }
}

/** Map {@link ClickOptions} onto Playwright's click options (adds button + clickCount). */
export function toClickOptions(opts: ClickOptions): {
  force?: boolean
  timeout?: number
  button?: 'left' | 'right' | 'middle'
  clickCount?: number
} {
  return {
    ...toActionOptions(opts),
    ...(opts.button !== undefined ? { button: opts.button } : {}),
    ...(opts.clickCount !== undefined ? { clickCount: opts.clickCount } : {}),
  }
}

/** Map the transport-neutral timeout option onto Playwright APIs that lack `force`. */
export function toTimeoutOptions(opts: { readonly timeoutMs?: number }): { timeout?: number } {
  return {
    ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
  }
}
