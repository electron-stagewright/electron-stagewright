/**
 * CDPTransport — raw Chrome DevTools Protocol transport for attaching to an
 * Electron app over `--remote-debugging-port`. It can attach to an existing
 * endpoint or launch an executable-only packaged app and own that process.
 * Implements the connection-pool design
 * from ADR-003: one WebSocket per target (the browser endpoint plus one per
 * page target, opened lazily), a pending map keyed by request id, per-method
 * timeouts, an enabled-domain cache, and `awaitPromise` evaluation — all in
 * {@link CdpConnection}.
 *
 * Capability matrix:
 *
 * - `canLaunch: true` — executable-only packaged launches are spawned with a transport-owned,
 *   loopback-only remote-debugging endpoint.
 * - `canAttach: true` — attach is the primary purpose.
 * - `canInject: false` — InjectorTransport handles the no-pre-flag case.
 * - `canIntercept: true` — the full network seam is wired over the CDP Network domain
 *   (capture + bodies) and Fetch domain (stub): `startNetworkCapture` / `networkEvents` /
 *   `stopNetworkCapture` / `stubNetwork` / `clearNetworkStubs`. Renderer page-target traffic, the
 *   same scope as the Playwright transport.
 * - `canControlClock: false` — the clock seam (the clock plugin's consumer, ADR-017) is not wired
 *   here: CDP's `Emulation.setVirtualTimePolicy` cannot honestly support the full seam (notably
 *   resume-to-real), so the capability stays honest-false until a CDP clock increment lands (the seam
 *   methods reject `NOT_IMPLEMENTED` for a direct caller that bypasses the gate).
 * - `supportsMainEval: false` — the remote-debugging endpoint lists renderer targets only, with no
 *   main-process Node context to evaluate in.
 * - `supportsRendererEval: true` — `Runtime.evaluate` against a page target.
 * - `supportsInteraction: true` — pointer/keyboard input synthesised through
 *   `Input.dispatch*` at eval-resolved element centres, value-setting via
 *   renderer evals, file inputs via `DOM.setFileInputFiles` (see
 *   `cdp-interaction.ts` for the synthesis rules and known deviations from the
 *   Playwright transport).
 * - `supportsSurfaceTargeting: true` — page, webview and iframe targets plus in-process frames are
 *   listed and selectable (ADR-029).
 * - `supportsPinnedEvaluate: true` — renderer `evaluate` honours `expectedSurfaceId`.
 *
 * @module
 */

import type { ChildProcess } from 'node:child_process'
import process from 'node:process'

import { StagewrightError } from '../errors/registry.js'
import { CdpConnection, validateMaxFrameChars, type WebSocketFactory } from './cdp-connection.js'
import { credentialStoreArgs, hasSwitch } from './credential-store.js'
import { findDeniedEnvKeys, findDeniedLaunchArgs } from './launch-args.js'
import { assertLoopbackAttachTarget } from './loopback.js'
import { createKillProcessTree, noProcessTree, type KillProcessTree } from './process-tree.js'
import {
  DISCOVERY_TIMEOUT_MS,
  LAUNCH_BUDGET_MS,
  LAUNCH_POLL_INTERVAL_MS,
  LAUNCH_PROBE_TIMEOUT_MS,
  PROCESS_REAP_BUDGET_MS,
  TRANSPORT_ID,
  asWindowTargets,
  defaultFetchJson,
  defaultKillProcess,
  defaultReserveLoopbackPort,
  defaultSpawnProcess,
  delay,
  formatLoopbackHostForHttp,
  holdGroup,
  httpBaseFromCdpWebSocket,
  ownedGroups,
  processHasExited,
  unsupported,
  waitForProcessExit,
  type CdpSessionDeps,
  type FetchJson,
  type KillProcess,
  type ProcessControl,
  type ReserveLoopbackPort,
  type SpawnProcess,
} from './cdp-helpers.js'
import { CdpSession } from './cdp-session.js'
import type {
  AttachOptions,
  ITransport,
  InjectOptions,
  LaunchOptions,
  StopOptions,
  StopResult,
  TransportCapabilities,
  TransportId,
  TransportSession,
} from './types.js'

export type { FetchJson, KillProcess, ReserveLoopbackPort, SpawnProcess }

/** Options accepted by {@link CDPTransport} — dependency seams for tests. */
export interface CDPTransportOptions {
  /** WebSocket factory override. Defaults to the global WebSocket. */
  readonly wsFactory?: WebSocketFactory
  /** Discovery fetcher override. Defaults to global `fetch` with a bounded signal. */
  readonly fetchJson?: FetchJson
  /** SIGKILL sender override (used by stop escalation). Defaults to `process.kill`. */
  readonly killProcess?: KillProcess
  /** Kills an owned packaged process with its whole tree. Defaults to {@link killProcessTree}. */
  readonly killProcessTree?: KillProcessTree
  /** Packaged-process spawn override. Defaults to `node:child_process.spawn`. */
  readonly spawnProcess?: SpawnProcess
  /** Loopback-port reservation override. Defaults to a short-lived IPv4 TCP listener. */
  readonly reserveLoopbackPort?: ReserveLoopbackPort
  /** Platform override for credential-store and editing-command defaults. Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Packaged-launch poll interval override. */
  readonly launchPollIntervalMs?: number
  /** Default per-method CDP timeout override. */
  readonly defaultMethodTimeoutMs?: number
  /** Upper bound on inbound CDP WebSocket frame length before `JSON.parse()`. Defaults to 32 Mi chars. */
  readonly maxFrameChars?: number
}

export class CDPTransport implements ITransport {
  public readonly id: TransportId = TRANSPORT_ID
  public readonly capabilities: TransportCapabilities = {
    canLaunch: true,
    canAttach: true,
    canInject: false,
    // The full network seam is wired over the CDP Network domain (capture + bodies) and Fetch domain
    // (stub), so the capability is honestly true — every seam method works, none throws NOT_IMPLEMENTED.
    canIntercept: true,
    canControlClock: false,
    canAccessStorage: true,
    // The remote-debugging endpoint exposes renderer targets only; the main-process Node context
    // (application menu, main eval) is unreachable from it.
    canAccessNativeUI: false,
    supportsMainEval: false,
    supportsRendererEval: true,
    supportsInteraction: true,
    supportsSurfaceTargeting: true,
    supportsPinnedEvaluate: true,
  }

  readonly #deps: CdpSessionDeps
  readonly #spawnProcess: SpawnProcess
  readonly #killProcessTree: KillProcessTree
  /** False under an injected spawn, whose fake pids must never reach the exit hook. */
  readonly #spawnsRealProcesses: boolean
  readonly #reserveLoopbackPort: ReserveLoopbackPort
  readonly #launchPollIntervalMs: number

  constructor(opts: CDPTransportOptions = {}) {
    const maxFrameChars =
      opts.maxFrameChars !== undefined ? validateMaxFrameChars(opts.maxFrameChars) : undefined
    this.#deps = {
      wsFactory: opts.wsFactory,
      fetchJson: opts.fetchJson ?? defaultFetchJson,
      killProcess: opts.killProcess ?? defaultKillProcess,
      defaultMethodTimeoutMs: opts.defaultMethodTimeoutMs,
      maxFrameChars,
      platform: opts.platform ?? process.platform,
    }
    this.#spawnProcess = opts.spawnProcess ?? defaultSpawnProcess
    this.#spawnsRealProcesses = opts.spawnProcess === undefined
    // An injected spawn yields a fake child whose pid must never reach a real kill.
    this.#killProcessTree =
      opts.killProcessTree ??
      (opts.spawnProcess === undefined
        ? createKillProcessTree({ platform: this.#deps.platform })
        : noProcessTree)
    this.#reserveLoopbackPort = opts.reserveLoopbackPort ?? defaultReserveLoopbackPort
    this.#launchPollIntervalMs = opts.launchPollIntervalMs ?? LAUNCH_POLL_INTERVAL_MS
  }

  async launch(opts: LaunchOptions): Promise<TransportSession> {
    if (opts.executablePath === undefined || opts.appPath !== undefined) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        'CDP packaged launch requires executablePath and does not accept appPath/main.',
        { transport: TRANSPORT_ID },
      )
    }
    const callerArgs = opts.args ?? []
    const managedSwitch = ['remote-debugging-port', 'remote-debugging-address'].find((name) =>
      hasSwitch(callerArgs, name),
    )
    if (managedSwitch !== undefined) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `CDP packaged launch manages --${managedSwitch}; remove that switch from args.`,
        { transport: TRANSPORT_ID, managed_switch: managedSwitch },
      )
    }
    const deniedArgs = findDeniedLaunchArgs(callerArgs)
    if (deniedArgs.length > 0) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `args may not include restricted runtime/security switches (${deniedArgs.join(', ')}); remove them and retry.`,
        { transport: TRANSPORT_ID, denied_args: deniedArgs },
      )
    }
    if (opts.env !== undefined) {
      const deniedEnv = findDeniedEnvKeys(opts.env)
      if (deniedEnv.length > 0) {
        throw new StagewrightError(
          'BAD_ARGUMENT',
          `env may not set runtime-altering variables (${deniedEnv.join(', ')}); they are refused.`,
          { transport: TRANSPORT_ID, denied_env_keys: deniedEnv },
        )
      }
    }

    const timeoutMs = opts.timeoutMs ?? LAUNCH_BUDGET_MS
    const deadline = Date.now() + timeoutMs
    let port: number
    try {
      port = await this.#reserveLoopbackPort()
    } catch (cause) {
      throw new StagewrightError(
        'LAUNCH_FAILED',
        `Could not reserve a loopback debugging port: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        { transport: TRANSPORT_ID, executable_path: opts.executablePath },
      )
    }
    const storeArgs = credentialStoreArgs(
      callerArgs,
      opts.credentialStore ?? 'testing',
      this.#deps.platform,
    )
    const launchArgs = [
      `--remote-debugging-address=127.0.0.1`,
      `--remote-debugging-port=${port}`,
      ...storeArgs,
      ...callerArgs,
    ]
    let child: ChildProcess
    try {
      child = this.#spawnProcess(opts.executablePath, launchArgs, {
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        env: { ...process.env, ...opts.env },
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
        // Lead a process group on POSIX, so a forced stop reaches every Chromium child.
        detached: this.#deps.platform !== 'win32',
      })
    } catch (cause) {
      throw new StagewrightError(
        'LAUNCH_FAILED',
        `Could not spawn packaged executable: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        { transport: TRANSPORT_ID, executable_path: opts.executablePath },
      )
    }

    const killTree = this.#killProcessTree
    const detached = this.#deps.platform !== 'win32' && child.pid !== undefined
    if (detached && child.pid !== undefined && this.#spawnsRealProcesses) {
      holdGroup(child.pid)
    }
    const release = () => {
      if (child.pid !== undefined) ownedGroups.delete(child.pid)
    }
    const killChild = async (): Promise<boolean> => {
      if (child.pid === undefined) return processHasExited(child) ? false : child.kill('SIGKILL')
      if (processHasExited(child)) {
        // The group can outlive its leader; its id is not reused while members remain.
        return detached ? killTree(child.pid, { exited: true }).catch(() => false) : false
      }
      if (await killTree(child.pid).catch(() => false)) return true
      return child.kill('SIGKILL')
    }

    try {
      const browserWsUrl = await this.#waitForPackagedTarget(child, port, deadline, timeoutMs)
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new StagewrightError(
          'LAUNCH_TIMEOUT',
          `Packaged app did not become driveable within ${timeoutMs}ms.`,
          { transport: TRANSPORT_ID, port, timeout_ms: timeoutMs },
        )
      }
      return await this.#connect(
        {
          cdpUrl: browserWsUrl,
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          timeoutMs: remaining,
        },
        {
          ownsProcess: true,
          kill: killChild,
          release,
          waitForExit: (budgetMs) => waitForProcessExit(child, budgetMs),
          launchSwitches: storeArgs,
        },
      )
    } catch (error) {
      let killed = false
      try {
        killed = await killChild()
      } catch {
        // Preserve the launch failure; cleanup is best-effort when spawning never yielded a pid.
      }
      if (killed) {
        // A failed launch must not leave a child racing the caller's retry. SIGKILL should settle
        // immediately, but still bound the reap wait in case the host delays process notification.
        await waitForProcessExit(child, PROCESS_REAP_BUDGET_MS)
      }
      release()
      throw error
    }
  }

  async attach(opts: AttachOptions): Promise<TransportSession> {
    const pid = opts.pid
    return this.#connect(
      opts,
      pid !== undefined
        ? {
            ownsProcess: false,
            kill: () => {
              this.#deps.killProcess(pid)
              return true
            },
          }
        : { ownsProcess: false },
    )
  }

  async #connect(opts: AttachOptions, processControl: ProcessControl): Promise<TransportSession> {
    // Re-assert the loopback invariant at the transport boundary — the tool schema
    // also enforces it, but a direct API caller must not be able to point the
    // discovery probe at an arbitrary host (see transports/loopback.ts).
    assertLoopbackAttachTarget(TRANSPORT_ID, opts)
    const deadline = opts.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : undefined
    const remainingBudget = (cap: number): number =>
      deadline === undefined ? cap : Math.min(cap, Math.max(0, deadline - Date.now()))
    let httpBase: string
    let browserWsUrl: string

    if (opts.cdpUrl !== undefined) {
      let parsed: URL
      try {
        parsed = new URL(opts.cdpUrl)
      } catch {
        throw new StagewrightError('BAD_ARGUMENT', `Invalid CDP URL: ${opts.cdpUrl}`, {
          transport: TRANSPORT_ID,
        })
      }
      httpBase = httpBaseFromCdpWebSocket(parsed)
      browserWsUrl = opts.cdpUrl
    } else if (opts.port !== undefined) {
      const host = opts.host ?? '127.0.0.1'
      httpBase = `http://${formatLoopbackHostForHttp(host)}:${opts.port}`
      let version: unknown
      try {
        version = await this.#deps.fetchJson(
          `${httpBase}/json/version`,
          Math.max(1, remainingBudget(DISCOVERY_TIMEOUT_MS)),
        )
      } catch (cause) {
        if (cause instanceof StagewrightError && cause.code === 'CDP_MESSAGE_TOO_LARGE') {
          throw cause
        }
        throw new StagewrightError(
          'CDP_DISCONNECTED',
          `Could not reach the CDP endpoint at ${httpBase}/json/version. Is the app running with --remote-debugging-port?`,
          { cause: cause instanceof Error ? cause.message : String(cause) },
        )
      }
      const wsUrl = (version as { webSocketDebuggerUrl?: unknown } | null)?.webSocketDebuggerUrl
      if (typeof wsUrl !== 'string' || wsUrl === '') {
        throw new StagewrightError(
          'CDP_DISCONNECTED',
          `${httpBase}/json/version did not expose a webSocketDebuggerUrl.`,
          { transport: TRANSPORT_ID },
        )
      }
      browserWsUrl = wsUrl
    } else {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        'CDP attach needs port (plus optional host) or cdpUrl; a pid alone is not attachable over CDP.',
        { transport: TRANSPORT_ID },
      )
    }

    assertLoopbackAttachTarget(TRANSPORT_ID, { cdpUrl: browserWsUrl })
    const connectBudget = deadline === undefined ? undefined : Math.max(1, deadline - Date.now())
    const browser = await CdpConnection.open(browserWsUrl, {
      ...(this.#deps.wsFactory !== undefined ? { factory: this.#deps.wsFactory } : {}),
      ...(this.#deps.defaultMethodTimeoutMs !== undefined
        ? { defaultTimeoutMs: this.#deps.defaultMethodTimeoutMs }
        : {}),
      ...(this.#deps.maxFrameChars !== undefined
        ? { maxFrameChars: this.#deps.maxFrameChars }
        : {}),
      ...(connectBudget !== undefined ? { connectTimeoutMs: connectBudget } : {}),
    })
    const session = new CdpSession(browser, httpBase, this.#deps, processControl)

    // Enable live target discovery before /json/list so a window opened mid-attach
    // is never missed between the initial snapshot and the event stream.
    const discoveryBudget = deadline === undefined ? undefined : deadline - Date.now()
    if (discoveryBudget === undefined || discoveryBudget > 0) {
      await session.enableTargetDiscovery(discoveryBudget)
    }

    // Open pooled connections for the targets that already exist so console and
    // dialog capture aggregates across every current window from attach onward.
    // Best-effort: a target that refuses must not fail the attach.
    const listBudget = remainingBudget(DISCOVERY_TIMEOUT_MS)
    if (deadline === undefined || listBudget > 0) {
      try {
        const targets = asWindowTargets(
          await this.#deps.fetchJson(`${httpBase}/json/list`, listBudget),
        )
        if (targets.length > 0) {
          const openAll = Promise.allSettled(targets.map((t) => session.connectionFor(t)))
          if (deadline === undefined) {
            await openAll
          } else {
            const poolBudget = deadline - Date.now()
            if (poolBudget > 0) {
              let timer: ReturnType<typeof setTimeout> | undefined
              await Promise.race([
                openAll,
                new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, poolBudget)
                  timer.unref?.()
                }),
              ])
              if (timer !== undefined) clearTimeout(timer)
            }
          }
        }
      } catch {
        // Discovery hiccups at attach time are tolerated; windowsList retries.
      }
    }

    return session
  }

  async #waitForPackagedTarget(
    child: ChildProcess,
    port: number,
    deadline: number,
    timeoutMs: number,
  ): Promise<string> {
    const httpBase = `http://127.0.0.1:${port}`
    let spawnError: Error | undefined
    let exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined
    const onError = (error: Error) => {
      spawnError = error
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      exit = { code, signal }
    }
    child.once('error', onError)
    child.once('exit', onExit)
    try {
      let lastDiscoveryError: string | undefined
      while (Date.now() < deadline) {
        if (spawnError !== undefined) {
          throw new StagewrightError(
            'LAUNCH_FAILED',
            `Packaged executable failed to start: ${spawnError.message}`,
            { transport: TRANSPORT_ID },
          )
        }
        if (exit !== undefined || processHasExited(child)) {
          throw new StagewrightError(
            'LAUNCH_FAILED',
            'Packaged executable exited before exposing a driveable renderer.',
            {
              transport: TRANSPORT_ID,
              exit_code: exit?.code ?? child.exitCode,
              signal: exit?.signal ?? child.signalCode,
            },
          )
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const versionProbeBudget = Math.min(LAUNCH_PROBE_TIMEOUT_MS, remaining)
        try {
          const version = await this.#deps.fetchJson(`${httpBase}/json/version`, versionProbeBudget)
          const browserWsUrl = (version as { webSocketDebuggerUrl?: unknown } | null)
            ?.webSocketDebuggerUrl
          if (typeof browserWsUrl !== 'string' || browserWsUrl === '') {
            throw new Error('/json/version returned no webSocketDebuggerUrl')
          }
          const listRemaining = deadline - Date.now()
          if (listRemaining <= 0) {
            lastDiscoveryError = 'launch budget elapsed before page-target discovery'
            break
          }
          const targets = asWindowTargets(
            await this.#deps.fetchJson(
              `${httpBase}/json/list`,
              Math.min(LAUNCH_PROBE_TIMEOUT_MS, listRemaining),
            ),
          )
          if (targets.length > 0 && Date.now() <= deadline) return browserWsUrl
          if (Date.now() > deadline) {
            lastDiscoveryError = 'launch budget elapsed during page-target discovery'
            break
          }
          lastDiscoveryError = 'CDP is ready but no page target is open yet'
        } catch (cause) {
          if (cause instanceof StagewrightError && cause.code === 'CDP_MESSAGE_TOO_LARGE') {
            throw cause
          }
          lastDiscoveryError = cause instanceof Error ? cause.message : String(cause)
        }
        const pollRemaining = deadline - Date.now()
        if (pollRemaining > 0) {
          await delay(Math.min(this.#launchPollIntervalMs, pollRemaining))
        }
      }
      throw new StagewrightError(
        'LAUNCH_TIMEOUT',
        `Packaged app did not expose a CDP page target within the launch budget.`,
        {
          transport: TRANSPORT_ID,
          port,
          timeout_ms: timeoutMs,
          ...(lastDiscoveryError !== undefined ? { last_discovery_error: lastDiscoveryError } : {}),
        },
      )
    } finally {
      child.removeListener('error', onError)
      child.removeListener('exit', onExit)
    }
  }

  inject(_opts: InjectOptions): Promise<TransportSession> {
    return Promise.reject(unsupported('inject', 'canInject'))
  }

  async stop(session: TransportSession, opts?: StopOptions): Promise<StopResult> {
    if (session instanceof CdpSession) {
      return session.stopGracefully(opts ?? {})
    }
    await session.dispose()
    return { escalated: false }
  }

  async forceKill(session: TransportSession): Promise<void> {
    if (session instanceof CdpSession) {
      await session.forceKill()
      return
    }
    await session.dispose()
  }
}
