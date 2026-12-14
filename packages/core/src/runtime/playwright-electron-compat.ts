/**
 * Compatibility checks between the resolved Playwright and Electron versions.
 *
 * Playwright 1.66.0 obtains the main-process `electron` module through
 * `process.getBuiltinModule('module').createRequire(process.execPath)('electron')`,
 * an API introduced in Node 20.16 (Electron 32+). This module provides one shared
 * predicate and metadata lookup for both `pw-launch` preflight and `doctor`.
 *
 * @module
 */

import { readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'

import { satisfies } from '../plugins/semver.js'

export const PLAYWRIGHT_ELECTRON_32_FLOOR = '1.66.0'
export const ELECTRON_MIN_FOR_PLAYWRIGHT_166 = '32.0.0'
export const PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON = 'playwright_requires_electron_32'

export const PLAYWRIGHT_ELECTRON_COMPAT_NEXT_ACTIONS: readonly string[] = [
  'Upgrade Electron to >= 32.0.0, or pin Playwright to < 1.66.0 (for example playwright@1.65.x).',
  'electron_doctor()',
]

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
        message: `Playwright ${pw} requires Electron >= ${ELECTRON_MIN_FOR_PLAYWRIGHT_166}, but the target runtime is Electron ${el}. Playwright ${PLAYWRIGHT_ELECTRON_32_FLOOR}+ uses process.getBuiltinModule('module'), which is unavailable in Electron < 32.`,
        hint: 'Upgrade Electron to >= 32.0.0, or pin Playwright to < 1.66.0 (for example playwright@1.65.x).',
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

/** Read the resolved Playwright package version without importing Playwright's entry point. */
export async function readResolvedPlaywrightVersion(): Promise<string | undefined> {
  try {
    const packageJsonPath = createRequire(import.meta.url).resolve('playwright/package.json')
    const manifest = JSON.parse(await readFile(packageJsonPath, 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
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

/**
 * Best-effort read-only Electron version lookup from an executable path's enclosing package
 * metadata (never executes the binary). Returns `undefined` when the path is not inside an
 * identifiable Electron distribution.
 */
export async function inspectExecutableElectronVersion(
  executablePath: string,
  deps: ExecutableElectronVersionDeps = {},
): Promise<string | undefined> {
  const resolveRealpath = deps.realpath ?? realpath
  const read = deps.readFile ?? readFile
  const canonical = await resolveRealpath(executablePath).catch(() => executablePath)
  let current = dirname(canonical)
  for (let step = 0; step < MAX_DIST_ASCENT_STEPS; step += 1) {
    if (basename(current) === 'dist') {
      const fromPkg = await readElectronPackageVersion(join(dirname(current), 'package.json'), read)
      if (fromPkg !== undefined) return fromPkg
      const fromDistVersion = await readVersionFile(join(current, 'version'), read)
      if (fromDistVersion !== undefined) return fromDistVersion
    } else if (step === 0) {
      const fromSiblingVersion = await readVersionFile(join(current, 'version'), read)
      if (fromSiblingVersion !== undefined) return fromSiblingVersion
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}
