// Environment diagnostics shared by the standalone CLI and `electron_doctor`.
// Base checks inspect only the server process and configured filesystem paths:
// they never launch an app or create a caller-owned directory. The standalone
// CLI may append a server-configuration check that loads only plugins explicitly
// selected by the operator, then tears them down without connecting stdio.

import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { StagewrightError } from './errors/registry.js'
import {
  INSTALL_ELECTRON_REMEDY,
  NPX_PREFIX_REMEDY,
  inspectDefaultElectron,
} from './runtime/default-electron.js'
import {
  assertNodePermissions,
  grantPath,
  hasDirectoryGrant,
  isNodePermissionDenied,
} from './runtime/node-permission.js'
import {
  ELECTRON_MIN_FOR_PLAYWRIGHT_166,
  PLAYWRIGHT_ELECTRON_32_FLOOR,
  checkPlaywrightElectronCompatibility,
  readResolvedPlaywrightVersion,
} from './runtime/playwright-electron-compat.js'
import {
  inventoryNativeAddons,
  probeElectronRuntime,
  readDeclaredElectronVersion,
  resolveElectronExecutableFromPackageManifest,
  resolveProjectElectron,
  type ElectronRuntimeVersions,
  type NativeAddonInventory,
  type ProjectElectronResolution,
  type ResolvedProjectElectron,
} from './runtime/project-electron.js'
import { VERSION } from './version.js'

const APP_LOCAL_RUNTIME_HINT =
  'Under --app-root a main launch already uses the app-local Electron binary; do not pass runtime:"server" for this app.'

type DirectoryStatus = 'accessible' | 'not_directory' | 'missing' | 'denied'

export interface DoctorCheck {
  readonly id:
    | 'node'
    | 'playwright'
    | 'electron'
    | 'electron_env'
    | 'display'
    | 'app_root'
    | 'screenshot_dir'
    | 'eval_policy'
    | 'project_runtime'
    | 'server_config'
    | 'node_permission'
  readonly status: 'pass' | 'fail' | 'skip' | 'warn'
  readonly message: string
  readonly hint?: string
  readonly code?: string
  readonly details?: Readonly<Record<string, unknown>>
}

/** Exact facts about the Node process hosting the MCP server. */
export interface ServerRuntimeDetails {
  readonly core: string
  readonly node: string
  readonly v8?: string
  readonly nodeModuleVersion?: string
  readonly playwright?: string
  readonly electron?: string
  /** Runtime facts for the server-resolvable Electron binary used by a default launch. */
  readonly electronRuntime?: ElectronRuntimeVersions
}

/** Bounded, machine-readable facts about an app-root Electron runtime. */
export interface ProjectRuntimeDetails {
  readonly declaredElectron?: string
  readonly installedElectron?: string
  readonly target?: ElectronRuntimeVersions
  readonly nativeAddons: NativeAddonInventory
  /** Present when the bounded addon inventory could not complete. */
  readonly nativeAddonInventoryError?: string
}

export interface DoctorReport {
  readonly ok: boolean
  readonly checks: readonly DoctorCheck[]
  readonly runtime: {
    readonly server: ServerRuntimeDetails
    readonly project?: ProjectRuntimeDetails
  }
}

export interface DoctorOptions {
  readonly appRoot?: string
  readonly screenshotDir?: string
  readonly allowEvalMain: boolean
  readonly allowEvalRenderer: boolean
  /** Standalone-CLI result from validating the exact serve configuration. */
  readonly serverConfiguration?: {
    readonly ok: boolean
    readonly status?: 'pass' | 'warn'
    readonly message: string
    readonly hint?: string
    readonly code?: string
    readonly details?: Readonly<Record<string, unknown>>
  }
}

// Injectable dependencies make missing-runtime and cross-platform cases
// unit-testable without mutating process state or workspace packages.
export interface DoctorDeps {
  readonly nodeVersion?: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly resolvePackage?: (name: 'playwright' | 'electron') => Promise<void>
  /** Directory of a copy the current project has but the server cannot resolve. */
  readonly findProjectCopy?: (name: 'playwright' | 'electron') => string | undefined
  readonly inspectDirectory?: (path: string, requireWritable: boolean) => Promise<DirectoryStatus>
  readonly serverRuntime?: () => Promise<ServerRuntimeDetails>
  readonly resolveProjectElectron?: (appRoot: string) => Promise<ProjectElectronResolution>
  readonly readDeclaredElectronVersion?: (appRoot: string) => Promise<string | undefined>
  readonly probeElectronRuntime?: (executablePath: string) => Promise<ElectronRuntimeVersions>
  readonly inventoryNativeAddons?: (appRoot: string) => Promise<NativeAddonInventory>
  readonly defaultElectronPin?: string
}

// Mirrors engines.node; the manifest drift test keeps them equal.
export const NODE_FLOOR = '26.15.0'
// Patched Maintenance LTS floors: warn-only, not tested in CI. Review with NODE_FLOOR on each Node security release.
export const NODE_MAINTENANCE_LTS_FLOORS: Readonly<Record<number, string>> = {
  22: '22.24.0',
  24: '24.24.0',
}
// Playwright 1.64.1 fixed missing Electron windows that have not navigated yet at connect time.
export const PLAYWRIGHT_MIN_RECOMMENDED = '1.64.1'
// Playwright 1.66.0 strips ELECTRON_RUN_AS_NODE before spawning the Electron child process.
export const PLAYWRIGHT_RUN_AS_NODE_FIX = PLAYWRIGHT_ELECTRON_32_FLOOR

async function resolvePackage(name: 'playwright' | 'electron'): Promise<void> {
  // Doctor only needs to establish that the optional peer can be resolved. Importing Electron's
  // package entry may download a missing binary and print progress to stdout, which would corrupt
  // the documented machine-readable `doctor --json` channel.
  if (name === 'electron') {
    // Same metadata check electron_launch runs, so doctor passes only when a launch would not
    // trigger that download.
    const runtime = await inspectDefaultElectron()
    if (!runtime.ok) throw new Error(runtime.message)
    return
  }
  createRequire(import.meta.url).resolve(`${name}/package.json`)
}

// A project copy does not establish how the server was installed or started. It can explain
// a missing peer under npx, but also occurs with separate local server/project installations.
function findProjectCopy(name: 'playwright' | 'electron'): string | undefined {
  const manifest = `${name}/package.json`
  try {
    createRequire(import.meta.url).resolve(manifest)
    return undefined
  } catch {
    // Not resolvable by the server; see whether the project has it.
  }
  try {
    return dirname(createRequire(join(process.cwd(), 'noop.js')).resolve(manifest))
  } catch {
    return undefined
  }
}

/** Describe the resolution boundary and offer the npx remedy only conditionally. */
export function projectCopyPeerHint(name: string, projectCopy: string): string {
  return `${name} is available in the current project (${projectCopy}) but is not resolvable by the server. ${NPX_PREFIX_REMEDY}`
}

async function resolveServerElectron(): Promise<ResolvedProjectElectron | undefined> {
  try {
    const requireFromHere = createRequire(import.meta.url)
    return await resolveElectronExecutableFromPackageManifest(
      requireFromHere.resolve('electron/package.json'),
      {},
    )
  } catch {
    return undefined
  }
}

async function serverRuntimeDetails(): Promise<ServerRuntimeDetails> {
  const [playwright, installedElectron] = await Promise.all([
    readResolvedPlaywrightVersion(),
    resolveServerElectron(),
  ])
  let electronRuntime: ElectronRuntimeVersions | undefined
  if (installedElectron !== undefined) {
    try {
      electronRuntime = await probeElectronRuntime(installedElectron.executablePath)
    } catch {
      // The doctor report still exposes the package version. The project check turns an unavailable
      // default-runtime ABI comparison into an actionable warning when native addons are present.
    }
  }
  return {
    core: VERSION,
    node: process.version,
    ...(process.versions.v8 !== undefined ? { v8: process.versions.v8 } : {}),
    ...(process.versions.modules !== undefined
      ? { nodeModuleVersion: process.versions.modules }
      : {}),
    ...(playwright !== undefined ? { playwright } : {}),
    ...(installedElectron?.version !== undefined ? { electron: installedElectron.version } : {}),
    ...(electronRuntime !== undefined ? { electronRuntime } : {}),
  }
}

async function inspectDirectory(path: string, requireWritable: boolean): Promise<DirectoryStatus> {
  try {
    const info = await stat(path)
    if (!info.isDirectory()) return 'not_directory'
    await access(path, requireWritable ? constants.W_OK : constants.R_OK)
    return hasDirectoryGrant(path, requireWritable) ? 'accessible' : 'denied'
  } catch (cause) {
    return isNodePermissionDenied(cause) ? 'denied' : 'missing'
  }
}

function parseSemver(
  version: string,
): { readonly core: readonly [number, number, number]; readonly prerelease: boolean } | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    version.trim(),
  )
  if (match === null) return undefined
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] !== undefined,
  }
}

/**
 * Compare a semver string against a stable release floor (`major.minor.patch`).
 * Returns `undefined` when either version cannot be parsed or when `floor` is a prerelease.
 */
export function isVersionAtLeast(actual: string, floor: string): boolean | undefined {
  const parsedActual = parseSemver(actual)
  const parsedFloor = parseSemver(floor)
  if (parsedActual === undefined || parsedFloor === undefined || parsedFloor.prerelease) {
    return undefined
  }
  for (let i = 0; i < 3; i += 1) {
    const a = parsedActual.core[i] ?? 0
    const b = parsedFloor.core[i] ?? 0
    if (a !== b) return a > b
  }
  if (parsedActual.prerelease) return false
  return true
}

function nodeCheck(nodeVersion: string): DoctorCheck {
  if (isVersionAtLeast(nodeVersion, NODE_FLOOR) === true) {
    return {
      id: 'node',
      status: 'pass',
      message: `Node ${nodeVersion} satisfies the >=${NODE_FLOOR} floor.`,
    }
  }
  const parsed = parseSemver(nodeVersion)
  if (parsed !== undefined) {
    const line = parsed.core[0]
    const maintenanceFloor = Object.hasOwn(NODE_MAINTENANCE_LTS_FLOORS, line)
      ? NODE_MAINTENANCE_LTS_FLOORS[line]
      : undefined
    if (maintenanceFloor !== undefined) {
      const details = {
        reason:
          isVersionAtLeast(nodeVersion, maintenanceFloor) === true
            ? 'maintenance_lts'
            : 'unpatched_maintenance_lts',
        line,
        maintenance_floor: maintenanceFloor,
        required_floor: NODE_FLOOR,
      }
      if (details.reason === 'maintenance_lts') {
        return {
          id: 'node',
          status: 'warn',
          message: `Node ${nodeVersion} is a patched Maintenance LTS release, unsupported and not tested (supported floor: >=${NODE_FLOOR}).`,
          hint: `Upgrade to Node ${NODE_FLOOR} or newer (Active LTS). Node ${Object.keys(NODE_MAINTENANCE_LTS_FLOORS).join('/')} may run, but nothing verifies it and npm may report EBADENGINE.`,
          details,
        }
      }
      return {
        id: 'node',
        status: 'fail',
        message: `Node ${nodeVersion} is below the >=${maintenanceFloor} security floor for Node ${line} (supported floor: >=${NODE_FLOOR}).`,
        hint: `Upgrade to Node ${NODE_FLOOR} or newer (Active LTS), or at least Node ${maintenanceFloor} on this Maintenance LTS line, then rerun doctor.`,
        details,
      }
    }
  }
  return {
    id: 'node',
    status: 'fail',
    message: `Node ${nodeVersion} is below the required >=${NODE_FLOOR} version.`,
    hint: `Install Node ${NODE_FLOOR} or newer, then rerun doctor.`,
  }
}

async function packageCheck(
  name: 'playwright' | 'electron',
  resolve: (name: 'playwright' | 'electron') => Promise<void>,
  projectCopyOf: (name: 'playwright' | 'electron') => string | undefined,
): Promise<DoctorCheck> {
  try {
    await resolve(name)
    return {
      id: name,
      status: 'pass',
      message: `${name} is resolvable by the server process.`,
    }
  } catch (cause) {
    if (isNodePermissionDenied(cause)) {
      return {
        id: name,
        status: 'fail',
        message: `${name} could not be checked: ${cause.message} Refused: ${cause.resource ?? 'unknown path'}`,
        hint: `Grant the server read access to the folder that holds ${name}, then restart it.`,
      }
    }
    const remedy =
      name === 'playwright'
        ? 'Add --package playwright@<version> to the npx command that starts the server, or install it beside core.'
        : `${INSTALL_ELECTRON_REMEDY} If the package itself is missing, add --package electron@<version> to that list first. Alternatively pass executablePath to electron_launch.`
    const projectCopy = projectCopyOf(name)
    return {
      id: name,
      status: 'fail',
      message: `${name} is not usable by the server process: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
      hint:
        projectCopy !== undefined ? `${projectCopyPeerHint(name, projectCopy)} ${remedy}` : remedy,
      ...(projectCopy !== undefined ? { details: { project_copy: projectCopy } } : {}),
    }
  }
}

/** Apply the Playwright minimum-version diagnostic on top of a passing resolution check. */
export function applyPlaywrightVersionCheck(
  base: DoctorCheck,
  resolvedVersion: string | undefined,
): DoctorCheck {
  if (base.status !== 'pass' || resolvedVersion === undefined) return base
  if (isVersionAtLeast(resolvedVersion, PLAYWRIGHT_MIN_RECOMMENDED) === false) {
    return {
      ...base,
      status: 'warn',
      message: `Playwright ${resolvedVersion} is older than ${PLAYWRIGHT_MIN_RECOMMENDED} and may miss Electron startup windows that have not navigated yet.`,
      hint: `Upgrade to playwright >= ${PLAYWRIGHT_RUN_AS_NODE_FIX} (requires Electron >= ${ELECTRON_MIN_FOR_PLAYWRIGHT_166}) so unnavigated startup windows are tracked and ELECTRON_RUN_AS_NODE is stripped from launched apps.`,
      details: {
        ...base.details,
        version: resolvedVersion,
        min_recommended: PLAYWRIGHT_MIN_RECOMMENDED,
      },
    }
  }
  return {
    ...base,
    details: {
      ...base.details,
      version: resolvedVersion,
    },
  }
}

async function playwrightCheck(
  resolve: (name: 'playwright' | 'electron') => Promise<void>,
  projectCopyOf: (name: 'playwright' | 'electron') => string | undefined,
  resolvedVersion: string | undefined,
): Promise<DoctorCheck> {
  const base = await packageCheck('playwright', resolve, projectCopyOf)
  return applyPlaywrightVersionCheck(base, resolvedVersion)
}

function readEnvVar(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[name]
  if (direct !== undefined) return direct
  if (platform !== 'win32') return undefined
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && value !== undefined) return value
  }
  return undefined
}

function electronEnvCheck(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  resolvedPlaywright: string | undefined,
): DoctorCheck {
  const value = readEnvVar(env, 'ELECTRON_RUN_AS_NODE', platform)
  if (value !== undefined && value !== '') {
    const stripComparison =
      resolvedPlaywright !== undefined
        ? isVersionAtLeast(resolvedPlaywright, PLAYWRIGHT_RUN_AS_NODE_FIX)
        : undefined
    if (stripComparison === true) {
      return {
        id: 'electron_env',
        status: 'warn',
        message: `ELECTRON_RUN_AS_NODE is set in the server environment. Playwright ${resolvedPlaywright} strips it during electron_launch, but direct Electron spawns or older Playwright copies can still inherit it and launch Electron as plain Node.`,
        hint: 'Unset ELECTRON_RUN_AS_NODE in the MCP server entry env if direct Electron spawns are affected; do not unset it globally when the MCP host itself runs under Electron (such as VS Code or Cursor).',
        details: {
          variable: 'ELECTRON_RUN_AS_NODE',
          playwright: resolvedPlaywright,
          playwright_strips_var: true,
        },
      }
    }
    const message =
      stripComparison === false
        ? `ELECTRON_RUN_AS_NODE is set in the server environment; Playwright ${resolvedPlaywright} (< ${PLAYWRIGHT_RUN_AS_NODE_FIX}) inherits it and can launch Electron as plain Node.`
        : `ELECTRON_RUN_AS_NODE is set in the server environment; Playwright releases older than ${PLAYWRIGHT_RUN_AS_NODE_FIX} inherit it and can launch Electron as plain Node.`
    return {
      id: 'electron_env',
      status: 'warn',
      message,
      hint: `Upgrade to playwright >= ${PLAYWRIGHT_RUN_AS_NODE_FIX} (requires Electron >= ${ELECTRON_MIN_FOR_PLAYWRIGHT_166}) or unset ELECTRON_RUN_AS_NODE in the MCP server entry env (do not unset it globally when the MCP host itself runs under Electron).`,
      details: {
        variable: 'ELECTRON_RUN_AS_NODE',
        ...(resolvedPlaywright !== undefined ? { playwright: resolvedPlaywright } : {}),
        ...(stripComparison === false ? { playwright_strips_var: false } : {}),
      },
    }
  }
  return {
    id: 'electron_env',
    status: 'pass',
    message: 'ELECTRON_RUN_AS_NODE is not set in the server environment.',
  }
}

/** Under --app-root with a project Electron that runs, the server's own copy is only a fallback. */
function optionalServerElectron(check: DoctorCheck): DoctorCheck {
  if (check.status !== 'fail') return check
  return {
    id: check.id,
    status: 'warn',
    message: `${check.message} Launches use the project Electron under --app-root.`,
    hint: 'Only runtime:"server", or a project Electron whose fuses block Playwright, falls back to the server Electron; add --package electron@<version> if you need that fallback.',
  }
}

function checkServerElectronCompatibility(
  check: DoctorCheck,
  server: ServerRuntimeDetails,
): DoctorCheck {
  if (check.status !== 'pass') return check
  const incompatibility = checkPlaywrightElectronCompatibility(
    server.playwright,
    server.electronRuntime?.electron ?? server.electron,
  )
  if (incompatibility === undefined) return check
  return {
    id: check.id,
    status: 'warn',
    message: incompatibility.message,
    hint: incompatibility.hint,
    details: {
      reason: incompatibility.reason,
      playwright_version: incompatibility.playwrightVersion,
      electron_version: incompatibility.electronVersion,
    },
  }
}

function checkServerElectronPinFreshness(
  check: DoctorCheck,
  server: ServerRuntimeDetails,
  defaultElectronPin: string,
): DoctorCheck {
  if (check.status !== 'pass') return check
  const actualVersion = server.electronRuntime?.electron ?? server.electron
  if (actualVersion === undefined) return check
  const parsedActual = parseSemver(actualVersion)
  const parsedPin = parseSemver(defaultElectronPin)
  if (parsedActual === undefined || parsedPin === undefined) return check
  if (parsedActual.core[0] !== parsedPin.core[0]) return check
  if (isVersionAtLeast(actualVersion, defaultElectronPin) !== false) return check
  return {
    id: check.id,
    status: 'warn',
    message: `Server Electron ${actualVersion} is behind the default Electron ${defaultElectronPin} pin on the Electron ${parsedPin.core[0]} line.`,
    hint: `Update the server Electron package to electron@${defaultElectronPin} or newer on the Electron ${parsedPin.core[0]} line (for npx installs, update --package electron@${defaultElectronPin}).`,
    details: {
      reason: 'electron_behind_default_pin',
      electron_version: actualVersion,
      default_electron_pin: defaultElectronPin,
    },
  }
}

function displayCheck(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): DoctorCheck {
  if (platform !== 'linux') {
    return {
      id: 'display',
      status: 'skip',
      message: 'Display preflight applies only to Linux.',
    }
  }
  if (env['DISPLAY'] !== undefined || env['WAYLAND_DISPLAY'] !== undefined) {
    return { id: 'display', status: 'pass', message: 'Linux display environment is configured.' }
  }
  return {
    id: 'display',
    status: 'fail',
    message: 'Linux has neither DISPLAY nor WAYLAND_DISPLAY configured.',
    hint: 'Run under a desktop session or xvfb-run before launching a headed Electron app.',
  }
}

async function directoryCheck(
  id: 'app_root' | 'screenshot_dir',
  path: string | undefined,
  inspect: (path: string, requireWritable: boolean) => Promise<DirectoryStatus>,
): Promise<DoctorCheck> {
  if (path === undefined) {
    return {
      id,
      status: 'skip',
      message:
        id === 'app_root'
          ? 'No app-root confinement is configured.'
          : 'No screenshot directory is configured; screenshots use the OS temporary directory by default.',
    }
  }
  const requireWritable = id === 'screenshot_dir'
  const status = await inspect(path, requireWritable)
  if (status === 'accessible') {
    return {
      id,
      status: 'pass',
      message: `${id === 'app_root' ? 'App root is readable' : 'Screenshot directory is writable'}: ${path}`,
    }
  }
  if (status === 'denied') {
    return {
      id,
      status: 'fail',
      code: 'HOST_PERMISSION_DENIED',
      message: `${id === 'app_root' ? 'App root' : 'Screenshot directory'} is not covered by the server's Node permission grants: ${path}`,
      hint: `Create the folder if needed, then restart the server with ${
        requireWritable ? '--allow-fs-read and --allow-fs-write' : '--allow-fs-read'
      } for ${grantPath(path)}.`,
    }
  }
  return {
    id,
    status: 'fail',
    message: `${id === 'app_root' ? 'App root' : 'Screenshot directory'} is ${
      status === 'missing'
        ? id === 'app_root'
          ? 'missing or unreadable'
          : 'missing or unwritable'
        : 'not a directory'
    }: ${path}`,
    hint: 'Create or correct the configured path before starting the server.',
  }
}

function evalPolicyCheck(opts: DoctorOptions): DoctorCheck {
  const enabled = [
    ...(opts.allowEvalMain ? ['main'] : []),
    ...(opts.allowEvalRenderer ? ['renderer'] : []),
  ]
  return {
    id: 'eval_policy',
    status: 'pass',
    message:
      enabled.length === 0
        ? 'Eval is disabled (safe default).'
        : `Eval is enabled for: ${enabled.join(', ')}.`,
  }
}

function projectRuntimeCheck(
  appRoot: string | undefined,
  server: ServerRuntimeDetails,
  project: ProjectRuntimeDetails | undefined,
  resolution: ProjectElectronResolution | undefined,
  probeError: unknown,
): DoctorCheck {
  if (appRoot === undefined) {
    return {
      id: 'project_runtime',
      status: 'skip',
      message: 'No app-root is configured; target Electron runtime alignment was not inspected.',
    }
  }
  if (resolution === undefined || !resolution.ok) {
    return {
      id: 'project_runtime',
      status: 'warn',
      message:
        resolution?.ok === false
          ? resolution.message
          : 'Target Electron runtime could not be resolved from the configured --app-root.',
      hint: 'Install Electron inside the app root, or pass executablePath explicitly when launching.',
    }
  }
  if (probeError !== undefined) {
    return {
      id: 'project_runtime',
      status: 'warn',
      message: `Resolved project Electron but its fixed runtime probe failed: ${failureMessage(probeError)}`,
      hint: isNodePermissionDenied(probeError)
        ? 'The server may not start the app-root Electron. Restart it with --allow-child-process to run this probe.'
        : 'Check that the app-root Electron binary is executable, then retry doctor.',
    }
  }
  const targetModules = project?.target?.nodeModuleVersion
  const sourceModules = server.electronRuntime?.nodeModuleVersion
  const hasNativeAddons = (project?.nativeAddons.paths.length ?? 0) > 0
  const warnings: string[] = []
  const hints: string[] = []
  const declared = project?.declaredElectron
  const installed = project?.installedElectron
  if (isExactVersion(declared) && installed !== undefined && declared !== installed) {
    warnings.push(
      `package.json declares Electron ${declared}, but the app root has ${installed} installed.`,
    )
    hints.push('Reinstall the declared Electron version or align the project manifest.')
  }
  if (
    project?.target?.electron !== undefined &&
    installed !== undefined &&
    project.target.electron !== installed
  ) {
    warnings.push(
      `The Electron binary reports ${project.target.electron}, but its package manifest reports ${installed}.`,
    )
    hints.push('Repair the Electron installation inside the configured app root.')
  }
  if (hasNativeAddons && targetModules !== undefined && sourceModules === undefined) {
    warnings.push(
      'The default server Electron ABI could not be inspected while native addons are present.',
    )
    hints.push(APP_LOCAL_RUNTIME_HINT)
  }
  if (
    targetModules !== undefined &&
    sourceModules !== undefined &&
    targetModules !== sourceModules &&
    hasNativeAddons
  ) {
    warnings.push(
      'The default and target Electron runtimes use different NODE_MODULE_VERSION values while native addons are present.',
    )
    hints.push(APP_LOCAL_RUNTIME_HINT)
  }
  if (project?.nativeAddonInventoryError !== undefined) {
    warnings.push(`Native-addon inventory failed: ${project.nativeAddonInventoryError}`)
    hints.push('Correct app-root permissions, then rerun doctor.')
  }
  const compatWarning = checkPlaywrightElectronCompatibility(
    server.playwright,
    project?.target?.electron ?? installed,
  )
  if (compatWarning !== undefined) {
    warnings.push(compatWarning.message)
    hints.push(compatWarning.hint)
  }
  if (warnings.length > 0) {
    return {
      id: 'project_runtime',
      status: 'warn',
      message: warnings.join(' '),
      hint: hints.join(' '),
      ...(compatWarning !== undefined
        ? {
            details: {
              reason: compatWarning.reason,
              playwright_version: compatWarning.playwrightVersion,
              electron_version: compatWarning.electronVersion,
            },
          }
        : {}),
    }
  }
  const inventorySuffix =
    project?.nativeAddons.truncated === true
      ? ' Native-addon inventory reached its safety limit.'
      : ''
  return {
    id: 'project_runtime',
    status: 'pass',
    message: `Project Electron ${project?.installedElectron ?? 'unknown'} resolved from --app-root; ${project?.nativeAddons.paths.length ?? 0} native addon(s) found.${inventorySuffix}`,
  }
}

function isExactVersion(value: string | undefined): value is string {
  return value !== undefined && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)
}

function failureMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

async function inspectProjectRuntime(
  appRoot: string | undefined,
  server: ServerRuntimeDetails,
  deps: DoctorDeps,
): Promise<{
  readonly check: DoctorCheck
  readonly details?: ProjectRuntimeDetails
  readonly resolved?: boolean
}> {
  if (appRoot === undefined) {
    return { check: projectRuntimeCheck(undefined, server, undefined, undefined, undefined) }
  }
  const resolveTarget = deps.resolveProjectElectron ?? resolveProjectElectron
  const declaredElectron = deps.readDeclaredElectronVersion ?? readDeclaredElectronVersion
  const probeTarget = deps.probeElectronRuntime ?? probeElectronRuntime
  const inventory = deps.inventoryNativeAddons ?? inventoryNativeAddons
  const [resolutionResult, declaredResult, nativeAddonsResult] = await Promise.allSettled([
    resolveTarget(appRoot),
    declaredElectron(appRoot),
    inventory(appRoot),
  ])
  const resolution: ProjectElectronResolution =
    resolutionResult.status === 'fulfilled'
      ? resolutionResult.value
      : {
          ok: false,
          message: `Could not resolve Electron from the configured --app-root: ${failureMessage(resolutionResult.reason)}`,
        }
  const declared = declaredResult.status === 'fulfilled' ? declaredResult.value : undefined
  const nativeAddonInventoryError =
    nativeAddonsResult.status === 'rejected' ? failureMessage(nativeAddonsResult.reason) : undefined
  const nativeAddons: NativeAddonInventory =
    nativeAddonsResult.status === 'fulfilled'
      ? nativeAddonsResult.value
      : { paths: [], truncated: true }
  if (!resolution.ok) {
    return {
      check: projectRuntimeCheck(appRoot, server, undefined, resolution, undefined),
      details: {
        ...(declared !== undefined ? { declaredElectron: declared } : {}),
        nativeAddons,
        ...(nativeAddonInventoryError !== undefined ? { nativeAddonInventoryError } : {}),
      },
    }
  }
  try {
    const target = await probeTarget(resolution.electron.executablePath)
    const details: ProjectRuntimeDetails = {
      ...(declared !== undefined ? { declaredElectron: declared } : {}),
      ...(resolution.electron.version !== undefined
        ? { installedElectron: resolution.electron.version }
        : {}),
      target,
      nativeAddons,
      ...(nativeAddonInventoryError !== undefined ? { nativeAddonInventoryError } : {}),
    }
    return {
      check: projectRuntimeCheck(appRoot, server, details, resolution, undefined),
      details,
      resolved: true,
    }
  } catch (cause) {
    const details: ProjectRuntimeDetails = {
      ...(declared !== undefined ? { declaredElectron: declared } : {}),
      ...(resolution.electron.version !== undefined
        ? { installedElectron: resolution.electron.version }
        : {}),
      nativeAddons,
      ...(nativeAddonInventoryError !== undefined ? { nativeAddonInventoryError } : {}),
    }
    return {
      check: projectRuntimeCheck(appRoot, server, details, resolution, cause),
      details,
    }
  }
}

/** Reported only when `node --permission` withholds a grant that sessions need. */
function nodePermissionChecks(): DoctorCheck[] {
  try {
    assertNodePermissions(['child', 'net'])
    return []
  } catch (err) {
    if (!(err instanceof StagewrightError)) throw err
    const { message, details = {} } = err
    // Attach profiles omit child processes on purpose, so only a missing network grant fails.
    const status = String(details['missing_flags']).includes('--allow-net') ? 'fail' : 'warn'
    const hint =
      'electron_launch needs both --allow-child-process and --allow-net; attach, inject and discovery need only --allow-net. The operator must restart the server to add them.'
    return [{ id: 'node_permission', status, message, hint, details }]
  }
}

// Run all preflights in stable output order.
export async function runDoctorChecks(
  opts: DoctorOptions,
  deps: DoctorDeps = {},
): Promise<DoctorReport> {
  const resolve = deps.resolvePackage ?? resolvePackage
  const projectCopyOf = deps.findProjectCopy ?? findProjectCopy
  const inspect = deps.inspectDirectory ?? inspectDirectory
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const serverRuntime = await (deps.serverRuntime ?? serverRuntimeDetails)()
  const projectRuntime = await inspectProjectRuntime(opts.appRoot, serverRuntime, deps)
  const appRootCheck = await directoryCheck('app_root', opts.appRoot, inspect)
  const projectRuntimeResult: DoctorCheck =
    appRootCheck.code === 'HOST_PERMISSION_DENIED' && projectRuntime.check.status === 'warn'
      ? { ...projectRuntime.check, hint: 'Grant the app root first; see the app_root check.' }
      : projectRuntime.check
  const rawElectronCheck = await packageCheck('electron', resolve, projectCopyOf)
  let electronCheck: DoctorCheck
  if (projectRuntime.resolved === true) {
    electronCheck = optionalServerElectron(rawElectronCheck)
  } else {
    const compatCheck = checkServerElectronCompatibility(rawElectronCheck, serverRuntime)
    if (compatCheck.status === 'pass') {
      // Dynamic import avoids a static doctor -> init -> tools -> lifecycle/doctor cycle.
      const defaultElectronPin =
        deps.defaultElectronPin ?? (await import('./init.js')).DEFAULT_ELECTRON_PIN
      electronCheck = checkServerElectronPinFreshness(
        compatCheck,
        serverRuntime,
        defaultElectronPin,
      )
    } else {
      electronCheck = compatCheck
    }
  }
  const checks = [
    nodeCheck(deps.nodeVersion ?? process.version),
    await playwrightCheck(resolve, projectCopyOf, serverRuntime.playwright),
    electronCheck,
    electronEnvCheck(env, platform, serverRuntime.playwright),
    displayCheck(platform, env),
    appRootCheck,
    await directoryCheck('screenshot_dir', opts.screenshotDir, inspect),
    evalPolicyCheck(opts),
    projectRuntimeResult,
    ...(opts.serverConfiguration !== undefined
      ? [
          {
            id: 'server_config' as const,
            status: opts.serverConfiguration.ok
              ? (opts.serverConfiguration.status ?? ('pass' as const))
              : ('fail' as const),
            message: opts.serverConfiguration.message,
            ...(opts.serverConfiguration.hint !== undefined
              ? { hint: opts.serverConfiguration.hint }
              : {}),
            ...(opts.serverConfiguration.code !== undefined
              ? { code: opts.serverConfiguration.code }
              : {}),
            ...(opts.serverConfiguration.details !== undefined
              ? { details: opts.serverConfiguration.details }
              : {}),
          },
        ]
      : []),
    ...nodePermissionChecks(),
  ]
  return {
    ok: checks.every((check) => check.status !== 'fail'),
    checks,
    runtime: {
      server: serverRuntime,
      ...(projectRuntime.details !== undefined ? { project: projectRuntime.details } : {}),
    },
  }
}
