/**
 * Symlink-safe atomic file write for generated trace artifacts and Playwright specs.
 *
 * Refuses symlinked targets and symlinked parent directories, writes to a fixed-length sibling
 * temp file with `O_CREAT | O_EXCL | O_WRONLY` (plus `O_NOFOLLOW` when supported), preserves
 * existing file permissions (defaulting new files to `0o600`), and atomically renames.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

/** Write UTF-8 text atomically without following symlinks at the target or its parent directory. */
export async function writeFileSafely(targetPath: string, content: string): Promise<void> {
  const resolved = path.resolve(targetPath)
  const dir = path.dirname(resolved)

  // Refuse a direct symlinked parent directory before creating or writing inside it.
  try {
    const dirStat = await lstat(dir)
    if (dirStat.isSymbolicLink()) {
      throw new Error(`Refusing to write inside symlinked directory: ${dir}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }

  await mkdir(dir, { recursive: true })

  let fileMode = 0o600
  try {
    const existing = await lstat(resolved)
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink target: ${resolved}`)
    }
    if (existing.isDirectory()) {
      throw new Error(`Refusing to overwrite directory target: ${resolved}`)
    }
    fileMode = existing.mode & 0o777
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }

  const tmpName = `.sw-tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const tmpPath = path.join(dir, tmpName)
  const flags =
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0)

  const handle = await open(tmpPath, flags, fileMode)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.close()
    try {
      const existing = await lstat(resolved)
      if (existing.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink target: ${resolved}`)
      }
      if (existing.isDirectory()) {
        throw new Error(`Refusing to overwrite directory target: ${resolved}`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    await rename(tmpPath, resolved)
  } catch (err) {
    await handle.close().catch(() => undefined)
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
}
