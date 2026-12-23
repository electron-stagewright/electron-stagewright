/**
 * Cross-OS relative path safety helpers for trace-recorded and promoted `detected_main` entries.
 *
 * Host absolute paths, Windows drive/UNC prefixes, parent-directory traversals, NUL bytes, and
 * redacted placeholders are rejected so trace artifacts and promoted replay specs stay portable
 * and never leak host filesystem paths.
 *
 * @module
 */

import path from 'node:path'

const REDACTED = '[redacted]'
const ABSOLUTE_OR_DRIVE_PREFIX_RE = /^(?:[A-Za-z]:|[\\/])/

/**
 * Validate and normalize a project-root-relative path to POSIX form, or return `undefined` if
 * the input is empty, redacted, absolute on POSIX or Windows, drive-relative, UNC, `.`, or
 * traverses above the project root.
 */
export function sanitizeProjectRelativePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw === REDACTED || raw.includes('\0')) {
    return undefined
  }
  if (ABSOLUTE_OR_DRIVE_PREFIX_RE.test(raw)) return undefined
  const normalized = path.posix.normalize(raw.replace(/\\/g, '/'))
  if (
    normalized === '' ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    normalized.endsWith('/')
  ) {
    return undefined
  }
  return normalized
}

/**
 * Convert a launch `detected_main` value into a safe project-root-relative POSIX path without
 * ever storing a host absolute path or redacted placeholder.
 */
export function toProjectRelativeMain(
  raw: unknown,
  appRoot: string | undefined,
): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw === REDACTED || raw.includes('\0')) {
    return undefined
  }
  const direct = sanitizeProjectRelativePath(raw)
  if (direct !== undefined) return direct
  if (appRoot === undefined || !path.isAbsolute(raw)) return undefined
  // Core derives detected_main from path.resolve(appRoot), so lexical path.relative handles
  // symlinked roots without synchronous realpath I/O on the observer hot path.
  const rel = path.relative(path.resolve(appRoot), path.resolve(raw))
  return sanitizeProjectRelativePath(rel)
}
