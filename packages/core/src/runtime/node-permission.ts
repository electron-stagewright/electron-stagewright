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

// Audit mode denies nothing, yet `permission.has()` answers false. Read before the flags are stripped.
const AUDIT_ONLY = process.execArgv.includes('--permission-audit')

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
    const name = arg.split('=', 1)[0] ?? ''
    const takesValue = PERMISSION_FLAGS.get(name)
    if (takesValue === undefined) kept.push(arg)
    else if (takesValue && arg === name) i += 1
  }
  execArgv.splice(0, execArgv.length, ...kept)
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
