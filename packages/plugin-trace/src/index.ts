/**
 * `@electron-stagewright/plugin-trace` — record a driving session to a portable artifact and
 * report where the token budget went (ADR-009, built on the ADR-004 plugin contract).
 *
 * The plugin subscribes to the dispatcher's dispatch-observer seam (via
 * `ToolContext.addDispatchObserver`) between `trace_start` and `trace_stop`, capturing each
 * tool call's input, output envelope, timing, and token estimate into a JSONL artifact. It is
 * the first session-observing plugin: it adds tools AND watches the whole run, without the core
 * depending on it.
 *
 * Tools (namespaced by the loader): `trace_start`, `trace_stop`, `trace_status` (includes
 * live/artifact budget and optional token summary), `trace_replay`, `trace_view` (render a trace
 * to a self-contained HTML report), and `trace_promote` (turn a diagnostic trace into a reviewable
 * replay specification).
 *
 * PRIVACY: a trace captures tool inputs/outputs, which may include typed text or eval payloads.
 * It is opt-in (only records between start/stop) and writes to an operator-chosen path — the
 * same trust model as screenshots and console logs. The `redact` config drops named arg fields.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  VERSION,
  defineTool,
  makeError,
  makePluginError,
  makeSuccess,
  readPackageVersion,
  withProgressPhases,
  type AnyToolDefinition,
  type StagewrightPlugin,
  type ToolResult,
} from '@electron-stagewright/core'
import {
  artifactOutputFields,
  assertPathsWithinAppRoot,
  createPluginConfigState,
} from '@electron-stagewright/core/plugin-sdk'
import { z } from 'zod'

import { renderPlaywrightSpec } from './codegen.js'
import { writeFileSafely } from './safe-write.js'

import {
  Recorder,
  readTrace,
  summarizeTrace,
  DEFAULT_WARN_THRESHOLD,
  traceBudgetStatus,
  traceOverflowed,
  type BudgetStatus,
  type ParsedTrace,
} from './recorder.js'
import { replayTrace } from './replay.js'
import {
  ReplayParameterError,
  promoteTraceWithParameters,
  replayParameterSchema,
  serializeReplaySpec,
  type PromoteTraceOptions,
} from './spec.js'
import { renderTraceHtml } from './viewer.js'

/**
 * The in-flight recording: its recorder plus the unsubscribe handles for the dispatch-observer
 * (always) and the budget-enforcement guard (only when started with `enforce` + a budget). Both
 * are released on `trace_stop` / teardown.
 */
interface ActiveRecording {
  readonly recorder: Recorder
  readonly unsubscribe: () => void
  readonly unguard?: () => void
}

/** Plugin namespace — must match {@link tracePlugin.name}; the loader prefixes its tools with it. */
const TRACE_NAMESPACE = 'trace'
/** Plugin package version advertised by `electron_plugins`; read from package.json so it cannot drift. */
const TRACE_PLUGIN_VERSION = readPackageVersion(import.meta.url)
const TRACE_INTROSPECTION = {
  config: {
    // The configured artifact directory can disclose a local username or filesystem layout; omit it.
    safeFields: [
      'maxRecords',
      'redact',
      'redactSecureDefaults',
      'budgetTokens',
      'enforceBudget',
      'warnThreshold',
      'fsync',
    ],
  },
} as const

const configSchema = z.object({
  dir: z
    .string()
    .optional()
    .describe('Default directory for trace artifacts when trace_start gets no path/dir.'),
  maxRecords: z
    .number()
    .int()
    .positive()
    .default(10000)
    .describe('Max tool-call records written per trace; later calls are dropped (overflowed).'),
  redact: z
    .array(z.string())
    .default([])
    .describe(
      'Extra property names to redact (case-insensitive, replaced with "[redacted]") in args and results before recording.',
    ),
  redactSecureDefaults: z
    .boolean()
    .default(true)
    .describe(
      'Redact common secret fields (password, token, secret, authorization, cookie, set-cookie, api_key, apikey, access_token, refresh_token) in args and results by default; set false to record them verbatim.',
    ),
  budgetTokens: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Default estimated-token budget for a recording when trace_start gets no budgetTokens.',
    ),
  enforceBudget: z
    .boolean()
    .default(false)
    .describe(
      'When true, recordings with a budget block over-budget tool calls (trace.BUDGET_EXCEEDED).',
    ),
  warnThreshold: z
    .number()
    .gt(0)
    .lte(1)
    .default(DEFAULT_WARN_THRESHOLD)
    .describe(
      'Fraction of the budget (0 < warnThreshold <= 1) at which near_budget trips. Default 0.8.',
    ),
  fsync: z
    .boolean()
    .default(false)
    .describe('Sync the partial trace artifact before its final atomic rename. Default false.'),
})

/** Resolved plugin configuration — the validated output of {@link configSchema}. */
type TraceConfig = z.infer<typeof configSchema>

/** Defaults used until `setup` runs (mirror the schema defaults). */
const DEFAULT_CONFIG: TraceConfig = {
  maxRecords: 10000,
  redact: [],
  redactSecureDefaults: true,
  enforceBudget: false,
  warnThreshold: DEFAULT_WARN_THRESHOLD,
  fsync: false,
}

/** Build a fresh trace plugin whose recording and configuration belong to one server instance. */
export function createTracePlugin(): StagewrightPlugin {
  const config = createPluginConfigState(DEFAULT_CONFIG)
  let active: ActiveRecording | undefined

  /** The envelope meta a plugin tool threads into `makeSuccess` / `makePluginError`. */
  interface PluginMeta {
    readonly startedAt: number
    readonly now: () => number
  }

  /**
   * Read a trace artifact at `target`, or return the appropriate plugin-error envelope so a bad path
   * is classified identically wherever it is loaded: a missing file → `trace.ARTIFACT_NOT_FOUND`,
   * any other read/parse failure (e.g. malformed JSONL) → `trace.ARTIFACT_INVALID`. Shared by
   * `trace_status` and `trace_replay`.
   */
  async function loadTrace(
    target: string,
    meta: PluginMeta,
  ): Promise<{ readonly parsed: ParsedTrace } | { readonly error: ToolResult }> {
    try {
      return { parsed: await readTrace(target) }
    } catch (err) {
      const missing =
        err !== null &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { readonly code?: unknown }).code === 'ENOENT'
      if (missing) {
        return {
          error: makePluginError('trace.ARTIFACT_NOT_FOUND', {
            ...meta,
            message: `No trace artifact at ${target}.`,
            details: { path: target },
          }),
        }
      }
      return {
        error: makePluginError('trace.ARTIFACT_INVALID', {
          ...meta,
          message: `Trace artifact at ${target} is not valid JSONL.`,
          details: { path: target },
        }),
      }
    }
  }

  /**
   * Derive budget status from either supported written artifact format, or `undefined` when it
   * carries no budget. v2 obtains its exact spent from the completion footer.
   */
  function artifactBudgetStatus(parsed: ParsedTrace): BudgetStatus | undefined {
    return traceBudgetStatus(parsed)
  }

  const startTool: AnyToolDefinition = defineTool({
    name: 'start',
    title: 'Start a trace recording',
    description: [
      'Begin recording every subsequent tool call (input, output, timing, token estimate) to a',
      'streaming JSONL artifact until trace_stop. Calls are written to path.partial; trace_stop',
      'adds a completion footer and atomically publishes path. Optional path (exact file) or dir',
      '(generated filename);',
      'defaults to the configured dir, else --app-root when set, else the OS temp dir. The trace plugin’s own tools are not',
      'recorded. Set budgetTokens to track an estimated-token budget (reported by trace_status);',
      'set enforce:true to additionally BLOCK over-budget tool calls',
      'with trace.BUDGET_EXCEEDED. Returns: { ok, recording, path, budget? }. Errors:',
      'trace.ALREADY_RECORDING (a trace is already active; call trace_stop first; not retryable),',
      'BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      path: z.string().optional().describe('Exact output file path (takes precedence over dir).'),
      dir: z.string().optional().describe('Output directory; the filename is generated.'),
      budgetTokens: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Estimated-token budget for this recording. Overrides the configured default.'),
      enforce: z
        .boolean()
        .optional()
        .describe('Block over-budget calls with trace.BUDGET_EXCEEDED (requires budgetTokens).'),
      warnThreshold: z
        .number()
        .gt(0)
        .lte(1)
        .optional()
        .describe(
          'Fraction of the budget (0 < warnThreshold <= 1) at which near_budget trips. Default 0.8.',
        ),
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      if (active !== undefined) {
        return makePluginError('trace.ALREADY_RECORDING', {
          ...meta,
          message: `Already recording to ${active.recorder.path}; call trace_stop first.`,
        })
      }
      const baseDir = args.dir ?? config.current.dir ?? ctx.appRoot ?? tmpdir()
      const outPath = path.resolve(args.path ?? path.join(baseDir, `trace-${randomUUID()}.jsonl`))
      assertPathsWithinAppRoot(ctx.appRoot, [
        ...(args.dir !== undefined ? [args.dir, path.resolve(args.dir)] : []),
        ...(args.path !== undefined ? [args.path] : [baseDir]),
        outPath,
        `${outPath}.partial`,
      ])
      const budget = args.budgetTokens ?? config.current.budgetTokens
      const warnThreshold = args.warnThreshold ?? config.current.warnThreshold
      const recorder = new Recorder({
        path: outPath,
        maxRecords: config.current.maxRecords,
        redact: config.current.redact,
        redactSecureDefaults: config.current.redactSecureDefaults,
        coreVersion: VERSION,
        startedAt: ctx.now(),
        fsync: config.current.fsync,
        ...(ctx.appRoot !== undefined ? { appRoot: ctx.appRoot, confinedRoot: ctx.appRoot } : {}),
        ...(ctx.artifacts === undefined ? {} : { captureBytes: ctx.artifacts.maxArtifactBytes }),
        ...(budget !== undefined ? { budget, warnThreshold } : {}),
      })
      try {
        await recorder.start()
      } catch (err) {
        return makePluginError('trace.ARTIFACT_WRITE_FAILED', {
          ...meta,
          message: `Could not create trace artifact at ${outPath}.`,
          details: {
            path: outPath,
            cause: err instanceof Error ? err.message : String(err),
          },
        })
      }
      const unsubscribe = ctx.addDispatchObserver((rec) => {
        // Skip the trace plugin's own tools (it observes its own trace_start/stop calls too) so
        // the artifact records the app session, not itself.
        if (rec.tool.startsWith(`${TRACE_NAMESPACE}_`)) return
        recorder.record(rec)
      })
      // Enforcement (opt-in): once over budget, veto further non-trace dispatches. Skipping trace_*
      // is essential — otherwise an over-budget agent could never call trace_stop to recover.
      const enforce = (args.enforce ?? config.current.enforceBudget) && budget !== undefined
      const unguard = enforce
        ? ctx.addDispatchGuard((call) => {
            if (call.tool.startsWith(`${TRACE_NAMESPACE}_`)) return null
            const status = recorder.budgetStatus()
            if (status === undefined || !status.over_budget) return null
            return makePluginError('trace.BUDGET_EXCEEDED', {
              startedAt: call.startedAt,
              now: call.now,
              message: `Token budget exceeded: spent ${status.spent} of ${status.budget_tokens}. Stop the trace or narrow the remaining work.`,
              details: { ...status },
              next_actions: [
                'trace_stop() to end the recording',
                'reduce the remaining work, or start the next trace with a higher budgetTokens',
              ],
            })
          })
        : undefined
      active = { recorder, unsubscribe, ...(unguard !== undefined ? { unguard } : {}) }
      const budgetStatus = recorder.budgetStatus()
      return makeSuccess(
        {
          recording: true,
          path: outPath,
          ...(budgetStatus !== undefined ? { budget: budgetStatus } : {}),
        },
        meta,
      )
    },
  })

  const stopTool: AnyToolDefinition = defineTool({
    name: 'stop',
    title: 'Stop the trace recording',
    description: [
      'Stop the active recording, flush its JSONL artifact, add a completion footer, atomically',
      'publish the final path, and return a summary.',
      'Includes expiring artifact metadata and an MCP resource_link when portable size limits allow.',
      'Returns: { ok, path, records, total_estimated_tokens, overflowed, budget? }. Errors:',
      'trace.NOT_RECORDING (no active trace; call trace_start first; not retryable),',
      'trace.ARTIFACT_WRITE_FAILED (artifact could not be written; fix path/permissions and retry).',
    ].join(' '),
    inputSchema: z.object({}),
    outputSchema: z.object({
      path: z.string(),
      records: z.number().int().nonnegative(),
      total_estimated_tokens: z.number().nonnegative(),
      overflowed: z.boolean(),
      budget: z
        .object({
          budget_tokens: z.number(),
          spent: z.number(),
          remaining: z.number(),
          over_budget: z.boolean(),
          near_budget: z.boolean(),
          warn_threshold: z.number(),
        })
        .optional(),
      ...artifactOutputFields,
    }),
    operationType: 'command',
    handler: async (_args, ctx) =>
      withProgressPhases({ reporter: ctx.progress }, async (phase) => {
        const meta = { startedAt: ctx.startedAt, now: ctx.now }
        if (active === undefined) {
          return makePluginError('trace.NOT_RECORDING', {
            ...meta,
            message: 'No active trace; call trace_start first.',
          })
        }
        const current = active
        let summary
        try {
          phase('Flushing trace records')
          summary = await current.recorder.stop()
        } catch (err) {
          const cause = err instanceof Error ? err.message : String(err)
          if (current.recorder.unrecoverable) {
            active = undefined
            current.unsubscribe()
            current.unguard?.()
            return makePluginError('trace.ARTIFACT_WRITE_FAILED', {
              ...meta,
              message: `Could not finalize trace artifact at ${current.recorder.path}; the recording has ended.`,
              hint: 'The active trace recording ended because its partial artifact became unavailable; start a new trace with trace_start.',
              next_actions: ['trace_start() to start a new trace recording'],
              details: {
                path: current.recorder.path,
                partial_path: current.recorder.partialPath,
                recording_ended: true,
                cause,
              },
            })
          }
          return makePluginError('trace.ARTIFACT_WRITE_FAILED', {
            ...meta,
            message: `Could not write trace artifact at ${current.recorder.path}.`,
            details: {
              path: current.recorder.path,
              cause,
            },
          })
        }
        active = undefined
        current.unsubscribe()
        current.unguard?.()
        const bytes = current.recorder.takeCapturedBytes()
        ctx.signal?.throwIfAborted()
        const publication =
          ctx.artifacts === undefined
            ? undefined
            : bytes === undefined
              ? { artifact_unavailable: 'too_large' as const }
              : ctx.artifacts.publish(bytes, 'application/x-ndjson', 'trace.jsonl')
        return makeSuccess({ ...summary, ...publication }, meta)
      }),
  })

  const statusTool: AnyToolDefinition = defineTool({
    name: 'status',
    title: 'Report trace status, budget, and token usage',
    description: [
      'Report live recording status, streamed record count, and token budget ({ ok, recording, path?,',
      'records?, overflowed?, budget? }). Pass includeTokens: true for per-tool and largest-response',
      'token breakdowns on the live trace or on a written artifact at `path`.',
      'Needs no app. Errors: trace.NOT_RECORDING (includeTokens: true with no active trace and no path),',
      'trace.ARTIFACT_NOT_FOUND, trace.ARTIFACT_INVALID, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      path: z
        .string()
        .trim()
        .min(1)
        .refine((value) => !value.includes('\0'), 'Path must not contain NUL bytes')
        .optional()
        .describe('Path to a written trace artifact. Omit for live recording status.'),
      includeTokens: z
        .boolean()
        .optional()
        .describe('Include per-tool and largest-response token breakdown. Default false.'),
    }),
    operationType: 'query',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      ctx.signal?.throwIfAborted()
      if (args.path !== undefined) {
        const target = path.resolve(args.path)
        assertPathsWithinAppRoot(ctx.appRoot, [args.path, target])
        if (active !== undefined && target === path.resolve(active.recorder.path)) {
          const budget = active.recorder.budgetStatus()
          return makeSuccess(
            args.includeTokens === true
              ? {
                  recording: true,
                  path: active.recorder.path,
                  records: active.recorder.count,
                  ...active.recorder.tokenReport(),
                }
              : {
                  recording: true,
                  path: active.recorder.path,
                  records: active.recorder.count,
                  overflowed: active.recorder.overflowed,
                  ...(budget !== undefined ? { budget } : {}),
                },
            meta,
          )
        }
        const loaded = await loadTrace(target, meta)
        if ('error' in loaded) return loaded.error
        const overflowed = traceOverflowed(loaded.parsed)
        const budget = artifactBudgetStatus(loaded.parsed)
        if (args.includeTokens === true) {
          return makeSuccess(
            {
              recording: active !== undefined,
              path: target,
              records: loaded.parsed.calls.length,
              ...summarizeTrace(loaded.parsed.calls, 10, overflowed, budget),
            },
            meta,
          )
        }
        return makeSuccess(
          {
            recording: active !== undefined,
            path: target,
            records: loaded.parsed.calls.length,
            overflowed,
            ...(budget !== undefined ? { budget } : {}),
          },
          meta,
        )
      }
      if (args.includeTokens === true) {
        if (active === undefined) {
          return makePluginError('trace.NOT_RECORDING', {
            ...meta,
            message: 'No active trace and no path given; start a trace or pass an artifact path.',
          })
        }
        return makeSuccess(
          {
            recording: true,
            path: active.recorder.path,
            records: active.recorder.count,
            ...active.recorder.tokenReport(),
          },
          meta,
        )
      }
      if (active === undefined) return makeSuccess({ recording: false }, meta)
      const budget = active.recorder.budgetStatus()
      return makeSuccess(
        {
          recording: true,
          path: active.recorder.path,
          records: active.recorder.count,
          overflowed: active.recorder.overflowed,
          ...(budget !== undefined ? { budget } : {}),
        },
        meta,
      )
    },
  })

  const replayTool: AnyToolDefinition = defineTool({
    name: 'replay',
    title: 'Replay a recorded trace',
    description: [
      'Re-run the tool calls a written trace artifact recorded, in order, against the current server,',
      'and report which steps reproduce. Session ids are remapped automatically (the replayed launch',
      'creates a fresh session; later calls are rewritten to it). A call "diverged" when its ok/code',
      'differs from the recording; diverged calls carry a bounded field-level diff. Options: dryRun',
      '(re-validate against current schemas WITHOUT launching — detects a tool whose signature',
      'changed), stopOnError, include/exclude (tool-name filters), maxCalls. Note: a trace recorded',
      'with redaction cannot be faithfully replayed — redacted arg values diverge (recorded ok →',
      'replayed BAD_ARGUMENT); re-record without redaction to replay. Returns: { ok, path, replayed,',
      'matched, diverged, skipped, dry_run, calls }. Errors: trace.ARTIFACT_NOT_FOUND (no artifact at',
      'path), trace.ARTIFACT_INVALID (bad JSONL), BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      path: z.string().describe('Path to a written trace artifact (JSONL) to replay.'),
      dryRun: z
        .boolean()
        .optional()
        .describe(
          'Re-validate each call against current schemas without dispatching (schema drift).',
        ),
      stopOnError: z
        .boolean()
        .optional()
        .describe('Halt after the first diverging call; remaining calls are reported skipped.'),
      include: z
        .array(z.string())
        .optional()
        .describe('Only replay calls whose tool is in this list.'),
      exclude: z.array(z.string()).optional().describe('Skip calls whose tool is in this list.'),
      maxCalls: z.number().int().positive().optional().describe('Replay at most this many calls.'),
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const target = path.resolve(args.path)
      assertPathsWithinAppRoot(ctx.appRoot, [args.path, target])
      return withProgressPhases({ reporter: ctx.progress }, async (phase) => {
        phase('Loading trace artifact')
        const loaded = await loadTrace(target, meta)
        if ('error' in loaded) return loaded.error
        phase(args.dryRun === true ? 'Validating trace calls' : 'Replaying trace calls')
        const report = await replayTrace(
          loaded.parsed.calls,
          { dispatch: ctx.dispatch, validate: ctx.validate },
          {
            ...(args.dryRun !== undefined ? { dryRun: args.dryRun } : {}),
            ...(args.stopOnError !== undefined ? { stopOnError: args.stopOnError } : {}),
            ...(args.include !== undefined ? { include: args.include } : {}),
            ...(args.exclude !== undefined ? { exclude: args.exclude } : {}),
            ...(args.maxCalls !== undefined ? { maxCalls: args.maxCalls } : {}),
            // Never re-dispatch the trace plugin's own tools (defensive: the recorder already excludes
            // them, so a well-formed artifact has none — this guards hand-made / foreign artifacts).
            skipTool: (tool) => tool.startsWith(`${TRACE_NAMESPACE}_`),
            onCall: ({ index, total }) => {
              phase(
                `${args.dryRun === true ? 'Validating' : 'Replaying'} trace call ${index + 1} of ${total}`,
              )
            },
          },
        )
        return makeSuccess({ path: target, ...report }, meta)
      })
    },
  })

  const viewTool: AnyToolDefinition = defineTool({
    name: 'view',
    title: 'Render a trace to an HTML report',
    description: [
      'Render a written trace artifact to a single self-contained HTML report (inline CSS/JS, no',
      'external assets) that opens in any browser offline. Shows a summary (calls, ok/error counts,',
      'total estimated tokens, a budget bar when the trace carries a budget), the largest-response and',
      'per-tool token tables, and an expandable timeline of every call with its args and result. With',
      'no out path the report is written next to the trace with a .html extension. Returns: { ok,',
      'path, source, calls, bytes } where path is the written HTML file.',
      'Portable results also include expiring artifact metadata and an MCP resource_link.',
      'Errors: trace.ARTIFACT_NOT_FOUND',
      '(no artifact at path), trace.ARTIFACT_INVALID (bad JSONL), trace.ARTIFACT_WRITE_FAILED (the report',
      'could not be written), BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      path: z.string().describe('Path to a written trace artifact (JSONL) to render.'),
      out: z
        .string()
        .optional()
        .describe(
          'Output path for the HTML report. Defaults to the trace path with a .html extension.',
        ),
    }),
    outputSchema: z.object({
      path: z.string(),
      source: z.string(),
      calls: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
      ...artifactOutputFields,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const target = path.resolve(args.path)
      // Default the report path next to the trace: swap a trailing `.jsonl` (the canonical artifact
      // extension) for `.html`, otherwise just append `.html`. Done by suffix rather than
      // path.parse so a multi-dot name (e.g. trace.2026.tar) is not silently mis-stripped.
      const out =
        args.out !== undefined
          ? path.resolve(args.out)
          : target.endsWith('.jsonl')
            ? `${target.slice(0, -'.jsonl'.length)}.html`
            : `${target}.html`
      assertPathsWithinAppRoot(ctx.appRoot, [
        args.path,
        target,
        ...(args.out !== undefined ? [args.out] : []),
        out,
      ])
      const loaded = await loadTrace(target, meta)
      if ('error' in loaded) return loaded.error
      ctx.signal?.throwIfAborted()
      const html = renderTraceHtml(loaded.parsed, { generatedAt: ctx.now() })
      try {
        await writeFileSafely(
          out,
          html,
          ctx.appRoot !== undefined ? { confinedRoot: ctx.appRoot } : undefined,
        )
      } catch (err) {
        return makePluginError('trace.ARTIFACT_WRITE_FAILED', {
          ...meta,
          message: `Could not write the HTML report to ${out}: ${err instanceof Error ? err.message : String(err)}.`,
          details: { path: out },
        })
      }
      ctx.signal?.throwIfAborted()
      return makeSuccess(
        {
          path: out,
          source: target,
          calls: loaded.parsed.calls.length,
          bytes: Buffer.byteLength(html, 'utf8'),
          ...ctx.artifacts?.publish(Buffer.from(html), 'text/html', 'trace.html'),
        },
        meta,
      )
    },
  })

  const promoteTool: AnyToolDefinition = defineTool({
    name: 'promote',
    title: 'Promote a trace to a replay spec or Playwright test',
    description: [
      'Convert a JSONL trace into a stagewright-replay spec (format: "replay", default) or a',
      'runnable @playwright/test Electron spec (format: "playwright"). Keeps tool args and ok',
      'checkpoints, normalizes session ids, applies args.* redactions before writing, and supports',
      'v2 parameters. Returns: { ok, path, source, steps, format?, translated_steps?, partial_steps?,',
      'commented_steps?, unsupported_tools?, parameters? } plus artifact metadata/resource_link.',
      'Errors: trace.ARTIFACT_NOT_FOUND, trace.ARTIFACT_INVALID, trace.ARTIFACT_WRITE_FAILED, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: z.object({
      path: z.string().describe('Source trace artifact (JSONL).'),
      out: z
        .string()
        .optional()
        .describe(
          'Output path. Defaults beside the trace with .replay.json (or .spec.ts for playwright).',
        ),
      format: z
        .enum(['replay', 'playwright'])
        .optional()
        .describe('Output format: "replay" (default) or "playwright" (@playwright/test .spec.ts).'),
      redactions: z
        .array(z.string())
        .optional()
        .describe(
          'Fields to redact before writing, such as args.password or args.headers.authorization.',
        ),
      include: z
        .array(z.string())
        .optional()
        .describe(
          'Promote calls whose tool is in this list, plus required earlier session creators.',
        ),
      exclude: z
        .array(z.string())
        .optional()
        .describe('Skip matching calls unless one is required to create a selected session.'),
      parameters: z
        .record(
          z.string(),
          z.object({ value: z.union([z.string(), z.number(), z.boolean()]) }).catchall(z.unknown()),
        )
        .optional()
        .describe(
          'Parameters to declare, e.g. { "language": { "type": "string", "enum": ["en","es"],' +
            ' "value": "es" } }: the recorded value plus type, description, sensitive, enum,' +
            ' pattern, minLength/maxLength or minimum/maximum.',
        ),
    }),
    outputSchema: z.object({
      path: z.string(),
      source: z.string(),
      steps: z.number().int().nonnegative(),
      format: z.enum(['replay', 'playwright']).optional(),
      translated_steps: z.number().int().nonnegative().optional(),
      partial_steps: z.number().int().nonnegative().optional(),
      commented_steps: z.number().int().nonnegative().optional(),
      unsupported_tools: z.array(z.string()).optional(),
      parameters: z.record(z.string(), z.number().int().nonnegative()).optional(),
      ...artifactOutputFields,
    }),
    operationType: 'command',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      const target = path.resolve(args.path)
      const format = args.format ?? 'replay'
      const defaultExt = format === 'playwright' ? '.spec.ts' : '.replay.json'
      const out =
        args.out !== undefined
          ? path.resolve(args.out)
          : target.endsWith('.jsonl')
            ? `${target.slice(0, -'.jsonl'.length)}${defaultExt}`
            : `${target}${defaultExt}`
      assertPathsWithinAppRoot(ctx.appRoot, [
        args.path,
        target,
        ...(args.out !== undefined ? [args.out] : []),
        out,
      ])
      const loaded = await loadTrace(target, meta)
      if ('error' in loaded) return loaded.error
      const parameters: Record<string, NonNullable<PromoteTraceOptions['parameters']>[string]> = {}
      for (const [name, { value, ...rest }] of Object.entries(args.parameters ?? {})) {
        const definition = replayParameterSchema.safeParse(rest)
        if (!definition.success) {
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message: `Parameter "${name}": ${definition.error.issues[0]?.message ?? 'invalid definition'}.`,
          })
        }
        parameters[name] = { definition: definition.data, value }
      }
      let promoted: ReturnType<typeof promoteTraceWithParameters>
      try {
        promoted = promoteTraceWithParameters(loaded.parsed.calls, {
          ...(args.redactions !== undefined ? { redactions: args.redactions } : {}),
          ...(args.include !== undefined ? { include: args.include } : {}),
          ...(args.exclude !== undefined ? { exclude: args.exclude } : {}),
          ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
        })
      } catch (err) {
        if (!(err instanceof ReplayParameterError)) throw err
        return makeError('BAD_ARGUMENT', { ...meta, message: err.message })
      }
      const spec = promoted.spec
      ctx.signal?.throwIfAborted()
      const playwrightResult =
        format === 'playwright'
          ? renderPlaywrightSpec(spec, {
              testName: path.basename(target).replace(/\.jsonl$/i, ''),
            })
          : undefined
      const serialized =
        playwrightResult !== undefined ? playwrightResult.code : serializeReplaySpec(spec)
      const mimeType = format === 'playwright' ? 'text/typescript' : 'application/json'
      const artifactName = format === 'playwright' ? 'trace.spec.ts' : 'replay.json'
      try {
        await writeFileSafely(
          out,
          serialized,
          ctx.appRoot !== undefined ? { confinedRoot: ctx.appRoot } : undefined,
        )
      } catch (err) {
        return makePluginError('trace.ARTIFACT_WRITE_FAILED', {
          ...meta,
          message: `Could not write the ${format === 'playwright' ? 'Playwright spec' : 'replay specification'} to ${out}: ${err instanceof Error ? err.message : String(err)}.`,
          details: { path: out },
        })
      }
      ctx.signal?.throwIfAborted()
      return makeSuccess(
        {
          path: out,
          source: target,
          steps: spec.steps.length,
          ...(playwrightResult !== undefined
            ? {
                format: 'playwright' as const,
                translated_steps: playwrightResult.translatedSteps,
                partial_steps: playwrightResult.partialSteps,
                commented_steps: playwrightResult.commentedSteps,
                unsupported_tools: [...playwrightResult.unsupportedTools],
              }
            : {}),
          ...(Object.keys(parameters).length > 0 ? { parameters: promoted.replaced } : {}),
          ...ctx.artifacts?.publish(Buffer.from(serialized), mimeType, artifactName),
        },
        meta,
      )
    },
  })

  /**
   * The trace plugin. Load with `--plugin @electron-stagewright/plugin-trace` or
   * `createServer({ plugins: [tracePlugin] })`. Configure via `pluginConfigs.trace`
   * (`{ dir?, maxRecords?, redact?, budgetTokens?, enforceBudget?, warnThreshold?, fsync? }`).
   */
  return {
    name: TRACE_NAMESPACE,
    version: TRACE_PLUGIN_VERSION,
    coreVersionRange: '*',
    configSchema,
    introspection: TRACE_INTROSPECTION,
    errorCodes: {
      ALREADY_RECORDING: {
        http: 409,
        retryable: false,
        hint: 'A trace is already recording; call trace_stop first.',
      },
      NOT_RECORDING: {
        http: 409,
        retryable: false,
        hint: 'No active trace; call trace_start first.',
      },
      ARTIFACT_NOT_FOUND: {
        http: 404,
        retryable: false,
        hint: 'No trace artifact at the given path.',
      },
      ARTIFACT_INVALID: {
        http: 400,
        retryable: false,
        hint: 'The trace artifact is not valid JSONL.',
      },
      ARTIFACT_WRITE_FAILED: {
        http: 500,
        retryable: true,
        hint: 'The trace artifact could not be written; check the path and permissions, then retry the trace operation.',
      },
      BUDGET_EXCEEDED: {
        http: 429,
        retryable: false,
        hint: 'The recording’s token budget is exhausted; call trace_stop or start a new trace with a higher budgetTokens.',
      },
    },
    tools: [startTool, stopTool, statusTool, replayTool, viewTool, promoteTool],
    setup: (raw) => {
      config.set(raw as TraceConfig)
    },
    teardown: async () => {
      if (active !== undefined) {
        const current = active
        active = undefined
        current.unsubscribe()
        current.unguard?.()
        await current.recorder.stop().catch(() => undefined)
      }
      // Reset config so a later load in the same process never inherits a prior run's config.
      config.reset()
    },
  }
}

/** API 1.1 descriptor; the loader creates a fresh plugin instance for every server. */
export const tracePlugin: StagewrightPlugin = {
  name: TRACE_NAMESPACE,
  version: TRACE_PLUGIN_VERSION,
  coreVersionRange: '*',
  get tools() {
    return createTracePlugin().tools ?? []
  },
  get errorCodes() {
    return createTracePlugin().errorCodes ?? {}
  },
  get configSchema() {
    return configSchema
  },
  introspection: TRACE_INTROSPECTION,
  createInstance: createTracePlugin,
}

export default tracePlugin

export {
  LEGACY_TRACE_FORMAT_VERSION,
  Recorder,
  TRACE_FORMAT_VERSION,
  readTrace,
  readTraceV1,
  readTraceV2,
  summarizeTrace,
  budgetStatusOf,
  DEFAULT_WARN_THRESHOLD,
  traceBudgetStatus,
  traceOverflowed,
} from './recorder.js'
export type {
  TraceRecord,
  TraceMetaRecord,
  TraceHeaderRecord,
  TraceFooterRecord,
  TraceCallRecord,
  TraceSummary,
  TokensReport,
  ParsedTrace,
  BudgetStatus,
} from './recorder.js'
export { replayTrace } from './replay.js'
export type {
  ReplayOptions,
  ReplayDeps,
  ReplayReport,
  ReplayCallOutcome,
  ResultDiff,
} from './replay.js'
export {
  promoteTrace,
  replaySpec,
  parseReplaySpec,
  serializeReplaySpec,
  REPLAY_SPEC_FORMAT,
  REPLAY_SPEC_VERSION,
} from './spec.js'
export type {
  ReplayNormalizer,
  ReplayMatcher,
  ReplayStep,
  ReplaySpec,
  PromoteTraceOptions,
  ReplaySpecDeps,
  ReplaySpecOptions,
  ReplaySpecOutcome,
  ReplaySpecReport,
} from './spec.js'
export { renderTraceHtml, escapeHtml } from './viewer.js'
export type { RenderOptions } from './viewer.js'
export { renderPlaywrightSpec, emitPlaywrightSpec } from './codegen.js'
export type { PlaywrightCodegenOptions, PlaywrightCodegenResult } from './codegen.js'
