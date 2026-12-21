import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import { assertInstalledMcpSdkParity } from '../../../scripts/package-smoke.mjs'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function scratch(manifests: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'stagewright-smoke-parity-'))
  dirs.push(dir)
  for (const [relative, version] of Object.entries(manifests)) {
    const file = path.join(dir, 'node_modules', relative, 'package.json')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ version }))
  }
  return dir
}

describe('package smoke MCP SDK parity', () => {
  it('reads the server core resolves, preferring its nested copy over a hoisted one', async () => {
    const dir = await scratch({
      '@electron-stagewright/core/node_modules/@modelcontextprotocol/server': '2.6.1',
      '@modelcontextprotocol/server': '2.5.0',
      '@modelcontextprotocol/client': '2.6.0',
    })
    await expect(assertInstalledMcpSdkParity(dir)).resolves.toEqual({
      server: '2.6.1',
      client: '2.6.0',
    })
  })

  it('fails when the installed server and client differ in major.minor', async () => {
    const dir = await scratch({
      '@modelcontextprotocol/server': '2.7.0',
      '@modelcontextprotocol/client': '2.6.0',
    })
    await expect(assertInstalledMcpSdkParity(dir)).rejects.toThrow(/server@2\.7\.0.*client@2\.6\.0/)
  })
})
