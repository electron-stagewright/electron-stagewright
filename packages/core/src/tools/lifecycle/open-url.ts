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
 *   session's executable directly with `[...appArgs, url]` (`shell: false`) to
 *   exercise the app's real single-instance lock, and waits boundedly for the
 *   secondary process to exit.
 *
 * @module
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { EventEmitter } from 'node:events'

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import { assertCapability } from '../../transports/index.js'
import { sessionIdField } from '../schema.js'
import { type AnyToolDefinition, defineTool } from '../types.js'

/** Default wait (ms) for a secondary process to hand off and exit in `second-instance` mode. */
const DEFAULT_SECOND_INSTANCE_TIMEOUT_MS = 5_000
/** Upper bound (ms) for `second-instance` wait so it stays well under the dispatch backstop. */
const MAX_SECOND_INSTANCE_TIMEOUT_MS = 30_000

/** RFC 3986 URL scheme syntax. */
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/
/** ASCII control characters (including NUL, CR, LF) that must never reach argv or events. */
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/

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
  'devtools',
  'view-source',
  'filesystem',
])

/** Result of {@link validateDeepLinkUrl}. */
export type DeepLinkValidation =
  | { readonly ok: true; readonly url: string; readonly scheme: string }
  | { readonly ok: false; readonly reason: string; readonly scheme?: string }

/**
 * Validate a caller-supplied deep link URL. Rejects empty strings, control characters,
 * malformed URLs, non-RFC-3986 schemes, and dangerous/browser-internal schemes.
 */
export function validateDeepLinkUrl(rawUrl: string): DeepLinkValidation {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0) {
    return { ok: false, reason: 'URL must not be empty.' }
  }
  if (trimmed !== rawUrl || CONTROL_CHAR_PATTERN.test(rawUrl)) {
    return {
      ok: false,
      reason: 'URL must not contain leading/trailing whitespace or control characters.',
    }
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, reason: `Malformed URL: "${rawUrl}".` }
  }
  const scheme = parsed.protocol.endsWith(':')
    ? parsed.protocol.slice(0, -1).toLowerCase()
    : parsed.protocol.toLowerCase()
  if (!SCHEME_PATTERN.test(scheme)) {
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
 * `(scheme, process.execPath, [entry])` signature when unpackaged) and emits the
 * platform's native deep-link event (`open-url` on macOS, `second-instance` on
 * Windows/Linux).
 */
export const OPEN_URL_EVENT_BODY = `
const app = electronApp && electronApp.app;
if (!app) return { ok: false, reason: 'app_unavailable', error: 'electron.app is unavailable in this main process.' };
const scheme = arg.scheme;
const url = arg.url;
const platform = process.platform;
let registered = false;
if (typeof app.isDefaultProtocolClient === 'function') {
  try {
    registered = !!app.isDefaultProtocolClient(scheme);
  } catch {}
  if (!registered && !app.isPackaged) {
    const candidates = [];
    if (Array.isArray(process.argv) && typeof process.argv[1] === 'string' && process.argv[1] !== '') {
      candidates.push(process.argv[1]);
    }
    if (typeof app.getAppPath === 'function') {
      try {
        const appPath = app.getAppPath();
        if (typeof appPath === 'string' && appPath !== '' && candidates.indexOf(appPath) < 0) {
          candidates.push(appPath);
        }
      } catch {}
    }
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
const handled =
  platform === 'darwin'
    ? app.emit('open-url', event, url)
    : app.emit('second-instance', event, [process.execPath, url], process.cwd(), {});
return {
  ok: true,
  handled: !!handled,
  default_prevented: defaultPrevented,
  event: eventName,
  platform,
  registered,
};
`

/** Fixed read-only main-process probe to recover `process.execPath` for default-runtime launches. */
const EXEC_PATH_PROBE_BODY = `
return typeof process.execPath === 'string' && process.execPath !== '' ? process.execPath : null;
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
}

const inputSchema = z
  .object({
    url: z
      .string()
      .min(1)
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
        'Skip the app.isDefaultProtocolClient(scheme) check in "event" mode (for unsigned dev builds where the OS does not persist protocol handlers). Default false.',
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
  'registered by the app), TRANSPORT_UNSUPPORTED, LAUNCH_FAILED, NOT_RUNNING, BAD_ARGUMENT.',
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
  abortSignal?: AbortSignal,
): Promise<SecondInstanceWaitOutcome> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (outcome: SecondInstanceWaitOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      abortSignal?.removeEventListener('abort', onAbort)
      child.off('exit', onExit)
      child.off('error', onError)
      resolve(outcome)
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish({ kind: 'exit', exitCode: code, signal })
    }
    const onError = (err: Error) => {
      finish({ kind: 'error', exitCode: null, signal: null, error: err })
    }
    const onAbort = () => {
      try {
        child.kill()
      } catch {
        // Best-effort cleanup of a secondary instance on cancellation.
      }
      finish({ kind: 'timeout', exitCode: null, signal: null })
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Best-effort cleanup so a non-single-instance app does not leak a stray window.
      }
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

/** Build the `electron_open_url` tool with optional test seams. */
export function makeOpenUrlTool(deps: OpenUrlToolDeps = {}): AnyToolDefinition {
  const spawnProc: OpenUrlSpawnProcess = deps.spawnProcess ?? defaultSpawnProcess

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

        const result = await managed.session.evaluate<OpenUrlEventEvalResult>(
          'main',
          OPEN_URL_EVENT_BODY,
          {
            url: validated.url,
            scheme: validated.scheme,
            skipProtocolCheck: args.skipProtocolCheck === true,
          },
        )
        if (!result.ok) {
          if (result.reason === 'protocol_not_registered') {
            return makeError('PROTOCOL_NOT_REGISTERED', {
              ...meta,
              message: `URL scheme "${validated.scheme}" is not registered by the running application.`,
              details: {
                scheme: validated.scheme,
                url: validated.url,
                ...(result.platform !== undefined ? { platform: result.platform } : {}),
              },
              next_actions: [
                'Register the scheme with app.setAsDefaultProtocolClient in the app, or pass skipProtocolCheck: true in unsigned dev builds.',
              ],
            })
          }
          return makeError('INTERNAL_ERROR', {
            ...meta,
            message: result.error ?? 'Failed to emit deep link event in main process.',
          })
        }

        return makeSuccess(
          {
            session_id: managed.id,
            url: validated.url,
            scheme: validated.scheme,
            mode: 'event',
            event: result.event ?? 'open-url',
            platform: result.platform ?? process.platform,
            handled: result.handled === true,
            default_prevented: result.default_prevented === true,
            protocol_registered: result.registered === true,
          },
          meta,
        )
      }

      // mode === 'second-instance': spawn the launched executable directly without a shell.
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

      let executablePath = launch.executablePath
      if (executablePath === undefined && managed.transport.capabilities.supportsMainEval) {
        const probed = await managed.session.evaluate<string | null>('main', EXEC_PATH_PROBE_BODY)
        if (typeof probed === 'string' && probed !== '') {
          executablePath = probed
        }
      }
      if (executablePath === undefined) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message:
            'Could not determine the executable path for this session; launch with an explicit executablePath or a main-eval transport.',
          details: { session_id: managed.id },
        })
      }

      const spawnArgs: string[] = [
        ...(launch.appPath !== undefined ? [launch.appPath] : []),
        ...(launch.args ?? []),
        validated.url,
      ]
      const timeoutMs = args.timeoutMs ?? DEFAULT_SECOND_INSTANCE_TIMEOUT_MS
      const child = spawnProc(executablePath, spawnArgs, {
        ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      })
      const outcome = await waitForSecondInstance(child, timeoutMs, ctx.signal)
      ctx.signal?.throwIfAborted()

      if (outcome.kind === 'error') {
        return makeError('LAUNCH_FAILED', {
          ...meta,
          message: `Failed to spawn secondary instance (${executablePath}): ${
            outcome.error?.message ?? 'unknown error'
          }`,
          details: { executable_path: executablePath, url: validated.url },
        })
      }

      return makeSuccess(
        {
          session_id: managed.id,
          url: validated.url,
          scheme: validated.scheme,
          mode: 'second-instance',
          pid: child.pid ?? null,
          exited: outcome.kind === 'exit',
          exit_code: outcome.exitCode,
          signal: outcome.signal,
          timed_out: outcome.kind === 'timeout',
        },
        meta,
      )
    },
  })
}

/** The default `electron_open_url` tool registered by the server. */
export const openUrlTool: AnyToolDefinition = makeOpenUrlTool()
