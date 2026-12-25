/**
 * Launch-error diagnosis — map whatever a transport throws from `launch` onto a
 * registered error code so the agent gets an actionable, retryable-aware result
 * instead of an opaque stack trace.
 *
 * A transport that already classified the failure (threw a non-`INTERNAL_ERROR`
 * `StagewrightError`) is passed through unchanged — it knows more than a message
 * regex can infer. Raw errors, and generic `INTERNAL_ERROR` wrappers from SDK
 * boundaries, are pattern-matched here.
 *
 * @module
 */

import { ERROR_CODES, StagewrightError } from '../../errors/registry.js'
import { hostPermissionDenied, isNodePermissionDenied } from '../../runtime/node-permission.js'

/** Regex patterns that map a raw launch error message onto a registered code. */
const PATTERNS: readonly {
  readonly test: RegExp
  readonly code: 'SINGLE_INSTANCE_LOCK' | 'LAUNCH_TIMEOUT' | 'FILE_NOT_FOUND'
}[] = [
  {
    test: /single.?instance|already running|requestsingleinstancelock|the lock/i,
    code: 'SINGLE_INSTANCE_LOCK',
  },
  { test: /timed?\s?out|timeout/i, code: 'LAUNCH_TIMEOUT' },
  { test: /enoent|no such file|cannot find|not found|does not exist/i, code: 'FILE_NOT_FOUND' },
]

/**
 * A native addon built for another Electron ABI. Launch logs carry the app's stderr, where Chromium
 * on Windows routinely prints "cannot find the file" noise, so this must win over FILE_NOT_FOUND.
 */
const ABI_MISMATCH = /NODE_MODULE_VERSION|compiled against a different Node\.js version/i

function safeMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  try {
    return String(err)
  } catch {
    return '[unprintable error]'
  }
}

function prefixLaunchFailed(message: string): string {
  return message.startsWith('Launch failed: ') ? message : `Launch failed: ${message}`
}

/**
 * Convert an error thrown by `ITransport.launch` into a {@link StagewrightError}
 * with a registered code. Classified `StagewrightError`s pass through; raw
 * errors and generic wrappers are classified by message, defaulting to
 * `LAUNCH_FAILED`.
 */
export function diagnoseLaunchError(err: unknown): StagewrightError {
  if (isNodePermissionDenied(err)) return hostPermissionDenied(err)
  if (err instanceof StagewrightError) {
    if (err.code !== 'INTERNAL_ERROR' && err.code !== 'LAUNCH_FAILED') return err
    // Preserve already-diagnosed LAUNCH_FAILED errors that carry a specific hint or stderr tail.
    if (
      err.code === 'LAUNCH_FAILED' &&
      ((err.hint !== undefined && err.hint !== ERROR_CODES.LAUNCH_FAILED.hint) ||
        err.details?.['stderr_tail'] !== undefined)
    ) {
      return err
    }
  }
  const message = safeMessage(err)
  const details = err instanceof StagewrightError ? err.details : undefined
  if (ABI_MISMATCH.test(message)) {
    const abiVersions = [...message.matchAll(/NODE_MODULE_VERSION\s+(\d+)/gi)].map((m) =>
      Number(m[1]),
    )
    const abiDetails =
      abiVersions.length >= 2
        ? { ...details, addonAbi: abiVersions[0], runtimeAbi: abiVersions[1] }
        : details
    return new StagewrightError(
      'LAUNCH_FAILED',
      prefixLaunchFailed(message),
      abiDetails,
      'A native addon was compiled for a different Electron ABI. Relaunch with runtime: "project" (with appRoot set to the project) or rebuild native modules for the server Electron version.',
    )
  }
  for (const { test, code } of PATTERNS) {
    if (test.test(message)) {
      return new StagewrightError(code, prefixLaunchFailed(message), details)
    }
  }
  if (err instanceof StagewrightError) return err
  return new StagewrightError('LAUNCH_FAILED', prefixLaunchFailed(message))
}
