/**
 * Operator-allowlisted secret env-var resolution (`--allow-secret-env`) and pre-truncation
 * error/result scrubbing for typing tools.
 *
 * Deliberate trade-off: 1–3 char secrets embedded in single-quoted transport errors are not
 * substring-scrubbed to avoid corrupting unrelated error prose (exact leaves and JSON-quoted
 * occurrences are scrubbed for all non-empty lengths).
 *
 * @module
 */

import process from 'node:process'

import type { ErrorResponse } from '../errors/envelope.js'
import { StagewrightError } from '../errors/registry.js'
import type { ToolResult } from '../tools/types.js'

const EXACT_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const PREFIX_WILDCARD_RE = /^[A-Za-z][A-Za-z0-9_]+_\*$/
const FORBIDDEN_ENV_VAR_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype),
])
const REDACTED = '[redacted]'
const MIN_SUBSTRING_SCRUB_LENGTH = 4
const MAX_ENV_VAR_NAME_LENGTH = 256
const MAX_SCRUB_DEPTH = 32

/** Resolves an allowlisted environment variable for typing tools, throwing `BAD_ARGUMENT` on denial. */
export type SecretEnvResolver = (name: string, maxLength: number) => string

/** Whether `name` is a syntactically valid, non-prototype environment variable identifier. */
export function isValidSecretEnvVarName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= MAX_ENV_VAR_NAME_LENGTH &&
    EXACT_ENV_VAR_RE.test(name) &&
    !FORBIDDEN_ENV_VAR_NAMES.has(name)
  )
}

function validateSecretEnvPattern(raw: string): string {
  const pattern = raw.trim()
  if (pattern.length === 0) {
    throw new Error('--allow-secret-env expects non-empty env var names or PREFIX_* patterns')
  }
  if (FORBIDDEN_ENV_VAR_NAMES.has(pattern)) {
    throw new Error(`--allow-secret-env pattern "${pattern}" is not allowed`)
  }
  if (pattern.length <= MAX_ENV_VAR_NAME_LENGTH && EXACT_ENV_VAR_RE.test(pattern)) {
    return pattern
  }
  if (pattern.length <= MAX_ENV_VAR_NAME_LENGTH + 1 && PREFIX_WILDCARD_RE.test(pattern)) {
    return pattern
  }
  throw new Error(
    `Invalid --allow-secret-env pattern "${pattern}": expected an exact env var name (e.g. TEST_PASSWORD) or a namespaced prefix wildcard with at least two characters before "_*" (e.g. E2E_*).`,
  )
}

/**
 * Parse a comma-separated `--allow-secret-env` flag value into validated, deduplicated patterns.
 * Rejects empty entries, bare `*`, `_*`, single-letter wildcards (`A*`, `A_*`), and prototype keys.
 */
export function parseSecretEnvSpec(raw: string): readonly string[] {
  const parts = raw.split(',')
  const validated = parts.map((part) => validateSecretEnvPattern(part))
  return [...new Set(validated)]
}

/** Validate and deduplicate a list of `--allow-secret-env` / `allowSecretEnv` patterns. */
export function normalizeSecretEnvPatterns(
  patterns: readonly string[] | undefined,
): readonly string[] {
  if (patterns === undefined || patterns.length === 0) return []
  return [...new Set(patterns.map((pattern) => validateSecretEnvPattern(pattern)))]
}

/** Case-sensitive check whether `name` is permitted by `patterns`. */
export function isSecretEnvAllowed(name: string, patterns: readonly string[]): boolean {
  if (!isValidSecretEnvVarName(name) || patterns.length === 0) return false
  for (const pattern of patterns) {
    if (pattern.endsWith('_*')) {
      const prefix = pattern.slice(0, -1)
      if (name.startsWith(prefix)) return true
    } else if (pattern === name) {
      return true
    }
  }
  return false
}

/**
 * Build a fail-closed secret environment-variable resolver.
 * Checks syntax and allowlist *before* reading `env` so non-allowlisted vars never create an
 * existence oracle, and omits allowlist patterns from errors to prevent allowlist enumeration.
 */
export function createSecretEnvResolver(
  patterns?: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): SecretEnvResolver {
  const allowed = normalizeSecretEnvPatterns(patterns)
  return (name: string, maxLength: number): string => {
    if (!isValidSecretEnvVarName(name)) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        'Invalid textFromEnv environment variable name.',
        { reason: 'invalid_env_var_name', env_var: name.slice(0, 64) },
        'Pass a valid environment variable identifier (letters, digits, and underscores, e.g. E2E_PASSWORD).',
        ['Pass a valid environment variable name matching /^[A-Za-z_][A-Za-z0-9_]*$/.'],
      )
    }
    if (allowed.length === 0) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        'Secret environment-variable typing is disabled on this server.',
        { reason: 'secret_env_disabled', env_var: name },
        'Start the server with --allow-secret-env <PATTERN> to opt in to textFromEnv.',
        ['Ask the operator to restart the server with --allow-secret-env <NAME_OR_PREFIX_*>.'],
      )
    }
    if (!isSecretEnvAllowed(name, allowed)) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `Environment variable "${name}" is not allowed by the server's --allow-secret-env policy.`,
        { reason: 'secret_env_not_allowed', env_var: name },
        'Only operator-allowlisted environment variables may be read via textFromEnv.',
        [
          'Use an environment variable permitted by --allow-secret-env, or ask the operator to add an allowlist entry for this test secret.',
        ],
      )
    }
    if (!Object.prototype.hasOwnProperty.call(env, name)) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `Allowed environment variable "${name}" is not set.`,
        { reason: 'secret_env_missing', env_var: name },
        `Set ${name} in the server process environment before calling this tool.`,
        [`Export ${name} in the environment that starts the Stagewright server, then retry.`],
      )
    }
    const value = env[name]
    if (typeof value !== 'string') {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `Allowed environment variable "${name}" is not set.`,
        { reason: 'secret_env_missing', env_var: name },
        `Set ${name} in the server process environment before calling this tool.`,
        [`Export ${name} in the environment that starts the Stagewright server, then retry.`],
      )
    }
    if (value.length === 0) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `Allowed environment variable "${name}" is empty.`,
        { reason: 'secret_env_empty', env_var: name },
        'Empty values are rejected for textFromEnv; pass text: "" to clear an input intentionally.',
        [
          `Set a non-empty value for ${name} in the server environment, or pass { text: "" } to clear the input.`,
        ],
      )
    }
    if (value.length > maxLength) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `Allowed environment variable "${name}" exceeds the maximum length (${maxLength}) for this tool.`,
        { reason: 'secret_env_too_long', env_var: name },
        'Shorten the secret or use electron_type, which supports larger text values.',
        [`Ensure ${name} fits within ${maxLength} characters, then retry.`],
      )
    }
    return value
  }
}

function safeEncodeURIComponent(value: string): string | undefined {
  try {
    return encodeURIComponent(value)
  } catch {
    try {
      const wellFormed = value.replace(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
        '\uFFFD',
      )
      return encodeURIComponent(wellFormed)
    } catch {
      return undefined
    }
  }
}

/**
 * Scrub a sensitive typed value from a string in linear time (no regex backtracking).
 * Scrubs exact equality and JSON-quoted representations for any non-empty length, plus raw,
 * JS-escaped (double- and single-quoted), and URL-encoded forms when length >= 4.
 */
export function scrubSecret(text: string, secret: string): string {
  if (secret.length === 0 || text.length === 0) return text
  if (text === secret) return REDACTED
  const jsonQuoted = JSON.stringify(secret)
  let out = text.replaceAll(jsonQuoted, REDACTED)
  if (secret.length < MIN_SUBSTRING_SCRUB_LENGTH) return out

  const candidates = new Set<string>()
  const addCandidate = (value: string | undefined): void => {
    if (value !== undefined && value.length >= MIN_SUBSTRING_SCRUB_LENGTH) {
      candidates.add(value)
    }
  }
  const jsonInner = jsonQuoted.slice(1, -1)
  const controlEscaped = secret
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
  const singleQuoteEscaped = controlEscaped.replaceAll("'", "\\'")
  const urlEncoded = safeEncodeURIComponent(secret)
  const formUrlEncoded = new URLSearchParams([['v', secret]]).toString().slice(2)

  addCandidate(jsonInner)
  addCandidate(singleQuoteEscaped)
  addCandidate(controlEscaped)
  addCandidate(urlEncoded)
  addCandidate(formUrlEncoded)
  addCandidate(secret)

  // Replace longest representations first so shorter substrings do not split longer escaped forms.
  const ordered = [...candidates].sort((a, b) => b.length - a.length)
  for (const needle of ordered) {
    out = out.replaceAll(needle, REDACTED)
  }
  return out
}

function scrubSecretValue(
  value: unknown,
  secret: string,
  seen = new WeakMap<object, unknown>(),
  depth = 0,
): unknown {
  if (typeof value === 'string') return scrubSecret(value, secret)
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_SCRUB_DEPTH) return REDACTED
  const existing = seen.get(value)
  if (existing !== undefined) return existing
  if (Array.isArray(value)) {
    const copy: unknown[] = []
    seen.set(value, copy)
    for (const item of value) copy.push(scrubSecretValue(item, secret, seen, depth + 1))
    return copy
  }
  const copy: Record<string, unknown> = {}
  seen.set(value, copy)
  for (const [key, entry] of Object.entries(value)) {
    let targetKey = scrubSecret(key, secret)
    if (Object.prototype.hasOwnProperty.call(copy, targetKey)) {
      let suffix = 2
      while (Object.prototype.hasOwnProperty.call(copy, `${targetKey}_${suffix}`)) {
        suffix += 1
      }
      targetKey = `${targetKey}_${suffix}`
    }
    // defineProperty keeps literal "__proto__" as an own data property without mutating prototype.
    Object.defineProperty(copy, targetKey, {
      value: scrubSecretValue(entry, secret, seen, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return copy
}

/**
 * Scrub a secret from a thrown error *before* target-error truncation (`shorten()`).
 * Preserves `StagewrightError` classification and Node `ERR_ACCESS_DENIED` metadata while
 * dropping any unscrubbed `cause` chain.
 */
export function scrubSecretFromError(err: unknown, secret: string): unknown {
  if (secret.length === 0) return err
  if (err instanceof StagewrightError) {
    const cloned = new StagewrightError(
      err.code,
      scrubSecret(err.message, secret),
      err.details !== undefined
        ? (scrubSecretValue(err.details, secret) as Record<string, unknown>)
        : undefined,
      err.hint !== undefined ? scrubSecret(err.hint, secret) : undefined,
      err.nextActions !== undefined
        ? err.nextActions.map((action) => scrubSecret(action, secret))
        : undefined,
    )
    if (typeof cloned.stack === 'string') cloned.stack = scrubSecret(cloned.stack, secret)
    return cloned
  }
  if (err instanceof Error) {
    const cloned = new Error(scrubSecret(err.message, secret))
    cloned.name = scrubSecret(err.name, secret)
    if (typeof cloned.stack === 'string') cloned.stack = scrubSecret(cloned.stack, secret)
    const src = err as Error & { code?: unknown; permission?: unknown; resource?: unknown }
    const dst = cloned as Error & { code?: unknown; permission?: unknown; resource?: unknown }
    if ('code' in src && src.code !== undefined) {
      dst.code = typeof src.code === 'string' ? scrubSecret(src.code, secret) : src.code
    }
    if ('permission' in src && src.permission !== undefined) {
      dst.permission =
        typeof src.permission === 'string' ? scrubSecret(src.permission, secret) : src.permission
    }
    if ('resource' in src && src.resource !== undefined) {
      dst.resource =
        typeof src.resource === 'string' ? scrubSecret(src.resource, secret) : src.resource
    }
    return cloned
  }
  return scrubSecret(String(err), secret)
}

/** Defense-in-depth scrubbing over a completed tool response envelope (`error`, `details`, `similar_refs`, `focused`). */
export function scrubSecretFromResult(result: ToolResult, secret: string): ToolResult {
  if (secret.length === 0) return result
  if (!result.ok) {
    const scrubbed: ErrorResponse = {
      ...result,
      error: scrubSecret(result.error, secret),
      hint: scrubSecret(result.hint, secret),
      ...(result.details !== undefined
        ? { details: scrubSecretValue(result.details, secret) as Record<string, unknown> }
        : {}),
      ...(result.next_actions !== undefined
        ? { next_actions: result.next_actions.map((action) => scrubSecret(action, secret)) }
        : {}),
      ...(result.similar_refs !== undefined
        ? {
            similar_refs: result.similar_refs.map((ref) => ({
              ...ref,
              role: scrubSecret(ref.role, secret),
              name: scrubSecret(ref.name, secret),
            })),
          }
        : {}),
    }
    return scrubbed
  }
  const focused = result['focused']
  if (focused !== null && typeof focused === 'object' && !Array.isArray(focused)) {
    const rec = focused as Record<string, unknown>
    return {
      ...result,
      focused: {
        ...rec,
        ...(typeof rec['role'] === 'string' ? { role: scrubSecret(rec['role'], secret) } : {}),
        ...(typeof rec['name'] === 'string' ? { name: scrubSecret(rec['name'], secret) } : {}),
      },
    }
  }
  return result
}
