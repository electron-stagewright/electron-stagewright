/**
 * `@electron-stagewright/plugin-clock` — deterministic virtual-time control for testing time-dependent
 * UI (ADR-017, built on the ADR-004 plugin contract). Install a fake clock over the renderer's `Date` /
 * `setTimeout` / `setInterval`, freeze it at a chosen instant, and advance it by an exact amount to fire
 * the app's timers on demand — so a "session expires in 30s" banner, a countdown, a debounce, or a
 * midnight rollover can be driven deterministically instead of waiting real wall-clock seconds.
 *
 * Like the network plugin, the tools ride a dedicated TRANSPORT SEAM (install / set / advance / resume),
 * not eval, so this plugin is NOT `--allow-eval` gated. It IS gated on the transport's `canControlClock`
 * capability (`clock.UNSUPPORTED` otherwise). Tools (namespaced by the loader): `clock_control`,
 * `clock_advance`, `clock_status`.
 *
 * Clock control ALTERS app behaviour (it changes what time the app sees and fires its timers), so it is
 * bounded the same way as the other modify-capable plugins: the `canControlClock` capability and the
 * operator-loaded plugin. It is not a secret surface.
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
  type ClockTime,
  type StagewrightPlugin,
  type ToolContext,
  type ToolResult,
  type TransportSession,
} from '@electron-stagewright/core'
import {
  createSessionCleanup,
  requireTransportCapability,
  sessionIdField,
} from '@electron-stagewright/core/plugin-sdk'
import { z } from 'zod'

/** Plugin namespace — must match {@link clockPlugin.name}; the loader prefixes its tools with it. */
const CLOCK_NAMESPACE = 'clock'
/** Plugin package version advertised by `electron_plugins`; read from package.json so it cannot drift. */
const CLOCK_PLUGIN_VERSION = readPackageVersion(import.meta.url)
const CLOCK_INTROSPECTION = {
  requirements: { transportCapabilities: ['canControlClock'] },
} as const

function isParseableClockTime(value: string): boolean {
  return Number.isFinite(Date.parse(value))
}

/** A clock instant: epoch milliseconds (a number) or an ISO-8601 string. */
const timeSchema = z
  .union([
    z.number().int().nonnegative(),
    z.string().trim().min(1).refine(isParseableClockTime, {
      message: 'time must be epoch milliseconds or a parseable date-time string.',
    }),
  ])
  .describe(
    'An instant: epoch milliseconds (number) or an ISO-8601 string (e.g. 2026-01-01T00:00:00Z).',
  )

/** A forward duration in milliseconds. */
const msSchema = z.number().int().nonnegative().describe('A forward duration in milliseconds.')

/**
 * One session's clock state, tracked so the set/advance/resume tools can refuse before an install
 * (`clock.NOT_INSTALLED`) and `clock_status` can report it. Keyed by the (globally-unique) session id,
 * so concurrent app sessions control their clocks independently. The fake clock itself lives in the
 * transport session; this map only mirrors the plugin-visible state.
 */
interface ClockState {
  /** The last clock op applied, for `clock_status`. */
  readonly mode: 'installed' | 'fixed' | 'system' | 'paused' | 'running'
  /** The last instant set (install/setFixedTime/setSystemTime/pause), when one was given. */
  readonly time?: ClockTime
}

/** Build a fresh clock plugin whose session state belongs to one server instance. */
export function createClockPlugin(): StagewrightPlugin {
  const clocks = new Map<string, ClockState>()
  let disposed = false
  const sessionCleanup = createSessionCleanup(
    (sessionId) => clocks.delete(sessionId),
    () => {
      disposed = true
      clocks.clear()
    },
  )

  /** The envelope meta a plugin tool threads into `makeSuccess` / `makePluginError`. */
  interface PluginMeta {
    readonly startedAt: number
    readonly now: () => number
    readonly session_id?: string
  }

  /**
   * Resolve the session + assert its transport can control the clock (`canControlClock`). Returns the
   * session, or the plugin-error envelope to return instead. Not eval-gated — clock control is a
   * transport seam, not arbitrary JS.
   */
  function requireClock(
    ctx: ToolContext,
    sessionId: string | undefined,
    meta: PluginMeta,
  ): { session: TransportSession; sessionId: string } | { error: ToolResult } {
    // resolve throws a core StagewrightError (NOT_RUNNING / BAD_ARGUMENT) the dispatcher maps to an
    // envelope, so an unknown/absent/ambiguous session needs no handling here.
    const managed = ctx.sessions.resolve(sessionId)
    const capability = requireTransportCapability(
      managed.transport.capabilities,
      'canControlClock',
      () =>
        makePluginError('clock.UNSUPPORTED', {
          ...meta,
          session_id: managed.id,
          message:
            'This session’s transport cannot control the clock; use the default Playwright launch transport.',
        }),
    )
    if (!capability.supported) {
      return {
        error: capability.fallback,
      }
    }
    return { session: managed.session, sessionId: managed.id }
  }

  /** The NOT_INSTALLED envelope for a control/advance call before a clock was installed. */
  function notInstalled(sessionId: string, meta: PluginMeta): ToolResult {
    return makePluginError('clock.NOT_INSTALLED', {
      ...meta,
      session_id: sessionId,
      message: `No fake clock is installed on session ${sessionId}; call clock_control({ action: "install" }) first.`,
      details: { sessionId },
    })
  }

  /** Resolve the session, assert the capability, AND assert a clock is installed (for the post-install ops). */
  function requireInstalled(
    ctx: ToolContext,
    sessionId: string | undefined,
    meta: PluginMeta,
  ): { session: TransportSession; sessionId: string } | { error: ToolResult } {
    const guard = requireClock(ctx, sessionId, meta)
    if ('error' in guard) return guard
    if (!clocks.has(guard.sessionId)) return { error: notInstalled(guard.sessionId, meta) }
    return guard
  }

  const sessionField = sessionIdField

  const controlTool: AnyToolDefinition = defineTool({
    name: 'control',
    title: 'Control the fake clock lifecycle',
    description: [
      'Install or change the renderer fake clock mode: action="install" (optional start `time`, required',
      'before other clock ops), "set_fixed" (freeze at `time`), "set_system" (set `time` and keep running),',
      '"pause" (fast-forward to `time` and hold), or "resume" (restore real wall-clock time).',
      'Returns: { ok, installed?, fixed?, systemTime?, pausedAt?, resumed?, time? }.',
      'Errors: clock.NOT_INSTALLED (post-install actions), clock.UNSUPPORTED, TRANSPORT_UNSUPPORTED',
      '(install: this Playwright cannot keep real timers), NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      action: z
        .enum(['install', 'set_fixed', 'set_system', 'pause', 'resume'])
        .describe('Clock lifecycle action.'),
      time: timeSchema
        .optional()
        .describe(
          'Target instant (optional for install; required for set_fixed/set_system/pause).',
        ),
      ...sessionField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const errMeta: PluginMeta = {
        ...meta,
        ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
      }
      ctx.signal?.throwIfAborted()

      const setClockState = (sessionId: string, state: ClockState): void => {
        if (!disposed && ctx.sessions.has(sessionId)) clocks.set(sessionId, state)
      }

      switch (args.action) {
        case 'install': {
          const guard = requireClock(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          await guard.session.installClock(args.time !== undefined ? { time: args.time } : {})
          setClockState(
            guard.sessionId,
            args.time !== undefined
              ? { mode: 'installed', time: args.time }
              : { mode: 'installed' },
          )
          return makeSuccess(
            { installed: true, ...(args.time !== undefined ? { time: args.time } : {}) },
            sessionMeta,
          )
        }
        case 'set_fixed':
        case 'set_system':
        case 'pause': {
          const { time } = args
          if (time === undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: `clock_control action "${args.action}" requires time.`,
            })
          }
          const guard = requireInstalled(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          if (args.action === 'set_fixed') {
            await guard.session.setFixedTime(time)
            setClockState(guard.sessionId, { mode: 'fixed', time })
            return makeSuccess({ fixed: time }, sessionMeta)
          }
          if (args.action === 'set_system') {
            await guard.session.setSystemTime(time)
            setClockState(guard.sessionId, { mode: 'system', time })
            return makeSuccess({ systemTime: time }, sessionMeta)
          }
          await guard.session.pauseClockAt(time)
          setClockState(guard.sessionId, { mode: 'paused', time })
          return makeSuccess({ pausedAt: time }, sessionMeta)
        }
        case 'resume': {
          if (args.time !== undefined) {
            return makeError('BAD_ARGUMENT', {
              ...errMeta,
              message: 'clock_control action "resume" does not accept time.',
            })
          }
          const guard = requireInstalled(ctx, args.sessionId, meta)
          if ('error' in guard) return guard.error
          const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
          await guard.session.resumeClock()
          setClockState(guard.sessionId, { mode: 'running' })
          return makeSuccess({ resumed: true }, sessionMeta)
        }
      }
    },
  })

  const advanceTool: AnyToolDefinition = defineTool({
    name: 'advance',
    title: 'Advance the fake clock',
    description: [
      'Move the fake clock forward by `ms`. mode="fast_forward" (default) fires due timers and jumps to',
      'the destination; mode="run_for" ticks through intermediate intervals for re-scheduling timer loops.',
      'Returns: { ok, advancedMs } (fast_forward) or { ok, ranForMs } (run_for).',
      'Errors: clock.NOT_INSTALLED, clock.UNSUPPORTED, NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({
      ms: msSchema,
      mode: z
        .enum(['fast_forward', 'run_for'])
        .optional()
        .describe('Advance mode: "fast_forward" (default) or "run_for" (step intervals).'),
      ...sessionField,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      ctx.signal?.throwIfAborted()
      const guard = requireInstalled(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
      if (args.mode === 'run_for') {
        await guard.session.runClockFor(args.ms)
        return makeSuccess({ ranForMs: args.ms }, sessionMeta)
      }
      await guard.session.advanceClock(args.ms)
      return makeSuccess({ advancedMs: args.ms }, sessionMeta)
    },
  })

  const statusTool: AnyToolDefinition = defineTool({
    name: 'status',
    title: 'Report the clock state',
    description: [
      'Report whether a fake clock is installed on the session and its last applied mode',
      '("installed" | "fixed" | "system" | "paused" | "running") and configured anchor `time`.',
      'Returns: { ok, installed, mode?, time? }. Errors: clock.UNSUPPORTED, NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({ ...sessionField }),
    operationType: 'query',
    handler: async (args, ctx) => {
      const meta: PluginMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const guard = requireClock(ctx, args.sessionId, meta)
      if ('error' in guard) return guard.error
      const sessionMeta: PluginMeta = { ...meta, session_id: guard.sessionId }
      const state = clocks.get(guard.sessionId)
      if (state === undefined) return makeSuccess({ installed: false }, sessionMeta)
      return makeSuccess(
        {
          installed: true,
          mode: state.mode,
          ...(state.time !== undefined ? { time: state.time } : {}),
        },
        sessionMeta,
      )
    },
  })

  return {
    name: CLOCK_NAMESPACE,
    version: CLOCK_PLUGIN_VERSION,
    coreVersionRange: '*',
    introspection: CLOCK_INTROSPECTION,
    errorCodes: {
      UNSUPPORTED: {
        http: 409,
        retryable: false,
        hint: 'This transport cannot control the clock; use the default Playwright launch transport.',
      },
      NOT_INSTALLED: {
        http: 409,
        retryable: false,
        hint: 'No fake clock is installed on this session; call clock_control({ action: "install" }) first.',
      },
    },
    tools: [controlTool, advanceTool, statusTool],
    setup: (_config, context) => {
      sessionCleanup.setup(context)
    },
    teardown: async () => {
      // Forget every session's clock state. The fake clock lives in the transport session, which the
      // server stops before plugin teardown.
      sessionCleanup.teardown()
    },
  }
}

/** API 1.1 descriptor; the loader creates a fresh plugin instance for every server. */
export const clockPlugin: StagewrightPlugin = {
  name: CLOCK_NAMESPACE,
  version: CLOCK_PLUGIN_VERSION,
  coreVersionRange: '*',
  get tools() {
    return createClockPlugin().tools ?? []
  },
  get errorCodes() {
    return createClockPlugin().errorCodes ?? {}
  },
  introspection: CLOCK_INTROSPECTION,
  createInstance: createClockPlugin,
}

export default clockPlugin
