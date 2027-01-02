import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TRACKER_MARKER = '<!-- runtime-freshness-tracker -->'

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/
const NODE_SEMVER_RE = /^v(\d+\.\d+\.\d+)$/
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const GITHUB_REPO_NAME_RE = /^[A-Za-z0-9_.-]+$/
const GITHUB_REPO_ID_ISSUES_PATH_RE = /^\/repositories\/\d+\/issues$/
const MS_PER_DAY = 86_400_000
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024
const MAX_GITHUB_PAGES = 10
const BOT_LOGIN = 'github-actions[bot]'
const ISSUE_TITLE = 'Runtime freshness: pinned Electron, Node.js, or Playwright updates available'

const FEED_URLS = {
  electronReleases: 'https://releases.electronjs.org/releases.json',
  electronSchedule: 'https://releases.electronjs.org/schedule.json',
  nodeIndex: 'https://nodejs.org/dist/index.json',
  nodeSchedule: 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json',
  playwrightLatest: 'https://registry.npmjs.org/playwright/latest',
}

function parseSemverParts(version, label = 'version') {
  if (typeof version !== 'string') {
    throw new Error(`Invalid semver ${label}: expected string, got ${typeof version}`)
  }
  const match = SEMVER_RE.exec(version)
  if (match === null) {
    throw new Error(`Invalid semver ${label}: "${version}"`)
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareSemver(a, b) {
  const [aMaj, aMin, aPatch] = parseSemverParts(a, 'a')
  const [bMaj, bMin, bPatch] = parseSemverParts(b, 'b')
  if (aMaj !== bMaj) return aMaj > bMaj ? 1 : -1
  if (aMin !== bMin) return aMin > bMin ? 1 : -1
  if (aPatch !== bPatch) return aPatch > bPatch ? 1 : -1
  return 0
}

function pickMaxSemver(versions) {
  let best = null
  for (const version of versions) {
    if (best === null || compareSemver(version, best) > 0) {
      best = version
    }
  }
  return best
}

function parseUtcDateMs(isoDate, label) {
  if (typeof isoDate !== 'string') {
    throw new Error(`Invalid ${label}: expected YYYY-MM-DD string, got ${String(isoDate)}`)
  }
  const match = ISO_DATE_RE.exec(isoDate)
  if (match === null) {
    throw new Error(`Invalid ${label}: "${isoDate}"`)
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const ms = Date.UTC(year, month - 1, day)
  const check = new Date(ms)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date for ${label}: "${isoDate}"`)
  }
  return ms
}

function resolveUtcToday(now) {
  const date = now === undefined ? new Date() : now instanceof Date ? now : new Date(now)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid "now" timestamp: ${String(now)}`)
  }
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth() + 1
  const day = date.getUTCDate()
  const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  return { iso, midnightMs: Date.UTC(year, month - 1, day) }
}

function extractConstString(source, name) {
  const re = new RegExp(`export\\s+const\\s+${name}\\s*=\\s*['"]([^'"]+)['"]`)
  const match = re.exec(source)
  if (match === null || match[1] === undefined) {
    throw new Error(`Could not find ${name} in source`)
  }
  parseSemverParts(match[1], name)
  return match[1]
}

export function parseRepoPins({ initSource, doctorSource }) {
  if (typeof initSource !== 'string' || typeof doctorSource !== 'string') {
    throw new Error('parseRepoPins requires initSource and doctorSource strings')
  }
  const playwright = extractConstString(initSource, 'DEFAULT_PLAYWRIGHT_PIN')
  const electron = extractConstString(initSource, 'DEFAULT_ELECTRON_PIN')
  const nodeFloor = extractConstString(doctorSource, 'NODE_FLOOR')

  const mapMatch = /export\s+const\s+NODE_MAINTENANCE_LTS_FLOORS\b[^=]*=\s*\{([\s\S]*?)\}/.exec(
    doctorSource,
  )
  if (mapMatch === null || mapMatch[1] === undefined) {
    throw new Error('Could not find NODE_MAINTENANCE_LTS_FLOORS in doctor source')
  }
  const body = mapMatch[1]
  const floors = {}
  const entryRe = /(\d+)\s*:\s*['"]([^'"]+)['"]/g
  let count = 0
  for (const match of body.matchAll(entryRe)) {
    const major = Number(match[1])
    const version = match[2]
    const [parsedMajor] = parseSemverParts(version, `NODE_MAINTENANCE_LTS_FLOORS[${major}]`)
    if (parsedMajor !== major) {
      throw new Error(
        `NODE_MAINTENANCE_LTS_FLOORS[${major}] version "${version}" does not match major ${major}`,
      )
    }
    floors[major] = version
    count += 1
  }
  if (count === 0) {
    throw new Error('NODE_MAINTENANCE_LTS_FLOORS contains no valid entries')
  }

  return {
    electron,
    playwright,
    nodeFloor,
    nodeMaintenanceLtsFloors: floors,
  }
}

function findElectronScheduleEol(electronSchedule, electronMajor) {
  if (!Array.isArray(electronSchedule) || electronSchedule.length === 0) {
    throw new Error('Electron schedule feed must be a non-empty array')
  }
  const branchName = `${electronMajor}-x-y`
  for (const entry of electronSchedule) {
    if (entry === null || typeof entry !== 'object') continue
    const versionMatch = typeof entry.version === 'string' ? SEMVER_RE.exec(entry.version) : null
    const matchesMajor =
      (versionMatch !== null && Number(versionMatch[1]) === electronMajor) ||
      entry.branch === branchName
    if (!matchesMajor) continue
    const eolDate = entry.eolDate
    if (typeof eolDate !== 'string') {
      throw new Error(`Electron schedule entry for major ${electronMajor} has missing eolDate`)
    }
    parseUtcDateMs(eolDate, `electronSchedule[${electronMajor}].eolDate`)
    return eolDate
  }
  throw new Error(`Electron schedule feed missing entry for major ${electronMajor}`)
}

function findNodeScheduleEol(nodeSchedule, major) {
  if (nodeSchedule === null || typeof nodeSchedule !== 'object' || Array.isArray(nodeSchedule)) {
    throw new Error('Node schedule feed must be an object keyed by v<major>')
  }
  const key = `v${major}`
  const entry = Object.prototype.hasOwnProperty.call(nodeSchedule, key)
    ? nodeSchedule[key]
    : undefined
  if (entry === null || typeof entry !== 'object' || typeof entry.end !== 'string') {
    throw new Error(`Node schedule feed missing valid end date for ${key}`)
  }
  parseUtcDateMs(entry.end, `nodeSchedule.${key}.end`)
  return entry.end
}

export function evaluateFreshness({
  pins,
  electronReleases,
  electronSchedule,
  nodeIndex,
  nodeSchedule,
  playwrightLatest,
  now,
  eolWarnDays = 60,
}) {
  if (!Number.isInteger(eolWarnDays) || eolWarnDays < 0) {
    throw new Error(`eolWarnDays must be a non-negative integer, got ${String(eolWarnDays)}`)
  }
  const { iso: checkedAt, midnightMs: todayUtcMs } = resolveUtcToday(now)
  const [electronMajor] = parseSemverParts(pins.electron, 'pins.electron')
  parseSemverParts(pins.playwright, 'pins.playwright')
  const [nodeMajor] = parseSemverParts(pins.nodeFloor, 'pins.nodeFloor')

  // 1. Electron releases + EOL
  if (!Array.isArray(electronReleases) || electronReleases.length === 0) {
    throw new Error('Electron releases feed must be a non-empty array')
  }
  const stableElectron = []
  for (const entry of electronReleases) {
    if (entry !== null && typeof entry === 'object' && typeof entry.version === 'string') {
      if (SEMVER_RE.test(entry.version)) stableElectron.push(entry.version)
    }
  }
  if (stableElectron.length === 0) {
    throw new Error('Electron releases feed contained no stable X.Y.Z versions')
  }
  const electronLatestStable = pickMaxSemver(stableElectron)
  const electronInLine = stableElectron.filter((v) => parseSemverParts(v)[0] === electronMajor)
  const electronLatestInLine = pickMaxSemver(electronInLine)
  if (electronLatestInLine === null || electronLatestStable === null) {
    throw new Error(
      `Electron releases feed contained no stable releases for major ${electronMajor}`,
    )
  }
  const electronEolDate = findElectronScheduleEol(electronSchedule, electronMajor)
  const electronDaysUntilEol = Math.floor(
    (parseUtcDateMs(electronEolDate, 'electron.eolDate') - todayUtcMs) / MS_PER_DAY,
  )

  const findings = []

  if (compareSemver(electronLatestInLine, pins.electron) > 0) {
    findings.push({
      component: 'electron',
      kind: 'patch_behind',
      severity: 'warn',
      pinned: pins.electron,
      target: electronLatestInLine,
      message: `Electron pin ${pins.electron} is behind ${electronLatestInLine} on the ${electronMajor}.x line.`,
    })
  }
  if (parseSemverParts(electronLatestStable)[0] > electronMajor) {
    findings.push({
      component: 'electron',
      kind: 'major_behind',
      severity: 'warn',
      pinned: pins.electron,
      target: electronLatestStable,
      message: `Electron pin ${pins.electron} is behind latest stable major ${electronLatestStable}.`,
    })
  }
  if (electronDaysUntilEol <= 0) {
    findings.push({
      component: 'electron',
      kind: 'eol_reached',
      severity: 'error',
      pinned: pins.electron,
      target: electronEolDate,
      message: `Electron ${electronMajor}.x reached EOL on ${electronEolDate}.`,
    })
  } else if (electronDaysUntilEol <= eolWarnDays) {
    findings.push({
      component: 'electron',
      kind: 'eol_soon',
      severity: 'warn',
      pinned: pins.electron,
      target: electronEolDate,
      message: `Electron ${electronMajor}.x reaches EOL in ${electronDaysUntilEol} day(s) (${electronEolDate}).`,
    })
  }

  // 2. Node.js releases + Active LTS + EOL (NODE_FLOOR + maintenance lines)
  if (!Array.isArray(nodeIndex) || nodeIndex.length === 0) {
    throw new Error('Node index feed must be a non-empty array')
  }
  const stableNode = []
  const ltsNode = []
  for (const entry of nodeIndex) {
    if (entry === null || typeof entry !== 'object' || typeof entry.version !== 'string') continue
    const match = NODE_SEMVER_RE.exec(entry.version)
    if (match === null || match[1] === undefined) continue
    const semver = match[1]
    stableNode.push(semver)
    if (typeof entry.lts === 'string' && entry.lts.length > 0) {
      ltsNode.push(semver)
    }
  }
  if (stableNode.length === 0 || ltsNode.length === 0) {
    throw new Error('Node index feed contained no stable LTS releases')
  }
  const nodeLatestActiveLts = pickMaxSemver(ltsNode)
  const nodeLatestInLine = pickMaxSemver(
    stableNode.filter((v) => parseSemverParts(v)[0] === nodeMajor),
  )
  if (nodeLatestInLine === null || nodeLatestActiveLts === null) {
    throw new Error(`Node index feed contained no stable releases for major ${nodeMajor}`)
  }
  const nodeEolDate = findNodeScheduleEol(nodeSchedule, nodeMajor)
  const nodeDaysUntilEol = Math.floor(
    (parseUtcDateMs(nodeEolDate, 'node.eolDate') - todayUtcMs) / MS_PER_DAY,
  )

  if (compareSemver(nodeLatestInLine, pins.nodeFloor) > 0) {
    findings.push({
      component: 'node',
      kind: 'patch_behind',
      severity: 'warn',
      pinned: pins.nodeFloor,
      target: nodeLatestInLine,
      message: `Node floor ${pins.nodeFloor} is behind ${nodeLatestInLine} on the ${nodeMajor}.x line.`,
    })
  }
  if (parseSemverParts(nodeLatestActiveLts)[0] > nodeMajor) {
    findings.push({
      component: 'node',
      kind: 'major_behind',
      severity: 'warn',
      pinned: pins.nodeFloor,
      target: nodeLatestActiveLts,
      message: `Node floor ${pins.nodeFloor} is behind newer LTS line ${nodeLatestActiveLts}.`,
    })
  }
  if (nodeDaysUntilEol <= 0) {
    findings.push({
      component: 'node',
      kind: 'eol_reached',
      severity: 'error',
      pinned: pins.nodeFloor,
      target: nodeEolDate,
      message: `Node ${nodeMajor}.x reached EOL on ${nodeEolDate}.`,
    })
  } else if (nodeDaysUntilEol <= eolWarnDays) {
    findings.push({
      component: 'node',
      kind: 'eol_soon',
      severity: 'warn',
      pinned: pins.nodeFloor,
      target: nodeEolDate,
      message: `Node ${nodeMajor}.x reaches EOL in ${nodeDaysUntilEol} day(s) (${nodeEolDate}).`,
    })
  }

  const maintenanceSummary = []
  const maintMajors = Object.keys(pins.nodeMaintenanceLtsFloors)
    .map((k) => Number(k))
    .sort((a, b) => a - b)
  for (const major of maintMajors) {
    const floor = pins.nodeMaintenanceLtsFloors[major]
    parseSemverParts(floor, `nodeMaintenanceLtsFloors[${major}]`)
    const latestInLine = pickMaxSemver(stableNode.filter((v) => parseSemverParts(v)[0] === major))
    if (latestInLine === null) {
      throw new Error(`Node index feed contained no stable releases for maintenance major ${major}`)
    }
    const eolDate = findNodeScheduleEol(nodeSchedule, major)
    const daysUntilEol = Math.floor(
      (parseUtcDateMs(eolDate, `node.v${major}.eolDate`) - todayUtcMs) / MS_PER_DAY,
    )
    maintenanceSummary.push({
      major,
      pinned: floor,
      latestInLine,
      eolDate,
      daysUntilEol,
    })

    if (compareSemver(latestInLine, floor) > 0) {
      findings.push({
        component: 'node',
        kind: 'patch_behind',
        severity: 'warn',
        pinned: floor,
        target: latestInLine,
        message: `Node maintenance LTS floor ${floor} is behind ${latestInLine} on the ${major}.x line.`,
      })
    }
    if (daysUntilEol <= 0) {
      findings.push({
        component: 'node',
        kind: 'eol_reached',
        severity: 'error',
        pinned: floor,
        target: eolDate,
        message: `Node ${major}.x reached EOL on ${eolDate}.`,
      })
    } else if (daysUntilEol <= eolWarnDays) {
      findings.push({
        component: 'node',
        kind: 'eol_soon',
        severity: 'warn',
        pinned: floor,
        target: eolDate,
        message: `Node ${major}.x reaches EOL in ${daysUntilEol} day(s) (${eolDate}).`,
      })
    }
  }

  // 3. Playwright latest
  if (
    playwrightLatest === null ||
    typeof playwrightLatest !== 'object' ||
    typeof playwrightLatest.version !== 'string' ||
    !SEMVER_RE.test(playwrightLatest.version)
  ) {
    throw new Error('Playwright latest feed must contain a valid X.Y.Z version')
  }
  if (compareSemver(playwrightLatest.version, pins.playwright) > 0) {
    findings.push({
      component: 'playwright',
      kind: 'patch_behind',
      severity: 'warn',
      pinned: pins.playwright,
      target: playwrightLatest.version,
      message: `Playwright pin ${pins.playwright} is behind latest ${playwrightLatest.version}.`,
    })
  }

  return {
    checkedAt,
    stale: findings.length > 0,
    findings,
    summary: {
      electron: {
        pinned: pins.electron,
        latestInLine: electronLatestInLine,
        latestStable: electronLatestStable,
        eolDate: electronEolDate,
        daysUntilEol: electronDaysUntilEol,
      },
      node: {
        pinned: pins.nodeFloor,
        latestInLine: nodeLatestInLine,
        latestActiveLts: nodeLatestActiveLts,
        eolDate: nodeEolDate,
        daysUntilEol: nodeDaysUntilEol,
        maintenance: maintenanceSummary,
      },
      playwright: {
        pinned: pins.playwright,
        latest: playwrightLatest.version,
      },
    },
  }
}

export function renderMarkdownReport(report) {
  const lines = [
    TRACKER_MARKER,
    '',
    `Checked on **${report.checkedAt}** (UTC).`,
    '',
    '| Component | Kind | Severity | Pinned | Target |',
    '| --- | --- | --- | --- | --- |',
  ]
  for (const finding of report.findings) {
    lines.push(
      `| \`${finding.component}\` | \`${finding.kind}\` | \`${finding.severity}\` | \`${finding.pinned}\` | \`${finding.target}\` |`,
    )
  }
  lines.push(
    '',
    '### Pin summary',
    '',
    `- Electron: pinned \`${report.summary.electron.pinned}\`, latest in line \`${report.summary.electron.latestInLine}\`, latest stable \`${report.summary.electron.latestStable}\`, EOL \`${report.summary.electron.eolDate}\` (${report.summary.electron.daysUntilEol}d)`,
    `- Node floor: pinned \`${report.summary.node.pinned}\`, latest in line \`${report.summary.node.latestInLine}\`, latest LTS \`${report.summary.node.latestActiveLts}\`, EOL \`${report.summary.node.eolDate}\` (${report.summary.node.daysUntilEol}d)`,
  )
  for (const maint of report.summary.node.maintenance) {
    lines.push(
      `- Node ${maint.major}.x maintenance: pinned \`${maint.pinned}\`, latest in line \`${maint.latestInLine}\`, EOL \`${maint.eolDate}\` (${maint.daysUntilEol}d)`,
    )
  }
  lines.push(
    `- Playwright: pinned \`${report.summary.playwright.pinned}\`, latest \`${report.summary.playwright.latest}\``,
  )
  return `${lines.join('\n')}\n`
}

async function readResponseTextBounded(res, maxBytes, url) {
  const contentLengthHeader = res.headers?.get('content-length')
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {})
      throw new Error(
        `Response from ${url} declared Content-Length ${declared} > maxBytes ${maxBytes}`,
      )
    }
  }
  if (res.body === null || res.body === undefined) {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new Error(`Response from ${url} exceeded maxBytes ${maxBytes}`)
    }
    return new TextDecoder().decode(buf)
  }
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`Response from ${url} exceeded maxBytes ${maxBytes}`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(combined)
}

export async function fetchJsonBounded(
  url,
  { timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, fetchImpl = fetch, headers } = {},
) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS URL: ${url}`)
  }
  const res = await fetchImpl(parsed.toString(), {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    ...(headers !== undefined ? { headers } : {}),
  })
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`Expected HTTP 200 from ${url}, got ${res.status}`)
  }
  const text = await readResponseTextBounded(res, maxBytes, url)
  return JSON.parse(text)
}

function isValidGithubRepo(repo) {
  if (typeof repo !== 'string') return false
  const parts = repo.split('/')
  if (parts.length !== 2) return false
  const [owner, name] = parts
  if (owner === undefined || name === undefined) return false
  if (!GITHUB_OWNER_RE.test(owner)) return false
  if (!GITHUB_REPO_NAME_RE.test(name) || name === '.' || name === '..') return false
  return new URL(`https://api.github.com/repos/${repo}/issues`).pathname === `/repos/${repo}/issues`
}

function parseNextLink(linkHeader, repo) {
  if (typeof linkHeader !== 'string' || linkHeader.length === 0) return null
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="([^"]+)"/.exec(part.trim())
    if (match === null || match[2] !== 'next' || match[1] === undefined) continue
    const nextUrl = new URL(match[1])
    if (nextUrl.origin !== 'https://api.github.com') {
      throw new Error(`Refusing unexpected GitHub pagination origin: ${nextUrl.origin}`)
    }
    const allowedPath = `/repos/${repo}/issues`
    if (nextUrl.pathname !== allowedPath && !GITHUB_REPO_ID_ISSUES_PATH_RE.test(nextUrl.pathname)) {
      throw new Error(`Refusing unexpected GitHub pagination path: ${nextUrl.pathname}`)
    }
    return nextUrl.toString()
  }
  return null
}

function githubHeaders(token) {
  return {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
    'user-agent': 'electron-stagewright-runtime-freshness',
  }
}

async function githubRequestJson({ url, method, token, body, fetchImpl, timeoutMs }) {
  const headers = {
    ...githubHeaders(token),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  }
  const res = await fetchImpl(url, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) {
    const errText = await readResponseTextBounded(res, 64 * 1024, url).catch(() => '')
    throw new Error(`GitHub API ${method} ${url} failed with HTTP ${res.status}: ${errText}`)
  }
  const text = await readResponseTextBounded(res, DEFAULT_MAX_BYTES, url)
  const data = text.length > 0 ? JSON.parse(text) : {}
  return { data, headers: res.headers }
}

export async function upsertTrackingIssue({
  repo,
  token,
  report,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!isValidGithubRepo(repo)) {
    throw new Error(`Invalid GitHub repository "${String(repo)}"`)
  }
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('Missing GitHub token for issue upsert')
  }

  const baseUrl = `https://api.github.com/repos/${repo}/issues`
  let nextUrl = `${baseUrl}?state=open&creator=${encodeURIComponent(BOT_LOGIN)}&per_page=100`
  let existing = null
  let pages = 0

  while (nextUrl !== null && pages < MAX_GITHUB_PAGES) {
    pages += 1
    const { data, headers } = await githubRequestJson({
      url: nextUrl,
      method: 'GET',
      token,
      fetchImpl,
      timeoutMs,
    })
    if (!Array.isArray(data)) {
      throw new Error('GitHub issues list response was not an array')
    }
    for (const issue of data) {
      if (issue === null || typeof issue !== 'object') continue
      if (issue.pull_request !== undefined) continue
      if (issue.user?.login !== BOT_LOGIN) continue
      if (typeof issue.body === 'string' && issue.body.includes(TRACKER_MARKER)) {
        existing = issue
        break
      }
    }
    if (existing !== null) break
    nextUrl = parseNextLink(headers?.get('link'), repo)
  }

  if (existing === null && nextUrl !== null) {
    throw new Error(
      `Exceeded maximum GitHub issue pagination limit (${MAX_GITHUB_PAGES} pages) without locating tracker issue`,
    )
  }

  if (report.findings.length === 0) {
    if (existing === null) {
      return { action: 'noop', issueNumber: null }
    }
    await githubRequestJson({
      url: `${baseUrl}/${existing.number}/comments`,
      method: 'POST',
      token,
      body: {
        body: `All pinned Electron, Node.js, and Playwright versions are fresh as of **${report.checkedAt}** (UTC). Closing this tracker.`,
      },
      fetchImpl,
      timeoutMs,
    })
    await githubRequestJson({
      url: `${baseUrl}/${existing.number}`,
      method: 'PATCH',
      token,
      body: { state: 'closed', state_reason: 'completed' },
      fetchImpl,
      timeoutMs,
    })
    return { action: 'closed', issueNumber: existing.number }
  }

  const body = renderMarkdownReport(report)
  if (existing !== null) {
    await githubRequestJson({
      url: `${baseUrl}/${existing.number}`,
      method: 'PATCH',
      token,
      body: { title: ISSUE_TITLE, body },
      fetchImpl,
      timeoutMs,
    })
    return { action: 'updated', issueNumber: existing.number }
  }

  const { data: created } = await githubRequestJson({
    url: baseUrl,
    method: 'POST',
    token,
    body: { title: ISSUE_TITLE, body },
    fetchImpl,
    timeoutMs,
  })
  if (created === null || typeof created !== 'object' || !Number.isInteger(created.number)) {
    throw new Error('GitHub API issue creation response did not include an issue number')
  }
  return { action: 'created', issueNumber: created.number }
}

function parseCliArgs(argv) {
  let json = false
  let failOnStale = false
  let writeIssue = false
  let eolWarnDays = 60

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      json = true
    } else if (arg === '--fail-on-stale') {
      failOnStale = true
    } else if (arg === '--write-issue') {
      writeIssue = true
    } else if (arg === '--eol-warn-days') {
      const next = argv[i + 1]
      if (next === undefined || !/^\d+$/.test(next)) {
        throw new Error(`Invalid --eol-warn-days value: ${String(next)}`)
      }
      eolWarnDays = Number(next)
      i += 1
    } else {
      throw new Error(
        `Unknown argument "${arg}". Usage: node scripts/check-runtime-freshness.mjs [--json] [--fail-on-stale] [--write-issue] [--eol-warn-days <n>]`,
      )
    }
  }
  return { json, failOnStale, writeIssue, eolWarnDays }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const [initSource, doctorSource] = await Promise.all([
    readFile(path.join(repoRoot, 'packages/core/src/init.ts'), 'utf8'),
    readFile(path.join(repoRoot, 'packages/core/src/doctor.ts'), 'utf8'),
  ])
  const pins = parseRepoPins({ initSource, doctorSource })

  const [electronReleases, electronSchedule, nodeIndex, nodeSchedule, playwrightLatest] =
    await Promise.all([
      fetchJsonBounded(FEED_URLS.electronReleases),
      fetchJsonBounded(FEED_URLS.electronSchedule),
      fetchJsonBounded(FEED_URLS.nodeIndex),
      fetchJsonBounded(FEED_URLS.nodeSchedule),
      fetchJsonBounded(FEED_URLS.playwrightLatest),
    ])

  const report = evaluateFreshness({
    pins,
    electronReleases,
    electronSchedule,
    nodeIndex,
    nodeSchedule,
    playwrightLatest,
    eolWarnDays: opts.eolWarnDays,
  })

  let issueResult = null
  if (opts.writeIssue) {
    const repo = process.env.GITHUB_REPOSITORY ?? ''
    const token = process.env.GITHUB_TOKEN ?? ''
    issueResult = await upsertTrackingIssue({ repo, token, report })
  }

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(issueResult !== null ? { ...report, issue: issueResult } : report, null, 2)}\n`,
    )
  } else {
    process.stdout.write(renderMarkdownReport(report))
    if (issueResult !== null) {
      process.stderr.write(
        `Runtime freshness issue action: ${issueResult.action} (${String(issueResult.issueNumber)})\n`,
      )
    }
  }

  if (opts.failOnStale && report.stale) {
    process.exitCode = 1
  }
}

function isDirectExecution() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  main().catch((error) => {
    process.stderr.write(
      `runtime freshness check failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  })
}
