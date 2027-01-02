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

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

function isNodeError(err: unknown, code: string): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { readonly code?: unknown }).code === code
  )
}

function isSameRootEntry(probe: string, resolvedRoot: string): boolean {
  if (probe === resolvedRoot) return true
  const probeParent = canonicalizeForConfinement(path.dirname(probe))
  const rootParent = canonicalizeForConfinement(path.dirname(resolvedRoot))
  if (probeParent === undefined || rootParent === undefined || probeParent !== rootParent) {
    return false
  }
  const probeBase = path.basename(probe)
  const rootBase = path.basename(resolvedRoot)
  return CASE_INSENSITIVE_FS
    ? probeBase.toLowerCase() === rootBase.toLowerCase()
    : probeBase === rootBase
}

async function isTrustedSymlinkDir(
  probe: string,
  st: Stats,
  resolvedRoot?: string,
): Promise<boolean> {
  if (resolvedRoot !== undefined && isSameRootEntry(probe, resolvedRoot)) {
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
    const atConfinedRoot =
      isSameRootEntry(probe, resolvedRoot) || (canonRoot !== undefined && probe === canonRoot)
    try {
      const st = await lstat(probe)
      if (st.isSymbolicLink()) {
        if (!(await isTrustedSymlinkDir(probe, st, resolvedRoot))) {
          throw new Error(`Refusing to write inside symlinked directory: ${probe}`)
        }
      } else if (!st.isDirectory()) {
        throw new Error(`Refusing to write inside non-directory path: ${probe}`)
      } else if (
        !atConfinedRoot &&
        canonRoot !== undefined &&
        canonicalizeForConfinement(probe) === canonRoot
      ) {
        break
      }
    } catch (err) {
      if (!isNodeError(err, 'ENOENT')) throw err
      if (!allowMissing) throw err
      if (atConfinedRoot) break
    }
    if (atConfinedRoot) break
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

  const st = await lstat(dir)
  if (st.isSymbolicLink()) {
    if (!(await isTrustedSymlinkDir(dir, st, resolvedRoot))) {
      throw new Error(`Refusing to write inside symlinked directory: ${dir}`)
    }
  } else if (!st.isDirectory()) {
    throw new Error(`Refusing to write inside non-directory path: ${dir}`)
  }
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
    if (!isWithinRoot(confinedRoot, resolved)) {
      throw new Error(`Refusing to write outside confined root (${confinedRoot}): ${targetPath}`)
    }
    const canonRoot = canonicalizeForConfinement(confinedRoot)
    await checkConfinedAncestors(dir, resolvedRoot, canonRoot, true)
  } else {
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
        break
      } catch (err) {
        if (!isNodeError(err, 'ENOENT')) throw err
        const parent = path.dirname(probe)
        if (parent === probe) break
        probe = parent
      }
    }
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
