/**
 * Shared timer bounds and unref helpers for host supervisor transports and lifecycle logic.
 *
 * @module
 */

/** Maximum signed 32-bit timeout accepted by Node timers (`setTimeout`/`setInterval`). */
export const MAX_TIMER_MS = 2_147_483_647

/** Allow a background watchdog timer not to keep the Node event loop alive on its own. */
export function unref(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  ;(timer as { unref?: () => void }).unref?.()
  return timer
}

/** Return `value` when it is a finite integer/number within `[0, MAX_TIMER_MS]`, else undefined. */
export function validTimerMs(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_MS
    ? value
    : undefined
}

/** Validate a named timeout option in milliseconds, throwing a `RangeError` when out of range. */
export function checkTimerMs(name: string, value: number | undefined): number | undefined {
  if (value === undefined || validTimerMs(value) !== undefined) {
    return value
  }
  throw new RangeError(`${name} must be between 0 and ${MAX_TIMER_MS} ms, not ${value}`)
}
