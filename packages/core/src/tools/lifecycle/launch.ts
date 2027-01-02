/**
 * `electron_launch` — spawn an Electron app and register the resulting session.
 *
 * Runs fail-fast preflight checks (entry/binary exist and are absolute) before
 * touching a transport, enforces a single-instance guard by default, selects a
 * launch-capable transport from the registry, and returns the new session id
 * plus its initial window list so the agent need not immediately call
 * `electron_windows_list`.
 *
 * @module
 */

import { existsSync } from 'node:fs'
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path'

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import { StagewrightError } from '../../errors/registry.js'
import { withProgressPhases } from '../../server/progress.js'
import { untilAborted } from '../../server/snapshot-store.js'
import {
  detectAppEntry,
  type AppEntryDetectionResult,
  type DetectedAppEntry,
} from '../../runtime/detect-app-entry.js'
import {
  resolveProjectElectron,
  type ProjectElectronResolution,
} from '../../runtime/project-electron.js'
import {
  inspectElectronLaunchFuses,
  type ElectronLaunchFuseInspection,
} from '../../runtime/electron-fuses.js'
import { credentialStoreSetup, missingKeyStoreEnv } from '../../transports/credential-store.js'
import {
  extractUserDataDirArgs,
  findDeniedEnvKeys,
  findDeniedLaunchArgs,
  lastSwitchValue,
} from '../../transports/launch-args.js'
import {
  assertCapability,
  type LaunchOptions,
  type TransportSession,
  type WindowDescriptor,
} from '../../transports/index.js'
import { isWithinRoot } from '../app-root.js'
import { buildExpectUrlBody } from '../expect/body.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import { buildWaitForSelectorBody } from '../wait/body.js'
import { pollAcrossNavigation } from '../wait/poll.js'
import { diagnoseLaunchError } from './diagnose.js'
import { awaitRendererReady, DEFAULT_READY_TIMEOUT_MS, MAX_READY_TIMEOUT_MS } from './ready.js'
import { registerWithWindows } from './session-init.js'

/**
 * Upper bound on `timeoutMs`. With the 60s readyTimeoutMs cap it keeps a launch under the 120s
 * dispatch backstop, so a blocked app surfaces as LAUNCH_TIMEOUT with its hint, not OPERATION_TIMEOUT.
 */
export const MAX_LAUNCH_TIMEOUT_MS = 50_000

/**
 * Upper bound on concurrently-live sessions. Each launch spawns a real Electron process tree
 * (a parent plus heavyweight Chromium children), so without a cap a client looping
 * `electron_launch({ allowMultiple: true })` could exhaust host memory/PIDs. The limit is
 * deliberately generous — far above any realistic driving workload on a single server — so it
 * only ever stops a runaway loop, never a legitimate use.
 */
const MAX_CONCURRENT_SESSIONS = 16

const inputSchema = z.object({
  main: z
    .string()
    .optional()
    .describe(
      'Absolute path to the app main-process JS entry. Optional when executablePath is given, --demo is set, or --app-root contains a detectable entry (package.json main, .vite/build/main.js, out/main/index.js, dist-electron/main.js, dist/main.js).',
    ),
  executablePath: z
    .string()
    .optional()
    .describe('Absolute path to an Electron/app binary. Defaults to the bundled Electron.'),
  runtime: z
    .enum(['project', 'server'])
    .optional()
    .describe(
      '"project" uses Electron resolved from the operator-configured --app-root and requires main; "server" uses the server\'s own Electron. An explicit executablePath takes precedence. Default: "project" when --app-root is set and the project has Electron, otherwise "server".',
    ),
  args: z.array(z.string()).optional().describe('Extra CLI args appended after the entry.'),
  env: z
    .record(z.string(), z.string())
    .optional()
    .describe('Environment variables for the spawned process.'),
  cwd: z.string().optional().describe('Working directory for the spawned process.'),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(MAX_LAUNCH_TIMEOUT_MS)
    .optional()
    .describe(
      `Max wait (ms) for the app to start and show its first window. Capped at ${MAX_LAUNCH_TIMEOUT_MS} so it plus readyTimeoutMs stays under the dispatch timeout backstop.`,
    ),
  credentialStore: z
    .enum(['testing', 'system'])
    .optional()
    .describe(
      'Default "testing" avoids blocking credential prompts with --use-mock-keychain on macOS or --password-store=basic on Linux, in a persistent test profile per app unless args has --user-data-dir. Use "system" for genuine safeStorage behavior and the app\'s own profile.',
    ),
  readyTimeoutMs: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_READY_TIMEOUT_MS)
    .optional()
    .describe(
      `Max wait (ms) for initial render plus optional waitForUrl/waitForSelector. Default 5000; 0 returns immediately with instantaneous renderer_ready. Capped at ${MAX_READY_TIMEOUT_MS}.`,
    ),
  waitForUrl: z
    .string()
    .min(1)
    .optional()
    .describe(
      'After initial render, wait within readyTimeoutMs for location.href to contain this substring (e.g. post-redirect route like "/login").',
    ),
  waitForSelector: z
    .string()
    .min(1)
    .optional()
    .describe(
      'After initial render (and waitForUrl if set), wait within readyTimeoutMs for this selector to be visible.',
    ),
  allowMultiple: z
    .boolean()
    .optional()
    .describe('Allow launching when a session already exists. Default false (single instance).'),
  instrumentNative: z
    .boolean()
    .optional()
    .describe(
      'Wrap the app main entry with fixed hooks installed before it runs, so startup Tray state is readable/invokable (native_tray) and startup notifications can be captured with beforeArm. Off by default; runs no agent code. Requires main; executablePath-only launches cannot be instrumented. Launch transport only.',
    ),
})

const DESCRIPTION = [
  'Launch an Electron app and start a session. Provide main (absolute main-process entry) or',
  'executablePath (packaged app, loopback CDP; --demo supplies a default entry). With --app-root,',
  'omitting main auto-detects the project entry and prefers the project Electron (runtime: "project" | "server").',
  'credentialStore defaults to "testing" (mock key, per-app test profile); use "system" for real safeStorage and profile.',
  'Waits up to readyTimeoutMs (default 5000) for initial render and optional waitForUrl/waitForSelector; single-instance by default (allowMultiple: true overrides).',
  'Returns: { ok, session_id, transport, windows, renderer_ready, runtime_source, runtime_fallback?, detected_main?, detected_entry_source?, launch_mode, user_data ("unverified" when the app could not confirm it), user_data_path?, user_data_warning?, capabilities }.',
  'Errors: ALREADY_RUNNING, ABSOLUTE_PATH_REQUIRED, FILE_NOT_FOUND, BAD_ARGUMENT (missing entry, outside --app-root,',
  'denied launch arg/env, invalid selector, or instrumentNative without main), FUSES_BLOCK_LAUNCH, ELECTRON_RUNTIME_MISSING,',
  'SINGLE_INSTANCE_LOCK, LAUNCH_FAILED, LAUNCH_TIMEOUT (retryable), WAIT_TIMEOUT (retryable; session remains live), TRANSPORT_UNSUPPORTED.',
].join(' ')

/** Dependency seams for {@link makeLaunchTool} — injected by tests. */
export interface LaunchToolDeps {
  /** Existence check for preflight. Defaults to `fs.existsSync`. */
  readonly fileExists?: (path: string) => boolean
  /** App-root entry auto-detector. Injected by tests; defaults to {@link detectAppEntry}. */
  readonly detectAppEntry?: (appRoot: string) => AppEntryDetectionResult
  /** App-root Electron resolver. Injected by tests; defaults to the constrained filesystem resolver. */
  readonly resolveProjectElectron?: (
    appRoot: string,
    fromFile?: string,
  ) => Promise<ProjectElectronResolution>
  /** Read-only Electron fuse inspector. Injected by tests; failures/unknown states do not block. */
  readonly inspectElectronFuses?: (
    executablePath: string,
  ) => Promise<ElectronLaunchFuseInspection | undefined>
  /** Platform whose switch syntax the launch follows. Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
}

/** Throws a {@link StagewrightError} when a supplied path is relative or missing. */
function preflight(
  main: string | undefined,
  executablePath: string | undefined,
  fileExists: (path: string) => boolean,
): void {
  for (const [label, value] of [
    ['main', main],
    ['executablePath', executablePath],
  ] as const) {
    if (value === undefined) continue
    if (!isAbsolute(value)) {
      throw new StagewrightError(
        'ABSOLUTE_PATH_REQUIRED',
        `${label} must be an absolute path: ${value}`,
        {
          [label]: value,
        },
      )
    }
    if (!fileExists(value)) {
      throw new StagewrightError('FILE_NOT_FOUND', `${label} path does not exist: ${value}`, {
        [label]: value,
      })
    }
  }
}

/** Build {@link LaunchOptions} from validated args, honouring exactOptionalPropertyTypes. */
function toLaunchOptions(args: z.infer<typeof inputSchema>): LaunchOptions {
  return {
    ...(args.main !== undefined ? { appPath: args.main } : {}),
    ...(args.executablePath !== undefined ? { executablePath: args.executablePath } : {}),
    ...(args.args !== undefined ? { args: args.args } : {}),
    ...(args.env !== undefined ? { env: args.env } : {}),
    ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
    ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    ...(args.credentialStore !== undefined ? { credentialStore: args.credentialStore } : {}),
    ...(args.instrumentNative !== undefined ? { instrumentNative: args.instrumentNative } : {}),
  }
}

const BEST_EFFORT_TIMEOUT_MS = 2_000

/** Result of `work`, or `undefined` when it fails, is aborted or takes over two seconds. */
async function bestEffort<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      untilAborted(work(), signal),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), BEST_EFFORT_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
  } catch {
    return undefined
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Which profile a launch uses. `test` (Stagewright's) and `custom` (the caller's) are claimed only
 * after the app confirms it; `unverified` means it was given `user_data_path` but could not be asked.
 */
interface UserDataReport {
  readonly user_data: 'test' | 'custom' | 'app' | 'unverified'
  readonly user_data_path?: string
  readonly user_data_warning?: string
}

/** Runs in the main process. Cookies live in `sessionData`, which an app can move on its own. */
const USER_DATA_PROBE_BODY = `
const get = (name) => { try { return electronApp.app.getPath(name); } catch { return null; } };
return [get('userData'), get('sessionData')];
`

async function reportUserData(
  session: TransportSession,
  launchOptions: LaunchOptions,
  platform: NodeJS.Platform,
  canProbe: boolean,
  signal?: AbortSignal,
): Promise<UserDataReport> {
  const testDir = lastSwitchValue(session.launchSwitches ?? [], 'user-data-dir', platform)
  const given = testDir ?? lastSwitchValue(launchOptions.args ?? [], 'user-data-dir', platform)
  if (given === undefined || given === '') return { user_data: 'app' }
  const requested = resolvePath(launchOptions.cwd ?? process.cwd(), given)
  const actual = canProbe
    ? await bestEffort(() => session.evaluate<unknown>('main', USER_DATA_PROBE_BODY), signal)
    : undefined
  const dirs: readonly unknown[] = Array.isArray(actual) ? actual : []
  // An app may add a suffix such as `-dev` to its test profile; next to a caller's folder that
  // could be a real one.
  const root = testDir !== undefined ? dirname(requested) : requested
  const outside = dirs.find(
    (dir): dir is string => typeof dir === 'string' && !isWithinRoot(root, dir),
  )
  if (outside !== undefined) {
    const testKey = credentialStoreSetup(launchOptions, platform).profileDir !== undefined
    return {
      user_data: 'app',
      user_data_path: outside,
      user_data_warning:
        'The app opened this folder instead of the one it was given' +
        (testKey
          ? ', with a test key. If it holds real data, stop the app and relaunch with credentialStore: "system" and no test-key switch in args.'
          : '. If it holds real data, stop the app: this session can change it.'),
    }
  }
  const [userData, sessionData] = dirs
  if (typeof userData !== 'string' || typeof sessionData !== 'string') {
    return { user_data: 'unverified', user_data_path: requested }
  }
  return { user_data: testDir !== undefined ? 'test' : 'custom', user_data_path: userData }
}

/** Adds a warning when the app may have opened its profile without the user's key. */
function withKeyStoreWarning(
  report: UserDataReport,
  launchOptions: LaunchOptions,
  platform: NodeJS.Platform,
): UserDataReport {
  const missing = missingKeyStoreEnv(launchOptions, platform)
  if (missing.length === 0) return report
  const warning = `The app started without ${missing.join(' and ')}, so it may be using a test key on this profile and can lose its saved logins. Stop it and relaunch with these variables in env, copied from your desktop session.`
  const previous = report.user_data_warning
  return {
    ...report,
    user_data_warning: previous === undefined ? warning : `${previous} ${warning}`,
  }
}

/**
 * Build the `electron_launch` tool. Exposed as a factory so tests inject a
 * deterministic file-existence check instead of touching the filesystem.
 */
export function makeLaunchTool(deps: LaunchToolDeps = {}): AnyToolDefinition {
  const fileExists = deps.fileExists ?? existsSync
  const detectEntry = deps.detectAppEntry ?? detectAppEntry
  const resolveFromProject =
    deps.resolveProjectElectron ??
    ((appRoot: string, fromFile?: string) => resolveProjectElectron(appRoot, {}, fromFile))
  const inspectFuses = deps.inspectElectronFuses ?? inspectElectronLaunchFuses
  const platform = deps.platform ?? process.platform
  return defineTool({
    name: 'electron_launch',
    title: 'Launch Electron app',
    description: DESCRIPTION,
    inputSchema,
    operationType: 'command',
    handler: async (args, ctx) =>
      withProgressPhases({ reporter: ctx.progress }, async (phase) => {
        phase('Validating launch configuration')
        const meta = { startedAt: ctx.startedAt, now: ctx.now }
        if (args.allowMultiple !== true && ctx.sessions.size > 0) {
          return makeError('ALREADY_RUNNING', {
            ...meta,
            next_actions: ['electron_stop()', 'electron_launch({ allowMultiple: true })'],
          })
        }
        // Hard cap on concurrent sessions — a backstop against an allowMultiple launch loop
        // exhausting the host. allowMultiple bypasses the single-instance guard above, but not this.
        if (ctx.sessions.size >= MAX_CONCURRENT_SESSIONS) {
          return makeError('ALREADY_RUNNING', {
            ...meta,
            message: `Maximum concurrent sessions (${MAX_CONCURRENT_SESSIONS}) reached; stop a session before launching another.`,
            next_actions: ['electron_stop({ sessionId })'],
          })
        }

        // Resolve fallback main: explicit main -> --demo default (non-project) -> --app-root auto-detect.
        let main =
          args.main ??
          (args.executablePath === undefined && args.runtime !== 'project'
            ? ctx.launchDefaultMain
            : undefined)
        let detectedEntry: DetectedAppEntry | undefined
        let probedEntries: readonly string[] | undefined
        if (main === undefined && args.executablePath === undefined && ctx.appRoot !== undefined) {
          const detection = detectEntry(ctx.appRoot)
          probedEntries = detection.probed
          if (detection.entry !== undefined) {
            main = detection.entry.main
            detectedEntry = detection.entry
          }
        }

        if (args.runtime === 'project' && main === undefined && args.executablePath === undefined) {
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message: 'runtime:"project" requires main (the target app entry).',
            next_actions: [
              'electron_launch({ main: "/absolute/path/to/main.js", runtime: "project" })',
            ],
          })
        }

        let executablePath = args.executablePath
        // The app-root string preserves the operator's spelling for main/cwd input checks. Project
        // resolution also returns its canonical root so a legitimate macOS /var -> /private/var alias
        // does not make the canonical Electron binary appear to escape that same root.
        let resolvedProjectRoot: string | undefined
        let runtimeSource: 'default' | 'project' | 'explicit' =
          executablePath === undefined ? 'default' : 'explicit'
        let runtimeFallback: string | undefined
        let runtimeImplicit = false
        // With --app-root the operator already chose the project, so its own Electron is the
        // default: native addons match its ABI. A project without one keeps the server runtime.
        if (
          executablePath === undefined &&
          args.runtime === undefined &&
          main !== undefined &&
          (args.main !== undefined || detectedEntry !== undefined) &&
          ctx.appRoot !== undefined
        ) {
          phase('Resolving project Electron runtime')
          const resolution = await resolveFromProject(ctx.appRoot, main)
          ctx.signal?.throwIfAborted()
          if (resolution.ok) {
            executablePath = resolution.electron.executablePath
            resolvedProjectRoot = resolution.rootPath
            runtimeSource = 'project'
            runtimeImplicit = true
          } else {
            runtimeFallback = resolution.message
          }
        }
        if (executablePath === undefined && args.runtime === 'project') {
          phase('Resolving project Electron runtime')
          if (ctx.appRoot === undefined) {
            return makeError('BAD_ARGUMENT', {
              ...meta,
              message:
                'runtime:"project" requires the server to start with --app-root <project-root>.',
              next_actions: [
                'Restart the server with --app-root <project-root>, then retry the launch.',
              ],
            })
          }
          const resolution = await resolveFromProject(ctx.appRoot, main)
          if (!resolution.ok) {
            return makeError('BAD_ARGUMENT', {
              ...meta,
              message: resolution.message,
              details: { app_root: ctx.appRoot, runtime: 'project' },
              next_actions: ['Run electron_doctor to inspect the configured project runtime.'],
            })
          }
          ctx.signal?.throwIfAborted()
          executablePath = resolution.electron.executablePath
          resolvedProjectRoot = resolution.rootPath
          runtimeSource = 'project'
        }
        if (main === undefined && executablePath === undefined) {
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message:
              ctx.appRoot !== undefined
                ? `Could not auto-detect an Electron entry in --app-root (${ctx.appRoot}); provide main or executablePath explicitly.`
                : 'Provide main (the app entry) or executablePath, or start the server with --demo.',
            ...(probedEntries !== undefined
              ? { details: { app_root: ctx.appRoot, probed: probedEntries } }
              : {}),
          })
        }
        if (args.instrumentNative === true && main === undefined) {
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message:
              'instrumentNative requires main (the app entry); executablePath-only launches cannot be wrapped with launch-time native instrumentation.',
          })
        }
        const packagedLaunch = main === undefined && executablePath !== undefined
        if (args.env !== undefined) {
          const denied = findDeniedEnvKeys(args.env)
          if (denied.length > 0) {
            return makeError('BAD_ARGUMENT', {
              ...meta,
              message: `env may not set runtime-altering variables (${denied.join(', ')}); they can execute code outside the app sandbox and are refused.`,
              details: { denied_env_keys: denied },
            })
          }
        }
        if (args.args !== undefined) {
          const deniedArgs = findDeniedLaunchArgs(args.args, platform)
          if (deniedArgs.length > 0) {
            return makeError('BAD_ARGUMENT', {
              ...meta,
              message: `args may not include restricted runtime/security switches (${deniedArgs.join(', ')}); remove them and retry.`,
              details: { denied_args: deniedArgs },
            })
          }
          if (ctx.appRoot !== undefined) {
            for (const dirValue of extractUserDataDirArgs(args.args, platform)) {
              if (
                dirValue === '' ||
                !isAbsolute(dirValue) ||
                !isWithinRoot(ctx.appRoot, dirValue)
              ) {
                return makeError('BAD_ARGUMENT', {
                  ...meta,
                  message: `--user-data-dir must be an absolute path within the configured --app-root (${ctx.appRoot}); "${dirValue}" is not allowed.`,
                  details: { app_root: ctx.appRoot, user_data_dir: dirValue },
                })
              }
            }
          }
        }
        // Preflight throws a registered error the dispatcher maps to an envelope.
        preflight(main, executablePath, fileExists)

        // When the operator configured --app-root, confine the launch surface to it: main and
        // executablePath both run code (a main.js as the Electron main process, or an arbitrary
        // binary), so an out-of-root path is how a hostile tool call would escape the project into
        // arbitrary host execution. cwd is confined too. Without --app-root, paths are unconstrained.
        if (ctx.appRoot !== undefined) {
          for (const [label, value] of [
            ['main', main],
            ['executablePath', executablePath],
            ['cwd', args.cwd],
          ] as const) {
            const boundary =
              label === 'executablePath' && resolvedProjectRoot !== undefined
                ? resolvedProjectRoot
                : ctx.appRoot
            if (value !== undefined && !isWithinRoot(boundary, value)) {
              return makeError('BAD_ARGUMENT', {
                ...meta,
                message: `${label} must resolve within the configured --app-root (${ctx.appRoot}); "${value}" is outside it.`,
                details: { app_root: ctx.appRoot, [label]: value },
              })
            }
          }
        }

        if (executablePath !== undefined && !packagedLaunch) {
          phase('Inspecting Electron launch compatibility')
          let fuses = await inspectFuses(executablePath)
          if (fuses?.blocks_playwright_launch === true && runtimeImplicit) {
            runtimeFallback =
              'The project Electron disables EnableNodeCliInspectArguments, which Playwright needs; the server Electron was used instead.'
            runtimeSource = 'default'
            executablePath = undefined
            resolvedProjectRoot = undefined
            fuses = undefined
          }
          if (fuses?.blocks_playwright_launch === true) {
            return makeError('FUSES_BLOCK_LAUNCH', {
              ...meta,
              message:
                'Playwright Electron launch requires --inspect support, but the selected binary disables EnableNodeCliInspectArguments.',
              details: {
                executable_path: executablePath,
                fuses,
                required_channel: '--inspect=0',
              },
              next_actions: [
                'Call electron_launch({ executablePath }) without main to use the packaged CDP launch path.',
                'Start the app with --remote-debugging-port=<port>, then call electron_attach({ port: <port> }).',
                'Use a development Electron build with EnableNodeCliInspectArguments enabled, then retry electron_launch.',
              ],
            })
          }
        }

        ctx.signal?.throwIfAborted()
        const transport = packagedLaunch
          ? ctx.transports.requireById('cdp', 'canLaunch')
          : ctx.transports.requireCapability('canLaunch')
        if (args.waitForUrl !== undefined || args.waitForSelector !== undefined) {
          assertCapability(transport, 'supportsRendererEval')
        }
        const launchOptions = toLaunchOptions({
          ...args,
          ...(main !== undefined ? { main } : {}),
          ...(executablePath !== undefined ? { executablePath } : {}),
        })
        let session
        try {
          phase('Launching Electron app')
          session = await transport.launch(launchOptions)
        } catch (err) {
          throw diagnoseLaunchError(err)
        }
        // Keep the session unpublished until preparation (including waitForUrl/waitForSelector)
        // completes. Cancellation, transport errors, or an invalid selector stop the owned app
        // without publishing a stranded session.
        phase('Registering Electron session')
        const readyBudgetMs = args.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
        let renderer_ready = false
        let userData: UserDataReport | undefined
        let refreshedWindows: readonly WindowDescriptor[] | undefined
        let waitTimeout:
          | {
              readonly message: string
              readonly details: Record<string, unknown>
              readonly next_actions: readonly string[]
            }
          | undefined
        const { managed, windows: initialWindows } = await registerWithWindows(
          ctx,
          transport,
          session,
          'stop',
          async () => {
            userData = withKeyStoreWarning(
              await reportUserData(
                session,
                launchOptions,
                platform,
                transport.capabilities.supportsMainEval,
                ctx.signal,
              ),
              launchOptions,
              platform,
            )
            const readyDeadline = ctx.now() + readyBudgetMs
            const remainingReady = (): number => Math.max(0, readyDeadline - ctx.now())
            phase('Waiting for initial renderer')
            renderer_ready = await awaitRendererReady(session, remainingReady(), ctx.signal)

            if (args.waitForUrl !== undefined) {
              phase('Waiting for target URL')
              const timeoutMs = remainingReady()
              const raw = await pollAcrossNavigation(
                ctx,
                session,
                {
                  body: buildExpectUrlBody(),
                  arg: { match: { kind: 'contains', value: args.waitForUrl }, timeoutMs },
                },
                timeoutMs,
              )
              if (raw?.satisfied !== true) {
                const navigating = raw?.navigating === true
                const exhaustedByRender = timeoutMs === 0 && readyBudgetMs > 0
                waitTimeout = {
                  message: navigating
                    ? `The app launched but was still navigating when waiting for URL containing "${args.waitForUrl}".`
                    : exhaustedByRender
                      ? `The app launched but initial render consumed the ${readyBudgetMs}ms readyTimeoutMs budget before URL contained "${args.waitForUrl}".`
                      : `The app launched but its URL did not contain "${args.waitForUrl}" within ${readyBudgetMs}ms.`,
                  details: {
                    renderer_ready,
                    expected_url: args.waitForUrl,
                    actual_url: typeof raw?.['actual'] === 'string' ? raw['actual'] : null,
                    ...(navigating && { navigating }),
                  },
                  next_actions: [
                    `electron_expect_url({ contains: ${JSON.stringify(args.waitForUrl)} })`,
                    'electron_snapshot({ format: "text" })',
                  ],
                }
                return
              }
            }

            if (args.waitForSelector !== undefined) {
              phase('Waiting for target selector')
              const timeoutMs = remainingReady()
              const raw = await pollAcrossNavigation(
                ctx,
                session,
                {
                  body: buildWaitForSelectorBody(),
                  arg: { selector: args.waitForSelector, state: 'visible', timeoutMs },
                },
                timeoutMs,
              )
              if (raw?.invalid_selector === true) {
                throw new StagewrightError(
                  'BAD_ARGUMENT',
                  `Invalid CSS selector${typeof raw.error === 'string' ? `: ${raw.error}` : '.'}`,
                )
              }
              if (raw?.satisfied !== true) {
                const navigating = raw?.navigating === true
                const exhaustedByRender = timeoutMs === 0 && readyBudgetMs > 0
                waitTimeout = {
                  message: navigating
                    ? `The app launched but was still navigating when waiting for "${args.waitForSelector}".`
                    : exhaustedByRender
                      ? `The app launched but initial render consumed the ${readyBudgetMs}ms readyTimeoutMs budget before "${args.waitForSelector}" became visible.`
                      : `The app launched but "${args.waitForSelector}" was not visible within ${readyBudgetMs}ms.`,
                  details: {
                    renderer_ready,
                    ...(navigating && { navigating }),
                  },
                  next_actions: [
                    `electron_wait_for_selector({ selector: ${JSON.stringify(args.waitForSelector)} })`,
                    'electron_snapshot({ format: "text" })',
                  ],
                }
                return
              }
            }

            if (args.waitForUrl !== undefined || args.waitForSelector !== undefined) {
              refreshedWindows = await bestEffort(() => session.windowsList(), ctx.signal)
            }
          },
          {
            ...(executablePath !== undefined ? { executablePath } : {}),
            ...(main !== undefined ? { appPath: main } : {}),
            ...(args.args !== undefined ? { args: args.args } : {}),
            ...(args.env !== undefined ? { env: args.env } : {}),
            ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
            ...(session.launchSwitches !== undefined && session.launchSwitches.length > 0
              ? { transportArgs: session.launchSwitches }
              : {}),
          },
        )

        const sessionMeta = { ...meta, session_id: managed.id }
        if (waitTimeout !== undefined) {
          return makeError('WAIT_TIMEOUT', {
            ...sessionMeta,
            message: waitTimeout.message,
            details: { session_id: managed.id, ...waitTimeout.details, ...userData },
            next_actions: waitTimeout.next_actions,
          })
        }

        const windows: readonly WindowDescriptor[] = refreshedWindows ?? initialWindows
        return makeSuccess(
          {
            session_id: managed.id,
            transport: transport.id,
            windows,
            renderer_ready,
            runtime_source: runtimeSource,
            ...(runtimeFallback !== undefined ? { runtime_fallback: runtimeFallback } : {}),
            ...(detectedEntry !== undefined
              ? {
                  detected_main: detectedEntry.main,
                  detected_entry_source: detectedEntry.source,
                }
              : {}),
            launch_mode: packagedLaunch ? 'packaged' : 'development',
            ...userData,
            capabilities: transport.capabilities,
          },
          sessionMeta,
        )
      }),
  })
}

/** The default `electron_launch` tool registered by the server. */
export const launchTool: AnyToolDefinition = makeLaunchTool()
