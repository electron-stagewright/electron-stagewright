/**
 * Scripted MCP session for the electron-vite starter: exercises both `--app-root`
 * build-then-launch (`out/main/index.js`) and `electron_attach` against a Vite dev server.
 * @module
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { createServer as createViteServer, type ViteDevServer } from 'vite-plus'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CORE_ENTRY = fileURLToPath(import.meta.resolve('@electron-stagewright/core'))
const CLI_PATH = path.join(path.dirname(CORE_ENTRY), 'cli.js')
const BUILT_MAIN = path.join(HERE, 'out', 'main', 'index.js')

function log(line: string): void {
  process.stderr.write(`${line}\n`)
}

interface Envelope {
  readonly ok: boolean
  readonly code?: string
  readonly error?: string
  readonly message?: string
  readonly [key: string]: unknown
}

/** Build a clean child env for direct Electron spawn (strips ELECTRON_RUN_AS_NODE). */
export function buildElectronChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  devUrl: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    const isRunAsNode =
      platform === 'win32'
        ? key.toUpperCase() === 'ELECTRON_RUN_AS_NODE'
        : key === 'ELECTRON_RUN_AS_NODE'
    if (isRunAsNode) continue
    env[key] = value
  }
  env['ELECTRON_RENDERER_URL'] = devUrl
  return env
}

/** Launch arguments for Electron dev-server attach, pinning CDP to loopback. */
export function buildDevServerElectronArgs(mainPath: string): readonly string[] {
  return [mainPath, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0']
}

export interface KillProcessTreeOptions {
  readonly runTaskkill?: (exe: string, args: readonly string[]) => number | null
}

const TASKKILL_TIMEOUT_MS = 5_000

function defaultRunTaskkill(exe: string, args: readonly string[]): number | null {
  const res = spawnSync(exe, [...args], {
    shell: false,
    stdio: 'ignore',
    windowsHide: true,
    timeout: TASKKILL_TIMEOUT_MS,
  })
  return res.status
}

/** Terminate an Electron child process tree cleanly on POSIX (process group) and Windows. */
export function killProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform = process.platform,
  opts: KillProcessTreeOptions = {},
): boolean {
  if (child.exitCode !== null || child.signalCode !== null) return false
  if (platform === 'win32') {
    if (child.pid !== undefined) {
      const systemRoot =
        typeof process.env['SystemRoot'] === 'string' && process.env['SystemRoot'] !== ''
          ? process.env['SystemRoot']
          : 'C:\\Windows'
      const exe = path.win32.join(systemRoot, 'System32', 'taskkill.exe')
      const runTaskkill = opts.runTaskkill ?? defaultRunTaskkill
      if (runTaskkill(exe, ['/PID', String(child.pid), '/T', '/F']) === 0) return true
    }
    try {
      return child.kill(signal)
    } catch {
      return false
    }
  }
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal)
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false
    }
  }
  try {
    return child.kill(signal)
  } catch {
    return false
  }
}

export interface StopChildOptions {
  readonly graceMs?: number
  readonly killTimeoutMs?: number
  readonly platform?: NodeJS.Platform
  readonly killTree?: (
    child: ChildProcess,
    signal: NodeJS.Signals,
    platform: NodeJS.Platform,
  ) => boolean
}

/** Stop an Electron child process tree with bounded grace and post-SIGKILL fallback timers. */
export async function stopChild(child: ChildProcess, opts: StopChildOptions = {}): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const graceMs = opts.graceMs ?? 3_000
  const killTimeoutMs = opts.killTimeoutMs ?? 1_000
  const platform = opts.platform ?? process.platform
  const killTree = opts.killTree ?? killProcessTree

  await new Promise<void>((resolveStop) => {
    let settled = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (): void => {
      if (settled) return
      settled = true
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      child.off('exit', finish)
      child.off('close', finish)
      resolveStop()
    }

    const escalate = (): void => {
      if (settled) return
      const killed = killTree(child, 'SIGKILL', platform)
      if (!killed) {
        finish()
        return
      }
      killTimer = setTimeout(finish, killTimeoutMs)
    }

    child.once('exit', finish)
    child.once('close', finish)

    const signaled = killTree(child, 'SIGTERM', platform)
    if (!signaled) {
      escalate()
      return
    }
    graceTimer = setTimeout(escalate, graceMs)
  })
}

/** Error raised when a termination signal aborts the dev-server attach workflow. */
export class SignalAbortError extends Error {
  readonly signal: NodeJS.Signals
  readonly exitCode: number

  constructor(signal: NodeJS.Signals) {
    super(`Aborted by ${signal}`)
    this.name = 'SignalAbortError'
    this.signal = signal
    this.exitCode = signal === 'SIGINT' ? 130 : 143
  }
}

export interface SignalTarget {
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
  off(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown
}

export interface SignalCleanupHandle {
  readonly signal: AbortSignal
  readonly unregister: () => void
}

/** Register SIGINT/SIGTERM cleanup handlers that detach on first trigger and expose an AbortSignal. */
export function registerSignalCleanup(
  onCleanup: (signal: NodeJS.Signals) => void,
  target: SignalTarget = process,
): SignalCleanupHandle {
  const controller = new AbortController()
  let triggered = false
  const unregister = (): void => {
    target.off('SIGINT', onSigint)
    target.off('SIGTERM', onSigterm)
  }
  const handle = (signal: NodeJS.Signals): void => {
    if (triggered) return
    triggered = true
    unregister()
    controller.abort(new SignalAbortError(signal))
    onCleanup(signal)
  }
  const onSigint = (): void => handle('SIGINT')
  const onSigterm = (): void => handle('SIGTERM')
  target.on('SIGINT', onSigint)
  target.on('SIGTERM', onSigterm)
  return { signal: controller.signal, unregister }
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Envelope> {
  const result = await client.callTool({ name, arguments: args })
  const blocks = result.content as ReadonlyArray<{ readonly type: string; readonly text?: string }>
  const first = blocks[0]
  if (first === undefined || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error(`${name}: expected a text content block from the MCP response`)
  }
  const env = JSON.parse(first.text) as Envelope
  if (!env.ok) {
    throw new Error(`${name} failed: ${env.code ?? 'UNKNOWN'} — ${env.error ?? env.message ?? ''}`)
  }
  return env
}

function resolveElectronBinary(): string {
  const requireFromCore = createRequire(CORE_ENTRY)
  const binary = requireFromCore('electron') as unknown
  if (typeof binary !== 'string' || binary === '') {
    throw new Error('Could not resolve the Electron binary from @electron-stagewright/core')
  }
  return binary
}

function waitForCdpUrl(
  child: ChildProcess,
  timeoutMs = 15_000,
  abortSignal?: AbortSignal,
): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    if (abortSignal?.aborted === true) {
      rejectUrl(
        abortSignal.reason instanceof Error
          ? abortSignal.reason
          : new Error('Aborted while waiting for Electron CDP endpoint'),
      )
      return
    }
    let buffer = ''
    const timer = setTimeout(() => {
      cleanup()
      rejectUrl(new Error(`Timed out after ${timeoutMs}ms waiting for Electron CDP endpoint`))
    }, timeoutMs)

    const onAbort = (): void => {
      cleanup()
      rejectUrl(
        abortSignal?.reason instanceof Error
          ? abortSignal.reason
          : new Error('Aborted while waiting for Electron CDP endpoint'),
      )
    }

    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8')
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buffer)
      const url = match?.[1]
      if (url !== undefined) {
        cleanup()
        resolveUrl(url)
      }
    }

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup()
      rejectUrl(
        new Error(
          `Electron exited before opening a CDP endpoint (code=${String(code)}, signal=${String(signal)}): ${buffer.trim()}`,
        ),
      )
    }

    const cleanup = (): void => {
      clearTimeout(timer)
      abortSignal?.removeEventListener('abort', onAbort)
      child.stderr?.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
    }

    const onError = (err: Error): void => {
      cleanup()
      rejectUrl(err)
    }

    abortSignal?.addEventListener('abort', onAbort, { once: true })
    child.stderr?.on('data', onData)
    child.on('exit', onExit)
    child.on('error', onError)
  })
}

async function runBuildThenLaunch(client: Client): Promise<void> {
  let sessionId: string | undefined
  try {
    const launched = await call(client, 'electron_launch', { waitForSelector: '#label' })
    sessionId = launched['session_id'] as string
    const detectedMain = launched['detected_main']
    if (
      typeof detectedMain !== 'string' ||
      !detectedMain.endsWith(path.join('out', 'main', 'index.js'))
    ) {
      throw new Error(
        `Expected detected_main to end with out/main/index.js, got ${String(detectedMain)}`,
      )
    }
    log(`[build-then-launch] Auto-detected ${detectedMain} (session ${sessionId}).`)

    await call(client, 'electron_snapshot', { sessionId })
    await call(client, 'electron_type', {
      sessionId,
      selector: '#label',
      text: 'Built bundle',
    })

    const found = await call(client, 'electron_find', {
      sessionId,
      role: 'button',
      name_contains: 'Ping main process',
    })
    const match = (found['matches'] as ReadonlyArray<{ ref?: number | null }>)[0]
    if (match?.ref == null) throw new Error('Could not find Ping main process button by role/name.')
    await call(client, 'electron_click', { sessionId, ref: match.ref })

    await call(client, 'electron_expect_text', {
      sessionId,
      selector: '#status',
      contains: 'Pong (built): Built bundle',
    })

    const logs = await call(client, 'electron_console_logs', {
      sessionId,
      match: 'electron-vite-pong',
    })
    if ((logs['count'] as number) < 1) {
      throw new Error('Expected at least one electron-vite-pong console entry in built mode.')
    }
    log('[build-then-launch] Verified built bundle + preload IPC.')
  } finally {
    if (sessionId !== undefined) {
      await call(client, 'electron_stop', { sessionId }).catch(() => undefined)
    }
  }
}

async function runAttachToDevServer(client: Client): Promise<void> {
  let viteServer: ViteDevServer | undefined
  let child: ChildProcess | undefined
  let sessionId: string | undefined

  const { signal: abortSignal, unregister: unregisterSignals } = registerSignalCleanup((signal) => {
    process.exitCode = signal === 'SIGINT' ? 130 : 143
    if (child !== undefined) {
      killProcessTree(child, 'SIGKILL')
    }
    if (viteServer !== undefined) {
      void viteServer.close().catch(() => undefined)
    }
  })

  try {
    viteServer = await createViteServer({
      configFile: false,
      root: path.join(HERE, 'src', 'renderer'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    })
    if (abortSignal.aborted) throw abortSignal.reason
    await viteServer.listen()
    if (abortSignal.aborted) throw abortSignal.reason
    const addr = viteServer.httpServer?.address() as AddressInfo | null | undefined
    if (addr == null || typeof addr === 'string') {
      throw new Error('Failed to determine Vite dev server port')
    }
    const devUrl = `http://127.0.0.1:${addr.port}`
    log(`[dev-server-attach] Vite renderer listening at ${devUrl}.`)

    const electronBin = resolveElectronBinary()
    child = spawn(electronBin, [...buildDevServerElectronArgs(BUILT_MAIN)], {
      cwd: HERE,
      detached: process.platform !== 'win32',
      env: buildElectronChildEnv(process.env, devUrl),
      stdio: ['ignore', 'ignore', 'pipe'],
    })

    const cdpUrl = await waitForCdpUrl(child, 15_000, abortSignal)
    if (abortSignal.aborted) throw abortSignal.reason
    log(`[dev-server-attach] Attaching to ${cdpUrl}.`)

    const attached = await call(client, 'electron_attach', {
      cdpUrl,
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
    })
    sessionId = attached['session_id'] as string

    // CDP attach can land mid-navigation from about:blank to the Vite dev URL.
    let selectorReady = false
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (abortSignal.aborted) throw abortSignal.reason
      try {
        await call(client, 'electron_wait_for_selector', {
          sessionId,
          selector: '#ping',
          state: 'visible',
          timeoutMs: 15_000,
        })
        selectorReady = true
        break
      } catch (err) {
        if (abortSignal.aborted) throw abortSignal.reason
        const msg = err instanceof Error ? err.message : String(err)
        const isNavRace =
          msg.includes('RENDERER_NAVIGATED') || msg.includes('Execution context was destroyed')
        if (!isNavRace || attempt === 4) throw err
        await new Promise((r) => setTimeout(r, 150))
      }
    }
    if (!selectorReady) throw new Error('Timed out waiting for #ping after dev-server attach')

    await call(client, 'electron_type', {
      sessionId,
      selector: '#label',
      text: 'Live dev server',
    })

    const found = await call(client, 'electron_find', {
      sessionId,
      role: 'button',
      name_contains: 'Ping main process',
    })
    const match = (found['matches'] as ReadonlyArray<{ ref?: number | null }>)[0]
    if (match?.ref == null) throw new Error('Could not find Ping main process button in dev mode.')
    await call(client, 'electron_click', { sessionId, ref: match.ref })

    await call(client, 'electron_expect_text', {
      sessionId,
      selector: '#status',
      contains: 'Pong (dev-server): Live dev server',
    })
    if (abortSignal.aborted) throw abortSignal.reason
    log('[dev-server-attach] Verified live Vite dev-server attach + preload IPC.')
  } catch (err) {
    if (abortSignal.aborted) throw abortSignal.reason
    throw err
  } finally {
    unregisterSignals()
    try {
      if (sessionId !== undefined) {
        await call(client, 'electron_detach', { sessionId }).catch(() => undefined)
      }
    } finally {
      try {
        if (child !== undefined) {
          await stopChild(child).catch(() => undefined)
        }
      } finally {
        if (viteServer !== undefined) {
          await viteServer.close().catch(() => undefined)
        }
      }
    }
  }
}

async function main(): Promise<void> {
  try {
    await access(BUILT_MAIN)
  } catch {
    throw new Error(
      `Missing ${BUILT_MAIN}. Run "pnpm --filter @electron-stagewright/example-electron-vite build" first.`,
    )
  }

  const transport = new StdioClientTransport({
    command: 'node',
    args: [CLI_PATH, '--app-root', HERE],
  })
  const client = new Client({ name: 'electron-vite-scenario', version: '0.0.0' })
  await client.connect(transport)

  try {
    await runBuildThenLaunch(client)
    await runAttachToDevServer(client)
    log('Scenario passed.')
  } finally {
    await client.close().catch(() => undefined)
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url)
  }
}

if (isDirectExecution()) {
  main().catch((err: unknown) => {
    if (err instanceof SignalAbortError) {
      log(`Scenario aborted (${err.signal}).`)
      process.exitCode = err.exitCode
      return
    }
    log(`Scenario FAILED: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  })
}
