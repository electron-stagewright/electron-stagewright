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
// A Windows drive is a one-letter scheme here, so `C:` and `file:` are both covered.
const ABSOLUTE_OR_SCHEME_PREFIX_RE = /^(?:[A-Za-z][A-Za-z\d+.-]*:|[\\/])/

/**
 * Validate and normalize a project-root-relative path to POSIX form, or return `undefined` if
 * the input is empty, redacted, absolute on POSIX or Windows, drive-relative, UNC, a URL, `.`, or
 * traverses above the project root.
 */
export function sanitizeProjectRelativePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw === REDACTED || raw.includes('\0')) {
    return undefined
  }
  if (ABSOLUTE_OR_SCHEME_PREFIX_RE.test(raw)) return undefined
  const normalized = path.posix.normalize(raw.replace(/\\/g, '/'))
  if (
    ABSOLUTE_OR_SCHEME_PREFIX_RE.test(normalized) ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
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
  if (typeof raw !== 'string' || appRoot === undefined || !path.isAbsolute(raw)) {
    return sanitizeProjectRelativePath(raw)
  }
  // Core joins detected_main onto the app root as given, so a lexical comparison handles symlinks.
  return sanitizeProjectRelativePath(path.relative(appRoot, raw))
}

/** Whether `value`, in either separator style, is `relativePath` or ends with it as whole segments. */
export function endsWithRelativePath(value: unknown, relativePath: string): boolean {
  if (typeof value !== 'string') return false
  return `/${path.posix.normalize(value.replace(/\\/g, '/'))}`.endsWith(`/${relativePath}`)
}
