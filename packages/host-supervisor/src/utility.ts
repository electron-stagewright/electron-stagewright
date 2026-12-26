/**
 * Electron `utilityProcess` transport. The host gets its own process: a native crash ends only the
 * host, at the cost of a slower start and more memory than a worker.
 */

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'

import type { ChannelExit, HostChannel, HostTransport } from './contract.js'
import { minimalEnvironment } from './env.js'

/** Default grace period after `child.kill()` (`SIGTERM`) before forcing termination. */
export const DEFAULT_KILL_GRACE_MS = 2_000

const MAX_TIMER_MS = 2_147_483_647

function unref(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  ;(timer as { unref?: () => void }).unref?.()
  return timer
}

function checkKillGraceMs(value: number | undefined): number | undefined {
  if (value === undefined || (Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_MS)) {
    return value
  }
  throw new RangeError(`killGraceMs must be between 0 and ${MAX_TIMER_MS} ms, not ${value}`)
}

/** Injectable OS primitives for {@link createForceKill} (used in unit tests). */
export interface ForceKillDeps {
  readonly platform?: NodeJS.Platform
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void
  readonly spawnTaskkill?: (
    exe: string,
    args: readonly string[],
    onDone: (code: number | null) => void,
  ) => void
}

const TASKKILL_TIMEOUT_MS = 5_000

function spawnWindowsTaskkill(
  exe: string,
  args: readonly string[],
  onDone: (code: number | null) => void,
): void {
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const finish = (code: number | null) => {
    if (settled) return
    settled = true
    if (timer !== undefined) clearTimeout(timer)
    onDone(code)
  }
  try {
    const killer = spawn(exe, [...args], { shell: false, stdio: 'ignore', windowsHide: true })
    killer.unref()
    timer = setTimeout(() => {
      try {
        killer.kill()
      } catch {
        // Best-effort cleanup of a hung taskkill process.
      }
      finish(null)
    }, TASKKILL_TIMEOUT_MS)
    unref(timer)
    killer.once('error', () => finish(null))
    killer.once('exit', (code) => finish(code))
  } catch {
    finish(null)
  }
}

function sigkill(kill: (pid: number, signal: NodeJS.Signals) => void, pid: number): void {
  try {
    kill(pid, 'SIGKILL')
  } catch {
    // ESRCH (already exited) or EPERM; ignore so escalation cleanup never throws.
  }
}

/**
 * Builds the platform force-killer used when a `utilityProcess` ignores `SIGTERM`.
 * POSIX sends `SIGKILL` to `pid`; Windows runs `taskkill /F /T /PID <pid>` with a
 * `process.kill(pid, 'SIGKILL')` fallback if `taskkill` fails.
 */
export function createForceKill(deps: ForceKillDeps = {}): (pid: number) => void {
  const platform = deps.platform ?? process.platform
  const kill = deps.kill ?? ((pid, signal) => void process.kill(pid, signal))
  const spawnTaskkill = deps.spawnTaskkill ?? spawnWindowsTaskkill
  return (pid: number) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return
    if (platform === 'win32') {
      // Full path avoids searching the working directory before System32.
      const root = process.env['SystemRoot']
      const systemRoot = root && path.win32.isAbsolute(root) ? root : 'C:\\Windows'
      const exe = path.win32.join(systemRoot, 'System32', 'taskkill.exe')
      spawnTaskkill(exe, ['/F', '/T', '/PID', String(pid)], (code) => {
        if (code !== 0) sigkill(kill, pid)
      })
      return
    }
    sigkill(kill, pid)
  }
}

const defaultForceKill = createForceKill()

/** The part of Electron's `UtilityProcess` the transport relies on. */
export interface UtilityProcessLike {
  readonly pid?: number | undefined
  postMessage(message: unknown): void
  on(event: 'spawn', listener: () => void): unknown
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  on(event: 'error', listener: (type: string, location: string, report: string) => void): unknown
  kill(): boolean
}

/** The `utilityProcess.fork` options the transport passes through. */
export interface UtilityForkOptions {
  readonly env?: Record<string, string>
  readonly execArgv?: string[]
  readonly cwd?: string
  readonly stdio?: 'pipe' | 'ignore' | 'inherit'
  readonly serviceName?: string
  readonly allowLoadingUnsignedLibraries?: boolean
}

export interface UtilityProcessTransportOptions {
  /** The host entry: a file that calls `serveHost`. */
  readonly entry: string
  readonly args?: readonly string[]
  /** Shown in the OS task manager and in `app.getAppMetrics()`. */
  readonly serviceName?: string
  /** Defaults to `minimalEnvironment(process.env)`, not the whole parent environment. */
  readonly env?: Record<string, string>
  readonly execArgv?: readonly string[]
  readonly cwd?: string
  readonly stdio?: 'pipe' | 'ignore' | 'inherit'
  /** macOS: lets the hardened runtime load unsigned `.node` and `.dylib` files. Avoid in release builds. */
  readonly allowLoadingUnsignedLibraries?: boolean
  /**
   * How long `kill()` waits after `child.kill()` (`SIGTERM`) before forcing termination
   * via `SIGKILL` (POSIX) or `taskkill /F /T` (Windows). Defaults to {@link DEFAULT_KILL_GRACE_MS}.
   */
  readonly killGraceMs?: number
  /**
   * Electron's `utilityProcess.fork`. Pass it when the main process is bundled (CommonJS, or any
   * build where this package cannot `require('electron')` itself); tests pass a fake.
   */
  readonly fork?: (entry: string, args: string[], options: UtilityForkOptions) => UtilityProcessLike
  /** Replaces the OS force-kill escalation (`SIGKILL` / `taskkill`), for tests. */
  readonly forceKill?: (pid: number) => void
}

function electronFork(
  entry: string,
  args: string[],
  options: UtilityForkOptions,
): UtilityProcessLike {
  // Loaded on first launch, so importing this module never needs Electron.
  const electron = createRequire(import.meta.url)('electron') as {
    utilityProcess?: {
      fork(entry: string, args: string[], options: UtilityForkOptions): UtilityProcessLike
    }
  }
  if (!electron.utilityProcess) {
    throw new Error('utilityProcessTransport must run in the Electron main process')
  }
  return electron.utilityProcess.fork(entry, args, options)
}

export function utilityProcessTransport(options: UtilityProcessTransportOptions): HostTransport {
  const fork = options.fork ?? electronFork
  const defaultKillGraceMs = checkKillGraceMs(options.killGraceMs) ?? DEFAULT_KILL_GRACE_MS
  const forceKill = options.forceKill ?? defaultForceKill
  return {
    launch(): HostChannel {
      const env = options.env ?? minimalEnvironment(process.env)
      const child = fork(options.entry, [...(options.args ?? [])], {
        // Electron reads an empty env as unset and passes the whole parent environment.
        env: Object.keys(env).length > 0 ? env : { HOST_SUPERVISOR_EMPTY_ENV: '1' },
        ...(options.execArgv ? { execArgv: [...options.execArgv] } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.stdio ? { stdio: options.stdio } : {}),
        ...(options.serviceName ? { serviceName: options.serviceName } : {}),
        ...(options.allowLoadingUnsignedLibraries ? { allowLoadingUnsignedLibraries: true } : {}),
      })
      let error: Error | null = null
      let exited = false
      let spawned = false
      let killRequested = false
      let escalationTimer: ReturnType<typeof setTimeout> | null = null
      const exitListeners: Array<(exit: ChannelExit) => void> = []
      let lastExit: ChannelExit | null = null

      child.on('spawn', () => {
        spawned = true
      })
      child.on('error', (type, location) => {
        error = new Error(`The host process hit a fatal ${type} at ${location}`)
      })
      child.on('exit', (code) => {
        if (exited) return
        exited = true
        if (escalationTimer !== null) {
          clearTimeout(escalationTimer)
          escalationTimer = null
        }
        const exit: ChannelExit = error ? { code, error, runtimeFatal: true } : { code }
        lastExit = exit
        for (const listener of exitListeners) listener(exit)
      })

      function armEscalation(graceMs: number): void {
        if (exited || escalationTimer !== null) return
        escalationTimer = unref(
          setTimeout(() => {
            escalationTimer = null
            if (exited) return
            const pid = child.pid
            if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
              try {
                forceKill(pid)
              } catch {
                // Already gone or unreachable; nothing left to escalate.
              }
            }
          }, graceMs),
        )
      }

      return {
        killGraceMs: defaultKillGraceMs,
        send: (message) => child.postMessage(message),
        onMessage: (listener) => void child.on('message', listener),
        onExit: (listener) => {
          if (lastExit !== null) {
            listener(lastExit)
            return
          }
          exitListeners.push(listener)
        },
        kill: (graceMs?: number) => {
          const effectiveGraceMs = checkKillGraceMs(graceMs) ?? defaultKillGraceMs
          if (exited || killRequested) return
          killRequested = true
          // Before 'spawn' Electron's kill() is a no-op that returns false; after 'spawn' a false
          // return means no future 'spawn' event will fire, so arm escalation immediately.
          if (child.kill() || spawned) {
            armEscalation(effectiveGraceMs)
          } else {
            let ran = false
            child.on('spawn', () => {
              if (exited || ran) return
              ran = true
              child.kill()
              armEscalation(effectiveGraceMs)
            })
          }
        },
      }
    },
  }
}

export { minimalEnvironment } from './env.js'
