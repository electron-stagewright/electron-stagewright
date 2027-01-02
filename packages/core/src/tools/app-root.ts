/**
 * `--app-root` path confinement shared by every tool that reads, writes, or executes a
 * host path from agent-supplied arguments (`electron_launch`, `electron_set_files`,
 * `electron_drop_file`, `electron_screenshot`).
 *
 * When the operator starts the server with `--app-root`, host access is confined to
 * that directory. Paths are resolved component-by-component following existing and
 * dangling symlinks before `..` segments are collapsed, failing closed on symlink
 * loops or permission errors. Without `--app-root`, paths are unconstrained.
 *
 * @module
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

import { StagewrightError } from '../errors/registry.js'
import { grantPath, hasDirectoryGrant, isNodePermissionDenied } from '../runtime/node-permission.js'

const MAX_SYMLINK_HOPS = 40
const PATH_SEP_SPLIT = sep === '\\' ? /[\\/]+/ : /\/+/

/** Lexical containment check (does not follow symlinks). Rejects `..` escapes without falsely rejecting `..foo`. */
export function isLexicallyWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function isEnoent(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { readonly code?: unknown }).code === 'ENOENT'
  )
}

function splitPathParts(input: string): { readonly root: string; readonly segments: string[] } {
  let full: string
  if (isAbsolute(input)) {
    full = input
  } else if (sep === '\\' && /^[A-Za-z]:/.test(input)) {
    const driveBase = resolve(input.slice(0, 2))
    const tail = input.slice(2)
    full = driveBase.endsWith(sep) ? `${driveBase}${tail}` : `${driveBase}${sep}${tail}`
  } else {
    const cwd = process.cwd()
    full = cwd.endsWith(sep) ? `${cwd}${input}` : `${cwd}${sep}${input}`
  }
  const { root } = parse(full)
  const rest = full.slice(root.length)
  const segments = rest.split(PATH_SEP_SPLIT).filter((seg) => seg.length > 0)
  return { root, segments }
}

/**
 * Resolve `target` left-to-right like the OS kernel: follow symlinks (including dangling ones)
 * before collapsing `..`, normalize platform case via `realpathSync.native`, and fail closed
 * (`undefined`) on symlink loops or non-ENOENT filesystem errors.
 */
export function canonicalizeForConfinement(target: string): string | undefined {
  let { root, segments } = splitPathParts(target)
  let current: string
  // True while `current` is a folder above the ones Node's permission model lets the server read.
  let hidden = false
  try {
    current = realpathSync.native(root)
  } catch (err) {
    hidden = isNodePermissionDenied(err)
    if (!hidden && !isEnoent(err)) return undefined
    current = root
  }

  let hops = 0
  let missingPrefix = false
  const queue = [...segments]

  while (queue.length > 0) {
    const seg = queue.shift()
    if (seg === undefined || seg === '' || seg === '.') continue
    if (seg === '..') {
      if (hidden) return undefined
      current = dirname(current)
      if (missingPrefix) {
        try {
          lstatSync(current)
          missingPrefix = false
        } catch (err) {
          if (!isEnoent(err)) return undefined
        }
      }
      continue
    }

    const next = join(current, seg)
    if (hidden) {
      try {
        current = realpathSync.native(next)
        hidden = false
      } catch (err) {
        if (!isNodePermissionDenied(err)) return undefined
        current = next
      }
      continue
    }
    if (missingPrefix) {
      current = next
      continue
    }

    try {
      const stat = lstatSync(next)
      if (stat.isSymbolicLink()) {
        hops += 1
        if (hops > MAX_SYMLINK_HOPS) return undefined
        const linkTarget = readlinkSync(next)
        if (isAbsolute(linkTarget)) {
          const parsed = splitPathParts(linkTarget)
          try {
            current = realpathSync.native(parsed.root)
          } catch (err) {
            hidden = isNodePermissionDenied(err)
            if (!hidden && !isEnoent(err)) return undefined
            current = parsed.root
          }
          queue.unshift(...parsed.segments)
        } else {
          const linkSegments = linkTarget.split(PATH_SEP_SPLIT).filter((s) => s.length > 0)
          queue.unshift(...linkSegments)
        }
        continue
      }
      current = realpathSync.native(next)
    } catch (err) {
      if (isEnoent(err)) {
        missingPrefix = true
        current = next
        continue
      }
      return undefined
    }
  }

  return hidden ? undefined : current
}

/** Whether `candidate` canonically resolves inside `root` — blocks `..` and symlink escapes. */
export function isWithinRoot(root: string, candidate: string): boolean {
  const canonicalRoot = canonicalizeForConfinement(root)
  const canonicalCandidate = canonicalizeForConfinement(candidate)
  if (canonicalRoot === undefined || canonicalCandidate === undefined) return false
  const rel = relative(canonicalRoot, canonicalCandidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Resolve `candidate` canonically and return it if it lies within at least one of `roots`,
 * or `undefined` when it escapes every root or cannot be canonically resolved.
 */
export function resolveWithinRoots(
  roots: readonly string[],
  candidate: string,
): string | undefined {
  const canonicalCandidate = canonicalizeForConfinement(candidate)
  if (canonicalCandidate === undefined) return undefined
  for (const root of roots) {
    const canonicalRoot = canonicalizeForConfinement(root)
    if (canonicalRoot === undefined) continue
    const rel = relative(canonicalRoot, canonicalCandidate)
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      return canonicalCandidate
    }
  }
  return undefined
}

/**
 * For a refused `candidate`: throw `HOST_PERMISSION_DENIED` when it was refused because the server may
 * not read `root`, which only the operator can fix. Returns when the path itself is at fault.
 */
export function assertRootGranted(root: string, candidate: string): void {
  if (!isLexicallyWithinRoot(root, candidate) || hasDirectoryGrant(root, false)) return
  const resource = grantPath(root)
  throw new StagewrightError(
    'HOST_PERMISSION_DENIED',
    `"${candidate}" cannot be checked: the server's Node permission grants do not cover ${resource}.`,
    { permission: 'FileSystemRead', resource, missing_flags: [`--allow-fs-read=${resource}`] },
  )
}

/**
 * Throw `BAD_ARGUMENT` when any of `paths` escapes the configured `--app-root`.
 * A no-op when `appRoot` is `undefined` (no confinement configured).
 */
export function assertPathsWithinAppRoot(
  appRoot: string | undefined,
  paths: readonly string[],
): void {
  if (appRoot === undefined) return
  for (const candidate of paths) {
    if (!isWithinRoot(appRoot, candidate)) {
      assertRootGranted(appRoot, candidate)
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `File path must resolve within the configured --app-root (${appRoot}); "${candidate}" is outside it.`,
        { app_root: appRoot, path: candidate },
      )
    }
  }
}
