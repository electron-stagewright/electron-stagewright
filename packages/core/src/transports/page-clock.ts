/**
 * Tells whether the page clock is held, for checks that wait on the page to react.
 *
 * @module
 */

import type { TransportSession } from './types.js'

/** Longer than the 100 ms step in which older Playwright releases move a running fake clock. */
const CLOCK_PROBE_MS = 150

/** `realTimers` leaves `performance` alone, so this reads the page clock across a real wait. */
const CLOCK_HELD_BODY = `
const before = performance.now();
await new Promise((r) => setTimeout(r, ${CLOCK_PROBE_MS}));
return performance.now() === before;
`

/** Whether page timers and frames are stopped, so the page may not have painted its last input. */
export async function isPageClockHeld(
  session: Pick<TransportSession, 'evaluate'>,
): Promise<boolean> {
  const held = await session.evaluate<unknown>(
    'renderer',
    CLOCK_HELD_BODY,
    {},
    { realTimers: true },
  )
  return held === true
}
