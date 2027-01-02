/**
 * Scripted MCP session for the electron-vite starter: exercises both `--app-root`
 * build-then-launch (`out/main/index.js`) and `electron_attach` against a Vite dev server.
 * @module
 */

import { type ChildProcess, spawn } from 'node:child_process'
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

function waitForCdpUrl(child: ChildProcess, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let buffer = ''
    const timer = setTimeout(() => {
      cleanup()
      rejectUrl(new Error(`Timed out after ${timeoutMs}ms waiting for Electron CDP endpoint`))
    }, timeoutMs)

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
      child.stderr?.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
    }

    const onError = (err: Error): void => {
      cleanup()
      rejectUrl(err)
    }

    child.stderr?.on('data', onData)
    child.on('exit', onExit)
    child.on('error', onError)
  })
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveStop) => {
    const forceTimer = setTimeout(() => {
      child.kill('SIGKILL')
    }, 3_000)
    child.once('exit', () => {
      clearTimeout(forceTimer)
      resolveStop()
    })
    child.kill('SIGTERM')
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

  try {
    viteServer = await createViteServer({
      configFile: false,
      root: path.join(HERE, 'src', 'renderer'),
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    })
    await viteServer.listen()
    const addr = viteServer.httpServer?.address() as AddressInfo | null | undefined
    if (addr == null || typeof addr === 'string') {
      throw new Error('Failed to determine Vite dev server port')
    }
    const devUrl = `http://127.0.0.1:${addr.port}`
    log(`[dev-server-attach] Vite renderer listening at ${devUrl}.`)

    const electronBin = resolveElectronBinary()
    child = spawn(electronBin, [BUILT_MAIN, '--remote-debugging-port=0'], {
      cwd: HERE,
      env: { ...process.env, ELECTRON_RENDERER_URL: devUrl },
      stdio: ['ignore', 'ignore', 'pipe'],
    })

    const cdpUrl = await waitForCdpUrl(child)
    log(`[dev-server-attach] Attaching to ${cdpUrl}.`)

    const attached = await call(client, 'electron_attach', {
      cdpUrl,
      ...(child.pid !== undefined ? { pid: child.pid } : {}),
    })
    sessionId = attached['session_id'] as string

    await call(client, 'electron_wait_for_selector', {
      sessionId,
      selector: '#ping',
      state: 'visible',
      timeoutMs: 15_000,
    })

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
    log('[dev-server-attach] Verified live Vite dev-server attach + preload IPC.')
  } finally {
    if (sessionId !== undefined) {
      await call(client, 'electron_detach', { sessionId }).catch(() => undefined)
    }
    if (child !== undefined) {
      await stopChild(child).catch(() => undefined)
    }
    if (viteServer !== undefined) {
      await viteServer.close().catch(() => undefined)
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

main().catch((err: unknown) => {
  log(`Scenario FAILED: ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
})
