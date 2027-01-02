/**
 * The MCP face of the budget: `budget_start`, `budget_measure`, `budget_check`.
 *
 * Runtime metrics run fixed bodies in the app's main process, so they need the main eval grant;
 * the IPC probe and startup timing also need the renderer. Bundle size needs neither, nor a session.
 *
 * @module
 */

import { realpath } from 'node:fs/promises'
import path from 'node:path'

import {
  StagewrightError,
  defineTool,
  fnv1a32,
  makeError,
  makePluginError,
  makeSuccess,
  readPackageVersion,
  validateEvalContent,
  type AnyToolDefinition,
  type StagewrightPlugin,
  type ToolContext,
  type ToolResult,
  type TransportSession,
} from '@electron-stagewright/core'
import {
  createPluginConfigState,
  createSessionCleanup,
  sessionIdField,
} from '@electron-stagewright/core/plugin-sdk'
import { z } from 'zod'

import { BudgetFileError, loadBudget, type Budget } from './budget.js'
import { measureBundle } from './bundle.js'
import { checkRun } from './check.js'
import {
  LeakCheckSnapshotInvalidError,
  cleanupSnapshotDir,
  runMemoryLeakCheck,
} from './leak-check.js'
import { DEFAULT_WINDOW_MS } from './probe.js'
import { createRun, summarizeRun, type BudgetRun, type Measurement } from './run.js'
import {
  MAIN_EVAL_OFF,
  RENDERER_EVAL_OFF,
  measureSession,
  startWindow,
  type IpcProbe,
} from './session.js'

const BUDGET_NAMESPACE = 'budget'
const MAX_EVAL_CODE_CHARS = 100_000
const BUDGET_PLUGIN_VERSION = readPackageVersion(import.meta.url)
const BUDGET_INTROSPECTION = {
  requirements: {
    evalTargets: ['main', 'renderer'],
    transportCapabilities: ['supportsMainEval', 'supportsRendererEval'],
  },
  config: { safeFields: ['budgetFile', 'root', 'windowMs'] },
} as const

const windowMsSchema = z.number().int().min(250).max(120_000)

const configSchema = z.object({
  budgetFile: z
    .string()
    .optional()
    .describe('Absolute path of the budget file budget_check reads when budgetPath is omitted.'),
  root: z
    .string()
    .optional()
    .describe('Directory bundle entries resolve from. Defaults to the budget file directory.'),
  windowMs: windowMsSchema
    .default(DEFAULT_WINDOW_MS)
    .describe('Length (ms) of the measurement window when budget_start did not open one.'),
})
type BudgetConfig = z.infer<typeof configSchema>
const DEFAULT_CONFIG: BudgetConfig = { windowMs: DEFAULT_WINDOW_MS }

interface Meta {
  readonly startedAt: number
  readonly now: () => number
}

interface RuntimeTarget {
  readonly session: TransportSession
  readonly id: string
  readonly renderer: {
    readonly allowRenderer: boolean
    readonly rendererOff?: string
    /** Startup is read through main, so it needs only the renderer grant, not renderer eval. */
    readonly allowStartup: boolean
  }
}

type OpenWindow = { readonly ipc: boolean; readonly ipcUnavailable?: string }

class InFlightCaptureError extends Error {
  public override readonly name = 'InFlightCaptureError'
}

const budgetPathField = {
  budgetPath: z
    .string()
    .min(1)
    .optional()
    .describe('Absolute path of the budget JSON file. Defaults to the configured budgetFile.'),
} as const

export function createBudgetPlugin(): StagewrightPlugin {
  const config = createPluginConfigState(DEFAULT_CONFIG)
  const windows = new Map<string, OpenWindow>()
  // Tracks abandoned heap-snapshot captures still settling after timeout so new leak checks fail
  // fast with CAPTURE_IN_PROGRESS instead of wedging serial() or colliding on the process.
  const inFlightCaptures = new Map<string, Promise<void>>()
  // The in-app sampler is one per process, so one session runs one budget call at a time.
  const queues = new Map<string, Promise<unknown>>()
  function serial<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const next = (queues.get(sessionId) ?? Promise.resolve()).catch(() => undefined).then(work)
    queues.set(sessionId, next)
    void next
      .finally(() => {
        if (queues.get(sessionId) === next) queues.delete(sessionId)
      })
      .catch(() => undefined)
    return next
  }
  const sessionCleanup = createSessionCleanup(
    (sessionId) => {
      windows.delete(sessionId)
      inFlightCaptures.delete(sessionId)
    },
    () => {
      windows.clear()
      inFlightCaptures.clear()
      config.reset()
    },
  )

  /** Symlinks are resolved first, so a link inside the root cannot point the read outside it. */
  async function escapes(
    root: string,
    target: string,
    meta: Meta,
  ): Promise<ToolResult | undefined> {
    // A missing file keeps its nearest existing ancestor's canonical prefix, so it compares like
    // its root does (macOS /var vs /private/var) instead of reading as outside it.
    const canonical = async (file: string): Promise<string> => {
      const resolved = path.resolve(file)
      try {
        return await realpath(resolved)
      } catch {
        const parent = path.dirname(resolved)
        return parent === resolved
          ? resolved
          : path.join(await canonical(parent), path.basename(resolved))
      }
    }
    const relative = path.relative(await canonical(root), await canonical(target))
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
      return undefined
    }
    return makeError('BAD_ARGUMENT', {
      ...meta,
      message: `Path must resolve within ${root}; "${target}" is outside it.`,
      details: { root, path: target },
    })
  }

  /** With `--app-root` set, files the tools read must sit inside it. */
  async function outsideAppRoot(
    ctx: ToolContext,
    target: string,
    meta: Meta,
  ): Promise<ToolResult | undefined> {
    return ctx.appRoot === undefined ? undefined : escapes(ctx.appRoot, target, meta)
  }

  /** The IPC probe is caller-supplied renderer code: leave the same audit trail as an eval tool. */
  function auditProbe(
    ctx: ToolContext,
    tool: string,
    target: RuntimeTarget,
    ipc: IpcProbe | undefined,
  ) {
    if (ipc === undefined || !target.renderer.allowRenderer) return
    ctx.logger.info('eval invoked', {
      tool,
      target: 'renderer',
      session_id: target.id,
      code_length: ipc.probe.length,
      code_hash: fnv1a32(ipc.probe),
    })
  }

  /** Load the named or configured budget, or return the error envelope. */
  async function resolveBudget(
    ctx: ToolContext,
    budgetPath: string | undefined,
    meta: Meta,
    required: boolean,
  ): Promise<{ budget?: Budget; budgetPath?: string } | { error: ToolResult }> {
    const target = budgetPath ?? config.current.budgetFile
    if (target === undefined) {
      if (!required) return {}
      return {
        error: makePluginError('budget.NO_BUDGET', {
          ...meta,
          message: 'No budget file: pass budgetPath or configure pluginConfigs.budget.budgetFile.',
        }),
      }
    }
    if (!path.isAbsolute(target)) {
      return {
        error: makeError('ABSOLUTE_PATH_REQUIRED', {
          ...meta,
          message: `budgetPath must be absolute, got ${target}`,
          details: { budget_path: target },
        }),
      }
    }
    const outside = await outsideAppRoot(ctx, target, meta)
    if (outside !== undefined) return { error: outside }
    try {
      return { budget: await loadBudget(target), budgetPath: target }
    } catch (error) {
      if (!(error instanceof BudgetFileError)) throw error
      return {
        error: makePluginError(`budget.${error.code}`, {
          ...meta,
          message: error.message,
          details: { budget_path: target },
        }),
      }
    }
  }

  /** The session to measure, or the reason runtime metrics are unavailable. */
  function runtimeSession(
    ctx: ToolContext,
    sessionId: string | undefined,
  ):
    | RuntimeTarget
    | { unavailable: string; code: 'budget.EVAL_REQUIRED' | 'budget.MAIN_EVAL_UNSUPPORTED' } {
    if (!ctx.allowEval) return { unavailable: MAIN_EVAL_OFF, code: 'budget.EVAL_REQUIRED' }
    const managed = ctx.sessions.resolve(sessionId)
    const capabilities = managed.transport.capabilities
    if (!capabilities.supportsMainEval) {
      return {
        unavailable: 'this session’s transport cannot evaluate in the main process',
        code: 'budget.MAIN_EVAL_UNSUPPORTED',
      }
    }
    const rendererOff = !ctx.allowEvalRenderer
      ? RENDERER_EVAL_OFF
      : capabilities.supportsRendererEval
        ? undefined
        : 'this session’s transport cannot evaluate in the renderer'
    return {
      session: managed.session,
      id: managed.id,
      renderer: {
        allowRenderer: rendererOff === undefined,
        allowStartup: ctx.allowEvalRenderer,
        ...(rendererOff === undefined ? {} : { rendererOff }),
      },
    }
  }

  function ipcProbe(
    args: { ipcProbe?: string | undefined; ipcIntervalMs?: number | undefined },
    budget: Budget | undefined,
  ): IpcProbe | undefined {
    const probe = args.ipcProbe ?? budget?.ipc?.probe
    const intervalMs = args.ipcIntervalMs ?? budget?.ipc?.intervalMs
    if (probe === undefined) return undefined
    return { probe, ...(intervalMs === undefined ? {} : { intervalMs }) }
  }

  async function measureLive(
    ctx: ToolContext,
    tool: string,
    target: RuntimeTarget,
    options: { windowMs?: number | undefined; ipc?: IpcProbe | undefined; budget?: Budget },
  ): Promise<{ run: BudgetRun; measurement: Measurement }> {
    return serial(target.id, () => {
      // A call that timed out or was cancelled while queued must not run later.
      ctx.signal?.throwIfAborted()
      return measureLiveNow(ctx, tool, target, options)
    })
  }

  async function measureLiveNow(
    ctx: ToolContext,
    tool: string,
    target: RuntimeTarget,
    options: { windowMs?: number | undefined; ipc?: IpcProbe | undefined; budget?: Budget },
  ): Promise<{ run: BudgetRun; measurement: Measurement }> {
    const open = windows.get(target.id)
    windows.delete(target.id)
    if (open === undefined) auditProbe(ctx, tool, target, options.ipc)
    const measured = await measureSession(target.session, {
      ...target.renderer,
      windowMs: options.windowMs ?? options.budget?.mainThread?.windowMs ?? config.current.windowMs,
      ...(open === undefined ? {} : { open }),
      ...(options.ipc === undefined ? {} : { ipc: options.ipc }),
    })
    const run = createRun({
      rounds: [{ round: 1, phase: 'live', measurement: measured.measurement }],
      ...(measured.electronVersion === undefined
        ? {}
        : { electronVersion: measured.electronVersion }),
    })
    // The app may run on another OS than this server only in theory; trust what it reports.
    return { run: { ...run, platform: measured.platform }, measurement: measured.measurement }
  }

  const runtimeError = (
    meta: Meta,
    target: { unavailable: string; code: 'budget.EVAL_REQUIRED' | 'budget.MAIN_EVAL_UNSUPPORTED' },
  ): ToolResult => makePluginError(target.code, { ...meta, message: target.unavailable })

  const startTool: AnyToolDefinition = defineTool({
    name: 'start',
    title: 'Open a performance measurement window',
    description: [
      'Start sampling main-thread blocking (and IPC round trips, when a probe is known) on the',
      'running app, then drive the app with other tools and call budget_measure or budget_check to',
      'close the window and read it. Without budget_start those tools measure an idle window.',
      'The IPC probe is the renderer expression in ipcProbe, else the budget file ipc.probe; it',
      'needs renderer eval. Starting again replaces the open window; an unread window expires after',
      '10 minutes. Budget calls on one session run one at a time.',
      'Returns: { ok, started, ipc_probe, ipc_unavailable? }. Errors: budget.EVAL_REQUIRED (main',
      'eval is off), budget.MAIN_EVAL_UNSUPPORTED (transport lacks it), NOT_RUNNING (no session), budget.BUDGET_NOT_FOUND,',
      'budget.BUDGET_INVALID, ABSOLUTE_PATH_REQUIRED.',
    ].join(' '),
    inputSchema: z.object({
      ...sessionIdField,
      ...budgetPathField,
      ipcProbe: z
        .string()
        .min(1)
        .optional()
        .describe('Renderer expression doing one IPC round trip, e.g. window.api.getVersion().'),
      ipcIntervalMs: z.number().int().min(1).max(1000).optional().describe('Probe spacing in ms.'),
    }),
    operationType: 'command',
    requiresEvalFlag: true,
    evalTarget: 'main',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const target = runtimeSession(ctx, args.sessionId)
      if ('unavailable' in target) return runtimeError(meta, target)
      const loaded = await resolveBudget(ctx, args.budgetPath, meta, false)
      if ('error' in loaded) return loaded.error
      const ipc = ipcProbe(args, loaded.budget)
      const open = await serial(target.id, async () => {
        ctx.signal?.throwIfAborted()
        auditProbe(ctx, 'budget_start', target, ipc)
        const started = await startWindow(target.session, {
          ...target.renderer,
          ...(ipc === undefined ? {} : { ipc }),
        })
        if (ctx.sessions.has(target.id)) windows.set(target.id, started)
        return started
      })
      return makeSuccess(
        {
          started: true,
          ipc_probe: open.ipc,
          ...(open.ipcUnavailable === undefined ? {} : { ipc_unavailable: open.ipcUnavailable }),
        },
        meta,
      )
    },
  })

  const measureTool: AnyToolDefinition = defineTool({
    name: 'measure',
    title: 'Measure the running app',
    description: [
      'Measure the running app without judging it: startup to first window, memory summed per',
      'process type in the platform metric (footprint on macOS, pss on Linux, privateBytes on',
      'Windows) plus workingSet, main-thread blocking, and IPC latency when a probe is known.',
      'Closes the window budget_start opened, or measures an idle window of windowMs.',
      'Returns: { ok, electron_version?, platform, measured: [{ id, value, unit, metric? }],',
      'unavailable?: { <metric>: reason } }. Errors: budget.EVAL_REQUIRED,',
      'budget.MAIN_EVAL_UNSUPPORTED, NOT_RUNNING,',
      'budget.BUDGET_NOT_FOUND, budget.BUDGET_INVALID, ABSOLUTE_PATH_REQUIRED.',
    ].join(' '),
    inputSchema: z.object({
      ...sessionIdField,
      ...budgetPathField,
      windowMs: windowMsSchema.optional().describe('Idle window length in ms (default 2000).'),
      ipcProbe: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Renderer expression for the IPC probe. Ignored when budget_start opened the window.',
        ),
    }),
    operationType: 'query',
    requiresEvalFlag: true,
    evalTarget: 'main',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const target = runtimeSession(ctx, args.sessionId)
      if ('unavailable' in target) return runtimeError(meta, target)
      const loaded = await resolveBudget(ctx, args.budgetPath, meta, false)
      if ('error' in loaded) return loaded.error
      const { run, measurement } = await measureLive(ctx, 'budget_measure', target, {
        windowMs: args.windowMs,
        ipc: ipcProbe(args, loaded.budget),
        ...(loaded.budget === undefined ? {} : { budget: loaded.budget }),
      })
      return makeSuccess(
        {
          ...(run.electron_version === undefined ? {} : { electron_version: run.electron_version }),
          platform: run.platform,
          measured: summarizeRun(run).map(({ id, value, unit, metric }) => ({
            id,
            value,
            unit,
            ...(metric === undefined ? {} : { metric }),
          })),
          ...(measurement.unavailable === undefined
            ? {}
            : { unavailable: measurement.unavailable }),
        },
        meta,
      )
    },
  })

  const checkTool: AnyToolDefinition = defineTool({
    name: 'check',
    title: 'Check the app against its performance budget',
    description: [
      'Answer "did my change break a performance budget?": measure the running app and the bundle',
      'entries, then compare them to the budget file. passed is false when any limit is exceeded',
      'and when nothing could be measured. Each result is pass, fail, or unmeasured (with the',
      'reason); requireMeasurement turns unmeasured into a failure, strict removes the tolerance.',
      'Runtime metrics need a session and main eval; without them only bundle size is checked.',
      'Returns: { ok, passed, reason?, budget_path, summary: { pass, fail, unmeasured },',
      'results: [{ id, status, actual?, limit, allowed, unit, metric?, detail? }] }.',
      'Errors: budget.NO_BUDGET, budget.BUDGET_NOT_FOUND, budget.BUDGET_INVALID,',
      'ABSOLUTE_PATH_REQUIRED, NOT_RUNNING (unknown sessionId), BAD_ARGUMENT (several sessions',
      'and no sessionId, or a path outside --app-root).',
    ].join(' '),
    inputSchema: z.object({
      ...sessionIdField,
      ...budgetPathField,
      windowMs: windowMsSchema.optional().describe('Idle window length in ms.'),
      strict: z.boolean().optional().describe('Ignore thresholdPercent.'),
      requireMeasurement: z.boolean().optional().describe('Fail budgeted metrics left unmeasured.'),
    }),
    operationType: 'query',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const loaded = await resolveBudget(ctx, args.budgetPath, meta, true)
      if ('error' in loaded) return loaded.error
      const budget = loaded.budget as Budget
      const budgetPath = loaded.budgetPath as string
      const root = config.current.root ?? path.dirname(budgetPath)
      // Before measuring, so a refused entry neither waits out a window nor consumes budget_start's.
      for (const entry of budget.bundle?.entries ?? []) {
        // An agent can name the budget file, so its entries may not climb out of the root.
        const entryPath = path.resolve(root, entry.path)
        const outside =
          (await escapes(root, entryPath, meta)) ?? (await outsideAppRoot(ctx, entryPath, meta))
        if (outside) return outside
      }

      const noSession = args.sessionId === undefined && ctx.sessions.size === 0
      const target = noSession
        ? { unavailable: 'no app session is running; launch or attach first' as string }
        : runtimeSession(ctx, args.sessionId)
      let run: BudgetRun
      if ('unavailable' in target) {
        const reason = target.unavailable
        const unavailable = { startup: reason, memory: reason, mainThread: reason, ipc: reason }
        run = createRun({ rounds: [{ round: 1, phase: 'live', measurement: { unavailable } }] })
      } else {
        run = (
          await measureLive(ctx, 'budget_check', target, {
            windowMs: args.windowMs,
            ipc: ipcProbe({}, budget),
            budget,
          })
        ).run
      }
      if (budget.bundle !== undefined) {
        run = { ...run, bundle: await measureBundle(root, budget.bundle.entries) }
      }
      const report = checkRun(run, budget, {
        phase: 'live',
        ignoreThreshold: args.strict === true,
        requireMeasurement: args.requireMeasurement === true,
      })
      return makeSuccess(
        {
          passed: report.passed,
          ...(report.reason === undefined ? {} : { reason: report.reason }),
          budget_path: budgetPath,
          summary: report.summary,
          results: report.results.map(({ phase: _phase, ...result }) => result),
        },
        meta,
      )
    },
  })

  const leakCheckActionSchema = z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('click'),
        selector: z.string().min(1).describe('CSS selector (not a snapshot ref).'),
      })
      .strict(),
    z
      .object({
        kind: z.literal('click_sequence'),
        selectors: z
          .array(z.string().min(1))
          .min(2)
          .max(5)
          .describe('2-5 CSS selectors clicked in order per cycle.'),
        delayMs: z.number().int().min(0).max(5_000).default(50).describe('Delay between clicks.'),
      })
      .strict(),
    z
      .object({
        kind: z.literal('reload'),
        ignoreCache: z.boolean().optional().describe('Bypass HTTP cache.'),
      })
      .strict(),
    z
      .object({
        kind: z.literal('renderer_eval'),
        code: z.string().min(1).max(MAX_EVAL_CODE_CHARS).describe('JS body run in renderer.'),
      })
      .strict(),
    z
      .object({
        kind: z.literal('main_eval'),
        code: z.string().min(1).max(MAX_EVAL_CODE_CHARS).describe('JS body run in main.'),
      })
      .strict(),
  ])

  const memoryLeakCheckTool: AnyToolDefinition = defineTool({
    name: 'memory_leak_check',
    title: 'Check for V8 memory leaks via heap-snapshot diff',
    description: [
      'Run warmup cycles, capture a V8 heap snapshot, repeat action, capture a second snapshot,',
      'and diff retained constructors. Snapshots pause V8 and can OOM large heaps (capped by',
      'maxSnapshotMb). Main/both targets and main_eval need --allow-eval=main; renderer_eval and',
      'keepSnapshots on renderer need --allow-eval=renderer (else budget.EVAL_REQUIRED).',
      'Returns: { ok, session_id, target, surface_id?, suspect, warmup, repetitions,',
      'min_count_delta, targets: { renderer?, main? }, snapshot_dir?, note }.',
      'Errors: budget.EVAL_REQUIRED, budget.HEAP_SNAPSHOT_UNSUPPORTED, budget.SNAPSHOT_INVALID,',
      'budget.CAPTURE_IN_PROGRESS (retryable), HEAP_SNAPSHOT_TOO_LARGE, CDP_TIMEOUT (retryable),',
      'OPERATION_TIMEOUT (retryable), WAIT_TIMEOUT (retryable), TRANSPORT_UNSUPPORTED,',
      'SURFACE_UNSUPPORTED, SURFACE_NOT_ACTIVE, SURFACE_CLOSED, ABSOLUTE_PATH_REQUIRED,',
      'BAD_ARGUMENT, NOT_RUNNING.',
    ].join(' '),
    inputSchema: z.object({
      ...sessionIdField,
      target: z
        .enum(['renderer', 'main', 'both'])
        .default('renderer')
        .describe('Process to snapshot (default renderer).'),
      action: leakCheckActionSchema.describe('Cycle action repeated between snapshots.'),
      warmup: z.number().int().min(0).max(10).default(2).describe('Warmup cycles before baseline.'),
      repetitions: z.number().int().min(3).max(50).default(8).describe('Measured cycles.'),
      settleMs: z.number().int().min(0).max(5_000).default(100).describe('Wait before GC.'),
      timeoutMs: z
        .number()
        .int()
        .min(5_000)
        .max(115_000)
        .default(90_000)
        .describe('Overall budget in ms (must fit under --operation-timeout-ms).'),
      maxSnapshotMb: z.number().int().min(1).max(256).default(128).describe('Per-snapshot cap MB.'),
      snapshotTimeoutMs: z
        .number()
        .int()
        .min(1_000)
        .max(60_000)
        .default(30_000)
        .describe('Per-snapshot timeout ms.'),
      minCountDelta: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('Min retained count growth (default max(4, ceil(repetitions * 0.8))).'),
      maxCandidates: z.number().int().min(1).max(50).default(15).describe('Max candidates.'),
      keepSnapshots: z.boolean().default(false).describe('Retain raw .heapsnapshot files.'),
      snapshotDir: z
        .string()
        .min(1)
        .optional()
        .describe('Absolute dir inside --app-root for kept snapshots (needs keepSnapshots: true).'),
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }

      // 1. Snapshot directory & keepSnapshots validation.
      if (args.snapshotDir !== undefined && !args.keepSnapshots) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: 'snapshotDir requires keepSnapshots: true.',
        })
      }
      if (args.snapshotDir !== undefined) {
        if (!path.isAbsolute(args.snapshotDir)) {
          return makeError('ABSOLUTE_PATH_REQUIRED', {
            ...meta,
            message: `snapshotDir must be an absolute path, got ${args.snapshotDir}`,
            details: { snapshot_dir: args.snapshotDir },
          })
        }
        const outside = await outsideAppRoot(ctx, args.snapshotDir, meta)
        if (outside !== undefined) return outside
      }

      // 2. Pre-flight guaranteed-sleep vs overall timeoutMs check.
      const actionSleepMs =
        args.action.kind === 'click_sequence'
          ? (args.action.selectors.length - 1) * args.action.delayMs
          : 0
      const minGuaranteedSleepMs =
        (args.warmup + args.repetitions) * actionSleepMs + 2 * args.settleMs
      if (minGuaranteedSleepMs > args.timeoutMs) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: `Guaranteed sleep time (${minGuaranteedSleepMs}ms) exceeds timeoutMs (${args.timeoutMs}ms).`,
          details: { min_guaranteed_sleep_ms: minGuaranteedSleepMs, timeout_ms: args.timeoutMs },
        })
      }

      // 3. Eval authorization gates.
      if ((args.target === 'main' || args.target === 'both') && !ctx.allowEval) {
        return makePluginError('budget.EVAL_REQUIRED', {
          ...meta,
          message: `${MAIN_EVAL_OFF}; target "${args.target}" requires --allow-eval=main.`,
        })
      }
      if (
        args.keepSnapshots &&
        (args.target === 'renderer' || args.target === 'both') &&
        !ctx.allowEvalRenderer
      ) {
        return makePluginError('budget.EVAL_REQUIRED', {
          ...meta,
          message: `${RENDERER_EVAL_OFF}; keepSnapshots on renderer requires --allow-eval=renderer because raw .heapsnapshot files contain unredacted page strings and tokens.`,
        })
      }
      if (args.action.kind === 'renderer_eval') {
        if (!ctx.allowEvalRenderer) {
          return makePluginError('budget.EVAL_REQUIRED', {
            ...meta,
            message: `${RENDERER_EVAL_OFF}; renderer_eval action requires --allow-eval=renderer.`,
          })
        }
        validateEvalContent(args.action.code, { target: 'renderer' })
      } else if (args.action.kind === 'main_eval') {
        if (!ctx.allowEval) {
          return makePluginError('budget.EVAL_REQUIRED', {
            ...meta,
            message: `${MAIN_EVAL_OFF}; main_eval action requires --allow-eval=main.`,
          })
        }
        validateEvalContent(args.action.code, { target: 'main' })
      }

      // 4. Resolve session, check in-flight abandoned capture, and check transport capabilities.
      const managed = ctx.sessions.resolve(args.sessionId)
      const sessionMeta = { ...meta, session_id: managed.id }
      if (inFlightCaptures.has(managed.id)) {
        return makePluginError('budget.CAPTURE_IN_PROGRESS', {
          ...sessionMeta,
          message: 'A previous heap snapshot capture on this session is still finishing.',
        })
      }

      const capabilities = managed.transport.capabilities
      const hasCaptureMethod = managed.session.takeHeapSnapshot !== undefined
      if (
        (args.target === 'main' || args.target === 'both') &&
        (!capabilities.supportsMainHeapSnapshot || !hasCaptureMethod)
      ) {
        return makePluginError('budget.HEAP_SNAPSHOT_UNSUPPORTED', {
          ...sessionMeta,
          message: `Transport "${managed.transport.id}" does not support main-process heap snapshots.`,
        })
      }
      if (
        (args.target === 'renderer' || args.target === 'both') &&
        (!capabilities.supportsRendererHeapSnapshot || !hasCaptureMethod)
      ) {
        return makePluginError('budget.HEAP_SNAPSHOT_UNSUPPORTED', {
          ...sessionMeta,
          message: `Transport "${managed.transport.id}" does not support renderer heap snapshots.`,
        })
      }
      if (
        (args.action.kind === 'click' || args.action.kind === 'click_sequence') &&
        !capabilities.supportsInteraction
      ) {
        return makeError('TRANSPORT_UNSUPPORTED', {
          ...sessionMeta,
          message: `Transport "${managed.transport.id}" lacks interaction capability for ${args.action.kind}.`,
        })
      }
      if (
        (args.action.kind === 'reload' || args.action.kind === 'renderer_eval') &&
        !capabilities.supportsRendererEval
      ) {
        return makeError('TRANSPORT_UNSUPPORTED', {
          ...sessionMeta,
          message: `Transport "${managed.transport.id}" lacks renderer eval capability for ${args.action.kind}.`,
        })
      }
      if (args.action.kind === 'main_eval' && !capabilities.supportsMainEval) {
        return makeError('TRANSPORT_UNSUPPORTED', {
          ...sessionMeta,
          message: `Transport "${managed.transport.id}" lacks main eval capability for main_eval.`,
        })
      }

      // 5. Serialize per session without blocking on abandoned captures.
      const minCountDelta = args.minCountDelta ?? Math.max(4, Math.ceil(args.repetitions * 0.8))

      try {
        const report = await serial(managed.id, async () => {
          ctx.signal?.throwIfAborted()
          if (inFlightCaptures.has(managed.id)) {
            throw new InFlightCaptureError()
          }
          if (args.action.kind === 'renderer_eval' || args.action.kind === 'main_eval') {
            ctx.logger.info('eval invoked', {
              tool: 'budget_memory_leak_check',
              target: args.action.kind === 'main_eval' ? 'main' : 'renderer',
              session_id: managed.id,
              code_length: args.action.code.length,
              code_hash: fnv1a32(args.action.code),
            })
          }
          return runMemoryLeakCheck({
            sessionId: managed.id,
            session: managed.session,
            target: args.target,
            action: args.action,
            warmup: args.warmup,
            repetitions: args.repetitions,
            settleMs: args.settleMs,
            timeoutMs: args.timeoutMs,
            maxSnapshotMb: args.maxSnapshotMb,
            snapshotTimeoutMs: args.snapshotTimeoutMs,
            minCountDelta,
            maxCandidates: args.maxCandidates,
            keepSnapshots: args.keepSnapshots,
            ...(args.snapshotDir === undefined ? {} : { snapshotDir: args.snapshotDir }),
            ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
            ...(ctx.onCancel === undefined ? {} : { onCancel: ctx.onCancel }),
            clearSnapshots: () => ctx.snapshots.clear(managed.id),
            now: ctx.now,
            onAbandonedCapture: (capture, workDir) => {
              const tracked: Promise<void> = capture
                .then(
                  () => undefined,
                  () => undefined,
                )
                .finally(async () => {
                  await cleanupSnapshotDir(workDir)
                  if (inFlightCaptures.get(managed.id) === tracked) {
                    inFlightCaptures.delete(managed.id)
                  }
                })
              inFlightCaptures.set(managed.id, tracked)
            },
          })
        })
        return makeSuccess(report as unknown as Record<string, unknown>, sessionMeta)
      } catch (err) {
        if (
          err instanceof InFlightCaptureError ||
          (err instanceof StagewrightError &&
            err.details?.['reason'] === 'HEAP_CAPTURE_IN_PROGRESS')
        ) {
          return makePluginError('budget.CAPTURE_IN_PROGRESS', {
            ...sessionMeta,
            message: 'A previous heap snapshot capture on this session is still finishing.',
          })
        }
        if (err instanceof LeakCheckSnapshotInvalidError) {
          return makePluginError('budget.SNAPSHOT_INVALID', {
            ...sessionMeta,
            message: err.message,
          })
        }
        throw err
      }
    },
  })

  return {
    name: BUDGET_NAMESPACE,
    version: BUDGET_PLUGIN_VERSION,
    coreVersionRange: '*',
    configSchema,
    introspection: BUDGET_INTROSPECTION,
    errorCodes: {
      EVAL_REQUIRED: {
        http: 403,
        retryable: false,
        hint: 'Runtime budget metrics run in the main process; start the server with --allow-eval=main (or bare --allow-eval to include the IPC probe and startup timing).',
      },
      MAIN_EVAL_UNSUPPORTED: {
        http: 409,
        retryable: false,
        hint: 'This transport has no main-process eval (CDP attach, or a packaged launch); launch with a main entry or inject to measure runtime metrics.',
      },
      HEAP_SNAPSHOT_UNSUPPORTED: {
        http: 409,
        retryable: false,
        hint: 'This transport cannot capture heap snapshots for the requested target (CDP supports renderer only; Injector supports main only).',
      },
      SNAPSHOT_INVALID: {
        http: 500,
        retryable: false,
        hint: 'The captured .heapsnapshot file was truncated or invalid JSON; retry or raise snapshotTimeoutMs.',
      },
      CAPTURE_IN_PROGRESS: {
        http: 409,
        retryable: true,
        hint: 'A previous heap snapshot capture on this session is still finishing after a timeout; wait briefly and retry.',
      },
      NO_BUDGET: {
        http: 400,
        retryable: false,
        hint: 'Pass budgetPath, or set pluginConfigs.budget.budgetFile to the absolute path of the budget JSON.',
      },
      BUDGET_NOT_FOUND: {
        http: 404,
        retryable: false,
        hint: 'No readable file at budgetPath; pass the absolute path of the budget JSON.',
      },
      BUDGET_INVALID: {
        http: 400,
        retryable: false,
        hint: 'The budget file is not valid JSON or has an unknown or mistyped key; the message names it.',
      },
    },
    tools: [startTool, measureTool, checkTool, memoryLeakCheckTool],
    setup: (raw, context) => {
      config.set(raw as BudgetConfig)
      sessionCleanup.setup(context)
    },
    teardown: async () => {
      sessionCleanup.teardown()
    },
  }
}

/** Load with `--plugin budget` or `createServer({ plugins: [budgetPlugin] })`. */
export const budgetPlugin: StagewrightPlugin = {
  name: BUDGET_NAMESPACE,
  version: BUDGET_PLUGIN_VERSION,
  coreVersionRange: '*',
  get tools() {
    return createBudgetPlugin().tools ?? []
  },
  get errorCodes() {
    return createBudgetPlugin().errorCodes ?? {}
  },
  get configSchema() {
    return configSchema
  },
  introspection: BUDGET_INTROSPECTION,
  createInstance: createBudgetPlugin,
}
