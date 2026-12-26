import {
  chmod,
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

import { afterEach, describe, expect, it } from 'vite-plus/test'

import { writeFileSafely } from '../src/safe-write.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-safe-write-'))
  tempDirs.push(dir)
  return dir
}

describe('writeFileSafely', () => {
  it('writes new files atomically with 0o600 mode on POSIX and preserves existing modes', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'nested', 'spec.json')

    await writeFileSafely(target, '{"v":1}\n')
    expect(await readFile(target, 'utf8')).toBe('{"v":1}\n')
    if (process.platform !== 'win32') {
      expect((await stat(target)).mode & 0o777).toBe(0o600)
      await chmod(target, 0o644)
      await writeFileSafely(target, '{"v":2}\n')
      expect((await stat(target)).mode & 0o777).toBe(0o644)
    }
    expect((await readdir(path.dirname(target))).filter((n) => n.startsWith('.sw-tmp-'))).toEqual(
      [],
    )
  })

  it('refuses a symlinked parent directory', async () => {
    const dir = await makeTempDir()
    const realSub = path.join(dir, 'real')
    const linkSub = path.join(dir, 'link')
    await mkdir(realSub)
    await symlink(realSub, linkSub)

    await expect(writeFileSafely(path.join(linkSub, 'out.txt'), 'nope')).rejects.toThrow(
      'symlinked directory',
    )
  })

  it('refuses overwriting a symlink target or a directory target without leaving temp files', async () => {
    const dir = await makeTempDir()
    const victim = path.join(dir, 'victim.txt')
    const linkTarget = path.join(dir, 'link.txt')
    const dirTarget = path.join(dir, 'folder')
    await writeFile(victim, 'original', 'utf8')
    await symlink(victim, linkTarget)
    await mkdir(dirTarget)

    await expect(writeFileSafely(linkTarget, 'overwrite')).rejects.toThrow('symlink target')
    expect(await readFile(victim, 'utf8')).toBe('original')

    await expect(writeFileSafely(dirTarget, 'overwrite')).rejects.toThrow('directory target')
    expect((await readdir(dir)).filter((n) => n.startsWith('.sw-tmp-'))).toEqual([])
  })
})
