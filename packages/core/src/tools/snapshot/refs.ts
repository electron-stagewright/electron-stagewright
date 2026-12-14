/**
 * Shared ref reconciliation for tools that run the renderer snapshot walker.
 *
 * The renderer walk initially tags elements with document-order refs. When a
 * previous snapshot exists, the server reconciles current refs against stable
 * fingerprints; any changed refs must then be retagged in the renderer so the
 * DOM agrees with the refs returned to the agent.
 *
 * @module
 */

import type { SnapshotStore } from '../../server/snapshot-store.js'
import {
  type Snapshot,
  detectRendererReload,
  detectUrlChange,
  reconcileRefs,
  withReloadFlag,
} from '../../snapshot/index.js'
import type { TransportSession } from '../../transports/index.js'
import { buildRetagBody } from './inject.js'

/** One DOM retag operation: element currently tagged `from` should become `to`. */
export interface RefRetagAssignment {
  readonly from: number
  readonly to: number
}

/** Reconcile current refs against the previous snapshot and report DOM retags needed. */
export function reconcileWalkedSnapshot(
  prev: Snapshot,
  walked: Snapshot,
): { readonly snapshot: Snapshot; readonly retags: readonly RefRetagAssignment[] } {
  const reconciliation = reconcileRefs(prev, walked)
  const retags: RefRetagAssignment[] = []
  for (let i = 0; i < walked.entries.length; i++) {
    const before = walked.entries[i]
    const after = reconciliation.snapshot.entries[i]
    if (
      before?.ref !== undefined &&
      before.ref !== null &&
      after?.ref !== undefined &&
      after.ref !== null &&
      before.ref !== after.ref
    ) {
      retags.push({ from: before.ref, to: after.ref })
    }
  }
  return { snapshot: reconciliation.snapshot, retags }
}

/**
 * The shared "stabilise a fresh walk" step used by both `electron_snapshot` and
 * `electron_find`: detect document replacement (`reloaded`, resetting refs) and
 * any URL change (`urlChanged`, including both same-document SPA transitions and
 * cross-document navigations), reconcile refs against the stored baseline whenever
 * the document was not replaced (so persistent shell/nav refs survive SPA route and
 * query changes), retag the renderer DOM to the reconciled refs, stamp the reload
 * flag, and store the result as the new baseline. Callers hold {@link SnapshotStore.withRefLock}
 * from reading `prev` through this call so another walk cannot renumber the tags in between.
 */
export async function reconcileRetagAndStore(args: {
  readonly session: TransportSession
  readonly store: SnapshotStore
  readonly sessionId: string
  readonly surfaceId: string
  readonly prev: Snapshot | undefined
  readonly walked: Snapshot
}): Promise<{
  readonly curr: Snapshot
  readonly comparable: boolean
  readonly reloaded: boolean
  readonly urlChanged: boolean
  readonly previousUrl?: string
}> {
  const { session, store, sessionId, surfaceId, prev, walked } = args
  const reloaded = prev !== undefined && detectRendererReload(prev, walked)
  const urlChanged = prev !== undefined && detectUrlChange(prev, walked)
  const comparable = prev !== undefined && !reloaded

  let reconciledSnapshot = walked
  let retags: readonly RefRetagAssignment[] = []
  if (prev !== undefined && !reloaded) {
    const reconciliation = reconcileWalkedSnapshot(prev, walked)
    reconciledSnapshot = reconciliation.snapshot
    retags = reconciliation.retags
  }
  if (retags.length > 0) {
    await session.evaluate<number>('renderer', buildRetagBody(), retags)
  }
  const curr = withReloadFlag(reconciledSnapshot, reloaded)
  store.set(sessionId, curr, surfaceId)
  return {
    curr,
    comparable,
    reloaded,
    urlChanged,
    ...(urlChanged && prev !== undefined ? { previousUrl: prev.meta.url } : {}),
  }
}
