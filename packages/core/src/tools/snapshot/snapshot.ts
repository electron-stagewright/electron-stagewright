/**
 * `electron_snapshot` — the agent's structured view of the selected renderer surface.
 *
 * Injects the bundled accessibility walker into the renderer, runs it, and
 * returns either a full snapshot or — with `{ since: 'last' }` — only the delta
 * since the previous snapshot for this surface. Implements the agent-native UX
 * principles: `recently_changed` flags (P6), `since:'last'` as a parameter
 * rather than a separate tool (P7), and hot-reload awareness (P10). Interactive
 * elements are tagged `data-sw-ref` during the walk so a `ref` resolves to a
 * selector for later interaction.
 *
 * @module
 */

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import type { WalkScopeMiss, WalkSnapshotResult } from '../../snapshot/renderer-entry.js'
import {
  type Snapshot,
  type WalkScope,
  compactDiff,
  diffSnapshots,
  markRecentlyChanged,
  renderDiffText,
  renderSnapshotText,
  scopeDiff,
  scopeSnapshot,
  truncateDiffToBudget,
} from '../../snapshot/index.js'
import {
  buildMissError,
  resolveTarget,
  staleRefError,
  targetRef,
  withFreshRefs,
} from '../target.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { loadInjectedWalker, runWalk } from './inject.js'
import { reconcileRetagAndStore } from './refs.js'

/** Default cap on entries returned, to keep a huge DOM from blowing the token budget. */
const DEFAULT_MAX_ENTRIES = 2000
/** Hard ceiling an agent may request. */
const MAX_ENTRIES_LIMIT = 10_000

const inputSchema = z.object({
  sessionId: z
    .string()
    .optional()
    .describe('Target session id. Omit when a single session is running.'),
  since: z
    .literal('last')
    .optional()
    .describe('Return only the delta since the previous snapshot for this session.'),
  interactiveOnly: z
    .boolean()
    .optional()
    .describe('Return only interactive elements (drops landmarks) to save tokens.'),
  root: z
    .object({ ref: z.number().int().positive().optional(), selector: z.string().min(1).optional() })
    .strict()
    .optional()
    .describe(
      'Return only this element subtree (one of ref/selector; refs exist only on interactive' +
        ' elements, so use selector for dialogs/panels). Diffs scope too; refs stay global.',
    ),
  maxEntries: z
    .number()
    .int()
    .min(1)
    .max(MAX_ENTRIES_LIMIT)
    .optional()
    .describe(`Cap the number of entries returned. Defaults to ${DEFAULT_MAX_ENTRIES}.`),
  format: z
    .enum(['json', 'text'])
    .optional()
    .describe(
      "Payload encoding. 'json' (default) returns the structured snapshot/diff objects." +
        " 'text' returns a compact one-line-per-entry rendering (5-10x fewer tokens): ref, role," +
        ' quoted name, non-empty value/placeholder, and only NON-default state flags;' +
        ' ~ prefixes recently-changed entries, [-] marks non-targetable landmarks.',
    ),
  diffFormat: z
    .enum(['compact', 'full'])
    .optional()
    .describe(
      "Encoding for since:'last' diffs. 'compact' (default) carries only the changed fields per" +
        " entry; 'full' carries complete prev/curr entries. Ignored when format:'text'.",
    ),
  budgetTokens: z
    .number()
    .int()
    .min(50)
    .optional()
    .describe(
      "Server-side token cap for a since:'last' diff payload: the char/4 estimate of the" +
        ' added/removed/changed arrays (ref_map and _meta are not counted). Lowest-value entries' +
        ' (non-interactive removed/changed first) are dropped until the estimate fits;' +
        ' _meta.truncated_entries reports how many were omitted.',
    ),
})

const DESCRIPTION = [
  'Capture the active renderer accessibility tree with stable DOM refs (`data-sw-ref`).',
  'Use format: "text" for compact one-line entries (5-10x fewer tokens), since: "last" for deltas',
  '(with optional diffFormat and budgetTokens), interactiveOnly to drop landmarks, root to scope,',
  'and maxEntries to cap. renderer_reloaded marks a new document (refs reset); url_changed marks any URL change (refs stay valid on SPA routes).',
  'Returns: { ok, surface_id, kind: "full" | "diff", snapshot?, diff?, snapshot_text?, diff_text?,',
  'diff_format?, renderer_reloaded, url_changed, previous_url?, url?, truncated }.',
  'Errors: NOT_RUNNING, BAD_ARGUMENT, REF_NOT_FOUND / SELECTOR_NO_MATCH (root missing).',
].join(' ')

/** Apply interactive-only filtering and the entry cap. Returns the (possibly new) snapshot. */
function applyFilters(
  snapshot: Snapshot,
  interactiveOnly: boolean,
  maxEntries: number,
): { readonly snapshot: Snapshot; readonly truncated: boolean } {
  let entries = snapshot.entries
  if (interactiveOnly) {
    entries = entries.filter((entry) => entry.interactive)
  }
  let truncated = false
  if (entries.length > maxEntries) {
    entries = entries.slice(0, maxEntries)
    truncated = true
  }
  if (entries === snapshot.entries) {
    return { snapshot, truncated: false }
  }
  return { snapshot: { ...snapshot, entries }, truncated }
}

/** What the locked walk produced: a stabilised snapshot, or a root that resolved to nothing. */
type LockedWalk =
  | {
      readonly prev: Snapshot | undefined
      readonly curr: Snapshot
      readonly comparable: boolean
      readonly reloaded: boolean
      readonly urlChanged: boolean
      readonly previousUrl?: string
      readonly scope: WalkScope | undefined
      readonly webmcpAvailable: boolean
    }
  | { readonly miss: WalkScopeMiss }

/** Dependency seams for {@link makeSnapshotTool} — injected by tests. */
export interface SnapshotToolDeps {
  /** Loader for the bundled walker IIFE. Defaults to reading the built artifact. */
  readonly loadBundle?: () => string
}

/**
 * Build the `electron_snapshot` tool. Exposed as a factory so tests inject a
 * stub bundle loader (the fake session ignores the eval body and returns a
 * fixture snapshot).
 */
export function makeSnapshotTool(deps: SnapshotToolDeps = {}): AnyToolDefinition {
  const loadBundle = deps.loadBundle ?? loadInjectedWalker
  return defineTool({
    name: 'electron_snapshot',
    title: 'Snapshot renderer accessibility tree',
    description: DESCRIPTION,
    inputSchema,
    operationType: 'query',
    handler: async (args, ctx) => {
      const managed = ctx.sessions.resolve(args.sessionId)
      const meta = { startedAt: ctx.startedAt, now: ctx.now, session_id: managed.id }
      const maxEntries = args.maxEntries ?? DEFAULT_MAX_ENTRIES
      const surface = await managed.session.activeSurface()

      const rootSelector = args.root === undefined ? undefined : resolveTarget(args.root)
      const rootRef = args.root === undefined ? undefined : targetRef(args.root)

      // Stabilise the walk: reconcile refs against the stored baseline, retag the
      // renderer DOM, stamp the reload flag, and store the FULL unfiltered snapshot
      // as the diff baseline. Filters (root / interactiveOnly / maxEntries) apply only
      // to what is RETURNED — never to the stored baseline — so a later since:'last'
      // diff stays accurate even if this call (or the previous one) filtered.
      const walkAndStore = async (): Promise<LockedWalk> => {
        const baseline = ctx.snapshots.get(managed.id, surface.id)
        const raw = await runWalk<WalkSnapshotResult | WalkScopeMiss>(
          managed.session,
          loadBundle(),
          {
            ...(rootSelector === undefined ? {} : { scope: rootSelector }),
            detectWebMcp: true,
          },
        )
        if ('scope_miss' in raw) return { miss: raw }
        const { scope, webmcp_available: webmcpAvailable, ...walked } = raw
        const stabilised = await reconcileRetagAndStore({
          session: managed.session,
          store: ctx.snapshots,
          sessionId: managed.id,
          surfaceId: surface.id,
          prev: baseline,
          walked,
        })
        return {
          prev: baseline,
          ...stabilised,
          scope,
          webmcpAvailable: webmcpAvailable === true,
        }
      }
      // A ref root is checked against the stored snapshot inside the same lock as the walk.
      const locked =
        rootRef !== undefined
          ? await withFreshRefs(ctx, managed.session, managed.id, [{ ref: rootRef }], walkAndStore)
          : {
              value: await ctx.snapshots.withRefLock(
                managed.id,
                surface.id,
                walkAndStore,
                ctx.signal,
              ),
            }
      if ('staleRef' in locked) return staleRefError(ctx, managed.session, meta, locked.staleRef)
      if ('miss' in locked.value) {
        const { miss } = locked.value
        if (miss.invalid_selector === true) {
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message: `Invalid root selector: ${miss.error ?? 'parse failure'}`.slice(0, 200),
          })
        }
        if (rootRef !== undefined) return staleRefError(ctx, managed.session, meta, rootRef)
        return buildMissError('SELECTOR_NO_MATCH', {
          ctx,
          session: managed.session,
          meta,
          message: 'root selector matched no element.',
        })
      }
      const { prev, curr, comparable, reloaded, urlChanged, previousUrl, scope, webmcpAvailable } =
        locked.value
      const urlFields = urlChanged
        ? { url_changed: true, previous_url: previousUrl, url: curr.meta.url }
        : { url_changed: false }
      const webmcpFields = webmcpAvailable ? { webmcp_available: true as const } : {}

      // since:'last' → the delta against the previous snapshot. Filters apply to
      // full snapshots, not to a diff (a diff is already only what changed). The
      // `prev !== undefined` check is implied by `comparable` and is present so the
      // type narrows. Compact is the default encoding — the full prev/curr pairs
      // blow MCP-client token caps on busy dialogs; diffFormat:'full' restores them.
      if (args.since === 'last' && comparable && prev !== undefined) {
        const fullDiff =
          scope === undefined
            ? diffSnapshots(prev, curr)
            : scopeDiff(diffSnapshots(prev, curr, { skipTokenEstimate: true }), prev, curr, scope)
        // Text encoding always shapes from the compact diff (the full prev/curr pairs
        // exist to be machine-applied, which a text consumer is not doing).
        if (args.format === 'text') {
          const compacted = compactDiff(fullDiff)
          const bounded =
            args.budgetTokens !== undefined
              ? truncateDiffToBudget(compacted, args.budgetTokens)
              : { diff: compacted, dropped: 0 }
          return makeSuccess(
            {
              kind: 'diff',
              surface_id: surface.id,
              format: 'text',
              diff_text: renderDiffText(bounded.diff),
              renderer_reloaded: false,
              ...urlFields,
              ...webmcpFields,
              truncated: bounded.dropped > 0,
            },
            meta,
          )
        }
        const format = args.diffFormat ?? 'compact'
        const encoded = format === 'compact' ? compactDiff(fullDiff) : fullDiff
        const bounded =
          args.budgetTokens !== undefined
            ? truncateDiffToBudget(encoded, args.budgetTokens)
            : { diff: encoded, dropped: 0 }
        return makeSuccess(
          {
            kind: 'diff',
            surface_id: surface.id,
            diff_format: format,
            diff: bounded.diff,
            renderer_reloaded: false,
            ...urlFields,
            ...webmcpFields,
            truncated: bounded.dropped > 0,
          },
          meta,
        )
      }

      // Full snapshot: mark recently_changed against the previous (when comparable),
      // then apply the agent's filters to the RETURNED snapshot only. The diff feeding
      // markRecentlyChanged is internal — skip its token estimate (a full-delta stringify)
      // since only the change identities are consumed.
      const marked =
        comparable && prev !== undefined
          ? markRecentlyChanged(curr, diffSnapshots(prev, curr, { skipTokenEstimate: true }))
          : curr
      const { snapshot, truncated } = applyFilters(
        scope === undefined ? marked : scopeSnapshot(marked, scope),
        args.interactiveOnly === true,
        maxEntries,
      )
      // Text encoding: one line per entry, only non-default signal (see render-text.ts).
      if (args.format === 'text') {
        return makeSuccess(
          {
            kind: 'full',
            surface_id: surface.id,
            format: 'text',
            snapshot_text: renderSnapshotText(snapshot),
            entry_count: snapshot.entries.length,
            renderer_reloaded: reloaded,
            ...urlFields,
            ...webmcpFields,
            truncated,
          },
          meta,
        )
      }
      return makeSuccess(
        {
          kind: 'full',
          surface_id: surface.id,
          snapshot,
          renderer_reloaded: reloaded,
          ...urlFields,
          ...webmcpFields,
          truncated,
        },
        meta,
      )
    },
  })
}

/** The default `electron_snapshot` tool registered by the server. */
export const snapshotTool: AnyToolDefinition = makeSnapshotTool()
