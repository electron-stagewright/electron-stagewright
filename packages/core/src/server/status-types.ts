/**
 * Shared read-only server-status contract types.
 *
 * Kept separate from `server/status.ts` so `tools/types.ts` can reference
 * {@link ServerStatusReader} without creating a circular import through `ToolResult`.
 *
 * @module
 */

import type { ResponseCode } from '../errors/envelope.js'
import type { ToolProfile } from '../tools/profiles.js'

/** The last failed dispatch associated with one still-live session. */
export interface LastSessionError {
  /** Stable error code, safe for an agent to branch on. */
  readonly code: ResponseCode
  /** Epoch milliseconds when the dispatcher completed the failed call. */
  readonly at: number
}

/** The last failed dispatch that could not be attributed to one live session. */
export interface LastServerError extends LastSessionError {
  /**
   * Registered tool that failed. Omitted for unknown tool names so agent-controlled
   * input is never reflected through a later status response.
   */
  readonly tool?: string
}

/** Zero-PII server configuration metadata exposed through `electron_status`. */
export interface ServerStatusConfig {
  readonly toolProfile?: ToolProfile | 'custom'
  readonly evalPolicy: { readonly main: boolean; readonly renderer: boolean }
  readonly registeredToolsCount: number
}

/** Read-only status capability exposed to a tool handler. */
export interface ServerStatusReader {
  /** Milliseconds since this server instance was constructed. */
  uptimeMs(): number
  /** Most recent stable error for a live session, if any. */
  lastError(sessionId: string): LastSessionError | undefined
  /**
   * Epoch milliseconds when this server instance was constructed.
   *
   * Optional so status readers authored against plugin API 1.3 remain
   * structurally compatible. Core's server-owned reader always supplies it.
   */
  startedAt?(): number
  /**
   * Most recent stable error not attributable to a currently live session, if any.
   *
   * Optional so status readers authored against plugin API 1.3 remain
   * structurally compatible. Core's server-owned reader always supplies it.
   */
  lastServerError?(): LastServerError | undefined
  /**
   * Compact, zero-PII server configuration (active profile, eval policy, registered tool count).
   *
   * Optional so status readers authored against plugin API 1.3 remain
   * structurally compatible. Core's server-owned reader always supplies it.
   */
  config?(): ServerStatusConfig | undefined
}
