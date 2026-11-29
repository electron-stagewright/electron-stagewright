/**
 * Shared types and filesystem/string helpers for production-readiness checks (ADR-012).
 *
 * @module
 */

import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

/** Outcome class of a check: verified good, verified bad, or could-not-determine. */
export type CheckStatus = 'pass' | 'fail' | 'unknown'

/**
 * The result of one production-readiness check.
 *
 * - `status` — `pass` (verified good), `fail` (verified bad: a real defect), or `unknown` (missing
 *   evidence — a CLI absent, a command timeout, or an unavailable platform/key; never conflate
 *   with `fail`).
 * - `detail` — one human-readable sentence explaining the outcome.
 * - `evidence` — a short justifying snippet (a tool's output line, the signing authority) when one
 *   is available; omitted otherwise.
 * - `next_actions` — remediation steps; present only on `fail`.
 */
export interface CheckResult {
  readonly id: CheckId
  readonly title: string
  readonly status: CheckStatus
  readonly detail: string
  readonly evidence?: string
  readonly next_actions?: readonly string[]
}

/**
 * The checks this plugin runs, in a stable display order that mirrors the real build pipeline
 * (structure → Info.plist metadata → declared URL schemes → updater feed → crash machinery →
 * macOS sign → notarize → Gatekeeper → Windows Authenticode → AppImage signature):
 * configuration is validated before the platform trust gates that seal it. Doubles as the
 * `checks` argument enum.
 */
export const CHECK_IDS = [
  'bundle-structure',
  'info-plist',
  'protocol-schemes',
  'updater-feed',
  'crash-reporter',
  'code-signing',
  'notarization',
  'gatekeeper',
  'windows-authenticode',
  'appimage-signature',
] as const

/** A check identifier — one of {@link CHECK_IDS}. */
export type CheckId = (typeof CHECK_IDS)[number]

/** Notification before one selected production check begins. */
export type CheckStartObserver = (check: {
  readonly id: CheckId
  readonly index: number
  readonly total: number
}) => void

/** First non-empty line of a tool's output, trimmed — a compact `evidence` snippet. */
export function firstLine(value: string): string {
  const trimmed = value.trim()
  const nl = trimmed.indexOf('\n')
  return nl === -1 ? trimmed : trimmed.slice(0, nl)
}

/**
 * Cap on how long any single untrusted value (a feed URL, a provider name, a scheme) may run
 * inside a `detail` / `evidence` string before {@link clip} truncates it (token economy, ADR-007).
 */
export const MAX_UNTRUSTED_VALUE_LENGTH = 120

/**
 * Clip a value read from an untrusted file before embedding it in a `detail` or `evidence`
 * string, so one corrupted multi-kilobyte field cannot bloat the structured payload past the
 * agent's token budget. Clipping never changes a verdict — only how it is reported.
 */
export function clip(value: string): string {
  return value.length <= MAX_UNTRUSTED_VALUE_LENGTH
    ? value
    : `${value.slice(0, MAX_UNTRUSTED_VALUE_LENGTH)}…`
}

export async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile()
  } catch {
    return false
  }
}

export async function hasMacOSExecutable(dir: string): Promise<boolean> {
  let entries: readonly string[]
  try {
    entries = await readdir(dir)
  } catch (err) {
    const missing =
      err !== null &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { readonly code?: unknown }).code === 'ENOENT'
    if (missing) return false
    throw err
  }
  for (const entry of entries) {
    if ((await isFile(path.join(dir, entry))) === true) return true
  }
  return false
}

/** A parsed dictionary (object) — the only shape with inspectable keys. */
export function isPlistDictionary(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
