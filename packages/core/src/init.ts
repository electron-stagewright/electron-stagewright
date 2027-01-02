/**
 * `electron-stagewright init` — detect the local Electron project, verify or provision
 * the Electron binary (redirecting child stdout to stderr), run environment `doctor`
 * checks, and print or atomically write the MCP client configuration.
 *
 * @module
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'

import { runDoctorChecks, type DoctorReport } from './doctor.js'
import { inspectDefaultElectron } from './runtime/default-electron.js'
import { detectAppEntry, type DetectedAppEntry } from './runtime/detect-app-entry.js'
import {
  dropLeadingNonOptionNodeOptions,
  enablesPermissionModel,
  findPermissionFlagsInNodeOptions,
  formatNodeOptionsPermissionWarning,
  getStartupNodeOptionsPermissionFlags,
  hostPermissionDenied,
  isNodePermissionDenied,
  readNodeOptions,
  stripNodeOptionsPermissionFlags,
  stripPermissionFlags,
} from './runtime/node-permission.js'
import {
  resolveProjectElectron,
  type ProjectElectronResolution,
} from './runtime/project-electron.js'
import { CliUsageError, inspectServerConfiguration } from './server/configuration.js'
import { isWithinRoot } from './tools/app-root.js'
import {
  DEFAULT_TOOL_PROFILE,
  formatToolProfileList,
  isToolProfile,
  type ToolProfile,
} from './tools/index.js'
import { VERSION } from './version.js'

export const INIT_CLIENTS = ['claude-code', 'cursor', 'codex', 'vscode', 'claude-desktop'] as const

export type InitClient = (typeof INIT_CLIENTS)[number]

export function isInitClient(value: string): value is InitClient {
  return (INIT_CLIENTS as readonly string[]).includes(value)
}

export interface InitOptions {
  readonly help: boolean
  readonly client: InitClient
  readonly appRoot: string
  readonly profile: ToolProfile
  readonly pluginSpecs: readonly string[]
  readonly write: boolean
  readonly configPath?: string
  readonly skipElectronInstall: boolean
  readonly json: boolean
}

export interface ClientServerLaunchSpec {
  readonly mode: 'project-local' | 'npx-pinned'
  readonly command: string
  readonly args: readonly string[]
}

export interface InitReport {
  readonly ok: boolean
  readonly client: InitClient
  readonly appRoot: string
  readonly profile: ToolProfile
  readonly detectedEntry: DetectedAppEntry | null
  readonly projectElectron: {
    readonly ok: boolean
    readonly executablePath?: string
    readonly version?: string
    readonly message?: string
  }
  readonly electronProvision: 'already_present' | 'installed' | 'skipped' | 'failed'
  readonly electronProvisionMessage?: string
  readonly doctor: DoctorReport
  readonly configPath: string
  readonly configFormat: 'json' | 'toml'
  readonly launchSpec: ClientServerLaunchSpec
  readonly snippet: string
  readonly wroteConfig: boolean
  readonly replacedExisting: boolean
}

export interface InitDeps {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly homeDir?: string
  readonly cwd?: string
  readonly fileExists?: (filePath: string) => boolean
  readonly detectAppEntry?: (appRoot: string) => { readonly entry?: DetectedAppEntry }
  readonly resolveProjectElectron?: (appRoot: string) => Promise<ProjectElectronResolution>
  readonly inspectDefaultElectron?: typeof inspectDefaultElectron
  readonly installElectronBinary?: (writeStderr: (chunk: string) => void) => Promise<void>
  readonly runDoctorChecks?: typeof runDoctorChecks
  readonly writeStderr?: (chunk: string) => void
}

export const DEFAULT_PLAYWRIGHT_PIN = '1.66.0'
export const DEFAULT_ELECTRON_PIN = '45.7.0'
const SERVER_NAME = 'electron-stagewright'
const ELECTRON_INSTALL_TIMEOUT_MS = 5 * 60 * 1000
const WIN32_CMD_METACHARS = /[&|<>^%()"!\r\n]/
const RELATIVE_PLUGIN_PATH = /^\.\.?(?:[/\\]|$)/

function requireFlagValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('-')) {
    throw new CliUsageError(
      `${flag} expects a value, got ${value === undefined ? 'nothing' : `"${value}"`}`,
    )
  }
  return value
}

export function formatInitHelp(): string {
  return [
    'Usage: electron-stagewright init [options]',
    '',
    'Detect the local Electron app entry, verify or provision Electron, run doctor, and print or',
    'atomically write the MCP client configuration.',
    '',
    'Options:',
    `  --client <client>         Target client: ${INIT_CLIENTS.join(', ')} (default: claude-code).`,
    '  --app-root <path>         Electron project root (default: current working directory).',
    `  --profile <profile>       Core tool profile: ${formatToolProfileList({ markDefault: true })}.`,
    '  --plugin <name|path>      Include a plugin in the generated server config (repeatable).',
    '  --write                   Atomically merge and write the client config file.',
    '  --config-path <path>      Override the target config file path.',
    '  --skip-electron-install   Do not download a missing Electron binary.',
    '  --json                    Print a single machine-readable JSON report to stdout.',
    '  --help, -h                Print this help and exit.',
  ].join('\n')
}

/** Parse `electron-stagewright init [...]` arguments. */
export function parseInitArgs(argv: readonly string[], cwd: string = process.cwd()): InitOptions {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return {
      help: true,
      client: 'claude-code',
      appRoot: path.resolve(cwd),
      profile: DEFAULT_TOOL_PROFILE,
      pluginSpecs: [],
      write: false,
      skipElectronInstall: false,
      json: false,
    }
  }

  let client: InitClient = 'claude-code'
  let clientSeen = false
  let appRoot: string | undefined
  let profile: ToolProfile = DEFAULT_TOOL_PROFILE
  let profileSeen = false
  const pluginSpecs: string[] = []
  const seenPlugins = new Set<string>()
  let write = false
  let configPath: string | undefined
  let skipElectronInstall = false
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--client') {
      if (clientSeen) throw new CliUsageError('--client may be specified only once')
      const raw = requireFlagValue(argv, i, arg)
      if (!isInitClient(raw)) {
        throw new CliUsageError(`--client must be one of ${INIT_CLIENTS.join(', ')}, got "${raw}"`)
      }
      client = raw
      clientSeen = true
      i += 1
      continue
    }
    if (arg === '--app-root') {
      if (appRoot !== undefined) throw new CliUsageError('--app-root may be specified only once')
      appRoot = requireFlagValue(argv, i, arg)
      i += 1
      continue
    }
    if (arg === '--profile' || arg === '--tool-profile') {
      if (profileSeen) throw new CliUsageError(`${arg} may be specified only once`)
      const raw = requireFlagValue(argv, i, arg)
      if (!isToolProfile(raw)) {
        throw new CliUsageError(`${arg} must be ${formatToolProfileList()}, got "${raw}"`)
      }
      profile = raw
      profileSeen = true
      i += 1
      continue
    }
    if (arg === '--plugin') {
      const specs = requireFlagValue(argv, i, arg)
        .split(',')
        .map((spec) => spec.trim())
        .filter((spec) => spec.length > 0)
      if (specs.length === 0)
        throw new CliUsageError('--plugin expects at least one non-empty spec')
      for (const spec of specs) {
        const normalized = RELATIVE_PLUGIN_PATH.test(spec) ? path.resolve(cwd, spec) : spec
        if (!seenPlugins.has(normalized)) {
          seenPlugins.add(normalized)
          pluginSpecs.push(normalized)
        }
      }
      i += 1
      continue
    }
    if (arg === '--config-path') {
      if (configPath !== undefined)
        throw new CliUsageError('--config-path may be specified only once')
      configPath = requireFlagValue(argv, i, arg)
      i += 1
      continue
    }
    if (arg === '--write') {
      write = true
      continue
    }
    if (arg === '--skip-electron-install') {
      skipElectronInstall = true
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      throw new CliUsageError(`${arg} must be used on its own`)
    }
    if (arg.startsWith('-')) throw new CliUsageError(`Unknown option for init: ${arg}`)
    throw new CliUsageError(`Unexpected argument for init: ${arg}`)
  }

  const resolvedConfigPath = configPath !== undefined ? path.resolve(cwd, configPath) : undefined
  if (resolvedConfigPath !== undefined) {
    const ext = path.extname(resolvedConfigPath).toLowerCase()
    if (client === 'codex' && ext === '.json') {
      throw new CliUsageError('--config-path for --client codex must be a TOML file, not .json.')
    }
    if (client !== 'codex' && ext === '.toml') {
      throw new CliUsageError(
        `--config-path for --client ${client} must be a JSON file, not .toml (did you mean --client codex?).`,
      )
    }
  }

  return {
    help: false,
    client,
    appRoot: path.resolve(cwd, appRoot ?? '.'),
    profile,
    pluginSpecs,
    write,
    ...(resolvedConfigPath !== undefined ? { configPath: resolvedConfigPath } : {}),
    skipElectronInstall,
    json,
  }
}

/** Resolve the default config file path for a target MCP client. */
export function defaultClientConfigPath(
  client: InitClient,
  appRoot: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  switch (client) {
    case 'claude-code':
      return pathMod.join(appRoot, '.mcp.json')
    case 'cursor':
      return pathMod.join(appRoot, '.cursor', 'mcp.json')
    case 'vscode':
      return pathMod.join(appRoot, '.vscode', 'mcp.json')
    case 'codex': {
      const codexHome = env['CODEX_HOME']
      const base =
        codexHome !== undefined && codexHome !== '' && pathMod.isAbsolute(codexHome)
          ? codexHome
          : pathMod.join(home, '.codex')
      return pathMod.join(base, 'config.toml')
    }
    case 'claude-desktop': {
      if (platform === 'darwin') {
        return pathMod.join(
          home,
          'Library',
          'Application Support',
          'Claude',
          'claude_desktop_config.json',
        )
      }
      if (platform === 'win32') {
        const appData = env['APPDATA']
        const base =
          appData !== undefined && appData !== '' && pathMod.isAbsolute(appData)
            ? appData
            : pathMod.join(home, 'AppData', 'Roaming')
        return pathMod.join(base, 'Claude', 'claude_desktop_config.json')
      }
      const xdg = env['XDG_CONFIG_HOME']
      const base =
        xdg !== undefined && xdg !== '' && pathMod.isAbsolute(xdg)
          ? xdg
          : pathMod.join(home, '.config')
      return pathMod.join(base, 'Claude', 'claude_desktop_config.json')
    }
  }
}

/** Build the server command and args, preferring a project-local install when present. */
export function buildClientLaunchSpec(
  appRoot: string,
  profile: ToolProfile,
  pluginSpecs: readonly string[],
  opts: {
    readonly platform?: NodeJS.Platform
    readonly fileExists?: (filePath: string) => boolean
  } = {},
): ClientServerLaunchSpec {
  const platform = opts.platform ?? process.platform
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const fileExists = opts.fileExists ?? existsSync
  const serverArgs = [
    '--tool-profile',
    profile,
    '--app-root',
    appRoot,
    ...pluginSpecs.flatMap((spec) => ['--plugin', spec]),
  ]

  const localCli = pathMod.join(
    appRoot,
    'node_modules',
    '@electron-stagewright',
    'core',
    'dist',
    'cli.js',
  )
  if (fileExists(localCli)) {
    return {
      mode: 'project-local',
      command: 'node',
      args: [localCli, ...serverArgs],
    }
  }

  const npxArgs = [
    '-y',
    '--prefix',
    '~/',
    '--package',
    `@electron-stagewright/core@${VERSION}`,
    '--package',
    `playwright@${DEFAULT_PLAYWRIGHT_PIN}`,
    '--package',
    `electron@${DEFAULT_ELECTRON_PIN}`,
    'electron-stagewright',
    ...serverArgs,
  ]

  if (platform === 'win32') {
    for (const arg of [appRoot, ...pluginSpecs]) {
      if (WIN32_CMD_METACHARS.test(arg)) {
        throw new CliUsageError(
          `Argument "${arg}" contains cmd.exe shell metacharacters (&|<>^%()"!) and cannot be safely wrapped via cmd.exe /c npx.cmd; install @electron-stagewright/core locally in the project to launch directly with node.`,
        )
      }
    }
    return {
      mode: 'npx-pinned',
      command: 'cmd.exe',
      args: ['/d', '/c', 'npx.cmd', ...npxArgs],
    }
  }
  return {
    mode: 'npx-pinned',
    command: 'npx',
    args: npxArgs,
  }
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) {
        return true
      }
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function tomlString(value: string): string {
  if (hasLoneSurrogate(value)) {
    throw new CliUsageError(`Cannot serialize ill-formed Unicode string into TOML: ${value}`)
  }
  return JSON.stringify(value).replace(/\u007f/g, '\\u007F')
}

/** Render the standalone config snippet for the chosen MCP client. */
export function renderClientConfigSnippet(
  client: InitClient,
  spec: ClientServerLaunchSpec,
): { readonly format: 'json' | 'toml'; readonly snippet: string } {
  if (client === 'codex') {
    const argsList = spec.args.map(tomlString).join(', ')
    const snippet = [
      `[mcp_servers."${SERVER_NAME}"]`,
      `command = ${tomlString(spec.command)}`,
      `args = [${argsList}]`,
      'startup_timeout_sec = 60',
      '',
    ].join('\n')
    return { format: 'toml', snippet }
  }
  if (client === 'vscode') {
    const doc = {
      servers: {
        [SERVER_NAME]: {
          type: 'stdio',
          command: spec.command,
          args: [...spec.args],
        },
      },
    }
    return { format: 'json', snippet: `${JSON.stringify(doc, null, 2)}\n` }
  }
  const doc = {
    mcpServers: {
      [SERVER_NAME]: {
        command: spec.command,
        args: [...spec.args],
      },
    },
  }
  return { format: 'json', snippet: `${JSON.stringify(doc, null, 2)}\n` }
}

/** Merge the Stagewright entry into an existing JSON config without clobbering other servers or user keys. */
export function mergeJsonClientConfig(
  existingRaw: string | undefined,
  client: Exclude<InitClient, 'codex'>,
  spec: ClientServerLaunchSpec,
): { readonly content: string; readonly replacedExisting: boolean } {
  let root: Record<string, unknown> = {}
  if (existingRaw !== undefined && existingRaw.trim() !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(existingRaw)
    } catch (cause) {
      throw new CliUsageError(
        `Existing MCP config is not valid JSON (${cause instanceof Error ? cause.message : String(cause)}); fix it before running --write.`,
      )
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliUsageError('Existing MCP config must be a JSON object.')
    }
    root = { ...(parsed as Record<string, unknown>) }
  }

  const containerKey = client === 'vscode' ? 'servers' : 'mcpServers'
  const existingContainer = root[containerKey]
  if (
    existingContainer !== undefined &&
    (existingContainer === null ||
      typeof existingContainer !== 'object' ||
      Array.isArray(existingContainer))
  ) {
    throw new CliUsageError(`Existing "${containerKey}" field in MCP config is not a JSON object.`)
  }

  const containerObj = (existingContainer as Record<string, unknown> | undefined) ?? {}
  const prevEntry = Object.hasOwn(containerObj, SERVER_NAME) ? containerObj[SERVER_NAME] : undefined
  const prevEntryObj =
    prevEntry !== undefined &&
    prevEntry !== null &&
    typeof prevEntry === 'object' &&
    !Array.isArray(prevEntry)
      ? (prevEntry as Record<string, unknown>)
      : {}

  const entry =
    client === 'vscode'
      ? { ...prevEntryObj, type: 'stdio', command: spec.command, args: [...spec.args] }
      : { ...prevEntryObj, command: spec.command, args: [...spec.args] }

  root[containerKey] = {
    ...containerObj,
    [SERVER_NAME]: entry,
  }
  return {
    content: `${JSON.stringify(root, null, 2)}\n`,
    replacedExisting: prevEntry !== undefined,
  }
}

const CODEX_SECTION_HEADER =
  /^\s*\[\s*mcp_servers\s*\.\s*(?:"electron-stagewright"|'electron-stagewright'|electron-stagewright)\s*\]\s*(?:#.*)?$/
const NON_STANDARD_CODEX_DEF =
  /(?:^|\n)\s*(?:mcp_servers\s*\.\s*(?:"electron-stagewright"|'electron-stagewright'|electron-stagewright)\b|(?:"electron-stagewright"|'electron-stagewright'|electron-stagewright)\s*=)/
const TOML_TABLE_HEADER = /^\s*\[\s*[^[\]]+\s*\]\s*(?:#.*)?$/

/** Replace or append the Stagewright TOML block while preserving all other Codex config sections and strings. */
export function mergeTomlCodexConfig(
  existingRaw: string | undefined,
  spec: ClientServerLaunchSpec,
): { readonly content: string; readonly replacedExisting: boolean } {
  const { snippet } = renderClientConfigSnippet('codex', spec)
  const blockLines = snippet.trimEnd().split('\n')
  if (existingRaw === undefined || existingRaw.trim() === '') {
    return { content: `${blockLines.join('\n')}\n`, replacedExisting: false }
  }

  const normalized = existingRaw.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')

  // Scan top-level lines while tracking multi-line triple-quoted strings so '[' inside strings
  // or array continuations is never mistaken for a TOML table header.
  let inTripleDouble = false
  let inTripleSingle = false
  const matchingHeaders: number[] = []
  const tableHeaderIndices: number[] = []

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (!inTripleDouble && !inTripleSingle) {
      if (CODEX_SECTION_HEADER.test(line)) {
        matchingHeaders.push(i)
        tableHeaderIndices.push(i)
      } else if (TOML_TABLE_HEADER.test(line)) {
        tableHeaderIndices.push(i)
      }
    }
    const stripped = line.replace(/\\"/g, '')
    for (const match of stripped.matchAll(/"""|'''/g)) {
      if (match[0] === '"""' && !inTripleSingle) inTripleDouble = !inTripleDouble
      else if (match[0] === "'''" && !inTripleDouble) inTripleSingle = !inTripleSingle
    }
  }

  if (matchingHeaders.length > 1) {
    throw new CliUsageError(
      'Existing Codex config contains duplicate [mcp_servers."electron-stagewright"] sections; deduplicate it before running --write.',
    )
  }

  const startIdx = matchingHeaders[0]
  if (startIdx === undefined) {
    if (NON_STANDARD_CODEX_DEF.test(normalized)) {
      throw new CliUsageError(
        'Existing Codex config already defines electron-stagewright using an inline/dotted TOML entry; update it manually or remove it before running --write.',
      )
    }
    return {
      content: `${normalized.trimEnd()}\n\n${blockLines.join('\n')}\n`,
      replacedExisting: false,
    }
  }

  const nextHeaderIdx = tableHeaderIndices.find((idx) => idx > startIdx) ?? lines.length
  const before = lines.slice(0, startIdx)
  const after = lines.slice(nextHeaderIdx)
  // Trim excess trailing blank lines only around the edited boundary, never inside unrelated sections.
  while (before.length > 0 && before[before.length - 1] === '') before.pop()
  while (after.length > 0 && after[0] === '') after.shift()
  const parts: string[] = []
  if (before.length > 0) parts.push(before.join('\n'))
  parts.push(blockLines.join('\n'))
  if (after.length > 0) parts.push(after.join('\n'))
  return { content: `${parts.join('\n\n')}\n`, replacedExisting: true }
}

const USER_LEVEL_CLIENTS = new Set<InitClient>(['codex', 'claude-desktop'])

async function inspectTargetConfig(
  targetPath: string,
  client: InitClient,
  appRoot: string,
  explicitConfigPath: boolean,
): Promise<{ readonly existingRaw?: string; readonly mode: number }> {
  const defaultMode = USER_LEVEL_CLIENTS.has(client) ? 0o600 : 0o644
  if (!explicitConfigPath && !USER_LEVEL_CLIENTS.has(client)) {
    if (!isWithinRoot(appRoot, targetPath)) {
      throw new CliUsageError(
        `Target config path "${targetPath}" resolves outside --app-root (${appRoot}); refusing to write through a symlinked directory.`,
      )
    }
  }

  let existingStat
  try {
    existingStat = await lstat(targetPath)
  } catch (err) {
    const code =
      err !== null && typeof err === 'object' && 'code' in err
        ? (err as { readonly code?: unknown }).code
        : undefined
    if (code === 'ENOENT') return { mode: defaultMode }
    throw err
  }

  if (existingStat.isSymbolicLink()) {
    throw new CliUsageError(
      `Refusing to overwrite symlinked config file "${targetPath}"; pass --config-path pointing to the real target file.`,
    )
  }
  if (existingStat.isDirectory()) {
    throw new CliUsageError(`Target config path "${targetPath}" is a directory, not a file.`)
  }
  const existingRaw = await readFile(targetPath, 'utf8')
  return { existingRaw, mode: existingStat.mode & 0o777 }
}

async function atomicWriteUtf8(targetPath: string, content: string, mode: number): Promise<void> {
  const dir = path.dirname(targetPath)
  await mkdir(dir, { recursive: true })
  const tmpPath = path.join(dir, `.stagewright-init-${process.pid}-${randomUUID()}.tmp`)
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode })
    await rename(tmpPath, targetPath)
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
}

/** Build a child env for `electron/install.js` without mutating `env` in place. */
export function buildElectronInstallerEnv(
  env: NodeJS.ProcessEnv,
  opts: {
    readonly platform?: NodeJS.Platform
    readonly execArgv?: readonly string[]
    readonly supportsAllowEnv?: boolean
  } = {},
): NodeJS.ProcessEnv {
  // Node's copyPermissionModelFlagsToEnv mutates options.env in place when spawning under CLI --permission.
  const childEnv: NodeJS.ProcessEnv = { ...env }
  const platform = opts.platform ?? process.platform
  const execArgv = opts.execArgv ?? process.execArgv
  if (enablesPermissionModel(execArgv)) {
    stripNodeOptionsPermissionFlags(childEnv, { platform })
    // A leading positional token halts Node's NODE_OPTIONS parser before appended CLI --permission flags.
    dropLeadingNonOptionNodeOptions(childEnv, platform)
  } else if (!(opts.supportsAllowEnv ?? process.allowedNodeEnvironmentFlags.has('--allow-env'))) {
    stripNodeOptionsPermissionFlags(childEnv, { platform, onlyAllowEnv: true })
  }
  return childEnv
}

async function defaultInstallElectronBinary(
  writeStderr: (chunk: string) => void,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<void> {
  const req = createRequire(import.meta.url)
  const electronPkgPath = req.resolve('electron/package.json')
  const installScript = path.join(path.dirname(electronPkgPath), 'install.js')
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [installScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildElectronInstallerEnv(env, { platform }),
    })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    // Redirect child stdout and stderr to our stderr so --json stdout is never corrupted.
    child.stdout?.on('data', (chunk: string) => writeStderr(chunk))
    child.stderr?.on('data', (chunk: string) => writeStderr(chunk))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectPromise(
        new Error(`electron install.js timed out after ${ELECTRON_INSTALL_TIMEOUT_MS}ms`),
      )
    }, ELECTRON_INSTALL_TIMEOUT_MS)
    timer.unref?.()
    child.on('error', (err) => {
      clearTimeout(timer)
      rejectPromise(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolvePromise()
      else rejectPromise(new Error(`electron install.js exited with code ${String(code)}`))
    })
  })
}

/** Execute `electron-stagewright init` and return a structured report. */
export async function runInit(options: InitOptions, deps: InitDeps = {}): Promise<InitReport> {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const home = deps.homeDir ?? homedir()
  const writeStderr = deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk))
  // A refused read is reported like a missing package, so doctor and the config snippet still run.
  const inspectDefault = async () => {
    try {
      return await (deps.inspectDefaultElectron ?? inspectDefaultElectron)()
    } catch (err) {
      if (!isNodePermissionDenied(err)) throw err
      const { message } = hostPermissionDenied(err, { operation: 'Could not inspect Electron' })
      return { ok: false, reason: 'denied', message } as const
    }
  }

  let rootStats
  try {
    rootStats = await stat(options.appRoot)
  } catch (err) {
    if (isNodePermissionDenied(err)) {
      const { message } = hostPermissionDenied(err, { operation: 'Could not read --app-root' })
      throw new CliUsageError(message)
    }
    throw new CliUsageError(`--app-root directory does not exist: ${options.appRoot}`)
  }
  if (!rootStats.isDirectory()) {
    throw new CliUsageError(`--app-root must be a directory: ${options.appRoot}`)
  }

  const nodeOptionsFlags = Array.from(
    new Set([
      ...findPermissionFlagsInNodeOptions(readNodeOptions(env, platform)),
      ...(deps.env === undefined ? getStartupNodeOptionsPermissionFlags() : []),
    ]),
  )
  if (nodeOptionsFlags.length > 0) {
    writeStderr(`warning: ${formatNodeOptionsPermissionWarning(nodeOptionsFlags)}\n`)
  }

  // Validate server config, launch spec, and any existing config file BEFORE downloading Electron.
  const launchSpec = buildClientLaunchSpec(options.appRoot, options.profile, options.pluginSpecs, {
    platform,
    ...(deps.fileExists !== undefined ? { fileExists: deps.fileExists } : {}),
  })
  const { format: configFormat, snippet } = renderClientConfigSnippet(options.client, launchSpec)
  const configPath =
    options.configPath ??
    defaultClientConfigPath(options.client, options.appRoot, platform, env, home)

  let pendingWrite:
    | { readonly content: string; readonly mode: number; readonly replacedExisting: boolean }
    | undefined
  if (options.write) {
    const target = await inspectTargetConfig(
      configPath,
      options.client,
      options.appRoot,
      options.configPath !== undefined,
    )
    const merged =
      options.client === 'codex'
        ? mergeTomlCodexConfig(target.existingRaw, launchSpec)
        : mergeJsonClientConfig(target.existingRaw, options.client, launchSpec)
    pendingWrite = {
      content: merged.content,
      mode: target.mode,
      replacedExisting: merged.replacedExisting,
    }
  }

  const serverConfiguration = await inspectServerConfiguration({
    demo: false,
    allowEval: { main: false, renderer: false },
    toolProfile: options.profile,
    appRoot: options.appRoot,
    pluginSpecs: options.pluginSpecs,
    pluginConfigs: {},
  })

  const detected = (deps.detectAppEntry ?? detectAppEntry)(options.appRoot)
  const projectResolution = await (deps.resolveProjectElectron ?? resolveProjectElectron)(
    options.appRoot,
  )

  let electronProvision: InitReport['electronProvision'] = 'already_present'
  let electronProvisionMessage: string | undefined

  const defaultElectron = await inspectDefault()
  if (!defaultElectron.ok && defaultElectron.reason === 'binary_missing') {
    if (options.skipElectronInstall) {
      electronProvision = 'skipped'
      electronProvisionMessage = defaultElectron.message
    } else {
      try {
        writeStderr('Provisioning Electron binary...\n')
        await (
          deps.installElectronBinary ?? ((w) => defaultInstallElectronBinary(w, env, platform))
        )(writeStderr)
        const afterInstall = await inspectDefault()
        if (afterInstall.ok) {
          electronProvision = 'installed'
        } else {
          electronProvision = 'failed'
          electronProvisionMessage = afterInstall.message
        }
      } catch (err) {
        electronProvision = 'failed'
        electronProvisionMessage = err instanceof Error ? err.message : String(err)
      }
    }
  } else if (!defaultElectron.ok) {
    electronProvision = 'skipped'
    electronProvisionMessage = defaultElectron.message
  }

  // The installer above keeps the restrictions; doctor's Electron probe cannot start with them.
  if (process.permission !== undefined) stripPermissionFlags(process.execArgv)
  stripNodeOptionsPermissionFlags(env, { platform })
  const doctor = await (deps.runDoctorChecks ?? runDoctorChecks)({
    appRoot: options.appRoot,
    allowEvalMain: false,
    allowEvalRenderer: false,
    serverConfiguration,
  })

  let wroteConfig = false
  if (pendingWrite !== undefined) {
    await atomicWriteUtf8(configPath, pendingWrite.content, pendingWrite.mode)
    wroteConfig = true
  }

  return {
    ok: doctor.ok && electronProvision !== 'failed',
    client: options.client,
    appRoot: options.appRoot,
    profile: options.profile,
    detectedEntry: detected.entry ?? null,
    projectElectron: projectResolution.ok
      ? {
          ok: true,
          executablePath: projectResolution.electron.executablePath,
          ...(projectResolution.electron.version !== undefined
            ? { version: projectResolution.electron.version }
            : {}),
        }
      : { ok: false, message: projectResolution.message },
    electronProvision,
    ...(electronProvisionMessage !== undefined ? { electronProvisionMessage } : {}),
    doctor,
    configPath,
    configFormat,
    launchSpec,
    snippet,
    wroteConfig,
    replacedExisting: pendingWrite?.replacedExisting ?? false,
  }
}

/** Format a concise human-readable summary of {@link InitReport}. */
export function formatInitReport(report: InitReport): string {
  const lines: string[] = [
    `Electron Stagewright init (${report.client})`,
    `  App root:  ${report.appRoot}`,
    `  Entry:     ${
      report.detectedEntry !== null
        ? `${report.detectedEntry.main} (${report.detectedEntry.source})`
        : 'not auto-detected (pass main or executablePath to electron_launch)'
    }`,
    `  Runtime:   ${
      report.projectElectron.ok
        ? `project Electron${report.projectElectron.version !== undefined ? ` v${report.projectElectron.version}` : ''}`
        : `server Electron${report.projectElectron.message !== undefined ? ` (${report.projectElectron.message})` : ''}`
    }`,
    `  Electron:  ${report.electronProvision}${
      report.electronProvisionMessage !== undefined ? ` (${report.electronProvisionMessage})` : ''
    }`,
    `  Profile:   ${report.profile}`,
    `  Doctor:    ${report.doctor.ok ? 'pass' : 'attention needed'}`,
  ]
  for (const check of report.doctor.checks) {
    if (check.status === 'fail' || check.status === 'warn') {
      const hint = check.hint === undefined ? '' : ` Hint: ${check.hint}`
      lines.push(`    [${check.status}] ${check.id}: ${check.message}${hint}`)
    }
  }
  lines.push('')
  if (report.wroteConfig) {
    lines.push(
      `${report.replacedExisting ? 'Updated existing' : 'Wrote'} MCP config: ${report.configPath}`,
    )
  } else {
    lines.push(`Config snippet for ${report.configPath} (pass --write to write automatically):`)
    lines.push(report.snippet.trimEnd())
  }
  return `${lines.join('\n')}\n`
}
