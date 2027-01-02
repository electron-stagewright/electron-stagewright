/**
 * Playwright Electron SDK loading, launch option construction, and launch error classification.
 *
 * @module
 */

import { StagewrightError } from '../errors/registry.js'
import {
  INSTALL_ELECTRON_REMEDY,
  NPX_PREFIX_REMEDY,
  inspectDefaultElectron,
  type DefaultElectronStatus,
} from '../runtime/default-electron.js'
import { hostPermissionDenied, isNodePermissionDenied } from '../runtime/node-permission.js'
import {
  PLAYWRIGHT_ELECTRON_COMPAT_NEXT_ACTIONS,
  checkPlaywrightElectronCompatibility,
  inspectExecutableElectronVersion,
  readResolvedPlaywrightVersion,
} from '../runtime/playwright-electron-compat.js'
import { credentialStoreArgs } from './credential-store.js'
import type { PWElectron, PWModule } from './playwright-electron-api.js'
import type { KillProcessTree } from './process-tree.js'
import { TRANSPORT_ID } from './pw-helpers.js'
import type { LaunchOptions } from './types.js'

export interface PlaywrightElectronTransportOptions {
  readonly loadElectron?: () => Promise<PWElectron>
  /**
   * Override for the window-recovery budget (how long a session waits for a
   * window to (re)appear when Playwright's known list is empty). Primarily a
   * test seam; defaults to 10s.
   */
  readonly windowRecoveryBudgetMs?: number
  /** Platform override for the credential-store default. Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Kills the app's process tree on a forced or escalated stop. Test seam. */
  readonly killProcessTree?: KillProcessTree
}

const PLAYWRIGHT_CHROMIUM_SANDBOX_FLOOR = '1.59.0'
const STRICT_SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/i

function checkPlaywrightChromiumSandboxVersion(rawVersion: string | undefined): {
  readonly supported: boolean
  readonly normalized: string | null
} {
  if (rawVersion === undefined) return { supported: false, normalized: null }
  const trimmed = rawVersion.trim()
  const normalized = trimmed.replace(/^v/i, '')
  const match = STRICT_SEMVER_PATTERN.exec(trimmed)
  if (match === null) {
    return { supported: false, normalized: normalized === '' ? null : normalized }
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const prerelease = match[4]
  const supported =
    major > 1 ||
    (major === 1 && minor > 59) ||
    (major === 1 && minor === 59 && (patch > 0 || prerelease === undefined))
  return { supported, normalized }
}

export interface PlaywrightLaunchOptions {
  readonly executablePath?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly timeout?: number
  readonly chromiumSandbox?: boolean
}

export interface LoadPlaywrightElectronDeps {
  readonly importPlaywright?: () => Promise<PWModule>
  readonly inspectElectron?: () => Promise<DefaultElectronStatus>
  readonly readPlaywrightVersion?: () => Promise<string | undefined>
  readonly inspectExecutableElectronVersion?: (
    executablePath: string,
  ) => Promise<string | undefined>
}

export function electronRuntimeMissing(
  reason: 'package_missing' | 'binary_missing',
  message: string,
  details: Record<string, unknown> = {},
): StagewrightError {
  const remedy =
    reason === 'binary_missing'
      ? INSTALL_ELECTRON_REMEDY
      : `Add --package electron@<version> to the npx command that starts the server, then run install-electron with that list. ${NPX_PREFIX_REMEDY}`
  return new StagewrightError(
    'ELECTRON_RUNTIME_MISSING',
    `${message} ${remedy} Alternatively pass executablePath, or install Electron in the app and start the server with --app-root so launches use it.`,
    { transport: TRANSPORT_ID, reason, ...details },
  )
}

/**
 * Load Playwright's `_electron`. A launch without `executablePath` makes Playwright load the
 * `electron` package, which can download a missing binary and write to stdout, so it is refused
 * first when that would happen.
 */
export async function loadPlaywrightElectron(
  deps: LoadPlaywrightElectronDeps = {},
): Promise<PWElectron> {
  let mod: PWModule
  try {
    mod = await (deps.importPlaywright ?? (async () => (await import('playwright')) as PWModule))()
  } catch (cause) {
    if (isNodePermissionDenied(cause)) {
      throw hostPermissionDenied(cause, {
        operation: 'Could not load Playwright',
        serverNeedsPath: true,
      })
    }
    throw new StagewrightError(
      'TRANSPORT_UNSUPPORTED',
      `Playwright peer dependency is not installed. Add --package playwright@<version> to the npx command that starts the server, or install it beside core. ${NPX_PREFIX_REMEDY}`,
      {
        transport: TRANSPORT_ID,
        cause: cause instanceof Error ? cause.message : String(cause),
      },
    )
  }
  const electron = mod._electron ?? mod.default?._electron
  if (!electron) {
    throw new StagewrightError(
      'TRANSPORT_UNSUPPORTED',
      'The installed playwright build does not expose the experimental _electron API. Upgrade to playwright >= 1.49.',
      { transport: TRANSPORT_ID },
    )
  }
  const inspect = deps.inspectElectron ?? (() => inspectDefaultElectron())
  // Only read core's resolved Playwright version when Playwright itself was not injected.
  const readPlaywright =
    deps.readPlaywrightVersion ??
    (deps.importPlaywright === undefined ? readResolvedPlaywrightVersion : async () => undefined)
  const inspectExecutableVersion =
    deps.inspectExecutableElectronVersion ?? inspectExecutableElectronVersion
  return {
    async launch(opts) {
      let cachedPlaywrightVersion: Promise<string | undefined> | undefined
      const getPlaywrightVersion = (): Promise<string | undefined> => {
        cachedPlaywrightVersion ??= readPlaywright()
        return cachedPlaywrightVersion
      }
      if (opts.chromiumSandbox === true) {
        const rawPlaywrightVersion = await getPlaywrightVersion()
        const { supported, normalized } =
          checkPlaywrightChromiumSandboxVersion(rawPlaywrightVersion)
        if (!supported) {
          const foundLabel = normalized === null ? 'unknown' : normalized
          throw new StagewrightError(
            'TRANSPORT_UNSUPPORTED',
            `chromiumSandbox requires playwright >= ${PLAYWRIGHT_CHROMIUM_SANDBOX_FLOOR}, but resolved playwright version is ${foundLabel}; older or unverified releases may ignore chromiumSandbox and still pass --no-sandbox on Linux.`,
            {
              transport: TRANSPORT_ID,
              reason: 'playwright_chromium_sandbox_unsupported',
              playwright_version: normalized,
              min_playwright_version: PLAYWRIGHT_CHROMIUM_SANDBOX_FLOOR,
            },
            `Upgrade playwright to >= ${PLAYWRIGHT_CHROMIUM_SANDBOX_FLOOR}, or omit --chromium-sandbox.`,
          )
        }
      }
      let targetElectronVersion: string | undefined
      const executablePath = opts.executablePath?.trim()
      if (executablePath === undefined || executablePath === '') {
        const runtime = await inspect()
        if (!runtime.ok) {
          throw electronRuntimeMissing(
            runtime.reason,
            runtime.message,
            runtime.version !== undefined ? { electron_version: runtime.version } : {},
          )
        }
        targetElectronVersion = runtime.version
      } else {
        targetElectronVersion = await inspectExecutableVersion(executablePath)
      }
      if (targetElectronVersion !== undefined) {
        const playwrightVersion = await getPlaywrightVersion()
        const incompatibility = checkPlaywrightElectronCompatibility(
          playwrightVersion,
          targetElectronVersion,
        )
        if (incompatibility !== undefined) {
          throw new StagewrightError(
            'LAUNCH_FAILED',
            incompatibility.message,
            {
              transport: TRANSPORT_ID,
              reason: incompatibility.reason,
              playwright_version: incompatibility.playwrightVersion,
              electron_version: incompatibility.electronVersion,
            },
            incompatibility.hint,
            PLAYWRIGHT_ELECTRON_COMPAT_NEXT_ACTIONS,
          )
        }
      }
      return electron.launch(opts)
    },
  }
}

export function mergeEnv(
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (env === undefined) return undefined
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
  return { ...base, ...env }
}

/**
 * Switches added ahead of the caller's: Playwright prepends `--no-sandbox` on Linux unless
 * `chromiumSandbox: true` is passed.
 */
export function playwrightLaunchSwitches(
  opts: LaunchOptions,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  return [
    ...(platform === 'linux' && opts.chromiumSandbox !== true ? ['--no-sandbox'] : []),
    ...credentialStoreArgs(opts.args ?? [], opts.credentialStore ?? 'testing', platform),
  ]
}

export function buildPlaywrightLaunchOptions(
  opts: LaunchOptions,
  platform: NodeJS.Platform = process.platform,
): PlaywrightLaunchOptions {
  if (opts.appPath === undefined && opts.executablePath === undefined) {
    throw new StagewrightError('BAD_ARGUMENT', 'launch requires appPath or executablePath.', {
      transport: TRANSPORT_ID,
    })
  }

  const callerArgs = opts.args ?? []
  const switches = [
    ...credentialStoreArgs(callerArgs, opts.credentialStore ?? 'testing', platform),
    ...callerArgs,
  ]
  const args = opts.appPath !== undefined ? [opts.appPath, ...switches] : switches
  const env = mergeEnv(opts.env)

  return {
    ...(opts.executablePath !== undefined ? { executablePath: opts.executablePath } : {}),
    ...(args.length > 0 ? { args } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
    ...(opts.chromiumSandbox === true ? { chromiumSandbox: true } : {}),
  }
}

export function isMissingElectronRuntime(message: string): boolean {
  return /cannot find (?:module|package) ['"]electron['"]/i.test(message)
}

export function isLaunchTimeoutError(cause: unknown, message: string): boolean {
  if (cause instanceof Error && cause.name === 'TimeoutError') return true
  return /timed?\s?out|timeout\s+\d+\s*ms|timeout\s+exceeded/i.test(message)
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
