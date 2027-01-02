/**
 * Shared agent tasks and the pinned adapters that express them against each server. A task owns one
 * exact-text success oracle; every adapter must prove that same observable result. This avoids a
 * comparison where one target merely completes an action while another has to verify its outcome.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { constants, existsSync, readFileSync } from 'node:fs'
import { access, lstat, mkdir, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio'

import { execPackageCommand } from '../../../scripts/package-command.mjs'
import {
  BENCH_APP_MAIN,
  benchmarkChildEnvironment,
  call,
  expectOk,
  rawCall,
  stagewrightAdapter,
  STAGEWRIGHT_COMPARISON_TARGET,
  type ComparableTask,
  type Driver,
  type Envelope,
  type ServerTarget,
  type TaskAdapter,
} from './harness.js'

const NAME = 'Ada Lovelace'
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const ELECTRON_DRIVER_INSTALL_TIMEOUT_MS = 5 * 60_000
const DEFAULT_LOCK_TIMEOUT_MS = ELECTRON_DRIVER_INSTALL_TIMEOUT_MS + 30_000
const DEFAULT_LOCK_RETRY_MS = 100
const LOCK_STALE_MS = 10 * 60_000
const INSTALL_ERROR_OUTPUT_LIMIT = 2_000
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const
const WINDOWS_UNSAFE_PATH_CHARS = /[&|%^<>!"]/

const INSTALL_ENVIRONMENT_ALLOWLIST = [
  'ALL_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'all_proxy',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'TMPDIR',
  'TMP',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'PNPM_HOME',
  'COREPACK_HOME',
  'ComSpec',
  'PATHEXT',
] as const

/** Pinned npm identity, lockfile integrity, and entry SHA-256 for the isolated competitor. */
export const ELECTRON_DRIVER_NAME = 'electron-driver'
export const ELECTRON_DRIVER_VERSION = '0.3.1'
export const ELECTRON_DRIVER_INTEGRITY =
  'sha512-X37McAhW+b73oiKPpKpnDPJGoB+Pe/+ySQ25KUs4sHN0Y6cId5LLCqRBBgRHF1A3BSI/nMIs8cZW3TrFMgB9tw=='
export const ELECTRON_DRIVER_ENTRY_SHA256 =
  '75da87b1cd43492a236c317bcaab1f1f6af14b3a06338f2121314af296644e1f'
export const DEFAULT_ELECTRON_DRIVER_REGISTRY = 'https://registry.npmjs.org/'
const ELECTRON_DRIVER_SPEC = `${ELECTRON_DRIVER_NAME}@${ELECTRON_DRIVER_VERSION}`

/** Default gitignored cache directory where the isolated competitor package is materialized. */
export const DEFAULT_ELECTRON_DRIVER_INSTALL_DIR = path.join(
  REPO_ROOT,
  '.cache',
  'bench-competitors',
  `${ELECTRON_DRIVER_NAME}-${ELECTRON_DRIVER_VERSION}`,
)

/** Default entry path inside the isolated cache directory for pure adapter construction. */
export const DEFAULT_ELECTRON_DRIVER_ENTRY = path.join(
  DEFAULT_ELECTRON_DRIVER_INSTALL_DIR,
  'node_modules',
  ELECTRON_DRIVER_NAME,
  'index.mjs',
)

export interface ElectronDriverInstallRequest {
  readonly installDir: string
  readonly storeDir: string
  readonly args: readonly string[]
}

export interface VerifyElectronDriverOptions {
  readonly expectedEntrySha256?: string
}

export interface EnsureElectronDriverOptions extends VerifyElectronDriverOptions {
  readonly installDir?: string
  readonly storeDir?: string
  readonly registry?: string
  readonly platform?: NodeJS.Platform
  readonly lockTimeoutMs?: number
  readonly lockRetryMs?: number
  readonly installPackage?: (request: ElectronDriverInstallRequest) => Promise<void>
  readonly onInstall?: (installDir: string) => void
}

export interface WorkspaceElectronResolutionOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly resolveElectronPackageJson?: () => string
}

export interface ElectronDriverAdapterOptions {
  readonly entryPath?: string
  readonly executablePath?: string
}

export interface ResolveComparisonAdaptersOptions extends EnsureElectronDriverOptions {
  readonly executablePath?: string
  readonly electronResolution?: WorkspaceElectronResolutionOptions
}

/** Build the target definition for a materialized `electron-driver@0.3.1` entry. */
function electronDriverTarget(entryPath: string): ServerTarget {
  return {
    name: ELECTRON_DRIVER_NAME,
    command: process.execPath,
    args: [entryPath],
    env: benchmarkChildEnvironment(),
    provenance: {
      source: 'npm',
      package: { name: ELECTRON_DRIVER_NAME, version: ELECTRON_DRIVER_VERSION },
      sourceCommit: '377341e38caec84cf9dbd5dd7a3a0e4baed0d1b1',
      // electron-driver@0.3.1's package.json is correct; its MCP Server constructor still announces 0.3.0.
      reportedServerVersion: '0.3.0',
      dist: {
        tarball: 'https://registry.npmjs.org/electron-driver/-/electron-driver-0.3.1.tgz',
        sha256: '3365bc1c5c05c1a4e49fab11a7ee0526b229e171767c9c690962cbdf31180495',
        integrity: ELECTRON_DRIVER_INTEGRITY,
      },
    },
  }
}

function isPathWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function assertSafePackageCommandPath(
  value: string,
  label: string,
  platform: NodeJS.Platform,
): void {
  if (value.length === 0 || hasControlChars(value)) {
    throw new Error(`Unsafe control characters in ${label}: ${JSON.stringify(value)}`)
  }
  if (platform === 'win32' && WINDOWS_UNSAFE_PATH_CHARS.test(value)) {
    throw new Error(`Unsafe Windows cmd.exe metacharacters in ${label}: ${value}`)
  }
}

function assertSafeRegistryUrl(registry: string, platform: NodeJS.Platform): string {
  assertSafePackageCommandPath(registry, 'registry', platform)
  if (/\s/.test(registry)) throw new Error(`Invalid registry URL: ${registry}`)
  const parsed = new URL(registry)
  if (parsed.protocol !== 'https:') {
    throw new Error(`Isolated install registry must use https: ${registry}`)
  }
  return registry
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** Parse a flat YAML flow mapping (`{a: b, c: "d,e"}`) respecting quoted strings and rejecting duplicates. */
function parseYamlFlowMapping(inner: string): Map<string, string> {
  const result = new Map<string, string>()
  let i = 0

  const skipSpaces = (): void => {
    while (i < inner.length && (inner[i] === ' ' || inner[i] === '\t')) i += 1
  }

  const readToken = (stopChars: string): string => {
    skipSpaces()
    if (i >= inner.length) return ''
    const quote = inner[i]
    if (quote === "'" || quote === '"') {
      i += 1
      let out = ''
      while (i < inner.length) {
        const ch = inner[i]
        if (quote === "'" && ch === "'") {
          if (inner[i + 1] === "'") {
            out += "'"
            i += 2
            continue
          }
          i += 1
          skipSpaces()
          return out
        }
        if (quote === '"' && ch === '\\') {
          if (i + 1 >= inner.length) throw new Error('Malformed escape in lockfile flow mapping')
          out += inner[i + 1] ?? ''
          i += 2
          continue
        }
        if (quote === '"' && ch === '"') {
          i += 1
          skipSpaces()
          return out
        }
        out += ch ?? ''
        i += 1
      }
      throw new Error('Unclosed quoted scalar in lockfile flow mapping')
    }
    const start = i
    while (i < inner.length && !stopChars.includes(inner[i] ?? '')) {
      if (inner[i] === '{' || inner[i] === '}') {
        throw new Error('Unexpected nested brace in lockfile flow mapping')
      }
      i += 1
    }
    return inner.slice(start, i).trim()
  }

  skipSpaces()
  while (i < inner.length) {
    const key = readToken(':,')
    if (key === '' || inner[i] !== ':') {
      throw new Error('Malformed key-value pair in lockfile resolution mapping')
    }
    i += 1
    const value = readToken(',')
    if (result.has(key)) {
      throw new Error(`Duplicate key "${key}" in lockfile resolution mapping`)
    }
    result.set(key, value)
    if (i < inner.length) {
      if (inner[i] !== ',') throw new Error('Malformed separator in lockfile resolution mapping')
      i += 1
      skipSpaces()
    }
  }
  return result
}

/** Verify both importer pin and package SHA-512 integrity across the full lockfile, rejecting duplicates. */
function verifyElectronDriverLockfile(lockfile: string): void {
  const lines = lockfile.replaceAll('\r\n', '\n').split('\n')
  let section: 'none' | 'importers' | 'packages' = 'none'
  let importersSections = 0
  let packagesSections = 0

  let inRootImporter = false
  let rootImporters = 0
  let inRootDeps = false
  let rootDepsBlocks = 0
  let inDriverDep = false
  let driverDepEntries = 0
  let driverSpecifier: string | null = null
  let driverVersion: string | null = null

  let inTargetPackage = false
  let targetPackages = 0
  let inResolution = false
  let resolutionBlocks = 0
  let integrity: string | null = null

  for (const line of lines) {
    if (/^\S/.test(line)) {
      const header = line.trimEnd()
      inRootImporter = false
      inRootDeps = false
      inDriverDep = false
      inTargetPackage = false
      inResolution = false
      if (header === 'importers:') {
        importersSections += 1
        if (importersSections > 1) throw new Error('Duplicate importers section in pnpm-lock.yaml')
        section = 'importers'
      } else if (header === 'packages:') {
        packagesSections += 1
        if (packagesSections > 1) throw new Error('Duplicate packages section in pnpm-lock.yaml')
        section = 'packages'
      } else {
        section = 'none'
      }
      continue
    }

    if (section === 'importers') {
      const importerHeader = /^  ([^\s#].*?):\s*$/.exec(line)
      if (importerHeader !== null) {
        inRootImporter = unquoteYamlScalar(importerHeader[1] ?? '') === '.'
        if (inRootImporter) {
          rootImporters += 1
          if (rootImporters > 1) throw new Error('Duplicate root importer in pnpm-lock.yaml')
        }
        inRootDeps = false
        inDriverDep = false
        continue
      }
      if (!inRootImporter) continue

      const groupHeader = /^    ([^\s#].*?):\s*$/.exec(line)
      if (groupHeader !== null) {
        inRootDeps = unquoteYamlScalar(groupHeader[1] ?? '') === 'dependencies'
        if (inRootDeps) {
          rootDepsBlocks += 1
          if (rootDepsBlocks > 1) {
            throw new Error('Duplicate dependencies block in pnpm-lock.yaml')
          }
        }
        inDriverDep = false
        continue
      }
      if (!inRootDeps) continue

      const depHeader = /^      ([^\s#].*?):\s*$/.exec(line)
      if (depHeader !== null) {
        inDriverDep = unquoteYamlScalar(depHeader[1] ?? '') === ELECTRON_DRIVER_NAME
        if (inDriverDep) {
          driverDepEntries += 1
          if (driverDepEntries > 1) {
            throw new Error(`Duplicate ${ELECTRON_DRIVER_NAME} importer entry in pnpm-lock.yaml`)
          }
        }
        continue
      }
      if (!inDriverDep) continue

      const specMatch = /^        specifier:\s*(.+?)\s*$/.exec(line)
      if (specMatch !== null) {
        if (driverSpecifier !== null) {
          throw new Error('Duplicate importer specifier in pnpm-lock.yaml')
        }
        driverSpecifier = unquoteYamlScalar(specMatch[1] ?? '')
        continue
      }
      const verMatch = /^        version:\s*(.+?)\s*$/.exec(line)
      if (verMatch !== null) {
        if (driverVersion !== null) {
          throw new Error('Duplicate importer version in pnpm-lock.yaml')
        }
        driverVersion = unquoteYamlScalar(verMatch[1] ?? '')
      }
      continue
    }

    if (section === 'packages') {
      const packageHeader = /^  ([^\s#].*?):\s*$/.exec(line)
      if (packageHeader !== null) {
        inTargetPackage = unquoteYamlScalar(packageHeader[1] ?? '') === ELECTRON_DRIVER_SPEC
        if (inTargetPackage) {
          targetPackages += 1
          if (targetPackages > 1) {
            throw new Error(`Duplicate ${ELECTRON_DRIVER_SPEC} package entry in pnpm-lock.yaml`)
          }
        }
        inResolution = false
        continue
      }
      if (!inTargetPackage) continue

      const inlineResolution = /^    resolution:\s*\{(.+)\}\s*$/.exec(line)
      if (inlineResolution !== null) {
        resolutionBlocks += 1
        if (resolutionBlocks > 1) {
          throw new Error(`Duplicate resolution block for ${ELECTRON_DRIVER_SPEC}`)
        }
        const mapping = parseYamlFlowMapping(inlineResolution[1] ?? '')
        const mappedIntegrity = mapping.get('integrity')
        if (mappedIntegrity !== undefined) integrity = mappedIntegrity
        inResolution = false
        continue
      }

      if (/^    resolution:\s*$/.test(line)) {
        resolutionBlocks += 1
        if (resolutionBlocks > 1) {
          throw new Error(`Duplicate resolution block for ${ELECTRON_DRIVER_SPEC}`)
        }
        inResolution = true
        continue
      }

      if (inResolution) {
        if (/^      /.test(line)) {
          const match = /^      integrity:\s*(.+?)\s*$/.exec(line)
          if (match !== null) {
            if (integrity !== null) {
              throw new Error(`Duplicate integrity field for ${ELECTRON_DRIVER_SPEC}`)
            }
            integrity = unquoteYamlScalar(match[1] ?? '')
          }
          continue
        }
        if (line.trim() !== '') inResolution = false
      }
    }
  }

  const versionMatches =
    driverVersion === ELECTRON_DRIVER_VERSION ||
    (driverVersion !== null && driverVersion.startsWith(`${ELECTRON_DRIVER_VERSION}(`))
  if (driverDepEntries !== 1 || driverSpecifier !== ELECTRON_DRIVER_VERSION || !versionMatches) {
    throw new Error(
      `Isolated lockfile importer does not pin ${ELECTRON_DRIVER_SPEC}: specifier=${driverSpecifier ?? 'none'}, version=${driverVersion ?? 'none'}`,
    )
  }
  if (targetPackages !== 1 || integrity !== ELECTRON_DRIVER_INTEGRITY) {
    throw new Error(
      `Isolated ${ELECTRON_DRIVER_SPEC} integrity mismatch: expected ${ELECTRON_DRIVER_INTEGRITY}, received ${integrity ?? 'none'}`,
    )
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === code
  )
}

async function assertNotSymlinkIfExists(targetPath: string): Promise<boolean> {
  try {
    const stats = await lstat(targetPath)
    if (stats.isSymbolicLink()) {
      throw new Error(`Refusing symlinked cache path: ${targetPath}`)
    }
    return true
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return false
    throw error
  }
}

async function assertSafeInstallTarget(installDir: string): Promise<void> {
  if (path.parse(installDir).root === installDir) {
    throw new Error(
      `Refusing to materialize ${ELECTRON_DRIVER_SPEC} into filesystem root: ${installDir}`,
    )
  }
  if (installDir === REPO_ROOT || isPathWithin(installDir, REPO_ROOT)) {
    throw new Error(`Refusing unsafe install directory at or above repository root: ${installDir}`)
  }

  if (isPathWithin(REPO_ROOT, installDir)) {
    const realRepoRoot = await realpath(REPO_ROOT)
    const segments = path.relative(REPO_ROOT, installDir).split(path.sep)
    let current = REPO_ROOT
    for (const segment of segments) {
      current = path.join(current, segment)
      const exists = await assertNotSymlinkIfExists(current)
      if (exists) {
        const realCurrent = await realpath(current)
        if (!isPathWithin(realRepoRoot, realCurrent)) {
          throw new Error(`Cache path escapes repository root: ${current}`)
        }
      }
    }
    return
  }

  const parentDir = path.dirname(installDir)
  const parentExists = await assertNotSymlinkIfExists(parentDir)
  const installExists = await assertNotSymlinkIfExists(installDir)
  if (parentExists && installExists) {
    const realParent = await realpath(parentDir)
    const realInstall = await realpath(installDir)
    if (realInstall !== path.join(realParent, path.basename(installDir))) {
      throw new Error(`Install directory escapes its parent directory: ${installDir}`)
    }
  }
}

async function withInstallLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: { readonly timeoutMs: number; readonly retryMs: number },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs
  let acquired = false
  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx')
      try {
        await handle.writeFile(`${process.pid}\n`, 'utf8')
      } finally {
        await handle.close()
      }
      acquired = true
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) throw error
      try {
        const lockStats = await lstat(lockPath)
        if (lockStats.isSymbolicLink()) {
          throw new Error(`Refusing symlinked lockfile: ${lockPath}`)
        }
        if (Date.now() - lockStats.mtimeMs > LOCK_STALE_MS) {
          await rm(lockPath, { force: true }).catch(() => undefined)
          continue
        }
      } catch (statError) {
        if (!isErrnoCode(statError, 'ENOENT')) throw statError
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for isolated install lock: ${lockPath}`)
      }
      await new Promise((resolve) => setTimeout(resolve, options.retryMs))
    }
  }

  try {
    return await fn()
  } finally {
    await rm(lockPath, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
  }
}

/** Build a minimal allowlisted environment for isolated `pnpm add`, scrubbing host tokens and overrides. */
export function electronDriverInstallEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  inheritedEnvironment: Readonly<Record<string, string>> = getDefaultEnvironment(),
): Record<string, string> {
  const selected: Record<string, string> = { ...inheritedEnvironment }
  for (const name of INSTALL_ENVIRONMENT_ALLOWLIST) {
    const value = environment[name]
    if (value !== undefined && value.length > 0 && !value.startsWith('()')) {
      selected[name] = value
    }
  }
  return {
    ...selected,
    NPM_CONFIG_AUDIT: 'false',
    NPM_CONFIG_FUND: 'false',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    npm_config_ignore_scripts: 'true',
    NO_COLOR: '1',
  }
}

function formatInstallFailure(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error))
  const record = error as Error & { stdout?: unknown; stderr?: unknown }
  const output = [record.stderr, record.stdout]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .join('\n')
  if (output === '') return error
  const clipped =
    output.length > INSTALL_ERROR_OUTPUT_LIMIT
      ? `${output.slice(0, INSTALL_ERROR_OUTPUT_LIMIT)}…`
      : output
  return new Error(`${error.message}\n${clipped}`)
}

/** Verify lockfile pin/integrity, package confinement, and entry SHA-256; return canonical realpath. */
export async function verifyElectronDriverInstall(
  installDir: string,
  options: VerifyElectronDriverOptions = {},
): Promise<string> {
  const resolvedInstallDir = path.resolve(installDir)
  await assertSafeInstallTarget(resolvedInstallDir)
  const realInstallDir = await realpath(resolvedInstallDir)

  const lockfilePath = path.join(resolvedInstallDir, 'pnpm-lock.yaml')
  const realLockfilePath = await realpath(lockfilePath)
  if (!isPathWithin(realInstallDir, realLockfilePath)) {
    throw new Error(`Lockfile escapes isolated install directory: ${lockfilePath}`)
  }
  verifyElectronDriverLockfile(await readFile(realLockfilePath, 'utf8'))

  const packageDir = path.join(resolvedInstallDir, 'node_modules', ELECTRON_DRIVER_NAME)
  const realPackageDir = await realpath(packageDir)
  if (!isPathWithin(realInstallDir, realPackageDir)) {
    throw new Error(`Installed package escapes isolated install directory: ${packageDir}`)
  }

  const manifestPath = path.join(packageDir, 'package.json')
  const realManifestPath = await realpath(manifestPath)
  if (!isPathWithin(realPackageDir, realManifestPath)) {
    throw new Error(`Package manifest escapes package directory: ${manifestPath}`)
  }
  const manifestRaw: unknown = JSON.parse(await readFile(realManifestPath, 'utf8'))
  if (typeof manifestRaw !== 'object' || manifestRaw === null) {
    throw new Error(`Invalid package.json in ${packageDir}`)
  }
  const manifest = manifestRaw as Record<string, unknown>
  if (manifest['name'] !== ELECTRON_DRIVER_NAME) {
    throw new Error(
      `Expected package name ${ELECTRON_DRIVER_NAME}, received ${String(manifest['name'])}`,
    )
  }
  if (manifest['version'] !== ELECTRON_DRIVER_VERSION) {
    throw new Error(
      `Expected package version ${ELECTRON_DRIVER_VERSION}, received ${String(manifest['version'])}`,
    )
  }
  const mainField = manifest['main']
  if (typeof mainField !== 'string' || mainField.trim().length === 0) {
    throw new Error(`Missing main entry in ${packageDir}/package.json`)
  }

  const entryPath = path.resolve(packageDir, mainField)
  if (!isPathWithin(packageDir, entryPath)) {
    throw new Error(`Package main entry escapes package directory: ${mainField}`)
  }
  const realEntryPath = await realpath(entryPath)
  if (!isPathWithin(realPackageDir, realEntryPath)) {
    throw new Error(`Package main entry symlink escapes package directory: ${mainField}`)
  }
  const entryStats = await lstat(realEntryPath)
  if (!entryStats.isFile()) {
    throw new Error(`Package main entry is not a regular file: ${realEntryPath}`)
  }
  await access(realEntryPath, constants.R_OK)

  const expectedSha256 = options.expectedEntrySha256 ?? ELECTRON_DRIVER_ENTRY_SHA256
  const actualSha256 = createHash('sha256')
    .update(await readFile(realEntryPath))
    .digest('hex')
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `Isolated ${ELECTRON_DRIVER_SPEC} entry SHA-256 mismatch: expected ${expectedSha256}, received ${actualSha256}`,
    )
  }
  return realEntryPath
}

/** Reuse a verified isolated install or materialize `electron-driver@0.3.1` under an exclusive lock. */
export async function ensureElectronDriverEntry(
  options?: EnsureElectronDriverOptions,
): Promise<string> {
  const platform = options?.platform ?? process.platform
  const installDir = path.resolve(options?.installDir ?? DEFAULT_ELECTRON_DRIVER_INSTALL_DIR)
  const storeDir = path.resolve(
    options?.storeDir ?? path.join(path.dirname(installDir), '.pnpm-store'),
  )
  assertSafePackageCommandPath(installDir, 'installDir', platform)
  assertSafePackageCommandPath(storeDir, 'storeDir', platform)
  const registry = assertSafeRegistryUrl(
    options?.registry ?? DEFAULT_ELECTRON_DRIVER_REGISTRY,
    platform,
  )
  await assertSafeInstallTarget(installDir)
  await assertNotSymlinkIfExists(storeDir)

  const verifyOptions: VerifyElectronDriverOptions =
    options?.expectedEntrySha256 === undefined
      ? {}
      : { expectedEntrySha256: options.expectedEntrySha256 }

  try {
    return await verifyElectronDriverInstall(installDir, verifyOptions)
  } catch {
    // Missing, partial, or tampered cache: acquire lock and reinstall cleanly below.
  }

  const parentDir = path.dirname(installDir)
  await mkdir(parentDir, { recursive: true })
  await assertSafeInstallTarget(installDir)

  return withInstallLock(
    `${installDir}.lock`,
    async () => {
      try {
        return await verifyElectronDriverInstall(installDir, verifyOptions)
      } catch {
        // Still absent or invalid under lock: reinstall cleanly below.
      }
      await assertSafeInstallTarget(installDir)
      options?.onInstall?.(installDir)
      await rm(installDir, RM_OPTIONS)
      await mkdir(installDir, { recursive: true })
      await writeFile(
        path.join(installDir, 'package.json'),
        `${JSON.stringify({ private: true, type: 'module' }, null, 2)}\n`,
        'utf8',
      )

      const args = [
        'add',
        '--ignore-workspace',
        '--ignore-scripts',
        '--ignore-pnpmfile',
        '--save-exact',
        '--registry',
        registry,
        '--config.manage-package-manager-versions=false',
        '--store-dir',
        storeDir,
        ELECTRON_DRIVER_SPEC,
      ] as const

      try {
        if (options?.installPackage !== undefined) {
          await options.installPackage({ installDir, storeDir, args })
        } else {
          await execPackageCommand('pnpm', args, {
            cwd: installDir,
            env: electronDriverInstallEnvironment(),
            encoding: 'utf8',
            timeout: ELECTRON_DRIVER_INSTALL_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
          })
        }
        return await verifyElectronDriverInstall(installDir, verifyOptions)
      } catch (error) {
        await rm(installDir, RM_OPTIONS).catch(() => undefined)
        throw formatInstallFailure(error)
      }
    },
    {
      timeoutMs: options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
      retryMs: options?.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
    },
  )
}

/** Resolve the Electron binary from package metadata without triggering `electron/index.js` downloads. */
export function resolveWorkspaceElectronExecutable(
  options: WorkspaceElectronResolutionOptions = {},
): string {
  const env = options.env ?? process.env
  const packageJsonPath = (
    options.resolveElectronPackageJson ??
    (() =>
      createRequire(path.join(REPO_ROOT, 'packages', 'core', 'package.json')).resolve(
        'electron/package.json',
      ))
  )()
  const packageDir = path.dirname(packageJsonPath)
  const pathTxt = path.join(packageDir, 'path.txt')
  const recordedPath = existsSync(pathTxt) ? readFileSync(pathTxt, 'utf8').trim() : ''

  const overrideDir = env['ELECTRON_OVERRIDE_DIST_PATH']
  if (overrideDir !== undefined && overrideDir !== '') {
    const candidate = path.join(overrideDir, recordedPath || 'electron')
    if (!existsSync(candidate)) {
      throw new Error(`ELECTRON_OVERRIDE_DIST_PATH binary not found: ${candidate}`)
    }
    return candidate
  }

  if (recordedPath === '') {
    throw new Error(
      `Workspace Electron binary metadata missing (${pathTxt}); install Electron before running --compare.`,
    )
  }
  const distDir = path.join(packageDir, 'dist')
  const resolved = path.resolve(distDir, recordedPath)
  if (!isPathWithin(distDir, resolved)) {
    throw new Error(`Workspace Electron path.txt escapes dist directory: ${recordedPath}`)
  }
  if (!existsSync(resolved)) {
    throw new Error(
      `Workspace Electron binary not found at ${resolved}; run "pnpm exec install-electron" before --compare.`,
    )
  }
  return resolved
}

/** Comparisons only register tasks with a concrete shared oracle. */
function oracleFor(task: ComparableTask): NonNullable<ComparableTask['oracle']> {
  if (task.oracle === undefined) throw new Error(`${task.name} has no cross-server success oracle`)
  return task.oracle
}

/** Run the canonical, target-independent task oracle against a normalized text response. */
function expectOracleText(env: Envelope, task: ComparableTask, step: string): void {
  expectOk(env, step)
  const oracle = oracleFor(task)
  const text = env['text']
  if (text !== oracle.expectedText) {
    throw new Error(
      `${step} failed the ${task.name} oracle: expected ${JSON.stringify(oracle.expectedText)}, received ${JSON.stringify(text)}`,
    )
  }
}

/** Type a name, submit, and prove the greeting through a single exact-text oracle. */
const GREETING_TASK: ComparableTask = {
  name: 'verify-greeting',
  description: 'Type a name, submit the form, and prove the exact greeting appears.',
  oracle: { selector: '#status', expectedText: `Hello, ${NAME}!` },
}

/** Click a deferred-load button and prove the rendered details through the same kind of oracle. */
const LOAD_DETAILS_TASK: ComparableTask = {
  name: 'load-details',
  description: 'Click the deferred-load button and prove the exact loaded details appear.',
  oracle: { selector: '#late', expectedText: 'Details loaded' },
}

/** The greeting task expressed via Stagewright's primitive tools plus the shared oracle. */
async function stagewrightGreeting(driver: Driver): Promise<void> {
  expectOk(await call(driver, 'electron_type', { selector: '#name', text: NAME }), 'type name')
  expectOk(await call(driver, 'electron_click', { selector: '#greet' }), 'click greet')
  expectOracleText(
    await call(driver, 'electron_get_text', { selector: oracleFor(GREETING_TASK).selector }),
    GREETING_TASK,
    'read greeting',
  )
}

/** The deferred-load task expressed via Stagewright's condition wait plus the shared oracle. */
async function stagewrightLoadDetails(driver: Driver): Promise<void> {
  expectOk(await call(driver, 'electron_click', { selector: '#load' }), 'click load details')
  expectOk(
    await call(driver, 'electron_wait_for_selector', {
      selector: oracleFor(LOAD_DETAILS_TASK).selector,
      state: 'attached',
      timeoutMs: 2_000,
    }),
    'wait for details',
  )
  expectOracleText(
    await call(driver, 'electron_get_text', { selector: oracleFor(LOAD_DETAILS_TASK).selector }),
    LOAD_DETAILS_TASK,
    'read details',
  )
}

/** Stagewright's baseline adapters — both tasks use the canonical exact-text oracle. */
export function stagewrightAdapters(): readonly TaskAdapter[] {
  return [
    stagewrightAdapter(GREETING_TASK, stagewrightGreeting, STAGEWRIGHT_COMPARISON_TARGET),
    stagewrightAdapter(LOAD_DETAILS_TASK, stagewrightLoadDetails, STAGEWRIGHT_COMPARISON_TARGET),
  ]
}

/** The greeting task expressed through electron-driver's equivalent primitive tools. */
async function electronDriverGreeting(driver: Driver): Promise<void> {
  expectOk(await call(driver, 'type', { selector: '#name', text: NAME }), 'type name')
  expectOk(await call(driver, 'click', { selector: '#greet' }), 'click greet')
  expectOracleText(
    await call(driver, 'get_text', { selector: oracleFor(GREETING_TASK).selector }),
    GREETING_TASK,
    'read greeting',
  )
}

/** The deferred-load task expressed through electron-driver's equivalent primitive tools. */
async function electronDriverLoadDetails(driver: Driver): Promise<void> {
  expectOk(await call(driver, 'click', { selector: '#load' }), 'click load details')
  expectOk(
    await call(driver, 'wait_for_selector', {
      selector: oracleFor(LOAD_DETAILS_TASK).selector,
      state: 'attached',
      timeoutMs: 2_000,
    }),
    'wait for details',
  )
  expectOracleText(
    await call(driver, 'get_text', { selector: oracleFor(LOAD_DETAILS_TASK).selector }),
    LOAD_DETAILS_TASK,
    'read details',
  )
}

/**
 * Pinned electron-driver adapters. Its process is server-global rather than session-scoped, so
 * `sessionArgs` deliberately returns `{}`: injecting Stagewright's sessionId would inflate its request
 * payload and produce an unfair comparison.
 */
export function electronDriverAdapters(
  options: ElectronDriverAdapterOptions = {},
): readonly TaskAdapter[] {
  const startArgs: Record<string, unknown> =
    options.executablePath === undefined
      ? { main: BENCH_APP_MAIN }
      : { main: BENCH_APP_MAIN, executablePath: options.executablePath }
  const base = {
    target: electronDriverTarget(options.entryPath ?? DEFAULT_ELECTRON_DRIVER_ENTRY),
    launch: async (client: Driver['client']) => {
      expectOk(await rawCall(client, 'start_app', startArgs), 'launch app')
      return 'electron-driver-process'
    },
    sessionArgs: () => ({}),
    stop: async (client: Driver['client']) => {
      await rawCall(client, 'stop_app', {}).catch(() => undefined)
    },
  } as const
  return [
    { ...base, task: GREETING_TASK, run: electronDriverGreeting },
    { ...base, task: LOAD_DETAILS_TASK, run: electronDriverLoadDetails },
  ]
}

/** Every built-in target used by `pnpm bench --compare`. */
export function comparisonAdapters(options?: ElectronDriverAdapterOptions): readonly TaskAdapter[] {
  return [...stagewrightAdapters(), ...electronDriverAdapters(options)]
}

/** Materialize the isolated competitor package if needed and return every comparison adapter. */
export async function resolveComparisonAdapters(
  options?: ResolveComparisonAdaptersOptions,
): Promise<readonly TaskAdapter[]> {
  const entryPath = await ensureElectronDriverEntry(options)
  const executablePath =
    options?.executablePath ?? resolveWorkspaceElectronExecutable(options?.electronResolution)
  return comparisonAdapters({ entryPath, executablePath })
}
