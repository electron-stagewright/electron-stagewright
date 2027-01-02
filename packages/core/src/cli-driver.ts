/**
 * Direct CLI execution surface (`electron-stagewright call` and `electron-stagewright exec`).
 *
 * Runs one tool call or a multi-step JSON script through the same configured dispatcher,
 * confinement flags, and plugin loader as the MCP stdio server, then tears down every launched
 * Electron session before exiting so shell workflows and low-context agents never orphan processes.
 *
 * @module
 */

import { open } from 'node:fs/promises'
import path from 'node:path'

import { makeError } from './errors/envelope.js'
import {
  CliUsageError,
  createConfiguredServer,
  type ServerConfigurationInput,
} from './server/configuration.js'
import { MAX_OPERATION_TIMEOUT_MS } from './server/dispatcher.js'
import type { EvalPolicy } from './server/eval-policy.js'
import { StderrLogger, type Logger } from './server/logger.js'
import {
  DEFAULT_TOOL_PROFILE,
  formatToolProfileList,
  isToolProfile,
  type ToolProfile,
} from './tools/index.js'
import type { ToolResult } from './tools/types.js'

const MAX_INPUT_BYTES = 10 * 1024 * 1024
const MAX_SUBSTITUTION_DEPTH = 64
const SIGNAL_SHUTDOWN_BUDGET_MS = 10_000
const LAST_SESSION_TOKENS = new Set(['$session', '$last.session_id'])
const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SESSION_CREATOR_TOOLS = new Set(['electron_launch', 'electron_attach', 'electron_inject'])
const SESSION_CLOSER_TOOLS = new Set(['electron_stop', 'electron_detach'])

export interface CallCliOptions extends ServerConfigurationInput {
  readonly help: boolean
  readonly tool?: string
  readonly argsJson?: string
  readonly argsFile?: string
}

export interface ExecCliOptions extends ServerConfigurationInput {
  readonly help: boolean
  readonly scriptPath?: string
  readonly continueOnError: boolean
}

export interface ExecScriptStep {
  readonly tool: string
  readonly args?: unknown
  readonly captureSession?: string
}

export interface ExecStepOutcome {
  readonly step: number
  readonly tool: string
  readonly ok: boolean
  readonly result: ToolResult
}

export interface ExecCliReport {
  readonly ok: boolean
  readonly executed: number
  readonly passed: number
  readonly failed: number
  readonly skipped: number
  readonly steps: readonly ExecStepOutcome[]
}

export interface CliDriverServer {
  readonly dispatcher: {
    dispatch(tool: string, args: unknown): Promise<ToolResult>
  }
  close(): Promise<void>
}

export interface CliDriverDependencies {
  readonly readFile?: (filePath: string, encoding: BufferEncoding) => Promise<string>
  readonly readStdin?: () => Promise<string>
  readonly createServer?: (
    options: ServerConfigurationInput,
    logger: Logger,
  ) => Promise<CliDriverServer>
  readonly logger?: Logger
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

function onlyOnce(value: string | undefined, flag: string): void {
  if (value !== undefined) throw new CliUsageError(`${flag} may be specified only once`)
}

function parsePluginConfig(pair: string): readonly [string, unknown] {
  if (Buffer.byteLength(pair, 'utf8') > MAX_INPUT_BYTES) {
    throw new CliUsageError(`--plugin-config exceeds maximum size of ${MAX_INPUT_BYTES} bytes`)
  }
  const eq = pair.indexOf('=')
  if (eq <= 0) throw new CliUsageError(`--plugin-config expects <name>=<json>, got "${pair}"`)
  const name = pair.slice(0, eq)
  if (FORBIDDEN_CONFIG_KEYS.has(name)) {
    throw new CliUsageError(`--plugin-config plugin name "${name}" is not allowed`)
  }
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

function parseOperationTimeout(raw: string): number {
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

interface SharedServerFlagState {
  demo: boolean
  allowEval: EvalPolicy
  toolProfile: ToolProfile
  toolProfileRaw: string | undefined
  screenshotDir: string | undefined
  appRoot: string | undefined
  operationTimeoutRaw: string | undefined
  readonly pluginSpecs: string[]
  readonly pluginConfigs: Record<string, unknown>
}

function createFlagState(): SharedServerFlagState {
  return {
    demo: false,
    allowEval: { main: false, renderer: false },
    toolProfile: DEFAULT_TOOL_PROFILE,
    toolProfileRaw: undefined,
    screenshotDir: undefined,
    appRoot: undefined,
    operationTimeoutRaw: undefined,
    pluginSpecs: [],
    pluginConfigs: Object.create(null) as Record<string, unknown>,
  }
}

/** Consume one shared server flag if present; returns the index increment (0 or 1), or -1 if unmatched. */
function tryConsumeServerFlag(
  argv: readonly string[],
  index: number,
  state: SharedServerFlagState,
): number {
  const arg = argv[index]
  if (arg === undefined) return -1
  if (arg === '--allow-eval') {
    state.allowEval = { main: true, renderer: true }
    return 0
  }
  if (arg.startsWith('--allow-eval=')) {
    const parsed = parseEvalTargets(arg.slice('--allow-eval='.length))
    state.allowEval = {
      main: state.allowEval.main || parsed.main,
      renderer: state.allowEval.renderer || parsed.renderer,
    }
    return 0
  }
  if (arg === '--demo') {
    if (state.demo) throw new CliUsageError('--demo may be specified only once')
    state.demo = true
    return 0
  }
  if (arg === '--screenshot-dir') {
    onlyOnce(state.screenshotDir, arg)
    state.screenshotDir = requireValue(argv, index, arg)
    return 1
  }
  if (arg === '--app-root') {
    onlyOnce(state.appRoot, arg)
    state.appRoot = requireValue(argv, index, arg)
    return 1
  }
  if (arg === '--operation-timeout-ms') {
    onlyOnce(state.operationTimeoutRaw, arg)
    state.operationTimeoutRaw = requireValue(argv, index, arg)
    return 1
  }
  if (arg === '--tool-profile') {
    onlyOnce(state.toolProfileRaw, arg)
    state.toolProfileRaw = requireValue(argv, index, arg)
    if (!isToolProfile(state.toolProfileRaw)) {
      throw new CliUsageError(
        `--tool-profile must be ${formatToolProfileList()}, got "${state.toolProfileRaw}"`,
      )
    }
    state.toolProfile = state.toolProfileRaw
    return 1
  }
  if (arg === '--plugin') {
    const values = requireValue(argv, index, arg)
      .split(',')
      .map((spec) => spec.trim())
      .filter((spec) => spec.length > 0)
    if (values.length === 0) throw new CliUsageError('--plugin expects at least one non-empty spec')
    state.pluginSpecs.push(...values)
    return 1
  }
  if (arg === '--plugin-config') {
    const [name, config] = parsePluginConfig(requireValue(argv, index, arg))
    if (Object.prototype.hasOwnProperty.call(state.pluginConfigs, name)) {
      throw new CliUsageError(`--plugin-config for "${name}" may be specified only once`)
    }
    Object.defineProperty(state.pluginConfigs, name, {
      value: config,
      enumerable: true,
      writable: true,
      configurable: true,
    })
    return 1
  }
  const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : undefined
  if (flag !== undefined && VALUE_FLAGS.has(flag)) {
    throw new CliUsageError(`${flag} takes its value as a separate argument: ${flag} <value>`)
  }
  return -1
}

function finalizeServerConfig(state: SharedServerFlagState): ServerConfigurationInput {
  const operationTimeoutMs =
    state.operationTimeoutRaw === undefined
      ? undefined
      : parseOperationTimeout(state.operationTimeoutRaw)
  return {
    demo: state.demo,
    allowEval: state.allowEval,
    toolProfile: state.toolProfile,
    ...(state.screenshotDir !== undefined ? { screenshotDir: state.screenshotDir } : {}),
    ...(state.appRoot !== undefined ? { appRoot: state.appRoot } : {}),
    ...(operationTimeoutMs !== undefined ? { operationTimeoutMs } : {}),
    pluginSpecs: state.pluginSpecs,
    pluginConfigs: state.pluginConfigs,
  }
}

/** Parse `electron-stagewright call <tool> [args-json] [options]`. */
export function parseCallArgs(argv: readonly string[]): CallCliOptions {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return {
      help: true,
      ...finalizeServerConfig(createFlagState()),
    }
  }
  const state = createFlagState()
  let tool: string | undefined
  let argsJson: string | undefined
  let argsFile: string | undefined
  let positionalOnly = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (!positionalOnly) {
      if (arg === '--') {
        positionalOnly = true
        continue
      }
      const consumed = tryConsumeServerFlag(argv, i, state)
      if (consumed >= 0) {
        i += consumed
        continue
      }
      if (arg === '--args-file') {
        onlyOnce(argsFile, arg)
        argsFile = requireValue(argv, i, arg)
        i += 1
        continue
      }
      if (arg.startsWith('--args-file=')) {
        throw new CliUsageError(
          '--args-file takes its value as a separate argument: --args-file <value>',
        )
      }
      if (arg === '--json') continue
      if (arg === '--help' || arg === '-h') {
        throw new CliUsageError(`${arg} must be used on its own`)
      }
      if (arg.startsWith('-')) throw new CliUsageError(`Unknown option: ${arg}`)
    }
    if (tool === undefined) {
      tool = arg
      continue
    }
    if (argsJson === undefined) {
      argsJson = arg
      continue
    }
    throw new CliUsageError(`Unexpected argument: ${arg}`)
  }

  if (tool === undefined) {
    throw new CliUsageError(
      'call expects a tool name: electron-stagewright call <tool> [args-json]',
    )
  }
  if (argsJson !== undefined && argsFile !== undefined) {
    throw new CliUsageError('Provide either positional <args-json> or --args-file, not both')
  }

  return {
    help: false,
    tool,
    ...(argsJson !== undefined ? { argsJson } : {}),
    ...(argsFile !== undefined ? { argsFile } : {}),
    ...finalizeServerConfig(state),
  }
}

/** Parse `electron-stagewright exec <script.json|-> [options]`. */
export function parseExecArgs(argv: readonly string[]): ExecCliOptions {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return {
      help: true,
      continueOnError: false,
      ...finalizeServerConfig(createFlagState()),
    }
  }
  const state = createFlagState()
  let scriptPath: string | undefined
  let continueOnError = false
  let positionalOnly = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (!positionalOnly) {
      if (arg === '--') {
        positionalOnly = true
        continue
      }
      const consumed = tryConsumeServerFlag(argv, i, state)
      if (consumed >= 0) {
        i += consumed
        continue
      }
      if (arg === '--continue-on-error') {
        continueOnError = true
        continue
      }
      if (arg === '--stop-on-error') {
        continueOnError = false
        continue
      }
      if (arg === '--json') continue
      if (arg === '--help' || arg === '-h') {
        throw new CliUsageError(`${arg} must be used on its own`)
      }
      if (arg.startsWith('-') && arg !== '-') throw new CliUsageError(`Unknown option: ${arg}`)
    }
    if (scriptPath === undefined) {
      scriptPath = arg
      continue
    }
    throw new CliUsageError(`Unexpected argument: ${arg}`)
  }

  if (scriptPath === undefined) {
    throw new CliUsageError(
      'exec expects a script path or "-": electron-stagewright exec <script.json|->',
    )
  }

  return {
    help: false,
    scriptPath,
    continueOnError,
    ...finalizeServerConfig(state),
  }
}

export function formatCallHelp(): string {
  return [
    'Usage: electron-stagewright call <tool> [args-json] [options]',
    '',
    'Run a single tool call through the configured dispatcher and exit cleanly.',
    '',
    'Options:',
    '  --args-file <path|->              Read tool arguments JSON from a file or stdin ("-").',
    '  --json                            Write JSON output to stdout (default).',
    '  --app-root <path>                 Confine launch and file paths to this root.',
    `  --tool-profile <profile>          Core tools: ${formatToolProfileList({ markDefault: true })}.`,
    '  --plugin <name|path>              Load a plugin (repeatable).',
    '  --plugin-config <name>=<json>     Supply a plugin configuration.',
    '  --allow-eval[=main,renderer|all]  Enable eval tools (default: disabled).',
    '  --screenshot-dir <path>           Default screenshot output directory.',
    '  --operation-timeout-ms <n>        Dispatch timeout in milliseconds (0 disables).',
    '  --demo                            Default electron_launch to the packaged demo app.',
    '  --help, -h                        Print this help and exit.',
  ].join('\n')
}

export function formatExecHelp(): string {
  return [
    'Usage: electron-stagewright exec <script.json|-> [options]',
    '',
    'Run a multi-step JSON script against one Electron session and tear down cleanly.',
    'Script shape: [{ "tool": "...", "args": { ... } }] or { "steps": [...] }.',
    'Use "$session" or "$last.session_id" in args.sessionId to reference the latest session id.',
    '',
    'Options:',
    '  --stop-on-error                   Stop after the first failed step (default).',
    '  --continue-on-error               Execute remaining steps even after a failed step.',
    '  --json                            Write JSON report to stdout (default).',
    '  --app-root <path>                 Confine launch and file paths to this root.',
    `  --tool-profile <profile>          Core tools: ${formatToolProfileList({ markDefault: true })}.`,
    '  --plugin <name|path>              Load a plugin (repeatable).',
    '  --plugin-config <name>=<json>     Supply a plugin configuration.',
    '  --allow-eval[=main,renderer|all]  Enable eval tools (default: disabled).',
    '  --screenshot-dir <path>           Default screenshot output directory.',
    '  --operation-timeout-ms <n>        Dispatch timeout in milliseconds (0 disables).',
    '  --demo                            Default electron_launch to the packaged demo app.',
    '  --help, -h                        Print this help and exit.',
  ].join('\n')
}

async function readStreamBounded(
  stream: AsyncIterable<Buffer | string>,
  label: string,
): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    total += buf.byteLength
    if (total > MAX_INPUT_BYTES) {
      throw new CliUsageError(`${label} exceeds maximum size of ${MAX_INPUT_BYTES} bytes`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readFileBounded(resolved: string): Promise<string> {
  const handle = await open(resolved, 'r')
  try {
    const info = await handle.stat()
    if (info.isDirectory()) {
      throw new CliUsageError(`Input path is a directory: ${resolved}`)
    }
    if (info.isFile() && info.size > MAX_INPUT_BYTES) {
      throw new CliUsageError(`Input exceeds maximum size of ${MAX_INPUT_BYTES} bytes`)
    }
    // Stream through the open descriptor so FIFOs, /dev/zero, and growing files stay bounded.
    const stream = handle.createReadStream({ autoClose: false })
    return await readStreamBounded(stream, 'Input')
  } finally {
    await handle.close().catch(() => undefined)
  }
}

async function readSourceText(source: string, deps: CliDriverDependencies): Promise<string> {
  if (source === '-') {
    const text =
      deps.readStdin !== undefined
        ? await deps.readStdin()
        : await readStreamBounded(process.stdin, 'stdin input')
    if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) {
      throw new CliUsageError(`stdin input exceeds maximum size of ${MAX_INPUT_BYTES} bytes`)
    }
    return text
  }
  const resolved = path.resolve(source)
  const text =
    deps.readFile !== undefined
      ? await deps.readFile(resolved, 'utf8')
      : await readFileBounded(resolved)
  if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) {
    throw new CliUsageError(`Input exceeds maximum size of ${MAX_INPUT_BYTES} bytes`)
  }
  return text
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  if (Buffer.byteLength(raw, 'utf8') > MAX_INPUT_BYTES) {
    throw new CliUsageError(`${label} exceeds maximum size of ${MAX_INPUT_BYTES} bytes`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new CliUsageError(
      `${label} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliUsageError(`${label} must be a JSON object`)
  }
  return parsed as Record<string, unknown>
}

/** Parse and validate an `exec` script (either an array of steps or `{ steps: [...] }`). */
export function parseExecScript(raw: string): readonly ExecScriptStep[] {
  if (Buffer.byteLength(raw, 'utf8') > MAX_INPUT_BYTES) {
    throw new CliUsageError(`Script exceeds maximum size of ${MAX_INPUT_BYTES} bytes`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new CliUsageError(
      `Script is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const rawSteps = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' &&
        parsed !== null &&
        Array.isArray((parsed as { steps?: unknown }).steps)
      ? (parsed as { steps: unknown[] }).steps
      : undefined
  if (rawSteps === undefined) {
    throw new CliUsageError(
      'Script must be a JSON array of steps or an object with a "steps" array',
    )
  }
  if (rawSteps.length === 0) {
    throw new CliUsageError('Script must contain at least one step')
  }
  const steps: ExecScriptStep[] = []
  for (let i = 0; i < rawSteps.length; i += 1) {
    const entry = rawSteps[i]
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new CliUsageError(`Step ${i + 1} must be a JSON object`)
    }
    const obj = entry as Record<string, unknown>
    if (typeof obj['tool'] !== 'string' || obj['tool'].trim().length === 0) {
      throw new CliUsageError(`Step ${i + 1} must declare a non-empty string "tool"`)
    }
    const captureSession =
      typeof obj['captureSession'] === 'string' && obj['captureSession'].length > 0
        ? obj['captureSession']
        : undefined
    steps.push({
      tool: obj['tool'],
      ...(obj['args'] !== undefined ? { args: obj['args'] } : {}),
      ...(captureSession !== undefined ? { captureSession } : {}),
    })
  }
  return steps
}

/**
 * Substitute `$session`, `$last.session_id`, and captured aliases ONLY on `sessionId` fields so
 * user text/selectors are never corrupted and `__proto__` keys stay safe own properties.
 */
function substituteSessionRefs(
  value: unknown,
  lastSessionId: string | undefined,
  aliases: ReadonlyMap<string, string>,
  depth = 0,
): unknown {
  if (depth > MAX_SUBSTITUTION_DEPTH) {
    throw new CliUsageError(
      `Step arguments exceed maximum nesting depth (${MAX_SUBSTITUTION_DEPTH})`,
    )
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteSessionRefs(item, lastSessionId, aliases, depth + 1))
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      let nextVal: unknown
      if (k === 'sessionId' && typeof v === 'string') {
        if (LAST_SESSION_TOKENS.has(v) && lastSessionId !== undefined) {
          nextVal = lastSessionId
        } else {
          nextVal = aliases.get(v) ?? v
        }
      } else {
        nextVal = substituteSessionRefs(v, lastSessionId, aliases, depth + 1)
      }
      Object.defineProperty(out, k, {
        value: nextVal,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return out
  }
  return value
}

function sessionIdOfResult(result: ToolResult): string | undefined {
  if (!result.ok) return undefined
  const value = (result as Record<string, unknown>)['session_id']
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === 'SIGINT') return 130
  if (signal === 'SIGHUP') return 129
  return 143
}

async function withManagedServer<T>(
  options: ServerConfigurationInput,
  deps: CliDriverDependencies,
  run: (server: CliDriverServer) => Promise<T>,
): Promise<T> {
  const logger = deps.logger ?? new StderrLogger({ level: 'warn' })
  const factory =
    deps.createServer ??
    (async (opts: ServerConfigurationInput, log: Logger) => {
      const configured = await createConfiguredServer(opts, log)
      return configured.server
    })

  let server: CliDriverServer | undefined
  let closePromise: Promise<void> | undefined
  let interruptedBy: NodeJS.Signals | undefined
  let signalInProgress = false

  const closeOnce = (): Promise<void> => {
    if (server === undefined) return Promise.resolve()
    closePromise ??= Promise.resolve().then(() => server?.close())
    return closePromise
  }

  const onSignal = (signal: NodeJS.Signals): void => {
    const code = signalExitCode(signal)
    if (signalInProgress) {
      process.exit(code)
      return
    }
    signalInProgress = true
    interruptedBy = signal
    const watchdog = setTimeout(() => {
      process.exit(code)
    }, SIGNAL_SHUTDOWN_BUDGET_MS)
    watchdog.unref?.()
    void closeOnce()
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(watchdog)
        process.exit(code)
      })
  }

  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  process.on('SIGHUP', onSignal)

  let primaryError: unknown
  let hasPrimaryError = false
  let value!: T
  try {
    server = await factory(options, logger)
    if (interruptedBy !== undefined) {
      throw new Error(`Interrupted by ${interruptedBy} during startup`)
    }
    value = await run(server)
  } catch (err) {
    primaryError = err
    hasPrimaryError = true
  } finally {
    try {
      await closeOnce()
    } catch (closeErr) {
      if (!hasPrimaryError) {
        primaryError = closeErr
        hasPrimaryError = true
      }
    } finally {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      process.off('SIGHUP', onSignal)
    }
  }
  if (hasPrimaryError) throw primaryError
  return value
}

/** Execute one tool call and always tear down the server before returning. */
export async function runCallCommand(
  options: CallCliOptions,
  deps: CliDriverDependencies = {},
): Promise<{ readonly exitCode: number; readonly result: ToolResult }> {
  const tool = options.tool
  if (tool === undefined) {
    throw new CliUsageError('call expects a tool name')
  }
  const rawArgs =
    options.argsFile !== undefined
      ? await readSourceText(options.argsFile, deps)
      : (options.argsJson ?? '{}')
  const parsedArgs = parseJsonObject(
    rawArgs,
    options.argsFile !== undefined ? '--args-file' : 'args',
  )

  const result = await withManagedServer(options, deps, (server) =>
    server.dispatcher.dispatch(tool, parsedArgs),
  )
  return { exitCode: result.ok ? 0 : 1, result }
}

/** Execute a multi-step JSON script against one shared server session and always tear down. */
export async function runExecCommand(
  options: ExecCliOptions,
  deps: CliDriverDependencies = {},
): Promise<{ readonly exitCode: number; readonly report: ExecCliReport }> {
  if (options.scriptPath === undefined) {
    throw new CliUsageError('exec expects a script path or "-"')
  }
  const raw = await readSourceText(options.scriptPath, deps)
  const steps = parseExecScript(raw)

  const outcomes: ExecStepOutcome[] = []
  let passed = 0
  let failed = 0
  let skipped = 0

  await withManagedServer(options, deps, async (server) => {
    let lastSessionId: string | undefined
    const aliases = new Map<string, string>()

    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]
      if (step === undefined) continue
      const resolvedArgs =
        step.args === undefined ? {} : substituteSessionRefs(step.args, lastSessionId, aliases)
      const startedAt = Date.now()
      let result: ToolResult
      try {
        result = await server.dispatcher.dispatch(step.tool, resolvedArgs)
      } catch (err) {
        result = makeError('INTERNAL_ERROR', {
          message: err instanceof Error ? err.message : String(err),
          startedAt,
          now: Date.now,
        })
      }
      const sessionId = sessionIdOfResult(result)
      if (sessionId !== undefined && SESSION_CREATOR_TOOLS.has(step.tool)) {
        lastSessionId = sessionId
        if (step.captureSession !== undefined) {
          aliases.set(step.captureSession, sessionId)
        }
      } else if (result.ok && SESSION_CLOSER_TOOLS.has(step.tool)) {
        const closedId =
          sessionId ??
          (typeof resolvedArgs === 'object' &&
          resolvedArgs !== null &&
          typeof (resolvedArgs as Record<string, unknown>)['sessionId'] === 'string'
            ? ((resolvedArgs as Record<string, unknown>)['sessionId'] as string)
            : undefined)
        if (closedId === undefined || closedId === lastSessionId) {
          lastSessionId = undefined
        }
      } else if (!result.ok && lastSessionId !== undefined && SESSION_CLOSER_TOOLS.has(step.tool)) {
        const details = result.details
        const closedLists = [details?.['stopped'], details?.['detached']]
        const closedLast = closedLists.some(
          (list) =>
            Array.isArray(list) &&
            list.some(
              (entry) =>
                typeof entry === 'object' &&
                entry !== null &&
                (entry as Record<string, unknown>)['session_id'] === lastSessionId,
            ),
        )
        const evictedFromAll =
          details?.['all'] === true &&
          Array.isArray(details['remaining_sessions']) &&
          !details['remaining_sessions'].includes(lastSessionId)
        if (closedLast || evictedFromAll) {
          lastSessionId = undefined
        }
      }
      outcomes.push({ step: i + 1, tool: step.tool, ok: result.ok, result })
      if (result.ok) {
        passed += 1
      } else {
        failed += 1
        if (!options.continueOnError) {
          skipped = steps.length - (i + 1)
          break
        }
      }
    }
  })

  const report: ExecCliReport = {
    ok: failed === 0,
    executed: outcomes.length,
    passed,
    failed,
    skipped,
    steps: outcomes,
  }
  return { exitCode: report.ok ? 0 : 1, report }
}
