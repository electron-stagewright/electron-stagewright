/**
 * Compatibility checks between the resolved Playwright and Electron versions.
 *
 * Playwright 1.66.0 obtains the main-process `electron` module through
 * `process.getBuiltinModule('module').createRequire(process.execPath)('electron')`,
 * an API added in Node 22.3.0 and backported to 20.16.0 (available in Electron 32+).
 * This module provides one shared predicate and metadata lookup for both `pw-launch`
 * preflight and `doctor`.
 *
 * @module
 */

import { access, readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'

import { satisfies } from '../plugins/semver.js'
import { rethrowNodePermissionDenied } from './node-permission.js'

export const PLAYWRIGHT_ELECTRON_32_FLOOR = '1.66.0'
export const ELECTRON_MIN_FOR_PLAYWRIGHT_166 = '32.0.0'
export const PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON = 'playwright_requires_electron_32'
export const PLAYWRIGHT_ELECTRON_COMPAT_HINT = `Upgrade Electron to >= ${ELECTRON_MIN_FOR_PLAYWRIGHT_166}, or pin Playwright to < ${PLAYWRIGHT_ELECTRON_32_FLOOR} (for example playwright@1.65.x).`

export const PLAYWRIGHT_ELECTRON_COMPAT_NEXT_ACTIONS: readonly string[] = Object.freeze([
  PLAYWRIGHT_ELECTRON_COMPAT_HINT,
  'electron_doctor()',
])

export interface PlaywrightElectronIncompatibility {
  readonly reason: typeof PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON
  readonly playwrightVersion: string
  readonly electronVersion: string
  readonly message: string
  readonly hint: string
}

export interface ExecutableElectronVersionDeps {
  readonly realpath?: (path: string) => Promise<string>
  readonly readFile?: (path: string, encoding: BufferEncoding) => Promise<string>
  readonly access?: (path: string) => Promise<void>
}

const EXACT_VERSION_PATTERN = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const MAX_DIST_ASCENT_STEPS = 6

/**
 * Return structured incompatibility metadata when Playwright >= 1.66.0 is paired
 * with Electron < 32.0.0, or `undefined` when compatible or undetermined.
 */
export function checkPlaywrightElectronCompatibility(
  playwrightVersion: string | undefined,
  electronVersion: string | undefined,
): PlaywrightElectronIncompatibility | undefined {
  if (playwrightVersion === undefined || electronVersion === undefined) return undefined
  const pw = playwrightVersion.trim().replace(/^v/, '')
  const el = electronVersion.trim().replace(/^v/, '')
  if (pw === '' || el === '') return undefined
  try {
    if (
      satisfies(pw, `>=${PLAYWRIGHT_ELECTRON_32_FLOOR}`) &&
      satisfies(el, `<${ELECTRON_MIN_FOR_PLAYWRIGHT_166}`)
    ) {
      return {
        reason: PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON,
        playwrightVersion: pw,
        electronVersion: el,
        message: `Playwright ${pw} requires Electron >= ${ELECTRON_MIN_FOR_PLAYWRIGHT_166}, but the target runtime is Electron ${el}. Playwright ${PLAYWRIGHT_ELECTRON_32_FLOOR}+ uses process.getBuiltinModule('module'), which is unavailable in Electron < ${ELECTRON_MIN_FOR_PLAYWRIGHT_166}.`,
        hint: PLAYWRIGHT_ELECTRON_COMPAT_HINT,
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

export interface ResolvedPlaywrightVersionDeps {
  readonly resolve?: (specifier: string) => string
  readonly readFile?: (path: string, encoding: BufferEncoding) => Promise<string>
}

/** Read the resolved Playwright package version without importing Playwright's entry point. */
export async function readResolvedPlaywrightVersion(
  deps: ResolvedPlaywrightVersionDeps = {},
): Promise<string | undefined> {
  const resolve =
    deps.resolve ?? ((specifier: string) => createRequire(import.meta.url).resolve(specifier))
  const read = deps.readFile ?? readFile
  try {
    const packageJsonPath = resolve('playwright/package.json')
    const manifest = JSON.parse(await read(packageJsonPath, 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch (cause) {
    rethrowNodePermissionDenied(cause)
    return undefined
  }
}

async function readElectronPackageVersion(
  packageJsonPath: string,
  read: (path: string, encoding: BufferEncoding) => Promise<string>,
): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await read(packageJsonPath, 'utf8')) as {
      name?: unknown
      version?: unknown
    }
    return manifest.name === 'electron' && typeof manifest.version === 'string'
      ? manifest.version
      : undefined
  } catch {
    return undefined
  }
}

async function readVersionFile(
  versionFilePath: string,
  read: (path: string, encoding: BufferEncoding) => Promise<string>,
): Promise<string | undefined> {
  try {
    const raw = (await read(versionFilePath, 'utf8')).trim()
    const match = EXACT_VERSION_PATTERN.exec(raw)
    return match?.[1]
  } catch {
    return undefined
  }
}

async function isUnpackagedElectronRuntimeDir(
  dir: string,
  appBundleDir: string | undefined,
  exists: (path: string) => Promise<boolean>,
): Promise<boolean> {
  // Packaged apps may ship their own app `version` file alongside LICENSES.chromium.html.
  const packagedMarkers = [
    join(dir, 'resources', 'app.asar'),
    join(dir, 'resources', 'app'),
    ...(appBundleDir !== undefined
      ? [
          join(appBundleDir, 'Contents', 'Resources', 'app.asar'),
          join(appBundleDir, 'Contents', 'Resources', 'app'),
        ]
      : []),
  ]
  for (const marker of packagedMarkers) {
    if (await exists(marker)) return false
  }
  const runtimeMarkers = [
    join(dir, 'LICENSES.chromium.html'),
    join(dir, 'resources', 'default_app.asar'),
    ...(appBundleDir !== undefined
      ? [join(appBundleDir, 'Contents', 'Resources', 'default_app.asar')]
      : []),
  ]
  for (const marker of runtimeMarkers) {
    if (await exists(marker)) return true
  }
  return false
}

async function readVerifiedElectronVersionFile(
  dir: string,
  appBundleDir: string | undefined,
  read: (path: string, encoding: BufferEncoding) => Promise<string>,
  exists: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  if (!(await isUnpackagedElectronRuntimeDir(dir, appBundleDir, exists))) return undefined
  return readVersionFile(join(dir, 'version'), read)
}

/**
 * Best-effort read-only Electron version lookup from an executable path's enclosing package
 * metadata (never executes the binary). Returns `undefined` when the path is not inside an
 * identifiable Electron distribution.
 */
export async function inspectExecutableElectronVersion(
  executablePath: string,
  deps: ExecutableElectronVersionDeps = {},
): Promise<string | undefined> {
  if (executablePath.trim() === '') return undefined
  const resolveRealpath = deps.realpath ?? realpath
  const read = deps.readFile ?? readFile
  const checkAccess = deps.access ?? access
  const exists = (target: string): Promise<boolean> =>
    checkAccess(target).then(
      () => true,
      () => false,
    )
  const canonical = await resolveRealpath(executablePath).catch(() => executablePath)
  let current = dirname(canonical)
  let appBundleDir: string | undefined
  for (let step = 0; step < MAX_DIST_ASCENT_STEPS; step += 1) {
    const name = basename(current)
    const parent = dirname(current)
    if (name.endsWith('.app') && appBundleDir === undefined) {
      appBundleDir = current
    }
    if (name === 'dist') {
      const fromPkg = await readElectronPackageVersion(join(parent, 'package.json'), read)
      if (fromPkg !== undefined) return fromPkg
      const fromDistVersion = await readVerifiedElectronVersionFile(
        current,
        appBundleDir,
        read,
        exists,
      )
      if (fromDistVersion !== undefined) return fromDistVersion
    } else if (name === 'Electron.app' && parent !== current && basename(parent) !== 'dist') {
      const fromParentVersion = await readVerifiedElectronVersionFile(parent, current, read, exists)
      if (fromParentVersion !== undefined) return fromParentVersion
    } else if (step === 0) {
      const fromSiblingVersion = await readVerifiedElectronVersionFile(
        current,
        appBundleDir,
        read,
        exists,
      )
      if (fromSiblingVersion !== undefined) return fromSiblingVersion
    }
    if (parent === current) break
    current = parent
  }
  return undefined
}
