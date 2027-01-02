/**
 * Manifest tooling — project the dispatcher's tool manifest into Markdown reference catalogs
 * ({@link renderToolReference} and {@link renderPluginToolReference}). The CLI entry that emits
 * `TOOL-REFERENCE.md` and `docs/reference/plugin-tool-reference.md` lives in
 * `gen-tool-reference.ts` (run via `pnpm docs:tools`) and is not re-exported as library API.
 *
 * @module
 */

export {
  renderPluginToolReference,
  renderToolReference,
  type PluginToolCatalogEntry,
  type RenderPluginToolReferenceOptions,
  type RenderToolReferenceOptions,
} from './tool-reference.js'
