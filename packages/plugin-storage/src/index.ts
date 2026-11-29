/**
 * `@electron-stagewright/plugin-storage` — read, seed, and assert an Electron app's storage (cookies,
 * the storage snapshot, per-key Web Storage, and IndexedDB) for agent-driven testing (ADR-018, built on the
 * ADR-004 plugin contract). Seed a cookie before a flow ("skip the login screen"), assert a cookie or
 * localStorage value after ("the cart survived a reload"), read/set/remove a single
 * `localStorage` / `sessionStorage` key, or read/write IndexedDB records.
 *
 * This plugin is HYBRID — two trust postures:
 *
 * - **No-eval seam tools** ride a dedicated TRANSPORT SEAM, not eval, and are gated on the transport's
 *   `canAccessStorage` capability (otherwise `storage.UNSUPPORTED`): the cookie and snapshot tools
 *   (`storage_cookies`, `storage_set_cookie`, `storage_clear_cookies`, `storage_snapshot`) through
 *   Playwright's BrowserContext / the CDP Storage + Network domains, and the per-key Web Storage tools
 *   (`storage_local_*` / `storage_session_*` — get/set/remove/keys/clear) through the CDP DOMStorage
 *   domain, which reads and writes the active page's storage without running page JavaScript.
 * - **IndexedDB tools** (`storage_idb_*` — schema/get/keys/count/set/delete/clear) read and mutate
 *   records in EXISTING databases / object stores. They run renderer JS (the async `indexeddb.ts`
 *   body), so they are renderer-eval gated: registered only when the server permits renderer eval
 *   (`--allow-eval=renderer`) and re-asserted at the boundary (`storage.EVAL_REQUIRED`). They are
 *   bounded to existing databases/stores (never creating or upgrading a schema) and refuse a missing
 *   one (`storage.NOT_FOUND`).
 *
 * SECURITY: a cookie VALUE can carry a secret (an auth token), so cookie values are redacted by default
 * before they reach the agent (`revealValues` opts out, mirroring the network plugin's
 * `redactSecureDefaults`). Reading is the secret-surface concern; writing (`storage_set_cookie`) uses
 * the agent's own value. Web Storage VALUES are NOT redacted — they are app state, and redacting them
 * would defeat the read tools' assert-a-persisted-value purpose; treat the output as sensitive if the
 * app stores tokens in `localStorage` (the same asymmetry the snapshot documents). IndexedDB record
 * values are likewise returned verbatim by default, with an opt-in `redactValues` config for apps that
 * keep secrets there.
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
  type CookieFilter,
  type StorageCookie,
  type StorageSnapshot,
  type StagewrightPlugin,
  StagewrightError,
  type WebStorageArea,
  type WebStorageRequest,
  type WebStorageResponse,
  type ToolContext,
  type ToolResult,
  type TransportSession,
} from '@electron-stagewright/core'
import {
  createPluginConfigState,
  requireTransportCapability,
  sessionIdField,
} from '@electron-stagewright/core/plugin-sdk'
import { z } from 'zod'

import { INDEXEDDB_BODY, type IdbRequest, type IdbResult } from './indexeddb.js'

/** Which Web Storage area a per-key tool targets. */
type StorageScope = WebStorageArea

/** Plugin namespace — must match {@link storagePlugin.name}; the loader prefixes its tools with it. */
const STORAGE_NAMESPACE = 'storage'
/** Plugin package version advertised by `electron_plugins`; read from package.json so it cannot drift. */
const STORAGE_PLUGIN_VERSION = readPackageVersion(import.meta.url)
const STORAGE_INTROSPECTION = {
  requirements: {
    evalTargets: ['renderer'],
    transportCapabilities: ['canAccessStorage', 'supportsRendererEval'],
  },
  config: { safeFields: ['revealValues', 'redactValues'] },
} as const

const configSchema = z.object({
  revealValues: z
    .boolean()
    .default(false)
    .describe(
      'Return cookie VALUES verbatim instead of redacting them. Off by default — a cookie value can be an auth token.',
    ),
  redactValues: z
    .boolean()
    .default(false)
    .describe(
      'Redact IndexedDB record VALUES (replace with "[redacted]") in read results. Off by default (IndexedDB values are app state); turn on if the app stores secrets there.',
    ),
})

/** Resolved plugin configuration — the validated output of {@link configSchema}. */
type StorageConfig = z.infer<typeof configSchema>

/** Defaults used until `setup` runs (mirror the schema defaults). */
const DEFAULT_CONFIG: StorageConfig = { revealValues: false, redactValues: false }

/** Build a fresh storage plugin whose configuration belongs to one server instance. */
export function createStoragePlugin(): StagewrightPlugin {
  const config = createPluginConfigState(DEFAULT_CONFIG)

  /** The envelope meta a plugin tool threads into `makeSuccess` / `makePluginError`. */
  interface PluginMeta {
    readonly startedAt: number
    readonly now: () => number
    readonly session_id?: string
  }

  /** Replace a cookie's value with `[redacted]` unless `revealValues` is on (the secret-surface bound). */
  function redactCookie(cookie: StorageCookie): StorageCookie {
    return config.current.revealValues ? cookie : { ...cookie, value: '[redacted]' }
  }

  /** Redact every cookie's value (for the read paths) before the agent sees it. */
  function redactCookies(cookies: readonly StorageCookie[]): StorageCookie[] {
    return cookies.map(redactCookie)
  }

  /**
   * Resolve the session + assert its transport can access storage (`canAccessStorage`). Returns the
   * session, or the plugin-error envelope to return instead. Not eval-gated — this is a transport seam.
   */
  function requireStorage(
    ctx: ToolContext,
    sessionId: string | undefined,
    meta: PluginMeta,
  ): { session: TransportSession; sessionId: string } | { error: ToolResult } {
    const managed = ctx.sessions.resolve(sessionId)
    const capability = requireTransportCapability(
      managed.transport.capabilities,
      'canAccessStorage',
      () =>
        makePluginError('storage.UNSUPPORTED', {
          ...meta,
          session_id: managed.id,
          message:
            'This session’s transport cannot access storage; use the default Playwright launch transport or a CDP attach session.',
        }),
    )
    if (!capability.supported) {
      return {
        error: capability.fallback,
      }
    }
    return { session: managed.session, sessionId: managed.id }
  }

  /** Build a {@link CookieFilter} from the agent-facing `url` / `name` args (the allowlist on read/clear). */
  function toCookieFilter(args: {
    url?: string | undefined
    name?: string | undefined
  }): CookieFilter | undefined {
    if (args.url === undefined && args.name === undefined) return undefined
    return {
      ...(args.url !== undefined ? { urls: [args.url] } : {}),
      ...(args.name !== undefined ? { name: args.name } : {}),
    }
  }

  const sessionField = sessionIdField

  const cookiesTool: AnyToolDefinition = defineTool({
    name: 'cookies',
    title: 'Read, set, or clear cookies',
    description: [
      'Manage app cookies (no eval). action="list" (default) returns cookies filtered by optional url/name',
      'with values redacted by default (configure revealValues to inspect); action="set" writes one cookie',
      '(requires name, value, and url or domain); action="clear" clears all or filtered cookies.',
      'Returns: { ok, count, cookies } (list) | { ok, set } (set) | { ok, cleared } (clear).',
      'Errors: storage.UNSUPPORTED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      action: z
        .enum(['list', 'set', 'clear'])
        .optional()
        .describe('Cookie operation: "list" (default), "set", or "clear".'),
      url: z
        .string()
        .min(1)
        .optional()
        .describe('Cookie URL filter (list/clear) or target URL (set).'),
      name: z
        .string()
        .min(1)
        .optional()
        .describe('Cookie name filter (list/clear) or name to set.'),
      value: z.string().optional().describe('Cookie value (action="set" only).'),
      domain: z
        .string()
        .min(1)
        .optional()
        .describe('Cookie domain (action="set", alternative to url).'),
      path: z.string().min(1).optional().describe('Cookie path (action="set", default "/").'),
      expires: z
        .number()
        .finite()
        .optional()
        .describe('Expiry in epoch SECONDS (action="set"; omit for session cookie).'),
      httpOnly: z.boolean().optional(),
      secure: z.boolean().optional(),
      sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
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
      const hasSetOnlyField =
        args.value !== undefined ||
        args.domain !== undefined ||
        args.path !== undefined ||
        args.expires !== undefined ||
        args.httpOnly !== undefined ||
        args.secure !== undefined ||
        args.sameSite !== undefined
      if (action !== 'set') {
        if (hasSetOnlyField) {
          return makeError('BAD_ARGUMENT', {
            ...errMeta,
            message: `storage_cookies action "${action}" does not accept write fields (value/domain/path/expires/httpOnly/secure/sameSite).`,
          })
        }
        const guard = requireStorage(ctx, args.sessionId, meta)
        if ('error' in guard) return guard.error
        const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
        if (action === 'list') {
          const cookies = redactCookies(await guard.session.getCookies(toCookieFilter(args)))
          return makeSuccess({ count: cookies.length, cookies }, sessionMeta)
        }
        await guard.session.clearCookies(toCookieFilter(args))
        return makeSuccess(
          {
            cleared:
              args.name !== undefined ? args.name : args.url !== undefined ? args.url : 'all',
          },
          sessionMeta,
        )
      }
      const { name, value } = args
      if (name === undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'storage_cookies action "set" requires a non-empty name.',
        })
      }
      if (value === undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'storage_cookies action "set" requires value.',
        })
      }
      if (args.url === undefined && args.domain === undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'storage_cookies action "set" requires a url or a domain.',
        })
      }
      if (args.url !== undefined && (args.domain !== undefined || args.path !== undefined)) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'storage_cookies action "set" accepts either url OR domain/path, not both.',
        })
      }
      if (args.sameSite === 'None' && args.secure === false) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'storage_cookies action "set" with sameSite "None" cannot set secure: false.',
        })
      }
      const guard = requireStorage(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
      // Playwright's addCookies requires a url OR a domain+path pair; default path to "/".
      const cookiePath =
        args.path ?? (args.url === undefined && args.domain !== undefined ? '/' : undefined)
      const cookie: StorageCookie = {
        name,
        value,
        ...(args.url !== undefined ? { url: args.url } : {}),
        ...(args.domain !== undefined ? { domain: args.domain } : {}),
        ...(cookiePath !== undefined ? { path: cookiePath } : {}),
        ...(args.expires !== undefined ? { expires: args.expires } : {}),
        ...(args.httpOnly !== undefined ? { httpOnly: args.httpOnly } : {}),
        ...(args.secure !== undefined ? { secure: args.secure } : {}),
        ...(args.sameSite !== undefined ? { sameSite: args.sameSite } : {}),
      }
      await guard.session.setCookie(cookie)
      return makeSuccess({ set: cookie.name }, sessionMeta)
    },
  })

  const snapshotTool: AnyToolDefinition = defineTool({
    name: 'snapshot',
    title: 'Read the storage snapshot',
    description: [
      'Return a point-in-time storage snapshot — every cookie plus each visited origin’s localStorage —',
      'the no-eval way to ASSERT persisted state. Cookie values are redacted by default; localStorage',
      'values are NOT (they are app state, not cookie secrets — treat them as sensitive if your app stores',
      'tokens there). Returns: { ok, cookies, origins }. Errors: storage.UNSUPPORTED, NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({ ...sessionField }),
    operationType: 'query',
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireStorage(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
      const snapshot: StorageSnapshot = await guard.session.storageSnapshot()
      return makeSuccess(
        { cookies: redactCookies(snapshot.cookies), origins: snapshot.origins },
        sessionMeta,
      )
    },
  })

  // Per-key Web Storage rides the browser's DOMStorage protocol (no page JS, no eval gate).

  /**
   * Run one {@link WebStorageRequest} through the storage seam. A failed DOMStorage command (quota
   * exceeded, an opaque origin) becomes `storage.ACCESS_FAILED`; anything else, such as a closed window
   * or a dropped connection, keeps its own code.
   */
  async function runWebStorage(
    session: TransportSession,
    req: WebStorageRequest,
    meta: PluginMeta,
  ): Promise<{ result: WebStorageResponse } | { error: ToolResult }> {
    let result: WebStorageResponse
    try {
      result = await session.webStorage(req)
    } catch (err) {
      // Only a failed DOMStorage command is a storage failure; a closed window or a dropped session is not.
      const message = err instanceof Error ? err.message : String(err)
      const storageFailure =
        message.includes('DOMStorage.') &&
        (!(err instanceof StagewrightError) || err.code === 'INTERNAL_ERROR')
      if (!storageFailure) throw err
      return {
        error: makePluginError('storage.ACCESS_FAILED', {
          ...meta,
          message: `Storage access failed: ${message}`,
        }),
      }
    }
    if (
      typeof result?.origin !== 'string' ||
      (req.op === 'items' && !Array.isArray(result.entries))
    ) {
      return {
        error: makePluginError('storage.ACCESS_FAILED', {
          ...meta,
          message: 'The transport returned no usable storage result.',
        }),
      }
    }
    return { result }
  }

  /** Read every item of `scope` as a Map, or the error envelope. */
  async function readItems(
    session: TransportSession,
    scope: StorageScope,
    meta: PluginMeta,
  ): Promise<{ origin: string; items: Map<string, string> } | { error: ToolResult }> {
    const run = await runWebStorage(session, { area: scope, op: 'items' }, meta)
    if ('error' in run) return run
    return { origin: run.result.origin, items: new Map(run.result.entries ?? []) }
  }

  /**
   * Resolve the session + assert renderer eval is permitted (policy) AND supported (capability), for the
   * IndexedDB tools. Returns the session, or the plugin-error envelope to return instead. The policy
   * check (`storage.EVAL_REQUIRED`) is normally unreachable via dispatch because the tools are hidden
   * when renderer eval is off; it is the documented re-assert. The capability check
   * (`storage.UNSUPPORTED`) IS reachable — a session on a transport without `supportsRendererEval`.
   */
  function requireRendererEval(
    ctx: ToolContext,
    sessionId: string | undefined,
    meta: PluginMeta,
  ): { session: TransportSession; sessionId: string } | { error: ToolResult } {
    if (!ctx.allowEvalRenderer) {
      return {
        error: makePluginError('storage.EVAL_REQUIRED', {
          ...meta,
          ...(sessionId !== undefined ? { session_id: sessionId } : {}),
          message:
            'This storage tool runs renderer JS (IndexedDB); start the server with --allow-eval=renderer (or bare --allow-eval) to enable it.',
        }),
      }
    }
    const managed = ctx.sessions.resolve(sessionId)
    const capability = requireTransportCapability(
      managed.transport.capabilities,
      'supportsRendererEval',
      () =>
        makePluginError('storage.UNSUPPORTED', {
          ...meta,
          session_id: managed.id,
          message:
            'This session’s transport cannot evaluate in the renderer; use the default Playwright launch transport or a CDP attach session.',
        }),
    )
    if (!capability.supported) {
      return {
        error: capability.fallback,
      }
    }
    return { session: managed.session, sessionId: managed.id }
  }

  const evalGated = { requiresEvalFlag: true, evalTarget: 'renderer' } as const

  const kvTool: AnyToolDefinition = defineTool({
    name: 'kv',
    title: 'Read or mutate localStorage / sessionStorage',
    description: [
      'Read or write Web Storage (`scope`: "local" | "session") without running page JS (no eval).',
      'action="get" reads `key` or `keys` (missing -> null, verbatim); action="set" writes `key` + `value`;',
      'action="remove" deletes `key`; action="keys" lists all keys; action="clear" clears the area.',
      'Returns: { ok, scope, origin, key?, value?, items?, set?, removed?, count?, keys?, cleared? }.',
      'Errors: storage.UNSUPPORTED, storage.ACCESS_FAILED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      scope: z.enum(['local', 'session']).describe('Web Storage area: "local" or "session".'),
      action: z
        .enum(['get', 'set', 'remove', 'keys', 'clear'])
        .describe('Storage operation: "get", "set", "remove", "keys", or "clear".'),
      key: z.string().optional().describe('Single key (get/set/remove).'),
      keys: z
        .array(z.string())
        .min(1)
        .optional()
        .describe('Multiple keys to read in one round-trip (get).'),
      value: z.string().optional().describe('String value to store (set).'),
      ...sessionField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const errMeta: PluginMeta = {
        ...meta,
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      }
      const scope: StorageScope = args.scope
      switch (args.action) {
        case 'get': {
          if ((args.key === undefined) === (args.keys === undefined)) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_kv action "get" requires exactly one of key or keys.',
            })
          }
          if (args.value !== undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_kv action "get" does not accept value.',
            })
          }
          const guard = requireStorage(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          const read = await readItems(guard.session, scope, sessionMeta)
          if ('error' in read) return read.error
          const valueOf = (key: string): string | null => read.items.get(key) ?? null
          if (args.keys !== undefined) {
            return makeSuccess(
              {
                scope,
                origin: read.origin,
                items: args.keys.map((key) => ({ key, value: valueOf(key) })),
              },
              sessionMeta,
            )
          }
          const key = args.key
          if (key === undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_kv action "get" requires key or keys.',
            })
          }
          return makeSuccess({ scope, origin: read.origin, key, value: valueOf(key) }, sessionMeta)
        }
        case 'set': {
          const { key, value } = args
          if (key === undefined || value === undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_kv action "set" requires both key and value.',
            })
          }
          if (args.keys !== undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_kv action "set" does not accept keys.',
            })
          }
          const guard = requireStorage(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          const run = await runWebStorage(
            guard.session,
            { area: scope, op: 'set', key, value },
            sessionMeta,
          )
          if ('error' in run) return run.error
          return makeSuccess({ scope, origin: run.result.origin, set: key }, sessionMeta)
        }
        case 'remove': {
          const { key } = args
          if (key === undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_kv action "remove" requires key.',
            })
          }
          if (args.keys !== undefined || args.value !== undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_kv action "remove" does not accept keys or value.',
            })
          }
          const guard = requireStorage(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          const run = await runWebStorage(
            guard.session,
            { area: scope, op: 'remove', key },
            sessionMeta,
          )
          if ('error' in run) return run.error
          return makeSuccess({ scope, origin: run.result.origin, removed: key }, sessionMeta)
        }
        case 'keys':
        case 'clear': {
          if (args.key !== undefined || args.keys !== undefined || args.value !== undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: `storage_kv action "${args.action}" does not accept key, keys, or value.`,
            })
          }
          const guard = requireStorage(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          if (args.action === 'keys') {
            const read = await readItems(guard.session, scope, sessionMeta)
            if ('error' in read) return read.error
            const keys = [...read.items.keys()]
            return makeSuccess(
              { scope, origin: read.origin, count: keys.length, keys },
              sessionMeta,
            )
          }
          const run = await runWebStorage(guard.session, { area: scope, op: 'clear' }, sessionMeta)
          if ('error' in run) return run.error
          return makeSuccess({ scope, origin: run.result.origin, cleared: true }, sessionMeta)
        }
      }
    },
  })

  // IndexedDB runs a fixed renderer body (eval-gated) and never creates/upgrades schemas.

  /**
   * Run one {@link IdbRequest} in the renderer via the fixed {@link INDEXEDDB_BODY}, returning the
   * validated success or the plugin-error envelope. Maps missing database/store/index to
   * `storage.NOT_FOUND` and renderer/transaction faults to `storage.ACCESS_FAILED`.
   */
  async function runIndexedDb(
    session: TransportSession,
    req: IdbRequest,
    meta: PluginMeta,
  ): Promise<{ result: Extract<IdbResult, { ok: true }> } | { error: ToolResult }> {
    let result: unknown
    try {
      result = await session.evaluate<unknown>('renderer', INDEXEDDB_BODY, req)
    } catch (err) {
      if (
        err instanceof StagewrightError &&
        err.code !== 'INTERNAL_ERROR' &&
        err.code !== 'EVAL_RUNTIME_ERROR'
      ) {
        throw err
      }
      return {
        error: makePluginError('storage.ACCESS_FAILED', {
          ...meta,
          message: `IndexedDB access failed: ${err instanceof Error ? err.message : String(err)}`,
        }),
      }
    }
    if (result === null || typeof result !== 'object' || !('ok' in result)) {
      return {
        error: makePluginError('storage.ACCESS_FAILED', {
          ...meta,
          message: 'The renderer returned no usable IndexedDB result.',
        }),
      }
    }
    const raw = result as RawIdbResult
    if (raw.ok === false) {
      const reason = typeof raw.reason === 'string' ? raw.reason : 'unknown'
      if (reason === 'database_not_found') {
        return {
          error: makePluginError('storage.NOT_FOUND', {
            ...meta,
            message: `No IndexedDB database named "${req.database ?? ''}" (this plugin operates on existing databases only; it never creates one).`,
          }),
        }
      }
      if (reason === 'store_not_found') {
        return {
          error: makePluginError('storage.NOT_FOUND', {
            ...meta,
            message: `No object store named "${req.store ?? ''}" in database "${req.database ?? ''}".`,
          }),
        }
      }
      if (reason === 'index_not_found') {
        return {
          error: makePluginError('storage.NOT_FOUND', {
            ...meta,
            message: `No index named "${req.index ?? ''}" on object store "${req.store ?? ''}".`,
          }),
        }
      }
      const message =
        reason === 'key_required'
          ? 'This object store uses out-of-line keys; provide a key for the write.'
          : `IndexedDB access failed: ${reason}`
      return { error: makePluginError('storage.ACCESS_FAILED', { ...meta, message }) }
    }
    if (!isUsableIdbSuccess(req, raw)) {
      return {
        error: makePluginError('storage.ACCESS_FAILED', {
          ...meta,
          message: 'The renderer returned a malformed IndexedDB result.',
        }),
      }
    }
    return { result: raw }
  }

  /**
   * The raw, UNTRUSTED shape of whatever `evaluate('renderer', INDEXEDDB_BODY)` returns. The body is fixed,
   * but `evaluate<T>` is still an unchecked process-boundary cast, so the plugin revalidates op-specific
   * success payloads before turning them into wire-visible success envelopes.
   */
  interface RawIdbResult {
    readonly ok?: unknown
    readonly origin?: unknown
    readonly reason?: unknown
    readonly databases?: unknown
    readonly stores?: unknown
    readonly record?: unknown
    readonly records?: unknown
    readonly keys?: unknown
    readonly count?: unknown
    readonly truncated?: unknown
    readonly key?: unknown
    readonly deleted?: unknown
    readonly cleared?: unknown
  }

  function hasOwn(value: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(value, key)
  }

  function isIdbDatabaseInfo(
    value: unknown,
  ): value is { readonly name?: string | undefined; readonly version?: number | undefined } {
    if (typeof value !== 'object' || value === null) return false
    const info = value as { readonly name?: unknown; readonly version?: unknown }
    return (
      (info.name === undefined || typeof info.name === 'string') &&
      (info.version === undefined ||
        (typeof info.version === 'number' && Number.isFinite(info.version)))
    )
  }

  function isIdbKeyPath(value: unknown): value is string | readonly string[] | null {
    return (
      value === null ||
      typeof value === 'string' ||
      (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
    )
  }

  function isIdbStoreInfo(value: unknown): value is {
    readonly name: string
    readonly keyPath: string | readonly string[] | null
    readonly autoIncrement: boolean
    readonly indexes: readonly string[]
  } {
    if (typeof value !== 'object' || value === null) return false
    const store = value as {
      readonly name?: unknown
      readonly keyPath?: unknown
      readonly autoIncrement?: unknown
      readonly indexes?: unknown
    }
    return (
      typeof store.name === 'string' &&
      isIdbKeyPath(store.keyPath) &&
      typeof store.autoIncrement === 'boolean' &&
      Array.isArray(store.indexes) &&
      store.indexes.every((index) => typeof index === 'string')
    )
  }

  function isIdbRecord(
    value: unknown,
  ): value is { readonly key: unknown; readonly value: unknown } {
    return (
      typeof value === 'object' && value !== null && hasOwn(value, 'key') && hasOwn(value, 'value')
    )
  }

  function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value)
  }

  function isUsableIdbSuccess(
    req: IdbRequest,
    result: RawIdbResult,
  ): result is Extract<IdbResult, { ok: true }> {
    if (result.ok !== true || typeof result.origin !== 'string') return false
    switch (req.op) {
      case 'schema':
        return req.database === undefined
          ? Array.isArray(result.databases) && result.databases.every(isIdbDatabaseInfo)
          : Array.isArray(result.stores) && result.stores.every(isIdbStoreInfo)
      case 'get':
        if (req.key !== undefined && req.key !== null) {
          return result.record === null || isIdbRecord(result.record)
        }
        return (
          Array.isArray(result.records) &&
          result.records.every(isIdbRecord) &&
          typeof result.truncated === 'boolean'
        )
      case 'keys':
        return (
          Array.isArray(result.keys) &&
          isFiniteNumber(result.count) &&
          typeof result.truncated === 'boolean'
        )
      case 'count':
        return isFiniteNumber(result.count)
      case 'set':
        return hasOwn(result, 'key') && result.key !== undefined && result.key !== null
      case 'delete':
        return hasOwn(result, 'deleted') && result.deleted !== undefined
      case 'clear':
        return result.cleared === true
    }
    return false
  }

  /** Replace a record's value with `[redacted]` when the `redactValues` config is on. */
  function redactRecord(record: { readonly key: unknown; readonly value: unknown }): {
    readonly key: unknown
    readonly value: unknown
  } {
    return config.current.redactValues
      ? { key: record.key, value: '[redacted]' }
      : { key: record.key, value: record.value }
  }

  /** A JSON key (string / finite number / composite array) the agent can name a record by. */
  const idbKeySchema = z.union([
    z.string(),
    z.number().finite(),
    z.array(z.union([z.string(), z.number().finite()])),
  ])

  /** A key range for the multi-record read / keys / count ops. */
  const idbRangeSchema = z
    .object({
      lower: idbKeySchema.optional(),
      upper: idbKeySchema.optional(),
      lowerOpen: z.boolean().optional(),
      upperOpen: z.boolean().optional(),
    })
    .refine(
      (range) => range.lower !== undefined || range.upper !== undefined,
      'range requires at least one of lower or upper.',
    )
    .refine(
      (range) => range.lowerOpen === undefined || range.lower !== undefined,
      'lowerOpen requires lower.',
    )
    .refine(
      (range) => range.upperOpen === undefined || range.upper !== undefined,
      'upperOpen requires upper.',
    )

  const idbStoreField = {
    database: z.string().min(1).describe('The IndexedDB database name (must already exist).'),
    store: z
      .string()
      .min(1)
      .describe('The object store name (must already exist in the database).'),
    ...sessionField,
  }

  const MAX_IDB_LIMIT = 10_000
  const DEFAULT_IDB_LIMIT = 1000

  const idbReadTool: AnyToolDefinition = defineTool({
    name: 'idb_read',
    title: 'Inspect or read IndexedDB',
    description: [
      'Read existing IndexedDB databases/stores (requires --allow-eval=renderer; never creates schemas).',
      'action="schema" lists databases (or stores when `database` is set); action="get" reads one record',
      'by `key`, a `range`, or all (capped by `limit`, default 1000; verbatim unless redactValues is on);',
      'action="keys" lists primary/index keys; action="count" counts matching records.',
      'Returns: { ok, origin, databases? | stores? | record? | records? | keys? | count?, truncated? }.',
      'Errors: storage.EVAL_REQUIRED, storage.UNSUPPORTED, storage.NOT_FOUND, storage.ACCESS_FAILED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      action: z
        .enum(['schema', 'get', 'keys', 'count'])
        .describe('Read operation: "schema", "get", "keys", or "count".'),
      database: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Existing IndexedDB database name (optional for schema; required for get/keys/count).',
        ),
      store: z
        .string()
        .min(1)
        .optional()
        .describe('Existing object store name (required for get/keys/count; omitted for schema).'),
      key: idbKeySchema
        .optional()
        .describe('Single key to read (action="get" only; mutually exclusive with range/limit).'),
      index: z.string().min(1).optional().describe('Store index name (get/keys/count).'),
      range: idbRangeSchema.optional().describe('Key range filter (get/keys/count).'),
      limit: z
        .number()
        .int()
        .positive()
        .max(MAX_IDB_LIMIT)
        .optional()
        .describe('Max entries for get/keys (default 1000, max 10000).'),
      ...sessionField,
    }),
    operationType: 'query',
    ...evalGated,
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const errMeta: PluginMeta = {
        ...meta,
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      }
      if (!ctx.allowEvalRenderer) {
        return makePluginError('storage.EVAL_REQUIRED', {
          ...errMeta,
          message:
            'This storage tool runs renderer JS (IndexedDB); start the server with --allow-eval=renderer (or bare --allow-eval) to enable it.',
        })
      }
      if (args.action === 'schema') {
        if (
          args.store !== undefined ||
          args.key !== undefined ||
          args.index !== undefined ||
          args.range !== undefined ||
          args.limit !== undefined
        ) {
          return makeError('BAD_ARGUMENT', {
            ...errMeta,
            message: 'storage_idb_read action "schema" only accepts optional database.',
          })
        }
        const guard = requireRendererEval(ctx, args.sessionId, meta)
        if ('error' in guard) return guard.error
        const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
        const run = await runIndexedDb(
          guard.session,
          { op: 'schema', ...(args.database !== undefined ? { database: args.database } : {}) },
          sessionMeta,
        )
        if ('error' in run) return run.error
        if (args.database === undefined) {
          return makeSuccess(
            { origin: run.result.origin, databases: run.result.databases ?? [] },
            sessionMeta,
          )
        }
        return makeSuccess(
          { origin: run.result.origin, database: args.database, stores: run.result.stores ?? [] },
          sessionMeta,
        )
      }

      const { database, store } = args
      if (database === undefined || store === undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: `storage_idb_read action "${args.action}" requires both database and store.`,
        })
      }
      if (args.action !== 'get' && args.key !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: `storage_idb_read action "${args.action}" does not accept key.`,
        })
      }
      if (args.action === 'get' && args.key !== undefined && args.range !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'Provide at most one of key or range.',
        })
      }
      if (args.action === 'get' && args.key !== undefined && args.limit !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'limit cannot be combined with single-key get.',
        })
      }
      if (args.action === 'count' && args.limit !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...errMeta,
          message: 'storage_idb_read action "count" does not accept limit.',
        })
      }

      const guard = requireRendererEval(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
      const cap = args.limit ?? DEFAULT_IDB_LIMIT

      if (args.action === 'get') {
        const req: IdbRequest = {
          op: 'get',
          database,
          store,
          ...(args.key !== undefined ? { key: args.key } : {}),
          ...(args.index !== undefined ? { index: args.index } : {}),
          ...(args.range !== undefined ? { range: args.range } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        }
        const run = await runIndexedDb(guard.session, req, sessionMeta)
        if ('error' in run) return run.error
        if (args.key !== undefined) {
          const record = run.result.record ?? null
          return makeSuccess(
            { origin: run.result.origin, record: record === null ? null : redactRecord(record) },
            sessionMeta,
          )
        }
        const rawRecords = run.result.records ?? []
        const records = rawRecords.slice(0, cap).map(redactRecord)
        return makeSuccess(
          {
            origin: run.result.origin,
            records,
            truncated: (run.result.truncated ?? false) || rawRecords.length > cap,
          },
          sessionMeta,
        )
      }
      if (args.action === 'keys') {
        const run = await runIndexedDb(
          guard.session,
          {
            op: 'keys',
            database,
            store,
            ...(args.index !== undefined ? { index: args.index } : {}),
            ...(args.range !== undefined ? { range: args.range } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          },
          sessionMeta,
        )
        if ('error' in run) return run.error
        const rawKeys = run.result.keys ?? []
        const keys = rawKeys.slice(0, cap)
        return makeSuccess(
          {
            origin: run.result.origin,
            count: keys.length,
            keys,
            truncated: (run.result.truncated ?? false) || rawKeys.length > cap,
          },
          sessionMeta,
        )
      }
      const run = await runIndexedDb(
        guard.session,
        {
          op: 'count',
          database,
          store,
          ...(args.index !== undefined ? { index: args.index } : {}),
          ...(args.range !== undefined ? { range: args.range } : {}),
        },
        sessionMeta,
      )
      if ('error' in run) return run.error
      return makeSuccess({ origin: run.result.origin, count: run.result.count ?? 0 }, sessionMeta)
    },
  })

  const idbWriteTool: AnyToolDefinition = defineTool({
    name: 'idb_write',
    title: 'Write, delete, or clear IndexedDB records',
    description: [
      'Mutate records in an existing IndexedDB object store (requires --allow-eval=renderer; never creates',
      'schemas). action="set" puts `value` (optional explicit `key` for out-of-line stores); action="delete"',
      'removes one record by `key`; action="clear" empties the store.',
      'Returns: { ok, origin, key? | deleted? | cleared? }.',
      'Errors: storage.EVAL_REQUIRED, storage.UNSUPPORTED, storage.NOT_FOUND, storage.ACCESS_FAILED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      action: z
        .enum(['set', 'delete', 'clear'])
        .describe('Write operation: "set", "delete", or "clear".'),
      ...idbStoreField,
      key: idbKeySchema
        .optional()
        .describe('Primary key (required for delete; optional for set; omitted for clear).'),
      value: z.unknown().optional().describe('JSON record value (required for action="set").'),
    }),
    operationType: 'command',
    ...evalGated,
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const errMeta: PluginMeta = {
        ...meta,
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      }
      if (!ctx.allowEvalRenderer) {
        return makePluginError('storage.EVAL_REQUIRED', {
          ...errMeta,
          message:
            'This storage tool runs renderer JS (IndexedDB); start the server with --allow-eval=renderer (or bare --allow-eval) to enable it.',
        })
      }
      switch (args.action) {
        case 'set': {
          if (args.value === undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_idb_write action "set" requires value.',
            })
          }
          const guard = requireRendererEval(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          const run = await runIndexedDb(
            guard.session,
            {
              op: 'set',
              database: args.database,
              store: args.store,
              value: args.value,
              ...(args.key !== undefined ? { key: args.key } : {}),
            },
            sessionMeta,
          )
          if ('error' in run) return run.error
          return makeSuccess({ origin: run.result.origin, key: run.result.key }, sessionMeta)
        }
        case 'delete': {
          const { key } = args
          if (key === undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_idb_write action "delete" requires key.',
            })
          }
          if (args.value !== undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_idb_write action "delete" does not accept value.',
            })
          }
          const guard = requireRendererEval(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          const run = await runIndexedDb(
            guard.session,
            { op: 'delete', database: args.database, store: args.store, key },
            sessionMeta,
          )
          if ('error' in run) return run.error
          return makeSuccess(
            { origin: run.result.origin, deleted: run.result.deleted },
            sessionMeta,
          )
        }
        case 'clear': {
          if (args.key !== undefined || args.value !== undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'storage_idb_write action "clear" does not accept key or value.',
            })
          }
          const guard = requireRendererEval(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          const run = await runIndexedDb(
            guard.session,
            { op: 'clear', database: args.database, store: args.store },
            sessionMeta,
          )
          if ('error' in run) return run.error
          return makeSuccess({ origin: run.result.origin, cleared: true }, sessionMeta)
        }
      }
    },
  })

  return {
    name: STORAGE_NAMESPACE,
    version: STORAGE_PLUGIN_VERSION,
    coreVersionRange: '*',
    configSchema,
    introspection: STORAGE_INTROSPECTION,
    errorCodes: {
      UNSUPPORTED: {
        http: 409,
        retryable: false,
        hint: 'This transport does not support the requested storage capability; use the default Playwright launch transport or a CDP attach session.',
      },
      EVAL_REQUIRED: {
        http: 403,
        retryable: false,
        hint: 'IndexedDB tools run renderer JS; start the server with --allow-eval=renderer (or bare --allow-eval).',
      },
      ACCESS_FAILED: {
        http: 422,
        retryable: false,
        hint: 'The storage area could not be read or written (e.g. quota exceeded or an opaque origin).',
      },
      NOT_FOUND: {
        http: 404,
        retryable: false,
        hint: 'The named IndexedDB database, object store, or index does not exist; this plugin operates on existing schemas only.',
      },
    },
    tools: [cookiesTool, snapshotTool, kvTool, idbReadTool, idbWriteTool],
    setup: (raw) => {
      config.set(configSchema.parse(raw ?? {}))
    },
    teardown: async () => {
      config.reset()
    },
  }
}

/** API 1.1 descriptor; the loader creates a fresh plugin instance for every server. */
export const storagePlugin: StagewrightPlugin = {
  name: STORAGE_NAMESPACE,
  version: STORAGE_PLUGIN_VERSION,
  coreVersionRange: '*',
  get tools() {
    return createStoragePlugin().tools ?? []
  },
  get errorCodes() {
    return createStoragePlugin().errorCodes ?? {}
  },
  get configSchema() {
    return configSchema
  },
  introspection: STORAGE_INTROSPECTION,
  createInstance: createStoragePlugin,
}

export default storagePlugin
