/**
 * `@electron-stagewright/plugin-production` — validate packaged macOS, Windows, and Linux release
 * artifacts and inspect live Electron `webPreferences` security posture.
 *
 * `production_validate` returns check verdicts as `ok: true` with `passed: boolean` (only bad
 * inputs are tool errors). `production_expect_secure_webpreferences` follows the `expect_*`
 * assertion contract and returns `ok: false` (`production.INSECURE_WEBPREFERENCES`) when a window
 * fails.
 *
 * @module
 */

import {
  StagewrightError,
  defineTool,
  makeError,
  makePluginError,
  makeSuccess,
  readPackageVersion,
  withProgressPhases,
  type AnyToolDefinition,
  type StagewrightPlugin,
} from '@electron-stagewright/core'
import {
  createPluginConfigState,
  requireTransportCapability,
  sessionIdField,
} from '@electron-stagewright/core/plugin-sdk'
import { z } from 'zod'

import { CHECK_IDS } from './checks.js'
import {
  ProductionValidationError,
  validateProductionApp,
  type ProductionValidationReport,
} from './validate.js'
import {
  INSPECT_WEBPREFERENCES_BODY,
  clipErrorMessage,
  evaluateWebPreferencesInspection,
  parseRawWebPreferencesInspection,
} from './webpreferences.js'

/** Plugin namespace — must match {@link productionPlugin.name}; the loader prefixes its tools. */
const PRODUCTION_NAMESPACE = 'production'
/** Plugin package version advertised by `electron_plugins`; read from package.json so it cannot drift. */
const PRODUCTION_PLUGIN_VERSION = readPackageVersion(import.meta.url)
const PRODUCTION_INTROSPECTION = {
  requirements: {
    evalTargets: ['main'],
    transportCapabilities: ['supportsMainEval'],
  },
  config: { safeFields: ['commandTimeoutMs'] },
} as const

const configSchema = z.object({
  commandTimeoutMs: z
    .number()
    .int()
    .positive()
    .default(10_000)
    .describe(
      'Timeout (ms) for each external validation command (macOS tools, Windows PowerShell, or the AppImage validator).',
    ),
})

/** Resolved plugin configuration — the validated output of {@link configSchema}. */
type ProductionConfig = z.infer<typeof configSchema>

/** Defaults used until `setup` runs (mirror the schema defaults). */
const DEFAULT_CONFIG: ProductionConfig = { commandTimeoutMs: 10_000 }

const expectSecureWebPreferencesSchema = z
  .object({
    ...sessionIdField,
    excludeWindowIds: z
      .array(z.number().int().positive())
      .max(50)
      .optional()
      .describe('Optional BrowserWindow ids to exclude from the check.'),
    allowWebSecurityFalse: z
      .boolean()
      .optional()
      .describe(
        'Allow webSecurity: false without failing (default false; not recommended). Still checks allowRunningInsecureContent, which Electron enables unless explicitly set to false.',
      ),
    allowWebviewTag: z
      .boolean()
      .optional()
      .describe('Allow webviewTag: true without failing (default false; prefer WebContentsView).'),
  })
  .strict()

// The factory owns this parsed configuration, so each server receives an independent value.
export function createProductionPlugin(): StagewrightPlugin {
  const config = createPluginConfigState(DEFAULT_CONFIG)

  const validateTool: AnyToolDefinition = defineTool({
    name: 'validate',
    title: 'Validate a packaged Electron artifact',
    description: [
      'Validate a packaged Electron release artifact and return structured results. Artifact-aware',
      'defaults run the macOS bundle, fuse security-posture, and signing checks for a .app,',
      'security-posture and windows-authenticode for a Windows .exe/.msi, or appimage-signature',
      'for a Linux .AppImage. A checks subset selects any check explicitly. Each result is pass,',
      'warn (advisory hardening gap, with next_actions), fail (verified bad, with next_actions), or',
      'unknown (missing tool, key, fuse wire, or platform).',
      'Returns: { ok, app_path, artifact_type, passed, summary: { pass, warn, fail, unknown }, checks },',
      'where passed is true when no check failed (warn and unknown do not fail it).',
      'Errors: ABSOLUTE_PATH_REQUIRED, production.APP_NOT_FOUND, production.NOT_A_BUNDLE,',
      'production.UNSUPPORTED_ARTIFACT. Needs no app session and no --allow-eval; inspects disk only.',
    ].join(' '),
    inputSchema: z.object({
      appPath: z
        .string()
        .min(1)
        .describe('Absolute path to a packaged macOS .app, Windows .exe/.msi, or Linux .AppImage.'),
      checks: z
        .array(z.enum(CHECK_IDS))
        .min(1)
        .optional()
        .describe('Subset of checks to run by id; omit to run the artifact-aware defaults.'),
    }),
    operationType: 'query',
    handler: async (args, ctx) =>
      withProgressPhases({ reporter: ctx.progress }, async (phase) => {
        const meta = { startedAt: ctx.startedAt, now: ctx.now }
        let report: ProductionValidationReport
        try {
          phase('Inspecting production artifact')
          report = await validateProductionApp(args.appPath, {
            ...(args.checks === undefined ? {} : { checks: args.checks }),
            commandTimeoutMs: config.current.commandTimeoutMs,
            onCheckStart: ({ index, total }) => {
              phase(`Running production check ${index + 1} of ${total}`)
            },
          })
        } catch (error) {
          if (!(error instanceof ProductionValidationError)) throw error
          const details = error.appPath === undefined ? {} : { app_path: error.appPath }
          if (error.code === 'ABSOLUTE_PATH_REQUIRED') {
            return makeError('ABSOLUTE_PATH_REQUIRED', {
              ...meta,
              message: error.message,
              details,
            })
          }
          if (error.code === 'APP_NOT_FOUND') {
            return makePluginError('production.APP_NOT_FOUND', {
              ...meta,
              message: error.message,
              details,
            })
          }
          if (error.code === 'NOT_A_BUNDLE') {
            return makePluginError('production.NOT_A_BUNDLE', {
              ...meta,
              message: error.message,
              details,
            })
          }
          if (error.code === 'UNSUPPORTED_ARTIFACT') {
            return makePluginError('production.UNSUPPORTED_ARTIFACT', {
              ...meta,
              message: error.message,
              details,
            })
          }
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message: error.message,
            details,
          })
        }

        return makeSuccess(
          {
            app_path: report.app_path,
            artifact_type: report.artifact_type,
            passed: report.passed,
            summary: report.summary,
            checks: report.checks,
          },
          meta,
        )
      }),
  })

  const expectSecureWebPreferencesTool: AnyToolDefinition = defineTool({
    name: 'expect_secure_webpreferences',
    title: 'Assert secure Electron webPreferences',
    description: [
      'Inspect effective webPreferences of open BrowserWindow and non-DevTools webContents in the',
      'running session (requires --allow-eval=main and supportsMainEval). Fails if any window has',
      'nodeIntegration: true, contextIsolation: false, sandbox: false, webSecurity: false (unless',
      'allowWebSecurityFalse is true), nodeIntegrationInWorker: true,',
      'nodeIntegrationInSubFrames: true, allowRunningInsecureContent: true,',
      'experimentalFeatures: true, webviewTag: true (unless allowWebviewTag is true),',
      'navigateOnDragDrop: true, or uninspectable webPreferences. The 4 core flags fail closed on',
      'null; omitted additional flags (such as navigateOnDragDrop on Electron 45) report null',
      'without failing.',
      'Returns: { ok, session_id, passed, checked_count, insecure_count, excluded_count,',
      'skipped_devtools, windows, findings }.',
      'Errors: production.INSECURE_WEBPREFERENCES (with per-window findings and next_actions),',
      'production.EVAL_REQUIRED, production.MAIN_EVAL_UNSUPPORTED, production.NO_WINDOWS,',
      'production.INSPECTION_FAILED, NOT_RUNNING, BAD_ARGUMENT.',
    ].join(' '),
    inputSchema: expectSecureWebPreferencesSchema,
    operationType: 'query',
    requiresEvalFlag: true,
    evalTarget: 'main',
    handler: async (args, ctx) => {
      const meta = { startedAt: ctx.startedAt, now: ctx.now }
      if (!ctx.allowEval) {
        return makePluginError('production.EVAL_REQUIRED', {
          ...meta,
          message:
            'Inspecting live Electron webPreferences runs main-process JS; start the server with --allow-eval=main (or bare --allow-eval) to enable it.',
        })
      }
      const managed = ctx.sessions.resolve(args.sessionId)
      const sessionMeta = { ...meta, session_id: managed.id }
      const capability = requireTransportCapability(
        managed.transport.capabilities,
        'supportsMainEval',
        () =>
          makePluginError('production.MAIN_EVAL_UNSUPPORTED', {
            ...sessionMeta,
            message:
              'This session transport cannot evaluate in the main process; use a Playwright launch or Node Inspector session to inspect live webPreferences.',
          }),
      )
      if (!capability.supported) return capability.fallback

      let raw: unknown
      try {
        raw = await managed.session.evaluate('main', INSPECT_WEBPREFERENCES_BODY)
      } catch (error) {
        if (error instanceof StagewrightError) throw error
        ctx.signal?.throwIfAborted()
        const rawMessage = error instanceof Error ? error.message : String(error)
        const message = clipErrorMessage(rawMessage.trim() || 'unknown evaluation error')
        return makePluginError('production.INSPECTION_FAILED', {
          ...sessionMeta,
          message: `Could not inspect main-process webPreferences: ${message}`,
        })
      }
      ctx.signal?.throwIfAborted()

      const parsed = parseRawWebPreferencesInspection(raw)
      if (parsed === undefined || !parsed.ok) {
        const detail = parsed !== undefined && !parsed.ok ? parsed.error?.trim() : undefined
        return makePluginError('production.INSPECTION_FAILED', {
          ...sessionMeta,
          message:
            detail && detail.length > 0
              ? clipErrorMessage(detail)
              : 'Main-process webPreferences inspection returned an unexpected payload.',
        })
      }

      const evaluation = evaluateWebPreferencesInspection(parsed, {
        ...(args.excludeWindowIds === undefined ? {} : { excludeWindowIds: args.excludeWindowIds }),
        ...(args.allowWebSecurityFalse === undefined
          ? {}
          : { allowWebSecurityFalse: args.allowWebSecurityFalse }),
        ...(args.allowWebviewTag === undefined ? {} : { allowWebviewTag: args.allowWebviewTag }),
      })

      if (evaluation.checked_count === 0) {
        if (evaluation.excluded_count > 0) {
          return makeError('BAD_ARGUMENT', {
            ...sessionMeta,
            message: `All ${evaluation.excluded_count} discovered Electron window(s)/webContents were excluded by excludeWindowIds.`,
            hint: 'Remove one or more ids from excludeWindowIds so at least one window is inspected.',
            details: {
              checked_count: 0,
              excluded_count: evaluation.excluded_count,
              skipped_devtools: evaluation.skipped_devtools,
            },
            next_actions: [
              'Remove one or more ids from excludeWindowIds and retry production_expect_secure_webpreferences.',
            ],
          })
        }
        return makePluginError('production.NO_WINDOWS', {
          ...sessionMeta,
          message:
            evaluation.skipped_devtools > 0
              ? `No inspectable BrowserWindow or webContents were found in the running Electron session (skipped ${evaluation.skipped_devtools} DevTools instance(s)).`
              : 'No inspectable BrowserWindow or webContents were found in the running Electron session.',
          details: {
            checked_count: 0,
            excluded_count: evaluation.excluded_count,
            skipped_devtools: evaluation.skipped_devtools,
          },
          next_actions: [
            'Wait for the application to open a BrowserWindow, then retry production_expect_secure_webpreferences.',
          ],
        })
      }

      if (!evaluation.passed) {
        const violatedSettings = [
          ...new Set(evaluation.findings.map((finding) => finding.setting)),
        ].join(', ')
        return makePluginError('production.INSECURE_WEBPREFERENCES', {
          ...sessionMeta,
          message: `${evaluation.insecure_count} of ${evaluation.checked_count} inspected Electron window(s)/webContents failed the webPreferences security check (${violatedSettings}).`,
          details: {
            passed: false,
            checked_count: evaluation.checked_count,
            insecure_count: evaluation.insecure_count,
            excluded_count: evaluation.excluded_count,
            skipped_devtools: evaluation.skipped_devtools,
            windows: evaluation.windows,
            findings: evaluation.findings,
          },
          next_actions: evaluation.recommendations,
        })
      }

      return makeSuccess(
        {
          session_id: managed.id,
          passed: true,
          checked_count: evaluation.checked_count,
          insecure_count: 0,
          excluded_count: evaluation.excluded_count,
          skipped_devtools: evaluation.skipped_devtools,
          windows: evaluation.windows,
          findings: [],
        },
        sessionMeta,
      )
    },
  })

  /**
   * The production validation plugin. Load with `--plugin @electron-stagewright/plugin-production` or
   * `createServer({ plugins: [productionPlugin] })`. Configure via `pluginConfigs.production`
   * (`{ commandTimeoutMs? }`).
   */
  return {
    name: PRODUCTION_NAMESPACE,
    version: PRODUCTION_PLUGIN_VERSION,
    coreVersionRange: '*',
    configSchema,
    introspection: PRODUCTION_INTROSPECTION,
    errorCodes: {
      APP_NOT_FOUND: {
        http: 404,
        retryable: false,
        hint: 'No file or directory at appPath; pass the absolute path to the packaged release artifact.',
      },
      NOT_A_BUNDLE: {
        http: 400,
        retryable: false,
        hint: 'A macOS .app is a bundle directory; appPath pointed at a non-directory.',
      },
      UNSUPPORTED_ARTIFACT: {
        http: 400,
        retryable: false,
        hint: 'Pass a macOS .app directory, Windows .exe/.msi file, or Linux .AppImage file.',
      },
      EVAL_REQUIRED: {
        http: 403,
        retryable: false,
        hint: 'Start the server with --allow-eval=main (or bare --allow-eval); inspecting live webPreferences runs main-process JS.',
      },
      MAIN_EVAL_UNSUPPORTED: {
        http: 409,
        retryable: false,
        hint: 'This session transport cannot evaluate in the main process; use a Playwright launch or Node Inspector session.',
      },
      NO_WINDOWS: {
        http: 409,
        retryable: true,
        hint: 'Wait for a BrowserWindow to open before running production_expect_secure_webpreferences.',
      },
      INSPECTION_FAILED: {
        http: 500,
        retryable: true,
        hint: 'Confirm the Electron session is alive and retry production_expect_secure_webpreferences.',
      },
      INSECURE_WEBPREFERENCES: {
        http: 409,
        retryable: false,
        hint: 'Harden the reported BrowserWindow/webContents webPreferences (contextIsolation/sandbox/webSecurity true; nodeIntegration, worker/subframe Node, insecure content, experimentalFeatures, webviewTag, and navigateOnDragDrop false) and re-run.',
      },
    },
    tools: [validateTool, expectSecureWebPreferencesTool],
    setup: (raw) => {
      config.set(raw as ProductionConfig)
    },
    teardown: async () => {
      // Reset config so a later load in the same process never inherits a prior run's config.
      config.reset()
    },
  }
}

/** API 1.1 descriptor; the loader creates a fresh plugin instance for every server. */
export const productionPlugin: StagewrightPlugin = {
  name: PRODUCTION_NAMESPACE,
  version: PRODUCTION_PLUGIN_VERSION,
  coreVersionRange: '*',
  get tools() {
    return createProductionPlugin().tools ?? []
  },
  get errorCodes() {
    return createProductionPlugin().errorCodes ?? {}
  },
  get configSchema() {
    return configSchema
  },
  introspection: PRODUCTION_INTROSPECTION,
  createInstance: createProductionPlugin,
}

export default productionPlugin

export { CHECK_IDS, checkSecurityPosture, evaluateElectronFusePosture } from './checks.js'
export type { CheckResult, CheckStartObserver, CheckStatus, CheckId } from './checks.js'
export type { CommandResult, RunCommand } from './command.js'
export {
  DEFAULT_CHECK_IDS_BY_ARTIFACT,
  DEFAULT_COMMAND_TIMEOUT_MS,
  ProductionValidationError,
  validateProductionApp,
} from './validate.js'
export type {
  ProductionArtifactType,
  ProductionValidationErrorCode,
  ProductionValidationOptions,
  ProductionValidationReport,
  ProductionValidationSummary,
} from './validate.js'
export {
  INSPECT_WEBPREFERENCES_BODY,
  evaluateWebPreferencesInspection,
  parseRawWebPreferencesInspection,
} from './webpreferences.js'
export type {
  InspectedWindowSecurity,
  RawInspectedWebContents,
  RawWebPreferencesInspection,
  WebPreferencesEvaluation,
  WebPreferencesEvaluationOptions,
  WebPreferencesFinding,
  WebPreferencesSnapshot,
} from './webpreferences.js'
