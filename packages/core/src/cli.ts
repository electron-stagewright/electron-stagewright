#!/usr/bin/env node
/**
 * Command-line entry point for the Electron Stagewright MCP server.
 *
 * Starts the server and connects it over stdio. All diagnostics go to stderr —
 * stdout is reserved for MCP protocol frames, so a stray `console.log` here would
 * corrupt the stream and break the client.
 *
 * Invocation:
 * - `doctor [--json]` — run environment checks plus exact serve-configuration
 *   preflight and exit without opening MCP stdio. It accepts the same server
 *   flags, loads only explicitly selected trusted plugins into an unconnected
 *   server, then tears them down. Default output is line-oriented; `--json`
 *   writes one machine-readable report. Either mode exits non-zero when a
 *   required check fails.
 * - `--help` / `--version` — print standalone CLI output and exit.
 * - `production validate ...` — delegate artifact validation to the separately installed
 *   `@electron-stagewright/plugin-production` package and exit without opening MCP stdio.
 *
 * `doctor`, `production`, `--help`, and `--version` run to completion and exit before the MCP
 * server starts, so they may write normal text to stdout; server mode never
 * does, reserving stdout for MCP protocol frames.
 *
 * Server flags:
 * - `--allow-eval[=<targets>]` — register tools that execute arbitrary JavaScript
 *   (default: off). Bare `--allow-eval` enables both eval targets; `--allow-eval=main`,
 *   `--allow-eval=renderer`, or `--allow-eval=main,renderer` enable only the named
 *   target(s) for least privilege (ADR-014). A tool whose target is not enabled is
 *   omitted from `tools/list`.
 * - `--screenshot-dir <path>` — directory the screenshot tool writes captures
 *   into when no explicit path is given (default: the OS temp dir).
 * - `--app-root <path>` — confine `electron_launch`'s `main` / `executablePath` / `cwd` to within
 *   this directory (default: unset = no confinement). An opt-in allowlist: with it set, a tool call
 *   cannot spawn an arbitrary host binary or run arbitrary JS as the app main from outside the
 *   project root. Launching the app within the root is unaffected.
 * - `--plugin <name|path>` — load a plugin by package name, shipped first-party
 *   short name, or file path (ADR-004). Repeatable, and a single value may be
 *   comma-separated. Loaded explicitly; the server never auto-scans. An
 *   unresolvable plugin aborts startup.
 * - `--plugin-config <name>=<json>` — supply a plugin's config as inline JSON,
 *   validated against the plugin's configSchema. Repeatable, keyed by plugin name.
 * - `--operation-timeout-ms <n>` — backstop timeout for a single tool dispatch (ADR-011); a
 *   handler that does not settle within it returns a retryable OPERATION_TIMEOUT instead of
 *   hanging the agent on a frozen app. Default 120000; `0` disables it.
 * - `--tool-profile <profile>` — choose an explicit core tool surface: `minimal`, `essential` (default),
 *   `testing`, `debug`, or `full`. Eval and explicitly loaded plugins compose independently.
 * - `--demo` — resolve the separately installed `@electron-stagewright/demo` package and make its
 *   Electron main entry the default for `electron_launch {}`. The normal server never loads it.
 *
 * Unknown options and positional arguments fail startup rather than being
 * silently ignored. This keeps a typo from weakening a requested confinement or
 * changing the tool set without the operator noticing.
 *
 * On SIGINT / SIGTERM, or when the MCP host closes stdin, the server is closed and
 * every live session disposed, so a host exit never leaves a launched Electron
 * process orphaned.
 *
 * Exit codes: `0` on success or a clean shutdown, `1` on a startup failure, a failed
 * `doctor` check, or a shutdown whose teardown threw, and `2` for invalid usage.
 * `production validate` reports its own `0` / `1` / `2` contract.
 *
 * @module
 */

import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

import {
  formatCallHelp,
  formatExecHelp,
  parseCallArgs,
  parseExecArgs,
  runCallCommand,
  runExecCommand,
} from './cli-driver.js'
import { runDoctorChecks } from './doctor.js'
import { StagewrightError } from './errors/registry.js'
import { formatInitHelp, formatInitReport, parseInitArgs, runInit } from './init.js'
import {
  formatNodeOptionsPermissionWarning,
  getStartupNodeOptionsPermissionFlags,
  stripNodeOptionsPermissionFlags,
  stripPermissionFlags,
} from './runtime/node-permission.js'
import type { EvalPolicy } from './server/eval-policy.js'
import {
  CliUsageError,
  createConfiguredServer,
  inspectServerConfiguration,
} from './server/configuration.js'
import { MAX_OPERATION_TIMEOUT_MS } from './server/dispatcher.js'
import { StderrLogger, type Logger } from './server/logger.js'
import {
  DEFAULT_TOOL_PROFILE,
  formatToolProfileList,
  isToolProfile,
  type ToolProfile,
} from './tools/index.js'
import { VERSION } from './version.js'

export { CliUsageError }

/** Keep usage recovery concise while retaining existing diagnostics for internal failures. */
export function formatCliFailure(error: unknown): string {
  if (error instanceof CliUsageError) {
    return `fatal: ${error.message}\nRun electron-stagewright --help for usage.\n`
  }
  // Typed errors (e.g. a misspelled --plugin) already say what failed; a stack adds noise.
  if (error instanceof StagewrightError) return `fatal: ${error.code}: ${error.message}\n`
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
  return `fatal: ${detail}\n`
}

/** Usage errors exit 2, like the `production` subcommand; every other failure exits 1. */
export function cliFailureExitCode(error: unknown): number {
  return error instanceof CliUsageError ? 2 : 1
}

export type CliCommand =
  | 'serve'
  | 'help'
  | 'version'
  | 'doctor'
  | 'production'
  | 'init'
  | 'call'
  | 'exec'

export interface CliOptions {
  readonly command: CliCommand
  readonly doctorJson: boolean
  readonly demo: boolean
  readonly allowEval: EvalPolicy
  readonly toolProfile: ToolProfile
  readonly screenshotDir?: string
  readonly appRoot?: string
  readonly pluginSpecs: readonly string[]
  readonly pluginConfigs: Readonly<Record<string, unknown>>
  readonly operationTimeoutMs?: number
  readonly productionArgs?: readonly string[]
  readonly initArgs?: readonly string[]
  readonly callArgs?: readonly string[]
  readonly execArgs?: readonly string[]
}

const VALUE_FLAGS = new Set([
  '--screenshot-dir',
  '--app-root',
  '--operation-timeout-ms',
  '--tool-profile',
  '--plugin',
  '--plugin-config',
])

function requireValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new CliUsageError(
      `${flag} expects a value, got ${value === undefined ? 'nothing' : `"${value}"`}`,
    )
  }
  return value
}

function parsePluginConfig(pair: string): readonly [string, unknown] {
  const eq = pair.indexOf('=')
  if (eq <= 0) throw new CliUsageError(`--plugin-config expects <name>=<json>, got "${pair}"`)
  const name = pair.slice(0, eq)
  try {
    return [name, JSON.parse(pair.slice(eq + 1))]
  } catch (cause) {
    throw new CliUsageError(
      `--plugin-config for "${name}" is not valid JSON: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    )
  }
}

function parseOperationTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  // Number('') is 0, which would silently disable the backstop when "$VAR" expands empty.
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
  if (Number.isNaN(value) || value > MAX_OPERATION_TIMEOUT_MS) {
    throw new CliUsageError(
      `--operation-timeout-ms expects a non-negative integer number of milliseconds up to ${MAX_OPERATION_TIMEOUT_MS}, got "${raw}"`,
    )
  }
  return value
}

function parseEvalTargets(value: string): EvalPolicy {
  const targets = value
    .split(',')
    .map((target) => target.trim())
    .filter((target) => target.length > 0)
  if (targets.length === 0) {
    throw new CliUsageError(
      '--allow-eval= expects main, renderer, or all (comma-separated), or a bare --allow-eval for both',
    )
  }
  const policy = { main: false, renderer: false }
  for (const target of targets) {
    if (target === 'main') policy.main = true
    else if (target === 'renderer') policy.renderer = true
    else if (target === 'all') {
      policy.main = true
      policy.renderer = true
    } else {
      throw new CliUsageError(`--allow-eval target must be main, renderer, or all, got "${target}"`)
    }
  }
  return policy
}

export function parseAllowEval(argv: readonly string[]): EvalPolicy {
  let policy: EvalPolicy = { main: false, renderer: false }
  for (const arg of argv) {
    if (arg === '--allow-eval') {
      policy = { main: true, renderer: true }
    } else if (arg.startsWith('--allow-eval=')) {
      policy = parseEvalTargets(arg.slice('--allow-eval='.length))
    }
  }
  return policy
}

function onlyOnce(value: string | undefined, flag: string): void {
  if (value !== undefined) throw new CliUsageError(`${flag} may be specified only once`)
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return {
      command: 'help',
      doctorJson: false,
      demo: false,
      allowEval: { main: false, renderer: false },
      toolProfile: DEFAULT_TOOL_PROFILE,
      pluginSpecs: [],
      pluginConfigs: {},
    }
  }
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-V')) {
    return {
      command: 'version',
      doctorJson: false,
      demo: false,
      allowEval: { main: false, renderer: false },
      toolProfile: DEFAULT_TOOL_PROFILE,
      pluginSpecs: [],
      pluginConfigs: {},
    }
  }
  if (argv[0] === 'production') {
    return {
      command: 'production',
      doctorJson: false,
      demo: false,
      allowEval: { main: false, renderer: false },
      toolProfile: DEFAULT_TOOL_PROFILE,
      pluginSpecs: [],
      pluginConfigs: {},
      productionArgs: argv.slice(1),
    }
  }
  if (argv[0] === 'init') {
    return {
      command: 'init',
      doctorJson: false,
      demo: false,
      allowEval: { main: false, renderer: false },
      toolProfile: DEFAULT_TOOL_PROFILE,
      pluginSpecs: [],
      pluginConfigs: {},
      initArgs: argv.slice(1),
    }
  }
  if (argv[0] === 'call') {
    return {
      command: 'call',
      doctorJson: false,
      demo: false,
      allowEval: { main: false, renderer: false },
      toolProfile: DEFAULT_TOOL_PROFILE,
      pluginSpecs: [],
      pluginConfigs: {},
      callArgs: argv.slice(1),
    }
  }
  if (argv[0] === 'exec') {
    return {
      command: 'exec',
      doctorJson: false,
      demo: false,
      allowEval: { main: false, renderer: false },
      toolProfile: DEFAULT_TOOL_PROFILE,
      pluginSpecs: [],
      pluginConfigs: {},
      execArgs: argv.slice(1),
    }
  }

  let command: CliCommand = 'serve'
  let start = 0
  if (argv[0] === 'doctor') {
    command = 'doctor'
    start = 1
  }

  let screenshotDir: string | undefined
  let appRoot: string | undefined
  let operationTimeoutRaw: string | undefined
  let toolProfileRaw: string | undefined
  let toolProfile: ToolProfile = DEFAULT_TOOL_PROFILE
  let allowEval: EvalPolicy = { main: false, renderer: false }
  let doctorJson = false
  let demo = false
  const pluginSpecs: string[] = []
  const pluginConfigs: Record<string, unknown> = {}

  for (let i = start; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === '--allow-eval') {
      allowEval = { main: true, renderer: true }
      continue
    }
    if (arg.startsWith('--allow-eval=')) {
      allowEval = parseEvalTargets(arg.slice('--allow-eval='.length))
      continue
    }
    if (arg === '--demo') {
      if (demo) throw new CliUsageError('--demo may be specified only once')
      demo = true
      continue
    }
    if (arg === '--screenshot-dir') {
      onlyOnce(screenshotDir, arg)
      screenshotDir = requireValue(argv, i, arg)
      i += 1
      continue
    }
    if (arg === '--app-root') {
      onlyOnce(appRoot, arg)
      appRoot = requireValue(argv, i, arg)
      i += 1
      continue
    }
    if (arg === '--operation-timeout-ms') {
      onlyOnce(operationTimeoutRaw, arg)
      operationTimeoutRaw = requireValue(argv, i, arg)
      i += 1
      continue
    }
    if (arg === '--tool-profile') {
      onlyOnce(toolProfileRaw, arg)
      toolProfileRaw = requireValue(argv, i, arg)
      if (!isToolProfile(toolProfileRaw)) {
        throw new CliUsageError(
          `--tool-profile must be ${formatToolProfileList()}, got "${toolProfileRaw}"`,
        )
      }
      toolProfile = toolProfileRaw
      i += 1
      continue
    }
    if (arg === '--plugin') {
      const values = requireValue(argv, i, arg)
        .split(',')
        .map((spec) => spec.trim())
        .filter((spec) => spec.length > 0)
      if (values.length === 0)
        throw new CliUsageError('--plugin expects at least one non-empty spec')
      pluginSpecs.push(...values)
      i += 1
      continue
    }
    if (arg === '--plugin-config') {
      const [name, config] = parsePluginConfig(requireValue(argv, i, arg))
      pluginConfigs[name] = config
      i += 1
      continue
    }
    if (arg === '--json' && command === 'doctor') {
      doctorJson = true
      continue
    }
    if (arg === '--help' || arg === '-h' || arg === '--version' || arg === '-V') {
      throw new CliUsageError(`${arg} must be used on its own`)
    }
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : undefined
    if (flag !== undefined && VALUE_FLAGS.has(flag)) {
      throw new CliUsageError(`${flag} takes its value as a separate argument: ${flag} <value>`)
    }
    if (arg === '--json') throw new CliUsageError('--json is only valid with doctor')
    if (arg.startsWith('-')) throw new CliUsageError(`Unknown option: ${arg}`)
    throw new CliUsageError(`Unexpected argument: ${arg}`)
  }

  const operationTimeoutMs =
    operationTimeoutRaw === undefined ? undefined : parseOperationTimeout(operationTimeoutRaw)
  return {
    command,
    doctorJson,
    demo,
    allowEval,
    toolProfile,
    ...(screenshotDir !== undefined ? { screenshotDir } : {}),
    ...(appRoot !== undefined ? { appRoot } : {}),
    ...(operationTimeoutMs !== undefined ? { operationTimeoutMs } : {}),
    pluginSpecs,
    pluginConfigs,
  }
}

export function formatCliHelp(): string {
  return [
    'Usage: electron-stagewright [options]',
    '       electron-stagewright init [--client <client>] [--app-root <path>] [--profile <profile>] [--plugin <spec>] [--write] [--config-path <path>] [--skip-electron-install] [--json]',
    '       electron-stagewright call <tool> [args-json] [--args-file <path|->] [options]',
    '       electron-stagewright exec <script.json|-> [--continue-on-error] [options]',
    '       electron-stagewright doctor [--json] [options]',
    '       electron-stagewright production validate --app <path> [--json]',
    '',
    'Options:',
    '  --allow-eval[=main,renderer|all]  Enable eval tools (default: disabled).',
    '  --app-root <path>                 Confine launch and file paths to this root.',
    '  --screenshot-dir <path>           Default screenshot output directory.',
    '  --operation-timeout-ms <n>        Dispatch timeout in milliseconds (0 disables).',
    `  --tool-profile <profile>          Core tools: ${formatToolProfileList({ markDefault: true })}.`,
    '  --demo                            Default electron_launch to the packaged demo app.',
    '  --plugin <name|path>              Load a plugin (first-party short names supported).',
    '  --plugin-config <name>=<json>     Supply a plugin configuration.',
    '  --help, -h                        Print this help and exit.',
    '  --version, -V                     Print the package version and exit.',
  ].join('\n')
}

interface ProductionCliModule {
  readonly runProductionCliCommand?: (argv: readonly string[]) => Promise<number>
}

/** Dynamic loader seam: keeps the production plugin optional and unit tests hermetic. */
export type ProductionCliModuleLoader = (target: string) => Promise<ProductionCliModule>

const loadOptionalModule: ProductionCliModuleLoader = async (target) =>
  (await import(target)) as ProductionCliModule

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Delegate the root production subcommand to the optional production package without adding a
 * core → plugin dependency cycle.
 */
export async function runProductionCommand(
  argv: readonly string[],
  writeStderr: (text: string) => void = (text) => process.stderr.write(text),
  loadModule: ProductionCliModuleLoader = loadOptionalModule,
): Promise<number> {
  let module: ProductionCliModule
  try {
    module = await loadModule('@electron-stagewright/plugin-production/cli')
  } catch (error) {
    writeStderr(
      `fatal: production validation requires @electron-stagewright/plugin-production installed beside @electron-stagewright/core (${messageOf(error)}).\n`,
    )
    return 2
  }
  if (typeof module.runProductionCliCommand !== 'function') {
    writeStderr(
      'fatal: @electron-stagewright/plugin-production does not expose a compatible production CLI; install matching package versions.\n',
    )
    return 2
  }
  try {
    return await module.runProductionCliCommand(argv)
  } catch (error) {
    writeStderr(`fatal: production validation failed before reporting: ${messageOf(error)}\n`)
    return 2
  }
}

function prepareNodePermissionRuntime(): void {
  const nodeOptionsFlags = getStartupNodeOptionsPermissionFlags()
  if (nodeOptionsFlags.length > 0) {
    process.stderr.write(`warning: ${formatNodeOptionsPermissionWarning(nodeOptionsFlags)}\n`)
  }
  // Node would hand the server's own restrictions to Electron, which rejects them or runs the app under them.
  if (process.permission !== undefined) stripPermissionFlags(process.execArgv)
  if (process.permission !== undefined || nodeOptionsFlags.length > 0) {
    stripNodeOptionsPermissionFlags(process.env)
  }
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2))
  if (options.command === 'help') {
    process.stdout.write(`${formatCliHelp()}\n`)
    return
  }
  if (options.command === 'version') {
    process.stdout.write(`${VERSION}\n`)
    return
  }
  if (options.command === 'production') {
    const productionArgs = options.productionArgs ?? []
    const isHelp =
      productionArgs[0] === 'help' ||
      productionArgs.includes('--help') ||
      productionArgs.includes('-h')
    if (!isHelp) prepareNodePermissionRuntime()
    process.exitCode = await runProductionCommand(productionArgs)
    return
  }
  if (options.command === 'init') {
    const rawInitArgs = options.initArgs ?? []
    const wantsJson = rawInitArgs.includes('--json')
    try {
      const initOptions = parseInitArgs(rawInitArgs)
      if (initOptions.help) {
        process.stdout.write(`${formatInitHelp()}\n`)
        return
      }
      const report = await runInit(initOptions)
      if (initOptions.json) {
        process.stdout.write(`${JSON.stringify(report)}\n`)
      } else {
        process.stdout.write(formatInitReport(report))
      }
      if (!report.ok) process.exitCode = 1
      return
    } catch (err) {
      if (wantsJson) {
        const message = err instanceof Error ? err.message : String(err)
        process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`)
        process.exitCode = cliFailureExitCode(err)
        return
      }
      throw err
    }
  }
  if (options.command === 'call') {
    const rawCallArgs = options.callArgs ?? []
    const wantsJson = rawCallArgs.includes('--json')
    try {
      const callOptions = parseCallArgs(rawCallArgs)
      if (callOptions.help) {
        process.stdout.write(`${formatCallHelp()}\n`)
        return
      }
      prepareNodePermissionRuntime()
      const { exitCode, result } = await runCallCommand(callOptions)
      process.stdout.write(`${JSON.stringify(result)}\n`)
      process.exitCode = exitCode
      return
    } catch (err) {
      if (wantsJson) {
        const message = err instanceof Error ? err.message : String(err)
        process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`)
        process.exitCode = cliFailureExitCode(err)
        return
      }
      throw err
    }
  }
  if (options.command === 'exec') {
    const rawExecArgs = options.execArgs ?? []
    const wantsJson = rawExecArgs.includes('--json')
    try {
      const execOptions = parseExecArgs(rawExecArgs)
      if (execOptions.help) {
        process.stdout.write(`${formatExecHelp()}\n`)
        return
      }
      prepareNodePermissionRuntime()
      const { exitCode, report } = await runExecCommand(execOptions)
      process.stdout.write(`${JSON.stringify(report)}\n`)
      process.exitCode = exitCode
      return
    } catch (err) {
      if (wantsJson) {
        const message = err instanceof Error ? err.message : String(err)
        process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`)
        process.exitCode = cliFailureExitCode(err)
        return
      }
      throw err
    }
  }
  prepareNodePermissionRuntime()
  const { allowEval, toolProfile, screenshotDir, appRoot, demo } = options
  if (options.command === 'doctor') {
    const serverConfiguration = await inspectServerConfiguration(options)
    const report = await runDoctorChecks({
      ...(appRoot !== undefined ? { appRoot } : {}),
      ...(screenshotDir !== undefined ? { screenshotDir } : {}),
      allowEvalMain: allowEval.main,
      allowEvalRenderer: allowEval.renderer,
      serverConfiguration,
    })
    if (options.doctorJson) {
      process.stdout.write(`${JSON.stringify(report)}\n`)
    } else {
      for (const check of report.checks) {
        const hint = check.hint === undefined ? '' : ` Hint: ${check.hint}`
        process.stdout.write(`[${check.status}] ${check.id}: ${check.message}${hint}\n`)
      }
    }
    if (!report.ok) process.exitCode = 1
    return
  }
  const logger = new StderrLogger({ level: 'info' })
  const configured = await createConfiguredServer(options, logger)
  const { server } = configured

  const shutdownController = createCliShutdownController(server, logger, (code) =>
    process.exit(code),
  )
  process.on('SIGINT', () => shutdownController.shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdownController.shutdown('SIGTERM'))
  process.on('uncaughtException', (err) =>
    shutdownController.onFatalError('uncaughtException', err),
  )
  process.on('unhandledRejection', (reason) =>
    shutdownController.onFatalError('unhandledRejection', reason),
  )

  await server.connectStdio()
  logger.info('electron-stagewright MCP server ready (stdio)', {
    allowEval,
    toolProfile,
    plugins: configured.pluginNames.length,
    demo,
  })
}

/** Hard ceiling for fatal-error teardown before forcing process exit. */
export const FATAL_SHUTDOWN_BUDGET_MS = 10_000

function formatErrorSafely(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message
  try {
    return String(err)
  } catch {
    return '[unprintable error]'
  }
}

/**
 * Coordinates graceful signal shutdown and bounded fatal-error shutdown for the CLI process.
 * A second fatal fault or a wedged teardown forces an immediate exit(1) so stdio never hangs.
 */
export function createCliShutdownController(
  server: { readonly close: () => Promise<void>; readonly closed: Promise<void> },
  logger: Logger,
  exit: (code: number) => void,
  opts?: { readonly fatalBudgetMs?: number },
): {
  readonly shutdown: (reason: string) => void
  readonly onFatalError: (kind: string, err: unknown) => void
} {
  let shuttingDown = false
  let fatalShutdown = false
  let exited = false
  let watchdog: ReturnType<typeof setTimeout> | undefined
  const fatalBudgetMs = opts?.fatalBudgetMs ?? FATAL_SHUTDOWN_BUDGET_MS

  const finish = (code: number): void => {
    if (exited) return
    exited = true
    if (watchdog !== undefined) {
      clearTimeout(watchdog)
      watchdog = undefined
    }
    exit(code)
  }

  const shutdown = (reason: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info('Shutting down', { reason })
    server.close().catch((err: unknown) => {
      logger.error('Error during shutdown', {
        error: err instanceof Error ? err.message : formatErrorSafely(err),
      })
    })
  }

  const onFatalError = (kind: string, err: unknown): void => {
    logger.error(`Unhandled ${kind}; shutting down`, {
      error: formatErrorSafely(err),
    })
    if (fatalShutdown) {
      finish(1)
      return
    }
    fatalShutdown = true
    watchdog = setTimeout(() => {
      logger.error('Fatal shutdown timed out; forcing exit', { kind, budgetMs: fatalBudgetMs })
      finish(1)
    }, fatalBudgetMs)
    watchdog.unref?.()
    shutdown(kind)
  }

  // connectStdio closes the server itself when the host closes stdin; a launched app would
  // otherwise hold the event loop open, so exit once teardown settles, whatever triggered it.
  void server.closed.then(
    () => finish(fatalShutdown ? 1 : 0),
    () => finish(1),
  )

  return { shutdown, onFatalError }
}

/**
 * True when `moduleUrl` (an `import.meta.url`) is the process entry point named by
 * `entryPath` (typically `process.argv[1]`).
 *
 * `entryPath` is resolved through symlinks first: npm/pnpm install a package `bin` as a
 * symlink (or shim) in `node_modules/.bin`, while ESM reports the realpath in
 * `import.meta.url`. Comparing the raw paths would make a globally-installed or `npx`-run
 * CLI a SILENT no-op — `main` would never run. Returns false when there is no entry path
 * or it cannot be resolved (e.g. the REPL or `node --eval`).
 */
export function isMainEntryPoint(moduleUrl: string, entryPath: string | undefined): boolean {
  if (entryPath === undefined) return false
  try {
    return moduleUrl === pathToFileURL(realpathSync(entryPath)).href
  } catch {
    return false
  }
}

// Run `main` only when this module is the process entry point (the published `bin`), not
// when it is imported — so tests can import `parseCliArgs` without spawning a server.
if (isMainEntryPoint(import.meta.url, process.argv[1])) {
  main().catch((err: unknown) => {
    process.stderr.write(formatCliFailure(err))
    process.exit(cliFailureExitCode(err))
  })
}
