/**
 * Freshness guard for `docs/guides/choosing-an-electron-mcp-server.md`.
 *
 * Separates structural/date errors (always exit 1) from review-age staleness (> 60 days), so
 * scheduled CI can surface a GitHub Actions warning via `--warn-only` without blocking releases.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const COMPARISON_GUIDE_REL_PATH = 'docs/guides/choosing-an-electron-mcp-server.md'
export const DEFAULT_MAX_AGE_DAYS = 60

const MS_PER_DAY = 86_400_000
const REVIEW_DATE_PATTERN = /reviewed on \*\*(\d{4}-\d{2}-\d{2})\*\*/i
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

export interface ExtractedReviewDate {
  readonly date: string
  readonly line: number
}

export interface FreshnessResult {
  readonly status: 'fresh' | 'stale' | 'future'
  readonly reviewDate: string
  readonly ageDays: number
  readonly maxAgeDays: number
}

export interface CliResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

function parseIsoCalendarDate(dateStr: string): number {
  const match = ISO_DATE_PATTERN.exec(dateStr)
  if (match === null) {
    throw new Error(`Invalid review date "${dateStr}": expected YYYY-MM-DD.`)
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const utcMs = Date.UTC(year, month - 1, day)
  const parsed = new Date(utcMs)
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${dateStr}" in comparison guide.`)
  }
  return utcMs
}

/** Extract and validate the review date and 1-based line number from the comparison guide. */
export function extractReviewDate(markdown: string): ExtractedReviewDate {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index] ?? ''
    const match = REVIEW_DATE_PATTERN.exec(lineText)
    const candidate = match?.[1]
    if (candidate !== undefined) {
      parseIsoCalendarDate(candidate)
      return { date: candidate, line: index + 1 }
    }
  }
  throw new Error(
    `Missing review date in ${COMPARISON_GUIDE_REL_PATH}: expected "reviewed on **YYYY-MM-DD**".`,
  )
}

/**
 * Evaluate review-date age in UTC days. Allows 1 day of UTC+ clock skew (`ageDays === -1`) as
 * `'fresh'`; anything further ahead (`ageDays < -1`) is flagged as `'future'`.
 */
export function checkFreshness(
  dateStr: string,
  now: Date = new Date(),
  maxAgeDays: number = DEFAULT_MAX_AGE_DAYS,
): FreshnessResult {
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
    throw new Error(`maxAgeDays must be a non-negative finite number, got ${String(maxAgeDays)}.`)
  }
  const reviewUtcMs = parseIsoCalendarDate(dateStr)
  const nowUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const ageDays = Math.floor((nowUtcMs - reviewUtcMs) / MS_PER_DAY)

  const status: FreshnessResult['status'] =
    ageDays < -1 ? 'future' : ageDays > maxAgeDays ? 'stale' : 'fresh'
  return { status, reviewDate: dateStr, ageDays, maxAgeDays }
}

/** Run the CLI contract against the comparison guide on disk. */
export async function runFreshnessCli(
  argv: readonly string[],
  opts: {
    readonly repoRoot?: string
    readonly now?: Date
    readonly maxAgeDays?: number
  } = {},
): Promise<CliResult> {
  const normalizedArgs = argv[0] === '--' ? argv.slice(1) : argv
  let warnOnly = false
  for (const arg of normalizedArgs) {
    if (arg === '--warn-only') {
      warnOnly = true
    } else {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Unknown option for docs:freshness: ${arg}\n`,
      }
    }
  }

  const repoRoot =
    opts.repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const guidePath = path.join(repoRoot, COMPARISON_GUIDE_REL_PATH)

  let extracted: ExtractedReviewDate
  let result: FreshnessResult
  try {
    const markdown = await readFile(guidePath, 'utf8')
    extracted = extractReviewDate(markdown)
    result = checkFreshness(extracted.date, opts.now ?? new Date(), opts.maxAgeDays)
  } catch (err) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${err instanceof Error ? err.message : String(err)}\n`,
    }
  }

  if (result.status === 'future') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Comparison guide review date ${result.reviewDate} (${COMPARISON_GUIDE_REL_PATH}:${extracted.line}) is ${Math.abs(result.ageDays)} days in the future.\n`,
    }
  }

  if (result.status === 'stale') {
    const message = `Comparison guide was last reviewed on ${result.reviewDate} (${result.ageDays} days ago; refresh target is ${result.maxAgeDays} days).`
    if (warnOnly) {
      return {
        exitCode: 0,
        stdout: `::warning file=${COMPARISON_GUIDE_REL_PATH},line=${extracted.line}::${message}\n`,
        stderr: '',
      }
    }
    return { exitCode: 1, stdout: '', stderr: `${message}\n` }
  }

  return {
    exitCode: 0,
    stdout: `Comparison guide review date ${result.reviewDate} is fresh (${result.ageDays} days old; limit ${result.maxAgeDays} days).\n`,
    stderr: '',
  }
}

// Run as a script (pnpm docs:freshness) — not when imported by unit tests.
if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  runFreshnessCli(process.argv.slice(2))
    .then((res) => {
      if (res.stdout !== '') process.stdout.write(res.stdout)
      if (res.stderr !== '') process.stderr.write(res.stderr)
      process.exitCode = res.exitCode
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    })
}
