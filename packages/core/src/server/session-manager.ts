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

/** Why a session was released from this manager. */
export type SessionEndReason = 'stop' | 'force_kill' | 'detach' | 'server_close'

/** A post-release lifecycle notification for server-owned integrations. */
export interface SessionEndEvent {
  readonly sessionId: SessionId
  readonly reason: SessionEndReason
  readonly remainingSessionIds: readonly SessionId[]
}

/** An asynchronous observer that may discard state associated with a released session. */
export type SessionEndListener = (event: SessionEndEvent) => void | Promise<void>

/** A pre-release notification fired while the transport connection is still live. */
export interface BeforeSessionEndEvent {
  readonly sessionId: SessionId
  readonly reason: SessionEndReason
  /** Aborted when the pre-release budget expires so hung listeners can cancel cleanly. */
  readonly signal?: AbortSignal
}

/** A best-effort hook run before graceful stop, detach, or server close disconnects the session. */
export type BeforeSessionEndListener = (event: BeforeSessionEndEvent) => void | Promise<void>

/** Launch parameters retained for a launched session (e.g. spawning a second instance). */
export interface SessionLaunchMetadata {
  readonly executablePath?: string
  readonly appPath?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
}

/** A live session plus the transport that owns its lifecycle. */
export interface ManagedSession {
  readonly id: SessionId
  readonly transport: ITransport
  readonly session: TransportSession
  /** Present for sessions created by `electron_launch`; absent for attach/inject. */
  readonly launch?: SessionLaunchMetadata
}

/** Upper bound for detaching a non-owned session during server shutdown. */
const DETACH_SHUTDOWN_BUDGET_MS = 3_000
/** Upper bound for pre-release hooks so a hung app cannot stall stop/detach. */
const BEFORE_SESSION_END_BUDGET_MS = 2_000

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
  readonly #beforeEndListeners = new Set<BeforeSessionEndListener>()
  readonly #endListeners = new Set<SessionEndListener>()
  readonly #reconnectListeners = new Set<(sessionId: SessionId) => void>()
  readonly #reconnectSubscriptions = new Map<SessionId, () => void>()

  /**
   * Record a freshly launched/attached/injected session. Returns the managed
   * entry. Throws `INTERNAL_ERROR` if the transport handed back an empty or
   * duplicate id (transport contract violations) so the bug surfaces loudly
   * rather than silently overwriting a live session.
   */
  register(
    transport: ITransport,
    session: TransportSession,
    launch?: SessionLaunchMetadata,
  ): ManagedSession {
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
    const managed: ManagedSession = {
      id: session.id,
      transport,
      session,
      ...(launch !== undefined ? { launch } : {}),
    }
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
   * Observe imminent release of a session while its transport connection is still live (graceful
   * stop, detach of a non-owned session, or server close — skipped on forced SIGKILL). The session
   * is already removed from the registry to block new calls; listeners must use their retained
   * handle and be idempotent (a failed detach can keep the session live for a later release).
   * Bounded by a short timeout whose expiry aborts `event.signal`.
   */
  onBeforeSessionEnd(listener: BeforeSessionEndListener): () => void {
    this.#beforeEndListeners.add(listener)
    return () => {
      this.#beforeEndListeners.delete(listener)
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
    if (managed === undefined) return { escalated: false }
    // Delete first so a concurrent remove/disposeAll cannot double-stop. The
    // transport's stop escalates to SIGKILL on timeout, so releasing the id up
    // front can no longer orphan a process without a handle.
    this.#sessions.delete(id)
    try {
      // Cancelled initialization must forget its unpublished handle even if disconnect fails.
      // The explicit detach tool keeps its separate restore-on-failure semantics.
      if (opts.detach === true) {
        if (!managed.session.ownsProcess) {
          await this.#notifyBeforeSessionEnd(id, 'detach')
        }
        await managed.session.detach()
        return { escalated: false }
      }
      if (opts.force === true) {
        await managed.transport.forceKill(managed.session)
        return { escalated: false }
      }
      if (opts.timeoutMs !== undefined) {
        const hookBudgetMs = Math.min(
          BEFORE_SESSION_END_BUDGET_MS,
          Math.max(1, Math.floor(opts.timeoutMs / 2)),
        )
        const startedAt = Date.now()
        await this.#notifyBeforeSessionEnd(id, 'stop', hookBudgetMs)
        const remainingTimeoutMs = Math.max(1, opts.timeoutMs - (Date.now() - startedAt))
        return await managed.transport.stop(managed.session, { timeoutMs: remainingTimeoutMs })
      }
      await this.#notifyBeforeSessionEnd(id, 'stop')
      return await managed.transport.stop(managed.session)
    } finally {
      await this.#notifySessionEnd(
        id,
        opts.detach === true ? 'detach' : opts.force === true ? 'force_kill' : 'stop',
      )
    }
  }

  /**
   * Release an attached/injected session without asking its app to stop. The
   * session is removed before awaiting the transport disconnect so concurrent
   * callers cannot act through a handle that is being detached. If the
   * disconnect itself fails, the original managed entry is restored unless a
   * new session claimed the id in the meantime.
   */
  async detach(id: SessionId): Promise<void> {
    const managed = this.#sessions.get(id)
    if (managed === undefined) {
      throw new StagewrightError(
        'NOT_RUNNING',
        `No session with id "${id}". It may have been stopped.`,
        {
          sessionId: id,
        },
      )
    }
    this.#sessions.delete(id)
    try {
      // Launch-owned sessions reject detach with TRANSPORT_UNSUPPORTED and stay live; only run
      // pre-release restoration for sessions that can actually detach.
      if (!managed.session.ownsProcess) {
        await this.#notifyBeforeSessionEnd(id, 'detach')
      }
      await managed.session.detach()
    } catch (cause) {
      if (!this.#sessions.has(id)) this.#sessions.set(id, managed)
      throw cause
    }
    await this.#notifySessionEnd(id, 'detach')
  }

  /**
   * Stop every live session. Safe to call multiple times (the second call finds
   * an empty registry and does nothing) and safe under partial failure — every
   * session is attempted even if one rejects, and the registry is cleared
   * regardless so a retry never double-stops.
   */
  async disposeAll(opts?: { readonly detachBudgetMs?: number }): Promise<void> {
    const all = [...this.#sessions.values()]
    this.#sessions.clear()
    const detachBudgetMs = opts?.detachBudgetMs ?? DETACH_SHUTDOWN_BUDGET_MS
    await Promise.allSettled(
      all.map(async (m) => {
        if (!m.session.ownsProcess) {
          const hookBudgetMs = Math.min(
            BEFORE_SESSION_END_BUDGET_MS,
            Math.max(1, Math.floor(detachBudgetMs / 2)),
          )
          const startedAt = Date.now()
          await this.#notifyBeforeSessionEnd(m.id, 'server_close', hookBudgetMs)
          const remainingBudgetMs = Math.max(1, detachBudgetMs - (Date.now() - startedAt))
          let detached = false
          try {
            detached = await runWithinBudget(
              () => Promise.resolve(m.session.detach()),
              remainingBudgetMs,
            )
          } catch {
            detached = false
          }
          if (!detached) {
            await runWithinBudget(
              () => Promise.resolve(m.session.dispose()),
              remainingBudgetMs,
            ).catch(() => {})
          }
          return
        }
        await this.#notifyBeforeSessionEnd(m.id, 'server_close')
        await m.transport.stop(m.session)
      }),
    )
    await Promise.all(all.map((managed) => this.#notifySessionEnd(managed.id, 'server_close')))
  }

  #ids(): readonly string[] {
    return [...this.#sessions.keys()]
  }

  async #notifyBeforeSessionEnd(
    sessionId: SessionId,
    reason: SessionEndReason,
    budgetMs: number = BEFORE_SESSION_END_BUDGET_MS,
  ): Promise<void> {
    if (this.#beforeEndListeners.size === 0) return
    const controller = new AbortController()
    const event: BeforeSessionEndEvent = { sessionId, reason, signal: controller.signal }
    const completed = await runWithinBudget(async () => {
      await Promise.allSettled(
        [...this.#beforeEndListeners].map(async (listener) => {
          await listener(event)
        }),
      )
    }, budgetMs)
    if (!completed) controller.abort()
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
