/**
 * `electron_console_logs` — read the session's captured renderer console output,
 * with query-time filters (type, text regex, time range) so an agent pulls only
 * the entries it needs. Surfaces `overflowed` when the rolling buffer dropped
 * older entries, so the agent knows the view is incomplete.
 *
 * @module
 */

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import type { ConsoleEntry } from '../../transports/index.js'
import { MAX_USER_REGEX_LENGTH, describeRegexSafety } from '../regex-safety.js'
import { sessionIdField } from '../schema.js'
import { type AnyToolDefinition, defineTool } from '../types.js'

/** Default cap on returned entries when the caller omits `limit`. */
const DEFAULT_LIMIT = 200
/** Hard ceiling on `limit`. */
const MAX_LIMIT = 1000
/**
 * Cap (chars) on the text each entry contributes to the `match` regex test. The `match` pattern is
 * client-supplied and runs on the SERVER event loop, so the per-entry input is bounded as a second
 * layer behind {@link describeRegexSafety} — a runaway match cannot scale with one huge log line.
 */
const MAX_MATCH_INPUT_CHARS = 20_000
/** Per-entry UTF-8 byte cap on `entry.text`. */
const MAX_ENTRY_TEXT_BYTES = 8 * 1024
/** Per-entry UTF-8 byte cap on `entry.location.url`. */
const MAX_ENTRY_URL_BYTES = 2 * 1024
/** Total UTF-8 byte budget for the serialized `entries` array. */
const MAX_TOTAL_BYTES = 256 * 1024

type BoundedConsoleLocation = NonNullable<ConsoleEntry['location']> & {
  readonly url_truncated?: true
}

type BoundedConsoleEntry = Omit<ConsoleEntry, 'location'> & {
  readonly location?: BoundedConsoleLocation
  readonly truncated?: true
  readonly text_chars?: number
}

/** Code-point-safe UTF-8 prefix truncation that never splits multi-byte chars or surrogate pairs. */
function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let index = 0
  while (index < text.length) {
    const cp = text.codePointAt(index)
    if (cp === undefined) break
    // Lone surrogates encode as 3-byte U+FFFD in Node's UTF-8 encoder, matching `<= 0xffff`.
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + cpBytes > maxBytes) break
    bytes += cpBytes
    index += cp > 0xffff ? 2 : 1
  }
  return text.slice(0, index)
}

function boundEntry(entry: ConsoleEntry): BoundedConsoleEntry {
  const textTruncated = Buffer.byteLength(entry.text, 'utf8') > MAX_ENTRY_TEXT_BYTES
  const rawUrl = entry.location?.url
  const urlTruncated =
    rawUrl !== undefined && Buffer.byteLength(rawUrl, 'utf8') > MAX_ENTRY_URL_BYTES
  if (!textTruncated && !urlTruncated) return entry

  const location =
    urlTruncated && entry.location !== undefined
      ? {
          ...entry.location,
          url: truncateUtf8(rawUrl, MAX_ENTRY_URL_BYTES),
          url_truncated: true as const,
        }
      : entry.location

  return {
    ...entry,
    ...(textTruncated
      ? {
          text: truncateUtf8(entry.text, MAX_ENTRY_TEXT_BYTES),
          truncated: true as const,
          text_chars: entry.text.length,
        }
      : {}),
    ...(location !== undefined ? { location } : {}),
  }
}

const DESCRIPTION = [
  'Read captured renderer console entries (newest last). Filters: type, match (regex), since (epoch ms),',
  'limit (default 200, max 1000). Caps: 8 KiB/text (truncated, text_chars), 2 KiB/location.url (url_truncated),',
  '256 KiB total (omitted).',
  'Returns: { ok, session_id, entries: [{ type, text, timestamp, windowId?, location?, truncated?, text_chars? }], count, overflowed, omitted? }.',
  'Errors: NOT_RUNNING, BAD_ARGUMENT.',
].join(' ')

/** `electron_console_logs` — filtered read of the session console buffer. */
export const consoleLogsTool: AnyToolDefinition = defineTool({
  name: 'electron_console_logs',
  title: 'Read console logs',
  description: DESCRIPTION,
  inputSchema: z.object({
    type: z
      .union([z.string(), z.array(z.string()).min(1)])
      .optional()
      .describe('Console level(s) to include, e.g. "error" or ["warning", "error"].'),
    match: z
      .string()
      .max(MAX_USER_REGEX_LENGTH)
      .optional()
      .describe('Regular expression the entry text must match.'),
    since: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Only entries with timestamp >= this (epoch ms).'),
    limit: z
      .number()
      .int()
      .positive()
      .max(MAX_LIMIT)
      .optional()
      .describe(
        `Max entries to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}); keeps the most recent.`,
      ),
    sessionId: sessionIdField,
  }),
  operationType: 'logs',
  handler: async (args, ctx) => {
    const managed = ctx.sessions.resolve(args.sessionId)
    const meta = { startedAt: ctx.startedAt, now: ctx.now, session_id: managed.id }

    let matcher: RegExp | undefined
    if (args.match !== undefined) {
      // The pattern is client-supplied and is tested on the SERVER event loop (not the renderer),
      // so a catastrophic-backtracking pattern would freeze the protocol channel with no way for
      // the operation-timeout backstop to fire. Refuse a structurally-unsafe pattern before
      // compiling it; the matcher additionally only ever sees a length-capped slice of each entry.
      const unsafe = describeRegexSafety(args.match)
      if (unsafe !== null) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: `Unsafe match regular expression: ${unsafe}.`,
        })
      }
      try {
        matcher = new RegExp(args.match)
      } catch (err) {
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: `Invalid match regular expression: ${err instanceof Error ? err.message : String(err)}`,
        })
      }
    }

    const types = args.type === undefined ? undefined : new Set([args.type].flat())
    const { entries, overflowed } = await managed.session.consoleLogs()
    const filtered = entries.filter(
      (entry: ConsoleEntry) =>
        (types === undefined || types.has(entry.type)) &&
        (matcher === undefined || matcher.test(entry.text.slice(0, MAX_MATCH_INPUT_CHARS))) &&
        (args.since === undefined || entry.timestamp >= args.since),
    )
    const limit = args.limit ?? DEFAULT_LIMIT
    // Keep the most recent `limit` entries (the buffer is oldest-first).
    const kept = filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered

    // Keep the newest entries that fit within MAX_TOTAL_BYTES, then restore oldest-first order.
    const selectedReversed: BoundedConsoleEntry[] = []
    let totalBytes = 2 // JSON array brackets `[]`
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      const entry = kept[i]
      if (entry === undefined) continue
      const bounded = boundEntry(entry)
      const entryBytes = Buffer.byteLength(JSON.stringify(bounded), 'utf8')
      const separatorBytes = selectedReversed.length > 0 ? 1 : 0
      if (totalBytes + separatorBytes + entryBytes > MAX_TOTAL_BYTES) break
      selectedReversed.push(bounded)
      totalBytes += separatorBytes + entryBytes
    }
    const selected = selectedReversed.reverse()
    const omitted = kept.length - selected.length

    return makeSuccess(
      {
        session_id: managed.id,
        entries: selected,
        count: selected.length,
        overflowed,
        ...(omitted > 0 ? { omitted } : {}),
      },
      meta,
    )
  },
})
