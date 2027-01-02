/**
 * Timer bounds and helpers shared by the host and its worker and utility-process transports.
 *
 * @module
 */

/** Largest delay Node timers accept; anything above it fires after 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647

/** Keep a timer from holding the event loop open; timers without `unref` pass through. */
export function unref(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  ;(timer as { unref?: () => void }).unref?.()
  return timer
}

/** Return `value` when it is a finite number within `[0, MAX_TIMER_MS]`, else undefined. */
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
