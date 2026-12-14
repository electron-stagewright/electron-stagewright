/**
 * Read-only Electron fuse inspection for launch compatibility and security posture checks.
 *
 * Playwright's Electron launcher always passes `--inspect=0` to establish its main-process
 * control channel. A packaged binary with `EnableNodeCliInspectArguments` disabled cannot
 * support that launch path. Inspection is best-effort: an unreadable/non-Electron/unknown
 * fuse wire returns `undefined` so a diagnostic helper never invents incompatibility.
 *
 * @module
 */

import { stat } from 'node:fs/promises'

import {
  FuseState,
  FuseV1Options,
  FuseVersion,
  getCurrentFuseWire,
  pathToFuseFile,
} from '@electron/fuses'

/** Bounded states exposed to tools instead of raw fuse-wire bytes. */
export type ElectronFuseState = 'enabled' | 'disabled' | 'removed' | 'unknown'

/** Full Electron V1 fuse posture read from a packaged binary. */
export interface ElectronFuseInspection {
  readonly version: string
  readonly run_as_node: ElectronFuseState
  readonly enable_cookie_encryption: ElectronFuseState
  readonly enable_node_options_environment_variable: ElectronFuseState
  readonly enable_node_cli_inspect_arguments: ElectronFuseState
  readonly enable_embedded_asar_integrity_validation: ElectronFuseState
  readonly only_load_app_from_asar: ElectronFuseState
  readonly load_browser_process_specific_v8_snapshot: ElectronFuseState
  readonly grant_file_protocol_extra_privileges: ElectronFuseState
  readonly wasm_trap_handlers?: ElectronFuseState
}

/** Fuse facts relevant to Playwright Electron launch. */
export interface ElectronLaunchFuseInspection {
  readonly version: string
  readonly run_as_node: ElectronFuseState
  readonly node_cli_inspect_arguments: ElectronFuseState
  readonly blocks_playwright_launch: boolean
}

function readableState(value: FuseState | undefined): ElectronFuseState {
  switch (value) {
    case FuseState.ENABLE:
      return 'enabled'
    case FuseState.DISABLE:
      return 'disabled'
    case FuseState.REMOVED:
      return 'removed'
    default:
      return 'unknown'
  }
}

/** Convert a raw V1 fuse wire to the stable full-posture shape. */
export function describeElectronFuses(
  wire: Awaited<ReturnType<typeof getCurrentFuseWire>>,
): ElectronFuseInspection | undefined {
  if (wire.version !== FuseVersion.V1) return undefined
  const wasmTrapHandlers = wire[FuseV1Options.WasmTrapHandlers]
  return {
    version: wire.version,
    run_as_node: readableState(wire[FuseV1Options.RunAsNode]),
    enable_cookie_encryption: readableState(wire[FuseV1Options.EnableCookieEncryption]),
    enable_node_options_environment_variable: readableState(
      wire[FuseV1Options.EnableNodeOptionsEnvironmentVariable],
    ),
    enable_node_cli_inspect_arguments: readableState(
      wire[FuseV1Options.EnableNodeCliInspectArguments],
    ),
    enable_embedded_asar_integrity_validation: readableState(
      wire[FuseV1Options.EnableEmbeddedAsarIntegrityValidation],
    ),
    only_load_app_from_asar: readableState(wire[FuseV1Options.OnlyLoadAppFromAsar]),
    load_browser_process_specific_v8_snapshot: readableState(
      wire[FuseV1Options.LoadBrowserProcessSpecificV8Snapshot],
    ),
    grant_file_protocol_extra_privileges: readableState(
      wire[FuseV1Options.GrantFileProtocolExtraPrivileges],
    ),
    ...(wasmTrapHandlers === undefined
      ? {}
      : { wasm_trap_handlers: readableState(wasmTrapHandlers) }),
  }
}

function toLaunchFuseInspection(
  fuses: ElectronFuseInspection | undefined,
): ElectronLaunchFuseInspection | undefined {
  if (fuses === undefined) return undefined
  const nodeCliInspect = fuses.enable_node_cli_inspect_arguments
  return {
    version: fuses.version,
    run_as_node: fuses.run_as_node,
    node_cli_inspect_arguments: nodeCliInspect,
    blocks_playwright_launch: nodeCliInspect === 'disabled' || nodeCliInspect === 'removed',
  }
}

/** Convert a raw V1 fuse wire to the stable launch-diagnostic shape. */
export function describeElectronLaunchFuses(
  wire: Awaited<ReturnType<typeof getCurrentFuseWire>>,
): ElectronLaunchFuseInspection | undefined {
  return toLaunchFuseInspection(describeElectronFuses(wire))
}

const inspectionCache = new Map<string, Promise<ElectronFuseInspection | undefined>>()
const MAX_CACHED_INSPECTIONS = 64
const MAX_FUSE_FILE_BYTES = 1024 * 1024 * 1024 // 1 GiB upper bound (universal Electron frameworks are <500 MiB)

function isMissingSentinelError(error: unknown): boolean {
  return (
    error instanceof Error &&
    !('code' in error) &&
    error.message.includes('Could not find sentinel')
  )
}

/**
 * Inspect all V1 fuses of an Electron binary or macOS app path once per server process.
 * Failures convert to `undefined` so missing/non-Electron sentinels never throw.
 */
export async function inspectElectronFuses(
  executablePath: string,
): Promise<ElectronFuseInspection | undefined> {
  let fuseFilePath: string
  let metadata
  try {
    fuseFilePath = pathToFuseFile(executablePath)
    metadata = await stat(fuseFilePath)
  } catch {
    return undefined
  }
  if (!metadata.isFile() || metadata.size === 0 || metadata.size > MAX_FUSE_FILE_BYTES) {
    return undefined
  }

  // Fuses live in the Electron framework on macOS rather than the small app executable.
  // Keying by that actual file's identity avoids stale results after an in-place rebuild.
  const cacheKey = `${fuseFilePath}:${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeMs}`
  const cached = inspectionCache.get(cacheKey)
  if (cached !== undefined) return cached

  const inspection = getCurrentFuseWire(executablePath)
    .then(describeElectronFuses)
    .catch((error: unknown) => {
      // Do not pin transient I/O errors (e.g. EBUSY, EMFILE, EACCES) in the process cache.
      if (!isMissingSentinelError(error) && inspectionCache.get(cacheKey) === inspection) {
        inspectionCache.delete(cacheKey)
      }
      return undefined
    })

  if (inspectionCache.size >= MAX_CACHED_INSPECTIONS) {
    const oldest = inspectionCache.keys().next().value
    if (oldest !== undefined) inspectionCache.delete(oldest)
  }
  inspectionCache.set(cacheKey, inspection)
  return inspection
}

/**
 * Inspect an Electron binary or macOS app path once per server process for launch compatibility.
 * Failures are intentionally converted to `undefined`: absence of positive evidence must never
 * block a launch.
 */
export function inspectElectronLaunchFuses(
  executablePath: string,
): Promise<ElectronLaunchFuseInspection | undefined> {
  return inspectElectronFuses(executablePath).then(toLaunchFuseInspection)
}
