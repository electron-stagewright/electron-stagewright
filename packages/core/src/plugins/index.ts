/**
 * Plugin model public surface (ADR-004) — re-exported from the package root.
 *
 * @module
 */

export {
  type StagewrightPlugin,
  type PluginServerContext,
  type PluginBeforeSessionEndEvent,
  type PluginSessionEndEvent,
  type PluginSessionEndReason,
  type PluginRequirements,
  type PluginConfigDisclosure,
  type PluginIntrospection,
  type LoadedPlugin,
  type LoadedPluginToolInfo,
  type LoadedPluginInfo,
  type LoadPluginsOptions,
  type LoadPluginsResult,
  PLUGIN_API_VERSION,
} from './types.js'

export { loadPlugins } from './loader.js'
export { satisfies as satisfiesCoreVersion } from './semver.js'
export { importPlugin } from './resolve.js'
export { definePluginsInfoTool } from './info-tool.js'
export {
  ISOLATED_PLUGIN_OPERATIONS,
  DEFAULT_ISOLATED_CALL_TIMEOUT_MS,
  DEFAULT_ISOLATED_SETUP_TIMEOUT_MS,
  DEFAULT_ISOLATED_TEARDOWN_TIMEOUT_MS,
  createIsolatedPlugin,
  createIsolatedPluginHandlers,
  type IsolatedPluginCallRequest,
  type IsolatedPluginToolOutcome,
  type IsolatedPluginContract,
  type IsolatedPluginCallOptions,
  type IsolatedPluginHost,
  type IsolatedToolDescriptor,
  type IsolatedPluginOptions,
  type IsolatedHandlerContext,
  type IsolatedPluginImplementation,
  type IsolatedPluginHandlersOptions,
  type IsolatedPluginHostHandlers,
} from './isolated-host.js'
