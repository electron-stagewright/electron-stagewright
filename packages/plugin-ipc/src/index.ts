/**
 * `@electron-stagewright/plugin-ipc` — capture, invoke, and stub Electron IPC for agent-driven
 * testing (ADR-010, built on the ADR-004 plugin contract). The agent's other tools see the DOM;
 * this one sees the renderer↔main IPC traffic the DOM hides.
 *
 * It instruments the main process through the session transport's `evaluate('main', …)` seam (see
 * `instrument.ts`), wrapping `ipcMain.handle`, opt-in `ipcMain.on`, and opt-in `webContents.send` /
 * `sendToFrame` for the channels in an explicit allowlist. Tools (namespaced by the loader):
 * `ipc_capture_start`, `ipc_captured`, `ipc_capture_stop`, `ipc_invoke`, `ipc_stub`.
 *
 * SECURITY: capture / invoke / stub all run JS in the main process, so all three require the
 * main eval opt-in (`--allow-eval=main`, or bare `--allow-eval`) — the same main-process grant as
 * `electron_eval_main`. Capture and stub are additionally bounded to an explicit channel allowlist
 * (`ipc_capture_start` requires one; only those channels are wrapped/recorded/stubbable).
 * `ipc_invoke` is unrestricted by default and names its channel per call (the agent's explicit
 * choice), but operators can bound it with the `invokeAllow` config for defense-in-depth. Captured
 * payloads can include IPC arguments; the `redact` config drops named fields before they reach the
 * agent.
 *
 * @module
 */

import {
  defineTool,
  makeError,
  makePluginError,
  makeSuccess,
  readPackageVersion,
  withElapsedProgress,
  type AnyToolDefinition,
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
  type PluginSessionEndingEvent,
} from '@electron-stagewright/core/plugin-sdk'
import { z } from 'zod'

import { INSTRUMENT_BODY, filterEvents, redactEvents, type IpcEvent } from './instrument.js'
import {
  MAIN_STUB_ALLOWLIST,
  MAIN_STUB_BODY,
  isAllowedMainStubModule,
  isAllowedMainStubTarget,
  redactMainStubCalls,
  type MainStubCall,
} from './main-stub.js'

/** Plugin namespace — must match {@link ipcPlugin.name}; the loader prefixes its tools with it. */
const IPC_NAMESPACE = 'ipc'
/** Plugin package version advertised by `electron_plugins`; read from package.json so it cannot drift. */
const IPC_PLUGIN_VERSION = readPackageVersion(import.meta.url)
const IPC_INTROSPECTION = {
  requirements: {
    evalTargets: ['main'],
    transportCapabilities: ['supportsMainEval'],
  },
  config: { safeFields: ['redact', 'maxEvents', 'invokeAllow'] },
} as const

const configSchema = z.object({
  redact: z
    .array(z.string())
    .default([])
    .describe(
      'Argument property names to redact (replace with "[redacted]") from captured events.',
    ),
  maxEvents: z
    .number()
    .int()
    .positive()
    .default(1000)
    .describe('Max captured IPC events buffered per session; later calls are dropped.'),
  invokeAllow: z
    .array(z.string().min(1))
    .optional()
    .describe(
      'Optional allowlist of channels ipc_invoke may target. Omit for unrestricted invoke (the ' +
        'default); set to [] to block all invoke; set to a list to bound it. Independent of the ' +
        'capture/stub allowlist.',
    ),
})

/** Resolved plugin configuration — the validated output of {@link configSchema}. */
type IpcConfig = z.infer<typeof configSchema>

/** Defaults used until `setup` runs (mirror the schema defaults). */
const DEFAULT_CONFIG: IpcConfig = { redact: [], maxEvents: 1000 }

/**
 * One session's in-flight IPC capture — the allowlist {@link captureStartTool} installed for it.
 * Stored in {@link captures} keyed by the session id, so each running app session captures
 * independently; the channels are retained to authorise {@link stubTool}.
 */
interface SessionCapture {
  readonly channels: readonly string[]
  readonly session: TransportSession
  readonly owner: string
}

interface PendingInstall {
  readonly session: TransportSession
  readonly owner: string
  readonly promise: Promise<boolean>
  aborted: boolean
}

/** Per-session timeout (ms) for best-effort main-stub restoration during detach/stop/teardown. */
const MAIN_STUB_RESTORE_TIMEOUT_MS = 2_000

/** Wait for `promise` or `ms`, whichever comes first. */
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// Main stubs are owned by the (globally unique) transport session id, so one session never sees or
// restores another's stubs in a shared app process.
async function restoreMainStubsBounded(
  sessionId: string,
  session: TransportSession,
): Promise<void> {
  await settleWithin(
    session
      .evaluate('main', MAIN_STUB_BODY, { op: 'clear', owner: sessionId })
      .catch(() => undefined),
    MAIN_STUB_RESTORE_TIMEOUT_MS,
  )
}

// Capture state is created inside `createIpcPlugin`, keyed by the transport's globally-unique
// session id. Each server receives a fresh plugin instance, so co-resident servers cannot share
// config or capture flags. The main-process `__swIpc` state remains per app process; this map only
// tracks which sessions this server instance instrumented.
export function createIpcPlugin(): StagewrightPlugin {
  const config = createPluginConfigState(DEFAULT_CONFIG)
  const captures = new Map<string, SessionCapture>()
  const pendingInstalls = new Map<string, PendingInstall>()
  const endingSessions = new Set<string>()
  let installSeq = 0
  // Sessions with active (or in-flight) main-process module stubs; restored before detach/stop/teardown.
  const mainStubSessions = new Map<string, TransportSession>()
  // Sessions whose ending hook is running, so an in-flight `set` undoes itself.
  const mainStubEndingSessions = new Set<string>()
  const mainStubSetsInFlight = new Map<string, Set<Promise<unknown>>>()
  const sessionCleanup = createSessionCleanup(
    (sessionId) => {
      const pending = pendingInstalls.get(sessionId)
      if (pending !== undefined) {
        pending.aborted = true
        pendingInstalls.delete(sessionId)
      }
      endingSessions.delete(sessionId)
      captures.delete(sessionId)
      mainStubSessions.delete(sessionId)
      mainStubEndingSessions.delete(sessionId)
    },
    () => {
      for (const pending of pendingInstalls.values()) {
        pending.aborted = true
      }
      pendingInstalls.clear()
      endingSessions.clear()
      captures.clear()
      mainStubSessions.clear()
      mainStubEndingSessions.clear()
      config.reset()
    },
    {
      onSessionEnding: async (event) => {
        const results = await Promise.allSettled([
          restoreCaptureOnEnding(event),
          restoreMainStubsOnEnding(event),
        ])
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason
        }
      },
    },
  )

  async function restoreCaptureOnEnding(event: PluginSessionEndingEvent): Promise<void> {
    endingSessions.add(event.sessionId)
    try {
      const pending = pendingInstalls.get(event.sessionId)
      if (pending !== undefined) {
        pending.aborted = true
      }
      if (event.ownsProcess) return
      const capture = captures.get(event.sessionId)
      let stopTarget: { session: TransportSession; owner: string } | undefined =
        capture !== undefined ? { session: capture.session, owner: capture.owner } : undefined
      if (stopTarget === undefined && pending !== undefined) {
        // Wait for an in-flight install to settle so instrumentation is undone before disconnect.
        const installed = await pending.promise
        if (installed) {
          stopTarget = { session: pending.session, owner: pending.owner }
        }
      }
      if (stopTarget === undefined) return
      // Restore ipcMain/webContents wrappers and clear stubs before disconnecting a non-owned
      // (attached/injected) app so instrumentation does not outlive the session.
      await stopTarget.session.evaluate('main', INSTRUMENT_BODY, {
        op: 'stop',
        owner: stopTarget.owner,
      })
      if (captures.get(event.sessionId)?.owner === stopTarget.owner) {
        captures.delete(event.sessionId)
      }
    } finally {
      endingSessions.delete(event.sessionId)
    }
  }

  async function restoreMainStubsOnEnding(event: PluginSessionEndingEvent): Promise<void> {
    // A killed or stopped owned app takes its stubs with it, and an owned session cannot detach.
    if (event.reason === 'force_kill' || event.ownsProcess) return
    mainStubEndingSessions.add(event.sessionId)
    try {
      // A failed detach keeps the session live, so the ending flag must not outlive this hook.
      await settleWithin(
        Promise.allSettled([...(mainStubSetsInFlight.get(event.sessionId) ?? [])]),
        MAIN_STUB_RESTORE_TIMEOUT_MS,
      )
      const session = mainStubSessions.get(event.sessionId)
      if (session === undefined) return
      mainStubSessions.delete(event.sessionId)
      await restoreMainStubsBounded(event.sessionId, session)
    } finally {
      mainStubEndingSessions.delete(event.sessionId)
    }
  }

  /** The envelope meta a plugin tool threads into `makeSuccess` / `makePluginError`. */
  interface PluginMeta {
    readonly startedAt: number
    readonly now: () => number
  }

  /**
   * Resolve the session + assert main-process eval is available and the server allowed eval. Returns
   * the session, or the plugin-error envelope to return instead. Centralises the three guards every
   * main-process IPC op shares: eval opt-in, session existence, and transport capability.
   */
  function requireMainEval(
    ctx: ToolContext,
    sessionId: string | undefined,
    meta: PluginMeta,
  ): { session: TransportSession; sessionId: string } | { error: ToolResult } {
    if (!ctx.allowEval) {
      return {
        error: makePluginError('ipc.EVAL_REQUIRED', {
          ...meta,
          message:
            'IPC instrumentation runs main-process JS; start the server with --allow-eval=main (or bare --allow-eval) to enable it.',
        }),
      }
    }
    // resolve throws a core StagewrightError (NOT_RUNNING / BAD_ARGUMENT) the dispatcher maps to an
    // envelope, so an unknown/absent session needs no handling here. `transport` carries the
    // capability flag; `session` carries `evaluate`.
    const managed = ctx.sessions.resolve(sessionId)
    const capability = requireTransportCapability(
      managed.transport.capabilities,
      'supportsMainEval',
      () =>
        makePluginError('ipc.MAIN_EVAL_UNSUPPORTED', {
          ...meta,
          message: 'This session’s transport cannot evaluate in the main process; IPC needs that.',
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
   * process-global, so a co-resident second server's captures must not leak into this server's error
   * payloads (and the agent can only act on its own server's sessions anyway).
   */
  function capturingIds(sessions: ToolContext['sessions']): string[] {
    return [...captures.keys()].filter((id) => sessions.has(id))
  }

  /**
   * The NOT_CAPTURING envelope for a request whose resolved session has no active capture — either one
   * was never started for it, or it was already stopped. `details.capturing` lists this server's
   * sessions that DO have a capture so the agent can retarget instead of guessing; `hint` tails the
   * message with the tool-specific next step.
   */
  function notCapturing(
    sessionId: string,
    sessions: ToolContext['sessions'],
    meta: PluginMeta,
    hint: string,
  ): ToolResult {
    return makePluginError('ipc.NOT_CAPTURING', {
      ...meta,
      message: `No active IPC capture on session ${sessionId}; ${hint}`,
      details: { sessionId, capturing: capturingIds(sessions) },
    })
  }

  const captureStartTool: AnyToolDefinition = defineTool({
    name: 'capture_start',
    title: 'Start capturing IPC calls',
    description: [
      'Begin recording calls to the ipcMain channels in `channels` (an explicit allowlist — only',
      'these are captured). Instruments the main process, so the server must permit main eval',
      '(--allow-eval=main, or bare --allow-eval).',
      'captureSend also records fire-and-forget on/send messages (default invoke/handle only);',
      'captureSendToRenderer also records main->renderer webContents.send/sendToFrame pushes.',
      'Returns: { ok, capturing, channels }. Errors: ipc.EVAL_REQUIRED (main eval not permitted),',
      'ipc.MAIN_EVAL_UNSUPPORTED (transport lacks main eval), ipc.ALREADY_CAPTURING (call',
      'ipc_capture_stop first), NOT_RUNNING (no session), BAD_ARGUMENT (empty channels).',
    ].join(' '),
    inputSchema: z.object({
      channels: z
        .array(z.string().min(1))
        .min(1)
        .describe('Allowlist of ipcMain channel names to capture (required, at least one).'),
      captureSend: z
        .boolean()
        .optional()
        .describe('Also capture fire-and-forget on/send messages, not just invoke/handle.'),
      captureSendToRenderer: z
        .boolean()
        .optional()
        .describe(
          'Also capture main->renderer webContents.send/sendToFrame pushes (needs an open window at start).',
        ),
      ...sessionIdField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      // Resolve the session first (this also enforces the main eval gate), so ALREADY_CAPTURING is
      // judged per the resolved session rather than against a single global flag.
      const guard = requireMainEval(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      if (captures.has(guard.sessionId) || pendingInstalls.has(guard.sessionId)) {
        return makePluginError('ipc.ALREADY_CAPTURING', {
          ...meta,
          message: `Already capturing on session ${guard.sessionId}; call ipc_capture_stop first.`,
          details: { sessionId: guard.sessionId, capturing: capturingIds(ctx.sessions) },
        })
      }
      if (endingSessions.has(guard.sessionId)) {
        return makeError('NOT_RUNNING', {
          ...meta,
          message: `Session "${guard.sessionId}" is ending; cannot start IPC capture.`,
          details: { sessionId: guard.sessionId },
        })
      }
      const owner = `${guard.sessionId}:${++installSeq}`
      const installPromise = guard.session
        .evaluate('main', INSTRUMENT_BODY, {
          op: 'install',
          owner,
          allow: args.channels,
          captureSend: args.captureSend === true,
          captureSendToRenderer: args.captureSendToRenderer === true,
          maxEvents: config.current.maxEvents,
        })
        .then(() => true)
      const pending: PendingInstall = {
        session: guard.session,
        owner,
        promise: installPromise.catch(() => false),
        aborted: false,
      }
      pendingInstalls.set(guard.sessionId, pending)
      try {
        await installPromise
      } finally {
        if (pendingInstalls.get(guard.sessionId) === pending) {
          pendingInstalls.delete(guard.sessionId)
        }
      }
      if (
        pending.aborted ||
        endingSessions.has(guard.sessionId) ||
        !ctx.sessions.has(guard.sessionId)
      ) {
        return makeError('NOT_RUNNING', {
          ...meta,
          message: `Session "${guard.sessionId}" ended while starting IPC capture.`,
          details: { sessionId: guard.sessionId },
        })
      }
      captures.set(guard.sessionId, {
        channels: args.channels,
        session: guard.session,
        owner,
      })
      return makeSuccess({ capturing: true, channels: args.channels }, meta)
    },
  })

  const capturedTool: AnyToolDefinition = defineTool({
    name: 'captured',
    title: 'Read captured IPC calls',
    description: [
      'Return the IPC calls captured since ipc_capture_start, optionally filtered to one channel.',
      'Each event is { channel, type (invoke|send|send-to-renderer), args, ok, ms, ts, error?,',
      'webContentsId? }; configured redact fields are stripped from args. Returns: { ok, count,',
      'events }. Errors: ipc.NOT_CAPTURING',
      '(call ipc_capture_start first), ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED, NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({
      channel: z.string().optional().describe('Only return events on this channel.'),
      ...sessionIdField,
    }),
    operationType: 'query',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireMainEval(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      if (!captures.has(guard.sessionId)) {
        return notCapturing(guard.sessionId, ctx.sessions, meta, 'call ipc_capture_start first.')
      }
      const read = await guard.session.evaluate<{ events: IpcEvent[] }>('main', INSTRUMENT_BODY, {
        op: 'read',
      })
      const events = redactEvents(filterEvents(read.events, args.channel), config.current.redact)
      return makeSuccess({ count: events.length, events }, meta)
    },
  })

  const captureStopTool: AnyToolDefinition = defineTool({
    name: 'capture_stop',
    title: 'Stop capturing IPC calls',
    description: [
      'Stop the active capture and restore the app’s original ipcMain handlers/listeners and',
      'WebContents send methods. Returns: { ok, stopped, events } (events = how many were captured).',
      'Errors: ipc.NOT_CAPTURING (nothing to stop), ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED,',
      'NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({
      ...sessionIdField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireMainEval(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const capture = captures.get(guard.sessionId)
      if (capture === undefined) {
        return notCapturing(guard.sessionId, ctx.sessions, meta, 'nothing to stop.')
      }
      try {
        const result = await guard.session.evaluate<{ stopped: boolean; events: number }>(
          'main',
          INSTRUMENT_BODY,
          { op: 'stop', owner: capture.owner },
        )
        return makeSuccess({ stopped: result.stopped, events: result.events }, meta)
      } finally {
        if (captures.get(guard.sessionId) === capture) {
          captures.delete(guard.sessionId)
        }
      }
    },
  })

  const invokeTool: AnyToolDefinition = defineTool({
    name: 'invoke',
    title: 'Invoke an ipcMain handle channel',
    description: [
      'Call a registered ipcMain.handle channel from the main process (driving the request the',
      'renderer would normally send) and return its result. timeoutMs bounds a hung handler.',
      'If the invokeAllow plugin config is set, the channel must be in it.',
      'Returns: { ok, result }. Errors: ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED, ipc.INVOKE_FAILED',
      '(no handler / handler threw / timed out), ipc.CHANNEL_NOT_ALLOWED (channel not in invokeAllow),',
      'NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      channel: z.string().min(1).describe('The ipcMain.handle channel to invoke.'),
      args: z
        .array(z.unknown())
        .optional()
        .describe('Arguments passed after the IpcMainInvokeEvent.'),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Reject if the handler runs longer.'),
      ...sessionIdField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireMainEval(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      // Optional invoke allowlist (defense-in-depth): when invokeAllow is configured, refuse a channel
      // outside it before the main-process round-trip. Undefined = unrestricted; [] = block all.
      if (
        config.current.invokeAllow !== undefined &&
        !config.current.invokeAllow.includes(args.channel)
      ) {
        return makePluginError('ipc.CHANNEL_NOT_ALLOWED', {
          ...meta,
          message: `Channel "${args.channel}" is not in the ipc_invoke allowlist.`,
          details: { channel: args.channel, allowed: config.current.invokeAllow },
        })
      }
      const result = await withElapsedProgress(
        {
          reporter: ctx.progress,
          totalMs: args.timeoutMs ?? 0,
          message: 'Waiting for IPC handler',
          now: ctx.now,
        },
        () =>
          guard.session.evaluate<{
            ok: boolean
            result?: unknown
            error?: string
          }>('main', INSTRUMENT_BODY, {
            op: 'invoke',
            channel: args.channel,
            args: args.args ?? [],
            timeoutMs: args.timeoutMs ?? 0,
          }),
      )
      if (!result.ok) {
        return makePluginError('ipc.INVOKE_FAILED', {
          ...meta,
          message: `ipc_invoke("${args.channel}") failed: ${result.error ?? 'unknown error'}`,
          details: { channel: args.channel },
        })
      }
      return makeSuccess({ channel: args.channel, result: result.result ?? null }, meta)
    },
  })

  const stubTool: AnyToolDefinition = defineTool({
    name: 'stub',
    title: 'Stub an ipcMain handle channel',
    description: [
      'Make a captured channel’s ipcMain.handle return `response` instead of running the app’s',
      'handler, for the duration of the capture. The channel MUST be in the active capture allowlist.',
      'Cleared when ipc_capture_stop restores the originals. Returns: { ok, stubbed }. Errors:',
      'ipc.NOT_CAPTURING (start a capture first), ipc.CHANNEL_NOT_ALLOWED (channel not in the',
      'allowlist), ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED, NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({
      channel: z.string().min(1).describe('The captured channel to stub.'),
      response: z.unknown().describe('The value the stubbed handler resolves to.'),
      ...sessionIdField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireMainEval(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const capture = captures.get(guard.sessionId)
      if (capture === undefined) {
        return notCapturing(guard.sessionId, ctx.sessions, meta, 'start a capture before stubbing.')
      }
      if (!capture.channels.includes(args.channel)) {
        return makePluginError('ipc.CHANNEL_NOT_ALLOWED', {
          ...meta,
          message: `Channel "${args.channel}" is not in the capture allowlist.`,
          details: { channel: args.channel, allowed: capture.channels },
        })
      }
      await guard.session.evaluate('main', INSTRUMENT_BODY, {
        op: 'stub',
        channel: args.channel,
        response: args.response,
      })
      return makeSuccess({ stubbed: args.channel }, meta)
    },
  })

  const mainStubTool: AnyToolDefinition = defineTool({
    name: 'main_stub',
    title: 'Stub allowed main-process Electron APIs',
    description: [
      'Mock allowlisted main-process Electron APIs (shell, dialog, app, Notification) for the',
      'session (stubs and calls are scoped to it), record their calls, and restore originals on action "clear" or session end',
      '(electron_stop / electron_detach). Requires --allow-eval=main and supportsMainEval.',
      'Actions: "set" (default; needs module + method, optional response or rejectWith, once),',
      '"calls" (read recorded calls, optional module/method filter; redacts configured keys),',
      '"clear" (restore matching or all stubs). Closed allowlist — other modules/methods are',
      'rejected. Returns: { ok, ... }. Errors: ipc.EVAL_REQUIRED, ipc.MAIN_EVAL_UNSUPPORTED,',
      'ipc.MAIN_STUB_NOT_ALLOWED, ipc.MAIN_STUB_FAILED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z
      .object({
        action: z
          .enum(['set', 'calls', 'clear'])
          .default('set')
          .describe(
            'Action: "set" (install stub, default), "calls" (read calls), or "clear" (restore).',
          ),
        module: z
          .string()
          .min(1)
          .optional()
          .describe('Allowlisted Electron module: shell, dialog, app, or Notification.'),
        method: z
          .string()
          .min(1)
          .optional()
          .describe('Allowlisted method/property name on module (e.g. openExternal, getPath).'),
        response: z.unknown().optional().describe('Canned return value for action "set".'),
        rejectWith: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Error message to reject (async) or throw (sync) instead of returning response.',
          ),
        once: z
          .boolean()
          .optional()
          .describe('Restore the original method automatically after the first invocation.'),
        ...sessionIdField,
      })
      .strict(),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireMainEval(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error

      if (args.action === 'set') {
        if (args.module === undefined || args.method === undefined) {
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message: 'ipc_main_stub with action "set" requires both module and method.',
            details: { allowed: MAIN_STUB_ALLOWLIST },
          })
        }
        if (args.rejectWith !== undefined && args.response !== undefined) {
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message: 'Specify either response or rejectWith, not both.',
          })
        }
        if (!isAllowedMainStubTarget(args.module, args.method)) {
          return makePluginError('ipc.MAIN_STUB_NOT_ALLOWED', {
            ...meta,
            message: `Main-process stub "${args.module}.${args.method}" is not in the closed allowlist.`,
            details: {
              module: args.module,
              method: args.method,
              allowed: MAIN_STUB_ALLOWLIST,
            },
          })
        }
        if (mainStubEndingSessions.has(guard.sessionId)) {
          return makeError('NOT_RUNNING', {
            ...meta,
            message: `Session "${guard.sessionId}" is ending; cannot install a main-process stub.`,
            details: { sessionId: guard.sessionId },
          })
        }
        // Track the session BEFORE awaiting evaluate so a concurrent detach/stop/teardown
        // queues restoration even if `set` is still in flight or times out mid-install.
        const wasTracked = mainStubSessions.has(guard.sessionId)
        mainStubSessions.set(guard.sessionId, guard.session)
        const evaluation = guard.session.evaluate<unknown>('main', MAIN_STUB_BODY, {
          op: 'set',
          owner: guard.sessionId,
          module: args.module,
          method: args.method,
          response: args.response,
          hasReject: args.rejectWith !== undefined,
          rejectWith: args.rejectWith,
          once: args.once === true,
          maxCalls: config.current.maxEvents,
        })
        const inFlight = mainStubSetsInFlight.get(guard.sessionId) ?? new Set<Promise<unknown>>()
        mainStubSetsInFlight.set(guard.sessionId, inFlight)
        inFlight.add(evaluation)
        let rawRes: unknown
        try {
          rawRes = await evaluation
        } finally {
          inFlight.delete(evaluation)
          if (inFlight.size === 0 && mainStubSetsInFlight.get(guard.sessionId) === inFlight) {
            mainStubSetsInFlight.delete(guard.sessionId)
          }
        }
        const res =
          typeof rawRes === 'object' && rawRes !== null
            ? (rawRes as { ok?: unknown; stubbed?: unknown; error?: unknown })
            : undefined
        if (res?.ok !== true) {
          if (!wasTracked) mainStubSessions.delete(guard.sessionId)
          return makePluginError('ipc.MAIN_STUB_FAILED', {
            ...meta,
            message:
              typeof res?.error === 'string'
                ? res.error
                : `Failed to stub ${args.module}.${args.method}.`,
            details: { module: args.module, method: args.method },
          })
        }
        // If session teardown started or completed while `set` was in flight, immediately undo
        // the stub and report NOT_RUNNING instead of returning ok: true for a reverted stub.
        if (
          mainStubEndingSessions.has(guard.sessionId) ||
          (typeof ctx.sessions.has === 'function' && !ctx.sessions.has(guard.sessionId))
        ) {
          mainStubSessions.delete(guard.sessionId)
          await restoreMainStubsBounded(guard.sessionId, guard.session)
          return makeError('NOT_RUNNING', {
            ...meta,
            message: `Session "${guard.sessionId}" ended while installing the main-process stub.`,
            details: { sessionId: guard.sessionId },
          })
        }
        return makeSuccess(
          {
            stubbed:
              typeof res.stubbed === 'string' ? res.stubbed : `${args.module}.${args.method}`,
            module: args.module,
            method: args.method,
            once: args.once === true,
          },
          meta,
        )
      }

      if (args.response !== undefined || args.rejectWith !== undefined || args.once !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: `response, rejectWith, and once are only supported for action "set" (received action "${args.action}").`,
        })
      }

      if (args.method !== undefined && args.module === undefined) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: 'method requires module to be specified as well.',
        })
      }
      if (args.module !== undefined) {
        const valid =
          args.method !== undefined
            ? isAllowedMainStubTarget(args.module, args.method)
            : isAllowedMainStubModule(args.module)
        if (!valid) {
          return makePluginError('ipc.MAIN_STUB_NOT_ALLOWED', {
            ...meta,
            message: `Main-process target "${args.module}${
              args.method !== undefined ? `.${args.method}` : ''
            }" is not in the closed allowlist.`,
            details: {
              module: args.module,
              ...(args.method !== undefined ? { method: args.method } : {}),
              allowed: MAIN_STUB_ALLOWLIST,
            },
          })
        }
      }

      if (args.action === 'calls') {
        const rawRes = await guard.session.evaluate<unknown>('main', MAIN_STUB_BODY, {
          op: 'calls',
          owner: guard.sessionId,
          ...(args.module !== undefined ? { module: args.module } : {}),
          ...(args.method !== undefined ? { method: args.method } : {}),
        })
        const res =
          typeof rawRes === 'object' && rawRes !== null
            ? (rawRes as {
                ok?: unknown
                calls?: unknown
                activeStubs?: unknown
                droppedCalls?: unknown
                error?: unknown
              })
            : undefined
        if (res?.ok !== true || !Array.isArray(res.calls)) {
          return makePluginError('ipc.MAIN_STUB_FAILED', {
            ...meta,
            message:
              typeof res?.error === 'string'
                ? res.error
                : 'Failed to read recorded main-process stub calls.',
          })
        }
        const calls = redactMainStubCalls(res.calls as MainStubCall[], config.current.redact)
        const activeStubs = Array.isArray(res.activeStubs) ? (res.activeStubs as string[]) : []
        const droppedCalls = typeof res.droppedCalls === 'number' ? res.droppedCalls : 0
        return makeSuccess(
          {
            count: calls.length,
            calls,
            active_stubs: activeStubs,
            ...(droppedCalls > 0 ? { dropped_calls: droppedCalls } : {}),
          },
          meta,
        )
      }

      const rawRes = await guard.session.evaluate<unknown>('main', MAIN_STUB_BODY, {
        op: 'clear',
        owner: guard.sessionId,
        ...(args.module !== undefined ? { module: args.module } : {}),
        ...(args.method !== undefined ? { method: args.method } : {}),
      })
      const res =
        typeof rawRes === 'object' && rawRes !== null
          ? (rawRes as {
              ok?: unknown
              restored?: unknown
              failed?: unknown
              activeStubs?: unknown
              callsCleared?: unknown
              error?: unknown
            })
          : undefined
      if (res?.ok !== true) {
        return makePluginError('ipc.MAIN_STUB_FAILED', {
          ...meta,
          message:
            typeof res?.error === 'string' ? res.error : 'Failed to restore main-process stubs.',
          ...(Array.isArray(res?.failed) ? { details: { failed: res.failed } } : {}),
        })
      }
      const activeStubs = Array.isArray(res.activeStubs) ? (res.activeStubs as string[]) : []
      if (activeStubs.length === 0) {
        mainStubSessions.delete(guard.sessionId)
      }
      return makeSuccess(
        {
          restored: Array.isArray(res.restored) ? (res.restored as string[]) : [],
          active_stubs: activeStubs,
          calls_cleared: typeof res.callsCleared === 'number' ? res.callsCleared : 0,
        },
        meta,
      )
    },
  })

  /**
   * The IPC plugin. Load with `--plugin @electron-stagewright/plugin-ipc --allow-eval=main` or
   * `createServer({ plugins: [ipcPlugin], allowEval: { main: true, renderer: false } })`.
   * Configure via `pluginConfigs.ipc` (`{ redact?, maxEvents?, invokeAllow? }`).
   */
  return {
    name: IPC_NAMESPACE,
    version: IPC_PLUGIN_VERSION,
    coreVersionRange: '*',
    configSchema,
    introspection: IPC_INTROSPECTION,
    errorCodes: {
      EVAL_REQUIRED: {
        http: 403,
        retryable: false,
        hint: 'Start the server with --allow-eval=main (or bare --allow-eval); IPC instrumentation runs main-process JS.',
      },
      MAIN_EVAL_UNSUPPORTED: {
        http: 409,
        retryable: false,
        hint: 'This transport cannot evaluate in the main process; IPC capture/invoke needs that.',
      },
      ALREADY_CAPTURING: {
        http: 409,
        retryable: false,
        hint: 'An IPC capture is already active; call ipc_capture_stop first.',
      },
      NOT_CAPTURING: {
        http: 409,
        retryable: false,
        hint: 'No active IPC capture; call ipc_capture_start first.',
      },
      CHANNEL_NOT_ALLOWED: {
        http: 403,
        retryable: false,
        hint: 'The channel is not in the relevant allowlist; for capture/stub add it to ipc_capture_start channels, for ipc_invoke add it to the invokeAllow config.',
      },
      INVOKE_FAILED: {
        http: 422,
        retryable: false,
        hint: 'The channel had no handler, the handler threw, or it timed out.',
      },
      MAIN_STUB_NOT_ALLOWED: {
        http: 403,
        retryable: false,
        hint: 'Only methods in the closed allowlist (shell, dialog, app, Notification) may be stubbed.',
      },
      MAIN_STUB_FAILED: {
        http: 422,
        retryable: false,
        hint: 'The main-process module or method could not be stubbed or restored.',
      },
    },
    tools: [captureStartTool, capturedTool, captureStopTool, invokeTool, stubTool, mainStubTool],
    setup: (raw, context) => {
      config.set(raw as IpcConfig)
      sessionCleanup.setup(context)
    },
    teardown: async () => {
      // Non-owned sessions are restored via onSessionEnding before disconnect; restore any main
      // stubs still tracked (teardown without an ending notification) before clearing local state.
      const remaining = [...mainStubSessions.entries()]
      mainStubSessions.clear()
      if (remaining.length > 0) {
        await Promise.allSettled(
          remaining.map(([sessionId, session]) => restoreMainStubsBounded(sessionId, session)),
        )
      }
      sessionCleanup.teardown()
    },
  }
}

/** API 1.1 descriptor; the loader creates a fresh plugin instance for every server. */
export const ipcPlugin: StagewrightPlugin = {
  name: IPC_NAMESPACE,
  version: IPC_PLUGIN_VERSION,
  coreVersionRange: '*',
  get tools() {
    return createIpcPlugin().tools ?? []
  },
  get errorCodes() {
    return createIpcPlugin().errorCodes ?? {}
  },
  get configSchema() {
    return configSchema
  },
  introspection: IPC_INTROSPECTION,
  createInstance: createIpcPlugin,
}

export default ipcPlugin

export { INSTRUMENT_BODY, filterEvents, redactEvents } from './instrument.js'
export type { IpcEvent, IpcOp } from './instrument.js'
export {
  MAIN_STUB_ALLOWLIST,
  MAIN_STUB_BODY,
  isAllowedMainStubModule,
  isAllowedMainStubTarget,
  redactMainStubCalls,
} from './main-stub.js'
export type { MainStubCall, MainStubMethod, MainStubModule, MainStubOp } from './main-stub.js'
