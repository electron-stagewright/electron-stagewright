/**
 * Shared agent tasks and the pinned adapters that express them against each server. A task owns one
 * exact-text success oracle; every adapter must prove that same observable result. This avoids a
 * comparison where one target merely completes an action while another has to verify its outcome.
 *
 * @module
 */

import { constants } from 'node:fs'
import { access, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
const INSTALL_ERROR_OUTPUT_LIMIT = 2_000

/** Pinned npm identity and integrity for the isolated competitor adapter. */
export const ELECTRON_DRIVER_NAME = 'electron-driver'
export const ELECTRON_DRIVER_VERSION = '0.3.1'
export const ELECTRON_DRIVER_INTEGRITY =
  'sha512-X37McAhW+b73oiKPpKpnDPJGoB+Pe/+ySQ25KUs4sHN0Y6cId5LLCqRBBgRHF1A3BSI/nMIs8cZW3TrFMgB9tw=='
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

export interface EnsureElectronDriverOptions {
  readonly installDir?: string
  readonly storeDir?: string
  readonly installPackage?: (request: ElectronDriverInstallRequest) => Promise<void>
  readonly onInstall?: (installDir: string) => void
}

export interface ElectronDriverAdapterOptions {
  readonly entryPath?: string
  readonly executablePath?: string
}

export interface ResolveComparisonAdaptersOptions extends EnsureElectronDriverOptions {
  readonly executablePath?: string
}

/**
 * Build the target definition for a materialized `electron-driver@0.3.1` entry. The source commit
 * and tarball hashes were read from the 0.3.1 npm metadata when this adapter was added.
 */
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

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** Extract `resolution.integrity` for one exact key under `packages:` in a pnpm lockfile. */
function extractLockfilePackageIntegrity(lockfile: string, packageSpec: string): string | null {
  const lines = lockfile.replaceAll('\r\n', '\n').split('\n')
  let inPackages = false
  let inTargetPackage = false
  let inResolution = false

  for (const line of lines) {
    if (/^\S/.test(line)) {
      inPackages = line.trimEnd() === 'packages:'
      inTargetPackage = false
      inResolution = false
      continue
    }
    if (!inPackages) continue

    const packageHeader = /^  ([^\s#].*?):\s*$/.exec(line)
    if (packageHeader !== null) {
      inTargetPackage = unquoteYamlScalar(packageHeader[1] ?? '') === packageSpec
      inResolution = false
      continue
    }
    if (!inTargetPackage) continue

    const inlineResolution = /^    resolution:\s*\{(.+)\}\s*$/.exec(line)
    if (inlineResolution !== null) {
      for (const field of (inlineResolution[1] ?? '').split(',')) {
        const match = /^\s*integrity:\s*(.+?)\s*$/.exec(field)
        if (match !== null) return unquoteYamlScalar(match[1] ?? '')
      }
      inResolution = false
      continue
    }

    if (/^    resolution:\s*$/.test(line)) {
      inResolution = true
      continue
    }

    if (inResolution) {
      if (/^      /.test(line)) {
        const match = /^      integrity:\s*(.+?)\s*$/.exec(line)
        if (match !== null) return unquoteYamlScalar(match[1] ?? '')
        continue
      }
      if (line.trim() !== '') inResolution = false
    }
  }
  return null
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

/**
 * Verify that an isolated `electron-driver@0.3.1` install directory contains the exact pinned
 * package version, matching lockfile SHA-512 integrity, and a readable entry confined within the
 * package directory. Returns the verified entry path.
 */
export async function verifyElectronDriverInstall(installDir: string): Promise<string> {
  const resolvedInstallDir = path.resolve(installDir)
  const realInstallDir = await realpath(resolvedInstallDir)

  const lockfilePath = path.join(resolvedInstallDir, 'pnpm-lock.yaml')
  const realLockfilePath = await realpath(lockfilePath)
  if (!isPathWithin(realInstallDir, realLockfilePath)) {
    throw new Error(`Lockfile escapes isolated install directory: ${lockfilePath}`)
  }
  const lockfile = await readFile(realLockfilePath, 'utf8')
  const integrity = extractLockfilePackageIntegrity(lockfile, ELECTRON_DRIVER_SPEC)
  if (integrity !== ELECTRON_DRIVER_INTEGRITY) {
    throw new Error(
      `Isolated ${ELECTRON_DRIVER_SPEC} integrity mismatch: expected ${ELECTRON_DRIVER_INTEGRITY}, received ${integrity ?? 'none'}`,
    )
  }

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
  const entryStats = await stat(realEntryPath)
  if (!entryStats.isFile()) {
    throw new Error(`Package main entry is not a regular file: ${entryPath}`)
  }
  await access(realEntryPath, constants.R_OK)
  return entryPath
}

/**
 * Reuse an existing verified isolated install or materialize `electron-driver@0.3.1` directly into
 * `installDir` (avoiding rename so Windows NTFS junctions stay valid). Any install or verification
 * failure wipes `installDir` so interrupted or tampered caches are never reused.
 */
export async function ensureElectronDriverEntry(
  options?: EnsureElectronDriverOptions,
): Promise<string> {
  const installDir = path.resolve(options?.installDir ?? DEFAULT_ELECTRON_DRIVER_INSTALL_DIR)
  if (path.parse(installDir).root === installDir) {
    throw new Error(
      `Refusing to materialize ${ELECTRON_DRIVER_SPEC} into filesystem root: ${installDir}`,
    )
  }
  const storeDir = path.resolve(
    options?.storeDir ?? path.join(path.dirname(installDir), '.pnpm-store'),
  )

  try {
    return await verifyElectronDriverInstall(installDir)
  } catch {
    // Missing, partial, or tampered cache: reinstall cleanly below.
  }

  options?.onInstall?.(installDir)
  await rm(installDir, { recursive: true, force: true })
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
    '--save-exact',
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
        env: {
          ...process.env,
          NPM_CONFIG_AUDIT: 'false',
          NPM_CONFIG_FUND: 'false',
          NPM_CONFIG_UPDATE_NOTIFIER: 'false',
          npm_config_ignore_scripts: 'true',
          NO_COLOR: '1',
        },
        encoding: 'utf8',
        timeout: ELECTRON_DRIVER_INSTALL_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      })
    }
    return await verifyElectronDriverInstall(installDir)
  } catch (error) {
    await rm(installDir, { recursive: true, force: true }).catch(() => undefined)
    throw formatInstallFailure(error)
  }
}

/** Resolve the monorepo's pinned Electron binary so isolated competitors launch the same runtime. */
export function resolveWorkspaceElectronExecutable(): string {
  const requireFromCore = createRequire(path.join(REPO_ROOT, 'packages', 'core', 'package.json'))
  const resolved: unknown = requireFromCore('electron')
  if (typeof resolved !== 'string' || resolved.length === 0) {
    throw new Error('Failed to resolve workspace Electron binary path from packages/core')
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
  const executablePath = options?.executablePath ?? resolveWorkspaceElectronExecutable()
  return comparisonAdapters({ entryPath, executablePath })
}
