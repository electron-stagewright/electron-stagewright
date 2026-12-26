/**
 * `@electron-stagewright/plugin-network` — capture an Electron app's renderer request/response
 * traffic by URL for agent-driven testing (ADR-016, built on the ADR-004 plugin contract). The
 * agent's other tools see the DOM; this one sees the network calls the app makes underneath — which
 * endpoints, what status, how long — so a flow can be debugged or a call asserted.
 *
 * Unlike the IPC plugin, the tools ride dedicated TRANSPORT SEAMS (the capture seam
 * `startNetworkCapture` / `networkEvents` / `stopNetworkCapture`, and the stub seam `stubNetwork` /
 * `clearNetworkStubs`), NOT main-process eval: protocol-level network is invisible to eval and is not
 * arbitrary JS, so this plugin is NOT `--allow-eval` gated. It IS gated on the transport's
 * `canIntercept` capability (`network.UNSUPPORTED` otherwise) and bounded to explicit URL allowlists —
 * there is no capture-/stub-everything. Tools (namespaced by the loader): `network_capture_start`,
 * `network_captured`, `network_capture_stop`, `network_stub`, `network_unstub`.
 *
 * SECURITY: captured headers can carry secrets (auth, cookies, tokens) — capture is opt-in,
 * `redactSecureDefaults` redacts `authorization` / `cookie` / `set-cookie` by default (`redactHeaders`
 * adds more), and request/response BODIES are NOT captured unless `captureBodies` opts in (then bounded
 * by a byte cap + a text-ish content-type gate, and droppable to size-only or `redactBodies`). Stubbing
 * MODIFIES what the app receives (fulfill/abort) and carries the same allowlist + capability gating.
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
  type NetworkEvent,
  type NetworkStub,
  type StagewrightPlugin,
  type ToolContext,
  type ToolResult,
  type TransportSession,
} from '@electron-stagewright/core'
import {
  createPluginConfigState,
  createSessionCleanup,
  requireTransportCapability,
  sessionIdField,
} from '@electron-stagewright/core/plugin-sdk'
import { z } from 'zod'

/** Plugin namespace — must match {@link networkPlugin.name}; the loader prefixes its tools with it. */
const NETWORK_NAMESPACE = 'network'
/** Plugin package version advertised by `electron_plugins`; read from package.json so it cannot drift. */
const NETWORK_PLUGIN_VERSION = readPackageVersion(import.meta.url)
const NETWORK_INTROSPECTION = {
  requirements: { transportCapabilities: ['canIntercept'] },
  config: { safeFields: ['redactHeaders', 'redactSecureDefaults', 'redactBodies'] },
} as const

/** Header names redacted by default when `redactSecureDefaults` is on (lower-cased). */
const SECURE_DEFAULT_REDACT = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-access-token',
  'x-amz-security-token',
  'x-goog-api-key',
] as const

/** Hard ceiling for a per-call `maxBodyBytes` (1 MiB) — an agent cannot request an unbounded body. */
const MAX_BODY_BYTES_CEILING = 1024 * 1024
const NETWORK_ABORT_REASONS = [
  'aborted',
  'accessdenied',
  'addressunreachable',
  'blockedbyclient',
  'blockedbyresponse',
  'connectionaborted',
  'connectionclosed',
  'connectionfailed',
  'connectionrefused',
  'connectionreset',
  'internetdisconnected',
  'namenotresolved',
  'timedout',
  'failed',
] as const

const configSchema = z.object({
  redactHeaders: z
    .array(z.string())
    .default([])
    .describe(
      'Extra request/response header names to redact (case-insensitive), beyond the secure defaults.',
    ),
  redactSecureDefaults: z
    .boolean()
    .default(true)
    .describe(
      'Redact common auth/cookie headers (authorization, proxy-authorization, cookie, set-cookie, x-api-key, x-auth-token, x-csrf-token, x-xsrf-token, x-access-token, x-amz-security-token, x-goog-api-key) by default; set false to capture them verbatim.',
    ),
  redactBodies: z
    .boolean()
    .default(false)
    .describe(
      'Replace captured request/response body content with "[redacted: N bytes]" (keeps the byte count, drops the content). Off by default.',
    ),
})

/** Resolved plugin configuration — the validated output of {@link configSchema}. */
type NetworkConfig = z.infer<typeof configSchema>

/** Defaults used until `setup` runs (mirror the schema defaults). */
const DEFAULT_CONFIG: NetworkConfig = {
  redactHeaders: [],
  redactSecureDefaults: true,
  redactBodies: false,
}

/**
 * One session's in-flight capture — the allowlist {@link captureStartTool} armed for it. Stored in
 * {@link captures} keyed by the session id, so each running app session captures independently; today
 * only the KEY (presence) gates the tools, but the armed filter is retained for diagnostics and future
 * capture-status surfaces (mirroring the IPC plugin's per-capture record).
 */
interface SessionCapture {
  readonly urls: readonly string[]
  readonly methods?: readonly string[]
  readonly captureBodies?: boolean | 'size'
  readonly maxBodyBytes?: number
  readonly bodyContentTypes?: readonly string[]
}

/** Replace the values of redacted headers with `[redacted]`, leaving the rest intact. */
function redactHeaderMap(
  headers: Record<string, string>,
  names: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [key, value] of Object.entries(headers)) {
    out[key] = names.has(key.toLowerCase()) ? '[redacted]' : value
  }
  return out
}

/**
 * Replace any captured body content with a size-only placeholder, keeping the reported byte count.
 * Body content can carry secrets and — unlike headers — is free-form, so this is an all-or-nothing
 * drop rather than a named-field redaction.
 */
function redactBodyFields(event: NetworkEvent): Pick<NetworkEvent, 'requestBody' | 'responseBody'> {
  const out: { requestBody?: string; responseBody?: string } = {}
  if (event.requestBody !== undefined) {
    out.requestBody = `[redacted: ${event.requestBodyBytes ?? Buffer.byteLength(event.requestBody)} bytes]`
  }
  if (event.responseBody !== undefined) {
    out.responseBody = `[redacted: ${event.responseBodyBytes ?? Buffer.byteLength(event.responseBody)} bytes]`
  }
  return out
}

/**
 * Redact request/response headers (and, when `redactBodies`, body content) on every event before it
 * reaches the agent. Body content is NOT value-redacted unless `redactBodies` is set — the capture
 * opt-in, the URL allowlist, the byte cap, and the content-type gate are the bound otherwise.
 */
export function redactEvents(
  events: readonly NetworkEvent[],
  names: ReadonlySet<string>,
  redactBodies = false,
): NetworkEvent[] {
  if (names.size === 0 && !redactBodies) return [...events]
  return events.map((event) => {
    const { requestHeaders, responseHeaders } = event
    return {
      ...event,
      ...(requestHeaders !== undefined
        ? { requestHeaders: redactHeaderMap(requestHeaders, names) }
        : {}),
      ...(responseHeaders !== undefined
        ? { responseHeaders: redactHeaderMap(responseHeaders, names) }
        : {}),
      ...(redactBodies ? redactBodyFields(event) : {}),
    }
  })
}

/** Build a fresh network plugin whose configuration and capture state belong to one server instance. */
export function createNetworkPlugin(): StagewrightPlugin {
  const config = createPluginConfigState(DEFAULT_CONFIG)
  const captures = new Map<string, SessionCapture>()
  const pendingStarts = new Set<string>()
  const sessionCleanup = createSessionCleanup(
    (sessionId) => {
      captures.delete(sessionId)
      pendingStarts.delete(sessionId)
    },
    () => {
      captures.clear()
      pendingStarts.clear()
      config.reset()
    },
  )

  /** The envelope meta a plugin tool threads into `makeSuccess` / `makePluginError`. */
  interface PluginMeta {
    readonly startedAt: number
    readonly now: () => number
  }

  /** The set of header names (lower-cased) to redact, given the active config. */
  function redactNameSet(): ReadonlySet<string> {
    const names = config.current.redactHeaders.map((name) => name.toLowerCase())
    if (config.current.redactSecureDefaults) names.push(...SECURE_DEFAULT_REDACT)
    return new Set(names)
  }

  /**
   * Resolve the session + assert its transport can intercept network traffic (the `canIntercept`
   * capability both capture and stubbing need). Returns the session, or the plugin-error envelope to
   * return instead. Unlike the IPC plugin, there is no eval gate — this is protocol-level interception,
   * not arbitrary JS.
   */
  function requireIntercept(
    ctx: ToolContext,
    sessionId: string | undefined,
    meta: PluginMeta,
  ): { session: TransportSession; sessionId: string } | { error: ToolResult } {
    // resolve throws a core StagewrightError (NOT_RUNNING / BAD_ARGUMENT) the dispatcher maps to an
    // envelope, so an unknown/absent/ambiguous session needs no handling here.
    const managed = ctx.sessions.resolve(sessionId)
    const capability = requireTransportCapability(
      managed.transport.capabilities,
      'canIntercept',
      () =>
        makePluginError('network.UNSUPPORTED', {
          ...meta,
          message:
            'This session’s transport cannot intercept network traffic; use a Playwright launch session or a CDP attach session.',
        }),
    )
    if (!capability.supported) {
      return {
        error: capability.fallback,
      }
    }
    return { session: managed.session, sessionId: managed.id }
  }

  /**
   * The ids of THIS server's sessions that currently have a capture, surfaced in error details so the
   * agent can retarget. Scoped to the caller's session manager: the `captures` registry is
   * process-global, so a co-resident second server's captures must not leak into this server's payloads.
   */
  function capturingIds(sessions: ToolContext['sessions']): string[] {
    return [...captures.keys()].filter((id) => sessions.has(id))
  }

  /**
   * The NOT_CAPTURING envelope for a request whose resolved session has no active capture. `details.capturing`
   * lists this server's capturing sessions so the agent can retarget; `hint` tails the message.
   */
  function notCapturing(
    sessionId: string,
    sessions: ToolContext['sessions'],
    meta: PluginMeta,
    hint: string,
  ): ToolResult {
    return makePluginError('network.NOT_CAPTURING', {
      ...meta,
      message: `No active network capture on session ${sessionId}; ${hint}`,
      details: { sessionId, capturing: capturingIds(sessions) },
    })
  }

  const captureStartTool: AnyToolDefinition = defineTool({
    name: 'capture_start',
    title: 'Start capturing network requests',
    description: [
      'Begin recording the renderer requests whose URL contains any entry in `urls` (an explicit',
      'allowlist — only matching requests are captured; there is no capture-everything). Optionally',
      'restrict to `methods` (e.g. ["GET","POST"], case-insensitive). Captures metadata + headers only by',
      'default; set `captureBodies` (true, or "size" for byte-length only) to also capture request/response',
      'bodies (text-ish content types only, capped by `maxBodyBytes`). Returns: { ok, capturing, urls,',
      'methods? }. Errors: network.UNSUPPORTED (transport cannot capture), network.ALREADY_CAPTURING (call',
      'network_capture_stop first), NOT_RUNNING (no session), BAD_ARGUMENT (empty urls, or a body knob',
      'without captureBodies).',
    ].join(' '),
    inputSchema: z
      .object({
        urls: z
          .array(z.string().min(1))
          .min(1)
          .describe('Allowlist of URL substrings to capture (required, at least one).'),
        methods: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Optional HTTP-method allowlist (case-insensitive); omit to capture every method.',
          ),
        captureBodies: z
          .union([z.boolean(), z.literal('size')])
          .optional()
          .describe(
            'Capture request/response bodies (default off — headers/metadata only). true records the ' +
              'decoded body text (capped by maxBodyBytes); "size" records only the byte length, not the ' +
              'content. Bodies are captured only for text-ish content types (see bodyContentTypes).',
          ),
        maxBodyBytes: z
          .number()
          .int()
          .positive()
          .max(MAX_BODY_BYTES_CEILING)
          .optional()
          .describe(
            'Max body BYTES exposed per request when captureBodies is on (default 65536, hard cap ' +
              '1048576). A larger body is truncated; its true byte length is still reported.',
          ),
        bodyContentTypes: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            'Override the content-type substrings eligible for body capture (default ' +
              'json/text/xml/form/javascript); a body is captured only when its content-type contains one.',
          ),
        ...sessionIdField,
      })
      // The body knobs are inert without captureBodies, so passing them alone is a silent no-op of a
      // privacy-relevant control — reject it (fail loud per the agent-native UX principles) rather than
      // capture nothing. The refine runs at dispatch (-> BAD_ARGUMENT); it is dropped from the generated
      // JSON-Schema manifest, like the stub tool's abort/fulfill refine.
      .refine(
        (v) =>
          v.captureBodies !== undefined ||
          (v.maxBodyBytes === undefined && v.bodyContentTypes === undefined),
        {
          message: 'maxBodyBytes and bodyContentTypes only apply when captureBodies is set.',
        },
      ),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      // Resolve the session first (this also enforces the capability gate), so ALREADY_CAPTURING is
      // judged per the resolved session rather than against a single global flag.
      const guard = requireIntercept(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      if (captures.has(guard.sessionId) || pendingStarts.has(guard.sessionId)) {
        return makePluginError('network.ALREADY_CAPTURING', {
          ...meta,
          message: `Already capturing on session ${guard.sessionId}; call network_capture_stop first.`,
          details: { sessionId: guard.sessionId, capturing: capturingIds(ctx.sessions) },
        })
      }
      const filter = {
        urls: args.urls,
        ...(args.methods !== undefined ? { methods: args.methods } : {}),
        ...(args.captureBodies !== undefined ? { captureBodies: args.captureBodies } : {}),
        ...(args.maxBodyBytes !== undefined ? { maxBodyBytes: args.maxBodyBytes } : {}),
        ...(args.bodyContentTypes !== undefined ? { bodyContentTypes: args.bodyContentTypes } : {}),
      }
      pendingStarts.add(guard.sessionId)
      try {
        await guard.session.startNetworkCapture(filter)
      } finally {
        pendingStarts.delete(guard.sessionId)
      }
      if (typeof ctx.sessions.has === 'function' && !ctx.sessions.has(guard.sessionId)) {
        await guard.session.stopNetworkCapture().catch(() => undefined)
        return makeError('NOT_RUNNING', {
          ...meta,
          message: `Session ${guard.sessionId} ended while starting network capture.`,
          details: { sessionId: guard.sessionId },
        })
      }
      captures.set(guard.sessionId, filter)
      return makeSuccess(
        {
          capturing: true,
          urls: filter.urls,
          ...(filter.methods !== undefined ? { methods: filter.methods } : {}),
        },
        meta,
      )
    },
  })

  const capturedTool: AnyToolDefinition = defineTool({
    name: 'captured',
    title: 'Read captured network requests',
    description: [
      'Return the network events captured since network_capture_start. Each event is { method, url,',
      'resourceType?, status?, ok?, requestHeaders?, responseHeaders?, failure?, durationMs?, timestamp,',
      'windowId? }, plus requestBody?/responseBody? (+ *BodyBytes?/*BodyTruncated?) when captureBodies was',
      'set; configured redact headers are stripped (and bodies when redactBodies is on). Pass clear:true to',
      'flush the buffer after reading. Returns: { ok, count, events, overflowed }. Errors:',
      'network.NOT_CAPTURING (call network_capture_start first), network.UNSUPPORTED, NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({
      clear: z.boolean().optional().describe('Flush the captured buffer after reading it.'),
      ...sessionIdField,
    }),
    operationType: 'query',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireIntercept(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      if (!captures.has(guard.sessionId)) {
        return notCapturing(
          guard.sessionId,
          ctx.sessions,
          meta,
          'call network_capture_start first.',
        )
      }
      const read = await guard.session.networkEvents(args.clear === true ? { clear: true } : {})
      const events = redactEvents(read.events, redactNameSet(), config.current.redactBodies)
      return makeSuccess({ count: events.length, events, overflowed: read.overflowed }, meta)
    },
  })

  const captureStopTool: AnyToolDefinition = defineTool({
    name: 'capture_stop',
    title: 'Stop capturing network requests',
    description: [
      'Stop the active network capture and clear its buffer. Returns: { ok, stopped, events } (events =',
      'how many were retained when it stopped). Errors: network.NOT_CAPTURING (nothing to stop),',
      'network.UNSUPPORTED, NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({ ...sessionIdField }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireIntercept(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      if (!captures.has(guard.sessionId)) {
        return notCapturing(guard.sessionId, ctx.sessions, meta, 'nothing to stop.')
      }
      // Read the retained count before stopping (stop clears the buffer).
      const read = await guard.session.networkEvents()
      await guard.session.stopNetworkCapture()
      captures.delete(guard.sessionId)
      return makeSuccess({ stopped: true, events: read.events.length }, meta)
    },
  })

  const stubTool: AnyToolDefinition = defineTool({
    name: 'stub',
    title: 'Stub or abort matching network requests',
    description: [
      'Intercept the renderer requests whose URL contains any entry in `urls` and FULFILL them with a',
      'canned response (status 100-599, headers/contentType/body, default 200) or ABORT them with a',
      'Playwright-compatible reason (a simulated network failure) — so the app can be driven through',
      'states a live backend will not reliably produce.',
      '`abort` is mutually exclusive with the fulfill fields. `times` expires the stub after N uses;',
      '`delayMs` simulates a slow endpoint. Multiple stubs may be active (first match wins); a stubbed',
      'request is still captured. Returns: { ok, stubbed, abort? }. Errors: network.UNSUPPORTED',
      '(transport cannot intercept), NOT_RUNNING, BAD_ARGUMENT (empty urls, or abort+fulfill together).',
    ].join(' '),
    inputSchema: z
      .object({
        urls: z
          .array(z.string().min(1))
          .min(1)
          .describe('Allowlist of URL substrings to stub (required, at least one).'),
        methods: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Optional HTTP-method allowlist (case-insensitive); omit to stub every method.',
          ),
        status: z
          .number()
          .int()
          .min(100)
          .max(599)
          .optional()
          .describe('Fulfill: HTTP status code (100-599, default 200).'),
        headers: z
          .record(z.string(), z.string())
          .optional()
          .describe('Fulfill: response headers as a name->value map.'),
        contentType: z.string().optional().describe('Fulfill: Content-Type shortcut.'),
        body: z.string().optional().describe('Fulfill: response body as a string.'),
        abort: z
          .enum(NETWORK_ABORT_REASONS)
          .optional()
          .describe(
            'Abort the request with this Playwright-compatible reason (e.g. "failed"). Mutually ' +
              'exclusive with the fulfill fields (status/headers/contentType/body) — pass one kind ' +
              'or the other, not both.',
          ),
        times: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'Apply at most this many times, then the stub expires and the request goes live.',
          ),
        delayMs: z
          .number()
          .int()
          .nonnegative()
          .max(60_000)
          .optional()
          .describe(
            'Delay before fulfilling/aborting, in ms (max 60000), to simulate a slow endpoint.',
          ),
        ...sessionIdField,
      })
      .refine(
        (v) =>
          v.abort === undefined ||
          (v.status === undefined &&
            v.headers === undefined &&
            v.contentType === undefined &&
            v.body === undefined),
        {
          message:
            'abort cannot be combined with a fulfill response (status/headers/contentType/body).',
        },
      ),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireIntercept(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const stub: NetworkStub = {
        urls: args.urls,
        ...(args.methods !== undefined ? { methods: args.methods } : {}),
        ...(args.times !== undefined ? { times: args.times } : {}),
        ...(args.delayMs !== undefined ? { delayMs: args.delayMs } : {}),
        ...(args.abort !== undefined
          ? { abort: args.abort }
          : {
              fulfill: {
                ...(args.status !== undefined ? { status: args.status } : {}),
                ...(args.headers !== undefined ? { headers: args.headers } : {}),
                ...(args.contentType !== undefined ? { contentType: args.contentType } : {}),
                ...(args.body !== undefined ? { body: args.body } : {}),
              },
            }),
      }
      await guard.session.stubNetwork(stub)
      return makeSuccess(
        { stubbed: args.urls, ...(args.abort !== undefined ? { abort: args.abort } : {}) },
        meta,
      )
    },
  })

  const unstubTool: AnyToolDefinition = defineTool({
    name: 'unstub',
    title: 'Remove network stubs',
    description: [
      'Remove network stubs and restore live traffic: every stub, or only those whose allowlist includes',
      '`url` (exact match) when given. Idempotent. Returns: { ok, unstubbed }. Errors:',
      'network.UNSUPPORTED, NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({
      url: z
        .string()
        .optional()
        .describe(
          'Clear only stubs whose urls allowlist includes this exact entry; omit to clear all.',
        ),
      ...sessionIdField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireIntercept(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      await guard.session.clearNetworkStubs(args.url)
      return makeSuccess({ unstubbed: args.url ?? 'all' }, meta)
    },
  })

  /**
   * The network plugin. Load with `--plugin @electron-stagewright/plugin-network` (NO eval flag — it
   * does not run app JS) or `createServer({ plugins: [networkPlugin] })`. Configure via
   * `pluginConfigs.network` (`{ redactHeaders?, redactSecureDefaults?, redactBodies? }`).
   */
  return {
    name: NETWORK_NAMESPACE,
    version: NETWORK_PLUGIN_VERSION,
    coreVersionRange: '*',
    configSchema,
    introspection: NETWORK_INTROSPECTION,
    errorCodes: {
      UNSUPPORTED: {
        http: 409,
        retryable: false,
        hint: 'This transport cannot intercept network traffic; use a Playwright launch session or a CDP attach session.',
      },
      ALREADY_CAPTURING: {
        http: 409,
        retryable: false,
        hint: 'A network capture is already active on this session; call network_capture_stop first.',
      },
      NOT_CAPTURING: {
        http: 409,
        retryable: false,
        hint: 'No active network capture on this session; call network_capture_start first.',
      },
    },
    tools: [captureStartTool, capturedTool, captureStopTool, stubTool, unstubTool],
    setup: (raw, context) => {
      config.set(raw as NetworkConfig)
      sessionCleanup.setup(context)
    },
    teardown: async () => {
      // Forget every session's capture flag. The per-session ring buffer lives in the transport session,
      // and network stubs live on the same session; the server stops sessions before plugin teardown.
      sessionCleanup.teardown()
    },
  }
}

/** API 1.1 descriptor; the loader creates a fresh plugin instance for every server. */
export const networkPlugin: StagewrightPlugin = {
  name: NETWORK_NAMESPACE,
  version: NETWORK_PLUGIN_VERSION,
  coreVersionRange: '*',
  get tools() {
    return createNetworkPlugin().tools ?? []
  },
  get errorCodes() {
    return createNetworkPlugin().errorCodes ?? {}
  },
  get configSchema() {
    return configSchema
  },
  introspection: NETWORK_INTROSPECTION,
  createInstance: createNetworkPlugin,
}

export default networkPlugin
