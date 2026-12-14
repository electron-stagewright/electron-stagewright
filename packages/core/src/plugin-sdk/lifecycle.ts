/** Per-server lifecycle helpers for plugin-owned session state. */

import type { PluginServerContext, PluginSessionEndingEvent } from '../plugins/types.js'

/** A cleanup binding that is attached during setup and released during plugin teardown. */
export interface PluginSessionCleanup {
  /** Subscribe to future session releases for this server. Safe to call again before teardown. */
  setup(context: PluginServerContext | undefined): void
  /** Unsubscribe and run the final per-server cleanup exactly once. */
  teardown(): void
}

/** Optional lifecycle hooks wired alongside {@link createSessionCleanup}. */
export interface PluginSessionCleanupOptions {
  /**
   * Pre-disconnect hook invoked before transport `detach`/`stop` while the session is still
   * active and resolvable. Unsubscribed automatically on re-setup or teardown.
   */
  readonly onSessionEnding?: (event: PluginSessionEndingEvent) => void | Promise<void>
}

/**
 * Bind plugin-owned state to the server session lifecycle.
 *
 * `onSessionEnd` releases state for each individual session. `onTeardown` is the final backstop
 * for server-scoped state and is deliberately separate so a plugin can retain server-scoped work
 * (such as a trace) until it explicitly stops it. Optional `options.onSessionEnding` registers a
 * pre-disconnect hook so plugins can restore target-process instrumentation before detach.
 */
export function createSessionCleanup(
  onSessionEnd: (sessionId: string) => void,
  onTeardown: () => void,
  options?: PluginSessionCleanupOptions,
): PluginSessionCleanup {
  let unsubscribeEnd: (() => void) | undefined
  let unsubscribeEnding: (() => void) | undefined
  let toreDown = false

  return {
    setup(context: PluginServerContext | undefined): void {
      if (toreDown) return
      unsubscribeEnd?.()
      unsubscribeEnding?.()
      unsubscribeEnd = context?.onSessionEnd(({ sessionId }) => {
        onSessionEnd(sessionId)
      })
      unsubscribeEnding =
        options?.onSessionEnding !== undefined
          ? context?.onSessionEnding?.((event) => options.onSessionEnding?.(event))
          : undefined
    },
    teardown(): void {
      if (toreDown) return
      toreDown = true
      unsubscribeEnd?.()
      unsubscribeEnd = undefined
      unsubscribeEnding?.()
      unsubscribeEnding = undefined
      onTeardown()
    },
  }
}
