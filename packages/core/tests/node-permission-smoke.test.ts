/**
 * Real-Electron smoke for the built server under `node --permission` with the grants documented in
 * the security model guide: the app runs unrestricted, and paths outside the grants are refused.
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1`.
 *
 * @module
 */

import { realpathSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterEach, describe, expect, it } from 'vite-plus/test'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = realpathSync.native(path.resolve(HERE, '..', '..', '..'))
const CLI_ENTRY = path.join(REPO_ROOT, 'packages', 'core', 'dist', 'cli.js')

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function startServer(networkFlags: readonly string[]) {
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
  const client = new Client({ name: 'node-permission-smoke', version: '0.0.0' })
  cleanups.push(() => client.close())
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        '--permission',
        ...[REPO_ROOT, project, artifacts].map((dir) => `--allow-fs-read=${dir}`),
        ...[artifacts, profile].map((dir) => `--allow-fs-write=${dir}`),
        '--allow-child-process',
        ...networkFlags,
        CLI_ENTRY,
        '--app-root',
        project,
        '--screenshot-dir',
        artifacts,
        '--allow-eval=main',
      ],
      env: { ...env, TMPDIR: artifacts, TEMP: artifacts, TMP: artifacts },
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
  return { client, call, project, artifacts, outside, launchArgs }
}

describe('server under node --permission (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'refuses paths outside the grants, then drives an unrestricted app',
    async () => {
      const { call, project, artifacts, outside, launchArgs } = await startServer(['--allow-net'])

      expect(await call('electron_launch', { main: path.join(outside, 'main.js') })).toMatchObject({
        code: 'HOST_PERMISSION_DENIED',
        details: { permission: 'FileSystemRead' },
      })
      // Node follows links out of a granted folder; --app-root is what refuses this one.
      expect(
        await call('electron_launch', { main: path.join(project, 'link', 'main.js') }),
      ).toMatchObject({ code: 'BAD_ARGUMENT' })

      expect(await call('electron_launch', launchArgs)).toMatchObject({ ok: true })
      const shot = await call('electron_screenshot')
      expect(shot).toMatchObject({ ok: true, path: expect.any(String) })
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
    'names the missing network grant and keeps serving',
    async () => {
      const { client, call, launchArgs } = await startServer([])
      expect(await call('electron_launch', launchArgs)).toMatchObject({
        code: 'HOST_PERMISSION_DENIED',
        details: { missing_flags: ['--allow-net'] },
      })
      expect((await client.listTools()).tools.length).toBeGreaterThan(0)
    },
    60_000,
  )
})
