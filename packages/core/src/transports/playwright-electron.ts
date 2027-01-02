/**
 * PlaywrightElectronTransport — the default, uses Playwright's experimental
 * `_electron.launch()` API. Playwright is declared as an OPTIONAL peer
 * dependency, so this module never imports it statically; the SDK is loaded
 * lazily inside `launch()`. Consumers that install `@electron-stagewright/core`
 * without `playwright` can still import the package and inspect the capability
 * matrix; only invoking `launch()` will surface a `TRANSPORT_UNSUPPORTED` error
 * with a clear remediation hint.
 *
 * ## Capability decisions
 *
 * - `canLaunch: true` — Playwright `_electron.launch()` is the primary purpose.
 * - `canAttach: false` — Playwright's `_electron` does NOT expose an attach API
 *   in the published surface; attach is provided by CDPTransport instead. The
 *   capability matrix reflects the upstream API rather than the broader
 *   Stagewright transport contract.
 * - `canInject: false` — Injector is its own transport.
 * - `canIntercept: true` — renderer network traffic is observable via Playwright's
 *   `page.on('requestfinished'|'requestfailed')` (the capture seam) AND modifiable via
 *   `page.route` (the stub seam: fulfill/abort) — both halves of "intercept".
 * - `canControlClock: true` — deterministic virtual time via Playwright's `page.clock` (install /
 *   freeze / advance / resume); the clock seam's first consumer (the clock plugin, ADR-017).
 * - `canAccessStorage: true` — cookies + the storage snapshot via the page `BrowserContext` (the
 *   storage seam, ADR-018).
 * - `canAccessNativeUI: true` — read/invoke native UI (application menu, notification capture, and
 *   launch-time tray read + event invocation) via the transport-owned native-UI seam (ADR-019/020).
 * - `supportsMainEval: true` — `electronApp.evaluate()`.
 * - `supportsRendererEval: true` — `page.evaluate()`.
 * - `supportsSurfaceTargeting: true` — roots and nested renderer frames can be
 *   discovered and selected with opaque session-lifetime ids.
 * - `supportsPinnedEvaluate: true` — renderer `evaluate` honours `expectedSurfaceId`.
 *
 * @module
 */

import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { StagewrightError } from '../errors/registry.js'
import {
  credentialStoreSetup,
  ensureProfileDir,
  type EnsureProfileDir,
} from './credential-store.js'
import { findDeniedEnvKeys, findDeniedLaunchArgs } from './launch-args.js'
import { buildInstrumentationShim } from './native-instrumentation.js'
import type { PWElectron, PWElectronApp, PWPage } from './playwright-electron-api.js'
import { killProcessTree, noProcessTree, type KillProcessTree } from './process-tree.js'
import {
  STOP_GRACEFUL_BUDGET_MS,
  TRANSPORT_ID,
  closeWithinBudget,
  removeShimDir,
} from './pw-helpers.js'
import {
  assertLaunchTarget,
  buildPlaywrightLaunchOptions,
  playwrightLaunchSwitches,
  electronRuntimeMissing,
  isLaunchTimeoutError,
  isMissingElectronRuntime,
  loadPlaywrightElectron,
  type LoadPlaywrightElectronDeps,
  type PlaywrightElectronTransportOptions,
  type PlaywrightLaunchOptions,
} from './pw-launch.js'
import { PlaywrightSession } from './pw-session.js'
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

export { buildPlaywrightLaunchOptions, loadPlaywrightElectron }
export type {
  LoadPlaywrightElectronDeps,
  PlaywrightElectronTransportOptions,
  PlaywrightLaunchOptions,
}

export class PlaywrightElectronTransport implements ITransport {
  public readonly id: TransportId = TRANSPORT_ID
  private readonly loadElectron: () => Promise<PWElectron>
  private readonly windowRecoveryBudgetMs: number | undefined
  private readonly platform: NodeJS.Platform
  private readonly killTree: KillProcessTree
  private readonly spawnsRealProcesses: boolean
  private readonly ensureProfileDir: EnsureProfileDir

  constructor(opts: PlaywrightElectronTransportOptions = {}) {
    this.loadElectron = opts.loadElectron ?? loadPlaywrightElectron
    this.windowRecoveryBudgetMs = opts.windowRecoveryBudgetMs
    this.platform = opts.platform ?? process.platform
    this.spawnsRealProcesses = opts.loadElectron === undefined
    // An injected loader yields a fake app whose pid must never reach a real kill.
    this.killTree =
      opts.killProcessTree ?? (this.spawnsRealProcesses ? killProcessTree : noProcessTree)
    this.ensureProfileDir =
      opts.ensureProfileDir ?? (this.spawnsRealProcesses ? ensureProfileDir : async () => {})
  }

  public readonly capabilities: TransportCapabilities = {
    canLaunch: true,
    // Playwright's _electron does not expose an attach API in its public
    // surface. Attach is provided by CDPTransport.
    canAttach: false,
    canInject: false,
    // Renderer network traffic is observable via page.on(requestfinished|requestfailed) and modifiable
    // via page.route; the network capture and stubbing seams consume this capability.
    canIntercept: true,
    canControlClock: true,
    canAccessStorage: true,
    // The application menu is readable from the main process via electronApp.evaluate (a fixed serializer,
    // not agent JS), so the native-UI read seam is honestly implemented here.
    canAccessNativeUI: true,
    supportsMainEval: true,
    supportsRendererEval: true,
    supportsInteraction: true,
    supportsSurfaceTargeting: true,
    supportsPinnedEvaluate: true,
  }

  async launch(opts: LaunchOptions): Promise<TransportSession> {
    if (opts.instrumentNative === true && opts.appPath === undefined) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        'instrumentNative requires appPath; executablePath-only launches cannot be wrapped with launch-time native instrumentation.',
        { transport: TRANSPORT_ID },
      )
    }
    if (opts.args !== undefined) {
      const deniedArgs = findDeniedLaunchArgs(opts.args, this.platform)
      if (deniedArgs.length > 0) {
        throw new StagewrightError(
          'BAD_ARGUMENT',
          `args may not include restricted runtime/security switches (${deniedArgs.join(', ')}); remove them and retry.`,
          { transport: TRANSPORT_ID, denied_args: deniedArgs },
        )
      }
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
    assertLaunchTarget(opts)
    const store = credentialStoreSetup(opts, this.platform)
    if (store.profileDir !== undefined) await this.ensureProfileDir(store.profileDir)
    const electron = await this.loadElectron()
    // Launch-time native instrumentation (ADR-020): when opted in (and we own the main entry), launch a
    // generated shim main that installs the Tray hook before the app's real main, so a startup-created
    // tray is observable. The real main is embedded in the shim; the shim replaces appPath as args[0].
    let shimDir: string | undefined
    let effectiveOpts = opts
    if (opts.instrumentNative === true && opts.appPath !== undefined) {
      shimDir = await mkdtemp(join(tmpdir(), 'sw-instrument-'))
      try {
        const shimPath = join(shimDir, 'stagewright-shim.cjs')
        await writeFile(shimPath, buildInstrumentationShim(opts.appPath), 'utf8')
        effectiveOpts = { ...opts, appPath: shimPath }
      } catch (cause) {
        // mkdtemp succeeded but writing the shim failed (disk full, permissions). Remove the temp dir
        // now so the cleanup guarantee holds on this path too, not only on the launch/firstWindow paths.
        await removeShimDir(shimDir)
        const message = cause instanceof Error ? cause.message : String(cause)
        throw new StagewrightError(
          'INTERNAL_ERROR',
          `Failed to write the launch-time instrumentation shim: ${message}`,
          { transport: TRANSPORT_ID, appPath: opts.appPath },
        )
      }
    }
    const launchOpts = buildPlaywrightLaunchOptions(effectiveOpts, this.platform, store.args)
    // One budget covers both phases; Playwright would otherwise grant timeoutMs to each.
    const deadline = opts.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : undefined
    let app: PWElectronApp
    try {
      app = await electron.launch(launchOpts)
    } catch (cause) {
      await removeShimDir(shimDir)
      if (cause instanceof StagewrightError) throw cause
      const message = cause instanceof Error ? cause.message : String(cause)
      if (opts.executablePath === undefined && isMissingElectronRuntime(message)) {
        throw electronRuntimeMissing(
          'package_missing',
          'The electron package is not resolvable by the server process.',
          { appPath: opts.appPath ?? '' },
        )
      }
      const isTimeout = isLaunchTimeoutError(cause, message)
      throw new StagewrightError(
        isTimeout ? 'LAUNCH_TIMEOUT' : 'LAUNCH_FAILED',
        `Playwright launch failed: ${message}`,
        { transport: TRANSPORT_ID, appPath: opts.appPath ?? opts.executablePath ?? '' },
      )
    }
    let initialPage: PWPage
    try {
      initialPage = await app.firstWindow(
        deadline !== undefined ? { timeout: Math.max(1, deadline - Date.now()) } : undefined,
      )
    } catch (cause) {
      // A failed launch can leave the app half-open, and Playwright's close() can then hang.
      try {
        await closeWithinBudget(app, STOP_GRACEFUL_BUDGET_MS, this.killTree).catch(() => {})
      } finally {
        await removeShimDir(shimDir)
      }
      const message = cause instanceof Error ? cause.message : String(cause)
      const isTimeout = isLaunchTimeoutError(cause, message)
      throw new StagewrightError(
        isTimeout ? 'LAUNCH_TIMEOUT' : 'LAUNCH_FAILED',
        `Playwright did not report an initial window: ${message}`,
        { transport: TRANSPORT_ID, appPath: opts.appPath ?? opts.executablePath ?? '' },
      )
    }
    // Reuse the window we already awaited for console capture, so launch makes a
    // single firstWindow() call rather than one here and one in the session.
    return new PlaywrightSession(
      app,
      initialPage,
      this.windowRecoveryBudgetMs,
      {
        instrumented: shimDir !== undefined,
        ...(shimDir !== undefined ? { shimDir } : {}),
        launchSwitches: playwrightLaunchSwitches(opts, this.platform, store.args),
      },
      this.killTree,
    )
  }

  attach(_opts: AttachOptions): Promise<TransportSession> {
    return Promise.reject(
      new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'PlaywrightElectronTransport does not support attach; use CDPTransport for attach-to-running.',
        { transport: TRANSPORT_ID, capability: 'canAttach' },
      ),
    )
  }

  inject(_opts: InjectOptions): Promise<TransportSession> {
    return Promise.reject(
      new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        'PlaywrightElectronTransport does not support inject; use InjectorTransport.',
        { transport: TRANSPORT_ID, capability: 'canInject' },
      ),
    )
  }

  async stop(session: TransportSession, opts?: StopOptions): Promise<StopResult> {
    if (session instanceof PlaywrightSession) {
      return session.stopGracefully(opts ?? {})
    }
    await session.dispose()
    return { escalated: false }
  }

  async forceKill(session: TransportSession): Promise<void> {
    if (session instanceof PlaywrightSession) {
      await session.forceKill()
      return
    }
    await session.dispose()
  }
}
