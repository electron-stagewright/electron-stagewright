/**
 * Compact server-status state.
 *
 * This is deliberately a small, server-owned projection rather than a log or
 * telemetry store. It remembers only the most recent stable error code for each
 * live session plus the most recent failure that cannot be attributed to a live
 * session; the status tool resolves volatile renderer information directly from
 * the session when queried.
 *
 * @module
 */

import type { ToolResult } from '../tools/types.js'
import type {
  LastServerError,
  LastSessionError,
  ServerStatusConfig,
  ServerStatusReader,
} from './status-types.js'

export type { LastServerError, LastSessionError, ServerStatusConfig, ServerStatusReader }

/** Server-owned bounded state used by `electron_status`. */
export class ServerStatus implements ServerStatusReader {
  readonly #startedAt: number
  readonly #now: () => number
  readonly #lastErrors = new Map<string, LastSessionError>()
  #lastServerError: LastServerError | undefined
  #configProvider: (() => ServerStatusConfig) | undefined

  constructor(opts: { readonly now?: () => number } = {}) {
    this.#now = opts.now ?? Date.now
    this.#startedAt = this.#now()
  }

  /** Wire a zero-PII live configuration reader (owned by the dispatcher). */
  setConfigProvider(provider: () => ServerStatusConfig): void {
    this.#configProvider = provider
  }

  /** Compact, zero-PII server configuration (active profile, eval policy, registered tool count). */
  config(): ServerStatusConfig | undefined {
    return this.#configProvider?.()
  }

  /** Epoch milliseconds when this server instance was constructed. */
  startedAt(): number {
    return this.#startedAt
  }

  /** Milliseconds since this server instance was constructed. */
  uptimeMs(): number {
    return Math.max(0, this.#now() - this.#startedAt)
  }

  /** Most recent stable error not attributable to a currently live session, if any. */
  lastServerError(): LastServerError | undefined {
    return this.#lastServerError
  }

  /** Most recent stable error for a live session, if any. */
  lastError(sessionId: string): LastSessionError | undefined {
    return this.#lastErrors.get(sessionId)
  }

  /**
   * Observe a completed dispatch. Successful calls never erase the previous
   * failure: a status query should retain the last actionable problem until the
   * session ends, rather than flickering merely because a later read succeeded.
   */
  record(
    tool: string | undefined,
    result: ToolResult,
    finishedAt: number,
    isLiveSession: (sessionId: string) => boolean,
  ): void {
    if (result.ok) return
    const sessionId = result._meta.session_id
    if (sessionId !== undefined && isLiveSession(sessionId)) {
      this.#lastErrors.set(sessionId, { code: result.code, at: finishedAt })
      return
    }
    this.#lastServerError = {
      code: result.code,
      at: finishedAt,
      ...(tool !== undefined ? { tool } : {}),
    }
  }

  /**
   * Forget terminal session state as soon as its owner releases the session, but keep that
   * session's last stable failure reachable at the server level.
   *
   * A session that ends because the app died would otherwise erase the very failure an agent
   * needs to orient, and whether it survived at all would depend on whether the session-end
   * event beat the failing dispatch to this store. Promotion keeps only the stable code and
   * completion time — never the session identifier — and never displaces a newer server-level
   * failure.
   */
  clearSession(sessionId: string): void {
    const ended = this.#lastErrors.get(sessionId)
    this.#lastErrors.delete(sessionId)
    if (ended === undefined) return
    if (this.#lastServerError !== undefined && this.#lastServerError.at >= ended.at) return
    this.#lastServerError = { code: ended.code, at: ended.at }
  }
}
