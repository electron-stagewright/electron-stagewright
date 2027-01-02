import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_REPO_URL = 'https://github.com/electron-stagewright/electron-stagewright'
export const CATEGORY_ORDER = [
  'Breaking Changes',
  'Features',
  'Bug Fixes',
  'Performance',
  'Documentation',
  'CI & Tooling',
  'Other Changes',
]

const SEMVER_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const VERSION_ARG_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const CONVENTIONAL_RE = /^([A-Za-z]+)(?:\(([^()]+)\))?(!)?:\s*(.+)$/
const PR_MERGE_RE = /^Merge pull request #(\d+)\b/
const MAIN_SYNC_MERGE_RE = /^Merge (?:remote-tracking )?branch '(?:origin\/)?main' into /i
const BARE_MERGE_RE = /^Merge (?:remote-tracking )?branch\b|^Merge tag\b/i
const BREAKING_FOOTER_RE = /^BREAKING[ -]CHANGE\s*:\s*(.*)$/
const GIT_TRAILER_RE = /^[A-Za-z][A-Za-z0-9-]*\s*:/
const AI_TRAILER_LINE_RE = /^[ \t]*(?:Co-Authored-By[ \t]*:|(?:🤖[ \t]*)?Generated[ \t]+with\b)/i
const INLINE_CO_AUTHOR_RE = /Co-Authored-By\s*:[^\n]*/gi
const INLINE_AI_TOOL_RE =
  /(?:🤖\s*)?Generated\s+with\s+(?:Claude|GPT|OpenAI|Gemini|Copilot|Codex|Antigravity|Cursor|Windsurf|AI)\b[^\n)\].,;!?]*/gi
const NOISE_TYPES = new Set(['test', 'refactor', 'style'])
const TYPE_TO_CATEGORY = new Map([
  ['feat', 'Features'],
  ['fix', 'Bug Fixes'],
  ['security', 'Bug Fixes'],
  ['revert', 'Bug Fixes'],
  ['perf', 'Performance'],
  ['docs', 'Documentation'],
  ['ci', 'CI & Tooling'],
  ['build', 'CI & Tooling'],
  ['chore', 'CI & Tooling'],
])

const FORBIDDEN_POLICY_PATTERNS = [
  /\b(?:ES|RL|TIK|H)-\d+\b/gi,
  /\bHito\s+\d+\b/gi,
  /\bSprint\s+\d+\b/gi,
  /\b(?:lands\s+in\s+)?week\s+\d+\b/gi,
  /\bby\s+Q[1-4](?:\s+\d{4})?\b/gi,
]

const POLICY_CHECK_PATTERNS = [
  { label: 'internal ticket ID', re: /\b(?:ES|RL|TIK|H)-\d+\b/i },
  { label: 'internal milestone label', re: /\bHito\s+\d+\b/i },
  { label: 'internal sprint label', re: /\bSprint\s+\d+\b/i },
  { label: 'internal week reference', re: /\bweek\s+\d+\b/i },
  { label: 'internal quarter target', re: /\bby\s+Q[1-4]\b/i },
  { label: 'AI co-authorship trailer', re: /Co-Authored-By\s*:/i },
  { label: 'AI attribution line', re: /^[ \t]*(?:🤖[ \t]*)?Generated[ \t]+with\b/im },
  {
    label: 'AI tool attribution',
    re: /(?:🤖\s*)?Generated\s+with\s+(?:Claude|GPT|OpenAI|Gemini|Copilot|Codex|Antigravity|Cursor|Windsurf|AI)\b/i,
  },
]

const RECORD_SEP = '\u001e'
const FIELD_SEP = '\u001f'

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function validateGitRef(ref, flagName) {
  if (
    typeof ref !== 'string' ||
    ref.length === 0 ||
    ref.startsWith('-') ||
    hasControlChar(ref) ||
    /\s/.test(ref) ||
    ref.includes('..') ||
    ref.includes('@{')
  ) {
    throw new Error(`Invalid git ref for ${flagName}: ${String(ref)}`)
  }
  return ref
}

function validateVersion(version) {
  if (version === 'Unreleased') return 'Unreleased'
  const match = VERSION_ARG_RE.exec(version)
  if (match === null) {
    throw new Error(`Invalid version: ${version} (expected Unreleased or semver X.Y.Z)`)
  }
  return match[1]
}

function validateDate(date) {
  if (!ISO_DATE_RE.test(date)) {
    throw new Error(`Invalid date: ${date} (expected YYYY-MM-DD)`)
  }
  return date
}

function validateFilePath(value, flagName) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.startsWith('-') ||
    hasControlChar(value)
  ) {
    throw new Error(`Invalid file path for ${flagName}: ${String(value)}`)
  }
  return value
}

function writeFileAtomicallyNoSymlink(targetPath, content) {
  try {
    const stat = lstatSync(targetPath)
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write to symlink: ${targetPath}`)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  const dir = path.dirname(targetPath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  )
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o644 })
    renameSync(tmpPath, targetPath)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best-effort cleanup of temp file
    }
    throw error
  }
}

function normalizeRepoUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\/[^\s<>()[\]]+$/.test(url) || hasControlChar(url)) {
    throw new Error(`Invalid repository URL: ${String(url)}`)
  }
  return url.replace(/\.git$/, '').replace(/\/+$/, '')
}

/** Parse CLI arguments for the changelog and release-notes generator. */
export function parseChangelogArguments(argv) {
  const options = {
    version: undefined,
    date: undefined,
    from: undefined,
    to: undefined,
    file: 'CHANGELOG.md',
    out: undefined,
    write: false,
    dryRun: false,
    notesOnly: false,
    all: false,
    allowEmpty: false,
    repoUrl: DEFAULT_REPO_URL,
  }

  const valueFlags = new Set([
    '--version',
    '--date',
    '--from',
    '--to',
    '--file',
    '--out',
    '--repo-url',
  ])

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') continue
    if (arg === '--write') {
      options.write = true
    } else if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--notes-only') {
      options.notesOnly = true
    } else if (arg === '--all') {
      options.all = true
    } else if (arg === '--allow-empty') {
      options.allowEmpty = true
    } else if (valueFlags.has(arg)) {
      const value = argv[index + 1]
      if (value === undefined) {
        throw new Error(`${arg} requires a value`)
      }
      if (arg === '--version') options.version = validateVersion(value)
      else if (arg === '--date') options.date = validateDate(value)
      else if (arg === '--from') options.from = validateGitRef(value, '--from')
      else if (arg === '--to') options.to = validateGitRef(value, '--to')
      else if (arg === '--file') options.file = validateFilePath(value, '--file')
      else if (arg === '--out') options.out = validateFilePath(value, '--out')
      else if (arg === '--repo-url') options.repoUrl = normalizeRepoUrl(value)
      index += 1
    } else {
      throw new Error(`Unknown changelog option: ${arg}`)
    }
  }

  if (options.write && options.dryRun) {
    throw new Error('--write and --dry-run cannot be combined')
  }
  if (options.write && options.notesOnly) {
    throw new Error('--write and --notes-only cannot be combined')
  }
  if (options.all && options.notesOnly) {
    throw new Error('--all and --notes-only cannot be combined')
  }
  if (options.all && (options.from !== undefined || options.version !== undefined)) {
    throw new Error('--all cannot be combined with --from or --version')
  }

  return options
}

function parseSemverTag(tag) {
  const match = SEMVER_TAG_RE.exec(tag)
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/** Compare two `vX.Y.Z[-prerelease]` tags per SemVer 2.0.0 precedence. */
export function compareSemverTags(a, b) {
  const pa = parseSemverTag(a)
  const pb = parseSemverTag(b)
  if (pa === null || pb === null) return a.localeCompare(b)
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1

  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i]
    const ib = pb.prerelease[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    if (ia === ib) continue
    const aNum = /^\d+$/.test(ia)
    const bNum = /^\d+$/.test(ib)
    if (aNum && bNum) return Number(ia) - Number(ib)
    if (aNum) return -1
    if (bNum) return 1
    return ia < ib ? -1 : 1
  }
  return 0
}

function stripAiTrailers(text) {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !AI_TRAILER_LINE_RE.test(line))
    .join('\n')
}

const EDGE_PUNCTUATION = new Set([':', ';', ',', '-', '–', '—'])

function trimEdgePunctuation(value) {
  let start = 0
  let end = value.length
  while (start < end && (EDGE_PUNCTUATION.has(value[start]) || /\s/.test(value[start]))) {
    start += 1
  }
  while (end > start && (EDGE_PUNCTUATION.has(value[end - 1]) || /\s/.test(value[end - 1]))) {
    end -= 1
  }
  return value.slice(start, end)
}

function collapseNewlines(value) {
  const lines = value.split(/\r?\n/)
  if (lines.length === 1) return value
  const last = lines.length - 1
  return lines
    .map((line, index) => {
      let start = 0
      let end = line.length
      if (index > 0) {
        while (start < end && (line[start] === ' ' || line[start] === '\t')) start += 1
      }
      if (index < last) {
        while (end > start && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1
      }
      return line.slice(start, end)
    })
    .join(' ')
}

/** Strip internal planning tokens and AI attribution trailers from public text. */
export function sanitizePublicText(text) {
  let cleaned = stripAiTrailers(text)
    .replace(INLINE_CO_AUTHOR_RE, '')
    .replace(INLINE_AI_TOOL_RE, '')
  for (const pattern of FORBIDDEN_POLICY_PATTERNS) {
    cleaned = cleaned.replace(pattern, '')
  }
  // Collapse whitespace before orphaned-bracket/punctuation cleanup to guarantee linear time.
  cleaned = cleaned
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\([,;:\-–—\s]*\)/g, '')
    .replace(/\[[,;:\-–—\s]*\]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ ([.,;:!?])/g, '$1')
    .trim()
  return trimEdgePunctuation(cleaned)
}

function escapePlainSegment(segment) {
  const escaped = segment
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\*/g, '\\*')
  return escaped.replace(
    /(?<![A-Za-z0-9_/`:/])(@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*[a-z0-9])(?![A-Za-z0-9_/`-])/g,
    '`$1`',
  )
}

/** Escape HTML/Markdown outside balanced code spans and backtick bare `@scope/pkg` tokens. */
export function escapeMarkdownTitle(title) {
  const normalized = collapseNewlines(title)
  // Pre-index all backtick runs in O(n) so matching opening/closing runs stays linear time.
  const runsByLength = new Map()
  const runEnds = new Map()
  for (let i = 0; i < normalized.length;) {
    if (normalized[i] !== '`') {
      i += 1
      continue
    }
    let end = i
    while (end < normalized.length && normalized[end] === '`') end += 1
    const len = end - i
    let list = runsByLength.get(len)
    if (list === undefined) {
      list = []
      runsByLength.set(len, list)
    }
    list.push(i)
    runEnds.set(i, end)
    i = end
  }

  const cursors = new Map()
  const parts = []
  let plainStart = 0
  let i = 0
  while (i < normalized.length) {
    if (normalized[i] !== '`') {
      i += 1
      continue
    }
    const runEnd = runEnds.get(i)
    const runLen = runEnd - i
    const list = runsByLength.get(runLen)
    let cursor = cursors.get(runLen) ?? 0
    while (cursor < list.length && list[cursor] < runEnd) {
      cursor += 1
    }
    cursors.set(runLen, cursor)
    if (cursor < list.length) {
      const closeStart = list[cursor]
      const closeEnd = runEnds.get(closeStart)
      if (plainStart < i) {
        parts.push(escapePlainSegment(normalized.slice(plainStart, i)))
      }
      parts.push(normalized.slice(i, closeEnd))
      cursors.set(runLen, cursor + 1)
      i = closeEnd
      plainStart = closeEnd
    } else {
      // Unbalanced backtick run: keep in plain text so every backtick is escaped.
      i = runEnd
    }
  }
  if (plainStart < normalized.length) {
    parts.push(escapePlainSegment(normalized.slice(plainStart)))
  }
  return parts.join('')
}

/** Fail closed if any internal planning token or AI attribution trailer remains in public output. */
export function assertPublicPolicyClean(text) {
  const violations = []
  for (const { label, re } of POLICY_CHECK_PATTERNS) {
    const match = re.exec(text)
    if (match !== null) {
      violations.push(`${label} (${JSON.stringify(match[0].trim())})`)
    }
  }
  if (violations.length > 0) {
    throw new Error(`Public-repo content policy violation detected: ${violations.join(', ')}`)
  }
}

function extractBreakingFooter(cleanedBody) {
  const lines = cleanedBody.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const match = BREAKING_FOOTER_RE.exec(lines[i].trim())
    if (match === null) continue
    const noteLines = []
    if (match[1].trim().length > 0) noteLines.push(match[1].trim())
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j].trim()
      if (next.length === 0 || GIT_TRAILER_RE.test(next)) break
      noteLines.push(next)
    }
    return noteLines.join(' ').trim()
  }
  return undefined
}

function normalizeScope(rawScope) {
  if (rawScope === undefined) return undefined
  const parts = rawScope
    .split(',')
    .map((part) => sanitizePublicText(part))
    .filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : undefined
}

function isReleasePrepChore(type, scope, description) {
  if (type !== 'chore') return false
  if (scope === 'changelog') return true
  if (scope === 'release') {
    if (/^(?:prepare|release|bump)\b/i.test(description)) return true
    if (
      /^[a-z0-9@/_-]+\s+v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\s*,\s*[a-z0-9@/_-]+\s+v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)*$/i.test(
        description,
      )
    ) {
      return true
    }
    return false
  }
  if (
    scope === undefined &&
    /^prepare\s+v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\s+release)?$/i.test(description)
  ) {
    return true
  }
  return false
}

function isNoiseEntry(entry) {
  if (entry.breaking) return false
  if (entry.isMerge && entry.prNumber === undefined) return true
  if (!entry.conventional || entry.type === null) return true
  if (NOISE_TYPES.has(entry.type)) return true
  return isReleasePrepChore(entry.type, entry.scope, entry.description)
}

function parseTitle(rawTitle) {
  const trimmed = rawTitle.trim()
  let prNumber
  let titleWithoutPr = trimmed
  const prMatch = /\(#(\d+)\)$/.exec(trimmed)
  if (prMatch !== null && prMatch.index > 0 && /\s/.test(trimmed[prMatch.index - 1])) {
    prNumber = Number(prMatch[1])
    titleWithoutPr = trimmed.slice(0, prMatch.index).trimEnd()
  }

  const conv = CONVENTIONAL_RE.exec(titleWithoutPr)
  if (conv !== null) {
    return {
      prNumber,
      type: conv[1].toLowerCase(),
      scope: normalizeScope(conv[2]),
      breaking: conv[3] === '!',
      description: conv[4].trim(),
      conventional: true,
    }
  }
  return {
    prNumber,
    type: null,
    scope: undefined,
    breaking: false,
    description: titleWithoutPr,
    conventional: false,
  }
}

function inspectBranchCommits(branchCommits) {
  let breaking = false
  let breakingNote
  let bestConventional = null
  let fallbackConventional = null

  for (const commit of branchCommits ?? []) {
    const cleanedBody = stripAiTrailers(commit.body ?? '')
    const parsed = parseTitle(commit.subject ?? '')
    const footer = extractBreakingFooter(cleanedBody)
    if (parsed.breaking || footer !== undefined) {
      breaking = true
      if (breakingNote === undefined && footer) breakingNote = footer
    }
    if (parsed.conventional) {
      const sanitizedDesc = sanitizePublicText(parsed.description)
      if (sanitizedDesc.length > 0) {
        const candidate = { ...parsed, description: sanitizedDesc }
        if (fallbackConventional === null) fallbackConventional = candidate
        if (
          bestConventional === null &&
          !NOISE_TYPES.has(candidate.type) &&
          !isReleasePrepChore(candidate.type, candidate.scope, candidate.description)
        ) {
          bestConventional = candidate
        }
      }
    }
  }

  return {
    breaking,
    breakingNote,
    fallbackTitle: bestConventional ?? fallbackConventional,
  }
}

/** Parse one git commit record (including PR merge commits and optional branch commits). */
export function parseCommitRecord(record) {
  const hash = (record.hash ?? '').trim()
  const subject = (record.subject ?? '').replace(/\r\n/g, '\n').trim()
  const cleanedBody = stripAiTrailers(record.body ?? '')
  const isMainSyncMerge = MAIN_SYNC_MERGE_RE.test(subject)
  const prMergeMatch = PR_MERGE_RE.exec(subject)
  const branchInfo = inspectBranchCommits(record.branchCommits)

  if (isMainSyncMerge) {
    return {
      hash,
      type: null,
      description: subject,
      breaking: false,
      conventional: false,
      isMerge: true,
      isMainSyncMerge: true,
      rawTitle: subject,
    }
  }

  if (prMergeMatch !== null) {
    const prNumber = Number(prMergeMatch[1])
    const firstBodyLine = cleanedBody
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0)

    let parsed
    let rawTitle
    if (firstBodyLine !== undefined) {
      rawTitle = firstBodyLine
      parsed = parseTitle(firstBodyLine)
    } else if (branchInfo.fallbackTitle !== null) {
      rawTitle = branchInfo.fallbackTitle.description
      parsed = branchInfo.fallbackTitle
    } else {
      return null
    }

    const bodyFooter = extractBreakingFooter(cleanedBody)
    const breaking = parsed.breaking || bodyFooter !== undefined || branchInfo.breaking
    const rawNote = bodyFooter ?? branchInfo.breakingNote
    const breakingNote =
      rawNote !== undefined ? sanitizePublicText(rawNote) || undefined : undefined
    const description = sanitizePublicText(parsed.description)
    if (description.length === 0) return null

    return {
      hash,
      prNumber,
      type: parsed.type,
      ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
      description,
      breaking,
      ...(breakingNote !== undefined ? { breakingNote } : {}),
      conventional: parsed.conventional,
      isMerge: true,
      isMainSyncMerge: false,
      rawTitle,
    }
  }

  if (BARE_MERGE_RE.test(subject)) {
    return {
      hash,
      type: null,
      description: subject,
      breaking: false,
      conventional: false,
      isMerge: true,
      isMainSyncMerge: false,
      rawTitle: subject,
    }
  }

  const parsed = parseTitle(subject)
  const bodyFooter = extractBreakingFooter(cleanedBody)
  const breaking = parsed.breaking || bodyFooter !== undefined
  const breakingNote =
    bodyFooter !== undefined ? sanitizePublicText(bodyFooter) || undefined : undefined
  const description = sanitizePublicText(parsed.description)
  if (description.length === 0) return null

  return {
    hash,
    ...(parsed.prNumber !== undefined ? { prNumber: parsed.prNumber } : {}),
    type: parsed.type,
    ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
    description,
    breaking,
    ...(breakingNote !== undefined ? { breakingNote } : {}),
    conventional: parsed.conventional,
    isMerge: false,
    isMainSyncMerge: false,
    rawTitle: subject,
  }
}

/** Group parsed commits into ordered changelog categories, filtering internal noise. */
export function categorizeCommits(entries, options = {}) {
  const buckets = new Map()
  for (const category of CATEGORY_ORDER) {
    buckets.set(category, [])
  }

  for (const entry of entries) {
    if (isNoiseEntry(entry)) continue
    if (entry.breaking) {
      buckets.get('Breaking Changes').push(entry)
      continue
    }
    const category = TYPE_TO_CATEGORY.get(entry.type)
    if (category !== undefined) {
      buckets.get(category).push(entry)
    }
  }

  const hasEntries = [...buckets.values()].some((items) => items.length > 0)
  if (!hasEntries && options.fallbackOtherChanges === true) {
    for (const entry of entries) {
      if (entry.isMerge && entry.prNumber === undefined) continue
      if (entry.type !== null && isReleasePrepChore(entry.type, entry.scope, entry.description)) {
        continue
      }
      if (entry.prNumber !== undefined && entry.description.length > 0) {
        buckets.get('Other Changes').push(entry)
      }
    }
  }

  const result = {}
  for (const category of CATEGORY_ORDER) {
    const items = buckets.get(category)
    if (items.length > 0) {
      result[category] = items
    }
  }
  return result
}

function formatEntryBullet(entry, repoUrl) {
  const scopePrefix = entry.scope ? `**${escapeMarkdownTitle(entry.scope)}**: ` : ''
  const title = escapeMarkdownTitle(entry.description)
  let noteSuffix = ''
  if (entry.breaking && entry.breakingNote) {
    const sanitizedNote = sanitizePublicText(entry.breakingNote)
    if (
      sanitizedNote.length > 0 &&
      sanitizedNote.toLowerCase() !== entry.description.trim().toLowerCase()
    ) {
      noteSuffix = ` — ${escapeMarkdownTitle(sanitizedNote)}`
    }
  }
  let refLink = ''
  if (entry.prNumber !== undefined) {
    refLink = ` ([#${entry.prNumber}](${repoUrl}/pull/${entry.prNumber}))`
  } else if (entry.hash.length > 0) {
    const shortHash = entry.hash.slice(0, 7)
    refLink = ` ([${shortHash}](${repoUrl}/commit/${entry.hash}))`
  }
  return `- ${scopePrefix}${title}${noteSuffix}${refLink}`
}

/** Render one release section (`## [X.Y.Z] - YYYY-MM-DD` or `## [Unreleased]`). */
export function renderReleaseSection({
  version,
  date,
  categories,
  repoUrl = DEFAULT_REPO_URL,
  customBody,
}) {
  const normalizedUrl = normalizeRepoUrl(repoUrl)
  const heading =
    version === 'Unreleased'
      ? '## [Unreleased]'
      : date
        ? `## [${version}] - ${date}`
        : `## [${version}]`

  if (customBody !== undefined) {
    return `${heading}\n\n${customBody.trim()}`
  }

  const blocks = [heading]
  for (const category of CATEGORY_ORDER) {
    const items = categories[category]
    if (!items || items.length === 0) continue
    const bullets = items.map((entry) => formatEntryBullet(entry, normalizedUrl)).join('\n')
    blocks.push(`### ${category}\n\n${bullets}`)
  }

  return blocks.join('\n\n')
}

const CHANGELOG_HEADER = [
  '# Changelog',
  '',
  'All notable changes to this project will be documented in this file.',
  '',
  'The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) (pre-1.0 policy in [ADR-015](docs/adr/015-project-governance.md)).',
].join('\n')

function splitChangelogDocument(content) {
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')

  const links = new Map()
  let linkStart = lines.length
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim()
    if (trimmed === '') {
      linkStart = i
      continue
    }
    const match = /^\[([^\]]+)\]:\s+(\S+)$/.exec(trimmed)
    if (match !== null) {
      links.set(match[1], match[2])
      linkStart = i
      continue
    }
    break
  }

  const bodyText = lines.slice(0, linkStart).join('\n').trimEnd()
  const sectionStarts = []
  const headingRe = /^## \[([^\]]+)\](?:[ \t]+-[ \t]+(\d{4}-\d{2}-\d{2}))?[ \t]*$/gm
  let match
  while ((match = headingRe.exec(bodyText)) !== null) {
    sectionStarts.push({
      version: match[1],
      index: match.index,
    })
  }

  if (sectionStarts.length === 0) {
    return {
      header: bodyText.length > 0 ? bodyText : CHANGELOG_HEADER,
      sections: [],
      links,
    }
  }

  const header = bodyText.slice(0, sectionStarts[0].index).trimEnd() || CHANGELOG_HEADER
  const sections = sectionStarts.map((start, idx) => {
    const end = idx + 1 < sectionStarts.length ? sectionStarts[idx + 1].index : bodyText.length
    return {
      version: start.version,
      markdown: bodyText.slice(start.index, end).trim(),
    }
  })

  return { header, sections, links }
}

function maxSemverTag(a, b) {
  if (!a) return b
  if (!b) return a
  return compareSemverTags(a, b) >= 0 ? a : b
}

/** Insert or replace a release section in `CHANGELOG.md` content idempotently. */
export function updateChangelogContent(existing, options) {
  const { version, sectionMarkdown, previousTag, latestTag, repoUrl = DEFAULT_REPO_URL } = options
  const normalizedUrl = normalizeRepoUrl(repoUrl)
  const parsed = splitChangelogDocument(existing)
  const sections = [...parsed.sections]
  const links = new Map(parsed.links)

  const trimmedSection = sectionMarkdown.trim()

  if (version === 'Unreleased') {
    const idx = sections.findIndex((s) => s.version === 'Unreleased')
    if (idx >= 0) sections[idx] = { version: 'Unreleased', markdown: trimmedSection }
    else sections.unshift({ version: 'Unreleased', markdown: trimmedSection })
    if (latestTag) {
      links.set('Unreleased', `${normalizedUrl}/compare/${latestTag}...HEAD`)
    }
  } else {
    const currentTag = `v${version}`
    let existingMaxTag
    for (const section of sections) {
      if (section.version === 'Unreleased') continue
      const candidate = `v${section.version}`
      if (SEMVER_TAG_RE.test(candidate)) {
        existingMaxTag = maxSemverTag(existingMaxTag, candidate)
      }
    }

    const effectiveLatestTag = maxSemverTag(latestTag, maxSemverTag(existingMaxTag, currentTag))
    const isPromotingLatest =
      (existingMaxTag === undefined || compareSemverTags(currentTag, existingMaxTag) >= 0) &&
      (latestTag === undefined || compareSemverTags(currentTag, latestTag) >= 0)

    const unreleasedIdx = sections.findIndex((s) => s.version === 'Unreleased')
    if (unreleasedIdx < 0) {
      sections.unshift({ version: 'Unreleased', markdown: '## [Unreleased]' })
    } else if (isPromotingLatest) {
      // Clear Unreleased body only when promoting the latest release so historical backfills keep pending notes.
      sections[unreleasedIdx] = { version: 'Unreleased', markdown: '## [Unreleased]' }
    }

    const versionIdx = sections.findIndex((s) => s.version === version)
    if (versionIdx >= 0) {
      sections[versionIdx] = { version, markdown: trimmedSection }
    } else {
      // Insert in SemVer-descending order after Unreleased.
      let insertAt = sections.length
      for (let i = 0; i < sections.length; i += 1) {
        if (sections[i].version === 'Unreleased') continue
        const otherTag = `v${sections[i].version}`
        if (!SEMVER_TAG_RE.test(otherTag) || compareSemverTags(currentTag, otherTag) > 0) {
          insertAt = i
          break
        }
      }
      sections.splice(insertAt, 0, { version, markdown: trimmedSection })
    }

    if (previousTag) {
      links.set(version, `${normalizedUrl}/compare/${previousTag}...${currentTag}`)
    } else {
      links.set(version, `${normalizedUrl}/releases/tag/${currentTag}`)
    }
    links.set('Unreleased', `${normalizedUrl}/compare/${effectiveLatestTag}...HEAD`)
  }

  const orderedLinkLines = []
  const seenLinkKeys = new Set()
  for (const section of sections) {
    const href = links.get(section.version)
    if (href !== undefined) {
      orderedLinkLines.push(`[${section.version}]: ${href}`)
      seenLinkKeys.add(section.version)
    }
  }
  for (const [key, href] of links.entries()) {
    if (!seenLinkKeys.has(key)) {
      orderedLinkLines.push(`[${key}]: ${href}`)
    }
  }

  const parts = [parsed.header, ...sections.map((s) => s.markdown)]
  if (orderedLinkLines.length > 0) {
    parts.push(orderedLinkLines.join('\n'))
  }
  const output = `${parts.join('\n\n')}\n`
  assertPublicPolicyClean(output)
  return output
}

const INHERITED_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]

function cleanGitEnv() {
  const env = { ...process.env }
  for (const key of INHERITED_GIT_ENV_KEYS) {
    delete env[key]
  }
  return env
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: cleanGitEnv(),
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
  }).replace(/\r\n/g, '\n')
}

function listSemverTags(cwd) {
  const raw = runGit(cwd, [
    'for-each-ref',
    '--format=%(refname:short)\t%(creatordate:short)',
    'refs/tags',
  ])
  const tags = []
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue
    const [name, date] = line.split('\t')
    if (name && SEMVER_TAG_RE.test(name)) {
      tags.push({ name, date: date?.trim() ?? '' })
    }
  }
  tags.sort((a, b) => compareSemverTags(a.name, b.name))
  return tags
}

function listReachableSemverTags(cwd, toRef, allTags) {
  const mergedRaw = runGit(cwd, ['tag', '--merged', toRef])
  const mergedSet = new Set(
    mergedRaw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  )
  return allTags.filter((tag) => mergedSet.has(tag.name))
}

function listTagsAtCommit(cwd, ref, reachableTags) {
  const raw = runGit(cwd, ['tag', '--points-at', ref])
  const atRef = new Set(
    raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  )
  return reachableTags.filter((tag) => atRef.has(tag.name))
}

function getCommitDate(cwd, ref) {
  return runGit(cwd, ['log', '-1', '--format=%cs', ref, '--']).trim()
}

function readCorePackageVersion(cwd) {
  const pkgPath = path.join(cwd, 'packages', 'core', 'package.json')
  if (!existsSync(pkgPath)) return undefined
  try {
    const manifest = JSON.parse(readFileSync(pkgPath, 'utf8'))
    return typeof manifest.version === 'string' && VERSION_ARG_RE.test(manifest.version)
      ? manifest.version
      : undefined
  } catch {
    return undefined
  }
}

function readBranchCommits(cwd, mergeHash) {
  const raw = runGit(cwd, [
    'log',
    '--no-merges',
    `--format=%H${FIELD_SEP}%s${FIELD_SEP}%b${RECORD_SEP}`,
    `${mergeHash}^1..${mergeHash}^2`,
    '--',
  ])
  return parseGitLogOutput(raw)
}

function parseGitLogOutput(raw) {
  const records = []
  for (const chunk of raw.split(RECORD_SEP)) {
    const trimmed = chunk.replace(/^\n+/, '')
    if (trimmed.length === 0) continue
    const [hash = '', subject = '', body = ''] = trimmed.split(FIELD_SEP)
    if (hash.trim().length === 0) continue
    records.push({
      hash: hash.trim(),
      subject: subject.trim(),
      body: body.trim(),
    })
  }
  return records
}

function readFirstParentRange(cwd, fromRef, toRef, warnings) {
  const range = fromRef ? `${fromRef}..${toRef}` : toRef
  const raw = runGit(cwd, [
    'log',
    '--first-parent',
    `--format=%H${FIELD_SEP}%s${FIELD_SEP}%b${RECORD_SEP}`,
    range,
    '--',
  ])
  const records = parseGitLogOutput(raw)

  // Guard against inverted branch history before noise filtering.
  for (const rec of records) {
    if (MAIN_SYNC_MERGE_RE.test(rec.subject)) {
      throw new Error(
        `Detected main-into-branch merge commit (${rec.hash.slice(0, 7)}: ${rec.subject}) in first-parent history. Run from an up-to-date main checkout or pass --to origin/main.`,
      )
    }
  }

  const parsedEntries = []
  for (const rec of records) {
    let enriched = rec
    const prMatch = PR_MERGE_RE.exec(rec.subject)
    if (prMatch !== null) {
      let branchCommits = []
      try {
        branchCommits = readBranchCommits(cwd, rec.hash)
      } catch {
        branchCommits = []
      }
      enriched = { ...rec, branchCommits }
      const parsed = parseCommitRecord(enriched)
      if (parsed === null) {
        const msg = `Warning: PR #${prMatch[1]} (${rec.hash.slice(0, 7)}) has an empty merge body and no conventional branch commits; skipping.`
        warnings.push(msg)
        process.stderr.write(`${msg}\n`)
        continue
      }
      parsedEntries.push(parsed)
      continue
    }

    const parsed = parseCommitRecord(enriched)
    if (parsed !== null) {
      parsedEntries.push(parsed)
    }
  }

  return parsedEntries
}

function countCategorizedEntries(categories) {
  return Object.values(categories).reduce((sum, items) => sum + items.length, 0)
}

/** Generate changelog content or release notes directly from a git repository. */
export function generateChangelogFromGit(rawOptions = {}) {
  const cwd = rawOptions.cwd ?? ROOT
  const repoUrl = normalizeRepoUrl(rawOptions.repoUrl ?? DEFAULT_REPO_URL)
  const toRef = validateGitRef(rawOptions.to ?? 'HEAD', '--to')
  const fromOpt =
    rawOptions.from !== undefined ? validateGitRef(rawOptions.from, '--from') : undefined
  const versionOpt =
    rawOptions.version !== undefined ? validateVersion(rawOptions.version) : undefined
  const dateOpt = rawOptions.date !== undefined ? validateDate(rawOptions.date) : undefined
  const fileArg = validateFilePath(rawOptions.file ?? 'CHANGELOG.md', '--file')
  const filePath = path.resolve(cwd, fileArg)
  const outPath =
    rawOptions.out !== undefined
      ? path.resolve(cwd, validateFilePath(rawOptions.out, '--out'))
      : undefined
  const warnings = []

  const allTags = listSemverTags(cwd)
  const tagMap = new Map(allTags.map((tag) => [tag.name, tag]))

  if (rawOptions.all === true) {
    const reachableTags = listReachableSemverTags(cwd, toRef, allTags)
    if (reachableTags.length === 0) {
      throw new Error('No reachable vX.Y.Z tags found for --all changelog generation.')
    }

    const sections = ['## [Unreleased]']
    const links = []
    const latestTag = reachableTags[reachableTags.length - 1]
    links.push(`[Unreleased]: ${repoUrl}/compare/${latestTag.name}...HEAD`)

    let totalEntries = 0
    for (let i = reachableTags.length - 1; i >= 0; i -= 1) {
      const tag = reachableTags[i]
      const prevTag = i > 0 ? reachableTags[i - 1] : undefined
      const version = tag.name.slice(1)

      if (prevTag === undefined) {
        sections.push(
          renderReleaseSection({
            version,
            date: tag.date,
            categories: {},
            repoUrl,
            customBody: '- Initial public release of Electron Stagewright.',
          }),
        )
        links.push(`[${version}]: ${repoUrl}/releases/tag/${tag.name}`)
        totalEntries += 1
        continue
      }

      const entries = readFirstParentRange(cwd, prevTag.name, tag.name, warnings)
      const categories = categorizeCommits(entries, { fallbackOtherChanges: true })
      const count = countCategorizedEntries(categories)
      totalEntries += count
      if (count === 0) {
        sections.push(
          renderReleaseSection({
            version,
            date: tag.date,
            categories: {},
            repoUrl,
            customBody: '- Maintenance release.',
          }),
        )
      } else {
        sections.push(
          renderReleaseSection({
            version,
            date: tag.date,
            categories,
            repoUrl,
          }),
        )
      }
      links.push(`[${version}]: ${repoUrl}/compare/${prevTag.name}...${tag.name}`)
    }

    const markdown = `${[CHANGELOG_HEADER, ...sections, links.join('\n')].join('\n\n')}\n`
    assertPublicPolicyClean(markdown)

    if (rawOptions.write === true) {
      writeFileAtomicallyNoSymlink(filePath, markdown)
    }
    if (outPath !== undefined) {
      writeFileAtomicallyNoSymlink(outPath, markdown)
    }

    return {
      version: latestTag.name.slice(1),
      date: latestTag.date,
      from: reachableTags[0].name,
      to: toRef,
      markdown,
      entryCount: totalEntries,
      warnings,
    }
  }

  // Incremental or --notes-only mode
  const reachableTags = listReachableSemverTags(cwd, toRef, allTags)
  const latestReachableTag =
    reachableTags.length > 0 ? reachableTags[reachableTags.length - 1] : undefined
  const tagsAtHead = listTagsAtCommit(cwd, toRef, reachableTags)
  const headTag = tagsAtHead.length > 0 ? tagsAtHead[tagsAtHead.length - 1] : undefined

  let resolvedVersion = versionOpt
  let resolvedFrom = fromOpt
  let resolvedTo = toRef
  let resolvedDate = dateOpt
  let rangeResolved = false

  if (resolvedVersion !== undefined && resolvedVersion !== 'Unreleased') {
    const matchingTag = tagMap.get(`v${resolvedVersion}`)
    if (
      matchingTag !== undefined &&
      fromOpt === undefined &&
      (rawOptions.to === undefined || rawOptions.to === matchingTag.name)
    ) {
      const tagReachable = listReachableSemverTags(cwd, matchingTag.name, allTags)
      const idx = tagReachable.findIndex((t) => t.name === matchingTag.name)
      resolvedFrom = idx > 0 ? tagReachable[idx - 1].name : undefined
      resolvedTo = matchingTag.name
      rangeResolved = true
      if (resolvedDate === undefined) resolvedDate = matchingTag.date
    }
  } else if (
    resolvedVersion === undefined &&
    rawOptions.notesOnly === true &&
    headTag !== undefined &&
    fromOpt === undefined &&
    (rawOptions.to === undefined || rawOptions.to === headTag.name)
  ) {
    resolvedVersion = headTag.name.slice(1)
    const idx = reachableTags.findIndex((t) => t.name === headTag.name)
    resolvedFrom = idx > 0 ? reachableTags[idx - 1].name : undefined
    resolvedTo = headTag.name
    rangeResolved = true
    if (resolvedDate === undefined) resolvedDate = headTag.date
  } else if (resolvedVersion === undefined) {
    const coreVersion = readCorePackageVersion(cwd)
    if (coreVersion !== undefined && !tagMap.has(`v${coreVersion}`)) {
      resolvedVersion = coreVersion
    } else {
      resolvedVersion = 'Unreleased'
    }
  }

  if (!rangeResolved && resolvedFrom === undefined && latestReachableTag !== undefined) {
    resolvedFrom = latestReachableTag.name
  }

  if (resolvedDate === undefined && resolvedVersion !== 'Unreleased') {
    const matchingTag = tagMap.get(resolvedTo)
    resolvedDate = matchingTag ? matchingTag.date : getCommitDate(cwd, resolvedTo)
  }

  const entries = readFirstParentRange(cwd, resolvedFrom, resolvedTo, warnings)
  const categories = categorizeCommits(entries)
  const entryCount = countCategorizedEntries(categories)

  if (entryCount === 0 && rawOptions.allowEmpty !== true) {
    throw new Error(
      `No publishable changelog entries found in range ${resolvedFrom ?? '<root>'}..${resolvedTo}. Pass --allow-empty to emit an empty section.`,
    )
  }

  const sectionMarkdown = renderReleaseSection({
    version: resolvedVersion,
    date: resolvedDate,
    categories,
    repoUrl,
  })
  assertPublicPolicyClean(sectionMarkdown)

  let outputMarkdown = `${sectionMarkdown}\n`
  if (rawOptions.notesOnly !== true) {
    const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
    const nextLatestTag =
      resolvedVersion !== 'Unreleased'
        ? maxSemverTag(`v${resolvedVersion}`, latestReachableTag?.name)
        : latestReachableTag?.name
    outputMarkdown = updateChangelogContent(existing, {
      version: resolvedVersion,
      date: resolvedDate,
      sectionMarkdown,
      previousTag: resolvedFrom,
      latestTag: nextLatestTag,
      repoUrl,
    })
  }

  if (rawOptions.write === true) {
    writeFileAtomicallyNoSymlink(filePath, outputMarkdown)
  }
  if (outPath !== undefined) {
    writeFileAtomicallyNoSymlink(outPath, outputMarkdown)
  }

  return {
    version: resolvedVersion,
    ...(resolvedDate !== undefined ? { date: resolvedDate } : {}),
    ...(resolvedFrom !== undefined ? { from: resolvedFrom } : {}),
    to: resolvedTo,
    markdown: outputMarkdown,
    entryCount,
    warnings,
  }
}

function isDirectExecution() {
  if (process.argv[1] === undefined) return false
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]))
    )
  } catch {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
  }
}

if (isDirectExecution()) {
  try {
    const options = parseChangelogArguments(process.argv.slice(2))
    const result = generateChangelogFromGit({
      cwd: process.cwd(),
      ...options,
    })
    if (!options.write && options.out === undefined) {
      process.stdout.write(result.markdown)
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
