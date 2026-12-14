/**
 * Opt-in out-of-process / worker-thread plugin host adapter (ADR-033).
 *
 * Bridges {@link StagewrightPlugin} (ADR-004) onto any host implementing the closed
 * supervisor contract from `@electron-stagewright/host-supervisor` (ADR-032) via structural
 * typing, so `@electron-stagewright/core` stays dependency-free from the supervisor package
 * while community or native-heavy plugins run behind a bounded IPC fault-isolation boundary.
 *
 * @module
 */

import type { z } from 'zod'

import {
  makeError,
  makePluginError,
  makeSuccess,
  StagewrightError,
  type ErrorCode,
  type ErrorCodeDefinition,
} from '../errors/index.js'
import type { OperationType } from '../errors/operation-type.js'
import {
  defineTool,
  type AnyToolDefinition,
  type ToolAnnotations,
  type ToolContext,
  type ToolResult,
} from '../tools/types.js'
import {
  DEFAULT_SESSION_ENDING_TIMEOUT_MS,
  type PluginIntrospection,
  type PluginServerContext,
  type PluginSessionEndEvent,
  type PluginSessionEndingEvent,
  type StagewrightPlugin,
} from './types.js'

/** Closed list of RPC operations exchanged between the core adapter and an isolated plugin host. */
export const ISOLATED_PLUGIN_OPERATIONS = [
  'setup',
  'callTool',
  'onSessionEnding',
  'onSessionEnd',
  'teardown',
] as const

/** Default timeout for one isolated plugin tool invocation. */
export const DEFAULT_ISOLATED_CALL_TIMEOUT_MS = 30_000
/** Default timeout for isolated plugin startup (`setup`). */
export const DEFAULT_ISOLATED_SETUP_TIMEOUT_MS = 15_000
/** Default timeout for best-effort remote `teardown` and `onSessionEnd` delivery. */
export const DEFAULT_ISOLATED_TEARDOWN_TIMEOUT_MS = 5_000

/** Maximum signed 32-bit timeout accepted by Node's `setTimeout`. */
const MAX_ISOLATED_TIMEOUT_MS = 2_147_483_647
/** Bounds against deeply nested payloads or Structured-Clone DAG amplification bombs. */
const MAX_OUTCOME_DEPTH = 32
const MAX_OUTCOME_NODES = 10_000
const MAX_OUTCOME_BYTES = 1_048_576
const MAX_ERROR_STRING_CHARS = 512
const MAX_NEXT_ACTIONS = 8
const MAX_NEXT_ACTION_CHARS = 256

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FORBIDDEN_ENVELOPE_KEYS = new Set(['ok', '_meta', 'error'])

/**
 * Narrow allowlist of generic core error codes an isolated plugin may return directly.
 * Infrastructure/lifecycle codes (e.g. `NOT_RUNNING`, `LAUNCH_FAILED`) are intentionally
 * excluded so a remote plugin cannot spoof server-wide recovery actions.
 */
const ALLOWED_REMOTE_CORE_CODES: ReadonlySet<ErrorCode> = new Set([
  'BAD_ARGUMENT',
  'NOT_IMPLEMENTED',
  'OPERATION_TIMEOUT',
  'OPERATION_CANCELLED',
])

/** JSON-serialisable tool dispatch request crossed into an isolated plugin host. */
export interface IsolatedPluginCallRequest {
  readonly tool: string
  readonly args: Record<string, unknown>
}

/** Structured outcome returned by an isolated plugin host for one tool call. */
export type IsolatedPluginToolOutcome =
  | {
      readonly ok: true
      readonly data: Record<string, unknown>
    }
  | {
      readonly ok: false
      readonly code: string
      readonly message?: string
      readonly hint?: string
      readonly details?: Record<string, unknown>
      readonly next_actions?: readonly string[]
    }

/**
 * Closed RPC contract spoken between {@link createIsolatedPlugin} and a host-supervisor
 * worker or Electron `utilityProcess` (ADR-032). Every operation has fixed arity so it
 * satisfies `@electron-stagewright/host-supervisor`'s `Contract<Ops>` directly.
 */
export interface IsolatedPluginContract {
  setup(config: unknown): Promise<void>
  callTool(request: IsolatedPluginCallRequest): Promise<IsolatedPluginToolOutcome>
  onSessionEnding(event: PluginSessionEndingEvent): Promise<void>
  onSessionEnd(event: PluginSessionEndEvent): Promise<void>
  teardown(): Promise<void>
}

/** Per-call options passed through to the supervisor host. */
export interface IsolatedPluginCallOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

/**
 * Structural host contract satisfied by `@electron-stagewright/host-supervisor`'s
 * `Host<IsolatedPluginContract>` without adding a runtime dependency in core.
 */
export interface IsolatedPluginHost {
  call(op: 'setup', args: [config: unknown], options?: IsolatedPluginCallOptions): Promise<void>
  call(
    op: 'callTool',
    args: [request: IsolatedPluginCallRequest],
    options?: IsolatedPluginCallOptions,
  ): Promise<IsolatedPluginToolOutcome>
  call(
    op: 'onSessionEnding',
    args: [event: PluginSessionEndingEvent],
    options?: IsolatedPluginCallOptions,
  ): Promise<void>
  call(
    op: 'onSessionEnd',
    args: [event: PluginSessionEndEvent],
    options?: IsolatedPluginCallOptions,
  ): Promise<void>
  call(op: 'teardown', args: [], options?: IsolatedPluginCallOptions): Promise<void>
  close(): Promise<void>
  readonly state?: string
}

/** Declarative metadata for one tool served by an isolated plugin host. */
export interface IsolatedToolDescriptor {
  readonly name: string
  readonly title?: string
  readonly description: string
  readonly inputSchema: z.ZodObject
  readonly outputSchema?: z.ZodObject
  readonly operationType: OperationType
  readonly annotations?: ToolAnnotations
}

/** Configuration for wrapping an isolated host as a standard {@link StagewrightPlugin}. */
export interface IsolatedPluginOptions {
  readonly name: string
  readonly version: string
  readonly coreVersionRange?: string
  readonly tools: readonly IsolatedToolDescriptor[]
  readonly errorCodes?: Readonly<Record<string, ErrorCodeDefinition>>
  readonly configSchema?: z.ZodTypeAny
  readonly introspection?: PluginIntrospection
  /**
   * Pre-created supervisor host (single-server only) or per-server factory. Pass a factory when
   * the same plugin definition may be loaded into multiple servers or needs validated `config`
   * forwarded via `createHost({ start: { payload: () => config } })` so restarted workers
   * preserve configuration automatically.
   */
  readonly host: IsolatedPluginHost | ((config: unknown) => IsolatedPluginHost)
  readonly callTimeoutMs?: number
  readonly setupTimeoutMs?: number
  readonly teardownTimeoutMs?: number
}

/** Context supplied to host-side isolated plugin handlers (mirrors `CallContext` in ADR-032). */
export interface IsolatedHandlerContext {
  readonly signal: AbortSignal
}

/** Host-side implementation passed to {@link createIsolatedPluginHandlers}. */
export interface IsolatedPluginImplementation {
  readonly setup?: (config: unknown, ctx: IsolatedHandlerContext) => void | Promise<void>
  readonly tools: Readonly<
    Record<
      string,
      (
        args: Record<string, unknown>,
        ctx: IsolatedHandlerContext,
      ) => IsolatedPluginToolOutcome | Promise<IsolatedPluginToolOutcome>
    >
  >
  readonly onSessionEnding?: (
    event: PluginSessionEndingEvent,
    ctx: IsolatedHandlerContext,
  ) => void | Promise<void>
  readonly onSessionEnd?: (
    event: PluginSessionEndEvent,
    ctx: IsolatedHandlerContext,
  ) => void | Promise<void>
  readonly teardown?: (ctx: IsolatedHandlerContext) => void | Promise<void>
}

/** Options for {@link createIsolatedPluginHandlers}. */
export interface IsolatedPluginHandlersOptions {
  /**
   * Validated config passed via `serveHost`'s `start(payload)` callback. When provided,
   * `implementation.setup` runs automatically on the first `setup` or `callTool` (including
   * after a supervisor crash-restart) and stays idempotent across both paths.
   */
  readonly initialConfig?: unknown
  /** Set when `initialConfig` was explicitly supplied (even if its value is `undefined`). */
  readonly hasInitialConfig?: boolean
}

/** Host-side handler map compatible with `serveHost({ operations: ISOLATED_PLUGIN_OPERATIONS, start })`. */
export interface IsolatedPluginHostHandlers {
  setup(config: unknown, ctx: IsolatedHandlerContext): Promise<void>
  callTool(
    request: IsolatedPluginCallRequest,
    ctx: IsolatedHandlerContext,
  ): Promise<IsolatedPluginToolOutcome>
  onSessionEnding(event: PluginSessionEndingEvent, ctx: IsolatedHandlerContext): Promise<void>
  onSessionEnd(event: PluginSessionEndEvent, ctx: IsolatedHandlerContext): Promise<void>
  teardown(ctx: IsolatedHandlerContext): Promise<void>
}

// Compile-time exhaustiveness link between ISOLATED_PLUGIN_OPERATIONS and the contract interfaces.
type OperationName = (typeof ISOLATED_PLUGIN_OPERATIONS)[number]
// `Expect` fails compilation on drift; a bare alias would silently resolve to `false`.
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type Expect<T extends true> = T
export type _IsolatedContractOpsExact = Expect<
  AssertExact<OperationName, keyof IsolatedPluginContract>
>
export type _IsolatedHandlerOpsExact = Expect<
  AssertExact<OperationName, keyof IsolatedPluginHostHandlers>
>

type AdapterLifecycle = 'idle' | 'starting' | 'ready' | 'closing' | 'closed'

function assertPositiveTimeout(value: number | undefined, label: string, fallback: number): number {
  if (value === undefined) return fallback
  if (
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > MAX_ISOLATED_TIMEOUT_MS
  ) {
    throw new StagewrightError(
      'PLUGIN_MANIFEST_INVALID',
      `Isolated plugin ${label} must be an integer between 1 and ${MAX_ISOLATED_TIMEOUT_MS} (received ${String(value)}).`,
    )
  }
  return value
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function readHostErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars - 1)}…`
}

interface SanitizeBudget {
  nodes: number
  bytes: number
}

function sanitizeJsonValue(
  value: unknown,
  depth: number,
  budget: SanitizeBudget,
  stripTopEnvelopeKeys: boolean,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (depth > MAX_OUTCOME_DEPTH) return { ok: false }
  budget.nodes += 1
  if (budget.nodes > MAX_OUTCOME_NODES) return { ok: false }

  if (value === null) {
    budget.bytes += 4
    return budget.bytes <= MAX_OUTCOME_BYTES ? { ok: true, value: null } : { ok: false }
  }
  const kind = typeof value
  if (kind === 'string') {
    budget.bytes += (value as string).length + 2
    return budget.bytes <= MAX_OUTCOME_BYTES ? { ok: true, value } : { ok: false }
  }
  if (kind === 'boolean') {
    budget.bytes += value ? 4 : 5
    return budget.bytes <= MAX_OUTCOME_BYTES ? { ok: true, value } : { ok: false }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false }
    budget.bytes += String(value).length
    return budget.bytes <= MAX_OUTCOME_BYTES ? { ok: true, value } : { ok: false }
  }
  if (kind !== 'object') {
    return { ok: false }
  }

  if (Array.isArray(value)) {
    const out: unknown[] = []
    budget.bytes += 2
    for (const item of value) {
      const cleaned = sanitizeJsonValue(item, depth + 1, budget, false)
      if (!cleaned.ok) return { ok: false }
      out.push(cleaned.value)
    }
    return budget.bytes <= MAX_OUTCOME_BYTES ? { ok: true, value: out } : { ok: false }
  }

  if (!isPlainRecord(value)) {
    // Reject non-JSON structured-clone values (Map, Set, Date, RegExp, TypedArray, Error, etc.).
    return { ok: false }
  }

  const out: Record<string, unknown> = {}
  budget.bytes += 2
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue
    if (stripTopEnvelopeKeys && FORBIDDEN_ENVELOPE_KEYS.has(key)) continue
    if (entry === undefined) continue
    budget.bytes += key.length + 4
    if (budget.bytes > MAX_OUTCOME_BYTES) return { ok: false }
    const cleaned = sanitizeJsonValue(entry, depth + 1, budget, false)
    if (!cleaned.ok) return { ok: false }
    Object.defineProperty(out, key, {
      value: cleaned.value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return budget.bytes <= MAX_OUTCOME_BYTES ? { ok: true, value: out } : { ok: false }
}

function sanitizeJsonRecord(
  value: Record<string, unknown>,
  stripTopEnvelopeKeys: boolean,
): Record<string, unknown> | null {
  const budget: SanitizeBudget = { nodes: 0, bytes: 0 }
  const result = sanitizeJsonValue(value, 0, budget, stripTopEnvelopeKeys)
  if (!result.ok || !isPlainRecord(result.value)) return null
  return result.value
}

function sanitizeNextActions(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const entry of value.slice(0, MAX_NEXT_ACTIONS)) {
    if (typeof entry !== 'string' || entry.trim().length === 0) return undefined
    out.push(clipText(entry, MAX_NEXT_ACTION_CHARS))
  }
  return out
}

function isHostRunning(host: IsolatedPluginHost): boolean {
  // Hosts that do not expose `state` (custom test doubles) are assumed reachable;
  // supervisor hosts skip remote lifecycle notifications unless actively running so
  // `teardown` / `onSessionEnd` never lazily spawn a stopped or crashed worker.
  return host.state === undefined || host.state === 'running'
}

function mapHostError(
  error: unknown,
  pluginName: string,
  toolName: string,
  ctx: ToolContext,
): ToolResult {
  const hostCode = readHostErrorCode(error)
  const rawMessage = clipText(
    error instanceof Error ? error.message : String(error),
    MAX_ERROR_STRING_CHARS,
  )
  if (
    ctx.signal?.aborted === true ||
    hostCode === 'HOST_CALL_ABORTED' ||
    hostCode === 'HOST_ABORT_UNSETTLED'
  ) {
    return makeError('OPERATION_CANCELLED', {
      message: `Isolated plugin "${pluginName}" tool "${toolName}" was cancelled.`,
      ...(hostCode !== undefined
        ? { details: { plugin: pluginName, tool: toolName, hostErrorCode: hostCode } }
        : {}),
      startedAt: ctx.startedAt,
      now: ctx.now,
    })
  }
  if (hostCode === 'HOST_CALL_TIMEOUT') {
    return makeError('OPERATION_TIMEOUT', {
      message: `Isolated plugin "${pluginName}" tool "${toolName}" timed out.`,
      details: { plugin: pluginName, tool: toolName, hostErrorCode: hostCode },
      startedAt: ctx.startedAt,
      now: ctx.now,
    })
  }
  return makeError('PLUGIN_HOST_FAILED', {
    message: `Isolated plugin "${pluginName}" tool "${toolName}" failed: ${rawMessage}`,
    details: {
      plugin: pluginName,
      tool: toolName,
      ...(hostCode !== undefined ? { hostErrorCode: hostCode } : {}),
    },
    startedAt: ctx.startedAt,
    now: ctx.now,
  })
}

function mapOutcomeToToolResult(
  outcome: unknown,
  pluginName: string,
  descriptor: IsolatedToolDescriptor,
  declaredErrorKeys: ReadonlySet<string>,
  ctx: ToolContext,
): ToolResult {
  const toolName = descriptor.name
  if (!isPlainRecord(outcome) || typeof outcome['ok'] !== 'boolean') {
    return makeError('PLUGIN_HOST_FAILED', {
      message: `Isolated plugin "${pluginName}" tool "${toolName}" returned a malformed outcome.`,
      details: { plugin: pluginName, tool: toolName },
      startedAt: ctx.startedAt,
      now: ctx.now,
    })
  }

  if (outcome['ok'] === true) {
    const rawData = outcome['data']
    if (!isPlainRecord(rawData)) {
      return makeError('PLUGIN_HOST_FAILED', {
        message: `Isolated plugin "${pluginName}" tool "${toolName}" returned a non-object data payload.`,
        details: { plugin: pluginName, tool: toolName },
        startedAt: ctx.startedAt,
        now: ctx.now,
      })
    }
    const cleanData = sanitizeJsonRecord(rawData, true)
    if (cleanData === null) {
      return makeError('PLUGIN_HOST_FAILED', {
        message: `Isolated plugin "${pluginName}" tool "${toolName}" returned an invalid or oversized payload.`,
        details: { plugin: pluginName, tool: toolName },
        startedAt: ctx.startedAt,
        now: ctx.now,
      })
    }
    if (descriptor.outputSchema !== undefined) {
      const parsed = descriptor.outputSchema.safeParse(cleanData)
      if (!parsed.success) {
        return makeError('PLUGIN_HOST_FAILED', {
          message: `Isolated plugin "${pluginName}" tool "${toolName}" violated its declared outputSchema.`,
          details: { plugin: pluginName, tool: toolName },
          startedAt: ctx.startedAt,
          now: ctx.now,
        })
      }
      const validatedData = sanitizeJsonRecord(parsed.data as Record<string, unknown>, true)
      if (validatedData === null) {
        return makeError('PLUGIN_HOST_FAILED', {
          message: `Isolated plugin "${pluginName}" tool "${toolName}" outputSchema produced a non-JSON payload.`,
          details: { plugin: pluginName, tool: toolName },
          startedAt: ctx.startedAt,
          now: ctx.now,
        })
      }
      return makeSuccess(validatedData, { startedAt: ctx.startedAt, now: ctx.now })
    }
    return makeSuccess(cleanData, { startedAt: ctx.startedAt, now: ctx.now })
  }

  const rawCode = outcome['code']
  if (typeof rawCode !== 'string' || rawCode.length === 0) {
    return makeError('PLUGIN_HOST_FAILED', {
      message: `Isolated plugin "${pluginName}" tool "${toolName}" returned an error without a code.`,
      details: { plugin: pluginName, tool: toolName },
      startedAt: ctx.startedAt,
      now: ctx.now,
    })
  }

  const message =
    typeof outcome['message'] === 'string'
      ? clipText(outcome['message'], MAX_ERROR_STRING_CHARS)
      : undefined
  const hint =
    typeof outcome['hint'] === 'string'
      ? clipText(outcome['hint'], MAX_ERROR_STRING_CHARS)
      : undefined
  const rawDetails = outcome['details']
  const details =
    rawDetails === undefined
      ? undefined
      : isPlainRecord(rawDetails)
        ? (sanitizeJsonRecord(rawDetails, false) ?? undefined)
        : undefined
  const nextActions = sanitizeNextActions(outcome['next_actions'])

  const envelopeOpts = {
    ...(message !== undefined ? { message } : {}),
    ...(hint !== undefined ? { hint } : {}),
    ...(details !== undefined ? { details } : {}),
    ...(nextActions !== undefined ? { next_actions: nextActions } : {}),
    startedAt: ctx.startedAt,
    now: ctx.now,
  }

  // Only allow this plugin's own declared error codes (namespaced or bare) or the narrow
  // generic core error allowlist; reject forged or cross-plugin codes fail-closed.
  const prefix = `${pluginName}.`
  if (rawCode.startsWith(prefix)) {
    const bare = rawCode.slice(prefix.length)
    if (declaredErrorKeys.has(bare)) {
      return makePluginError(rawCode, envelopeOpts)
    }
  } else if (declaredErrorKeys.has(rawCode)) {
    return makePluginError(`${prefix}${rawCode}`, envelopeOpts)
  }
  if (ALLOWED_REMOTE_CORE_CODES.has(rawCode as ErrorCode)) {
    return makeError(rawCode as ErrorCode, envelopeOpts)
  }

  return makeError('PLUGIN_HOST_FAILED', {
    message: `Isolated plugin "${pluginName}" tool "${toolName}" returned disallowed or unregistered error code "${clipText(rawCode, 80)}".`,
    details: { plugin: pluginName, tool: toolName, reportedCode: clipText(rawCode, 80) },
    startedAt: ctx.startedAt,
    now: ctx.now,
  })
}

function buildIsolatedPluginInstance(
  options: IsolatedPluginOptions,
  descriptors: readonly IsolatedToolDescriptor[],
  declaredErrorKeys: ReadonlySet<string>,
  resolveHost: (config: unknown) => IsolatedPluginHost,
  timeouts: {
    readonly callTimeoutMs: number
    readonly setupTimeoutMs: number
    readonly teardownTimeoutMs: number
  },
): StagewrightPlugin {
  let lifecycle: AdapterLifecycle = 'idle'
  let activeHost: IsolatedPluginHost | undefined
  let unsubscribeSessionEnding: (() => void) | undefined
  let unsubscribeSessionEnd: (() => void) | undefined
  let teardownPromise: Promise<void> | undefined

  const tools: AnyToolDefinition[] = descriptors.map((descriptor) =>
    defineTool({
      name: descriptor.name,
      ...(descriptor.title !== undefined ? { title: descriptor.title } : {}),
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      ...(descriptor.outputSchema !== undefined ? { outputSchema: descriptor.outputSchema } : {}),
      operationType: descriptor.operationType,
      ...(descriptor.annotations !== undefined ? { annotations: descriptor.annotations } : {}),
      handler: async (args, ctx) => {
        if (ctx.signal?.aborted === true) {
          return makeError('OPERATION_CANCELLED', {
            message: `Isolated plugin "${options.name}" tool "${descriptor.name}" was cancelled.`,
            startedAt: ctx.startedAt,
            now: ctx.now,
          })
        }
        if (lifecycle !== 'ready' || activeHost === undefined) {
          return makeError('PLUGIN_HOST_FAILED', {
            message: `Isolated plugin "${options.name}" host is not ready (state: ${lifecycle}).`,
            details: { plugin: options.name, tool: descriptor.name, lifecycle },
            startedAt: ctx.startedAt,
            now: ctx.now,
          })
        }
        const host = activeHost
        const rawArgs = isPlainRecord(args) ? args : {}
        const callOpts: IsolatedPluginCallOptions = {
          timeoutMs: timeouts.callTimeoutMs,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        }
        try {
          const outcome = await host.call(
            'callTool',
            [{ tool: descriptor.name, args: rawArgs }],
            callOpts,
          )
          return mapOutcomeToToolResult(outcome, options.name, descriptor, declaredErrorKeys, ctx)
        } catch (error) {
          return mapHostError(error, options.name, descriptor.name, ctx)
        }
      },
    }),
  )

  const teardown = async (): Promise<void> => {
    if (teardownPromise !== undefined) return teardownPromise
    lifecycle = 'closing'
    teardownPromise = (async () => {
      const unsubEnding = unsubscribeSessionEnding
      unsubscribeSessionEnding = undefined
      unsubEnding?.()
      const unsub = unsubscribeSessionEnd
      unsubscribeSessionEnd = undefined
      unsub?.()
      const host = activeHost
      activeHost = undefined
      if (host === undefined) {
        lifecycle = 'closed'
        return
      }
      try {
        if (isHostRunning(host)) {
          await host.call('teardown', [], { timeoutMs: timeouts.teardownTimeoutMs }).catch(() => {})
        }
      } finally {
        try {
          await host.close()
        } finally {
          lifecycle = 'closed'
        }
      }
    })()
    return teardownPromise
  }

  return {
    name: options.name,
    version: options.version,
    ...(options.coreVersionRange !== undefined
      ? { coreVersionRange: options.coreVersionRange }
      : {}),
    tools,
    ...(options.errorCodes !== undefined ? { errorCodes: options.errorCodes } : {}),
    ...(options.configSchema !== undefined ? { configSchema: options.configSchema } : {}),
    ...(options.introspection !== undefined ? { introspection: options.introspection } : {}),
    setup: async (config: unknown, context?: PluginServerContext) => {
      if (lifecycle !== 'idle') {
        throw new StagewrightError(
          'PLUGIN_HOST_FAILED',
          `Isolated plugin "${options.name}" cannot run setup in state "${lifecycle}". Pass a host factory to reuse a plugin across servers.`,
          { plugin: options.name, lifecycle },
        )
      }
      lifecycle = 'starting'
      let host: IsolatedPluginHost | undefined
      try {
        host = resolveHost(config)
        await host.call('setup', [config], { timeoutMs: timeouts.setupTimeoutMs })
      } catch (error) {
        lifecycle = 'closed'
        if (host !== undefined) {
          await host.close().catch(() => {})
        }
        const hostCode = readHostErrorCode(error)
        const message = clipText(
          error instanceof Error ? error.message : String(error),
          MAX_ERROR_STRING_CHARS,
        )
        throw new StagewrightError(
          'PLUGIN_HOST_FAILED',
          `Isolated plugin "${options.name}" setup failed: ${message}`,
          {
            plugin: options.name,
            ...(hostCode !== undefined ? { hostErrorCode: hostCode } : {}),
          },
        )
      }

      // If teardown began while setup was in flight, close the host immediately and never
      // subscribe onSessionEnd or publish activeHost.
      if (lifecycle !== 'starting') {
        await host.close().catch(() => {})
        return
      }

      activeHost = host
      lifecycle = 'ready'
      if (context !== undefined) {
        unsubscribeSessionEnding = context.onSessionEnding?.(async (event) => {
          if (lifecycle !== 'ready' || activeHost === undefined || !isHostRunning(activeHost)) {
            return
          }
          await activeHost.call('onSessionEnding', [event], {
            timeoutMs: Math.min(timeouts.teardownTimeoutMs, DEFAULT_SESSION_ENDING_TIMEOUT_MS),
          })
        })
        unsubscribeSessionEnd = context.onSessionEnd(async (event) => {
          if (lifecycle !== 'ready' || activeHost === undefined || !isHostRunning(activeHost)) {
            return
          }
          await activeHost
            .call('onSessionEnd', [event], { timeoutMs: timeouts.teardownTimeoutMs })
            .catch(() => {})
        })
      }
    },
    teardown,
  }
}

/**
 * Wrap a supervisor-backed isolated plugin host (ADR-032 / ADR-033) as a standard
 * {@link StagewrightPlugin} that loads through `createServer({ plugins })` without
 * giving the remote plugin direct access to server internals or live transport handles.
 */
export function createIsolatedPlugin(options: IsolatedPluginOptions): StagewrightPlugin {
  const timeouts = {
    callTimeoutMs: assertPositiveTimeout(
      options.callTimeoutMs,
      'callTimeoutMs',
      DEFAULT_ISOLATED_CALL_TIMEOUT_MS,
    ),
    setupTimeoutMs: assertPositiveTimeout(
      options.setupTimeoutMs,
      'setupTimeoutMs',
      DEFAULT_ISOLATED_SETUP_TIMEOUT_MS,
    ),
    teardownTimeoutMs: assertPositiveTimeout(
      options.teardownTimeoutMs,
      'teardownTimeoutMs',
      DEFAULT_ISOLATED_TEARDOWN_TIMEOUT_MS,
    ),
  }

  const descriptors = Object.freeze([...options.tools])
  const prefix = `${options.name}.`
  const declaredErrorKeys = new Set(
    Object.keys(options.errorCodes ?? {}).map((key) =>
      key.startsWith(prefix) ? key.slice(prefix.length) : key,
    ),
  )

  const hostFactory = options.host
  if (typeof hostFactory === 'function') {
    const template: StagewrightPlugin = {
      name: options.name,
      version: options.version,
      ...(options.coreVersionRange !== undefined
        ? { coreVersionRange: options.coreVersionRange }
        : {}),
      ...(options.errorCodes !== undefined ? { errorCodes: options.errorCodes } : {}),
      ...(options.configSchema !== undefined ? { configSchema: options.configSchema } : {}),
      ...(options.introspection !== undefined ? { introspection: options.introspection } : {}),
      createInstance: () =>
        buildIsolatedPluginInstance(options, descriptors, declaredErrorKeys, hostFactory, timeouts),
    }
    return template
  }

  return buildIsolatedPluginInstance(
    options,
    descriptors,
    declaredErrorKeys,
    () => hostFactory,
    timeouts,
  )
}

/**
 * Build host-side handlers for `serveHost({ operations: ISOLATED_PLUGIN_OPERATIONS, start })`
 * so isolated plugin authors only implement their tool map and optional lifecycle hooks.
 *
 * Passing `options.initialConfig` (from `serveHost`'s `start(payload)` callback) makes
 * `implementation.setup` run idempotently on initial boot AND automatically after a
 * supervisor crash-restart without double-initializing.
 */
export function createIsolatedPluginHandlers(
  implementation: IsolatedPluginImplementation,
  options: IsolatedPluginHandlersOptions = {},
): IsolatedPluginHostHandlers {
  const toolMap = new Map(Object.entries(implementation.tools))
  const hasInitialConfig = options.hasInitialConfig === true || options.initialConfig !== undefined
  let setupRan = false
  let setupInFlight: Promise<void> | undefined

  const ensureSetup = async (config: unknown, ctx: IsolatedHandlerContext): Promise<void> => {
    if (setupRan) return
    if (setupInFlight !== undefined) return setupInFlight
    setupInFlight = (async () => {
      await implementation.setup?.(config, ctx)
      setupRan = true
    })()
    try {
      await setupInFlight
    } finally {
      setupInFlight = undefined
    }
  }

  return {
    async setup(config, ctx) {
      await ensureSetup(config, ctx)
    },
    async callTool(request, ctx) {
      if (!setupRan && hasInitialConfig) {
        await ensureSetup(options.initialConfig, ctx)
      }
      if (!isPlainRecord(request) || typeof request.tool !== 'string') {
        return {
          ok: false,
          code: 'NOT_IMPLEMENTED',
          message: `Unknown isolated plugin tool "${String(request?.tool)}".`,
        }
      }
      const handler = toolMap.get(request.tool)
      if (handler === undefined) {
        return {
          ok: false,
          code: 'NOT_IMPLEMENTED',
          message: `Unknown isolated plugin tool "${request.tool}".`,
        }
      }
      const args = isPlainRecord(request.args) ? request.args : {}
      return await handler(args, ctx)
    },
    async onSessionEnding(event, ctx) {
      await implementation.onSessionEnding?.(event, ctx)
    },
    async onSessionEnd(event, ctx) {
      await implementation.onSessionEnd?.(event, ctx)
    },
    async teardown(ctx) {
      await implementation.teardown?.(ctx)
    },
  }
}
