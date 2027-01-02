/**
 * Snapshot tools — the agent's structured view of the renderer and semantic
 * element queries. Both inject the bundled accessibility walker via the
 * transport's renderer eval.
 *
 * @module
 */

import type { AnyToolDefinition } from '../types.js'
import { findTool } from './find.js'
import { snapshotTool } from './snapshot.js'

export { snapshotTool } from './snapshot.js'
export { findTool } from './find.js'

/** The snapshot tools registered with the dispatcher by default. */
export const SNAPSHOT_TOOLS: readonly AnyToolDefinition[] = [snapshotTool, findTool]
