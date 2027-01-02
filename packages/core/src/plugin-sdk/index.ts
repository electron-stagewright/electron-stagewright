/**
 * Stable authoring helpers for `@electron-stagewright/core` plugins.
 *
 * Import from `@electron-stagewright/core/plugin-sdk`; this subpath intentionally exposes only
 * helpers proven by first-party plugins, while the plugin contract itself remains at the package root.
 *
 * @module
 */

export {
  createPluginConfigState,
  parsePluginConfig,
  type PluginConfigIssue,
  PluginConfigValidationError,
  type DeepReadonly,
  type PluginConfigState,
} from './config.js'
export {
  createSessionCleanup,
  type PluginSessionCleanup,
  type PluginSessionCleanupOptions,
} from './lifecycle.js'
export type { PluginSessionEndingEvent } from '../plugins/types.js'
export { requireTransportCapability, type TransportCapabilityCheck } from './capability.js'
export { sessionIdField } from './schemas.js'
export { artifactOutputFields } from '../tools/output-schema.js'
export {
  assertPathsWithinAppRoot,
  canonicalizeForConfinement,
  isLexicallyWithinRoot,
  isWithinRoot,
} from '../tools/app-root.js'
export type {
  ArtifactDescriptor,
  ArtifactPublication,
  ArtifactPublisher,
} from '../resources/artifacts.js'
