/**
 * Support for running the server under Node's permission model (`node --permission`).
 *
 * @module
 */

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

/** Whether Node's permission model raised `err`. The operating system's EACCES/EPERM do not count. */
export function isNodePermissionDenied(
  err: unknown,
): err is Error & { readonly permission?: string; readonly resource?: string } {
  return err instanceof Error && 'code' in err && err.code === 'ERR_ACCESS_DENIED'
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

/**
 * Throw `HOST_PERMISSION_DENIED` naming the flags missing for `scopes`.
 * A no-op when the server runs without the permission model.
 */
export function assertNodePermissions(
  scopes: ReadonlyArray<keyof typeof SCOPE_FLAGS>,
  permission: Pick<NodeJS.ProcessPermission, 'has'> | undefined = AUDIT_ONLY
    ? undefined
    : process.permission,
): void {
  if (permission === undefined) return
  const missing = scopes.filter((scope) => !permission.has(scope)).map((s) => SCOPE_FLAGS[s])
  if (missing.length === 0) return
  throw new StagewrightError(
    'HOST_PERMISSION_DENIED',
    `The server runs under node --permission without ${missing.join(' and ')}, which this tool needs.`,
    { missing_flags: missing },
  )
}
