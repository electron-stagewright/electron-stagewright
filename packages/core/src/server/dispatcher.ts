/**
 * Tool dispatcher — the single funnel every tool call passes through.
 *
 * The dispatcher is the only component that knows how to turn a registered
 * {@link AnyToolDefinition} into an executed call with a well-formed response
 * envelope. A tool author writes a pure-ish handler; the dispatcher owns
 * everything around it:
 *
 * 1. **Registration-time validation** — `operationType` is checked against the
 *    closed schema, so a mis-declared tool fails server startup, never an agent
 *    call. Eval-gated tools are skipped entirely unless the server's eval policy
 *    permits their target (they then never appear in `tools/list`).
 * 2. **Input validation** — each call's raw arguments are parsed against the
 *    tool's Zod schema; a failure becomes a `BAD_ARGUMENT` envelope, never a raw
 *    Zod throw escaping to the transport.
 * 3. **Operation-type routing** — eval payloads pass through the keyword
 *    blocklist before the handler runs (the eval policy gates *visibility* of eval
 *    tools, not the per-payload blocklist, which always applies).
 * 4. **Session correlation** — the call runs inside an `AsyncLocalStorage`
 *    context seeded with the request's `sessionId` (when present) so the
 *    response envelope can stamp `_meta.session_id` without explicit threading.
 * 5. **Envelope + timing + slow-op logging** — the handler's result is returned
 *    as-is (handlers build their own envelope via `makeSuccess`/`makeError`); a
 *    thrown `StagewrightError` is mapped to its code and any other throw to
 *    `INTERNAL_ERROR`; a dispatch slower than the threshold logs a warning.
 *
 * @module
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'

import {
  type CallToolResult,
  type ListToolsResult,
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from './mcp-sdk.js'
import { z } from 'zod'

import { type ErrorResponse, makeError } from '../errors/envelope.js'
import {
  type OperationType,
  OperationTypeSchema,
  routeByOperationType,
} from '../errors/operation-type.js'
import { StagewrightError } from '../errors/registry.js'
import { FIRST_PARTY_PLUGIN_PACKAGES } from '../plugins/resolve.js'
import { runWithSessionContext } from '../errors/session-context.js'
import { hostPermissionDenied, isNodePermissionDenied } from '../runtime/node-permission.js'
import type { ArtifactStore } from '../resources/artifacts.js'
import { toolResponseJsonSchema } from '../tools/output-schema.js'
import { VideoRecordingManager } from '../tools/observe/recording-manager.js'
import { compareMcpToolNames, type ToolProfile } from '../tools/profiles.js'
import {
  type AnyToolDefinition,
  type DispatchGuard,
  type DispatchObserver,
  type DispatchRecord,
  type EvalTarget,
  type ProgressReporter,
  type RecordingObserver,
  type ToolAnnotations,
  type ToolContext,
  type ToolResult,
  ensureStrictObjectSchema,
} from '../tools/types.js'
import { isRendererNavigation } from '../transports/navigation.js'
import { anyEvalAllowed, type EvalPolicy, normalizeEvalPolicy } from './eval-policy.js'
import { type Logger, NOOP_LOGGER, SLOW_OP_THRESHOLD_MS } from './logger.js'
import {
  createProgressReporter,
  NOOP_PROGRESS_REPORTER,
  scopeProgressReporter,
} from './progress.js'
import { RequestArtifacts } from './request-artifacts.js'
import { RequestOperation } from './request-operation.js'
import type { SessionManager } from './session-manager.js'
import { SnapshotStore } from './snapshot-store.js'
import { ServerStatus } from './status.js'
import { TransportRegistry } from './transport-registry.js'
import { ToolResultCodec } from './tool-result.js'

/**
 * Re-dispatch depth, carried through the async call chain (ADR-009). A top-level dispatch runs at
 * depth 0; each `ctx.dispatch` runs its nested call one deeper. Held in `AsyncLocalStorage` (not a
 * field) so concurrent dispatch chains never share a counter. Bounded by
 * {@link MAX_REDISPATCH_DEPTH}.
 */
const REDISPATCH_DEPTH = new AsyncLocalStorage<number>()

/**
 * Deepest re-dispatch allowed. 1 lets a tool re-dispatch other tools (e.g. `trace_replay` driving
 * a recorded session) while stopping a re-dispatched tool from re-dispatching again — a backstop
 * against an accidental dispatch cycle becoming unbounded recursion.
 */
const MAX_REDISPATCH_DEPTH = 1

/**
 * Default operation-timeout backstop (ms) for a single dispatch (ADR-011). 120s is deliberately
 * well above the longest legitimate per-tool budget (the wait family clamps to 60s) so the
 * backstop only ever fires on a genuine hang, never on a valid long wait/action.
 */
export const DEFAULT_OPERATION_TIMEOUT_MS = 120_000

/** Node clamps a longer `setTimeout` delay to 1 ms, which would time out every dispatch. */
export const MAX_OPERATION_TIMEOUT_MS = 2_147_483_647

/**
 * Below this, an operation-timeout budget could preempt a legitimate maximum-length wait (the wait
 * family clamps to 60s). Mirrors the wait family's `MAX_WAIT_TIMEOUT_MS`; kept as a local literal
 * to avoid a server -> tools import cycle. A configured budget at or under this logs a warning.
 */
const MIN_SAFE_OPERATION_TIMEOUT_MS = 60_000

/** Options for constructing a {@link Dispatcher}. */
export interface DispatcherOptions {
  /** Server-owned generated evidence; omitted for path-only direct embedders. */
  readonly artifacts?: ArtifactStore
  /** Session registry threaded into every tool context. */
  readonly sessions: SessionManager
  /** Transport registry threaded into every tool context. Defaults to the built-in set. */
  readonly transports?: TransportRegistry
  /** Per-session snapshot store threaded into every tool context. Defaults to a fresh store. */
  readonly snapshots?: SnapshotStore
  /** Compact state used by `electron_status`. Defaults to a fresh server-local tracker. */
  readonly status?: ServerStatus
  /** Logger for slow-op warnings and diagnostics. Defaults to a no-op logger. */
  readonly logger?: Logger
  /**
   * The eval authorization policy. A back-compat `boolean` (`true` → both targets,
   * `false`/absent → neither) or an explicit per-target {@link EvalPolicy}. Controls
   * which eval-gated tools register at all. Defaults to deny-both (eval tools hidden).
   */
  readonly allowEval?: boolean | EvalPolicy
  /** Default directory the screenshot tool writes into; relative paths resolve at startup. */
  readonly screenshotDir?: string
  /** Optional root confining `electron_launch` paths; relative resolves at startup. Unset = no confinement. */
  readonly appRoot?: string
  /** Optional Electron main entry used when `electron_launch` omits its own app entry. */
  readonly launchDefaultMain?: string
  /** Clock injection for deterministic `_meta.elapsed_ms` in tests. */
  readonly now?: () => number
  /** Elapsed-ms threshold above which a dispatch logs a slow-op warning. */
  readonly slowOpThresholdMs?: number
  /**
   * Backstop timeout (ms) for a single tool dispatch (ADR-011). If a handler does not settle
   * within this budget the dispatch resolves with a retryable `OPERATION_TIMEOUT` envelope instead
   * of hanging — a guard against a frozen renderer whose `evaluate` never returns. Must exceed the
   * longest legitimate per-tool budget (the wait family's 60s clamp) or it would preempt a valid
   * long wait; `0` disables the backstop. Defaults to {@link DEFAULT_OPERATION_TIMEOUT_MS}.
   */
  readonly operationTimeoutMs?: number
  /**
   * Known core tools intentionally excluded by the selected profile, mapped to a profile that
   * contains each one. Eval-gated tools are deliberately excluded: their more specific eval hint
   * remains authoritative.
   */
  readonly excludedToolProfileHints?: ReadonlyMap<string, string>
  /** Active core tool profile (or `'custom'` when caller supplied explicit tools), surfaced in `electron_status`. */
  readonly toolProfile?: ToolProfile | 'custom'
}

/** Request-scoped collaborators supplied by the transport-facing dispatcher entry point. */
export interface DispatchOptions {
  /** Client cancellation; nested dispatches inherit their parent request lifetime. */
  readonly signal?: AbortSignal
  /**
   * Advisory MCP progress sink. Direct callers may omit it; nested dispatches reuse the same
   * instance so ordering and the per-request notification budget remain global to the call.
   */
  readonly progress?: ProgressReporter
}

/**
 * A machine-readable description of one registered tool, for `tools/list`-style
 * introspection and offline documentation generation. `inputJsonSchema` is the
 * tool's Zod schema rendered to JSON Schema.
 */
export interface ToolManifestEntry {
  readonly name: string
  readonly title?: string
  readonly description: string
  readonly operationType: OperationType
  readonly inputJsonSchema: Record<string, unknown>
  readonly outputJsonSchema?: Record<string, unknown>
  /**
   * True when the tool is eval-gated (`requiresEvalFlag`) and therefore registers only when the
   * server's eval policy permits the tool's target. Absent for ordinary tools. Surfaced so offline
   * documentation can mark which tools an eval opt-in unlocks.
   */
  readonly requiresEvalFlag?: boolean
  /**
   * Eval target required for an eval-gated tool, when known. Surfaced so generated
   * docs can show the least-privilege flag (`--allow-eval=main` vs
   * `--allow-eval=renderer`) instead of only the legacy binary gate.
   */
  readonly evalTarget?: EvalTarget
  /** MCP behaviour hints (readOnlyHint, destructiveHint, …) surfaced in `tools/list`. */
  readonly annotations: ToolAnnotations
}

/** The exact public tool entry emitted in the MCP `tools/list` result. */
export interface McpToolManifestEntry {
  readonly name: string
  readonly title?: string
  readonly description: string
  readonly inputSchema: { type: 'object' } & Record<string, unknown>
  readonly outputSchema?: { type: 'object' } & Record<string, unknown>
  readonly annotations: ToolAnnotations
}

/**
 * Operation types that do not mutate the app under test, so their tools advertise `readOnlyHint`
 * (a host may skip a confirmation prompt). `screenshot` writes only an artifact file, not app
 * state, and follows the same read-only convention. `command` / `dialog` / `eval` act on the app
 * and are not read-only.
 */
const READ_ONLY_OPERATION_TYPES: ReadonlySet<OperationType> = new Set<OperationType>([
  'query',
  'window_info',
  'logs',
  'screenshot',
])

/**
 * The MCP {@link ToolAnnotations} for a tool: the {@link OperationType}-derived defaults
 * (`readOnlyHint` for non-mutating types; `openWorldHint: false` everywhere, since every tool acts
 * on the local driven app, not an unbounded external world) with the tool's own `annotations`
 * overriding any field (e.g. `electron_stop` sets `destructiveHint: true`).
 */
function annotationsFor(def: AnyToolDefinition): ToolAnnotations {
  return {
    readOnlyHint: READ_ONLY_OPERATION_TYPES.has(def.operationType),
    openWorldHint: false,
    ...def.annotations,
  }
}

/** Read a `sessionId` string field off arbitrary parsed args, if present. */
function readSessionId(args: unknown): string | undefined {
  if (typeof args === 'object' && args !== null && 'sessionId' in args) {
    const value = (args as { readonly sessionId?: unknown }).sessionId
    if (typeof value === 'string') return value
  }
  return undefined
}

function toInputJsonSchema(def: AnyToolDefinition): { type: 'object' } & Record<string, unknown> {
  return z.toJSONSchema(def.inputSchema, { io: 'input', unrepresentable: 'any' }) as {
    type: 'object'
  } & Record<string, unknown>
}

const MAX_REPORTED_UNKNOWN_KEYS = 20
const MAX_DISPLAY_KEY_CHARS = 64
const MAX_MATCH_KEY_CHARS = 128

interface DuckZodObject {
  readonly shape: Record<string, unknown>
}

function isDuckZodObject(value: unknown): value is DuckZodObject {
  if (value instanceof z.ZodObject) return true
  if (typeof value !== 'object' || value === null || !('shape' in value)) return false
  const shape = (value as { readonly shape?: unknown }).shape
  if (typeof shape !== 'object' || shape === null) return false
  const def = (value as { readonly def?: { readonly type?: unknown } }).def
  return def?.type === 'object'
}

function unwrapZodObject(schema: unknown): DuckZodObject | undefined {
  let current: unknown = schema
  for (let depth = 0; depth < 8; depth += 1) {
    if (isDuckZodObject(current)) return current
    if (typeof current !== 'object' || current === null || !('def' in current)) return undefined
    const def = (
      current as {
        readonly def?: {
          readonly innerType?: unknown
          readonly in?: unknown
          readonly out?: unknown
        }
      }
    ).def
    const next = def?.innerType ?? def?.in ?? def?.out
    if (next === undefined || next === current) return undefined
    current = next
  }
  return undefined
}

function acceptedKeysAtPath(
  rootSchema: z.ZodObject | undefined,
  issuePath: readonly PropertyKey[],
): readonly string[] | undefined {
  if (rootSchema === undefined) return undefined
  let current: DuckZodObject | undefined = rootSchema
  for (const segment of issuePath) {
    if (current === undefined) return undefined
    const next = current.shape[String(segment)]
    current = unwrapZodObject(next)
  }
  return current === undefined ? undefined : Object.keys(current.shape)
}

function truncateKeyLabel(key: string): string {
  return key.length > MAX_DISPLAY_KEY_CHARS ? `${key.slice(0, MAX_DISPLAY_KEY_CHARS)}…` : key
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const prev = new Array<number>(n + 1)
  const curr = new Array<number>(n + 1)
  for (let j = 0; j <= n; j += 1) prev[j] = j
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min((prev[j] ?? 0) + 1, (curr[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost)
    }
    for (let j = 0; j <= n; j += 1) prev[j] = curr[j] ?? 0
  }
  return prev[n] ?? 0
}

function closestKeyMatch(unknownKey: string, accepted: readonly string[]): string | undefined {
  const u = unknownKey.toLowerCase()
  if (u.length === 0 || u.length > MAX_MATCH_KEY_CHARS) return undefined
  let best: { readonly key: string; readonly dist: number; readonly lenDiff: number } | undefined
  for (const candidate of accepted) {
    const c = candidate.toLowerCase()
    const minLen = Math.min(u.length, c.length)
    const maxLen = Math.max(u.length, c.length)
    const lenDiff = Math.abs(c.length - u.length)
    const maxEdit = minLen <= 2 ? 1 : Math.max(2, Math.floor(minLen / 2))
    const prefixMatch = minLen >= 3 && (c.startsWith(u) || u.startsWith(c)) && lenDiff <= 6
    if (lenDiff > maxEdit && !prefixMatch) continue
    const dist = levenshtein(u, c)
    if (dist >= maxLen || (dist > maxEdit && !prefixMatch)) continue
    if (
      best === undefined ||
      dist < best.dist ||
      (dist === best.dist &&
        (lenDiff < best.lenDiff || (lenDiff === best.lenDiff && candidate < best.key)))
    ) {
      best = { key: candidate, dist, lenDiff }
    }
  }
  return best?.key
}

const ACTION_TOOL_NAME = /^([a-z][a-z0-9_]*)\(/

/** Replacement hints for consolidated core and first-party plugin tools. */
const CONSOLIDATED_TOOL_REPLACEMENTS: Readonly<Record<string, string>> = {
  electron_force_kill: 'electron_stop({ force: true })',
  electron_uncheck: 'electron_check({ checked: false, ... })',
  electron_scroll_into_view: 'electron_scroll({ ref | selector })',
  electron_press_sequence: 'electron_key({ keys: [...] })',
  electron_clear_input: 'electron_type({ ref | selector, text: "" })',
  electron_assert_pattern:
    'electron_expect_text({ ref | selector, attribute?, regex?, timeoutMs: 0 })',
  electron_expect_visible: 'electron_expect_state({ ref | selector, state: { visible: true } })',
  clock_install: 'clock_control({ action: "install", time? })',
  clock_set_time: 'clock_control({ action: "set_fixed", time })',
  clock_set_system_time: 'clock_control({ action: "set_system", time })',
  clock_pause: 'clock_control({ action: "pause", time })',
  clock_resume: 'clock_control({ action: "resume" })',
  clock_run_for: 'clock_advance({ ms, mode: "run_for" })',
  native_menu_item: 'native_menu({ action: "item", path })',
  native_menu_invoke: 'native_menu({ action: "invoke", path })',
  native_notifications_start: 'native_notifications({ action: "start", titleContains? })',
  native_notifications_stop: 'native_notifications({ action: "stop" })',
  native_trays: 'native_tray({ action: "list" })',
  native_tray_invoke: 'native_tray({ action: "invoke", id, event })',
  native_file_dialog_arm: 'native_file_dialog({ action: "arm", responses, append? })',
  native_file_dialog_events: 'native_file_dialog({ action: "events" })',
  native_file_dialog_disarm: 'native_file_dialog({ action: "disarm" })',
  trace_tokens: 'trace_status({ includeTokens: true, path? })',
  trace_budget: 'trace_status({})',
  storage_set_cookie: 'storage_cookies({ action: "set", name, value, url | domain })',
  storage_clear_cookies: 'storage_cookies({ action: "clear", url?, name? })',
  storage_local_get: 'storage_kv({ scope: "local", action: "get", key | keys })',
  storage_local_set: 'storage_kv({ scope: "local", action: "set", key, value })',
  storage_local_remove: 'storage_kv({ scope: "local", action: "remove", key })',
  storage_local_keys: 'storage_kv({ scope: "local", action: "keys" })',
  storage_local_clear: 'storage_kv({ scope: "local", action: "clear" })',
  storage_session_get: 'storage_kv({ scope: "session", action: "get", key | keys })',
  storage_session_set: 'storage_kv({ scope: "session", action: "set", key, value })',
  storage_session_remove: 'storage_kv({ scope: "session", action: "remove", key })',
  storage_session_keys: 'storage_kv({ scope: "session", action: "keys" })',
  storage_session_clear: 'storage_kv({ scope: "session", action: "clear" })',
  storage_idb_schema: 'storage_idb_read({ action: "schema", database? })',
  storage_idb_get: 'storage_idb_read({ action: "get", database, store, key?, range? })',
  storage_idb_keys: 'storage_idb_read({ action: "keys", database, store })',
  storage_idb_count: 'storage_idb_read({ action: "count", database, store })',
  storage_idb_set: 'storage_idb_write({ action: "set", database, store, value, key? })',
  storage_idb_delete: 'storage_idb_write({ action: "delete", database, store, key })',
  storage_idb_clear: 'storage_idb_write({ action: "clear", database, store })',
}

export class Dispatcher {
  readonly #tools = new Map<string, AnyToolDefinition>()
  readonly #artifacts: ArtifactStore | undefined
  readonly #recordings: VideoRecordingManager
  readonly #sessions: SessionManager
  readonly #transports: TransportRegistry
  readonly #snapshots: SnapshotStore
  readonly #status: ServerStatus
  readonly #logger: Logger
  readonly #resultCodec: ToolResultCodec
  /** The per-target eval authorization policy (ADR-014); normalised from the option. */
  readonly #evalPolicy: EvalPolicy
  readonly #screenshotDir?: string
  /** Resolved `--app-root` confinement directory for launch paths; undefined = no confinement. */
  readonly #appRoot?: string
  /** Optional server-supplied entry used only when a launch call omits `main`. */
  readonly #launchDefaultMain?: string
  readonly #now: () => number
  readonly #slowMs: number
  /** Per-dispatch backstop timeout (ms); `0` disables it (ADR-011). */
  readonly #operationTimeoutMs: number
  /** Best-effort dispatch observers (ADR-009). Empty by default — zero overhead per call. */
  readonly #observers = new Set<DispatchObserver>()
  /** Pre-dispatch guards that can veto a call (ADR-009). Empty by default — zero overhead per call. */
  readonly #guards = new Set<DispatchGuard>()
  /**
   * Eval-gated tools skipped at registration because the policy does not permit their target, mapped
   * to that target (or `undefined` for an eval-gated tool with no declared target). Kept so a call to
   * one returns a precise "needs --allow-eval=<target>" error instead of a bare "Unknown tool" an
   * agent cannot distinguish from a typo.
   */
  readonly #gatedToolNames = new Map<string, EvalTarget | undefined>()
  /** Core tools deliberately hidden by the selected profile, with an actionable alternative. */
  readonly #excludedToolProfileHints: ReadonlyMap<string, string>
  /** Active core tool profile (or `'custom'`), surfaced in `electron_status`. */
  readonly #toolProfile: ToolProfile | 'custom' | undefined

  constructor(opts: DispatcherOptions) {
    this.#sessions = opts.sessions
    this.#artifacts = opts.artifacts
    this.#transports = opts.transports ?? new TransportRegistry()
    this.#snapshots = opts.snapshots ?? new SnapshotStore()
    this.#logger = opts.logger ?? NOOP_LOGGER
    this.#evalPolicy = normalizeEvalPolicy(opts.allowEval)
    if (this.#evalPolicy.main) {
      // Main-process eval is the high-blast-radius grant (full Node/Electron). One stderr
      // breadcrumb at startup so an operator who enabled it is reminded; renderer-only eval
      // (the lower-privilege grant) is not warned.
      this.#logger.warn(
        'Main-process eval is enabled: the agent can run arbitrary Node in the app main process. Grant the narrowest target a flow needs (e.g. --allow-eval=renderer).',
      )
    }
    if (opts.screenshotDir !== undefined) this.#screenshotDir = path.resolve(opts.screenshotDir)
    if (opts.appRoot !== undefined) this.#appRoot = path.resolve(opts.appRoot)
    if (opts.launchDefaultMain !== undefined) this.#launchDefaultMain = opts.launchDefaultMain
    this.#now = opts.now ?? Date.now
    this.#recordings = new VideoRecordingManager({
      now: this.#now,
      maxArtifactBytes: () => this.#artifacts?.maxArtifactBytes,
      subscribeSessionEnding: (listener) =>
        this.#sessions.onSessionEnding((event) => listener(event.sessionId)),
    })
    this.#resultCodec = new ToolResultCodec(this.#logger, this.#now)
    this.#status = opts.status ?? new ServerStatus({ now: this.#now })
    this.#toolProfile = opts.toolProfile
    this.#status.setConfigProvider(() => ({
      ...(this.#toolProfile !== undefined ? { toolProfile: this.#toolProfile } : {}),
      evalPolicy: { main: this.#evalPolicy.main, renderer: this.#evalPolicy.renderer },
      registeredToolsCount: this.#tools.size,
    }))
    this.#sessions.onSessionEnd((event) => {
      this.#status.clearSession(event.sessionId)
      if (this.#recordings.hasActiveForSession(event.sessionId)) {
        return this.#recordings.onSessionEnd(event.sessionId)
      }
      return undefined
    })
    this.#slowMs = opts.slowOpThresholdMs ?? SLOW_OP_THRESHOLD_MS
    this.#operationTimeoutMs = opts.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS
    this.#excludedToolProfileHints = opts.excludedToolProfileHints ?? new Map()
    if (
      !Number.isInteger(this.#operationTimeoutMs) ||
      this.#operationTimeoutMs < 0 ||
      this.#operationTimeoutMs > MAX_OPERATION_TIMEOUT_MS
    ) {
      throw new Error(
        `operationTimeoutMs must be a non-negative integer number of milliseconds up to ${MAX_OPERATION_TIMEOUT_MS}, got ${String(
          opts.operationTimeoutMs,
        )}`,
      )
    }
    if (this.#operationTimeoutMs > 0 && this.#operationTimeoutMs <= MIN_SAFE_OPERATION_TIMEOUT_MS) {
      this.#logger.warn(
        'operationTimeoutMs is at or below the maximum wait budget; a legitimate long wait could be preempted',
        {
          operation_timeout_ms: this.#operationTimeoutMs,
          min_safe_ms: MIN_SAFE_OPERATION_TIMEOUT_MS,
        },
      )
    }
  }

  /**
   * Whether MAIN-process eval is permitted by this dispatcher's policy. Surfaced to plugins via
   * `ctx.allowEval` (see {@link ToolContext.allowEval}); a plugin doing main-process instrumentation
   * gates on it. Maps to the main target so a renderer-only policy correctly denies main-process work.
   */
  get allowEval(): boolean {
    return this.#evalPolicy.main
  }

  /**
   * Whether RENDERER eval is permitted by this dispatcher's policy. The page-context twin of
   * {@link Dispatcher.allowEval}; surfaced to plugins via `ctx.allowEvalRenderer` (see
   * {@link ToolContext.allowEvalRenderer}) so a plugin doing renderer-context instrumentation can
   * re-assert the gate. Maps to the renderer target so a main-only policy correctly denies it.
   */
  get allowEvalRenderer(): boolean {
    return this.#evalPolicy.renderer
  }

  /**
   * Whether the eval policy permits an eval-gated tool to register. A tool with a declared
   * {@link EvalTarget} is gated on THAT target; an eval-gated tool with no declared target registers
   * whenever any eval target is permitted, so a future generic eval-gated tool is not silently hidden
   * under a partial (single-target) policy.
   */
  #evalPermitted(def: AnyToolDefinition): boolean {
    if (def.evalTarget !== undefined) return this.#evalPolicy[def.evalTarget]
    return anyEvalAllowed(this.#evalPolicy)
  }

  /**
   * Register a {@link DispatchObserver} notified after every subsequent dispatch (ADR-009),
   * returning an idempotent unsubscribe. Exposed both directly (for embedders/tests) and to
   * tool handlers via {@link ToolContext.addDispatchObserver}, so a session-observing plugin
   * (the trace plugin) can record calls. Observers are best-effort: a throw is caught and
   * logged, never propagated to the agent.
   */
  addObserver(observer: DispatchObserver): () => void {
    this.#observers.add(observer)
    return () => {
      this.#observers.delete(observer)
    }
  }

  /**
   * Register a {@link DispatchGuard} that can veto a call before its handler runs (ADR-009),
   * returning an idempotent unregister. Exposed to tool handlers as
   * {@link ToolContext.addDispatchGuard}. Guards run in registration order, first veto wins; a
   * throwing guard is caught, logged, and treated as allow (fail-open).
   */
  addGuard(guard: DispatchGuard): () => void {
    this.#guards.add(guard)
    return () => {
      this.#guards.delete(guard)
    }
  }

  /** Per-dispatcher window video recording manager. */
  get recordings(): VideoRecordingManager {
    return this.#recordings
  }

  /** Register a best-effort observer for window video recording start/stop events. */
  addRecordingObserver(observer: RecordingObserver): () => void {
    return this.#recordings.addObserver(observer)
  }

  /** Finalize any remaining recordings and await in-flight disk writes before shutdown. */
  async close(): Promise<void> {
    await this.#recordings.closeAll()
  }

  /**
   * Run the registered guards against an about-to-dispatch call. Returns the first guard's veto
   * envelope, or `null` to allow. A guard that throws is caught and skipped (fail-open) — a guard
   * bug must never wedge the whole tool surface.
   */
  #runGuards(tool: string, args: unknown, startedAt: number): ToolResult | null {
    if (this.#guards.size === 0) return null
    const call = { tool, args, startedAt, now: this.#now }
    for (const guard of this.#guards) {
      try {
        const veto = guard(call)
        if (veto !== null) return veto
      } catch (err) {
        this.#logger.warn('Dispatch guard threw; allowing the call (fail-open)', {
          tool,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return null
  }

  /**
   * Register a tool. Validates `operationType` against the closed schema (a bad
   * value throws here, at boot). Eval-gated tools are silently skipped when the
   * eval policy does not permit their target — they must not appear in the manifest or be dispatchable.
   * Eval-classified tools must declare that gate explicitly. A duplicate name is
   * a programming error and throws.
   */
  register(def: AnyToolDefinition): void {
    const parsed = OperationTypeSchema.safeParse(def.operationType)
    if (!parsed.success) {
      throw new Error(
        `Tool "${def.name}" declares an invalid operationType "${String(def.operationType)}". ` +
          `Expected one of: ${OperationTypeSchema.options.join(', ')}.`,
      )
    }
    if (parsed.data === 'eval' && def.requiresEvalFlag !== true) {
      throw new Error(
        `Tool "${def.name}" declares operationType "eval" but does not set requiresEvalFlag.`,
      )
    }
    if (def.requiresEvalFlag === true && !this.#evalPermitted(def)) {
      this.#gatedToolNames.set(def.name, def.evalTarget)
      this.#logger.debug('Eval-gated tool hidden (policy does not permit its target)', {
        tool: def.name,
        target: def.evalTarget ?? 'any',
      })
      return
    }
    if (this.#tools.has(def.name)) {
      throw new Error(`Duplicate tool registration for "${def.name}".`)
    }
    const strictInputSchema = ensureStrictObjectSchema(def.inputSchema)
    this.#tools.set(
      def.name,
      strictInputSchema === def.inputSchema ? def : { ...def, inputSchema: strictInputSchema },
    )
  }

  /** Register many tools in order. */
  registerAll(defs: Iterable<AnyToolDefinition>): void {
    for (const def of defs) this.register(def)
  }

  /** Whether a tool with `name` is registered (and visible). */
  has(name: string): boolean {
    return this.#tools.has(name)
  }

  /** The registered (visible) tool definitions, in canonical name order. */
  list(): readonly AnyToolDefinition[] {
    return [...this.#tools.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Machine-readable manifest of all registered tools. */
  listManifest(): readonly ToolManifestEntry[] {
    return this.list().map((def) => ({
      name: def.name,
      ...(def.title !== undefined ? { title: def.title } : {}),
      description: def.description,
      operationType: def.operationType,
      inputJsonSchema: toInputJsonSchema(def),
      ...(def.outputSchema === undefined
        ? {}
        : {
            outputJsonSchema: toolResponseJsonSchema(def.outputSchema),
          }),
      ...(def.requiresEvalFlag === true ? { requiresEvalFlag: true } : {}),
      ...(def.evalTarget !== undefined ? { evalTarget: def.evalTarget } : {}),
      annotations: annotationsFor(def),
    }))
  }

  /**
   * The exact `tools` entries emitted to MCP hosts, ordered by priority tier so hosts with
   * fixed tool caps keep the core workflow intact. Manifest-budget accounting must serialize the
   * enclosing `{ tools: dispatcher.listMcpTools() }` object rather than the richer internal
   * {@link ToolManifestEntry} projection, which contains fields unavailable to the host.
   */
  listMcpTools(): readonly McpToolManifestEntry[] {
    return [...this.#tools.values()]
      .sort((a, b) => compareMcpToolNames(a.name, b.name))
      .map((def) => ({
        name: def.name,
        ...(def.title !== undefined ? { title: def.title } : {}),
        description: def.description,
        inputSchema: toInputJsonSchema(def),
        ...(def.outputSchema === undefined
          ? {}
          : {
              outputSchema: toolResponseJsonSchema(def.outputSchema),
            }),
        annotations: annotationsFor(def),
      }))
  }

  /**
   * Check whether a call would be accepted — tool exists AND `args` satisfy its current input
   * schema — WITHOUT running the handler (no side effects). Returns `null` when it would be
   * accepted, else the `BAD_ARGUMENT` envelope the dispatcher would have produced. Exposed to
   * handlers via {@link ToolContext.validate} (ADR-009) so `trace_replay`'s dry-run can detect a
   * recorded call that no longer matches its tool's schema without launching an app.
   */
  validate(name: string, rawArgs: unknown): ErrorResponse | null {
    const startedAt = this.#now()
    const def = this.#tools.get(name)
    if (def === undefined) return this.#unknownToolError(name, startedAt)
    const parsed = def.inputSchema.safeParse(rawArgs ?? {})
    return parsed.success
      ? null
      : this.#invalidArgsError(name, parsed.error, startedAt, def.inputSchema)
  }

  /**
   * The `BAD_ARGUMENT` envelope for an unregistered tool name. When the name is a known eval-gated
   * tool hidden because the eval policy does not permit its target, say so explicitly (with a
   * recovery hint) so the caller does not mistake an intentionally-gated tool for a typo and retry
   * blindly.
   */
  #unknownToolError(name: string, startedAt: number): ErrorResponse {
    if (this.#gatedToolNames.has(name)) {
      const target = this.#gatedToolNames.get(name)
      const flag = target !== undefined ? `--allow-eval=${target}` : '--allow-eval'
      return makeError('BAD_ARGUMENT', {
        message: `Tool "${name}" is gated: it is only registered when the server is started with ${flag}.`,
        next_actions: [
          `Ask the operator to restart the server with ${flag} to enable this tool, or use a granular non-eval tool instead.`,
        ],
        startedAt,
        now: this.#now,
      })
    }
    const profile = this.#excludedToolProfileHints.get(name)
    if (profile !== undefined) {
      return makeError('BAD_ARGUMENT', {
        message: `Tool "${name}" is excluded by the active core tool profile.`,
        next_actions: [
          `Ask the operator to restart the server with --tool-profile ${profile} to enable ${name}.`,
        ],
        startedAt,
        now: this.#now,
      })
    }
    const namespace = name.slice(0, Math.max(0, name.indexOf('_')))
    if (
      Object.hasOwn(FIRST_PARTY_PLUGIN_PACKAGES, namespace) &&
      ![...this.#tools.keys()].some((registered) => registered.startsWith(`${namespace}_`))
    ) {
      return makeError('BAD_ARGUMENT', {
        message: `Tool "${name}" comes from the first-party ${namespace} plugin, which this server did not load.`,
        next_actions: [
          `Ask the operator to restart the server with --plugin ${namespace} to enable ${name}.`,
        ],
        startedAt,
        now: this.#now,
      })
    }
    const replacement = CONSOLIDATED_TOOL_REPLACEMENTS[name]
    if (replacement !== undefined) {
      const targetName = ACTION_TOOL_NAME.exec(replacement)?.[1]
      if (targetName !== undefined && this.#gatedToolNames.has(targetName)) {
        return makeError('BAD_ARGUMENT', {
          message: `Tool "${name}" was consolidated into ${replacement}, which requires --allow-eval.`,
          next_actions: [
            `Ask the operator to restart the server with --allow-eval (e.g. --allow-eval=renderer) to enable ${targetName}.`,
          ],
          startedAt,
          now: this.#now,
        })
      }
      if (targetName === undefined || this.#tools.has(targetName)) {
        return makeError('BAD_ARGUMENT', {
          message: `Tool "${name}" was consolidated into ${replacement}.`,
          next_actions: [`Use ${replacement} instead.`],
          startedAt,
          now: this.#now,
        })
      }
    }
    return makeError('BAD_ARGUMENT', {
      message: `Unknown tool: ${name}`,
      startedAt,
      now: this.#now,
    })
  }

  /**
   * Re-shape a Zod failure into the agent-UX `BAD_ARGUMENT` envelope: every issue names the
   * offending `field` and (for type errors) what was `expected`, unrecognized keys include the
   * accepted parameter names and closest-match suggestions, and next_actions points the agent
   * back at a valid call.
   */
  #invalidArgsError(
    name: string,
    error: z.ZodError,
    startedAt: number,
    schema?: z.ZodObject,
  ): ErrorResponse {
    const issues = error.issues.map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join('.') : '(root)'
      const isRoot = issue.path.length === 0
      if (issue.code === 'unrecognized_keys' && 'keys' in issue && Array.isArray(issue.keys)) {
        const allUnknownKeys = issue.keys.map(String)
        const reportedKeys = allUnknownKeys
          .slice(0, MAX_REPORTED_UNKNOWN_KEYS)
          .map(truncateKeyLabel)
        const extraCount = allUnknownKeys.length - reportedKeys.length
        const accepted = acceptedKeysAtPath(schema, issue.path)
        const suggestionsMap = new Map<string, string>()
        if (accepted !== undefined) {
          for (const key of allUnknownKeys.slice(0, MAX_REPORTED_UNKNOWN_KEYS)) {
            const match = closestKeyMatch(key, accepted)
            if (match !== undefined) suggestionsMap.set(truncateKeyLabel(key), match)
          }
        }
        const suggestionEntries = [...suggestionsMap.entries()]
        const suggestions = Object.fromEntries(suggestionEntries) as Record<string, string>
        const quotedUnknown =
          reportedKeys.map((k) => `"${k}"`).join(', ') +
          (extraCount > 0 ? ` (+${extraCount} more)` : '')
        let message: string
        if (accepted !== undefined && accepted.length === 0) {
          message = isRoot
            ? `Unrecognized parameter(s): ${quotedUnknown} (${name} takes no parameters)`
            : `Unrecognized property(ies): ${quotedUnknown} ("${field}" takes no properties)`
        } else {
          const didYouMean =
            suggestionEntries.length > 0
              ? ` (did you mean ${suggestionEntries.map(([k, v]) => `"${v}" instead of "${k}"`).join(', ')}?)`
              : ''
          const acceptedText =
            accepted !== undefined
              ? isRoot
                ? `. Accepted parameters: ${accepted.join(', ')}`
                : `. Accepted "${field}" properties: ${accepted.join(', ')}`
              : ''
          message = isRoot
            ? `Unrecognized parameter(s): ${quotedUnknown}${didYouMean}${acceptedText}`
            : `Unrecognized property(ies): ${quotedUnknown}${didYouMean}${acceptedText}`
        }
        return {
          field,
          isRoot,
          code: issue.code,
          keys: reportedKeys,
          ...(extraCount > 0 ? { truncated_keys_count: extraCount } : {}),
          ...(accepted !== undefined ? { accepted_parameters: accepted } : {}),
          ...(suggestionEntries.length > 0 ? { suggestions } : {}),
          message,
        }
      }
      return {
        field,
        isRoot,
        code: issue.code,
        ...('expected' in issue && issue.expected !== undefined
          ? { expected: issue.expected }
          : {}),
        message: issue.message,
      }
    })
    const formatUnrecognizedAction = (
      unrecognized: Extract<(typeof issues)[number], { keys: readonly string[] }>,
    ): string => {
      const accepted = unrecognized.accepted_parameters
      const suggestionEntries = Object.entries(unrecognized.suggestions ?? {})
      const keysSummary =
        unrecognized.keys.join(', ') +
        (unrecognized.truncated_keys_count !== undefined
          ? ` (+${unrecognized.truncated_keys_count} more)`
          : '')
      if (accepted !== undefined && accepted.length === 0) {
        return unrecognized.isRoot
          ? `Retry ${name}({}) with no parameters.`
          : `Remove unrecognized property(ies) (${keysSummary}) and retry ${name} with an empty "${unrecognized.field}" object ({}).`
      }
      if (suggestionEntries.length > 0 && accepted !== undefined) {
        const hint = suggestionEntries.map(([k, v]) => `use "${v}" instead of "${k}"`).join(', ')
        return unrecognized.isRoot
          ? `Retry ${name} with corrected parameter name(s) (${hint}); accepted: ${accepted.join(', ')}.`
          : `Retry ${name} with corrected "${unrecognized.field}" property name(s) (${hint}); accepted "${unrecognized.field}" properties: ${accepted.join(', ')}.`
      }
      if (accepted !== undefined) {
        return unrecognized.isRoot
          ? `Remove unrecognized parameter(s) (${keysSummary}) and retry ${name} with accepted parameters: ${accepted.join(', ')}.`
          : `Remove unrecognized "${unrecognized.field}" property(ies) (${keysSummary}) and retry ${name} with accepted "${unrecognized.field}" properties: ${accepted.join(', ')}.`
      }
      return unrecognized.isRoot
        ? `Re-read the ${name} input schema in tools/list, then retry without unrecognized parameter(s): ${keysSummary}.`
        : `Re-read the ${name} input schema in tools/list, then retry without unrecognized "${unrecognized.field}" property(ies): ${keysSummary}.`
    }

    const unrecognizedIssue = issues.find(
      (issue): issue is Extract<(typeof issues)[number], { keys: readonly string[] }> =>
        issue.code === 'unrecognized_keys' && 'keys' in issue,
    )
    const issueFields = new Set(issues.map((issue) => issue.field))
    const suggestsMissingField =
      unrecognizedIssue !== undefined &&
      Object.values(unrecognizedIssue.suggestions ?? {}).some((suggested) => {
        const qualified = unrecognizedIssue.isRoot
          ? suggested
          : `${unrecognizedIssue.field}.${suggested}`
        return issueFields.has(qualified)
      })
    const primary =
      suggestsMissingField && unrecognizedIssue !== undefined ? unrecognizedIssue : issues[0]
    let nextActions: readonly string[]
    if (primary !== undefined && primary.code === 'unrecognized_keys' && 'keys' in primary) {
      nextActions = [formatUnrecognizedAction(primary)]
    } else {
      const baseAction = `Re-read the ${name} input schema in tools/list, then retry with a corrected "${primary?.field ?? 'argument'}".`
      nextActions =
        unrecognizedIssue !== undefined
          ? [baseAction, formatUnrecognizedAction(unrecognizedIssue)]
          : [baseAction]
    }
    const serializedIssues = issues.map(({ isRoot: _isRoot, ...rest }) => rest)
    const primaryMsg = primary?.message.replace(/\.+$/, '')
    return makeError('BAD_ARGUMENT', {
      message: primary
        ? `Invalid arguments for ${name}: ${primary.field} — ${primaryMsg}.`
        : `Invalid arguments for ${name}.`,
      details: { issues: serializedIssues },
      next_actions: nextActions,
      startedAt,
      now: this.#now,
    })
  }

  /**
   * Re-dispatch from inside a tool handler (the active half of the ADR-009 seam, wired into
   * {@link ToolContext.dispatch}). Tracks re-dispatch depth in {@link REDISPATCH_DEPTH}; past
   * {@link MAX_REDISPATCH_DEPTH} it returns a `BAD_ARGUMENT` envelope instead of recursing, so an
   * accidental dispatch cycle cannot blow the stack. Never throws.
   */
  #redispatch(
    tool: string,
    args: unknown,
    progress: ProgressReporter,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    const depth = (REDISPATCH_DEPTH.getStore() ?? 0) + 1
    if (depth > MAX_REDISPATCH_DEPTH) {
      return Promise.resolve(
        makeError('BAD_ARGUMENT', {
          message: `Re-dispatch depth limit (${MAX_REDISPATCH_DEPTH}) exceeded calling "${tool}"; a re-dispatched tool may not itself re-dispatch.`,
          startedAt: this.#now(),
          now: this.#now,
        }),
      )
    }
    return REDISPATCH_DEPTH.run(depth, () => this.dispatch(tool, args, { progress, signal }))
  }

  /**
   * Execute a tool by name with raw (unvalidated) arguments. Always resolves to a response envelope
   * — never throws — so the transport layer can serialise the result uniformly.
   */
  async dispatch(
    name: string,
    rawArgs: unknown,
    options: DispatchOptions = {},
  ): Promise<ToolResult> {
    const startedAt = this.#now()
    const def = this.#tools.get(name)
    if (def === undefined) {
      return this.#complete(name, rawArgs, this.#unknownToolError(name, startedAt), startedAt)
    }

    const parsed = def.inputSchema.safeParse(rawArgs ?? {})
    if (!parsed.success) {
      return this.#complete(
        name,
        rawArgs,
        this.#invalidArgsError(name, parsed.error, startedAt, def.inputSchema),
        startedAt,
      )
    }
    const args = parsed.data

    try {
      // Eval payloads run through the keyword blocklist here; non-eval ops are a
      // no-op. The blocklist always applies — the eval flag gates tool visibility,
      // not per-payload safety.
      routeByOperationType(
        def.operationType,
        args,
        def.evalTarget !== undefined ? { target: def.evalTarget } : {},
      )
    } catch (err) {
      return this.#complete(name, args, this.#mapThrown(err, startedAt), startedAt)
    }

    // Pre-dispatch guards (ADR-009) run AFTER validation/routing but BEFORE the handler, so a
    // vetoed call never executes. A veto is still a completed dispatch — funnel it through
    // #complete so observers (the trace recorder) see it like any other outcome.
    const veto = this.#runGuards(name, args, startedAt)
    if (veto !== null) {
      this.#warnIfSlow(name, this.#now() - startedAt)
      return this.#complete(name, args, veto, startedAt)
    }

    const operation = new RequestOperation(options.signal, this.#operationTimeoutMs, this.#logger)
    const progress = scopeProgressReporter(options.progress ?? NOOP_PROGRESS_REPORTER)
    operation.onCancel(() => progress.close())
    const artifacts =
      this.#artifacts === undefined ? undefined : new RequestArtifacts(this.#artifacts, operation)
    const commit = (result: ToolResult): void => {
      // Serialization and output refinements may run user code. Re-check cancellation at the
      // commit boundary so an aborted snapshot cannot become a late success. Error completion
      // must still be allowed through after the surrounding catch maps the cancellation.
      if (result.ok) operation.signal.throwIfAborted()
      artifacts?.finish(result.ok)
      progress.close()
      operation.close()
    }
    const sessionId = readSessionId(args)
    const ctx: ToolContext = {
      sessions: this.#sessions,
      ...(artifacts === undefined ? {} : { artifacts }),
      transports: this.#transports,
      snapshots: this.#snapshots,
      status: this.#status,
      logger: this.#logger,
      progress,
      signal: operation.signal,
      onCancel: operation.onCancel,
      allowEval: this.#evalPolicy.main,
      allowEvalRenderer: this.#evalPolicy.renderer,
      ...(this.#screenshotDir !== undefined ? { screenshotDir: this.#screenshotDir } : {}),
      ...(this.#appRoot !== undefined ? { appRoot: this.#appRoot } : {}),
      ...(this.#launchDefaultMain !== undefined
        ? { launchDefaultMain: this.#launchDefaultMain }
        : {}),
      startedAt,
      now: this.#now,
      addDispatchObserver: (observer) => this.addObserver(observer),
      dispatch: (tool, dispatchArgs) =>
        this.#redispatch(tool, dispatchArgs, progress, operation.signal),
      validate: (tool, validateArgs) => this.validate(tool, validateArgs),
      addDispatchGuard: (guard) => this.addGuard(guard),
      recordings: this.#recordings,
      addRecordingObserver: (observer) => this.addRecordingObserver(observer),
    }

    try {
      // Run both the handler AND the catch's error-mapping inside the session context, so a
      // THROWN StagewrightError (e.g. sessions.resolve → NOT_RUNNING with an explicit sessionId,
      // or a thrown transport error) still stamps `_meta.session_id`. Wrapping only the handler
      // would leave the catch in the outer context, dropping the correlation id on every throw.
      return await runWithSessionContext(sessionId, async () => {
        try {
          const result = await operation.run(() => def.handler(args, ctx))
          operation.signal.throwIfAborted()
          this.#warnIfSlow(name, this.#now() - startedAt)
          return this.#complete(name, args, result, startedAt, commit)
        } catch (err) {
          this.#warnIfSlow(name, this.#now() - startedAt)
          return this.#complete(name, args, this.#mapThrown(err, startedAt), startedAt, commit)
        }
      })
    } catch (err) {
      // Belt-and-braces: runWithSessionContext itself should never throw (the inner catch handles
      // handler throws), but if it did, still return an envelope rather than escaping to the transport.
      this.#warnIfSlow(name, this.#now() - startedAt)
      return this.#complete(name, args, this.#mapThrown(err, startedAt), startedAt, commit)
    } finally {
      artifacts?.finish(false)
      progress.close()
      operation.close()
    }
  }

  /**
   * Finalise a dispatch: validate any declared output contract, notify observers (best-effort)
   * with the completed {@link DispatchRecord}, then return the validated envelope. The single funnel for every dispatch
   * outcome, so observers see ALL calls — success, validation failure, or thrown-and-mapped —
   * exactly once. A throwing observer is caught and logged; it never affects the agent result.
   */
  #filterHiddenNextActions(result: ToolResult): ToolResult {
    if (result.ok || result.next_actions === undefined) return result
    if (this.#excludedToolProfileHints.size === 0 && this.#gatedToolNames.size === 0) return result
    const visible = result.next_actions.filter((action) => {
      const match = ACTION_TOOL_NAME.exec(action)
      const toolName = match?.[1]
      if (toolName === undefined) return true
      return !this.#excludedToolProfileHints.has(toolName) && !this.#gatedToolNames.has(toolName)
    })
    if (visible.length === result.next_actions.length) return result
    if (visible.length > 0) return { ...result, next_actions: visible }
    const copy: ErrorResponse = { ...result }
    delete (copy as { next_actions?: readonly string[] }).next_actions
    return copy
  }

  #complete(
    tool: string,
    args: unknown,
    result: ToolResult,
    startedAt: number,
    commit?: (result: ToolResult) => void,
  ): ToolResult {
    result = this.#filterHiddenNextActions(result)
    result = this.#resultCodec.prepare(tool, result, this.#tools.get(tool)?.outputSchema, startedAt)
    // Commit the validated wire outcome before observers; their cancellation cannot roll it back.
    commit?.(result)
    const finishedAt = this.#now()
    // Only registered definitions are safe to echo through a future status response. An unknown
    // tool name is agent-controlled input, so retain its stable failure code without reflecting
    // the raw name.
    const registeredTool = this.#tools.has(tool) ? tool : undefined
    this.#status.record(registeredTool, result, finishedAt, (sessionId) =>
      this.#sessions.has(sessionId),
    )
    if (this.#observers.size > 0) {
      const record: DispatchRecord = { tool, args, result, startedAt, finishedAt }
      for (const observer of this.#observers) {
        try {
          observer(record)
        } catch (err) {
          this.#logger.warn('Dispatch observer threw; ignored', {
            tool,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }
    return result
  }

  /**
   * Serve `tools/list` and `tools/call` from this dispatcher by owning the two MCP
   * request handlers directly, rather than per-tool `McpServer.registerTool`.
   *
   * `registerTool` makes the SDK pre-validate each call's arguments against the tool's
   * Zod schema and reject a bad call with a raw JSON-RPC `-32602` (surfaced as opaque
   * error text) BEFORE our handler runs — bypassing the agent-UX error envelope. By
   * owning the handlers, a validation failure instead flows through {@link dispatch}'s
   * own parse into a structured `BAD_ARGUMENT` envelope (ADR-006 / ADR-007), while
   * `tools/list` still advertises each tool's JSON Schema for discovery.
   *
   * The server must be an `@modelcontextprotocol/server` v2 `McpServer` and declare the
   * `tools` capability at construction (see `createServer`) since this path does not go
   * through `registerTool`, which would declare it.
   */
  bindToMcpServer(server: McpServer, supportsResourceLinks: () => boolean = () => false): void {
    // Read the tool map LIVE on each tools/list (not a bind-time snapshot) so that
    // tools/list and tools/call — which routes through dispatch(), also live — can never
    // disagree if a tool is registered after binding.
    server.server.setRequestHandler('tools/list', (request): ListToolsResult => {
      // This server does not paginate tools/list (the set is small and fixed once plugins load), so
      // it never emits a nextCursor. Per the spec, an unrecognised cursor is an Invalid params error
      // rather than a silent re-listing that could trap a buggy client in an endless pagination loop.
      if (request.params?.cursor !== undefined) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'tools/list is not paginated; omit the cursor.',
        )
      }
      return {
        tools: [...this.listMcpTools()],
      }
    })

    server.server.setRequestHandler('tools/call', async (request, ctx): Promise<CallToolResult> => {
      const progress = createProgressReporter({
        ...(ctx.mcpReq._meta?.progressToken !== undefined
          ? { progressToken: ctx.mcpReq._meta.progressToken }
          : {}),
        sendNotification: (notification) => ctx.mcpReq.notify(notification),
        signal: ctx.mcpReq.signal,
        logger: this.#logger,
      })
      try {
        const result = await this.dispatch(request.params.name, request.params.arguments, {
          progress,
          signal: ctx.mcpReq.signal,
        })
        return this.#resultCodec.toMcp(
          result,
          this.#tools.get(request.params.name)?.outputSchema !== undefined,
          this.#artifacts,
          supportsResourceLinks(),
        )
      } finally {
        progress.close()
      }
    })
  }

  /** Map a thrown value to an error envelope. */
  #mapThrown(thrown: unknown, startedAt: number): ErrorResponse {
    const err = isNodePermissionDenied(thrown) ? hostPermissionDenied(thrown) : thrown
    const message = err instanceof Error ? err.message : String(err)
    const internal = !(err instanceof StagewrightError) || err.code === 'INTERNAL_ERROR'
    const navigated = internal && isRendererNavigation(err)
    const code = navigated
      ? 'RENDERER_NAVIGATED'
      : err instanceof StagewrightError
        ? err.code
        : 'INTERNAL_ERROR'
    const details = err instanceof StagewrightError ? err.details : undefined
    const hint = err instanceof StagewrightError ? err.hint : undefined
    const nextActions = navigated
      ? ['electron_snapshot()']
      : err instanceof StagewrightError && err.nextActions !== undefined
        ? [...err.nextActions]
        : undefined
    const base = {
      message,
      startedAt,
      now: this.#now,
      ...(hint !== undefined ? { hint } : {}),
      ...(nextActions !== undefined ? { next_actions: nextActions } : {}),
    }
    if (details !== undefined) {
      try {
        // makeError throws if details are not JSON-serialisable; fall back to a
        // detail-less envelope rather than letting that escape the dispatcher.
        return makeError(code, { ...base, details })
      } catch {
        this.#logger.warn('Dropped non-serialisable error details', { code })
      }
    }
    return makeError(code, base)
  }

  /** Emit a slow-op warning when a dispatch exceeds the configured threshold. */
  #warnIfSlow(name: string, elapsedMs: number): void {
    if (elapsedMs > this.#slowMs) {
      this.#logger.warn('Slow tool execution', { tool: name, elapsed_ms: elapsedMs })
    }
  }
}
