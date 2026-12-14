/**
 * Public surface of the snapshot module: schema, framework-agnostic walker,
 * fingerprint, accname, role-resolution, and state-extraction helpers. The
 * dispatcher-side tool wrapping (the `snapshot` tool itself, dispatching
 * through `transport.evaluate`) is wired by the tool layer.
 *
 * @module
 */

export type {
  Snapshot,
  SnapshotEntry,
  SnapshotRole,
  SnapshotState,
  SnapshotBbox,
  SnapshotMeta,
  SnapshotJsonSchemaShape,
  SnapshotDiff,
  SnapshotDiffCompact,
  SnapshotDiffMeta,
  SnapshotEntryChange,
  SnapshotEntryChangeCompact,
  SnapshotEntryChangedValues,
  SnapshotEntryRemovedCompact,
  ChangedField,
  FindQuery,
  RefReconciliation,
} from './schema.js'

export { SnapshotJsonSchema } from './schema.js'

export {
  walkAccessibilityTree,
  isEntryReachable,
  type ScopedSnapshot,
  type WalkerOptions,
  type WalkScope,
} from './walker.js'

export { scopeDiff, scopeSnapshot } from './scope.js'

export { computeAccessibleName } from './accname.js'

export { fnv1a32, computeFingerprint } from './fingerprint.js'

export { resolveRole, isRoleInteractive } from './roles.js'

export { extractState, isVisible, isDisabled } from './state.js'

export {
  compactDiff,
  diffSnapshots,
  markRecentlyChanged,
  detectRendererReload,
  detectUrlChange,
  truncateDiffToBudget,
  withReloadFlag,
} from './diff.js'

export { reconcileRefs } from './reconcile.js'

export { findEntries } from './find.js'

export {
  renderSnapshotText,
  renderDiffText,
  renderEntryLine,
  renderStateFlags,
} from './render-text.js'
