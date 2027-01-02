/**
 * Support for running the server under Node's permission model (`node --permission`).
 *
 * @module
 */

import { realpathSync } from 'node:fs'
import { join } from 'node:path'

import { StagewrightError } from '../errors/registry.js'

/** Permission flags Node copies into children. `true` means the value may be a separate argument. */
const PERMISSION_FLAGS: ReadonlyMap<string, boolean> = new Map([
  ['--permission', false],
  ['--permission-audit', false],
  ['--allow-addons', false],
  ['--allow-child-process', false],
  ['--allow-ffi', false],
  ['--allow-fs-read', true],
  ['--allow-fs-vfs', false],
  ['--allow-fs-write', true],
  ['--allow-inspector', false],
  ['--allow-net', false],
  ['--allow-openssl-store', false],
  ['--allow-wasi', false],
  ['--allow-worker', false],
])

const SCOPE_FLAGS = { child: '--allow-child-process', net: '--allow-net' } as const

/** One parsed token from `NODE_OPTIONS`, keeping its raw slice for lossless reconstruction. */
export interface NodeOptionToken {
  readonly raw: string
  readonly value: string
}

interface PermissionFlagMatch {
  readonly normalizedName: string
  readonly takesValue: boolean
  readonly hasEquals: boolean
  readonly isAllowEnv: boolean
  readonly optionalValue: boolean
}

/**
 * Tokenize `NODE_OPTIONS` following Node's `ParseNodeOptionsEnvVar` rules: only ASCII space
 * separates tokens, double quotes toggle quoted mode, and backslashes escape only inside double
 * quotes. Unterminated quotes consume to end of string without throwing.
 */
export function parseNodeOptions(raw: string | undefined): readonly NodeOptionToken[] {
  if (raw === undefined || raw.length === 0) return []
  const tokens: NodeOptionToken[] = []
  let i = 0
  const len = raw.length
  while (i < len) {
    while (i < len && raw[i] === ' ') i += 1
    if (i >= len) break
    const start = i
    let value = ''
    let inQuotes = false
    while (i < len) {
      const ch = raw.charAt(i)
      if (!inQuotes && ch === ' ') break
      if (ch === '"') {
        inQuotes = !inQuotes
        i += 1
        continue
      }
      if (inQuotes && ch === '\\' && i + 1 < len) {
        value += raw.charAt(i + 1)
        i += 2
        continue
      }
      value += ch
      i += 1
    }
    // Node's ParseNodeOptionsEnvVar drops empty tokens (e.g. standalone `""`).
    if (value.length > 0) tokens.push({ raw: raw.slice(start, i), value })
  }
  return tokens
}

function isOptionToken(value: string): boolean {
  return value.startsWith('-') && value.length > 1
}

function nodeOptionsKeys(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  return platform === 'win32'
    ? Object.keys(env).filter((key) => key.toUpperCase() === 'NODE_OPTIONS')
    : env['NODE_OPTIONS'] !== undefined
      ? ['NODE_OPTIONS']
      : []
}

/** Read `NODE_OPTIONS` from `env`, collecting case-insensitive keys on Windows. */
export function readNodeOptions(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') return env['NODE_OPTIONS']
  const values: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === 'NODE_OPTIONS' && value !== undefined && value !== '') {
      values.push(value)
    }
  }
  return values.length > 0 ? values.join(' ') : undefined
}

function matchPermissionFlag(arg: string): PermissionFlagMatch | undefined {
  if (!arg.startsWith('--')) return undefined
  const eqIndex = arg.indexOf('=')
  const hasEquals = eqIndex !== -1
  const rawName = hasEquals ? arg.slice(0, eqIndex) : arg
  const normalizedName = rawName.replaceAll('_', '-')
  const takesValue = PERMISSION_FLAGS.get(normalizedName)
  if (takesValue !== undefined) {
    return { normalizedName, takesValue, hasEquals, isAllowEnv: false, optionalValue: false }
  }
  if (normalizedName === '--allow-env') {
    return { normalizedName, takesValue: false, hasEquals, isAllowEnv: true, optionalValue: true }
  }
  if (normalizedName.startsWith('--no-')) {
    const positive = `--${normalizedName.slice('--no-'.length)}`
    if (PERMISSION_FLAGS.get(positive) === false) {
      return {
        normalizedName,
        takesValue: false,
        hasEquals,
        isAllowEnv: false,
        optionalValue: false,
      }
    }
    if (positive === '--allow-env') {
      return {
        normalizedName,
        takesValue: false,
        hasEquals,
        isAllowEnv: true,
        optionalValue: false,
      }
    }
  }
  return undefined
}

/** Whether `argv` leaves either `--permission` or `--permission-audit` enabled. */
export function enablesPermissionModel(argv: readonly string[]): boolean {
  let permission = false
  let audit = false
  for (let i = 0; i < argv.length; i += 1) {
    const match = matchPermissionFlag(argv[i] ?? '')
    if (match === undefined) continue
    if (match.normalizedName === '--permission') permission = true
    else if (match.normalizedName === '--no-permission') permission = false
    else if (match.normalizedName === '--permission-audit') audit = true
    else if (match.normalizedName === '--no-permission-audit') audit = false
    if (match.takesValue && !match.hasEquals) i += 1
  }
  return permission || audit
}

/** Whether audit-only mode is active after combining `NODE_OPTIONS` and CLI `execArgv`. */
export function isPermissionAuditMode(execArgv: readonly string[], nodeOptions?: string): boolean {
  let audit = false
  const scan = (args: readonly string[]): void => {
    for (let i = 0; i < args.length; i += 1) {
      const match = matchPermissionFlag(args[i] ?? '')
      if (match === undefined) continue
      if (match.normalizedName === '--permission-audit') audit = true
      else if (match.normalizedName === '--no-permission-audit') audit = false
      if (match.takesValue && !match.hasEquals) i += 1
    }
  }
  if (nodeOptions !== undefined) {
    const tokens = parseNodeOptions(nodeOptions)
    // Node stops parsing NODE_OPTIONS at a leading non-option token without failing startup.
    if (tokens[0] !== undefined && isOptionToken(tokens[0].value)) {
      scan(tokens.map((token) => token.value))
    }
  }
  scan(execArgv)
  return audit
}

/** Return deduplicated normalized permission flag names found in `NODE_OPTIONS`, in first-seen order. */
export function findPermissionFlagsInNodeOptions(nodeOptions: string | undefined): string[] {
  const tokens = parseNodeOptions(nodeOptions)
  const seen = new Set<string>()
  const found: string[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined) continue
    const match = matchPermissionFlag(token.value)
    if (match === undefined) continue
    if (!seen.has(match.normalizedName)) {
      seen.add(match.normalizedName)
      found.push(match.normalizedName)
    }
    if (match.takesValue && !match.hasEquals) {
      i += 1
    } else if (match.optionalValue && !match.hasEquals) {
      const next = tokens[i + 1]
      if (next !== undefined && !next.value.startsWith('-')) i += 1
    }
  }
  return found
}

const STARTUP_NODE_OPTIONS = readNodeOptions(process.env)
// Audit mode denies nothing, yet `permission.has()` answers false. Read before the flags are stripped.
const AUDIT_ONLY = isPermissionAuditMode(process.execArgv, STARTUP_NODE_OPTIONS)
const STARTUP_NODE_OPTIONS_PERMISSION_FLAGS: readonly string[] =
  findPermissionFlagsInNodeOptions(STARTUP_NODE_OPTIONS)

/** Normalized permission flags detected in `NODE_OPTIONS` when this module loaded. */
export function getStartupNodeOptionsPermissionFlags(): readonly string[] {
  return STARTUP_NODE_OPTIONS_PERMISSION_FLAGS
}

/** Single-line warning describing permission flags detected in `NODE_OPTIONS`. */
export function formatNodeOptionsPermissionWarning(flags: readonly string[]): string {
  return (
    `NODE_OPTIONS contains Node permission flag(s) (${flags.join(', ')}). ` +
    'Permission flags in NODE_OPTIONS are unsupported and can widen or disable CLI --permission grants; ' +
    'they are stripped before spawning child processes. Pass --permission flags directly on the node command line.'
  )
}

/** The error Node's permission model raises. */
type NodePermissionDenial = Error & { readonly permission?: string; readonly resource?: string }

/** Whether Node's permission model raised `err`. The operating system's EACCES/EPERM do not count. */
export function isNodePermissionDenied(err: unknown): err is NodePermissionDenial {
  return err instanceof Error && 'code' in err && err.code === 'ERR_ACCESS_DENIED'
}

/**
 * Describe a denial as `HOST_PERMISSION_DENIED`. `missing_flags` names a filesystem grant only when
 * `serverNeedsPath` is set: any other refused path may come from the caller, and must not be offered.
 */
export function hostPermissionDenied(
  err: NodePermissionDenial,
  opts: { readonly operation?: string; readonly serverNeedsPath?: boolean } = {},
): StagewrightError {
  const resource = err.resource ?? ''
  // Node's message always names the flag; socket denials carry no `permission`.
  const flag = /--allow-[a-z-]+/.exec(err.message)?.[0]
  let missing = flag
  if (flag?.startsWith('--allow-fs-') === true) {
    missing = opts.serverNeedsPath === true && resource !== '' ? `${flag}=${resource}` : undefined
  }
  return new StagewrightError(
    'HOST_PERMISSION_DENIED',
    `${opts.operation !== undefined ? `${opts.operation}: ` : ''}${err.message}${resource !== '' ? ` Refused: ${resource}` : ''}`,
    {
      permission: err.permission ?? null,
      resource: err.resource ?? null,
      ...(missing !== undefined ? { missing_flags: [missing] } : {}),
    },
  )
}

/** For a `catch` that reads any failure as "missing": a denial says nothing about that. */
export function rethrowNodePermissionDenied(err: unknown): void {
  if (isNodePermissionDenied(err)) throw err
}

/** Remove the permission flags from `execArgv` in place, keeping every other argument. */
export function stripPermissionFlags(execArgv: string[]): void {
  const kept: string[] = []
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i] ?? ''
    const match = matchPermissionFlag(arg)
    if (match === undefined) {
      kept.push(arg)
    } else if (match.takesValue && !match.hasEquals) {
      i += 1
    } else if (match.optionalValue && !match.hasEquals) {
      const next = execArgv[i + 1]
      if (next !== undefined && !next.startsWith('-')) i += 1
    }
  }
  execArgv.splice(0, execArgv.length, ...kept)
}

function filterNodeOptions(
  nodeOptions: string | undefined,
  opts: { readonly onlyAllowEnv?: boolean } = {},
): { readonly value: string | undefined; readonly modified: boolean } {
  const tokens = parseNodeOptions(nodeOptions)
  if (tokens.length === 0) return { value: undefined, modified: false }
  const onlyAllowEnv = opts.onlyAllowEnv === true
  const kept: string[] = []
  let modified = false
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined) continue
    const match = matchPermissionFlag(token.value)
    if (match === undefined) {
      kept.push(token.raw)
      continue
    }
    if (onlyAllowEnv && !match.isAllowEnv) {
      kept.push(token.raw)
      if (match.takesValue && !match.hasEquals) {
        const nextToken = tokens[i + 1]
        if (nextToken !== undefined) {
          kept.push(nextToken.raw)
          i += 1
        }
      }
      continue
    }
    modified = true
    if (match.takesValue && !match.hasEquals) {
      i += 1
    } else if (match.optionalValue && !match.hasEquals) {
      const next = tokens[i + 1]
      if (next !== undefined && !next.value.startsWith('-')) i += 1
    }
  }
  return { value: kept.length > 0 ? kept.join(' ') : undefined, modified }
}

/** Remove permission flags from a `NODE_OPTIONS` string while preserving quoting on other flags. */
export function stripPermissionFlagsFromNodeOptions(
  nodeOptions: string | undefined,
  opts: { readonly onlyAllowEnv?: boolean } = {},
): string | undefined {
  return filterNodeOptions(nodeOptions, opts).value
}

/**
 * Remove permission flags from `NODE_OPTIONS` in `env` in place.
 * Deletes the variable when empty and returns whether `env` was modified.
 */
export function stripNodeOptionsPermissionFlags(
  env: NodeJS.ProcessEnv,
  opts: { readonly platform?: NodeJS.Platform; readonly onlyAllowEnv?: boolean } = {},
): boolean {
  const platform = opts.platform ?? process.platform
  const keys = nodeOptionsKeys(env, platform)
  let changed = false
  for (const key of keys) {
    const current = env[key]
    if (current === undefined) continue
    const filtered = filterNodeOptions(current, opts)
    if (!filtered.modified) continue
    if (filtered.value === undefined) delete env[key]
    else env[key] = filtered.value
    changed = true
  }
  return changed
}

/** Delete `NODE_OPTIONS` entries whose first token is not a Node option (which halts Node's parser). */
export function dropLeadingNonOptionNodeOptions(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let changed = false
  for (const key of nodeOptionsKeys(env, platform)) {
    const first = parseNodeOptions(env[key])[0]
    if (first !== undefined && !isOptionToken(first.value)) {
      delete env[key]
      changed = true
    }
  }
  return changed
}

/** The model in force, or `undefined` when it refuses nothing. */
function enforcedPermission(): Pick<NodeJS.ProcessPermission, 'has'> | undefined {
  return AUDIT_ONLY ? undefined : process.permission
}

/** The real path of `directory`, which a grant must cover, or `directory` when it cannot be resolved. */
export function grantPath(directory: string): string {
  try {
    return realpathSync.native(directory)
  } catch {
    return directory
  }
}

/**
 * Whether the server's grants cover `directory` and what is inside it, by the given path and by the
 * real one that confinement resolves to. Asks the model because `access(W_OK)` succeeds without a
 * write grant, and a grant can cover the folder but not its files.
 */
export function hasDirectoryGrant(directory: string, writable: boolean): boolean {
  const permission = enforcedPermission()
  if (permission === undefined) return true
  const scopes = writable ? ['fs.read', 'fs.write'] : ['fs.read']
  return [directory, grantPath(directory)]
    .flatMap((folder) => [folder, join(folder, 'file')])
    .every((path) => scopes.every((scope) => permission.has(scope, path)))
}

/**
 * Throw `HOST_PERMISSION_DENIED` naming the flags missing for `scopes`.
 * A no-op when the server runs without the permission model.
 */
export function assertNodePermissions(
  scopes: ReadonlyArray<keyof typeof SCOPE_FLAGS>,
  permission: Pick<NodeJS.ProcessPermission, 'has'> | undefined = enforcedPermission(),
): void {
  if (permission === undefined) return
  const missing = scopes.filter((scope) => !permission.has(scope)).map((s) => SCOPE_FLAGS[s])
  if (missing.length === 0) return
  throw new StagewrightError(
    'HOST_PERMISSION_DENIED',
    `The server runs under node --permission without ${missing.join(' and ')}.`,
    { missing_flags: missing },
  )
}
