#!/usr/bin/env node
/**
 * CLI writer and `--check` drift gate for `TOOL-REFERENCE.md` and
 * `docs/reference/plugin-tool-reference.md`. Discovers publishable workspace plugins under
 * `<repoRoot>/packages/plugin-*` and renders deterministic catalogs from live servers; status
 * goes to stderr.
 *
 * @module
 */

import { realpathSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { FIRST_PARTY_PLUGIN_PACKAGES } from '../plugins/resolve.js'
import type { LoadedPluginInfo, StagewrightPlugin } from '../plugins/types.js'
import type { ToolManifestEntry } from '../server/dispatcher.js'
import { createServer, NOOP_LOGGER } from '../server/index.js'
import { coreToolProfileMembership, DEFAULT_TOOLS } from '../tools/index.js'
import {
  renderPluginToolReference,
  renderToolReference,
  type PluginToolCatalogEntry,
} from './tool-reference.js'

const DEFAULT_CORE_REFERENCE_REL = 'TOOL-REFERENCE.md'
const DEFAULT_PLUGIN_REFERENCE_REL = 'docs/reference/plugin-tool-reference.md'
const PLUGIN_DIR_PATTERN = /^plugin-[a-z0-9-]+$/
const FIRST_PARTY_PLUGIN_SCOPE = '@electron-stagewright/plugin-'

/** One first-party plugin discovered from the monorepo workspace. */
export interface DiscoveredWorkspacePlugin {
  readonly dirName: string
  readonly packageName: string
  readonly description?: string
  readonly hasReadme: boolean
  readonly plugin: StagewrightPlugin
}

/** Generated Markdown pair for core and first-party plugin tool references. */
export interface GeneratedToolReferences {
  readonly coreMarkdown: string
  readonly pluginMarkdown: string
}

/** Parsed CLI flags for `gen-tool-reference.ts`. */
export interface ParsedCliArgs {
  readonly check: boolean
  readonly repoRoot: string
  readonly coreOut: string
  readonly pluginOut: string
  readonly writePluginDoc: boolean
}

/** Optional I/O seams for {@link runCli} unit tests. */
export interface RunCliOptions {
  readonly cwd?: string
  readonly writeErr?: (chunk: string) => void
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, '\n')
}

function isWithinDir(parentReal: string, targetReal: string): boolean {
  const rel = path.relative(parentReal, targetReal)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function isStagewrightPlugin(value: unknown): value is StagewrightPlugin {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { name?: unknown }).name === 'string' &&
    typeof (value as { version?: unknown }).version === 'string'
  )
}

/** Return the realpath of a regular file strictly inside `rootReal`, or `null` if absent/unsafe. */
async function resolveContainedFile(rootReal: string, filePath: string): Promise<string | null> {
  try {
    const stat = await lstat(filePath)
    if (!stat.isFile()) return null
    const fileReal = await realpath(filePath)
    return isWithinDir(rootReal, fileReal) ? fileReal : null
  } catch {
    return null
  }
}

const DIST_FALLBACK_ERROR_CODES = new Set([
  'ERR_MODULE_NOT_FOUND',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING',
  'ERR_INVALID_MODULE_SPECIFIER',
])

function shouldFallbackToDist(cause: unknown): boolean {
  if (cause === null || typeof cause !== 'object') return false
  const code = (cause as { readonly code?: unknown }).code
  return typeof code === 'string' && DIST_FALLBACK_ERROR_CODES.has(code)
}

/**
 * Load a workspace plugin's module entry via `file://` URL. Tries `src/index.ts` first (works under
 * `tsx --tsconfig tsconfig.tests.json` before `pnpm build`), falling back to `dist/index.js` only
 * when `src/index.ts` is absent or fails with a module-resolution / unsupported-TS-loader error
 * code so syntax and runtime failures in `src/index.ts` surface loudly.
 */
async function loadWorkspacePluginModule(
  pkgDir: string,
  pkgDirReal: string,
  packageName: string,
): Promise<StagewrightPlugin> {
  const srcCandidate = path.join(pkgDir, 'src', 'index.ts')
  const distCandidate = path.join(pkgDir, 'dist', 'index.js')
  const errors: string[] = []

  const srcReal = await resolveContainedFile(pkgDirReal, srcCandidate)
  if (srcReal !== null) {
    let mod: Record<string, unknown>
    try {
      mod = (await import(pathToFileURL(srcReal).href)) as Record<string, unknown>
    } catch (cause) {
      if (!shouldFallbackToDist(cause)) {
        throw new Error(
          `Could not load workspace plugin "${packageName}" from src/index.ts: ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
          { cause },
        )
      }
      errors.push(`src/index.ts: ${cause instanceof Error ? cause.message : String(cause)}`)
      mod = {}
    }
    if (errors.length === 0) {
      const exported = mod['default'] ?? mod['plugin']
      if (!isStagewrightPlugin(exported)) {
        throw new Error(
          `Workspace plugin "${packageName}" (${srcCandidate}) does not export a valid StagewrightPlugin.`,
        )
      }
      return exported
    }
  }

  const distReal = await resolveContainedFile(pkgDirReal, distCandidate)
  if (distReal !== null) {
    let mod: Record<string, unknown>
    try {
      mod = (await import(pathToFileURL(distReal).href)) as Record<string, unknown>
    } catch (cause) {
      errors.push(`dist/index.js: ${cause instanceof Error ? cause.message : String(cause)}`)
      throw new Error(`Could not load workspace plugin "${packageName}": ${errors.join('; ')}`, {
        cause,
      })
    }
    const exported = mod['default'] ?? mod['plugin']
    if (!isStagewrightPlugin(exported)) {
      throw new Error(
        `Workspace plugin "${packageName}" (${distCandidate}) does not export a valid StagewrightPlugin.`,
      )
    }
    return exported
  }

  const detail = errors.length > 0 ? errors.join('; ') : 'no src/index.ts or dist/index.js found'
  throw new Error(`Could not load workspace plugin "${packageName}": ${detail}`)
}

/**
 * Discover every publishable `@electron-stagewright/plugin-*` package under `<repoRoot>/packages/`.
 * Ignores symlinks and private packages, confines all reads to `<repoRoot>/packages/`, and fails
 * closed if zero first-party plugins are found.
 */
export async function discoverWorkspacePlugins(
  repoRoot: string,
): Promise<readonly DiscoveredWorkspacePlugin[]> {
  const resolvedRoot = path.resolve(repoRoot)
  const rootReal = await realpath(resolvedRoot)
  const packagesDir = path.join(resolvedRoot, 'packages')
  const packagesStat = await lstat(packagesDir)
  if (!packagesStat.isDirectory()) {
    throw new Error(
      `Workspace packages path ${packagesDir} must be a real directory (not a symlink).`,
    )
  }
  const packagesDirReal = await realpath(packagesDir)
  if (!isWithinDir(rootReal, packagesDirReal)) {
    throw new Error(
      `Workspace packages directory ${packagesDir} escapes repository root ${resolvedRoot}.`,
    )
  }
  const entries = await readdir(packagesDir, { withFileTypes: true })
  const pluginDirs = entries
    .filter((entry) => entry.isDirectory() && PLUGIN_DIR_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareAscii)

  const discovered: DiscoveredWorkspacePlugin[] = []
  for (const dirName of pluginDirs) {
    const pkgDir = path.join(packagesDir, dirName)
    const pkgDirReal = await realpath(pkgDir)
    if (!isWithinDir(packagesDirReal, pkgDirReal)) continue

    const pkgJsonReal = await resolveContainedFile(pkgDirReal, path.join(pkgDir, 'package.json'))
    if (pkgJsonReal === null) continue

    const parsed: unknown = JSON.parse(await readFile(pkgJsonReal, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid package.json in ${pkgDir}: expected a JSON object.`)
    }
    const raw = parsed as Record<string, unknown>
    if (raw['private'] === true) continue
    const expectedPackageName = `${FIRST_PARTY_PLUGIN_SCOPE}${dirName.slice('plugin-'.length)}`
    const packageName = raw['name']
    if (typeof packageName !== 'string' || packageName !== expectedPackageName) {
      throw new Error(`Invalid package name in ${pkgDir}: expected "${expectedPackageName}".`)
    }

    const description =
      typeof raw['description'] === 'string' && raw['description'].trim().length > 0
        ? raw['description'].trim()
        : undefined
    const hasReadme =
      (await resolveContainedFile(pkgDirReal, path.join(pkgDir, 'README.md'))) !== null
    const plugin = await loadWorkspacePluginModule(pkgDir, pkgDirReal, packageName)
    discovered.push({
      dirName,
      packageName,
      ...(description !== undefined ? { description } : {}),
      hasReadme,
      plugin,
    })
  }

  if (discovered.length === 0) {
    throw new Error(
      `No first-party workspace plugins found under ${packagesDir}. Pass --repo-root <dir> pointing at the monorepo root.`,
    )
  }
  return discovered
}

/** Invert `FIRST_PARTY_PLUGIN_PACKAGES` into sorted CLI aliases per npm package name. */
function buildAliasesByPackage(): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, string[]>()
  for (const [alias, packageName] of Object.entries(FIRST_PARTY_PLUGIN_PACKAGES)) {
    const list = map.get(packageName) ?? []
    list.push(alias)
    map.set(packageName, list)
  }
  for (const list of map.values()) list.sort(compareAscii)
  return map
}

/** Generate both `TOOL-REFERENCE.md` and `docs/reference/plugin-tool-reference.md` from live servers. */
export async function generateToolReferences(repoRoot: string): Promise<GeneratedToolReferences> {
  const coreServer = await createServer({
    toolProfile: 'full',
    allowEval: true,
    logger: NOOP_LOGGER,
  })
  let coreMarkdown: string
  try {
    coreMarkdown = renderToolReference(coreServer.dispatcher.listManifest(), {
      profilesByTool: coreToolProfileMembership(DEFAULT_TOOLS),
      pluginReferencePath: DEFAULT_PLUGIN_REFERENCE_REL,
    })
  } finally {
    await coreServer.close().catch(() => undefined)
  }

  const discovered = await discoverWorkspacePlugins(repoRoot)
  const pluginServer = await createServer({
    toolProfile: 'full',
    allowEval: true,
    logger: NOOP_LOGGER,
    plugins: discovered.map((entry) => entry.plugin),
  })
  let pluginMarkdown: string
  try {
    const manifest = pluginServer.dispatcher.listManifest()
    const manifestByName = new Map<string, ToolManifestEntry>(
      manifest.map((entry) => [entry.name, entry]),
    )
    const introspectionTool = manifestByName.get('electron_plugins')
    const infoResult = (await pluginServer.dispatcher.dispatch('electron_plugins', {})) as {
      readonly ok: boolean
      readonly plugins?: readonly LoadedPluginInfo[]
    }
    if (!infoResult.ok || !Array.isArray(infoResult.plugins)) {
      throw new Error('Failed to collect loaded plugin metadata via electron_plugins.')
    }
    const loadedPlugins: readonly LoadedPluginInfo[] = infoResult.plugins
    const loadedByName = new Map<string, LoadedPluginInfo>(
      loadedPlugins.map((info) => [info.name, info]),
    )
    const aliasesByPackage = buildAliasesByPackage()

    const catalog: PluginToolCatalogEntry[] = discovered.map((item) => {
      const info = loadedByName.get(item.plugin.name)
      if (info === undefined) {
        throw new Error(
          `Discovered plugin "${item.packageName}" (${item.plugin.name}) was missing from electron_plugins.`,
        )
      }
      const tools = info.tools.map((toolInfo) => {
        const entry = manifestByName.get(toolInfo.name)
        if (entry === undefined) {
          throw new Error(
            `Plugin "${item.packageName}" tool "${toolInfo.name}" was missing from the dispatcher manifest.`,
          )
        }
        return entry
      })
      const cliAliases = aliasesByPackage.get(item.packageName)
      return {
        dirName: item.dirName,
        packageName: item.packageName,
        namespace: info.name,
        ...(item.description !== undefined ? { description: item.description } : {}),
        ...(cliAliases !== undefined && cliAliases.length > 0 ? { cliAliases } : {}),
        ...(item.hasReadme ? { readmePath: `../../packages/${item.dirName}/README.md` } : {}),
        ...(info.requirements !== undefined ? { requirements: info.requirements } : {}),
        ...(info.errorCodes.length > 0 ? { errorCodes: info.errorCodes } : {}),
        tools,
      }
    })

    pluginMarkdown = renderPluginToolReference(catalog, {
      coreReferencePath: `../../${DEFAULT_CORE_REFERENCE_REL}`,
      pluginsGuidePath: '../guides/plugins.md',
      ...(introspectionTool !== undefined ? { introspectionTool } : {}),
    })
  } finally {
    await pluginServer.close().catch(() => undefined)
  }

  return { coreMarkdown, pluginMarkdown }
}

function readOptionValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.length === 0 || value.startsWith('-')) {
    throw new Error(`Missing value for ${flag}.`)
  }
  return value
}

/**
 * Parse CLI arguments for `gen-tool-reference.ts`. Fails closed on unknown flags, missing option
 * values, or unexpected positional arguments.
 */
export function parseCliArgs(argv: readonly string[], cwd: string = process.cwd()): ParsedCliArgs {
  let check = false
  let rawRepoRoot: string | undefined
  let rawCoreOut: string | undefined
  let rawPluginOut: string | undefined
  let positionalOut: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--check') {
      check = true
      continue
    }
    if (arg === '--out') {
      if (positionalOut !== undefined) {
        throw new Error('Cannot combine --out with a positional output path.')
      }
      rawCoreOut = readOptionValue(argv, i, '--out')
      i += 1
      continue
    }
    if (arg.startsWith('--out=')) {
      if (positionalOut !== undefined) {
        throw new Error('Cannot combine --out with a positional output path.')
      }
      const value = arg.slice('--out='.length)
      if (value.length === 0) throw new Error('Missing value for --out.')
      rawCoreOut = value
      continue
    }
    if (arg === '--plugin-out') {
      rawPluginOut = readOptionValue(argv, i, '--plugin-out')
      i += 1
      continue
    }
    if (arg.startsWith('--plugin-out=')) {
      const value = arg.slice('--plugin-out='.length)
      if (value.length === 0) throw new Error('Missing value for --plugin-out.')
      rawPluginOut = value
      continue
    }
    if (arg === '--repo-root') {
      rawRepoRoot = readOptionValue(argv, i, '--repo-root')
      i += 1
      continue
    }
    if (arg.startsWith('--repo-root=')) {
      const value = arg.slice('--repo-root='.length)
      if (value.length === 0) throw new Error('Missing value for --repo-root.')
      rawRepoRoot = value
      continue
    }
    if (arg.startsWith('-')) {
      throw new Error(
        `Unknown option "${arg}". Usage: gen-tool-reference [--check] [--out <path>] [--plugin-out <path>] [--repo-root <dir>]`,
      )
    }
    if (positionalOut !== undefined || rawCoreOut !== undefined) {
      throw new Error(`Unexpected argument "${arg}".`)
    }
    positionalOut = arg
  }

  const repoRoot = rawRepoRoot !== undefined ? path.resolve(cwd, rawRepoRoot) : path.resolve(cwd)
  const coreOut =
    rawCoreOut !== undefined
      ? path.resolve(cwd, rawCoreOut)
      : positionalOut !== undefined
        ? path.resolve(cwd, positionalOut)
        : path.join(repoRoot, DEFAULT_CORE_REFERENCE_REL)
  const pluginOut =
    rawPluginOut !== undefined
      ? path.resolve(cwd, rawPluginOut)
      : path.join(repoRoot, DEFAULT_PLUGIN_REFERENCE_REL)
  const writePluginDoc = positionalOut === undefined || rawPluginOut !== undefined

  return { check, repoRoot, coreOut, pluginOut, writePluginDoc }
}

async function fileMatches(filePath: string, expected: string): Promise<boolean> {
  try {
    const onDisk = normalizeNewlines(await readFile(filePath, 'utf8'))
    return onDisk === expected
  } catch {
    return false
  }
}

/** Run the CLI and return a process exit code (`0` on success, `1` on drift or error). */
export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const writeErr = options.writeErr ?? ((chunk: string) => process.stderr.write(chunk))
  let parsed: ParsedCliArgs
  try {
    parsed = parseCliArgs(argv, options.cwd)
  } catch (err) {
    writeErr(`error: ${err instanceof Error ? err.message : String(err)}\n`)
    return 1
  }

  let generated: GeneratedToolReferences
  try {
    generated = await generateToolReferences(parsed.repoRoot)
  } catch (err) {
    writeErr(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
    return 1
  }

  const targets: Array<{ readonly filePath: string; readonly expected: string }> = [
    { filePath: parsed.coreOut, expected: generated.coreMarkdown },
    ...(parsed.writePluginDoc
      ? [{ filePath: parsed.pluginOut, expected: generated.pluginMarkdown }]
      : []),
  ]

  if (parsed.check) {
    const drifted: string[] = []
    for (const target of targets) {
      if (!(await fileMatches(target.filePath, target.expected))) {
        drifted.push(target.filePath)
      }
    }
    if (drifted.length > 0) {
      writeErr(
        `Tool reference is out of sync (run \`pnpm docs:tools\` to regenerate):\n${drifted
          .map((file) => `  - ${file}`)
          .join('\n')}\n`,
      )
      return 1
    }
    writeErr(`Tool references are up to date (${targets.length} files checked).\n`)
    return 0
  }

  for (const target of targets) {
    await mkdir(path.dirname(target.filePath), { recursive: true })
    await writeFile(target.filePath, target.expected, 'utf8')
    writeErr(`Wrote ${target.filePath}\n`)
  }
  return 0
}

/** Return true when `argvEntry` resolves via realpath to the same file as `metaUrl`. */
export function isDirectExecution(
  metaUrl: string = import.meta.url,
  argvEntry: string | undefined = process.argv[1],
): boolean {
  if (argvEntry === undefined || argvEntry.length === 0) return false
  try {
    const selfPath = realpathSync(fileURLToPath(metaUrl))
    const entryPath = realpathSync(path.resolve(argvEntry))
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exit(code)
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      )
      process.exit(1)
    })
}
