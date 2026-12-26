/**
 * `electron_open_url` — deliver a deep link URL (e.g. `myapp://callback`) to a
 * running Electron session.
 *
 * Two delivery modes:
 * - `event` (default): requires `--allow-eval=main` and `supportsMainEval`. Verifies
 *   the URL scheme is registered by the app via `app.isDefaultProtocolClient(scheme)`
 *   (unless `skipProtocolCheck: true` is passed for unsigned dev builds), then emits
 *   `app.emit('open-url', event, url)` on macOS or
 *   `app.emit('second-instance', event, [process.execPath, url], process.cwd(), {})`
 *   on Windows and Linux.
 * - `second-instance`: does NOT require `--allow-eval=main`. Spawns the launched
 *   session's executable directly (`shell: false`) with the app path, the switches
 *   the transport added to the primary launch, the denylist-filtered agent args,
 *   and the URL, to exercise the app's real single-instance lock, and waits
 *   boundedly for the secondary process to exit.
 *
 * @module
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { EventEmitter } from 'node:events'

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import { inspectDefaultElectron } from '../../runtime/default-electron.js'
import { assertCapability } from '../../transports/index.js'
import { findDeniedLaunchArgs, isDeniedEnvKey } from '../../transports/launch-args.js'
import { sessionIdField } from '../schema.js'
import { type AnyToolDefinition, defineTool } from '../types.js'

/** Default wait (ms) for a secondary process to hand off and exit in `second-instance` mode. */
const DEFAULT_SECOND_INSTANCE_TIMEOUT_MS = 5_000
/** Upper bound (ms) for `second-instance` wait so it stays well under the dispatch backstop. */
const MAX_SECOND_INSTANCE_TIMEOUT_MS = 30_000
/** Grace window (ms) after SIGTERM before escalating a hung secondary instance to SIGKILL. */
const SECOND_INSTANCE_KILL_GRACE_MS = 1_000
/** Upper bound on deep link URL length (well below Windows' 32 KiB CreateProcess limit). */
const MAX_DEEP_LINK_URL_LENGTH = 8_192

/** RFC 3986 URL scheme syntax. */
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/
/** ASCII C0/DEL, C1 controls, line/paragraph separators, and bidi override/isolate characters. */
// oxlint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/

/**
 * Schemes that can never be legitimate application deep links and carry direct
 * script/file/browser-internal injection risks. Refused in both delivery modes.
 */
const DISALLOWED_SCHEMES: ReadonlySet<string> = new Set([
  'javascript',
  'vbscript',
  'data',
  'file',
  'blob',
  'about',
  'chrome',
  'chrome-extension',
  'chrome-untrusted',
  'chrome-devtools',
  'devtools',
  'view-source',
  'filesystem',
])

/** Strip query/fragment from a URL before echoing it in error messages or details (avoids leaking OAuth tokens). */
function sanitizeUrlForDetails(url: string): string {
  const cut = url.search(/[?#]/)
  return cut === -1 ? url : url.slice(0, cut)
}

/** Result of {@link validateDeepLinkUrl}. */
export type DeepLinkValidation =
  | { readonly ok: true; readonly url: string; readonly scheme: string }
  | { readonly ok: false; readonly reason: string; readonly scheme?: string }

/**
 * Validate a caller-supplied deep link URL. Rejects empty strings, excessive lengths, whitespace,
 * control/bidi characters, malformed URLs, non-RFC-3986 schemes, and dangerous/browser-internal schemes.
 */
export function validateDeepLinkUrl(rawUrl: string): DeepLinkValidation {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0) {
    return { ok: false, reason: 'URL must not be empty.' }
  }
  if (rawUrl.length > MAX_DEEP_LINK_URL_LENGTH) {
    return {
      ok: false,
      reason: `URL exceeds maximum length of ${MAX_DEEP_LINK_URL_LENGTH} characters.`,
    }
  }
  if (trimmed !== rawUrl || /\s/.test(rawUrl) || CONTROL_CHAR_PATTERN.test(rawUrl)) {
    return {
      ok: false,
      reason: 'URL must not contain whitespace or control characters.',
    }
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    const safePreview = sanitizeUrlForDetails(rawUrl).slice(0, 120)
    return { ok: false, reason: `Malformed URL: "${safePreview}".` }
  }
  const scheme = parsed.protocol.endsWith(':')
    ? parsed.protocol.slice(0, -1).toLowerCase()
    : parsed.protocol.toLowerCase()
  // A one-letter scheme is a Windows drive path (`C:\...`), not a deep link.
  if (!SCHEME_PATTERN.test(scheme) || scheme.length < 2) {
    return { ok: false, reason: `Invalid URL scheme: "${scheme}".`, scheme }
  }
  if (DISALLOWED_SCHEMES.has(scheme)) {
    return {
      ok: false,
      reason: `URL scheme "${scheme}:" is not allowed for deep link delivery.`,
      scheme,
    }
  }
  return { ok: true, url: rawUrl, scheme }
}

/**
 * Self-contained main-process body for `mode: "event"`. Checks whether `scheme` is
 * registered via `app.isDefaultProtocolClient` (also checking Electron's dev-mode
 * `(scheme, process.execPath, [entry])` signature when unpackaged; skipped entirely
 * when `skipProtocolCheck: true` to avoid synchronous OS probes) and emits the
 * platform's native deep-link event (`open-url` on macOS, `second-instance` on
 * Windows/Linux).
 */
export const OPEN_URL_EVENT_BODY = `
'use strict';
const app = electronApp && electronApp.app;
if (!app) return { ok: false, reason: 'app_unavailable', error: 'electron.app is unavailable in this main process.' };
const scheme = arg.scheme;
const url = arg.url;
const platform = process.platform;
const firstEntryArg = (() => {
  if (!Array.isArray(process.argv)) return '';
  for (let i = 1; i < process.argv.length; i += 1) {
    const item = process.argv[i];
    if (typeof item === 'string' && item !== '' && !item.startsWith('-')) return item;
  }
  return '';
})();
const appPath = (() => {
  if (typeof app.getAppPath !== 'function') return '';
  try {
    const p = app.getAppPath();
    return typeof p === 'string' ? p : '';
  } catch {
    return '';
  }
})();
let registered = false;
if (!arg.skipProtocolCheck && typeof app.isDefaultProtocolClient === 'function') {
  try {
    registered = !!app.isDefaultProtocolClient(scheme);
  } catch {}
  if (!registered && !app.isPackaged) {
    const candidates = [];
    const addCandidate = (p) => {
      if (typeof p === 'string' && p !== '' && candidates.indexOf(p) < 0) candidates.push(p);
    };
    addCandidate(firstEntryArg);
    if (firstEntryArg !== '') {
      try {
        if (typeof require === 'function') {
          const pathMod = require('path');
          if (pathMod && typeof pathMod.resolve === 'function') {
            addCandidate(pathMod.resolve(firstEntryArg));
          }
        }
      } catch {}
    }
    addCandidate(appPath);
    for (const candidate of candidates) {
      try {
        if (app.isDefaultProtocolClient(scheme, process.execPath, [candidate])) {
          registered = true;
          break;
        }
      } catch {}
    }
  }
}
if (!arg.skipProtocolCheck && !registered) {
  return {
    ok: false,
    reason: 'protocol_not_registered',
    scheme,
    platform,
    registered: false,
  };
}
let defaultPrevented = false;
const event = {
  preventDefault() {
    defaultPrevented = true;
  },
  get defaultPrevented() {
    return defaultPrevented;
  },
};
const eventName = platform === 'darwin' ? 'open-url' : 'second-instance';
const devEntry = !app.isPackaged ? (firstEntryArg || appPath) : '';
const secondInstanceArgv = devEntry !== '' ? [process.execPath, devEntry, url] : [process.execPath, url];
const handled =
  platform === 'darwin'
    ? app.emit('open-url', event, url)
    : app.emit('second-instance', event, secondInstanceArgv, process.cwd(), {});
return {
  ok: true,
  handled: !!handled,
  default_prevented: defaultPrevented,
  event: eventName,
  platform,
  registered,
};
`

interface OpenUrlEventEvalResult {
  readonly ok: boolean
  readonly reason?: 'app_unavailable' | 'protocol_not_registered'
  readonly error?: string
  readonly handled?: boolean
  readonly default_prevented?: boolean
  readonly event?: 'open-url' | 'second-instance'
  readonly platform?: string
  readonly registered?: boolean
}

/** Minimal child-process handle returned by {@link OpenUrlSpawnProcess}. */
export interface SpawnedSecondInstance extends EventEmitter {
  readonly pid?: number | undefined
  kill(signal?: NodeJS.Signals | number): boolean
}

/** Injectable process spawner for deterministic unit tests (always called with `shell: false`). */
export type OpenUrlSpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => SpawnedSecondInstance

/** Dependency seams for {@link makeOpenUrlTool}. */
export interface OpenUrlToolDeps {
  /** Process spawner for `second-instance` mode. Defaults to `node:child_process.spawn`. */
  readonly spawnProcess?: OpenUrlSpawnProcess
  /** Resolver for the server's default Electron binary when a session has no explicit executablePath. */
  readonly resolveDefaultExecutablePath?: () => Promise<string | undefined>
  /** Grace window (ms) before escalating a timed-out/aborted secondary process to SIGKILL. */
  readonly killGraceMs?: number
}

const inputSchema = z
  .object({
    url: z
      .string()
      .min(1)
      .max(MAX_DEEP_LINK_URL_LENGTH)
      .describe(
        'Deep link URL with a custom/registered scheme (e.g. "myapp://callback?code=123").',
      ),
    mode: z
      .enum(['event', 'second-instance'])
      .default('event')
      .describe(
        'Delivery mode: "event" (default) emits open-url (macOS) or second-instance (Windows/Linux) in the main process (requires --allow-eval=main); "second-instance" spawns the launched app executable with the URL argument to exercise the real single-instance lock.',
      ),
    skipProtocolCheck: z
      .boolean()
      .optional()
      .describe(
        'Skip the app.isDefaultProtocolClient(scheme) check in "event" mode (for unsigned dev builds or headless CI). Default false.',
      ),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(MAX_SECOND_INSTANCE_TIMEOUT_MS)
      .optional()
      .describe(
        `Max wait (ms) for the secondary process to exit in "second-instance" mode (default ${DEFAULT_SECOND_INSTANCE_TIMEOUT_MS}, max ${MAX_SECOND_INSTANCE_TIMEOUT_MS}).`,
      ),
    sessionId: sessionIdField,
  })
  .strict()

const DESCRIPTION = [
  'Deliver a deep link URL (e.g. myapp://open/item) to a running Electron app.',
  'mode "event" (default) requires --allow-eval=main and supportsMainEval: validates that the scheme',
  'is registered via app.isDefaultProtocolClient (unless skipProtocolCheck: true), then emits',
  'open-url on macOS or second-instance on Windows/Linux.',
  'mode "second-instance" needs no eval flag: spawns the launched executable directly (shell: false)',
  'with the URL argument to exercise the real single-instance lock.',
  'Dangerous schemes (javascript:, file:, data:, etc.) are always rejected.',
  'Returns: { ok, session_id, url, scheme, mode, ... }.',
  'Errors: EVAL_REQUIRED (event mode without --allow-eval=main), PROTOCOL_NOT_REGISTERED (scheme not',
  'registered by the app), WAIT_TIMEOUT, TRANSPORT_UNSUPPORTED, LAUNCH_FAILED, NOT_RUNNING, BAD_ARGUMENT.',
].join(' ')

interface SecondInstanceWaitOutcome {
  readonly kind: 'exit' | 'timeout' | 'error'
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly error?: Error
}

function waitForSecondInstance(
  child: SpawnedSecondInstance,
  timeoutMs: number,
  abortSignal: AbortSignal | undefined,
  killGraceMs: number,
): Promise<SecondInstanceWaitOutcome> {
  return new Promise((resolve) => {
    let settled = false
    let exited = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const clearKillTimer = () => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
    }

    const terminateChild = () => {
      try {
        child.kill()
      } catch {
        // Best-effort cleanup of a secondary instance on timeout/abort.
      }
      if (!exited && killTimer === undefined) {
        killTimer = setTimeout(() => {
          killTimer = undefined
          if (exited) return
          try {
            child.kill('SIGKILL')
          } catch {
            // Child may have exited before escalation fired.
          }
        }, killGraceMs)
        killTimer.unref?.()
      }
    }

    const finish = (outcome: SecondInstanceWaitOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      abortSignal?.removeEventListener('abort', onAbort)
      child.off('exit', onExit)
      child.off('error', onError)
      // Keep a no-op error listener so an async spawn failure emitted after timeout/abort
      // never crashes the server with Node's uncaught "Unhandled 'error' event".
      if (outcome.kind !== 'error') {
        child.once('error', () => {
          exited = true
          clearKillTimer()
        })
      }
      if (!exited && outcome.kind === 'timeout') {
        child.once('exit', () => {
          exited = true
          clearKillTimer()
        })
      }
      resolve(outcome)
    }

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      exited = true
      clearKillTimer()
      finish({ kind: 'exit', exitCode: code, signal })
    }
    const onError = (err: Error) => {
      exited = true
      clearKillTimer()
      finish({ kind: 'error', exitCode: null, signal: null, error: err })
    }
    const onAbort = () => {
      terminateChild()
      finish({ kind: 'timeout', exitCode: null, signal: null })
    }
    const timer = setTimeout(() => {
      terminateChild()
      finish({ kind: 'timeout', exitCode: null, signal: null })
    }, timeoutMs)
    timer.unref?.()

    child.once('exit', onExit)
    child.once('error', onError)
    if (abortSignal?.aborted) {
      onAbort()
    } else {
      abortSignal?.addEventListener('abort', onAbort, { once: true })
    }
  })
}

function defaultSpawnProcess(
  command: string,
  args: readonly string[],
  options: SpawnOptions,
): ChildProcess {
  return spawn(command, [...args], options)
}

async function defaultResolveExecutablePath(): Promise<string | undefined> {
  const status = await inspectDefaultElectron()
  return status.ok ? status.executablePath : undefined
}

function buildSecondInstanceEnv(
  launchEnv: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  // Match Playwright's primary launch: an Electron-based MCP host's ELECTRON_RUN_AS_NODE or a
  // host NODE_OPTIONS preload must not reach the app.
  delete env['ELECTRON_RUN_AS_NODE']
  delete env['NODE_OPTIONS']
  if (launchEnv !== undefined) {
    for (const [key, value] of Object.entries(launchEnv)) {
      if (!isDeniedEnvKey(key)) env[key] = value
    }
  }
  return env
}

function filterSafeLaunchArgs(args: readonly string[] | undefined): string[] {
  if (args === undefined || args.length === 0) return []
  const denied = new Set(findDeniedLaunchArgs(args))
  if (denied.size === 0) return [...args]
  const safe: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === undefined) continue
    if (denied.has(arg)) {
      // Space-separated denied switch (e.g. ['--remote-debugging-port', '9222']): skip its value too.
      const next = args[i + 1]
      if (!arg.includes('=') && next !== undefined && !next.startsWith('-')) {
        i += 1
      }
      continue
    }
    safe.push(arg)
  }
  return safe
}

function isOpenUrlEventEvalResult(value: unknown): value is OpenUrlEventEvalResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { ok?: unknown }).ok === 'boolean'
  )
}

/** Build the `electron_open_url` tool with optional test seams. */
export function makeOpenUrlTool(deps: OpenUrlToolDeps = {}): AnyToolDefinition {
  const spawnProc: OpenUrlSpawnProcess = deps.spawnProcess ?? defaultSpawnProcess
  const resolveDefaultExe = deps.resolveDefaultExecutablePath ?? defaultResolveExecutablePath
  const killGraceMs = deps.killGraceMs ?? SECOND_INSTANCE_KILL_GRACE_MS

  return defineTool({
    name: 'electron_open_url',
    title: 'Trigger a deep link URL',
    description: DESCRIPTION,
    inputSchema,
    operationType: 'command',
    handler: async (args, ctx) => {
      const baseMeta = { startedAt: ctx.startedAt, now: ctx.now }
      const validated = validateDeepLinkUrl(args.url)
      if (!validated.ok) {
        return makeError('BAD_ARGUMENT', {
          ...baseMeta,
          message: validated.reason,
          ...(validated.scheme !== undefined ? { details: { scheme: validated.scheme } } : {}),
        })
      }

      const mode = args.mode
      if (mode === 'event' && args.timeoutMs !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...baseMeta,
          message: 'timeoutMs is only supported in mode "second-instance".',
        })
      }
      if (mode === 'second-instance' && args.skipProtocolCheck !== undefined) {
        return makeError('BAD_ARGUMENT', {
          ...baseMeta,
          message: 'skipProtocolCheck is only supported in mode "event".',
        })
      }

      if (mode === 'event') {
        if (!ctx.allowEval) {
          return makeError('EVAL_REQUIRED', {
            ...baseMeta,
            message:
              'electron_open_url in "event" mode executes in the main process; start the server with --allow-eval=main (or bare --allow-eval), or pass mode: "second-instance".',
            next_actions: [
              'Restart the server with --allow-eval=main, or call electron_open_url({ url, mode: "second-instance" }).',
            ],
          })
        }
        const managed = ctx.sessions.resolve(args.sessionId)
        const meta = { ...baseMeta, session_id: managed.id }
        assertCapability(managed.transport, 'supportsMainEval')

        const rawResult = await managed.session.evaluate<unknown>('main', OPEN_URL_EVENT_BODY, {
          url: validated.url,
          scheme: validated.scheme,
          skipProtocolCheck: args.skipProtocolCheck === true,
        })
        if (!isOpenUrlEventEvalResult(rawResult)) {
          return makeError('INTERNAL_ERROR', {
            ...meta,
            message: 'Main-process deep link handler returned an invalid response.',
          })
        }
        if (!rawResult.ok) {
          if (rawResult.reason === 'protocol_not_registered') {
            return makeError('PROTOCOL_NOT_REGISTERED', {
              ...meta,
              message: `URL scheme "${validated.scheme}" is not registered by the running application.`,
              details: {
                scheme: validated.scheme,
                url: sanitizeUrlForDetails(validated.url),
                ...(rawResult.platform !== undefined ? { platform: rawResult.platform } : {}),
              },
              next_actions: [
                'Register the scheme with app.setAsDefaultProtocolClient in the app, or pass skipProtocolCheck: true in unsigned dev builds or headless Linux/CI environments.',
              ],
            })
          }
          return makeError('INTERNAL_ERROR', {
            ...meta,
            message: rawResult.error ?? 'Failed to emit deep link event in main process.',
          })
        }

        const platform =
          typeof rawResult.platform === 'string' ? rawResult.platform : process.platform
        const defaultEvent = platform === 'darwin' ? 'open-url' : 'second-instance'
        return makeSuccess(
          {
            session_id: managed.id,
            url: sanitizeUrlForDetails(validated.url),
            scheme: validated.scheme,
            mode: 'event',
            event: rawResult.event ?? defaultEvent,
            platform,
            handled: rawResult.handled === true,
            default_prevented: rawResult.default_prevented === true,
            protocol_registered: rawResult.registered === true,
          },
          meta,
        )
      }

      // mode === 'second-instance': spawn the launched executable directly without a shell or eval.
      const managed = ctx.sessions.resolve(args.sessionId)
      const meta = { ...baseMeta, session_id: managed.id }
      const launch = managed.launch
      if (launch === undefined) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message:
            'mode "second-instance" requires a session created with electron_launch so the executable path is known; attached or injected sessions have no recorded launch executable.',
          details: { session_id: managed.id },
          next_actions: [
            'Use mode: "event" with --allow-eval=main, or launch the app via electron_launch.',
          ],
        })
      }

      ctx.signal?.throwIfAborted()
      const executablePath = launch.executablePath ?? (await resolveDefaultExe())
      ctx.signal?.throwIfAborted()
      if (executablePath === undefined || executablePath === '') {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message:
            'Could not determine the executable path for this session; launch with an explicit executablePath.',
          details: { session_id: managed.id },
        })
      }

      const spawnArgs: string[] = [
        ...(launch.appPath !== undefined ? [launch.appPath] : []),
        ...(launch.transportArgs ?? []),
        ...filterSafeLaunchArgs(launch.args),
        validated.url,
      ]
      const timeoutMs = args.timeoutMs ?? DEFAULT_SECOND_INSTANCE_TIMEOUT_MS
      const safeUrl = sanitizeUrlForDetails(validated.url)
      let child: SpawnedSecondInstance
      try {
        child = spawnProc(executablePath, spawnArgs, {
          ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
          env: buildSecondInstanceEnv(launch.env),
          stdio: 'ignore',
          shell: false,
          windowsHide: true,
        })
      } catch (err) {
        return makeError('LAUNCH_FAILED', {
          ...meta,
          message: `Failed to spawn secondary instance (${executablePath}): ${
            err instanceof Error ? err.message : String(err)
          }`,
          details: { executable_path: executablePath, url: safeUrl },
        })
      }

      const outcome = await waitForSecondInstance(child, timeoutMs, ctx.signal, killGraceMs)
      ctx.signal?.throwIfAborted()

      if (outcome.kind === 'error') {
        return makeError('LAUNCH_FAILED', {
          ...meta,
          message: `Failed to spawn secondary instance (${executablePath}): ${
            outcome.error?.message ?? 'unknown error'
          }`,
          details: { executable_path: executablePath, url: safeUrl },
        })
      }

      if (outcome.kind === 'timeout') {
        return makeError('WAIT_TIMEOUT', {
          ...meta,
          message: `Secondary instance did not exit within ${timeoutMs}ms and was terminated; the running app may not hold app.requestSingleInstanceLock().`,
          details: {
            pid: child.pid ?? null,
            timeout_ms: timeoutMs,
            timed_out: true,
            url: safeUrl,
          },
          next_actions: [
            'Verify the app calls app.requestSingleInstanceLock() and quits when lock is false, raise timeoutMs, or use mode: "event" with --allow-eval=main.',
          ],
        })
      }

      if (outcome.exitCode !== 0 || outcome.signal !== null) {
        return makeError('LAUNCH_FAILED', {
          ...meta,
          message: `Secondary instance exited abnormally (code=${String(outcome.exitCode)}, signal=${String(outcome.signal)}).`,
          details: {
            executable_path: executablePath,
            pid: child.pid ?? null,
            exit_code: outcome.exitCode,
            signal: outcome.signal,
            url: safeUrl,
          },
        })
      }

      return makeSuccess(
        {
          session_id: managed.id,
          url: sanitizeUrlForDetails(validated.url),
          scheme: validated.scheme,
          mode: 'second-instance',
          pid: child.pid ?? null,
          exited: true,
          exit_code: outcome.exitCode,
          signal: outcome.signal,
          timed_out: false,
        },
        meta,
      )
    },
  })
}

/** The default `electron_open_url` tool registered by the server. */
export const openUrlTool: AnyToolDefinition = makeOpenUrlTool()
