/**
 * Shared `beforeunload` detection and `NAVIGATION_PREVENTED` error builder for
 * `electron_reload` and `electron_navigate`.
 *
 * @module
 */

import { type ErrorResponse, makeError, type MakeErrorOptions } from '../../errors/envelope.js'
import type {
  DialogEvent,
  DialogEventsResult,
  TransportId,
  TransportSession,
} from '../../transports/index.js'
import { sleep } from '../wait/sleep.js'

/** Bounded grace window (ms) after issuing a reload/navigate to observe a late `beforeunload` event. */
export const PREVENTED_UNLOAD_GRACE_MS = 150
const PREVENTED_UNLOAD_POLL_MS = 25

/** Snapshot of a session's dialog ring buffer taken before issuing a reload or navigation. */
export interface DialogWatermark {
  readonly count: number
  readonly overflowed: number
}

/** Capture the current dialog buffer total so later checks inspect only newly added events. */
export async function captureDialogWatermark(session: TransportSession): Promise<DialogWatermark> {
  if (typeof session.dialogEvents !== 'function') return { count: 0, overflowed: 0 }
  try {
    const res = await session.dialogEvents()
    return { count: res.entries.length, overflowed: res.overflowed }
  } catch {
    return { count: 0, overflowed: 0 }
  }
}

/**
 * Check newly recorded dialog events since `watermark` for a `beforeunload` dialog on `windowId`
 * whose final outcome did not allow unload (`action !== 'accept'`).
 */
export async function findPreventedUnload(
  session: TransportSession,
  windowId: string,
  watermark: DialogWatermark,
): Promise<DialogEvent | undefined> {
  if (typeof session.dialogEvents !== 'function') return undefined
  let res: DialogEventsResult
  try {
    res = await session.dialogEvents()
  } catch {
    return undefined
  }
  const beforeTotal = watermark.overflowed + watermark.count
  const afterTotal = res.overflowed + res.entries.length
  let added: readonly DialogEvent[]
  if (afterTotal < beforeTotal) {
    // Buffer was cleared mid-operation; inspect all retained entries.
    added = res.entries
  } else {
    const delta = afterTotal - beforeTotal
    if (delta === 0) return undefined
    added =
      delta >= res.entries.length ? res.entries : res.entries.slice(res.entries.length - delta)
  }
  return added.find(
    (ev) =>
      ev.type === 'beforeunload' &&
      ev.action !== 'accept' &&
      (ev.windowId === undefined || ev.windowId === windowId),
  )
}

/**
 * Check immediately for a prevented `beforeunload`, then poll up to `maxWaitMs` (honoring `signal`)
 * so tight budgets (including `readyTimeoutMs: 0`) still catch a slightly delayed dialog event.
 */
export async function waitForPreventedUnload(
  session: TransportSession,
  windowId: string,
  watermark: DialogWatermark,
  maxWaitMs: number,
  signal?: AbortSignal,
): Promise<DialogEvent | undefined> {
  signal?.throwIfAborted()
  const first = await findPreventedUnload(session, windowId, watermark)
  if (first !== undefined || maxWaitMs <= 0) return first
  const deadline = Date.now() + maxWaitMs
  for (;;) {
    signal?.throwIfAborted()
    const left = Math.max(0, deadline - Date.now())
    if (left === 0) break
    await sleep(Math.min(PREVENTED_UNLOAD_POLL_MS, left), signal)
    signal?.throwIfAborted()
    const found = await findPreventedUnload(session, windowId, watermark)
    if (found !== undefined) return found
  }
  return undefined
}

const CDP_PREVENTED_HINT =
  'A beforeunload handler blocked the navigation or reload. CDP attach/launch cannot override Electron will-prevent-unload; save or discard changes in the app, or launch via electron_launch (Playwright transport) to accept beforeunload.'

/** Build a `NAVIGATION_PREVENTED` error envelope with transport-aware recovery guidance. */
export function makeNavigationPreventedError(
  meta: MakeErrorOptions,
  operation: 'reload' | 'navigate',
  event: DialogEvent,
  transport: TransportId,
  extraDetails?: Record<string, unknown>,
): ErrorResponse {
  const verb = operation === 'reload' ? 'Reload' : 'Navigation'
  let message: string
  if (event.action === 'failed' && event.requestedAction === 'accept') {
    message =
      transport === 'cdp'
        ? `${verb} was blocked by a beforeunload handler; accepting beforeunload is not supported over the CDP transport.`
        : `${verb} was blocked by a beforeunload handler because accepting the dialog failed${event.error ? ` (${event.error})` : ''}.`
  } else {
    message = `${verb} was blocked by a beforeunload handler.`
  }

  const isCdp = transport === 'cdp'
  return makeError('NAVIGATION_PREVENTED', {
    ...meta,
    message,
    ...(isCdp
      ? {
          hint: CDP_PREVENTED_HINT,
          next_actions: ['electron_snapshot({ format: "text" })'],
        }
      : {}),
    details: {
      dialog_type: event.type,
      dialog_action: event.action,
      ...(event.requestedAction !== undefined ? { requested_action: event.requestedAction } : {}),
      ...(event.error !== undefined ? { dialog_error: event.error } : {}),
      ...(event.message !== '' ? { dialog_message: event.message } : {}),
      ...(extraDetails ?? {}),
    },
  })
}
