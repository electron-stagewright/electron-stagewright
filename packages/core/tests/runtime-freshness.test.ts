import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vite-plus/test'

import {
  TRACKER_MARKER,
  compareSemver,
  evaluateFreshness,
  fetchJsonBounded,
  parseRepoPins,
  renderMarkdownReport,
  upsertTrackingIssue,
} from '../../../scripts/check-runtime-freshness.mjs'

const execFileAsync = promisify(execFile)
const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url))
const REPOSITORY_ROOT = path.resolve(TEST_DIRECTORY, '../../..')
const SCRIPT_PATH = path.join(REPOSITORY_ROOT, 'scripts', 'check-runtime-freshness.mjs')
const WORKFLOW_PATH = path.join(REPOSITORY_ROOT, '.github', 'workflows', 'runtime-freshness.yml')

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

const BASE_PINS = {
  electron: '45.7.0',
  playwright: '1.66.0',
  nodeFloor: '26.15.0',
  nodeMaintenanceLtsFloors: { 22: '22.24.0', 24: '24.24.0' },
}

const BASE_ELECTRON_RELEASES = [
  { version: '45.8.0-nightly.20261201' },
  { version: '45.7.0-beta.1' },
  { version: '44.2.0' },
  { version: '45.7.0' },
  { version: '45.6.2' },
  { version: '46.0.0-alpha.1' },
]

const BASE_ELECTRON_SCHEDULE = [
  { version: '44.0.0', eolDate: '2026-10-01' },
  { version: '45.0.0', eolDate: '2027-06-01' },
]

const BASE_NODE_INDEX = [
  { version: 'v27.0.0-nightly20261201', lts: false, security: false },
  { version: 'v26.14.0', lts: 'Cobalt', security: false },
  { version: 'v26.15.0', lts: 'Cobalt', security: true },
  { version: 'v24.23.0', lts: 'Krypton', security: false },
  { version: 'v24.24.0', lts: 'Krypton', security: true },
  { version: 'v22.24.0', lts: 'Jod', security: true },
  { version: 'v22.23.0', lts: 'Jod', security: false },
]

const BASE_NODE_SCHEDULE = {
  v22: { start: '2024-04-24', lts: '2024-10-29', maintenance: '2025-10-21', end: '2027-04-30' },
  v24: { start: '2025-05-06', lts: '2025-10-28', maintenance: '2026-10-20', end: '2028-04-30' },
  v26: { start: '2026-04-21', lts: '2026-10-27', maintenance: '2027-10-19', end: '2029-04-30' },
}

const BASE_PLAYWRIGHT = { version: '1.66.0' }

describe('parseRepoPins', () => {
  it('extracts pinned versions from the committed init.ts and doctor.ts sources', async () => {
    const [initSource, doctorSource] = await Promise.all([
      readFile(path.join(REPOSITORY_ROOT, 'packages/core/src/init.ts'), 'utf8'),
      readFile(path.join(REPOSITORY_ROOT, 'packages/core/src/doctor.ts'), 'utf8'),
    ])
    const pins = parseRepoPins({ initSource, doctorSource })
    expect(pins.electron).toMatch(/^\d+\.\d+\.\d+$/)
    expect(pins.playwright).toMatch(/^\d+\.\d+\.\d+$/)
    expect(pins.nodeFloor).toMatch(/^\d+\.\d+\.\d+$/)
    expect(Object.keys(pins.nodeMaintenanceLtsFloors).length).toBeGreaterThan(0)
  })

  it('throws when any required pin constant is missing or malformed', () => {
    expect(() =>
      parseRepoPins({
        initSource: "export const DEFAULT_PLAYWRIGHT_PIN = '1.66.0'",
        doctorSource:
          "export const NODE_FLOOR = '26.15.0'\nexport const NODE_MAINTENANCE_LTS_FLOORS = { 22: '22.24.0' }",
      }),
    ).toThrow(/DEFAULT_ELECTRON_PIN/)

    expect(() =>
      parseRepoPins({
        initSource:
          "export const DEFAULT_PLAYWRIGHT_PIN = '1.66.0'\nexport const DEFAULT_ELECTRON_PIN = '45.7.0'",
        doctorSource:
          "export const NODE_FLOOR = 'not-semver'\nexport const NODE_MAINTENANCE_LTS_FLOORS = { 22: '22.24.0' }",
      }),
    ).toThrow(/NODE_FLOOR/)

    expect(() =>
      parseRepoPins({
        initSource:
          "export const DEFAULT_PLAYWRIGHT_PIN = '1.66.0'\nexport const DEFAULT_ELECTRON_PIN = '45.7.0'",
        doctorSource: "export const NODE_FLOOR = '26.15.0'\nexport const OTHER = {}",
      }),
    ).toThrow(/NODE_MAINTENANCE_LTS_FLOORS/)
  })
})

describe('compareSemver', () => {
  it('compares plain X.Y.Z semver strings numerically', () => {
    expect(compareSemver('45.10.0', '45.2.0')).toBe(1)
    expect(compareSemver('22.24.0', '22.24.0')).toBe(0)
    expect(compareSemver('1.66.0', '1.66.1')).toBe(-1)
    expect(() => compareSemver('1.2.3-beta.1', '1.2.3')).toThrow(/semver/i)
  })
})

describe('evaluateFreshness', () => {
  it('returns stale: false with zero findings when all pins are current and beyond EOL window', () => {
    const report = evaluateFreshness({
      pins: BASE_PINS,
      electronReleases: BASE_ELECTRON_RELEASES,
      electronSchedule: BASE_ELECTRON_SCHEDULE,
      nodeIndex: BASE_NODE_INDEX,
      nodeSchedule: BASE_NODE_SCHEDULE,
      playwrightLatest: BASE_PLAYWRIGHT,
      now: '2027-01-02T18:30:00Z',
    })
    expect(report.stale).toBe(false)
    expect(report.findings).toEqual([])
    expect(report.checkedAt).toBe('2027-01-02')
  })

  it('detects stale Electron patch, newer Electron stable major, and stale Playwright regardless of feed order', () => {
    const report = evaluateFreshness({
      pins: BASE_PINS,
      electronReleases: [
        { version: '45.6.0' },
        { version: '46.0.1' },
        { version: '45.7.2' },
        { version: '45.7.1' },
        { version: '47.0.0-beta.2' },
      ],
      electronSchedule: BASE_ELECTRON_SCHEDULE,
      nodeIndex: BASE_NODE_INDEX,
      nodeSchedule: BASE_NODE_SCHEDULE,
      playwrightLatest: { version: '1.66.3' },
      now: '2027-01-02T00:00:00Z',
    })
    expect(report.stale).toBe(true)
    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          component: 'electron',
          kind: 'patch_behind',
          pinned: '45.7.0',
          target: '45.7.2',
        }),
        expect.objectContaining({
          component: 'electron',
          kind: 'major_behind',
          pinned: '45.7.0',
          target: '46.0.1',
        }),
        expect.objectContaining({
          component: 'playwright',
          kind: 'patch_behind',
          pinned: '1.66.0',
          target: '1.66.3',
        }),
      ]),
    )
  })

  it('evaluates Electron EOL boundaries using UTC midnight (61d clean, 60d warn, 0d/-1d error)', () => {
    const clean61 = evaluateFreshness({
      pins: BASE_PINS,
      electronReleases: BASE_ELECTRON_RELEASES,
      electronSchedule: [{ version: '45.0.0', eolDate: '2027-03-04' }],
      nodeIndex: BASE_NODE_INDEX,
      nodeSchedule: BASE_NODE_SCHEDULE,
      playwrightLatest: BASE_PLAYWRIGHT,
      now: '2027-01-02T23:59:59Z',
    })
    expect(clean61.findings).toEqual([])
    expect(clean61.summary.electron.daysUntilEol).toBe(61)

    const warn60 = evaluateFreshness({
      pins: BASE_PINS,
      electronReleases: BASE_ELECTRON_RELEASES,
      electronSchedule: [{ version: '45.0.0', eolDate: '2027-03-03' }],
      nodeIndex: BASE_NODE_INDEX,
      nodeSchedule: BASE_NODE_SCHEDULE,
      playwrightLatest: BASE_PLAYWRIGHT,
      now: '2027-01-02T23:59:59Z',
    })
    expect(warn60.findings).toEqual([
      expect.objectContaining({
        component: 'electron',
        kind: 'eol_soon',
        severity: 'warn',
        target: '2027-03-03',
      }),
    ])
    expect(warn60.summary.electron.daysUntilEol).toBe(60)

    const pastEol = evaluateFreshness({
      pins: BASE_PINS,
      electronReleases: BASE_ELECTRON_RELEASES,
      electronSchedule: [{ version: '45.0.0', eolDate: '2027-01-02' }],
      nodeIndex: BASE_NODE_INDEX,
      nodeSchedule: BASE_NODE_SCHEDULE,
      playwrightLatest: BASE_PLAYWRIGHT,
      now: '2027-01-02T00:00:01Z',
    })
    expect(pastEol.findings).toEqual([
      expect.objectContaining({
        component: 'electron',
        kind: 'eol_reached',
        severity: 'error',
      }),
    ])
  })

  it('detects stale NODE_FLOOR, stale NODE_MAINTENANCE_LTS_FLOORS, newer Active LTS, and Node EOL', () => {
    const report = evaluateFreshness({
      pins: BASE_PINS,
      electronReleases: BASE_ELECTRON_RELEASES,
      electronSchedule: BASE_ELECTRON_SCHEDULE,
      nodeIndex: [
        ...BASE_NODE_INDEX,
        { version: 'v26.15.2', lts: 'Cobalt', security: true },
        { version: 'v24.24.1', lts: 'Krypton', security: false },
        { version: 'v28.1.0', lts: 'Neon', security: false },
      ],
      nodeSchedule: {
        ...BASE_NODE_SCHEDULE,
        v22: { ...BASE_NODE_SCHEDULE.v22, end: '2027-02-15' },
        v24: { ...BASE_NODE_SCHEDULE.v24, end: '2026-12-31' },
      },
      playwrightLatest: BASE_PLAYWRIGHT,
      now: '2027-01-02T12:00:00Z',
    })
    expect(report.stale).toBe(true)
    expect(report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          component: 'node',
          kind: 'patch_behind',
          pinned: '26.15.0',
          target: '26.15.2',
        }),
        expect.objectContaining({
          component: 'node',
          kind: 'major_behind',
          pinned: '26.15.0',
          target: '28.1.0',
        }),
        expect.objectContaining({
          component: 'node',
          kind: 'patch_behind',
          pinned: '24.24.0',
          target: '24.24.1',
        }),
        expect.objectContaining({
          component: 'node',
          kind: 'eol_soon',
          severity: 'warn',
          pinned: '22.24.0',
          target: '2027-02-15',
        }),
        expect.objectContaining({
          component: 'node',
          kind: 'eol_reached',
          severity: 'error',
          pinned: '24.24.0',
          target: '2026-12-31',
        }),
      ]),
    )

    const markdown = renderMarkdownReport(report)
    expect(markdown).toContain(TRACKER_MARKER)
    expect(markdown).toContain('26.15.2')
    expect(markdown).toContain('2027-02-15')
  })

  it('fails closed on missing/null Electron or Node eolDate and empty/malformed feeds', () => {
    expect(() =>
      evaluateFreshness({
        pins: BASE_PINS,
        electronReleases: BASE_ELECTRON_RELEASES,
        electronSchedule: [{ version: '45.0.0', eolDate: null }],
        nodeIndex: BASE_NODE_INDEX,
        nodeSchedule: BASE_NODE_SCHEDULE,
        playwrightLatest: BASE_PLAYWRIGHT,
        now: '2027-01-02T00:00:00Z',
      }),
    ).toThrow(/eolDate/i)

    expect(() =>
      evaluateFreshness({
        pins: BASE_PINS,
        electronReleases: [],
        electronSchedule: BASE_ELECTRON_SCHEDULE,
        nodeIndex: BASE_NODE_INDEX,
        nodeSchedule: BASE_NODE_SCHEDULE,
        playwrightLatest: BASE_PLAYWRIGHT,
        now: '2027-01-02T00:00:00Z',
      }),
    ).toThrow(/electron/i)

    expect(() =>
      evaluateFreshness({
        pins: BASE_PINS,
        electronReleases: BASE_ELECTRON_RELEASES,
        electronSchedule: BASE_ELECTRON_SCHEDULE,
        nodeIndex: BASE_NODE_INDEX,
        nodeSchedule: { v26: BASE_NODE_SCHEDULE.v26 },
        playwrightLatest: BASE_PLAYWRIGHT,
        now: '2027-01-02T00:00:00Z',
      }),
    ).toThrow(/v22/i)

    expect(() =>
      evaluateFreshness({
        pins: BASE_PINS,
        electronReleases: BASE_ELECTRON_RELEASES,
        electronSchedule: BASE_ELECTRON_SCHEDULE,
        nodeIndex: BASE_NODE_INDEX,
        nodeSchedule: BASE_NODE_SCHEDULE,
        playwrightLatest: { version: 'invalid' },
        now: '2027-01-02T00:00:00Z',
      }),
    ).toThrow(/playwright/i)
  })
})

describe('fetchJsonBounded', () => {
  it('rejects non-HTTPS URLs before calling fetch', async () => {
    let called = false
    await expect(
      fetchJsonBounded('http://releases.electronjs.org/releases.json', {
        fetchImpl: async () => {
          called = true
          return new Response('{}')
        },
      }),
    ).rejects.toThrow(/https/i)
    expect(called).toBe(false)
  })

  it('passes redirect: error and rejects non-200 or redirect responses', async () => {
    let seenRedirect: RequestRedirect | undefined
    await expect(
      fetchJsonBounded('https://releases.electronjs.org/releases.json', {
        fetchImpl: async (_url, init) => {
          seenRedirect = init?.redirect
          throw new TypeError('redirect is not allowed')
        },
      }),
    ).rejects.toThrow(/redirect/i)
    expect(seenRedirect).toBe('error')
  })

  it('rejects oversized Content-Length before streaming', async () => {
    let readerUsed = false
    let cancelled = false
    const stream = new ReadableStream(
      {
        pull(controller) {
          readerUsed = true
          controller.enqueue(new TextEncoder().encode('{}'))
          controller.close()
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    )
    await expect(
      fetchJsonBounded('https://example.com/feed.json', {
        maxBytes: 100,
        fetchImpl: async () =>
          new Response(stream, {
            status: 200,
            headers: { 'content-length': '101' },
          }),
      }),
    ).rejects.toThrow(/maxBytes|size|limit|exceed/i)
    expect(readerUsed).toBe(false)
    expect(cancelled).toBe(true)
  })

  it('aborts chunked streaming responses exceeding maxBytes without Content-Length', async () => {
    let cancelled = false
    let chunksSent = 0
    const stream = new ReadableStream(
      {
        pull(controller) {
          chunksSent += 1
          controller.enqueue(new Uint8Array(64).fill(97))
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    )
    await expect(
      fetchJsonBounded('https://example.com/chunked.json', {
        maxBytes: 100,
        fetchImpl: async () => new Response(stream, { status: 200 }),
      }),
    ).rejects.toThrow(/maxBytes|size|limit|exceed/i)
    expect(cancelled).toBe(true)
    expect(chunksSent).toBeLessThanOrEqual(2)
  })
})

describe('upsertTrackingIssue', () => {
  const staleReport = evaluateFreshness({
    pins: BASE_PINS,
    electronReleases: BASE_ELECTRON_RELEASES,
    electronSchedule: BASE_ELECTRON_SCHEDULE,
    nodeIndex: BASE_NODE_INDEX,
    nodeSchedule: BASE_NODE_SCHEDULE,
    playwrightLatest: { version: '1.66.1' },
    now: '2027-01-02T00:00:00Z',
  })

  const cleanReport = evaluateFreshness({
    pins: BASE_PINS,
    electronReleases: BASE_ELECTRON_RELEASES,
    electronSchedule: BASE_ELECTRON_SCHEDULE,
    nodeIndex: BASE_NODE_INDEX,
    nodeSchedule: BASE_NODE_SCHEDULE,
    playwrightLatest: BASE_PLAYWRIGHT,
    now: '2027-01-02T00:00:00Z',
  })

  it('validates repo format and rejects path traversal segments before making any network call', async () => {
    let called = false
    for (const badRepo of [
      'owner/repo/extra?bad=1',
      '../orgs',
      'owner/..',
      './repo',
      'owner/.',
      '.hidden/repo',
    ]) {
      await expect(
        upsertTrackingIssue({
          repo: badRepo,
          token: 'tok',
          report: staleReport,
          fetchImpl: async () => {
            called = true
            return new Response('[]')
          },
        }),
      ).rejects.toThrow(/repo/i)
    }
    expect(called).toBe(false)
  })

  it('creates an issue when none open, ignoring PRs and non-bot spoofed markers', async () => {
    const calls: Array<{ url: string; method: string; redirect: RequestRedirect | undefined }> = []
    const res = await upsertTrackingIssue({
      repo: 'electron-stagewright/electron-stagewright',
      token: 'tok',
      report: staleReport,
      fetchImpl: async (url, init) => {
        calls.push({
          url: requestUrl(url),
          method: init?.method ?? 'GET',
          redirect: init?.redirect,
        })
        if ((init?.method ?? 'GET') === 'GET') {
          return new Response(
            JSON.stringify([
              {
                number: 10,
                body: `spoofed ${TRACKER_MARKER}`,
                user: { login: 'random-user' },
              },
              {
                number: 11,
                body: `pr ${TRACKER_MARKER}`,
                user: { login: 'github-actions[bot]' },
                pull_request: { url: 'https://api.github.com/repos/o/r/pulls/11' },
              },
            ]),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ number: 99 }), { status: 201 })
      },
    })
    expect(res).toEqual({ action: 'created', issueNumber: 99 })
    expect(calls[0]?.url).toContain('creator=github-actions%5Bbot%5D')
    expect(calls.every((c) => c.redirect === 'error')).toBe(true)
    expect(calls[1]?.method).toBe('POST')
  })

  it('rejects unexpected GitHub pagination paths and fails closed when MAX_GITHUB_PAGES is exceeded', async () => {
    await expect(
      upsertTrackingIssue({
        repo: 'electron-stagewright/electron-stagewright',
        token: 'tok',
        report: staleReport,
        fetchImpl: async () =>
          new Response('[]', {
            status: 200,
            headers: {
              link: '<https://api.github.com/repositories/12345/pulls?page=2>; rel="next"',
            },
          }),
      }),
    ).rejects.toThrow(/pagination path/i)

    let postCalled = false
    let page = 0
    await expect(
      upsertTrackingIssue({
        repo: 'electron-stagewright/electron-stagewright',
        token: 'tok',
        report: staleReport,
        fetchImpl: async (_url, init) => {
          if ((init?.method ?? 'GET') !== 'GET') {
            postCalled = true
            return new Response(JSON.stringify({ number: 999 }), { status: 201 })
          }
          page += 1
          return new Response(
            JSON.stringify([
              { number: page, body: 'unrelated', user: { login: 'github-actions[bot]' } },
            ]),
            {
              status: 200,
              headers: {
                link: `<https://api.github.com/repos/electron-stagewright/electron-stagewright/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100&page=${page + 1}>; rel="next"`,
              },
            },
          )
        },
      }),
    ).rejects.toThrow(/pagination limit/i)
    expect(postCalled).toBe(false)
    expect(page).toBe(10)

    let cleanPage = 0
    await expect(
      upsertTrackingIssue({
        repo: 'electron-stagewright/electron-stagewright',
        token: 'tok',
        report: cleanReport,
        fetchImpl: async () => {
          cleanPage += 1
          return new Response('[]', {
            status: 200,
            headers: {
              link: `<https://api.github.com/repos/electron-stagewright/electron-stagewright/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100&page=${cleanPage + 1}>; rel="next"`,
            },
          })
        },
      }),
    ).rejects.toThrow(/pagination limit/i)
  })

  it('paginates via Link rel="next" and updates an existing github-actions[bot] tracker on page 2', async () => {
    const calls: Array<{ url: string; method: string }> = []
    const res = await upsertTrackingIssue({
      repo: 'electron-stagewright/electron-stagewright',
      token: 'tok',
      report: staleReport,
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET'
        const href = requestUrl(url)
        calls.push({ url: href, method })
        if (method === 'GET' && !href.includes('page=2')) {
          return new Response(
            JSON.stringify([{ number: 1, body: 'unrelated', user: { login: 'alice' } }]),
            {
              status: 200,
              headers: {
                link: '<https://api.github.com/repos/electron-stagewright/electron-stagewright/issues?state=open&per_page=100&page=2>; rel="next"',
              },
            },
          )
        }
        if (method === 'GET' && href.includes('page=2')) {
          return new Response(
            JSON.stringify([
              {
                number: 42,
                body: `existing\n${TRACKER_MARKER}`,
                user: { login: 'github-actions[bot]' },
              },
            ]),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ number: 42 }), { status: 200 })
      },
    })
    expect(res).toEqual({ action: 'updated', issueNumber: 42 })
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET', 'PATCH'])
    expect(calls[2]?.url).toContain('/issues/42')
  })

  it('closes an existing tracker with a resolution comment when findings drop to zero, and no-ops when none exists', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    const closed = await upsertTrackingIssue({
      repo: 'electron-stagewright/electron-stagewright',
      token: 'tok',
      report: cleanReport,
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET'
        calls.push({
          url: requestUrl(url),
          method,
          ...(typeof init?.body === 'string' ? { body: init.body } : {}),
        })
        if (method === 'GET') {
          return new Response(
            JSON.stringify([
              {
                number: 42,
                body: `old\n${TRACKER_MARKER}`,
                user: { login: 'github-actions[bot]' },
              },
            ]),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ number: 42 }), { status: 200 })
      },
    })
    expect(closed).toEqual({ action: 'closed', issueNumber: 42 })
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'PATCH'])
    expect(calls[1]?.url).toContain('/issues/42/comments')
    expect(JSON.parse(calls[2]?.body ?? '{}')).toMatchObject({ state: 'closed' })

    const noop = await upsertTrackingIssue({
      repo: 'electron-stagewright/electron-stagewright',
      token: 'tok',
      report: cleanReport,
      fetchImpl: async () => new Response('[]', { status: 200 }),
    })
    expect(noop).toEqual({ action: 'noop', issueNumber: null })
  })
})

describe('CLI entrypoint & workflow security', () => {
  it('executes main() when invoked through a symlink and fails closed on invalid flags', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stagewright-freshness-link-'))
    try {
      const linkPath = path.join(dir, 'freshness-symlink.mjs')
      await symlink(SCRIPT_PATH, linkPath)
      const result = await execFileAsync(process.execPath, [linkPath, '--bogus-flag']).then(
        () => ({ code: 0, stderr: '' }),
        (err: { code?: number; stderr?: string }) => ({
          code: err.code ?? 1,
          stderr: err.stderr ?? '',
        }),
      )
      expect(result.code).not.toBe(0)
      expect(result.stderr).toMatch(/unknown|invalid|usage/i)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runtime-freshness workflow enforces least privilege, schedule/dispatch only, and fail-closed DRY_RUN', async () => {
    const workflow = await readFile(WORKFLOW_PATH, 'utf8')
    expect(workflow).toContain('schedule:')
    expect(workflow).toContain('workflow_dispatch:')
    expect(workflow).not.toContain('pull_request:')
    expect(workflow).not.toContain('push:')
    expect(workflow).toContain('permissions:')
    expect(workflow).toContain('contents: read')
    expect(workflow).toContain('issues: write')
    expect(workflow).toContain('concurrency:')
    expect(workflow).toContain('timeout-minutes: 10')
    expect(workflow).toContain('node-version-file: .nvmrc')
    expect(workflow).toContain('check-latest: true')
    expect(workflow).toContain('[ "$EVENT_NAME" = "schedule" ] || [ "$DRY_RUN" = "false" ]')
    const runBlock = workflow.slice(workflow.indexOf('run: |'))
    expect(runBlock).not.toContain('${{ inputs.')
  })
})
