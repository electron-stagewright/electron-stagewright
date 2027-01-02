/**
 * Real-Electron smoke for the built server under `node --permission`. The flags are read from the
 * profiles in the security model guide, so a profile that stops working fails here.
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1`.
 *
 * @module
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { killProcessTree } from '../src/transports/process-tree.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = realpathSync.native(path.resolve(HERE, '..', '..', '..'))
const CLI_ENTRY = path.join(REPO_ROOT, 'packages', 'core', 'dist', 'cli.js')

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The arguments of the first command block after `marker` in the guide. */
async function documentedArgs(marker: string): Promise<string[]> {
  const guide = await readFile(path.join(REPO_ROOT, 'docs', 'guides', 'security-model.md'), 'utf8')
  const block = /```bash\r?\n([\s\S]*?)```/.exec(guide.slice(guide.indexOf(marker)))?.[1]
  if (!guide.includes(marker) || block === undefined) throw new Error(`No "${marker}" in the guide`)
  return block.split(/\s+/).filter((arg) => arg !== '' && arg !== '\\' && arg !== 'node')
}

async function startServer(name: 'Launch' | 'Attach', withoutFlags: readonly string[] = []) {
  // Grants match real paths, so the temp folder is resolved first.
  const base = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'sw-permission-')))
  cleanups.push(() => rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  const project = path.join(base, 'project')
  const profile = path.join(project, 'profile')
  const artifacts = path.join(base, 'artifacts')
  const outside = path.join(base, 'outside')
  await cp(path.join(HERE, 'fixtures', 'minimal-electron'), project, { recursive: true })
  await writeFile(path.join(project, 'package.json'), '{"type":"module"}')
  for (const dir of [profile, artifacts, outside]) await mkdir(dir)
  await writeFile(path.join(outside, 'main.js'), '')
  await symlink(outside, path.join(project, 'link'), 'dir')

  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== 'NODE_OPTIONS',
    ),
  )
  const folders: ReadonlyArray<readonly [string, string]> = [
    ['/abs/tools/node_modules/@electron-stagewright/core/dist/cli.js', CLI_ENTRY],
    ['/abs/tools', REPO_ROOT],
    ['/abs/my-app/.sw-profile', profile],
    ['/abs/my-app', project],
    ['/abs/sw-artifacts', artifacts],
  ]
  const documented = await documentedArgs(`**${name} profile.**`)
  if (name === 'Launch') {
    if (process.platform === 'linux') documented.splice(1, 0, ...(await documentedArgs('On Linux')))
    env['TMPDIR'] = env['TEMP'] = env['TMP'] = artifacts
  }
  const args = documented
    .filter((arg) => !withoutFlags.includes(arg))
    .map((arg) => {
      const match = folders.find(([placeholder]) => arg.endsWith(placeholder))
      return match === undefined ? arg : arg.slice(0, -match[0].length) + match[1]
    })
  expect(args.join(' ')).not.toContain('/abs/')
  const client = new Client({ name: 'node-permission-smoke', version: '0.0.0' })
  cleanups.push(() => client.close())
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [...args, '--allow-eval=main'],
      env,
      stderr: 'ignore',
    }),
  )
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { content } = await client.callTool({ name, arguments: args })
    const [first] = content
    if (first?.type !== 'text') throw new Error(`${name} returned no text content`)
    return JSON.parse(first.text) as Record<string, unknown>
  }
  const launchArgs = {
    main: path.join(project, 'main.js'),
    args: [`--user-data-dir=${profile}`],
  }
  return { client, call, project, artifacts, outside, profile, launchArgs }
}

/** Start the fixture outside the server, as the attach profile expects, and return its debug port. */
async function spawnFixture(project: string, profile: string): Promise<number> {
  const electronPath = (await import('electron')).default as unknown as string
  const app: ChildProcess = spawn(
    electronPath,
    [path.join(project, 'main.js'), '--remote-debugging-port=0', `--user-data-dir=${profile}`],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  const exited = new Promise((resolve) => app.once('exit', resolve))
  cleanups.push(async () => {
    if (app.pid === undefined || app.exitCode !== null || app.signalCode !== null) return
    await killProcessTree(app.pid)
    await exited
  })
  return new Promise<number>((resolve, reject) => {
    let stderr = ''
    app.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      const port = /DevTools listening on ws:\/\/[^/]+:(\d+)\//.exec(stderr)?.[1]
      if (port !== undefined) resolve(Number(port))
    })
    app.once('error', reject)
    app.once('exit', (code) =>
      reject(new Error(`Electron exited (${code}) before DevTools:\n${stderr}`)),
    )
  })
}

describe('server under node --permission (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'refuses paths outside the grants, then drives an unrestricted app',
    async () => {
      const { call, project, artifacts, outside, launchArgs } = await startServer('Launch')

      expect(await call('electron_launch', { main: path.join(outside, 'main.js') })).toMatchObject({
        code: 'HOST_PERMISSION_DENIED',
        details: { permission: 'FileSystemRead' },
      })
      // Node follows links out of a granted folder; --app-root is what refuses this one.
      expect(
        await call('electron_launch', { main: path.join(project, 'link', 'main.js') }),
      ).toMatchObject({ code: 'BAD_ARGUMENT' })

      const launched = await call('electron_launch', launchArgs)
      expect(launched, JSON.stringify(launched)).toMatchObject({ ok: true })
      const shot = await call('electron_screenshot')
      expect(shot, JSON.stringify(shot)).toMatchObject({ ok: true, path: expect.any(String) })
      expect(path.dirname(String(shot['path']))).toBe(artifacts)
      expect((await stat(String(shot['path']))).size).toBeGreaterThan(0)
      expect(
        await call('electron_eval_main', {
          code: 'return [process.env.NODE_OPTIONS ?? null, process.permission === undefined]',
        }),
      ).toMatchObject({ ok: true, result: [null, true] })
      expect(await call('electron_stop')).toMatchObject({ ok: true })
    },
    90_000,
  )

  it.skipIf(!RUN_E2E)(
    'attaches without child processes and keeps links out of the artifact folder',
    async () => {
      const { call, project, artifacts, outside, profile } = await startServer('Attach')
      const attached = await call('electron_attach', { port: await spawnFixture(project, profile) })
      expect(attached, JSON.stringify(attached)).toMatchObject({ ok: true })
      const shot = await call('electron_screenshot')
      expect(shot, JSON.stringify(shot)).toMatchObject({ ok: true, path: expect.any(String) })
      expect(path.dirname(String(shot['path']))).toBe(artifacts)

      // Node would follow this link out of the grants; --app-root is what refuses it.
      await symlink(outside, path.join(artifacts, 'link'), 'dir')
      expect(
        await call('electron_screenshot', { path: path.join(artifacts, 'link', 'shot.png') }),
      ).toMatchObject({ code: 'BAD_ARGUMENT' })
      expect(await readdir(outside)).toEqual(['main.js'])
      expect(await call('electron_detach')).toMatchObject({ ok: true })
    },
    90_000,
  )

  it.skipIf(!RUN_E2E)(
    'names the missing network grant and keeps serving',
    async () => {
      const { client, call, launchArgs } = await startServer('Launch', ['--allow-net'])
      expect(await call('electron_launch', launchArgs)).toMatchObject({
        code: 'HOST_PERMISSION_DENIED',
        details: { missing_flags: ['--allow-net'] },
      })
      expect((await client.listTools()).tools.length).toBeGreaterThan(0)
    },
    60_000,
  )
})
