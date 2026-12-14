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
import { assertCapability, type NavigateRequest } from '../../transports/index.js'
import { isRendererNavigation } from '../../transports/navigation.js'
import { sessionIdField } from '../schema.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { buildWaitForSelectorBody } from '../wait/body.js'
import { pollAcrossNavigation } from '../wait/poll.js'
import { sleep } from '../wait/sleep.js'
import { awaitRendererReady, DEFAULT_READY_TIMEOUT_MS, MAX_READY_TIMEOUT_MS } from './ready.js'

const MARK_BODY = 'globalThis.__stagewrightNavMark = arg.mark; return true'
const NAV_STATE_BODY =
  'return { sameDoc: globalThis.__stagewrightNavMark === arg.mark, url: location.href }'
const URL_BODY = 'return location.href'
const NAV_POLL_MS = 25

const BLOCKED_SCHEMES = new Set(['javascript:', 'vbscript:', 'data:', 'blob:'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const HAS_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

/** Outcome of resolving and validating a `goto` destination against the current window URL. */
export type ResolvedNavigationTarget =
  { readonly ok: true; readonly url: string } | { readonly ok: false; readonly message: string }

function parseUrl(raw: string): URL | undefined {
  if (raw === '') return undefined
  try {
    return new URL(raw)
  } catch {
    return undefined
  }
}

function originLabel(parsed: URL): string {
  return parsed.origin !== 'null' ? parsed.origin : `${parsed.protocol}//${parsed.host}`
}

function isAllowedOriginTransition(current: URL, target: URL): boolean {
  if (current.protocol === 'http:' || current.protocol === 'https:') {
    return target.protocol === current.protocol && target.origin === current.origin
  }
  if (current.protocol === 'file:') {
    return target.protocol === 'file:'
  }
  return target.protocol === current.protocol && target.host === current.host
}

/**
 * Resolve `path` or `url` against `currentUrl` and enforce the default same-origin / custom-protocol
 * navigation boundary. Exported so unit tests can exercise every scheme and origin edge directly.
 */
export function resolveNavigationTarget(
  currentUrl: string,
  input: { readonly path?: string | undefined; readonly url?: string | undefined },
): ResolvedNavigationTarget {
  const current = parseUrl(currentUrl)
  if (input.path !== undefined) {
    if (
      HAS_SCHEME.test(input.path) ||
      input.path.startsWith('//') ||
      input.path.startsWith('\\\\')
    ) {
      return {
        ok: false,
        message:
          'path must be a relative route, query, or hash (not a full or protocol-relative URL); pass url instead.',
      }
    }
    if (current === undefined || current.protocol === 'about:') {
      return {
        ok: false,
        message: `Cannot resolve relative path "${input.path}" against current URL "${currentUrl || 'about:blank'}"; pass an explicit url instead.`,
      }
    }
    let resolved: URL
    try {
      resolved = new URL(input.path, current)
    } catch {
      return { ok: false, message: `Invalid navigation path "${input.path}".` }
    }
    if (BLOCKED_SCHEMES.has(resolved.protocol)) {
      return {
        ok: false,
        message: `Navigation to blocked scheme "${resolved.protocol}" is not permitted.`,
      }
    }
    if (!isAllowedOriginTransition(current, resolved)) {
      return {
        ok: false,
        message: `Path "${input.path}" resolves outside the current origin (${originLabel(current)}).`,
      }
    }
    return { ok: true, url: resolved.href }
  }

  const rawUrl = input.url ?? ''
  const target = parseUrl(rawUrl)
  if (target === undefined) {
    return { ok: false, message: `Invalid target URL "${rawUrl}".` }
  }
  if (BLOCKED_SCHEMES.has(target.protocol)) {
    return {
      ok: false,
      message: `Navigation to blocked scheme "${target.protocol}" is not permitted.`,
    }
  }
  if (current !== undefined && current.protocol !== 'about:') {
    if (!isAllowedOriginTransition(current, target)) {
      return {
        ok: false,
        message: `Cross-origin navigation from ${originLabel(current)} to "${target.href}" is blocked by default.`,
      }
    }
    return { ok: true, url: target.href }
  }
  // From about:blank (or an unknown initial URL), permit loopback HTTP(S), file:, and custom app schemes.
  if (
    (target.protocol === 'http:' || target.protocol === 'https:') &&
    !LOOPBACK_HOSTS.has(target.hostname)
  ) {
    return {
      ok: false,
      message: `Navigation from about:blank to non-loopback URL "${target.href}" is blocked by default.`,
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
  'Errors: BAD_ARGUMENT (missing/conflicting path|url, blocked scheme/origin, rejected navigation,',
  'invalid selector), WAIT_TIMEOUT (retryable), REF_NOT_FOUND, TRANSPORT_UNSUPPORTED, NOT_RUNNING.',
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
    windowId: z.string().optional().describe('Window to navigate and select. Default: active.'),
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
    } else if (args.path !== undefined || args.url !== undefined) {
      return makeError('BAD_ARGUMENT', {
        ...meta,
        message: `path and url are only valid when action is "goto", not "${action}".`,
      })
    }

    assertCapability(managed.transport, 'supportsRendererEval')
    const session = managed.session
    const windows = await session.windowsList()
    const windowId = args.windowId ?? (windows.find((window) => window.focused) ?? windows[0])?.id
    if (windowId === undefined) {
      return makeError('REF_NOT_FOUND', { ...meta, message: 'No Electron window to navigate.' })
    }
    await session.activateWindow({ kind: 'id', id: windowId })

    const previousUrlRaw = await session.evaluate<unknown>('renderer', URL_BODY).catch(() => {
      return windows.find((window) => window.id === windowId)?.url ?? ''
    })
    const previousUrl = typeof previousUrlRaw === 'string' ? previousUrlRaw : ''

    let request: NavigateRequest
    let targetUrl: string | undefined
    if (action === 'goto') {
      const resolved = resolveNavigationTarget(previousUrl, { path: args.path, url: args.url })
      if (!resolved.ok) {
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

    const deadline = ctx.now() + (args.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS)
    const remaining = (): number => Math.max(0, deadline - ctx.now())
    const mark = randomUUID()
    for (;;) {
      ctx.signal?.throwIfAborted()
      try {
        await session.evaluate('renderer', MARK_BODY, { mark })
        break
      } catch (err) {
        if (!isRendererNavigation(err) || remaining() === 0) throw err
      }
      await sleep(Math.min(NAV_POLL_MS, remaining()), ctx.signal)
    }

    ctx.signal?.throwIfAborted()
    const nav = await session.navigate({ kind: 'id', id: windowId }, request)
    if (!nav.navigated) {
      if (nav.errorText !== undefined) {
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
      return makeSuccess(
        {
          session_id: managed.id,
          navigated: false,
          renderer_ready: true,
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
        }
        if (settled || remaining() === 0) break
        await sleep(Math.min(NAV_POLL_MS, remaining()), ctx.signal)
      }
    }

    if (documentReplaced) {
      ctx.snapshots.clear(managed.id)
    }
    const rendererReady = settled && (await awaitRendererReady(session, remaining(), ctx.signal))

    if (args.waitForSelector !== undefined) {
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
