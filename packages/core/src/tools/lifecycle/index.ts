/**
 * Lifecycle tools — manage the Electron app's life: launch, attach/inject,
 * stop/force-kill/detach, inspect, enumerate/switch windows, and discover
 * already-running apps.
 *
 * @module
 */

import type { AnyToolDefinition } from '../types.js'
import { attachTool, injectTool } from './attach.js'
import { discoverTool } from './discover.js'
import { doctorTool } from './doctor.js'
import { infoTool } from './info.js'
import { launchTool } from './launch.js'
import { openUrlTool } from './open-url.js'
import { navigateTool } from './navigate.js'
import { reloadTool } from './reload.js'
import { detachTool, stopTool } from './session-control.js'
import { statusTool } from './status.js'
import { switchWindowTool, windowsListTool } from './windows.js'
import { setWindowSizeTool } from './window-size.js'
import { surfacesListTool, switchSurfaceTool } from './surfaces.js'

export { infoTool, makeInfoTool, type InfoToolDeps } from './info.js'
export { statusTool } from './status.js'
export { doctorTool } from './doctor.js'
export { launchTool, makeLaunchTool, type LaunchToolDeps } from './launch.js'
export {
  openUrlTool,
  makeOpenUrlTool,
  OPEN_URL_EVENT_BODY,
  validateDeepLinkUrl,
  type DeepLinkValidation,
  type OpenUrlSpawnProcess,
  type OpenUrlToolDeps,
  type SpawnedSecondInstance,
} from './open-url.js'
export { navigateTool, resolveNavigationTarget, type ResolvedNavigationTarget } from './navigate.js'
export { reloadTool } from './reload.js'
export { stopTool, detachTool } from './session-control.js'
export { attachTool, injectTool } from './attach.js'
export { windowsListTool, switchWindowTool } from './windows.js'
export { setWindowSizeTool } from './window-size.js'
export { surfacesListTool, switchSurfaceTool } from './surfaces.js'
export { resolveWindow, type WindowSelector } from './window-ref.js'
export { diagnoseLaunchError } from './diagnose.js'
export {
  discoverTool,
  makeDiscoverTool,
  discoverRunning,
  DEFAULT_DISCOVERY_PORTS,
  type DiscoveredTarget,
  type DiscoverOptions,
  type DiscoverResult,
  type DiscoverToolDeps,
  type PortProbe,
} from './discover.js'
export {
  inspectSignature,
  type SignatureInfo,
  type SignatureStatus,
  type SignatureVerifier,
  type InspectSignatureOptions,
} from './signature.js'

/**
 * The lifecycle tools registered with the dispatcher by default, in a stable
 * order (lifecycle creation → inspection → teardown → discovery).
 */
export const LIFECYCLE_TOOLS: readonly AnyToolDefinition[] = [
  doctorTool,
  launchTool,
  attachTool,
  injectTool,
  statusTool,
  infoTool,
  windowsListTool,
  switchWindowTool,
  setWindowSizeTool,
  navigateTool,
  reloadTool,
  openUrlTool,
  surfacesListTool,
  switchSurfaceTool,
  discoverTool,
  detachTool,
  stopTool,
]
