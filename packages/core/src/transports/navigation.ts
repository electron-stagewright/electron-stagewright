/**
 * Recognise a renderer call that failed because the page navigated or reloaded under it,
 * and validate navigation target URLs at the transport boundary.
 *
 * @module
 */

import { StagewrightError } from '../errors/registry.js'

/**
 * Transport messages for a renderer that navigated mid-call. Anchored on the transport's own prefix
 * (a Playwright API such as `page.evaluate:` or `locator.click:`, or a failed CDP method) so an
 * error the evaluated code throws with the same words (`page.evaluate: Error: …`,
 * `CDP evaluation threw: …`) is not mistaken for one.
 */
const NAVIGATED = [
  /^[\w.]+: execution context was destroyed/,
  /^cdp [\w.]+ failed: (inspected target navigated or closed|not attached to an active page)/,
]

/** Whether `err` is a transport report that the renderer navigated during the call. */
export function isRendererNavigation(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return NAVIGATED.some((pattern) => pattern.test(msg))
}

/** Schemes that must never be navigated to through Stagewright (script execution, internal browser pages, or network bypasses). */
export const BLOCKED_NAVIGATION_SCHEMES: ReadonlySet<string> = new Set([
  'javascript:',
  'vbscript:',
  'data:',
  'blob:',
  'view-source:',
  'chrome:',
  'chrome-untrusted:',
  'chrome-extension:',
  'chrome-error:',
  'devtools:',
  'filesystem:',
  'ftp:',
  'ws:',
  'wss:',
])

/** ASCII C0 control characters and DEL, rejected in navigation inputs before URL parsing. */
// oxlint-disable-next-line no-control-regex
export const HAS_ASCII_CONTROL = /[\u0000-\u001f\u007f]/

/** Whether a parsed `file:` URL targets a non-local host (e.g. a remote SMB/UNC share). */
export function isRemoteFileUrl(parsed: URL): boolean {
  return parsed.protocol === 'file:' && parsed.hostname !== '' && parsed.hostname !== 'localhost'
}

/**
 * Defense-in-depth transport check for `NavigateRequest` `goto` URLs: refuses control characters,
 * unparseable URLs, blocked schemes (including `javascript:` and `data:`), and remote `file://`
 * hosts before issuing `Page.navigate`.
 */
export function assertSafeNavigationUrl(url: string): string {
  if (url.length === 0 || HAS_ASCII_CONTROL.test(url) || url !== url.trim()) {
    throw new StagewrightError(
      'BAD_ARGUMENT',
      'Navigation URL must be a trimmed absolute URL without control characters.',
    )
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new StagewrightError('BAD_ARGUMENT', `Invalid navigation URL "${url}".`)
  }
  if (BLOCKED_NAVIGATION_SCHEMES.has(parsed.protocol)) {
    throw new StagewrightError(
      'BAD_ARGUMENT',
      `Navigation to blocked scheme "${parsed.protocol}" is not permitted.`,
    )
  }
  if (isRemoteFileUrl(parsed)) {
    throw new StagewrightError(
      'BAD_ARGUMENT',
      `Navigation to remote file host "${parsed.hostname}" is not permitted.`,
    )
  }
  return parsed.href
}
