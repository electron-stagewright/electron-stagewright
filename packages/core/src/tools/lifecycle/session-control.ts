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
import { withProgressPhases } from '../../server/progress.js'
import { type AnyToolDefinition, defineTool } from '../types.js'

const sessionOnly = z.object({
  sessionId: z
    .string()
    .optional()
    .describe('Target session id. Omit when a single session is running.'),
})

const stopInput = z.object({
  sessionId: z
    .string()
    .optional()
    .describe('Target session id. Omit when a single session is running.'),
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

/** `electron_stop` — graceful or forced shutdown of a session. */
export const stopTool: AnyToolDefinition = defineTool({
  name: 'electron_stop',
  title: 'Stop Electron app',
  description: [
    'Stop a session and release it. Defaults to graceful close, escalating to SIGKILL after timeoutMs',
    '(default 10s, reported as escalated: true). Pass force: true for immediate SIGKILL.',
    'Returns: { ok, session_id, stopped: true, escalated, forced }.',
    'Errors: NOT_RUNNING (no such session; not retryable), BAD_ARGUMENT (multiple sessions or force+timeoutMs).',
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
      const managed = ctx.sessions.resolve(args.sessionId)
      const forced = args.force === true
      let escalated = false
      try {
        phase(forced ? 'Force-killing Electron session' : 'Stopping Electron session')
        const result = await ctx.sessions.remove(managed.id, {
          ...(forced ? { force: true } : {}),
          ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        })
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
    'Disconnect from an attached or injected app without stopping it. Launch-owned sessions cannot',
    'detach — use electron_stop instead. Returns: { ok, session_id, detached: true }.',
    'Errors: TRANSPORT_UNSUPPORTED (launch-owned session; not retryable), NOT_RUNNING, BAD_ARGUMENT.',
  ].join(' '),
  inputSchema: sessionOnly,
  operationType: 'command',
  handler: async (args, ctx) => {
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
