/**
 * Warns (never fails) when the comparison guide's review date is older than 60 days. Exits 1 only
 * when the date cannot be found, so a reworded sentence cannot silently disable the check.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const GUIDE_PATH = 'docs/guides/choosing-an-electron-mcp-server.md'
export const MAX_AGE_DAYS = 60

/** Find the `reviewed on **YYYY-MM-DD**` date and its 1-based line, and its age in UTC days. */
export function reviewAge(markdown: string, now: Date = new Date()) {
  const lines = markdown.split(/\r?\n/)
  for (const [index, text] of lines.entries()) {
    const date = /reviewed on \*\*(\d{4}-\d{2}-\d{2})\*\*/i.exec(text)?.[1]
    if (date === undefined) continue
    const reviewed = Date.parse(date)
    if (Number.isNaN(reviewed)) break
    return {
      date,
      line: index + 1,
      ageDays: Math.floor((now.getTime() - reviewed) / 86_400_000),
    }
  }
  throw new Error(`No valid "reviewed on **YYYY-MM-DD**" date in ${GUIDE_PATH}.`)
}

// Run as a script (pnpm docs:freshness), not when imported by tests.
if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  try {
    const { date, line, ageDays } = reviewAge(await readFile(path.join(root, GUIDE_PATH), 'utf8'))
    console.log(
      ageDays > MAX_AGE_DAYS
        ? `::warning file=${GUIDE_PATH},line=${line}::Comparison guide last reviewed ${date} (${ageDays} days ago; refresh at ${MAX_AGE_DAYS}).`
        : `Comparison guide reviewed ${date} (${ageDays} days ago).`,
    )
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}
