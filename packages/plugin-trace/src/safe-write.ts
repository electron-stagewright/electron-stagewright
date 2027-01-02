/**
 * Symlink-safe atomic file write and parent-directory guards for trace artifacts and specs.
 *
 * Refuses symlinked targets and untrusted symlinked parent ancestors, writes to a sibling
 * temp file with `O_CREAT | O_EXCL | O_WRONLY` (plus `O_NOFOLLOW` when supported), preserves
 * existing file permissions (defaulting new files to `0o600`), and re-verifies before rename.
 *
 * @module
 */

import { randomBytes } from 'node:crypto'
import { constants as fsConstants, type Stats } from 'node:fs'
import { lstat, mkdir, open, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

import { canonicalizeForConfinement, isWithinRoot } from '@electron-stagewright/core/plugin-sdk'

/** Optional confinement settings for safe file writes and parent-directory creation. */
export interface SafeWriteOptions {
  /** Operator-configured `--app-root`; every write must stay within this directory. */
  readonly confinedRoot?: string
}

function isNodeError(err: unknown, code: string): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { readonly code?: unknown }).code === code
  )
}

async function isSameLstatIdentity(a: string, b: string): Promise<boolean> {
  try {
    const [stA, stB] = await Promise.all([lstat(a, { bigint: true }), lstat(b, { bigint: true })])
    return stA.ino !== 0n && stA.dev === stB.dev && stA.ino === stB.ino
  } catch (err) {
    if (isNodeError(err, 'ERR_ACCESS_DENIED')) throw err
    return false
  }
}

async function isTrustedSymlinkDir(
  probe: string,
  st: Stats,
  resolvedRoot?: string,
): Promise<boolean> {
  if (
    resolvedRoot !== undefined &&
    (probe === resolvedRoot ||
      ((await isSameLstatIdentity(probe, resolvedRoot)) &&
        (await isSameLstatIdentity(path.dirname(probe), path.dirname(resolvedRoot)))))
  ) {
    try {
      return (await stat(probe)).isDirectory()
    } catch (err) {
      if (isNodeError(err, 'ERR_ACCESS_DENIED')) throw err
      return false
    }
  }
  // Allow OS-level top-level root-owned symlinks such as macOS `/tmp -> private/tmp` and `/var`.
  if (process.platform !== 'win32') {
    const parent = path.dirname(probe)
    const fsRoot = path.parse(probe).root
    if (st.uid === 0 && parent === fsRoot && parent !== probe) {
      try {
        return (await stat(probe)).isDirectory()
      } catch (err) {
        if (isNodeError(err, 'ERR_ACCESS_DENIED')) throw err
        return false
      }
    }
  }
  return false
}

async function checkConfinedAncestors(
  dir: string,
  resolvedRoot: string,
  canonRoot: string | undefined,
  allowMissing: boolean,
): Promise<void> {
  let probe = dir
  for (;;) {
    // Only stop early on an exact lexical match to the operator root (or its canonical path);
    // aliases like case-varied or `/private`-prefixed paths keep walking up so untrusted
    // symlinks in any ancestor (e.g. `real-root/up/real-root` or `evil-parent/real-root`) fail.
    const atExactConfinedRoot =
      probe === resolvedRoot || (canonRoot !== undefined && probe === canonRoot)
    try {
      const st = await lstat(probe)
      if (st.isSymbolicLink()) {
        if (!(await isTrustedSymlinkDir(probe, st, resolvedRoot))) {
          throw new Error(`Refusing to write inside symlinked directory: ${probe}`)
        }
      } else if (!st.isDirectory()) {
        throw new Error(`Refusing to write inside non-directory path: ${probe}`)
      }
    } catch (err) {
      if (!isNodeError(err, 'ENOENT')) throw err
      if (!allowMissing) throw err
      if (atExactConfinedRoot) break
    }
    if (atExactConfinedRoot) break
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
}

async function checkUnconfinedAncestors(dir: string, allowMissing: boolean): Promise<void> {
  let probe = dir
  for (;;) {
    try {
      const st = await lstat(probe)
      if (st.isSymbolicLink()) {
        if (!(await isTrustedSymlinkDir(probe, st))) {
          throw new Error(`Refusing to write inside symlinked directory: ${probe}`)
        }
      } else if (!st.isDirectory()) {
        throw new Error(`Refusing to write inside non-directory path: ${probe}`)
      }
    } catch (err) {
      if (isNodeError(err, 'ENOENT')) {
        if (!allowMissing) throw err
      } else if (isNodeError(err, 'ERR_ACCESS_DENIED') && probe !== dir) {
        // Under `node --permission`, ancestors above the granted subtree are unreadable.
        break
      } else {
        throw err
      }
    }
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
}

/** Verify `targetPath` is either missing or a regular file (never a symlink, directory, or FIFO). */
export async function assertSafeWriteTarget(
  targetPath: string,
): Promise<{ readonly mode: number }> {
  try {
    const existing = await lstat(targetPath)
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink target: ${targetPath}`)
    }
    if (existing.isDirectory()) {
      throw new Error(`Refusing to overwrite directory target: ${targetPath}`)
    }
    if (!existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file target: ${targetPath}`)
    }
    return { mode: existing.mode & 0o777 }
  } catch (err) {
    if (isNodeError(err, 'ENOENT')) return { mode: 0o600 }
    throw err
  }
}

/** Re-verify the existing parent directory of `targetPath` against symlink swaps and confinement. */
export async function verifySafeParentDir(
  targetPath: string,
  options?: SafeWriteOptions,
): Promise<void> {
  const confinedRoot = options?.confinedRoot
  if (confinedRoot !== undefined && !isWithinRoot(confinedRoot, targetPath)) {
    throw new Error(`Refusing to write outside confined root (${confinedRoot}): ${targetPath}`)
  }
  const resolved = path.resolve(targetPath)
  const dir = path.dirname(resolved)
  const resolvedRoot = confinedRoot !== undefined ? path.resolve(confinedRoot) : undefined

  if (confinedRoot !== undefined && resolvedRoot !== undefined) {
    if (!isWithinRoot(confinedRoot, resolved) || !isWithinRoot(confinedRoot, dir)) {
      throw new Error(`Refusing to write outside confined root (${confinedRoot}): ${targetPath}`)
    }
    const canonRoot = canonicalizeForConfinement(confinedRoot)
    await checkConfinedAncestors(dir, resolvedRoot, canonRoot, false)
    return
  }

  await checkUnconfinedAncestors(dir, false)
}

/**
 * Ensure the parent directory of `targetPath` exists without traversing untrusted symlinks
 * or escaping `options.confinedRoot`, then re-verify after creation.
 */
export async function ensureSafeParentDir(
  targetPath: string,
  options?: SafeWriteOptions,
): Promise<string> {
  const confinedRoot = options?.confinedRoot
  if (confinedRoot !== undefined && !isWithinRoot(confinedRoot, targetPath)) {
    throw new Error(`Refusing to write outside confined root (${confinedRoot}): ${targetPath}`)
  }
  const resolved = path.resolve(targetPath)
  const dir = path.dirname(resolved)
  const resolvedRoot = confinedRoot !== undefined ? path.resolve(confinedRoot) : undefined

  if (confinedRoot !== undefined && resolvedRoot !== undefined) {
    if (!isWithinRoot(confinedRoot, resolved) || !isWithinRoot(confinedRoot, dir)) {
      throw new Error(`Refusing to write outside confined root (${confinedRoot}): ${targetPath}`)
    }
    const canonRoot = canonicalizeForConfinement(confinedRoot)
    await checkConfinedAncestors(dir, resolvedRoot, canonRoot, true)
  } else {
    await checkUnconfinedAncestors(dir, true)
  }

  await mkdir(dir, { recursive: true })
  await verifySafeParentDir(targetPath, options)
  return dir
}

/** Append UTF-8 content to an existing regular file without creating it or following symlinks. */
export async function appendFileNoFollow(filePath: string, content: string): Promise<void> {
  const info = await lstat(filePath)
  if (info.isSymbolicLink()) {
    throw new Error(`Refusing to append to symlink: ${filePath}`)
  }
  if (!info.isFile()) {
    throw new Error(`Refusing to append to non-regular file: ${filePath}`)
  }
  const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0)
  const handle = await open(filePath, flags)
  try {
    await handle.writeFile(content, 'utf8')
  } finally {
    await handle.close()
  }
}

/** Write UTF-8 text atomically without following symlinks at the target or its parent ancestors. */
export async function writeFileSafely(
  targetPath: string,
  content: string,
  options?: SafeWriteOptions,
): Promise<void> {
  const dir = await ensureSafeParentDir(targetPath, options)
  const resolved = path.resolve(targetPath)
  const { mode: fileMode } = await assertSafeWriteTarget(resolved)

  const tmpName = `.sw-tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const tmpPath = path.join(dir, tmpName)
  const flags =
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0)

  const handle = await open(tmpPath, flags, fileMode)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.close()
    await verifySafeParentDir(targetPath, options)
    await assertSafeWriteTarget(resolved)
    await rename(tmpPath, resolved)
  } catch (err) {
    await handle.close().catch(() => undefined)
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
}
