/**
 * Session-teardown tools: `electron_stop` (graceful or forced SIGKILL) and
 * `electron_detach`.
 *
 * `stop` routes through the session manager's idempotent removal. `detach`
 * releases an attached/injected transport session without asking the app to
 * stop; launch-owned sessions remain honest about not supporting ownership transfer.
 *
 * @module
 */

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import { type ErrorCode, StagewrightError } from '../../errors/registry.js'
import { withProgressPhases } from '../../server/progress.js'
import type {
  InflightSessionEnding,
  SessionEndReason,
  SessionEndingOutcome,
} from '../../server/session-manager.js'
import { type AnyToolDefinition, type ToolContext, defineTool } from '../types.js'

interface StoppedSessionEntry {
  readonly session_id: string
  readonly escalated: boolean
  readonly ended_by?: SessionEndReason
}

interface DetachedSessionEntry {
  readonly session_id: string
  readonly detached: boolean
  readonly ended_by?: SessionEndReason
}

interface FailedSessionEntry {
  readonly session_id: string
  readonly code: ErrorCode
  readonly error: string
}

const detachInput = z.object({
  sessionId: z
    .string()
    .optional()
    .describe('Target session id. Omit when a single session is running.'),
  all: z
    .boolean()
    .optional()
    .describe('Detach all sessions managed by this server. Invalid with sessionId.'),
})

const stopInput = z.object({
  sessionId: z
    .string()
    .optional()
    .describe('Target session id. Omit when a single session is running.'),
  all: z
    .boolean()
    .optional()
    .describe('Stop all sessions managed by this server. Invalid with sessionId.'),
  force: z
    .boolean()
    .optional()
    .describe('Immediate SIGKILL without graceful close. Default false.'),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Graceful-close budget in ms before SIGKILL escalation (default 10000). Invalid with force: true.',
    ),
})

function remainingSessionIds(ctx: ToolContext): string[] {
  return [
    ...new Set([
      ...ctx.sessions.list().map((managed) => managed.id),
      ...ctx.sessions.ending().map((pending) => pending.id),
    ]),
  ]
}

function classifyFailure(err: unknown): { readonly code: ErrorCode; readonly error: string } {
  if (err instanceof StagewrightError) {
    return { code: err.code, error: err.message }
  }
  return {
    code: 'INTERNAL_ERROR',
    error: err instanceof Error ? err.message : String(err),
  }
}

function pickSharedErrorCode(failed: readonly FailedSessionEntry[]): ErrorCode {
  const first = failed[0]?.code
  if (first === undefined) return 'INTERNAL_ERROR'
  return failed.every((entry) => entry.code === first) ? first : 'INTERNAL_ERROR'
}

const MAX_TIMER_MS = 2_147_483_647

async function awaitOutcomeWithTimeout(
  outcome: Promise<SessionEndingOutcome>,
  timeoutMs: number | undefined,
): Promise<
  { readonly timedOut: true } | { readonly timedOut: false; readonly outcome: SessionEndingOutcome }
> {
  if (timeoutMs === undefined) {
    return { timedOut: false, outcome: await outcome }
  }
  const delayMs = Math.min(timeoutMs, MAX_TIMER_MS)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      outcome.then((settled) => ({ timedOut: false as const, outcome: settled })),
      new Promise<{ readonly timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          resolve({ timedOut: true })
        }, delayMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** `electron_stop` — graceful or forced shutdown of a session or all managed sessions. */
export const stopTool: AnyToolDefinition = defineTool({
  name: 'electron_stop',
  title: 'Stop Electron app',
  description: [
    'Stop a session (or all managed sessions with all: true) and release it. Defaults to graceful close,',
    'escalating to SIGKILL after timeoutMs (default 10s, escalated: true). Pass force: true for immediate SIGKILL.',
    'Returns: { ok, session_id, stopped: true, escalated, forced } or { ok, all: true, stopped: true, escalated, forced, sessions }.',
    'Errors: NOT_RUNNING (single mode), BAD_ARGUMENT (multiple sessions without all, all+sessionId, or force+timeoutMs).',
  ].join(' '),
  inputSchema: stopInput,
  operationType: 'command',
  // Ends the session and closes the app — a destructive, non-undoable action.
  annotations: { destructiveHint: true },
  handler: async (args, ctx) =>
    withProgressPhases({ reporter: ctx.progress }, async (phase) => {
      if (args.force === true && args.timeoutMs !== undefined) {
        return makeError('BAD_ARGUMENT', {
          message: 'timeoutMs cannot be combined with force: true.',
          startedAt: ctx.startedAt,
          now: ctx.now,
          ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
        })
      }
      if (args.all === true && args.sessionId !== undefined) {
        return makeError('BAD_ARGUMENT', {
          message: 'all: true cannot be combined with sessionId.',
          startedAt: ctx.startedAt,
          now: ctx.now,
          session_id: args.sessionId,
        })
      }

      const forced = args.force === true
      const removeOpts = {
        ...(forced ? { force: true } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
      }

      if (args.all === true) {
        const inflight = ctx.sessions.ending()
        const inflightIds = new Set(inflight.map((entry) => entry.id))
        const active = ctx.sessions.list().filter((managed) => !inflightIds.has(managed.id))
        if (active.length === 0 && inflight.length === 0) {
          return makeSuccess(
            { all: true, stopped: true, forced, escalated: false, sessions: [] },
            { startedAt: ctx.startedAt, now: ctx.now },
          )
        }

        phase(forced ? 'Force-killing Electron sessions' : 'Stopping Electron sessions')
        const stoppedSessions: StoppedSessionEntry[] = []
        const failed: FailedSessionEntry[] = []

        const stopActive = async (id: string): Promise<void> => {
          try {
            const result = await ctx.sessions.remove(id, removeOpts)
            stoppedSessions.push({ session_id: id, escalated: result.escalated })
          } catch (err) {
            failed.push({ session_id: id, ...classifyFailure(err) })
          } finally {
            ctx.snapshots.clear(id)
          }
        }

        const joinInflight = async (pending: InflightSessionEnding): Promise<void> => {
          const joined = await awaitOutcomeWithTimeout(pending.outcome, args.timeoutMs)
          if (joined.timedOut) {
            failed.push({
              session_id: pending.id,
              code: 'OPERATION_TIMEOUT',
              error: 'Session teardown is still pending.',
            })
            return
          }
          const { outcome } = joined
          if (pending.reason === 'detach') {
            if (!outcome.ok && ctx.sessions.has(pending.id)) {
              await stopActive(pending.id)
              return
            }
            if (outcome.ok) {
              ctx.snapshots.clear(pending.id)
              stoppedSessions.push({
                session_id: pending.id,
                escalated: false,
                ended_by: 'detach',
              })
              return
            }
          }
          ctx.snapshots.clear(pending.id)
          if (outcome.ok) {
            stoppedSessions.push({
              session_id: pending.id,
              escalated: outcome.escalated === true,
            })
          } else {
            failed.push({ session_id: pending.id, ...classifyFailure(outcome.error) })
          }
        }

        await Promise.all([
          ...active.map((managed) => stopActive(managed.id)),
          ...inflight.map((pending) => joinInflight(pending)),
        ])

        if (failed.length > 0) {
          const remaining = remainingSessionIds(ctx)
          const remainingSet = new Set(remaining)
          const hasUntrackedFailure = failed.some((entry) => !remainingSet.has(entry.session_id))
          const message = hasUntrackedFailure
            ? `Failed to stop ${failed.length} session(s). Failed stops were removed from the registry and are not retryable by sessionId; the OS process may still be alive.`
            : `Failed to stop ${failed.length} session(s); teardown is still pending.`
          return makeError(pickSharedErrorCode(failed), {
            message,
            details: {
              all: true,
              stopped: stoppedSessions,
              failed,
              remaining_sessions: remaining,
            },
            startedAt: ctx.startedAt,
            now: ctx.now,
          })
        }

        return makeSuccess(
          {
            all: true,
            stopped: true,
            forced,
            escalated: stoppedSessions.some((entry) => entry.escalated),
            sessions: stoppedSessions,
          },
          { startedAt: ctx.startedAt, now: ctx.now },
        )
      }

      const managed = ctx.sessions.resolve(args.sessionId)
      let escalated = false
      try {
        phase(forced ? 'Force-killing Electron session' : 'Stopping Electron session')
        const result = await ctx.sessions.remove(managed.id, removeOpts)
        escalated = result.escalated
      } finally {
        ctx.snapshots.clear(managed.id)
      }
      return makeSuccess(
        { session_id: managed.id, stopped: true, escalated, forced },
        { startedAt: ctx.startedAt, now: ctx.now, session_id: managed.id },
      )
    }),
})

/**
 * `electron_detach` — disconnect without stopping. CDP and Injector sessions
 * release their sockets and leave the app process alive. A launch-owned session
 * rejects at its transport boundary because its connection owns the app.
 */
export const detachTool: AnyToolDefinition = defineTool({
  name: 'electron_detach',
  title: 'Detach from Electron app',
  description: [
    'Disconnect from an attached or injected app (or all managed sessions with all: true) without stopping it.',
    'Launch-owned sessions cannot detach — use electron_stop instead.',
    'Returns: { ok, session_id, detached: true } or { ok, all: true, detached: true, sessions }.',
    'Errors: TRANSPORT_UNSUPPORTED (launch-owned; not retryable), NOT_RUNNING (single mode), BAD_ARGUMENT.',
  ].join(' '),
  inputSchema: detachInput,
  operationType: 'command',
  handler: async (args, ctx) => {
    if (args.all === true && args.sessionId !== undefined) {
      return makeError('BAD_ARGUMENT', {
        message: 'all: true cannot be combined with sessionId.',
        startedAt: ctx.startedAt,
        now: ctx.now,
        session_id: args.sessionId,
      })
    }

    if (args.all === true) {
      const inflight = ctx.sessions.ending()
      const inflightIds = new Set(inflight.map((entry) => entry.id))
      const active = ctx.sessions.list().filter((managed) => !inflightIds.has(managed.id))
      if (active.length === 0 && inflight.length === 0) {
        return makeSuccess(
          { all: true, detached: true, sessions: [] },
          { startedAt: ctx.startedAt, now: ctx.now },
        )
      }

      const detachedSessions: DetachedSessionEntry[] = []
      const failed: FailedSessionEntry[] = []

      const joinInflight = async (pending: InflightSessionEnding): Promise<void> => {
        const outcome = await pending.outcome
        if (outcome.ok) {
          ctx.snapshots.clear(pending.id)
          detachedSessions.push(
            pending.reason === 'detach'
              ? { session_id: pending.id, detached: true }
              : { session_id: pending.id, detached: false, ended_by: pending.reason },
          )
        } else {
          failed.push({ session_id: pending.id, ...classifyFailure(outcome.error) })
        }
      }

      const detachActive = async (id: string): Promise<void> => {
        try {
          await ctx.sessions.detach(id)
          ctx.snapshots.clear(id)
          detachedSessions.push({ session_id: id, detached: true })
        } catch (err) {
          if (err instanceof StagewrightError && err.code === 'NOT_RUNNING') {
            const raced = ctx.sessions.ending().find((entry) => entry.id === id)
            if (raced !== undefined) {
              await joinInflight(raced)
            }
            return
          }
          failed.push({ session_id: id, ...classifyFailure(err) })
        }
      }

      await Promise.all([
        ...active.map((managed) => detachActive(managed.id)),
        ...inflight.map((pending) => joinInflight(pending)),
      ])

      if (failed.length > 0) {
        const code = pickSharedErrorCode(failed)
        return makeError(code, {
          message: `Failed to detach ${failed.length} session(s).`,
          details: {
            all: true,
            detached: detachedSessions,
            failed,
            remaining_sessions: remainingSessionIds(ctx),
          },
          ...(code === 'TRANSPORT_UNSUPPORTED'
            ? { next_actions: ['electron_stop({ all: true })'] }
            : {}),
          startedAt: ctx.startedAt,
          now: ctx.now,
        })
      }

      return makeSuccess(
        { all: true, detached: true, sessions: detachedSessions },
        { startedAt: ctx.startedAt, now: ctx.now },
      )
    }

    const managed = ctx.sessions.resolve(args.sessionId)
    await ctx.sessions.detach(managed.id)
    ctx.snapshots.clear(managed.id)
    return makeSuccess(
      { session_id: managed.id, detached: true },
      {
        startedAt: ctx.startedAt,
        now: ctx.now,
        session_id: managed.id,
      },
    )
  },
})
