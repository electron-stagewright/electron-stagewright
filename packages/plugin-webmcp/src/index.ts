/**
 * `@electron-stagewright/plugin-webmcp` — experimental WebMCP integration for
 * Electron Stagewright.
 *
 * Inspects, asserts, and invokes page-registered `document.modelContext` tools on
 * the currently active renderer surface using fixed renderer bodies and
 * server-side hardened JSON Schema validation.
 *
 * @module
 */

import {
  defineTool,
  makePluginError,
  makeSuccess,
  readPackageVersion,
  type AnyToolDefinition,
  type EvaluateOptions,
  type StagewrightPlugin,
  type ToolContext,
  type ToolResult,
  type TransportSession,
} from '@electron-stagewright/core'
import { requireTransportCapability, sessionIdField } from '@electron-stagewright/core/plugin-sdk'
import { z } from 'zod'

import {
  DEFAULT_INVOKE_TIMEOUT_MS,
  MAX_INVOKE_TIMEOUT_MS,
  MAX_LIST_RESPONSE_BYTES,
  MAX_SCANNED_TOOLS,
  MAX_TEXT_CHARS,
  MIN_INVOKE_TIMEOUT_MS,
  MAX_TOOLS,
  UNTRUSTED_CONTENT_WARNING,
  boundInvokeResult,
  boundListedTools,
  boundOptionalText,
  boundToolDescriptor,
  buildInvokeToolBody,
  capListedTools,
  buildListToolsBody,
  validateToolArgs,
  type WebMcpInvokeRendererResult,
  type WebMcpListRendererResult,
  type WebMcpToolCandidate,
} from './webmcp.js'

const WEBMCP_NAMESPACE = 'webmcp'
const WEBMCP_PLUGIN_VERSION = readPackageVersion(import.meta.url)
/** Server-side slack past `timeoutMs` before a renderer whose own timer never fired is abandoned. */
const INVOKE_TIMEOUT_GRACE_MS = 1_000
const WEBMCP_INTROSPECTION = {
  requirements: { transportCapabilities: ['supportsRendererEval'] },
} as const

const surfaceIdField = {
  surfaceId: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe(
      'Optional guard asserting which surface is currently active. Fails with webmcp.SURFACE_NOT_ACTIVE without mutating global surface selection when it does not match.',
    ),
}

const listInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe('Case-insensitive substring of the tool name, to narrow a truncated list.'),
  ...surfaceIdField,
  ...sessionIdField,
})

const invokeInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Exact name of the WebMCP tool registered on the active surface.'),
  args: z
    .record(z.string(), z.unknown())
    .default({})
    .describe('JSON object arguments validated server-side against the tool inputSchema.'),
  timeoutMs: z
    .number()
    .int()
    .min(MIN_INVOKE_TIMEOUT_MS)
    .max(MAX_INVOKE_TIMEOUT_MS)
    .default(DEFAULT_INVOKE_TIMEOUT_MS)
    .describe(
      `Renderer invocation timeout in milliseconds (${MIN_INVOKE_TIMEOUT_MS}..${MAX_INVOKE_TIMEOUT_MS}). Default ${DEFAULT_INVOKE_TIMEOUT_MS}.`,
    ),
  ...surfaceIdField,
  ...sessionIdField,
})

const expectToolInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Exact name of the WebMCP tool to assert on the active surface.'),
  exists: z
    .boolean()
    .default(true)
    .describe('Whether the tool is expected to be registered. Default true.'),
  requiredArgs: z
    .array(z.string().min(1))
    .max(100)
    .optional()
    .describe('Argument names expected inside inputSchema.required.'),
  expectedProperties: z
    .array(z.string().min(1))
    .max(100)
    .optional()
    .describe('Property names expected inside inputSchema.properties.'),
  readOnlyHint: z
    .boolean()
    .optional()
    .describe('Expected value of annotations.readOnlyHint (omitted annotations count as false).'),
  ...surfaceIdField,
  ...sessionIdField,
})

interface ActiveWebMcpContext {
  readonly session: TransportSession
  readonly sessionId: string
  readonly surfaceId?: string
  /** The transport enforces `surfaceId` itself (`supportsPinnedEvaluate`). */
  readonly pinned?: boolean
}

interface CallMeta {
  readonly startedAt: number
  readonly now: () => number
  readonly session_id?: string
}

function unavailableError(rawReason: unknown, rawMessage: unknown, meta: CallMeta): ToolResult {
  const message = boundOptionalText(rawMessage, MAX_TEXT_CHARS)
  const reason = rawReason === 'security_error' ? 'security_error' : 'not_exposed'
  if (reason === 'security_error') {
    return makePluginError('webmcp.UNAVAILABLE', {
      ...meta,
      message:
        `document.modelContext threw SecurityError on the active surface (${message ?? 'document.domain enabled'}). ` +
        'Serve the page over a secure origin (http://127.0.0.1, http://localhost, or https://) instead of file://.',
      details: { reason, ...(message !== undefined ? { cause: message } : {}) },
    })
  }
  return makePluginError('webmcp.UNAVAILABLE', {
    ...meta,
    message:
      'WebMCP is not exposed on the active surface (document.modelContext.getTools is unavailable). ' +
      'Launch Electron 45+ (Chromium 156+) with --enable-blink-features=WebMCP on a secure origin.',
    details: { reason },
  })
}

function surfaceNotActiveError(requested: string, active: string, meta: CallMeta): ToolResult {
  return makePluginError('webmcp.SURFACE_NOT_ACTIVE', {
    ...meta,
    message: `Surface ${JSON.stringify(requested)} is not the active surface (active: ${JSON.stringify(active)}). Switch surfaces explicitly first.`,
    details: { requested_surface_id: requested, active_surface_id: active },
    next_actions: ['electron_surfaces_list', 'electron_switch_surface'],
  })
}

function invocationTimeoutError(name: string, timeoutMs: number, meta: CallMeta): ToolResult {
  return makePluginError('webmcp.INVOCATION_TIMEOUT', {
    ...meta,
    message: `WebMCP tool ${JSON.stringify(name)} timed out after ${timeoutMs}ms. Side effects may already have occurred; inspect application state before retrying.`,
    details: { tool: name, timeout_ms: timeoutMs, outcome: 'unknown' },
  })
}

function ambiguousError(
  name: string,
  candidates: readonly WebMcpToolCandidate[],
  meta: CallMeta,
): ToolResult {
  return makePluginError('webmcp.TOOL_AMBIGUOUS', {
    ...meta,
    message:
      `Multiple WebMCP tools named ${JSON.stringify(name)} are registered by the active document, or by several of its child frames while the document registers none. ` +
      'Switch to the frame that owns the intended tool with electron_surfaces_list and electron_switch_surface, or remove the duplicate registration.',
    details: { name, candidates },
    next_actions: ['electron_surfaces_list', 'electron_switch_surface'],
  })
}

const SCAN_CAP_NOTE = `Only the first ${MAX_SCANNED_TOOLS} tool registrations on the page were read.`

/** One match on a capped scan: an unread registration could carry the same name. */
function unconfirmedMatchError(
  name: string,
  candidates: readonly WebMcpToolCandidate[],
  meta: CallMeta,
): ToolResult {
  return makePluginError('webmcp.TOOL_AMBIGUOUS', {
    ...meta,
    message: `Cannot confirm WebMCP tool ${JSON.stringify(name)} is unique. ${SCAN_CAP_NOTE}`,
    hint: `Reduce the page's WebMCP registrations to ${MAX_SCANNED_TOOLS} or fewer, then retry.`,
    details: { name, candidates, scan_truncated: true },
    next_actions: ['webmcp_list'],
  })
}

type ListedTools = Extract<WebMcpListRendererResult, { readonly kind: 'ok' }>

/** Count of tools hidden on a child-frame surface because their owner could not be read. */
function positiveCount(count: unknown): number {
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0
}

function unownedExcluded(listed: ListedTools): number {
  return positiveCount(listed.unowned_excluded)
}

function notFoundScope(listed: ListedTools): {
  readonly suffix: string
  readonly details: { readonly unowned_excluded?: number; readonly scan_truncated?: true }
} {
  const excluded = unownedExcluded(listed)
  const capped = listed.scan_truncated === true
  const unownedNote = ` ${excluded} tool(s) whose owning frame could not be read were excluded on this child-frame surface; switch to the top-level surface to reach them.`
  return {
    suffix: `${excluded > 0 ? unownedNote : ''}${capped ? ` ${SCAN_CAP_NOTE}` : ''}`,
    details: {
      ...(excluded > 0 ? { unowned_excluded: excluded } : {}),
      ...(capped ? { scan_truncated: true } : {}),
    },
  }
}

/** Same-named tools from child frames that the active document's own tool took precedence over. */
function shadowedFields(listed: ListedTools): {
  readonly shadowed_tools?: readonly WebMcpToolCandidate[]
} {
  const shadowed = listed.selection?.shadowed
  if (!Array.isArray(shadowed) || shadowed.length === 0) return {}
  return { shadowed_tools: toCandidates(shadowed) }
}

function toCandidates(tools: readonly unknown[]): readonly WebMcpToolCandidate[] {
  return tools
    .slice(0, 20)
    .map(boundToolDescriptor)
    .map((tool) => ({
      name: tool.name,
      ...(tool.origin !== undefined ? { origin: tool.origin } : {}),
      frame_url: tool.frame_url,
    }))
}

function readSchemaContract(schema: unknown): {
  readonly required: readonly string[]
  readonly properties: readonly string[]
} {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    return { required: [], properties: [] }
  }
  const record = schema as Record<string, unknown>
  const required = Array.isArray(record['required'])
    ? record['required'].filter((item): item is string => typeof item === 'string')
    : []
  const rawProps = record['properties']
  const properties =
    typeof rawProps === 'object' && rawProps !== null && !Array.isArray(rawProps)
      ? Object.keys(rawProps as Record<string, unknown>)
      : []
  return { required, properties }
}

/** Run renderer bodies only on the surface the call resolved, never one switched to meanwhile. */
function pinnedTo(resolved: ActiveWebMcpContext): EvaluateOptions | undefined {
  return resolved.surfaceId === undefined || resolved.pinned !== true
    ? undefined
    : { expectedSurfaceId: resolved.surfaceId }
}

/** Without a transport-enforced pin, re-read the selection right before evaluating. */
async function surfaceDrift(
  resolved: ActiveWebMcpContext,
  meta: CallMeta,
): Promise<ToolResult | undefined> {
  if (resolved.surfaceId === undefined || resolved.pinned === true) return undefined
  const current = await resolved.session.activeSurface()
  return current.id === resolved.surfaceId
    ? undefined
    : surfaceNotActiveError(resolved.surfaceId, current.id, meta)
}

/** Transport refusals raised while resolving the target, before any page code runs. */
const SURFACE_REFUSALS = new Set(['SURFACE_CLOSED', 'SURFACE_NOT_FOUND', 'SURFACE_UNSUPPORTED'])

function isSurfaceRefusal(err: unknown): boolean {
  return err instanceof Error && SURFACE_REFUSALS.has(String((err as { code?: unknown }).code))
}

/** Map the transport's pinned-surface refusal to the plugin's own error; other errors pass. */
function surfaceMovedError(
  err: unknown,
  resolved: ActiveWebMcpContext,
  meta: CallMeta,
): ToolResult | undefined {
  if (resolved.surfaceId === undefined || !(err instanceof Error)) return undefined
  const { code, details } = err as { code?: unknown; details?: Record<string, unknown> }
  if (code !== 'SURFACE_NOT_ACTIVE') return undefined
  const active = details?.['activeSurfaceId']
  return surfaceNotActiveError(
    resolved.surfaceId,
    typeof active === 'string' ? active : 'unknown',
    meta,
  )
}

async function evaluateOnSurface<T>(
  resolved: ActiveWebMcpContext,
  body: string,
  arg: unknown,
  meta: CallMeta,
): Promise<{ readonly value: T } | { readonly error: ToolResult }> {
  const drift = await surfaceDrift(resolved, meta)
  if (drift !== undefined) return { error: drift }
  try {
    return { value: await resolved.session.evaluate<T>('renderer', body, arg, pinnedTo(resolved)) }
  } catch (err) {
    const moved = surfaceMovedError(err, resolved, meta)
    if (moved !== undefined) return { error: moved }
    throw err
  }
}

/** Create an isolated WebMCP plugin instance for one Stagewright server. */
export function createWebMcpPlugin(): StagewrightPlugin {
  async function resolveActiveContext(
    ctx: ToolContext,
    args: { readonly sessionId?: string | undefined; readonly surfaceId?: string | undefined },
    meta: CallMeta,
  ): Promise<ActiveWebMcpContext | { readonly error: ToolResult }> {
    const managed = ctx.sessions.resolve(args.sessionId)
    const sessionMeta: CallMeta = { ...meta, session_id: managed.id }
    const evalCap = requireTransportCapability(
      managed.transport.capabilities,
      'supportsRendererEval',
      () =>
        makePluginError('webmcp.UNSUPPORTED', {
          ...sessionMeta,
          message: 'This session transport does not support renderer evaluation for WebMCP.',
        }),
    )
    if (!evalCap.supported) return { error: evalCap.fallback }
    const pinned = managed.transport.capabilities.supportsPinnedEvaluate === true

    if (args.surfaceId !== undefined) {
      const surfaceCap = requireTransportCapability(
        managed.transport.capabilities,
        'supportsSurfaceTargeting',
        () =>
          makePluginError('webmcp.UNSUPPORTED', {
            ...sessionMeta,
            message:
              'This session transport does not support surface targeting; omit surfaceId or use a Playwright session.',
          }),
      )
      if (!surfaceCap.supported) return { error: surfaceCap.fallback }
      const active = await managed.session.activeSurface()
      if (active.id !== args.surfaceId) {
        return { error: surfaceNotActiveError(args.surfaceId, active.id, sessionMeta) }
      }
      return { session: managed.session, sessionId: managed.id, surfaceId: active.id, pinned }
    }

    if (managed.transport.capabilities.supportsSurfaceTargeting) {
      const active = await managed.session.activeSurface()
      return { session: managed.session, sessionId: managed.id, surfaceId: active.id, pinned }
    }
    return { session: managed.session, sessionId: managed.id }
  }

  const listTool: AnyToolDefinition = defineTool({
    name: 'list',
    title: 'List page-registered WebMCP tools',
    description: [
      '[Experimental] List page-registered WebMCP tools exposed via document.modelContext on the active renderer surface.',
      'Requires Electron 45+ (Chromium 156+) launched with --enable-blink-features=WebMCP on a secure origin (not file://).',
      `Returns at most ${MAX_TOOLS} tools and ${MAX_LIST_RESPONSE_BYTES / 1024} KiB of bounded tool metadata tagged trust: "untrusted_app_content"; past either cap it reports truncated, omitted, and a next_actions hint to narrow with query.`,
      'Errors: webmcp.UNAVAILABLE, webmcp.UNSUPPORTED, webmcp.SURFACE_NOT_ACTIVE, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: listInputSchema,
    operationType: 'query',
    handler: async (args, ctx) => {
      const baseMeta: CallMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const resolved = await resolveActiveContext(ctx, args, baseMeta)
      if ('error' in resolved) return resolved.error
      const meta: CallMeta = { ...baseMeta, session_id: resolved.sessionId }
      ctx.signal?.throwIfAborted()

      const evaluated = await evaluateOnSurface<WebMcpListRendererResult>(
        resolved,
        buildListToolsBody(),
        args.query === undefined ? {} : { query: args.query },
        meta,
      )
      if ('error' in evaluated) return evaluated.error
      const listed = evaluated.value
      if (listed.kind === 'unavailable') {
        return unavailableError(listed.reason, listed.message, meta)
      }
      const capped = capListedTools(boundListedTools(listed.tools))
      const count = Math.max(positiveCount(listed.total), listed.tools.length)
      const omitted = count - capped.length
      const scanTruncated = listed.scan_truncated === true
      return makeSuccess(
        {
          experimental: true,
          webmcp_available: true,
          api_surface: 'document.modelContext',
          ...(resolved.surfaceId !== undefined ? { surface_id: resolved.surfaceId } : {}),
          trust: 'untrusted_app_content',
          untrusted_content_warning: UNTRUSTED_CONTENT_WARNING,
          count,
          truncated: omitted > 0 || scanTruncated,
          ...(scanTruncated ? { scan_truncated: true } : {}),
          ...(omitted > 0
            ? { omitted, next_actions: ['webmcp_list({ query: "<part of a tool name>" })'] }
            : {}),
          tools: capped,
          ...(unownedExcluded(listed) > 0 ? { unowned_excluded: unownedExcluded(listed) } : {}),
        },
        meta,
      )
    },
  })

  const invokeTool: AnyToolDefinition = defineTool({
    name: 'invoke',
    title: 'Validate and invoke a page-registered WebMCP tool',
    description: [
      '[Experimental] Validate args server-side against the live inputSchema and invoke one page-registered WebMCP tool on the active renderer surface.',
      'Always classified as a mutating command regardless of page-declared readOnlyHint; fails closed on duplicate names across same-origin iframes (use electron_switch_surface), schema drift, or timeout.',
      'Errors: webmcp.UNAVAILABLE, webmcp.UNSUPPORTED, webmcp.SURFACE_NOT_ACTIVE, webmcp.TOOL_NOT_FOUND, webmcp.TOOL_AMBIGUOUS, webmcp.TOOL_CHANGED, webmcp.INVALID_SCHEMA, webmcp.INVALID_ARGS, webmcp.INVOCATION_TIMEOUT, webmcp.INVOCATION_FAILED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: invokeInputSchema,
    operationType: 'command',
    handler: async (args, ctx) => {
      const baseMeta: CallMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const resolved = await resolveActiveContext(ctx, args, baseMeta)
      if ('error' in resolved) return resolved.error
      const meta: CallMeta = { ...baseMeta, session_id: resolved.sessionId }
      ctx.signal?.throwIfAborted()

      // Step 1: Resolve exact tool by name (before any 200-tool cap) and fetch canonical schema for TOCTOU check.
      const looked = await evaluateOnSurface<WebMcpListRendererResult>(
        resolved,
        buildListToolsBody(),
        { nameFilter: args.name, includeCanonicalSchema: true },
        meta,
      )
      if ('error' in looked) return looked.error
      const lookup = looked.value
      if (lookup.kind === 'unavailable') {
        return unavailableError(lookup.reason, lookup.message, meta)
      }
      const targetTool = lookup.tools[0]
      if (lookup.total === 0 || targetTool === undefined) {
        const scope = notFoundScope(lookup)
        return makePluginError('webmcp.TOOL_NOT_FOUND', {
          ...meta,
          message: `No WebMCP tool named ${JSON.stringify(args.name)} is registered on the active surface.${scope.suffix}`,
          details: { name: args.name, ...scope.details },
          next_actions: ['webmcp_list'],
        })
      }
      if (lookup.total > 1 || lookup.tools.length > 1) {
        return ambiguousError(args.name, toCandidates(lookup.tools), meta)
      }
      if (lookup.scan_truncated === true) {
        return unconfirmedMatchError(args.name, toCandidates(lookup.tools), meta)
      }
      const expectedSchemaJson = lookup.canonicalSchemas?.[0] ?? null

      // Step 2: Validate args server-side against hardened Ajv before executing page code.
      const validation = validateToolArgs(targetTool.inputSchema, args.args)
      if (!validation.ok) {
        if (validation.kind === 'invalid_schema') {
          return makePluginError('webmcp.INVALID_SCHEMA', {
            ...meta,
            message: validation.message,
            details: { tool: args.name },
          })
        }
        return makePluginError('webmcp.INVALID_ARGS', {
          ...meta,
          message: validation.message,
          details: { tool: args.name, issues: validation.issues },
        })
      }

      ctx.signal?.throwIfAborted()

      // Step 3: Execute live tool in renderer with TOCTOU guard and bounded local timeout.
      // The Node-side timer backs up the renderer's, which a page or fake clock can stall.
      const drift = await surfaceDrift(resolved, meta)
      if (drift !== undefined) return drift
      const evaluation = resolved.session.evaluate<WebMcpInvokeRendererResult>(
        'renderer',
        buildInvokeToolBody(),
        {
          name: args.name,
          args: args.args,
          expectedSchemaJson,
          expectedPrimary: lookup.selection?.primary ?? true,
          timeoutMs: args.timeoutMs,
        },
        { ...pinnedTo(resolved), realTimers: true },
      )
      evaluation.catch(() => {})
      let backstopTimer: ReturnType<typeof setTimeout> | undefined
      const backstop = new Promise<{ readonly kind: 'server_timeout' }>((resolve) => {
        backstopTimer = setTimeout(
          () => resolve({ kind: 'server_timeout' }),
          args.timeoutMs + INVOKE_TIMEOUT_GRACE_MS,
        )
      })
      let invoked: WebMcpInvokeRendererResult | { readonly kind: 'server_timeout' }
      try {
        invoked = await Promise.race([evaluation, backstop])
      } catch (err) {
        if (ctx.signal?.aborted) throw err
        const moved = surfaceMovedError(err, resolved, meta)
        if (moved !== undefined) return moved
        // Nothing ran, so the registry error says more than an unknown outcome would.
        if (isSurfaceRefusal(err)) throw err
        const message = err instanceof Error ? err.message : String(err)
        return makePluginError('webmcp.INVOCATION_FAILED', {
          ...meta,
          message: `Renderer context failed during WebMCP invocation of ${JSON.stringify(args.name)}: ${message.slice(0, 300)}`,
          details: {
            tool: args.name,
            outcome: 'unknown',
            reason: 'context_destroyed',
          },
        })
      } finally {
        clearTimeout(backstopTimer)
      }

      if (invoked.kind === 'server_timeout') {
        return invocationTimeoutError(args.name, args.timeoutMs, meta)
      }
      if (invoked.kind === 'unavailable') {
        return unavailableError(invoked.reason, invoked.message, meta)
      }
      if (invoked.kind === 'not_found') {
        return makePluginError('webmcp.TOOL_NOT_FOUND', {
          ...meta,
          message:
            invoked.scan_truncated === true
              ? `WebMCP tool ${JSON.stringify(args.name)} was not found again before invocation. ${SCAN_CAP_NOTE}`
              : `WebMCP tool ${JSON.stringify(args.name)} was unregistered before invocation.`,
          details: {
            name: args.name,
            ...(invoked.scan_truncated === true ? { scan_truncated: true } : {}),
          },
          next_actions: ['webmcp_list'],
        })
      }
      if (invoked.kind === 'ambiguous') {
        const candidates = toCandidates(invoked.candidates)
        return invoked.scan_truncated === true && candidates.length === 1
          ? unconfirmedMatchError(args.name, candidates, meta)
          : ambiguousError(args.name, candidates, meta)
      }
      if (invoked.kind === 'tool_changed') {
        return makePluginError('webmcp.TOOL_CHANGED', {
          ...meta,
          message: `WebMCP tool ${JSON.stringify(args.name)} changed its inputSchema between validation and invocation; execution was aborted.`,
          details: { name: args.name },
          next_actions: ['webmcp_list'],
        })
      }
      if (invoked.kind === 'timeout') {
        return invocationTimeoutError(args.name, args.timeoutMs, meta)
      }
      if (invoked.kind === 'invocation_failed') {
        const message = boundOptionalText(invoked.message, MAX_TEXT_CHARS) ?? ''
        const errorName = boundOptionalText(invoked.errorName, MAX_TEXT_CHARS)
        return makePluginError('webmcp.INVOCATION_FAILED', {
          ...meta,
          message: `WebMCP tool ${JSON.stringify(args.name)} failed: ${message}`,
          details: {
            tool: args.name,
            ...(errorName !== undefined ? { error_name: errorName } : {}),
          },
        })
      }

      const bounded = boundInvokeResult(invoked.result, invoked.truncated)
      return makeSuccess(
        {
          experimental: true,
          ...(resolved.surfaceId !== undefined ? { surface_id: resolved.surfaceId } : {}),
          tool: args.name,
          trust: 'untrusted_app_content',
          enforced_operation_type: 'command',
          declared_annotations: boundToolDescriptor(targetTool).annotations,
          ...shadowedFields(lookup),
          result: bounded.result,
          truncated: bounded.truncated,
        },
        meta,
      )
    },
  })

  const expectTool: AnyToolDefinition = defineTool({
    name: 'expect_tool',
    title: 'Assert a page-registered WebMCP tool contract',
    description: [
      '[Experimental] Assert whether a WebMCP tool is registered on the active renderer surface and optionally check its requiredArgs, expectedProperties, and declared readOnlyHint.',
      'Errors: webmcp.UNAVAILABLE, webmcp.UNSUPPORTED, webmcp.SURFACE_NOT_ACTIVE, webmcp.TOOL_AMBIGUOUS, webmcp.EXPECTATION_FAILED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: expectToolInputSchema,
    operationType: 'query',
    handler: async (args, ctx) => {
      const baseMeta: CallMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const resolved = await resolveActiveContext(ctx, args, baseMeta)
      if ('error' in resolved) return resolved.error
      const meta: CallMeta = { ...baseMeta, session_id: resolved.sessionId }
      ctx.signal?.throwIfAborted()

      const looked = await evaluateOnSurface<WebMcpListRendererResult>(
        resolved,
        buildListToolsBody(),
        { nameFilter: args.name },
        meta,
      )
      if ('error' in looked) return looked.error
      const lookup = looked.value
      if (lookup.kind === 'unavailable') {
        return unavailableError(lookup.reason, lookup.message, meta)
      }

      if (!args.exists) {
        // An excluded registration with this name means absence cannot be confirmed here.
        const hiddenMatches = positiveCount(lookup.unowned_name_matches)
        if (lookup.total === 0 && hiddenMatches > 0) {
          return makePluginError('webmcp.EXPECTATION_FAILED', {
            ...meta,
            message: `Cannot confirm WebMCP tool ${JSON.stringify(args.name)} is absent: ${hiddenMatches} registration(s) with that name were excluded because their owning frame could not be read. Check from the top-level surface.`,
            details: {
              expected: { name: args.name, exists: false },
              actual: { exists: 'unknown', unowned_name_matches: hiddenMatches },
              mismatches: [
                `Tool ${JSON.stringify(args.name)} may be registered by an unreadable frame.`,
              ],
            },
            next_actions: ['electron_surfaces_list', 'electron_switch_surface'],
          })
        }
        if (lookup.total === 0 && lookup.scan_truncated === true) {
          return makePluginError('webmcp.EXPECTATION_FAILED', {
            ...meta,
            message: `Cannot confirm WebMCP tool ${JSON.stringify(args.name)} is absent. ${SCAN_CAP_NOTE}`,
            details: {
              expected: { name: args.name, exists: false },
              actual: { exists: 'unknown', scan_truncated: true },
              mismatches: [
                `Tool ${JSON.stringify(args.name)} may be among the registrations that were not read.`,
              ],
            },
          })
        }
        if (lookup.total === 0) {
          return makeSuccess(
            {
              experimental: true,
              matched: true,
              ...(resolved.surfaceId !== undefined ? { surface_id: resolved.surfaceId } : {}),
              name: args.name,
              exists: false,
              ...notFoundScope(lookup).details,
            },
            meta,
          )
        }
        const count = Math.max(positiveCount(lookup.total), lookup.tools.length)
        return makePluginError('webmcp.EXPECTATION_FAILED', {
          ...meta,
          message: `Expected WebMCP tool ${JSON.stringify(args.name)} not to exist, but found ${count} registration(s).`,
          details: {
            expected: { name: args.name, exists: false },
            actual: { exists: true, count },
            mismatches: [`Tool ${JSON.stringify(args.name)} is registered.`],
          },
        })
      }

      const rawTool = lookup.tools[0]
      if (lookup.total === 0 || rawTool === undefined) {
        const scope = notFoundScope(lookup)
        const capped = lookup.scan_truncated === true
        const hidden = positiveCount(lookup.unowned_name_matches) > 0
        return makePluginError('webmcp.EXPECTATION_FAILED', {
          ...meta,
          message: `Expected WebMCP tool ${JSON.stringify(args.name)} to be registered, but it was not found.${scope.suffix}`,
          details: {
            expected: { name: args.name, exists: true },
            actual: { exists: capped || hidden ? 'unknown' : false, ...scope.details },
            mismatches: [
              hidden
                ? `Tool ${JSON.stringify(args.name)} may be registered by an unreadable frame.`
                : capped
                  ? `Tool ${JSON.stringify(args.name)} may be among the registrations that were not read.`
                  : `Tool ${JSON.stringify(args.name)} is not registered.`,
            ],
          },
          next_actions: ['webmcp_list'],
        })
      }

      if (lookup.total > 1 || lookup.tools.length > 1) {
        return ambiguousError(args.name, toCandidates(lookup.tools), meta)
      }
      if (lookup.scan_truncated === true) {
        return unconfirmedMatchError(args.name, toCandidates(lookup.tools), meta)
      }

      const tool = boundToolDescriptor(rawTool)
      const contract = readSchemaContract(tool.inputSchema)
      const actualReadOnly = tool.annotations.readOnlyHint === true
      const mismatches: string[] = []

      if (args.requiredArgs !== undefined) {
        const missingRequired = args.requiredArgs.filter((req) => !contract.required.includes(req))
        if (missingRequired.length > 0) {
          mismatches.push(`Missing requiredArgs: ${missingRequired.join(', ')}`)
        }
      }
      if (args.expectedProperties !== undefined) {
        const missingProps = args.expectedProperties.filter(
          (prop) => !contract.properties.includes(prop),
        )
        if (missingProps.length > 0) {
          mismatches.push(`Missing expectedProperties: ${missingProps.join(', ')}`)
        }
      }
      if (args.readOnlyHint !== undefined && actualReadOnly !== args.readOnlyHint) {
        mismatches.push(
          `Expected readOnlyHint=${String(args.readOnlyHint)}, got ${String(actualReadOnly)}`,
        )
      }

      if (mismatches.length > 0) {
        return makePluginError('webmcp.EXPECTATION_FAILED', {
          ...meta,
          message: `WebMCP tool ${JSON.stringify(args.name)} did not match expected contract: ${mismatches.join('; ')}`,
          details: {
            expected: {
              name: args.name,
              exists: true,
              ...(args.requiredArgs !== undefined ? { requiredArgs: args.requiredArgs } : {}),
              ...(args.expectedProperties !== undefined
                ? { expectedProperties: args.expectedProperties }
                : {}),
              ...(args.readOnlyHint !== undefined ? { readOnlyHint: args.readOnlyHint } : {}),
            },
            actual: {
              exists: true,
              requiredArgs: contract.required,
              properties: contract.properties,
              readOnlyHint: actualReadOnly,
            },
            mismatches,
          },
        })
      }

      return makeSuccess(
        {
          experimental: true,
          matched: true,
          ...(resolved.surfaceId !== undefined ? { surface_id: resolved.surfaceId } : {}),
          trust: 'untrusted_app_content',
          tool,
          ...shadowedFields(lookup),
        },
        meta,
      )
    },
  })

  return {
    name: WEBMCP_NAMESPACE,
    version: WEBMCP_PLUGIN_VERSION,
    coreVersionRange: '*',
    introspection: WEBMCP_INTROSPECTION,
    errorCodes: {
      UNAVAILABLE: {
        http: 409,
        retryable: false,
        hint: 'Launch Electron 45+ (Chromium 156+) with --enable-blink-features=WebMCP and serve the page over a secure origin (http://127.0.0.1, http://localhost, or https://).',
      },
      UNSUPPORTED: {
        http: 409,
        retryable: false,
        hint: 'Use a session transport that supports renderer evaluation (and surface targeting when passing surfaceId).',
      },
      SURFACE_NOT_ACTIVE: {
        http: 409,
        retryable: false,
        hint: 'Call electron_surfaces_list and electron_switch_surface to select the target surface before calling WebMCP tools.',
      },
      TOOL_NOT_FOUND: {
        http: 404,
        retryable: false,
        hint: 'Call webmcp_list to inspect currently registered tools on the active surface.',
      },
      TOOL_AMBIGUOUS: {
        http: 409,
        retryable: false,
        hint: 'Two tools share this name and owner, or several child frames register it while the active document does not. Use electron_surfaces_list and electron_switch_surface to target the owning frame, or remove the duplicate registration.',
      },
      TOOL_CHANGED: {
        http: 409,
        retryable: false,
        hint: 'The tool schema changed between inspection and invocation. Re-read with webmcp_list and re-validate arguments before retrying.',
      },
      INVALID_SCHEMA: {
        http: 422,
        retryable: false,
        hint: 'The page published an invalid, oversized, cyclic, or unsafe inputSchema (such as patternProperties or external $ref). Fix the page schema before invoking.',
      },
      INVALID_ARGS: {
        http: 400,
        retryable: false,
        hint: 'Fix the args object to satisfy the tool inputSchema returned by webmcp_list and retry.',
      },
      INVOCATION_TIMEOUT: {
        http: 504,
        retryable: false,
        hint: 'The page handler timed out; side effects may have occurred. Inspect app state before deciding whether to retry.',
      },
      INVOCATION_FAILED: {
        http: 500,
        retryable: false,
        hint: 'Inspect the page handler error or renderer logs; the invocation threw, returned a non-serializable value, or lost its renderer context.',
      },
      EXPECTATION_FAILED: {
        http: 422,
        retryable: false,
        hint: 'Inspect details.mismatches or call webmcp_list to see the tool contract actually registered on the active surface.',
      },
    },
    tools: [listTool, invokeTool, expectTool],
  }
}

/** API 1.2 descriptor; the loader creates a fresh plugin instance for every server. */
export const webmcpPlugin: StagewrightPlugin = {
  name: WEBMCP_NAMESPACE,
  version: WEBMCP_PLUGIN_VERSION,
  coreVersionRange: '*',
  get tools() {
    return createWebMcpPlugin().tools ?? []
  },
  get errorCodes() {
    return createWebMcpPlugin().errorCodes ?? {}
  },
  introspection: WEBMCP_INTROSPECTION,
  createInstance: createWebMcpPlugin,
}

export default webmcpPlugin
