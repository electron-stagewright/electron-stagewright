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
import { DEFAULT_SESSION_ENDING_TIMEOUT_MS } from '../plugins/types.js'
import type { ITransport, SessionId, StopResult, TransportSession } from '../transports/types.js'
import type { Logger } from './logger.js'

export { DEFAULT_SESSION_ENDING_TIMEOUT_MS }

/** Why a session was released from this manager. */
export type SessionEndReason = 'stop' | 'force_kill' | 'detach' | 'server_close'

/** Settled outcome of an in-flight session teardown observed through {@link SessionManager.ending}. */
export type SessionEndingOutcome =
  | { readonly ok: true; readonly escalated?: boolean }
  | { readonly ok: false; readonly error: unknown }

/** Metadata for a session whose teardown is currently in flight. */
export interface InflightSessionEnding {
  readonly id: SessionId
  readonly reason: SessionEndReason
  readonly outcome: Promise<SessionEndingOutcome>
}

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

/** Launch parameters retained for a launched session (e.g. spawning a second instance). */
export interface SessionLaunchMetadata {
  readonly executablePath?: string
  readonly appPath?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  /** Switches the transport added to the primary launch; replayed verbatim, never agent-supplied. */
  readonly transportArgs?: readonly string[]
}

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
  /** Present for sessions created by `electron_launch`; absent for attach/inject. */
  readonly launch?: SessionLaunchMetadata
}

/** Upper bound for detaching a non-owned session during server shutdown. */
const DETACH_SHUTDOWN_BUDGET_MS = 3_000
/** Maximum signed 32-bit timer delay accepted by Node's `setTimeout`. */
const MAX_TIMER_MS = 2_147_483_647

async function runWithinBudget(work: () => Promise<void>, budgetMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const workPromise = work().then(
    () => true,
    (err: unknown) => {
      // Swallow post-timeout rejections so an abandoned cleanup never causes an unhandledRejection.
      if (timedOut) return false
      throw err
    },
  )
  try {
    return await Promise.race([
      workPromise,
      new Promise<false>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          resolve(false)
        }, budgetMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function awaitEndingOutcome(
  outcome: Promise<SessionEndingOutcome>,
  timeoutMs: number | undefined,
): Promise<
  { readonly timedOut: true } | { readonly timedOut: false; readonly outcome: SessionEndingOutcome }
> {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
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

/**
 * In-memory registry of active sessions. One instance is created per server and
 * threaded to every tool via the tool context.
 */
export class SessionManager {
  readonly #sessions = new Map<SessionId, ManagedSession>()
  readonly #ending = new Map<SessionId, Promise<void>>()
  readonly #endingMeta = new Map<SessionId, InflightSessionEnding>()
  readonly #endingListeners = new Set<SessionEndingListener>()
  readonly #endListeners = new Set<SessionEndListener>()
  readonly #reconnectListeners = new Set<(sessionId: SessionId) => void>()
  readonly #reconnectSubscriptions = new Map<SessionId, () => void>()
  readonly #logger: Logger | undefined
  readonly #sessionEndingTimeoutMs: number

  constructor(opts: SessionManagerOptions = {}) {
    this.#logger = opts.logger
    if (opts.sessionEndingTimeoutMs !== undefined) {
      if (!Number.isFinite(opts.sessionEndingTimeoutMs) || opts.sessionEndingTimeoutMs <= 0) {
        throw new StagewrightError(
          'BAD_ARGUMENT',
          `sessionEndingTimeoutMs must be a positive finite number, got ${String(opts.sessionEndingTimeoutMs)}.`,
        )
      }
      this.#sessionEndingTimeoutMs = Math.min(opts.sessionEndingTimeoutMs, MAX_TIMER_MS)
    } else {
      this.#sessionEndingTimeoutMs = DEFAULT_SESSION_ENDING_TIMEOUT_MS
    }
  }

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

  /** Snapshot of sessions whose teardown is currently in flight. */
  ending(): readonly InflightSessionEnding[] {
    return [...this.#endingMeta.values()]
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
    let lastOutcome: SessionEndingOutcome | undefined
    while (this.#ending.has(id)) {
      const inflightMeta = this.#endingMeta.get(id)
      const inflight = this.#ending.get(id)
      if (inflightMeta !== undefined) {
        const joined = await awaitEndingOutcome(inflightMeta.outcome, opts.timeoutMs)
        if (joined.timedOut) {
          throw new StagewrightError(
            'OPERATION_TIMEOUT',
            `Timed out waiting for in-flight teardown of session "${id}".`,
            { sessionId: id },
          )
        }
        lastOutcome = joined.outcome
      } else if (inflight !== undefined) {
        await inflight
      }
    }
    const managed = this.#sessions.get(id)
    if (managed === undefined) {
      if (lastOutcome !== undefined) {
        if (!lastOutcome.ok) throw lastOutcome.error
        return { escalated: lastOutcome.escalated === true }
      }
      return { escalated: false }
    }
    const reason: SessionEndReason =
      opts.detach === true ? 'detach' : opts.force === true ? 'force_kill' : 'stop'
    const endingBudgetMs =
      opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.min(this.#sessionEndingTimeoutMs, opts.timeoutMs, MAX_TIMER_MS)
        : this.#sessionEndingTimeoutMs
    let resolveEnding!: () => void
    const endingPromise = new Promise<void>((resolve) => {
      resolveEnding = resolve
    })
    let resolveOutcome!: (outcome: SessionEndingOutcome) => void
    const outcomePromise = new Promise<SessionEndingOutcome>((resolve) => {
      resolveOutcome = resolve
    })
    const endingMeta: InflightSessionEnding = { id, reason, outcome: outcomePromise }
    this.#ending.set(id, endingPromise)
    this.#endingMeta.set(id, endingMeta)
    let finalOutcome: SessionEndingOutcome = { ok: true, escalated: false }
    try {
      await this.#notifySessionEnding(managed, reason, endingBudgetMs)
      // Delete before transport teardown so a concurrent remove/disposeAll cannot double-stop.
      // The transport's stop escalates to SIGKILL on timeout, so releasing the id up front can
      // no longer orphan a process without a handle.
      if (this.#sessions.get(id) === managed) this.#sessions.delete(id)
      // Cancelled initialization must forget its unpublished handle even if disconnect fails.
      // The explicit detach tool keeps its separate restore-on-failure semantics.
      if (opts.detach === true) {
        await managed.session.detach()
        finalOutcome = { ok: true, escalated: false }
        return { escalated: false }
      }
      if (opts.force === true) {
        await managed.transport.forceKill(managed.session)
        finalOutcome = { ok: true, escalated: false }
        return { escalated: false }
      }
      const result = await managed.transport.stop(
        managed.session,
        opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : undefined,
      )
      finalOutcome = { ok: true, escalated: result.escalated }
      return result
    } catch (err) {
      finalOutcome = { ok: false, error: err }
      throw err
    } finally {
      if (this.#sessions.get(id) === managed) this.#sessions.delete(id)
      if (this.#ending.get(id) === endingPromise) this.#ending.delete(id)
      try {
        await this.#notifySessionEnd(id, reason)
      } finally {
        if (this.#endingMeta.get(id) === endingMeta) this.#endingMeta.delete(id)
        resolveOutcome(finalOutcome)
        resolveEnding()
      }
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
    let resolveEnding!: () => void
    const endingPromise = new Promise<void>((resolve) => {
      resolveEnding = resolve
    })
    let resolveOutcome!: (outcome: SessionEndingOutcome) => void
    const outcomePromise = new Promise<SessionEndingOutcome>((resolve) => {
      resolveOutcome = resolve
    })
    const endingMeta: InflightSessionEnding = { id, reason: 'detach', outcome: outcomePromise }
    this.#ending.set(id, endingPromise)
    this.#endingMeta.set(id, endingMeta)
    let detached = false
    let finalOutcome: SessionEndingOutcome = { ok: true }
    try {
      await this.#notifySessionEnding(managed, 'detach')
      if (this.#sessions.get(id) === managed) this.#sessions.delete(id)
      try {
        await managed.session.detach()
        detached = true
      } catch (cause) {
        if (!this.#sessions.has(id)) this.#sessions.set(id, managed)
        throw cause
      }
    } catch (err) {
      finalOutcome = { ok: false, error: err }
      throw err
    } finally {
      if (this.#ending.get(id) === endingPromise) this.#ending.delete(id)
      try {
        if (detached) {
          await this.#notifySessionEnd(id, 'detach')
        }
      } finally {
        if (this.#endingMeta.get(id) === endingMeta) this.#endingMeta.delete(id)
        resolveOutcome(finalOutcome)
        resolveEnding()
      }
    }
  }

  /**
   * Stop every live session. Safe to call multiple times (the second call finds
   * an empty registry and does nothing) and safe under partial failure — every
   * session is attempted even if one rejects, and the registry is cleared
   * regardless so a retry never double-stops.
   */
  async disposeAll(opts?: { readonly detachBudgetMs?: number }): Promise<void> {
    const detachBudgetMs = opts?.detachBudgetMs ?? DETACH_SHUTDOWN_BUDGET_MS
    const endingBudgetMs = Math.max(
      0,
      Math.min(this.#sessionEndingTimeoutMs, detachBudgetMs, MAX_TIMER_MS),
    )
    while (true) {
      const inflight = [...this.#ending.values()]
      const all = [...this.#sessions.values()].filter((m) => !this.#ending.has(m.id))
      if (all.length === 0) {
        if (inflight.length === 0) return
        await Promise.allSettled(inflight)
        continue
      }
      const entries = all.map((managed) => {
        let resolveEnding!: () => void
        const endingPromise = new Promise<void>((resolve) => {
          resolveEnding = resolve
        })
        let resolveOutcome!: (outcome: SessionEndingOutcome) => void
        const outcomePromise = new Promise<SessionEndingOutcome>((resolve) => {
          resolveOutcome = resolve
        })
        const endingMeta: InflightSessionEnding = {
          id: managed.id,
          reason: 'server_close',
          outcome: outcomePromise,
        }
        this.#ending.set(managed.id, endingPromise)
        this.#endingMeta.set(managed.id, endingMeta)
        return {
          managed,
          endingPromise,
          endingMeta,
          resolveEnding,
          resolveOutcome,
          outcome: { ok: true, escalated: false } as SessionEndingOutcome,
        }
      })
      try {
        await Promise.allSettled([
          ...inflight,
          ...entries.map(async (entry) => {
            const m = entry.managed
            try {
              await this.#notifySessionEnding(m, 'server_close', endingBudgetMs)
              if (this.#sessions.get(m.id) === m) this.#sessions.delete(m.id)
              if (!m.session.ownsProcess) {
                let detached = false
                let detachError: unknown
                try {
                  detached = await runWithinBudget(
                    () => Promise.resolve(m.session.detach()),
                    detachBudgetMs,
                  )
                } catch (err) {
                  detachError = err
                  detached = false
                }
                if (!detached) {
                  let disposed = false
                  let disposeError: unknown
                  try {
                    disposed = await runWithinBudget(
                      () => Promise.resolve(m.session.dispose()),
                      detachBudgetMs,
                    )
                  } catch (err) {
                    disposeError = err
                    disposed = false
                  }
                  if (disposeError !== undefined || detachError !== undefined) {
                    entry.outcome = { ok: false, error: disposeError ?? detachError }
                  } else if (!disposed) {
                    entry.outcome = {
                      ok: false,
                      error: new StagewrightError(
                        'OPERATION_TIMEOUT',
                        'Session shutdown timed out during server close.',
                      ),
                    }
                  }
                }
                return
              }
              try {
                const result = await m.transport.stop(m.session)
                entry.outcome = { ok: true, escalated: result.escalated }
              } catch (err) {
                entry.outcome = { ok: false, error: err }
              }
            } catch (err) {
              entry.outcome = { ok: false, error: err }
            } finally {
              if (this.#sessions.get(m.id) === m) this.#sessions.delete(m.id)
            }
          }),
        ])
      } finally {
        for (const { managed, endingPromise } of entries) {
          if (this.#sessions.get(managed.id) === managed) this.#sessions.delete(managed.id)
          if (this.#ending.get(managed.id) === endingPromise) this.#ending.delete(managed.id)
        }
        try {
          await Promise.all(
            entries.map(({ managed }) => this.#notifySessionEnd(managed.id, 'server_close')),
          )
        } finally {
          for (const entry of entries) {
            if (this.#endingMeta.get(entry.managed.id) === entry.endingMeta) {
              this.#endingMeta.delete(entry.managed.id)
            }
            entry.resolveOutcome(entry.outcome)
            entry.resolveEnding()
          }
        }
      }
    }
  }

  #ids(): readonly string[] {
    return [...this.#sessions.keys()]
  }

  async #notifySessionEnding(
    managed: ManagedSession,
    reason: SessionEndReason,
    timeoutMs: number = this.#sessionEndingTimeoutMs,
  ): Promise<void> {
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
          }, timeoutMs)
          if (!completed) {
            this.#logger?.warn('onSessionEnding listener timed out; proceeding with disconnect', {
              sessionId: managed.id,
              reason,
              timeoutMs,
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
