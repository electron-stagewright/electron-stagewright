# ADR-005: Snapshot schema v1 + renderer-injected tool layer

- **Status**: Accepted
- **Date**: 2026-05-28
- **Deciders**: johnny4young
- **Note**: Public ADR. Committed artifacts may cite `ADR-005`; this file is the canonical design record.

## Context

Agents need a structured, low-token view of the renderer to decide what to do —
roles, names, state, bounding boxes, and stable handles (`ref`s) they can act on.
The pure snapshot module (walker, accname, fingerprint, diff, reconcile, find)
shipped earlier as framework-agnostic functions over a `Document`. What was
deferred was the **tool layer**: running that walker inside the Electron renderer
and threading per-session state so an agent can call `snapshot({ since: 'last' })`.

## Decision

1. **Schema (v1)** — `Snapshot` is `{ schemaVersion, entries[], meta }`. Each
   `SnapshotEntry` carries `ref` (number | null), role, name, state envelope,
   bbox, fingerprint, `interactive`, `recently_changed`. Refs are matched across
   snapshots by fingerprint (`reconcileRefs`) for stability. Everything is plain
   JSON (no `Map`/`Set`/`Date`) so it round-trips to the agent.

2. **Renderer injection by bundle, not hand-serialisation** — the walker plus its
   helpers are bundled (esbuild, IIFE) into `dist/snapshot/injected-walker.js`.
   The `electron_snapshot` / `electron_find` tools read that artifact and inject
   it via `session.evaluate('renderer', …)`, which installs
   `globalThis.__stagewrightWalk`. Serialising the walker with
   `Function.prototype.toString` was rejected: it drops the function's imported
   dependencies. The bundle keeps the walker the single source of truth.

3. **Ref resolution by `data-sw-ref` tagging** — during the renderer walk, each
   interactive element that receives a `ref` is tagged `data-sw-ref="<ref>"`
   (via the walker's `refAttribute` option). A later interaction tool resolves
   `ref: N` to the `[data-sw-ref="N"]` selector for real input. The tag is a
   renderer-only DOM mutation; it is re-applied each walk and gone after a reload.

4. **Stateful `since:'last'`** — a per-session `SnapshotStore` holds the last
   FULL (unfiltered) snapshot. `since:'last'` returns the delta (`diffSnapshots`
   - `recently_changed`); a detected reload (`detectRendererReload`) forces a full
     snapshot and sets `renderer_reloaded`. `interactiveOnly` / `maxEntries` filter
     only the RETURNED snapshot, never the stored baseline (so diffs stay accurate).

## Alternatives considered

| Alternative                                                 | Why rejected                                                               |
| ----------------------------------------------------------- | -------------------------------------------------------------------------- |
| Hand-serialise the walker via `Function.prototype.toString` | Drops imported helpers; fragile and duplicative.                           |
| Ship `ref`s with no DOM resolution                          | Decorative — interaction could not act on a `ref`.                         |
| A separate `snapshot_diff` tool                             | ADR-007 P7: diff is a parameter (`since:'last'`), not a second tool.       |
| Store the filtered snapshot as the diff baseline            | Produces spurious added/removed entries when filters differ between calls. |

## Consequences

- The interaction and read tool families consume `ref`s via the
  `data-sw-ref` selector and the snapshot store.
- The build gains an esbuild renderer-bundle step; `esbuild` is a devDependency.
- The injected bundle runs in the page main world; eval-CSP considerations for
  renderer code are deferred to the eval-tools slice.

## Status Update — 2026-06-10

`snapshot({ since: 'last' })` now defaults to a COMPACT diff encoding at the
tool layer; the wire `Snapshot` shape and `schemaVersion: 1` are unchanged.

- The full encoding carried complete `prev`/`curr` entries per change, which
  blew MCP-client token caps on busy dialogs. The compact encoding keeps
  `added` entries complete (new UI), shrinks `removed` to identity
  (`fingerprint`/`ref`/`role`/`name`), and shrinks `changed` to identity plus
  ONLY the changed fields' previous/current values. `diffFormat: 'full'`
  restores the original shape.
- A `budgetTokens` argument adds server-side truncation that drops
  lowest-value entries first (non-interactive removed → changed → added,
  then interactive in the same order); the real delta counts in `_meta` are
  preserved and `truncated_entries` reports the omission.
- The closed-shadow-root opt-in gained a timing-independent registration
  array: apps push roots onto `window.__stagewright_closedShadowRoots` at
  `attachShadow` time (merged and deduplicated with the original
  `__stagewright_inspectShadow` callback; detached hosts are skipped).

## Status Update — 2026-07-10: marker-first renderer installation

The original version marker prevented the renderer from executing the walker
bundle more than once per document, but the server still sent that bundle with
every snapshot, find, read, probe, and live similar-ref walk. The injection
protocol now has two paths:

- The normal path sends a compact body that verifies the bundle content marker
  and the expected `__stagewrightWalk` or `__stagewrightProbe` global, then
  invokes that global. A miss returns a private `null` sentinel.
- Only a miss sends the full bundle and installs it before invoking the same
  global. This covers first use, renderer reload/navigation, a bundle upgrade,
  a missing global despite a stale marker, and each separately selected window.

The sentinel is consumed inside the server helper and never changes a tool's
public response. Snapshot schema v1, ref reconciliation, DOM retagging, error
mapping, and Injector's renderer-evaluation boundary are unchanged. The marker
is memoized alongside the cached bundle on the server, while its validity is
always checked against the actual renderer global, not session-local state.

## Status Update — 2026-10-15: root-scoped snapshots

`electron_snapshot` accepts `root: { ref } | { selector }` to return only one
element's composed subtree (the element itself, its descendants, and open or
exposed shadow content inside it).

- The renderer resolves the root before the walk clears and rewrites ref tags,
  then walks the whole document as before and reports which entry positions
  fall inside the root. Refs, reconciliation, retagging, and the stored
  baseline stay global; scoping is a view over the full walk, like
  `interactiveOnly` / `maxEntries`.
- `since:'last'` diffs are computed globally, then restricted: added and
  changed entries by their current position, removed entries by where they sat
  between surviving out-of-scope neighbours. A removal right at the subtree's
  edge can therefore be reported even if it was a sibling, never the reverse.
- A ref root is checked against the stored snapshot under the session ref
  lock (`REF_NOT_FOUND` when stale); a root that no longer resolves returns
  `REF_NOT_FOUND` / `SELECTOR_NO_MATCH` with `similar_refs` and leaves the DOM
  tags untouched. Landmarks and dialogs have no ref, so they are scoped by
  selector.

## Status Update — 2026-12-14: walker bundled with Rolldown

The renderer walker bundle (`dist/snapshot/injected-walker.js`) is now built with Rolldown from
Vite+ instead of esbuild, still as one IIFE, and `esbuild` is no longer a devDependency. The
decision above is unchanged; see [ADR-034](./034-vite-plus-toolchain-and-typescript-7.md).
