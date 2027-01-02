import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'

import { writeFileSafely } from '../src/safe-write.js'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sw-safe-write-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('writeFileSafely', () => {
  it.skipIf(process.platform === 'win32')(
    'creates private files and keeps the mode of an existing one',
    async () => {
      const target = path.join(dir, 'nested', 'flow.spec.ts')
      await writeFileSafely(target, 'one')
      expect((await stat(target)).mode & 0o777).toBe(0o600)

      await chmod(target, 0o644)
      await writeFileSafely(target, 'two')
      expect((await stat(target)).mode & 0o777).toBe(0o644)
    },
  )

  it('refuses to write through a symlinked parent directory', async () => {
    const real = path.join(dir, 'real')
    const link = path.join(dir, 'link')
    await mkdir(real)
    await symlink(real, link)

    await expect(writeFileSafely(path.join(link, 'out.txt'), 'nope')).rejects.toThrow(
      'symlinked directory',
    )
    expect(await readdir(real)).toEqual([])
  })
})
