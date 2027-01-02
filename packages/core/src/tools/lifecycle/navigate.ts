/**
 * `electron_navigate` — navigate a window's page (same-origin/custom-protocol URL or path,
 * plus history back/forward) without requiring `--allow-eval=renderer`, reusing the readiness
 * and selector-wait flow from `electron_reload`.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import { StagewrightError } from '../../errors/registry.js'
import { assertCapability, type NavigateRequest } from '../../transports/index.js'
import {
  BLOCKED_NAVIGATION_SCHEMES,
  HAS_ASCII_CONTROL,
  isRemoteFileUrl,
  isRendererNavigation,
} from '../../transports/navigation.js'
import { sessionIdField } from '../schema.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { buildWaitForSelectorBody } from '../wait/body.js'
import { pollAcrossNavigation } from '../wait/poll.js'
import { sleep } from '../wait/sleep.js'
import {
  captureDialogWatermark,
  findPreventedUnload,
  makeNavigationPreventedError,
  PREVENTED_UNLOAD_GRACE_MS,
  waitForPreventedUnload,
} from './beforeunload.js'
import { awaitRendererReady, DEFAULT_READY_TIMEOUT_MS, MAX_READY_TIMEOUT_MS } from './ready.js'

const MARK_BODY =
  'Object.defineProperty(globalThis, "__stagewrightNavMark", { value: arg.mark, configurable: true, writable: true }); return location.href'
const CLEAR_MARK_BODY =
  'if (globalThis.__stagewrightNavMark === arg.mark) delete globalThis.__stagewrightNavMark; return true'
const NAV_STATE_BODY =
  'return { sameDoc: globalThis.__stagewrightNavMark === arg.mark, url: location.href }'
const URL_BODY = 'return location.href'
const NAV_POLL_MS = 25

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const HAS_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const PROTOCOL_RELATIVE = /^[/\\]{2}/
/** Percent-encoded `/`, `\`, or NUL in a `file:` pathname: never granted or matched as a scope. */
const ENCODED_SEPARATOR_OR_NUL = /%(?:2f|5c|00)/i
/** A filesystem or Windows drive root (`/`, `/C:/`), never accepted as a `file:` navigation scope. */
const FILE_ROOT = /^\/+(?:[a-zA-Z]:\/+)?$/

/** Outcome of resolving and validating a `goto` destination against the current window URL. */
export type ResolvedNavigationTarget =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly message: string }

function parseUrl(raw: string): URL | undefined {
  if (raw === '' || HAS_ASCII_CONTROL.test(raw) || raw !== raw.trim()) return undefined
  try {
    return new URL(raw)
  } catch {
    return undefined
  }
}

function originLabel(parsed: URL): string {
  return parsed.origin !== 'null' ? parsed.origin : `${parsed.protocol}//${parsed.host}`
}

/**
 * Decoded pathname of a local `file:` URL, or `undefined` when it cannot be compared safely
 * (remote host, encoded separator or NUL, malformed escape, or a leftover dot segment).
 */
function localFilePath(parsed: URL): string | undefined {
  if (parsed.protocol !== 'file:' || isRemoteFileUrl(parsed)) return undefined
  if (ENCODED_SEPARATOR_OR_NUL.test(parsed.pathname)) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(parsed.pathname)
  } catch {
    return undefined
  }
  if (decoded.split('/').some((segment) => segment === '.' || segment === '..')) return undefined
  return decoded
}

/**
 * The directory (with a trailing `/`) that holds the current `file:` document: the only place
 * `electron_navigate` may load other `file:` documents from. `undefined` when the document sits
 * at a filesystem or drive root, or its path cannot be compared safely, so file navigation fails
 * closed instead of opening the whole disk.
 */
function fileNavigationScope(currentUrl: string): string | undefined {
  const current = parseUrl(currentUrl)
  if (current === undefined) return undefined
  const path = localFilePath(current)
  if (path === undefined) return undefined
  const dir = path.slice(0, path.lastIndexOf('/') + 1)
  if (FILE_ROOT.test(dir)) return undefined
  return dir
}

/** Whether a `file:` target is the current document or stays inside its directory tree. */
function isWithinFileScope(current: URL, target: URL): boolean {
  // Query and hash changes reach no other file, so they work even when no scope can be computed.
  if (target.pathname === current.pathname) return true
  const scope = fileNavigationScope(current.href)
  const targetPath = localFilePath(target)
  return scope !== undefined && targetPath !== undefined && targetPath.startsWith(scope)
}

function fileScopeMessage(current: URL, subject: string): string {
  const scope = fileNavigationScope(current.href)
  return scope === undefined
    ? `${subject} is a local file outside any permitted directory; file: navigation is only allowed below the directory of the current document.`
    : `${subject} resolves outside the current document's directory (file://${scope}); file: navigation is confined to that directory.`
}

function isAllowedOriginTransition(current: URL, target: URL): boolean {
  if (current.protocol === 'http:' || current.protocol === 'https:') {
    return target.protocol === current.protocol && target.origin === current.origin
  }
  if (current.protocol === 'file:') {
    return (
      target.protocol === 'file:' &&
      target.host === current.host &&
      !isRemoteFileUrl(target) &&
      isWithinFileScope(current, target)
    )
  }
  return target.protocol === current.protocol && target.host === current.host
}

/**
 * Fast static check for `goto` inputs that can be rejected before activating a window.
 * Returns an error message when invalid, or `undefined` when current-origin validation is needed.
 */
function validateStaticGotoInput(input: {
  readonly path?: string | undefined
  readonly url?: string | undefined
}): string | undefined {
  if (input.path !== undefined) {
    if (HAS_ASCII_CONTROL.test(input.path)) {
      return 'path must not contain control characters.'
    }
    const trimmed = input.path.trim()
    if (trimmed.length === 0) {
      return 'path must not be empty or whitespace-only.'
    }
    if (HAS_SCHEME.test(trimmed) || PROTOCOL_RELATIVE.test(trimmed) || trimmed.startsWith('\\')) {
      return 'path must be a relative route, query, or hash (not a full or protocol-relative URL); pass url instead.'
    }
    return undefined
  }
  const rawUrl = input.url ?? ''
  const target = parseUrl(rawUrl)
  if (target === undefined) {
    return `Invalid target URL "${rawUrl}".`
  }
  if (BLOCKED_NAVIGATION_SCHEMES.has(target.protocol)) {
    return `Navigation to blocked scheme "${target.protocol}" is not permitted.`
  }
  if (isRemoteFileUrl(target)) {
    return `Navigation to remote file host "${target.hostname}" is not permitted.`
  }
  return undefined
}

/**
 * Resolve `path` or `url` against `currentUrl` and enforce the default same-origin / custom-protocol
 * navigation boundary. Exported so unit tests can exercise every scheme and origin edge directly.
 */
export function resolveNavigationTarget(
  currentUrl: string,
  input: { readonly path?: string | undefined; readonly url?: string | undefined },
): ResolvedNavigationTarget {
  const staticErr = validateStaticGotoInput(input)
  if (staticErr !== undefined) {
    return { ok: false, message: staticErr }
  }
  const current = parseUrl(currentUrl)
  if (input.path !== undefined) {
    const trimmedPath = input.path.trim()
    if (
      current === undefined ||
      current.protocol === 'about:' ||
      current.protocol === 'chrome-error:'
    ) {
      return {
        ok: false,
        message: `Cannot resolve relative path "${trimmedPath}" against current URL "${currentUrl || 'about:blank'}"; pass an explicit url instead.`,
      }
    }
    let resolved: URL
    try {
      resolved = new URL(trimmedPath, current)
    } catch {
      return { ok: false, message: `Invalid navigation path "${trimmedPath}".` }
    }
    if (BLOCKED_NAVIGATION_SCHEMES.has(resolved.protocol)) {
      return {
        ok: false,
        message: `Navigation to blocked scheme "${resolved.protocol}" is not permitted.`,
      }
    }
    if (isRemoteFileUrl(resolved)) {
      return {
        ok: false,
        message: `Navigation to remote file host "${resolved.hostname}" is not permitted.`,
      }
    }
    if (!isAllowedOriginTransition(current, resolved)) {
      return {
        ok: false,
        message:
          current.protocol === 'file:' && resolved.protocol === 'file:'
            ? fileScopeMessage(current, `Path "${trimmedPath}"`)
            : `Path "${trimmedPath}" resolves outside the current origin (${originLabel(current)}).`,
      }
    }
    return { ok: true, url: resolved.href }
  }

  const target = parseUrl(input.url ?? '')
  if (target === undefined) {
    return { ok: false, message: `Invalid target URL "${input.url ?? ''}".` }
  }
  if (current === undefined) {
    return {
      ok: false,
      message:
        'Cannot verify the current window origin; retry once the window has a committed URL.',
    }
  }
  if (current.protocol !== 'about:' && current.protocol !== 'chrome-error:') {
    if (!isAllowedOriginTransition(current, target)) {
      return {
        ok: false,
        message:
          current.protocol === 'file:' && target.protocol === 'file:'
            ? fileScopeMessage(current, `URL "${target.href}"`)
            : `Cross-origin navigation from ${originLabel(current)} to "${target.href}" is blocked by default.`,
      }
    }
    return { ok: true, url: target.href }
  }
  // From about:blank or a Chromium error page, permit loopback HTTP(S) and custom app schemes.
  // Local file: is refused: with no current file: document there is no directory to confine it to.
  if (target.protocol === 'file:') {
    const onErrorPage = current.protocol === 'chrome-error:'
    return {
      ok: false,
      message: `Navigation from ${onErrorPage ? 'an error page' : 'about:blank'} to local file "${target.href}" is blocked; file: navigation is only allowed below the directory of a current file: document.${onErrorPage ? ' Use action "back" to return to the previous document, if there is one.' : ''}`,
    }
  }
  if (target.protocol === 'about:' && target.href !== 'about:blank') {
    return {
      ok: false,
      message: `Navigation to "${target.href}" is blocked by default.`,
    }
  }
  if (
    (target.protocol === 'http:' || target.protocol === 'https:') &&
    !LOOPBACK_HOSTS.has(target.hostname)
  ) {
    return {
      ok: false,
      message: `Navigation from ${current.protocol === 'chrome-error:' ? 'error page' : 'about:blank'} to non-loopback URL "${target.href}" is blocked by default.`,
    }
  }
  return { ok: true, url: target.href }
}

const DESCRIPTION = [
  'Navigate the active window (or windowId, which also selects it) without eval: action "goto"',
  '(default) with path (resolved against current origin) or same-origin/custom-protocol url, or',
  'history "back" / "forward". Blocks untrusted schemes (javascript:, data:, blob:, vbscript:) and',
  'cross-origin transitions. Waits within readyTimeoutMs (default 5000) for readiness and optional',
  'waitForSelector. Full-document navigations clear prior refs; same-document transitions keep them.',
  'Returns: { ok, session_id, navigated, renderer_ready, previous_url, url }.',
  'Errors: NAVIGATION_PREVENTED (beforeunload blocked; snapshots kept), BAD_ARGUMENT',
  '(missing/conflicting path|url, blocked scheme/origin, rejected navigation, invalid selector),',
  'WAIT_TIMEOUT (retryable), REF_NOT_FOUND, TRANSPORT_UNSUPPORTED, NOT_RUNNING.',
].join(' ')

/** `electron_navigate` — navigate to a same-origin URL/path or step back/forward in history. */
export const navigateTool: AnyToolDefinition = defineTool({
  name: 'electron_navigate',
  title: 'Navigate a window',
  description: DESCRIPTION,
  inputSchema: z.object({
    action: z
      .enum(['goto', 'back', 'forward'])
      .optional()
      .describe('Navigation action. Default "goto".'),
    path: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Route, query, or hash resolved against the current window origin (action "goto").',
      ),
    url: z
      .string()
      .min(1)
      .optional()
      .describe('Same-origin or matching custom-protocol URL to load (action "goto").'),
    waitForSelector: z
      .string()
      .min(1)
      .optional()
      .describe('Once the page is ready, wait for this selector to be visible.'),
    readyTimeoutMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_READY_TIMEOUT_MS)
      .optional()
      .describe('Budget in ms for navigation, readiness, and waitForSelector. Default 5000.'),
    windowId: z
      .string()
      .min(1)
      .optional()
      .describe('Window to navigate and select. Default: active.'),
    sessionId: sessionIdField,
  }),
  operationType: 'command',
  handler: async (args, ctx) => {
    const action = args.action ?? 'goto'
    const managed = ctx.sessions.resolve(args.sessionId)
    const meta = { startedAt: ctx.startedAt, now: ctx.now, session_id: managed.id }
    if (action === 'goto') {
      if ((args.path === undefined) === (args.url === undefined)) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: 'Provide exactly one of path or url when action is "goto".',
        })
      }
      const staticErr = validateStaticGotoInput({ path: args.path, url: args.url })
      if (staticErr !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: staticErr,
          details: {
            ...(args.path !== undefined ? { path: args.path } : {}),
            ...(args.url !== undefined ? { url: args.url } : {}),
          },
        })
      }
    } else if (args.path !== undefined || args.url !== undefined) {
      return makeError('BAD_ARGUMENT', {
        ...meta,
        message: `path and url are only valid when action is "goto", not "${action}".`,
      })
    }

    assertCapability(managed.transport, 'supportsRendererEval')
    const session = managed.session
    if (typeof session.navigate !== 'function') {
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'This transport does not support page navigation.',
        { transport: managed.transport.id, capability: 'navigate' },
      )
    }
    const windows = await session.windowsList()
    const windowId = args.windowId ?? (windows.find((window) => window.focused) ?? windows[0])?.id
    if (windowId === undefined) {
      return makeError('REF_NOT_FOUND', { ...meta, message: 'No Electron window to navigate.' })
    }
    await session.activateWindow({ kind: 'id', id: windowId })

    const deadline = ctx.now() + (args.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS)
    const remaining = (): number => Math.max(0, deadline - ctx.now())
    const mark = randomUUID()
    let markedUrlRaw: unknown
    for (;;) {
      ctx.signal?.throwIfAborted()
      try {
        markedUrlRaw = await session.evaluate('renderer', MARK_BODY, { mark })
        break
      } catch (err) {
        if (!isRendererNavigation(err)) throw err
        if (remaining() === 0) {
          return makeError('WAIT_TIMEOUT', {
            ...meta,
            message:
              'The page was still navigating when readyTimeoutMs ran out before starting navigation.',
            details: { renderer_ready: false, navigating: true },
            next_actions: ['electron_snapshot({ format: "text" })'],
          })
        }
      }
      await sleep(Math.min(NAV_POLL_MS, remaining()), ctx.signal)
    }

    const previousUrl =
      typeof markedUrlRaw === 'string' && markedUrlRaw !== ''
        ? markedUrlRaw
        : (windows.find((window) => window.id === windowId)?.url ?? '')

    let request: NavigateRequest
    let targetUrl: string | undefined
    if (action === 'goto') {
      const resolved = resolveNavigationTarget(previousUrl, { path: args.path, url: args.url })
      if (!resolved.ok) {
        await session.evaluate('renderer', CLEAR_MARK_BODY, { mark }).catch(() => undefined)
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: resolved.message,
          details: {
            current_url: previousUrl,
            ...(args.path !== undefined ? { path: args.path } : {}),
            ...(args.url !== undefined ? { url: args.url } : {}),
          },
        })
      }
      targetUrl = resolved.url
      request = { action: 'goto', url: resolved.url }
    } else {
      request = { action }
    }

    const watermark = await captureDialogWatermark(session)
    ctx.signal?.throwIfAborted()
    const nav = await session.navigate({ kind: 'id', id: windowId }, request)
    const navStartedAt = ctx.now()
    if (!nav.navigated) {
      if (nav.errorText !== undefined) {
        if (nav.errorText === 'net::ERR_ABORTED') {
          const graceMs = Math.max(0, PREVENTED_UNLOAD_GRACE_MS - (ctx.now() - navStartedAt))
          const blocked = await waitForPreventedUnload(
            session,
            windowId,
            watermark,
            graceMs,
            ctx.signal,
          )
          if (blocked !== undefined) {
            await session.evaluate('renderer', CLEAR_MARK_BODY, { mark }).catch(() => undefined)
            return makeNavigationPreventedError(meta, 'navigate', blocked, session.transport, {
              previous_url: previousUrl,
              ...(targetUrl !== undefined ? { target_url: targetUrl } : {}),
            })
          }
        }
        ctx.snapshots.clear(managed.id)
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: `Navigation was rejected or failed (${nav.errorText}).`,
          details: {
            error_text: nav.errorText,
            previous_url: previousUrl,
            ...(targetUrl !== undefined ? { target_url: targetUrl } : {}),
          },
          next_actions: ['electron_snapshot({ format: "text" })'],
        })
      }
      await session.evaluate('renderer', CLEAR_MARK_BODY, { mark }).catch(() => undefined)
      const rendererReady = await awaitRendererReady(session, remaining(), ctx.signal)
      return makeSuccess(
        {
          session_id: managed.id,
          navigated: false,
          renderer_ready: rendererReady,
          previous_url: previousUrl,
          url: previousUrl,
        },
        meta,
      )
    }

    // Same-document hash no-op does not unload or change location.href; skip the swap wait.
    const sameHashNoOp = action === 'goto' && targetUrl === previousUrl && previousUrl.includes('#')
    let settled = sameHashNoOp
    let documentReplaced = false
    if (!settled) {
      for (;;) {
        ctx.signal?.throwIfAborted()
        try {
          const state = await session.evaluate<{ sameDoc?: boolean; url?: string }>(
            'renderer',
            NAV_STATE_BODY,
            { mark },
          )
          if (state?.sameDoc !== true) {
            documentReplaced = true
            settled = true
          } else if (typeof state.url === 'string' && state.url !== previousUrl) {
            settled = true
          }
        } catch (err) {
          if (!isRendererNavigation(err)) throw err
          // Execution context teardown proves the previous document is being replaced.
          documentReplaced = true
        }
        if (settled) break
        if (!documentReplaced) {
          const blocked = await findPreventedUnload(session, windowId, watermark)
          if (blocked !== undefined) {
            await session.evaluate('renderer', CLEAR_MARK_BODY, { mark }).catch(() => undefined)
            return makeNavigationPreventedError(meta, 'navigate', blocked, session.transport, {
              previous_url: previousUrl,
              ...(targetUrl !== undefined ? { target_url: targetUrl } : {}),
            })
          }
        }
        if (remaining() === 0) break
        await sleep(Math.min(NAV_POLL_MS, remaining()), ctx.signal)
      }
    }

    if (!settled && !documentReplaced) {
      const graceMs = Math.max(0, PREVENTED_UNLOAD_GRACE_MS - (ctx.now() - navStartedAt))
      const blocked = await waitForPreventedUnload(
        session,
        windowId,
        watermark,
        graceMs,
        ctx.signal,
      )
      if (blocked !== undefined) {
        await session.evaluate('renderer', CLEAR_MARK_BODY, { mark }).catch(() => undefined)
        return makeNavigationPreventedError(meta, 'navigate', blocked, session.transport, {
          previous_url: previousUrl,
          ...(targetUrl !== undefined ? { target_url: targetUrl } : {}),
        })
      }
    }

    // Clear refs unless we positively observed a settled same-document transition.
    if (documentReplaced || !settled) {
      ctx.snapshots.clear(managed.id)
    } else {
      await session.evaluate('renderer', CLEAR_MARK_BODY, { mark }).catch(() => undefined)
    }
    const rendererReady = settled && (await awaitRendererReady(session, remaining(), ctx.signal))

    if (args.waitForSelector !== undefined) {
      if (!settled) {
        return makeError('WAIT_TIMEOUT', {
          ...meta,
          message: `The page was still navigating when the wait for "${args.waitForSelector}" ran out.`,
          next_actions: [
            `electron_wait_for_selector({ selector: ${JSON.stringify(args.waitForSelector)} })`,
            'electron_snapshot()',
          ],
          details: { renderer_ready: false, navigating: true },
        })
      }
      const timeoutMs = remaining()
      const raw = await pollAcrossNavigation(
        ctx,
        session,
        {
          body: buildWaitForSelectorBody(),
          arg: { selector: args.waitForSelector, state: 'visible', timeoutMs },
        },
        timeoutMs,
      )
      if (raw?.invalid_selector === true) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: `Invalid CSS selector${typeof raw.error === 'string' ? `: ${raw.error}` : '.'}`,
        })
      }
      if (raw?.satisfied !== true) {
        const navigating = raw?.navigating === true
        return makeError('WAIT_TIMEOUT', {
          ...meta,
          message: navigating
            ? `The page was still navigating when the wait for "${args.waitForSelector}" ran out.`
            : `The page navigated but "${args.waitForSelector}" was not visible in time.`,
          next_actions: [
            ...(navigating
              ? [
                  `electron_wait_for_selector({ selector: ${JSON.stringify(args.waitForSelector)} })`,
                ]
              : []),
            'electron_snapshot()',
          ],
          details: { renderer_ready: rendererReady, ...(navigating && { navigating }) },
        })
      }
    }

    const url = await session.evaluate<unknown>('renderer', URL_BODY).catch(async () => {
      const after = await session.windowsList().catch(() => [])
      return after.find((window) => window.id === windowId)?.url ?? ''
    })
    return makeSuccess(
      {
        session_id: managed.id,
        navigated: true,
        renderer_ready: rendererReady,
        previous_url: previousUrl,
        url: typeof url === 'string' ? url : '',
      },
      meta,
    )
  },
})
