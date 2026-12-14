/**
 * Session registry — owns the live `TransportSession`s the server is driving and
 * maps each to the {@link ITransport} that produced it (so teardown calls the
 * right transport's `stop` / `forceKill`).
 *
 * ## Identity
 *
 * Sessions are keyed by the transport-assigned `session.id`, which is already a
 * stable, collision-free identifier (e.g. `pw-<uuid>`). The manager does NOT mint
 * a second competing id — a session's identity must survive across tool calls,
 * and re-deriving a positional number per call would break a handle the agent
 * reused (see the implementation invariants on stable identity).
 *
 * ## Resolution
 *
 * Most lifecycle/interaction tools accept an optional `sessionId`. {@link
 * SessionManager.resolve} centralises the "which session does this call mean"
 * rule so every tool behaves identically:
 *
 * | sessions live | sessionId given | result                                  |
 * |---------------|-----------------|-----------------------------------------|
 * | 0             | any             | throws `NOT_RUNNING`                     |
 * | 1             | omitted         | the only session                        |
 * | 1+            | given & present | that session                            |
 * | 1+            | given & absent  | throws `NOT_RUNNING` (that id is gone)   |
 * | 2+            | omitted         | throws `BAD_ARGUMENT` (ambiguous)        |
 *
 * Resolution failures throw a {@link StagewrightError}; the dispatcher maps it to
 * an error envelope, so tool handlers can simply call `resolve(...)` and let a
 * miss surface as a registered code.
 *
 * @module
 */

import { StagewrightError } from '../errors/registry.js'
import type { ITransport, SessionId, StopResult, TransportSession } from '../transports/types.js'
import type { Logger } from './logger.js'

/** Why a session was released from this manager. */
export type SessionEndReason = 'stop' | 'force_kill' | 'detach' | 'server_close'

/** A pre-disconnect lifecycle notification emitted while the session is still active/resolvable. */
export interface SessionEndingEvent {
  readonly sessionId: SessionId
  readonly reason: SessionEndReason
  /** True when the session launched and owns the Electron process; false for attach/inject. */
  readonly ownsProcess: boolean
}

/** An asynchronous observer run before transport teardown to restore target-process state. */
export type SessionEndingListener = (event: SessionEndingEvent) => void | Promise<void>

/** A post-release lifecycle notification for server-owned integrations. */
export interface SessionEndEvent {
  readonly sessionId: SessionId
  readonly reason: SessionEndReason
  readonly remainingSessionIds: readonly SessionId[]
}

/** An asynchronous observer that may discard state associated with a released session. */
export type SessionEndListener = (event: SessionEndEvent) => void | Promise<void>

/** Optional settings for {@link SessionManager}. */
export interface SessionManagerOptions {
  /** Optional logger for best-effort lifecycle hook warnings. */
  readonly logger?: Logger
  /** Upper bound (ms) per `onSessionEnding` listener before disconnect proceeds. */
  readonly sessionEndingTimeoutMs?: number
}

/** A live session plus the transport that owns its lifecycle. */
export interface ManagedSession {
  readonly id: SessionId
  readonly transport: ITransport
  readonly session: TransportSession
}

/** Upper bound for detaching a non-owned session during server shutdown. */
const DETACH_SHUTDOWN_BUDGET_MS = 3_000
/** Upper bound per `onSessionEnding` listener so slow cleanup never blocks disconnect. */
export const DEFAULT_SESSION_ENDING_TIMEOUT_MS = 2_000

async function runWithinBudget(work: () => Promise<void>, budgetMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work().then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), budgetMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * In-memory registry of active sessions. One instance is created per server and
 * threaded to every tool via the tool context.
 */
export class SessionManager {
  readonly #sessions = new Map<SessionId, ManagedSession>()
  readonly #ending = new Set<SessionId>()
  readonly #endingListeners = new Set<SessionEndingListener>()
  readonly #endListeners = new Set<SessionEndListener>()
  readonly #reconnectListeners = new Set<(sessionId: SessionId) => void>()
  readonly #reconnectSubscriptions = new Map<SessionId, () => void>()
  readonly #logger: Logger | undefined
  readonly #sessionEndingTimeoutMs: number

  constructor(opts: SessionManagerOptions = {}) {
    this.#logger = opts.logger
    this.#sessionEndingTimeoutMs = opts.sessionEndingTimeoutMs ?? DEFAULT_SESSION_ENDING_TIMEOUT_MS
  }

  /**
   * Record a freshly launched/attached/injected session. Returns the managed
   * entry. Throws `INTERNAL_ERROR` if the transport handed back an empty or
   * duplicate id (transport contract violations) so the bug surfaces loudly
   * rather than silently overwriting a live session.
   */
  register(transport: ITransport, session: TransportSession): ManagedSession {
    if (session.id === '') {
      throw new StagewrightError(
        'INTERNAL_ERROR',
        'Transport returned a session with an empty id.',
        { transport: transport.id },
      )
    }
    if (this.#sessions.has(session.id)) {
      throw new StagewrightError(
        'INTERNAL_ERROR',
        `Transport returned duplicate session id "${session.id}".`,
        { sessionId: session.id, transport: transport.id },
      )
    }
    const managed: ManagedSession = { id: session.id, transport, session }
    this.#sessions.set(session.id, managed)
    const unsubscribe = session.onReconnect?.(() => {
      if (this.#sessions.get(session.id)?.session !== session) return
      for (const listener of this.#reconnectListeners) listener(session.id)
    })
    if (unsubscribe !== undefined) this.#reconnectSubscriptions.set(session.id, unsubscribe)
    return managed
  }

  /** The managed session for `id`, or `undefined` if none. */
  get(id: SessionId): ManagedSession | undefined {
    return this.#sessions.get(id)
  }

  /** Whether a session with `id` is registered. */
  has(id: SessionId): boolean {
    return this.#sessions.has(id)
  }

  /** Number of live sessions. */
  get size(): number {
    return this.#sessions.size
  }

  /** Snapshot of all live sessions, in insertion order. */
  list(): readonly ManagedSession[] {
    return [...this.#sessions.values()]
  }

  /**
   * Observe an impending session disconnect before transport `detach`/`stop` runs, while the
   * session is still active and resolvable. Listeners are bounded by a timeout and isolated from
   * disconnect failures so slow or failing cleanup never blocks teardown.
   */
  onSessionEnding(listener: SessionEndingListener): () => void {
    this.#endingListeners.add(listener)
    return () => {
      this.#endingListeners.delete(listener)
    }
  }

  /**
   * Observe successful removal of a session from this server. Listeners are best-effort:
   * a plugin cleanup failure must not turn a completed stop/detach into a protocol error.
   */
  onSessionEnd(listener: SessionEndListener): () => void {
    this.#endListeners.add(listener)
    return () => {
      this.#endListeners.delete(listener)
    }
  }

  /** Observe a registered session transparently reconnecting after its connection dropped. */
  onSessionReconnect(listener: (sessionId: SessionId) => void): () => void {
    this.#reconnectListeners.add(listener)
    return () => {
      this.#reconnectListeners.delete(listener)
    }
  }

  /**
   * Resolve the session a tool call refers to. See the module table for the full
   * rule. Throws {@link StagewrightError} (`NOT_RUNNING` or `BAD_ARGUMENT`) on a
   * miss so the dispatcher can turn it into an error envelope.
   */
  resolve(sessionId?: string): ManagedSession {
    if (sessionId !== undefined) {
      const found = this.#sessions.get(sessionId)
      if (found === undefined) {
        throw new StagewrightError(
          'NOT_RUNNING',
          `No session with id "${sessionId}". It may have been stopped.`,
          { sessionId, available_sessions: this.#ids() },
        )
      }
      return found
    }
    if (this.#sessions.size === 0) {
      throw new StagewrightError('NOT_RUNNING', 'No Electron session is running. Launch one first.')
    }
    if (this.#sessions.size > 1) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        'Multiple sessions are running; pass sessionId to disambiguate.',
        { available_sessions: this.#ids() },
      )
    }
    // Exactly one session — return it. The iterator yields it; the size check
    // above guarantees it exists. If it somehow does not, the registry is
    // corrupt (an internal invariant violation), NOT a "no session" condition —
    // surface INTERNAL_ERROR so the agent does not mistakenly try to launch.
    const only = this.#sessions.values().next().value
    if (only === undefined) {
      throw new StagewrightError(
        'INTERNAL_ERROR',
        'Session registry reports size 1 but yielded no session.',
      )
    }
    return only
  }

  /**
   * Stop and forget the session `id`. Idempotent: a missing id is a no-op, and
   * the underlying `transport.stop` delegates to the session's idempotent
   * `dispose`. `force` routes to `transport.forceKill` (SIGKILL) instead of a
   * graceful stop; `timeoutMs` bounds the graceful close before the transport
   * escalates to SIGKILL on its own. The result reports whether escalation
   * happened, so callers can tell a graceful close from a forced reap. `detach` releases only
   * the connection and takes precedence over `force`; unlike the explicit detach tool it never
   * restores a failed initialization handle when disconnect rejects.
   */
  async remove(
    id: SessionId,
    opts: { readonly force?: boolean; readonly timeoutMs?: number; readonly detach?: boolean } = {},
  ): Promise<StopResult> {
    const managed = this.#sessions.get(id)
    if (managed === undefined || this.#ending.has(id)) return { escalated: false }
    const reason: SessionEndReason =
      opts.detach === true ? 'detach' : opts.force === true ? 'force_kill' : 'stop'
    this.#ending.add(id)
    try {
      await this.#notifySessionEnding(managed, reason)
      // Delete before transport teardown so a concurrent remove/disposeAll cannot double-stop.
      // The transport's stop escalates to SIGKILL on timeout, so releasing the id up front can
      // no longer orphan a process without a handle.
      this.#sessions.delete(id)
      // Cancelled initialization must forget its unpublished handle even if disconnect fails.
      // The explicit detach tool keeps its separate restore-on-failure semantics.
      if (opts.detach === true) {
        await managed.session.detach()
        return { escalated: false }
      }
      if (opts.force === true) {
        await managed.transport.forceKill(managed.session)
        return { escalated: false }
      }
      return await managed.transport.stop(
        managed.session,
        opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : undefined,
      )
    } finally {
      this.#sessions.delete(id)
      this.#ending.delete(id)
      await this.#notifySessionEnd(id, reason)
    }
  }

  /**
   * Release an attached/injected session without asking its app to stop. Pre-disconnect hooks run
   * while the session is still resolvable; the session is then removed before awaiting the
   * transport disconnect so concurrent callers cannot act through a handle that is being detached.
   * If the disconnect itself fails, the original managed entry is restored unless a new session
   * claimed the id in the meantime.
   */
  async detach(id: SessionId): Promise<void> {
    const managed = this.#sessions.get(id)
    if (managed === undefined || this.#ending.has(id)) {
      throw new StagewrightError(
        'NOT_RUNNING',
        `No session with id "${id}". It may have been stopped.`,
        {
          sessionId: id,
        },
      )
    }
    this.#ending.add(id)
    let detached = false
    try {
      await this.#notifySessionEnding(managed, 'detach')
      this.#sessions.delete(id)
      try {
        await managed.session.detach()
        detached = true
      } catch (cause) {
        if (!this.#sessions.has(id)) this.#sessions.set(id, managed)
        throw cause
      }
    } finally {
      this.#ending.delete(id)
    }
    if (detached) {
      await this.#notifySessionEnd(id, 'detach')
    }
  }

  /**
   * Stop every live session. Safe to call multiple times (the second call finds
   * an empty registry and does nothing) and safe under partial failure — every
   * session is attempted even if one rejects, and the registry is cleared
   * regardless so a retry never double-stops.
   */
  async disposeAll(opts?: { readonly detachBudgetMs?: number }): Promise<void> {
    const all = [...this.#sessions.values()].filter((m) => !this.#ending.has(m.id))
    if (all.length === 0) return
    for (const m of all) this.#ending.add(m.id)
    try {
      await Promise.all(all.map((m) => this.#notifySessionEnding(m, 'server_close')))
      for (const m of all) this.#sessions.delete(m.id)
      const detachBudgetMs = opts?.detachBudgetMs ?? DETACH_SHUTDOWN_BUDGET_MS
      await Promise.allSettled(
        all.map(async (m) => {
          if (!m.session.ownsProcess) {
            let detached = false
            try {
              detached = await runWithinBudget(
                () => Promise.resolve(m.session.detach()),
                detachBudgetMs,
              )
            } catch {
              detached = false
            }
            if (!detached) {
              await runWithinBudget(
                () => Promise.resolve(m.session.dispose()),
                detachBudgetMs,
              ).catch(() => {})
            }
            return
          }
          await m.transport.stop(m.session)
        }),
      )
    } finally {
      for (const m of all) {
        this.#sessions.delete(m.id)
        this.#ending.delete(m.id)
      }
    }
    await Promise.all(all.map((managed) => this.#notifySessionEnd(managed.id, 'server_close')))
  }

  #ids(): readonly string[] {
    return [...this.#sessions.keys()]
  }

  async #notifySessionEnding(managed: ManagedSession, reason: SessionEndReason): Promise<void> {
    if (this.#endingListeners.size === 0) return
    const event: SessionEndingEvent = {
      sessionId: managed.id,
      reason,
      ownsProcess: managed.session.ownsProcess,
    }
    await Promise.allSettled(
      [...this.#endingListeners].map(async (listener) => {
        try {
          const completed = await runWithinBudget(async () => {
            await listener(event)
          }, this.#sessionEndingTimeoutMs)
          if (!completed) {
            this.#logger?.warn('onSessionEnding listener timed out; proceeding with disconnect', {
              sessionId: managed.id,
              reason,
              timeoutMs: this.#sessionEndingTimeoutMs,
            })
          }
        } catch (err) {
          this.#logger?.warn('onSessionEnding listener failed; proceeding with disconnect', {
            sessionId: managed.id,
            reason,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }),
    )
  }

  async #notifySessionEnd(sessionId: SessionId, reason: SessionEndReason): Promise<void> {
    this.#reconnectSubscriptions.get(sessionId)?.()
    this.#reconnectSubscriptions.delete(sessionId)
    const event: SessionEndEvent = {
      sessionId,
      reason,
      remainingSessionIds: this.#ids(),
    }
    await Promise.allSettled(
      [...this.#endListeners].map(async (listener) => {
        await listener(event)
      }),
    )
  }
}
