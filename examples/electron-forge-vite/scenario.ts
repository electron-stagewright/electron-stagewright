/**
 * Scripted MCP session for the Electron Forge (Vite) starter: launches `.vite/build/main.js`
 * via `--app-root` auto-detection and verifies preload IPC and console logs.
 * @module
 */

import { access } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CORE_ENTRY = fileURLToPath(import.meta.resolve('@electron-stagewright/core'))
const CLI_PATH = path.join(path.dirname(CORE_ENTRY), 'cli.js')
const EXPECTED_MAIN = path.join(HERE, '.vite', 'build', 'main.js')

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

async function main(): Promise<void> {
  try {
    await access(EXPECTED_MAIN)
  } catch {
    throw new Error(
      `Missing ${EXPECTED_MAIN}. Run "pnpm --filter @electron-stagewright/example-electron-forge-vite build" first.`,
    )
  }

  const transport = new StdioClientTransport({
    command: 'node',
    args: [CLI_PATH, '--app-root', HERE],
  })
  const client = new Client({ name: 'electron-forge-vite-scenario', version: '0.0.0' })
  await client.connect(transport)

  let sessionId: string | undefined
  try {
    const launched = await call(client, 'electron_launch', { waitForSelector: '#message' })
    sessionId = launched['session_id'] as string
    const detectedMain = launched['detected_main']
    if (
      typeof detectedMain !== 'string' ||
      !detectedMain.endsWith(path.join('.vite', 'build', 'main.js'))
    ) {
      throw new Error(
        `Expected detected_main to end with .vite/build/main.js, got ${String(detectedMain)}`,
      )
    }
    log(`Launched via --app-root auto-detection: ${detectedMain} (session ${sessionId}).`)

    const snap = await call(client, 'electron_snapshot', { sessionId })
    const tree = snap['snapshot'] as
      | { entries?: ReadonlyArray<{ role?: string; name?: string }> }
      | undefined
    log(`Snapshot captured ${(tree?.entries ?? []).length} elements.`)

    await call(client, 'electron_type', {
      sessionId,
      selector: '#message',
      text: 'Hello from Forge',
    })

    const found = await call(client, 'electron_find', {
      sessionId,
      role: 'button',
      name_contains: 'Send via IPC',
    })
    const match = (found['matches'] as ReadonlyArray<{ ref?: number | null; name?: string }>)[0]
    if (match?.ref == null) throw new Error('Could not find the Send via IPC button by role/name.')
    await call(client, 'electron_click', { sessionId, ref: match.ref })

    await call(client, 'electron_expect_text', {
      sessionId,
      selector: '#status',
      contains: 'Echo (electron-forge-vite): Hello from Forge',
    })

    const logs = await call(client, 'electron_console_logs', {
      sessionId,
      match: 'forge-ipc-replied',
    })
    const count = logs['count'] as number
    if (count < 1) throw new Error(`Expected >= 1 forge-ipc-replied log, got ${count}`)
    log(`Verified preload IPC round-trip and ${count} matching console message(s).`)

    log('Scenario passed.')
  } finally {
    if (sessionId !== undefined) {
      await call(client, 'electron_stop', { sessionId }).catch(() => undefined)
    }
    await client.close().catch(() => undefined)
  }
}

main().catch((err: unknown) => {
  log(`Scenario FAILED: ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
})
