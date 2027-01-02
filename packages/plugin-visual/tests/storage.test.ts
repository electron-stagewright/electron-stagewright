/** Unit tests for the root-confined baseline reader. */

import { execFileSync } from 'node:child_process'
import type * as FsPromises from 'node:fs/promises'
import { mkdtemp, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import { MAX_PNG_BYTES } from '../src/image.js'
import { readConfinedFile, VisualPathError } from '../src/storage.js'

const hooks = vi.hoisted(() => ({ afterRealpath: undefined as (() => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    realpath: async (target: string) => {
      const resolved = await actual.realpath(target)
      await hooks.afterRealpath?.()
      return resolved
    },
  }
})

let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'sw-visual-storage-')))
  await writeFile(path.join(root, 'a.png'), 'inside')
})
afterEach(async () => {
  hooks.afterRealpath = undefined
  await rm(root, { recursive: true, force: true })
})

describe('readConfinedFile', () => {
  it('reads a regular file inside the root', async () => {
    expect((await readConfinedFile(root, 'a.png')).toString()).toBe('inside')
  })

  it.skipIf(process.platform === 'win32')(
    'does not follow a symlink swapped in after the containment check',
    async () => {
      const outside = await mkdtemp(path.join(tmpdir(), 'sw-visual-outside-'))
      await writeFile(path.join(outside, 'secret'), 'outside')
      hooks.afterRealpath = async () => {
        await rm(path.join(root, 'a.png'))
        await symlink(path.join(outside, 'secret'), path.join(root, 'a.png'))
      }
      try {
        await expect(readConfinedFile(root, 'a.png')).rejects.toThrow(VisualPathError)
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    },
  )

  it('refuses another regular file swapped in after the containment check', async () => {
    hooks.afterRealpath = async () => {
      await writeFile(path.join(root, 'b.png'), 'swapped')
      await rename(path.join(root, 'b.png'), path.join(root, 'a.png'))
    }
    await expect(readConfinedFile(root, 'a.png')).rejects.toThrow(VisualPathError)
  })

  it.skipIf(process.platform === 'win32')('does not block on a FIFO swapped in', async () => {
    const target = path.join(root, 'a.png')
    hooks.afterRealpath = async () => {
      await rm(target)
      execFileSync('mkfifo', [target])
    }
    const read = readConfinedFile(root, 'a.png').catch((error: unknown) => error)
    const first = await Promise.race([read, sleep(1_000, 'blocked')])
    // Release a reader that did block, so the worker can exit.
    if (first === 'blocked') await writeFile(target, '')
    expect(first).toBeInstanceOf(VisualPathError)
  })

  it('refuses an oversized file before loading it', async () => {
    await truncate(path.join(root, 'a.png'), MAX_PNG_BYTES + 1)
    // Not `rejects`: a failure would print the whole buffer.
    const outcome = await readConfinedFile(root, 'a.png').then(() => 'read', String)
    expect(outcome).toContain('larger than the')
  })
})
