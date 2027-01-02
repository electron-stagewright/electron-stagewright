/**
 * Tests for the Conventional Commits changelog & release-notes generator
 * (`scripts/generate-changelog.mjs`), `.github/release.yml`, and root `CHANGELOG.md`.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Marked } from 'marked'
import { afterAll, describe, expect, it } from 'vite-plus/test'

import {
  assertPublicPolicyClean,
  categorizeCommits,
  compareSemverTags,
  escapeMarkdownTitle,
  generateChangelogFromGit,
  parseChangelogArguments,
  parseCommitRecord,
  renderReleaseSection,
  sanitizePublicText,
  updateChangelogContent,
} from '../../../scripts/generate-changelog.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'generate-changelog.mjs')

const INHERITED_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
] as const

function cleanGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
  for (const key of INHERITED_GIT_ENV_KEYS) {
    delete env[key]
  }
  return env
}

function git(cwd: string, args: readonly string[], env?: Record<string, string>): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: cleanGitEnv({
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: path.join(cwd, '.test-gitconfig'),
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    }),
  }).trim()
}

describe('parseChangelogArguments', () => {
  it('parses all supported flags and ignores standalone -- separator', () => {
    const opts = parseChangelogArguments([
      '--',
      '--version',
      '0.14.0',
      '--date',
      '2027-01-05',
      '--from',
      'v0.13.0',
      '--to',
      'HEAD',
      '--file',
      'CHANGELOG.md',
      '--out',
      'notes.md',
      '--notes-only',
      '--allow-empty',
      '--repo-url',
      'https://github.com/example/repo/',
    ])

    expect(opts).toEqual({
      version: '0.14.0',
      date: '2027-01-05',
      from: 'v0.13.0',
      to: 'HEAD',
      file: 'CHANGELOG.md',
      out: 'notes.md',
      write: false,
      dryRun: false,
      notesOnly: true,
      all: false,
      allowEmpty: true,
      repoUrl: 'https://github.com/example/repo',
    })
  })

  it('rejects unknown flags, missing values, and conflicting modes', () => {
    expect(() => parseChangelogArguments(['--bogus'])).toThrow(/unknown/i)
    expect(() => parseChangelogArguments(['--version'])).toThrow(/requires a value/i)
    expect(() => parseChangelogArguments(['--write', '--dry-run'])).toThrow(/cannot be combined/i)
    expect(() => parseChangelogArguments(['--write', '--notes-only'])).toThrow(
      /cannot be combined/i,
    )
    expect(() => parseChangelogArguments(['--all', '--notes-only'])).toThrow(/cannot be combined/i)
  })

  it('rejects git argument injection via refs starting with - or containing ranges', () => {
    expect(() => parseChangelogArguments(['--from', '--upload-pack=evil'])).toThrow(
      /invalid git ref/i,
    )
    expect(() => parseChangelogArguments(['--to', '-n1'])).toThrow(/invalid git ref/i)
    expect(() => parseChangelogArguments(['--from', 'v0.1.0..v0.2.0'])).toThrow(/invalid git ref/i)
    expect(() => parseChangelogArguments(['--date', 'not-a-date'])).toThrow(/YYYY-MM-DD/i)
    expect(() => parseChangelogArguments(['--version', '0.1.0; rm -rf /'])).toThrow(
      /invalid version/i,
    )
    expect(() => parseChangelogArguments(['--file', ''])).toThrow(/invalid file path/i)
    expect(() => parseChangelogArguments(['--file', '-x'])).toThrow(/invalid file path/i)
    expect(() => parseChangelogArguments(['--out', ''])).toThrow(/invalid file path/i)
    expect(() => parseChangelogArguments(['--out', '-x'])).toThrow(/invalid file path/i)
    expect(() => parseChangelogArguments(['--out', 'bad\0path'])).toThrow(/invalid file path/i)
  })
})

describe('compareSemverTags', () => {
  it('sorts semver tags numerically with stable greater than prerelease', () => {
    const tags = ['v0.10.0', 'v0.2.0', 'v0.14.0', 'v0.14.0-rc.2', 'v0.14.0-rc.1', 'v0.14.0-rc.10']
    expect([...tags].sort(compareSemverTags)).toEqual([
      'v0.2.0',
      'v0.10.0',
      'v0.14.0-rc.1',
      'v0.14.0-rc.2',
      'v0.14.0-rc.10',
      'v0.14.0',
    ])
  })
})

describe('sanitizePublicText, escapeMarkdownTitle, and assertPublicPolicyClean', () => {
  it('strips internal planning shorthand and AI trailers while keeping ADR and technical prose', () => {
    expect(sanitizePublicText('ES-123: fix launch race (RL-009) [H-042]')).toBe('fix launch race')
    expect(sanitizePublicText('es-123: ship week 4 fix (Generated with Claude)')).toBe('ship fix')
    expect(sanitizePublicText('[TIK-42] Hito 2 Sprint 4 lands in week 5 by Q3: harden IPC')).toBe(
      'harden IPC',
    )
    expect(sanitizePublicText('implement ADR-015 with retry iteration 2 on ES2023')).toBe(
      'implement ADR-015 with retry iteration 2 on ES2023',
    )
    expect(sanitizePublicText('validate schema generated with zod')).toBe(
      'validate schema generated with zod',
    )
    expect(
      sanitizePublicText('add test\n\nCo-Authored-By: Claude Opus <noreply@example.com>'),
    ).toBe('add test')
    expect(sanitizePublicText('fix parser\nGenerated with Claude Code')).toBe('fix parser')
    expect(sanitizePublicText('ES-123')).toBe('')
  })

  it('escapes HTML, relative/javascript links, and emphasis outside code spans while backticking scoped packages', async () => {
    const hostile =
      'fix <img onerror=alert(1)> and <webview> in [guide](old.md) [click](javascript:alert(1)) *emphasis* `@ok/pkg` @modelcontextprotocol/server'
    const escaped = escapeMarkdownTitle(hostile)

    expect(escaped).toContain('&lt;img onerror=alert(1)&gt;')
    expect(escaped).toContain('&lt;webview&gt;')
    expect(escaped).toContain('\\[guide\\](old.md)')
    expect(escaped).toContain('\\[click\\](javascript:alert(1))')
    expect(escaped).toContain('\\*emphasis\\*')
    expect(escaped).toContain('`@ok/pkg`')
    expect(escaped).toContain('`@modelcontextprotocol/server`')

    const marked = new Marked()
    const html = await marked.parse(`- ${escaped}`)
    expect(html).not.toMatch(/<img\b/i)
    expect(html).not.toMatch(/<webview\b/i)
    expect(html).not.toMatch(/<a\b/i)
    expect(html).toContain('<code>@modelcontextprotocol/server</code>')

    // Unbalanced backtick runs must not bypass HTML or javascript: link escaping
    const unbalancedScript = escapeMarkdownTitle('``<script>alert(1)</script>`')
    const unbalancedLink = escapeMarkdownTitle('``[x](javascript:alert(1))`')
    const scriptHtml = await marked.parse(`- ${unbalancedScript}`)
    const linkHtml = await marked.parse(`- ${unbalancedLink}`)
    expect(scriptHtml).not.toMatch(/<script\b/i)
    expect(linkHtml).not.toMatch(/<a\b/i)

    // Balanced multi-backtick code spans remain code spans
    const balancedDouble = escapeMarkdownTitle('use ``code with ` inside`` safely')
    const balancedHtml = await marked.parse(`- ${balancedDouble}`)
    expect(balancedHtml).toContain('<code>code with ` inside</code>')
  })

  it('handles 64K whitespace, newline, and bracket inputs in linear time without backtracking', () => {
    const spaces = ' '.repeat(65_536)
    const tabs = '\t'.repeat(65_536)
    const newlines = '\n'.repeat(65_536)
    const start = performance.now()
    expect(sanitizePublicText(spaces)).toBe('')
    expect(sanitizePublicText(`(${spaces}`)).toBe('(')
    expect(sanitizePublicText(`[${spaces}`)).toBe('[')
    expect(escapeMarkdownTitle(`${spaces}\n${spaces}`)).toBe(' ')
    expect(escapeMarkdownTitle(spaces)).toBe(spaces)
    expect(escapeMarkdownTitle(`${tabs}a`)).toBe(`${tabs}a`)
    expect(escapeMarkdownTitle(`${spaces}a\nb`)).toBe(`${spaces}a b`)
    expect(() => assertPublicPolicyClean(newlines)).not.toThrow()
    expect(
      parseCommitRecord({ hash: 'abc1234', subject: `feat: ${spaces}x`, body: '' })?.description,
    ).toBe('x')
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('fails closed when forbidden policy tokens or AI trailers remain', () => {
    expect(() => assertPublicPolicyClean('Clean changelog referencing ADR-015.')).not.toThrow()
    expect(() => assertPublicPolicyClean('validate schema generated with zod')).not.toThrow()
    expect(() => assertPublicPolicyClean('Mentions ES-200 internal tag')).toThrow(/policy/i)
    expect(() => assertPublicPolicyClean('Mentions es-123 internal tag')).toThrow(/policy/i)
    expect(() => assertPublicPolicyClean('Ships in week 4')).toThrow(/policy/i)
    expect(() => assertPublicPolicyClean('Mentions Hito 3')).toThrow(/policy/i)
    expect(() => assertPublicPolicyClean('Co-Authored-By: Bot <bot@example.com>')).toThrow(
      /policy/i,
    )
    expect(() => assertPublicPolicyClean('Generated with Claude Code')).toThrow(/policy/i)
    expect(() => assertPublicPolicyClean('note (Generated with Claude)')).toThrow(/policy/i)
  })
})

describe('parseCommitRecord', () => {
  it('parses GitHub PR merge commits with leading spaces and direct/squash commits', () => {
    const mergeEntry = parseCommitRecord({
      hash: '744bad9',
      subject: 'Merge pull request #43 from electron-stagewright/fix/core-version',
      body: '  fix(core): advertise the real package version in serverInfo',
    })
    expect(mergeEntry).toMatchObject({
      prNumber: 43,
      type: 'fix',
      scope: 'core',
      description: 'advertise the real package version in serverInfo',
      breaking: false,
      conventional: true,
    })

    const squashEntry = parseCommitRecord({
      hash: 'abc1234',
      subject: 'fix(host-supervisor,  origin-migration): drop electron peer (#157)',
      body: '',
    })
    expect(squashEntry).toMatchObject({
      prNumber: 157,
      type: 'fix',
      scope: 'host-supervisor, origin-migration',
      description: 'drop electron peer',
      breaking: false,
    })

    const strippedScope = parseCommitRecord({
      hash: 'def5678',
      subject: 'feat(ES-123): add feature',
      body: '',
    })
    expect(strippedScope?.scope).toBeUndefined()
    expect(strippedScope?.description).toBe('add feature')

    const partialScope = parseCommitRecord({
      hash: 'def5679',
      subject: 'feat(es-123, core): add another feature',
      body: '',
    })
    expect(partialScope?.scope).toBe('core')
  })

  it('strips AI trailers before parsing BREAKING CHANGE footers and detects !:', () => {
    const footerEntry = parseCommitRecord({
      hash: 'deadbeef',
      subject: 'feat(core): new protocol',
      body: [
        'Some context.',
        '',
        'BREAKING CHANGE: drops v1 schema',
        'Co-Authored-By: Claude Opus <noreply@anthropic.com>',
      ].join('\n'),
    })
    expect(footerEntry?.breaking).toBe(true)
    expect(footerEntry?.breakingNote).toBe('drops v1 schema')
    expect(footerEntry?.breakingNote).not.toMatch(/Co-Authored-By/i)

    const bangEntry = parseCommitRecord({
      hash: 'd1134e6',
      subject: 'Merge pull request #215 from electron-stagewright/feat/mcp-sdk-v2',
      body: 'feat(core)!: migrate MCP SDK from v1 to @modelcontextprotocol/server and client v2',
    })
    expect(bangEntry?.breaking).toBe(true)
    expect(bangEntry?.prNumber).toBe(215)
  })

  it('identifies main-into-branch sync merges separately from other branch merges', () => {
    const mainSync = parseCommitRecord({
      hash: 'cb3c616',
      subject: "Merge branch 'main' into docs/site-ux-polish",
      body: '',
    })
    expect(mainSync?.isMainSyncMerge).toBe(true)

    const originMainSync = parseCommitRecord({
      hash: 'cb3c617',
      subject: "Merge remote-tracking branch 'origin/main' into feat/foo",
      body: '',
    })
    expect(originMainSync?.isMainSyncMerge).toBe(true)

    const otherMerge = parseCommitRecord({
      hash: 'cb3c618',
      subject: "Merge branch 'feature/x' into release/y",
      body: '',
    })
    expect(otherMerge?.isMainSyncMerge).toBe(false)
    expect(otherMerge?.isMerge).toBe(true)
  })
})

describe('categorizeCommits and renderReleaseSection', () => {
  it('groups in category order, keeps breaking exclusive, keeps substantive chore(release), and filters noise', () => {
    const records = [
      {
        hash: '1111111',
        subject: 'Merge pull request #215 from o/b',
        body: 'feat(core)!: migrate MCP SDK to @modelcontextprotocol/server',
      },
      {
        hash: '2222222',
        subject: 'Merge pull request #216 from o/b',
        body: 'feat(cli): add exec mode',
      },
      {
        hash: '3333333',
        subject: 'Merge pull request #51 from o/b',
        body: 'chore(release): add MCP Registry metadata for core (server.json + mcpName)',
      },
      {
        hash: '4444444',
        subject: 'Merge pull request #291 from o/b',
        body: 'chore(release): prepare v0.13.0',
      },
      {
        hash: '5555555',
        subject: 'Merge pull request #53 from o/b',
        body: 'chore(release): core 0.2.0, plugin-trace 0.1.1',
      },
      {
        hash: '6666666',
        subject: 'Merge pull request #56 from o/b',
        body: 'chore: prepare 0.3.0 release',
      },
      {
        hash: '7777777',
        subject: 'test(core): add unit tests',
        body: '',
      },
      {
        hash: '8888888',
        subject: 'refactor(core): tidy internals',
        body: '',
      },
      {
        hash: '9999999',
        subject: 'Create centinela.yml',
        body: '',
      },
    ]

    const entries = records
      .map((r) => parseCommitRecord(r))
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    const categorized = categorizeCommits(entries)

    expect(Object.keys(categorized)).toEqual(['Breaking Changes', 'Features', 'CI & Tooling'])
    expect(categorized['Breaking Changes']).toHaveLength(1)
    expect(categorized['Features']).toHaveLength(1)
    expect(categorized['CI & Tooling']).toHaveLength(1)
    expect(categorized['CI & Tooling']?.[0]?.description).toContain('MCP Registry metadata')

    const rendered = renderReleaseSection({
      version: '0.13.0',
      date: '2026-12-29',
      categories: categorized,
    })
    expect(rendered).toContain('## [0.13.0] - 2026-12-29')
    expect(rendered).toContain('### Breaking Changes')
    expect(rendered).toContain('`@modelcontextprotocol/server`')
    expect(rendered).not.toContain('prepare v0.13.0')
    expect(rendered).not.toContain('centinela.yml')
    expect(rendered.indexOf('### Breaking Changes')).toBeLessThan(rendered.indexOf('### Features'))
    expect(rendered.indexOf('### Features')).toBeLessThan(rendered.indexOf('### CI & Tooling'))

    // Distinct breakingNote is sanitized, escaped, and rendered; duplicate note is omitted
    const breakingDistinct = parseCommitRecord({
      hash: 'aaa1111',
      subject: 'feat(core): new handshake (#64)',
      body: 'BREAKING CHANGE: requires @modelcontextprotocol/server v2 <strict>',
    })
    const breakingSame = parseCommitRecord({
      hash: 'aaa2222',
      subject: 'feat(core): drop legacy flag (#65)',
      body: 'BREAKING CHANGE: drop legacy flag',
    })
    const breakingRendered = renderReleaseSection({
      version: '0.14.0',
      date: '2027-01-10',
      categories: categorizeCommits(
        [breakingDistinct, breakingSame].filter((e): e is NonNullable<typeof e> => e !== null),
      ),
    })
    expect(breakingRendered).toContain(
      'new handshake — requires `@modelcontextprotocol/server` v2 &lt;strict&gt; ([#64]',
    )
    expect(breakingRendered).toContain('drop legacy flag ([#65]')
    expect(breakingRendered).not.toContain('drop legacy flag — drop legacy flag')
  })
})

describe('updateChangelogContent', () => {
  it('writes Unreleased, promotes to a concrete release clearing Unreleased, and replaces idempotently', () => {
    const base = [
      '# Changelog',
      '',
      'All notable changes to this project will be documented in this file.',
      '',
      '## [Unreleased]',
      '',
      '## [0.13.0] - 2026-12-29',
      '',
      '### Features',
      '',
      '- **core**: existing entry ([#216](https://github.com/electron-stagewright/electron-stagewright/pull/216))',
      '',
      '[Unreleased]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.13.0...HEAD',
      '[0.13.0]: https://github.com/electron-stagewright/electron-stagewright/releases/tag/v0.13.0',
      '',
    ].join('\n')

    const withUnreleased = updateChangelogContent(base, {
      version: 'Unreleased',
      sectionMarkdown: '## [Unreleased]\n\n### Bug Fixes\n\n- **core**: fix leak',
      latestTag: 'v0.13.0',
    })
    expect(withUnreleased).toContain('### Bug Fixes\n\n- **core**: fix leak')

    const promoted = updateChangelogContent(withUnreleased, {
      version: '0.14.0',
      date: '2027-01-10',
      sectionMarkdown: '## [0.14.0] - 2027-01-10\n\n### Bug Fixes\n\n- **core**: fix leak',
      previousTag: 'v0.13.0',
      latestTag: 'v0.14.0',
    })
    expect(promoted).toContain('## [Unreleased]\n\n## [0.14.0] - 2027-01-10')
    expect(promoted.match(/fix leak/g)).toHaveLength(1)
    expect(promoted).toContain(
      '[Unreleased]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.14.0...HEAD',
    )
    expect(promoted).toContain(
      '[0.14.0]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.13.0...v0.14.0',
    )

    const promotedAgain = updateChangelogContent(promoted, {
      version: '0.14.0',
      date: '2027-01-10',
      sectionMarkdown: '## [0.14.0] - 2027-01-10\n\n### Bug Fixes\n\n- **core**: fix leak',
      previousTag: 'v0.13.0',
      latestTag: 'v0.14.0',
    })
    expect(promotedAgain).toBe(promoted)

    // Updating an older historical version preserves Unreleased body, SemVer-max link, and SemVer order
    const withPending = updateChangelogContent(promoted, {
      version: 'Unreleased',
      sectionMarkdown: '## [Unreleased]\n\n### Features\n\n- **core**: pending next work',
      latestTag: 'v0.14.0',
    })
    const withBackfilledOlder = updateChangelogContent(withPending, {
      version: '0.12.0',
      date: '2026-12-15',
      sectionMarkdown: '## [0.12.0] - 2026-12-15\n\n### Features\n\n- **core**: older feature',
      previousTag: 'v0.11.0',
      latestTag: 'v0.14.0',
    })
    expect(withBackfilledOlder).toContain('pending next work')
    expect(withBackfilledOlder).toContain(
      '[Unreleased]: https://github.com/electron-stagewright/electron-stagewright/compare/v0.14.0...HEAD',
    )
    expect(withBackfilledOlder.indexOf('## [0.14.0]')).toBeLessThan(
      withBackfilledOlder.indexOf('## [0.13.0]'),
    )
    expect(withBackfilledOlder.indexOf('## [0.13.0]')).toBeLessThan(
      withBackfilledOlder.indexOf('## [0.12.0]'),
    )
  })
})

describe('generateChangelogFromGit (temp-repo integration)', () => {
  const dirsToClean: string[] = []
  afterAll(async () => {
    for (const dir of dirsToClean) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  async function createFixtureRepo(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-changelog-'))
    dirsToClean.push(dir)
    git(dir, ['init', '-b', 'main'])
    await mkdir(path.join(dir, 'packages', 'core'), { recursive: true })
    await writeFile(
      path.join(dir, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@electron-stagewright/core', version: '0.1.0' }, null, 2) + '\n',
    )
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', 'chore: initial commit'], {
      GIT_AUTHOR_DATE: '2026-06-22T12:00:00Z',
      GIT_COMMITTER_DATE: '2026-06-22T12:00:00Z',
    })
    git(dir, ['tag', '-a', 'v0.1.0', '-m', 'Release v0.1.0'], {
      GIT_COMMITTER_DATE: '2026-06-22T12:00:00Z',
    })

    // PR #63-like merge with empty body, branch has a conventional fix
    git(dir, ['checkout', '-b', 'feat/empty-body-merge'])
    await writeFile(path.join(dir, 'a.txt'), 'a\n')
    git(dir, ['add', 'a.txt'])
    git(dir, ['commit', '-m', 'fix(core): preflight launch diagnostics'], {
      GIT_AUTHOR_DATE: '2026-07-01T10:00:00Z',
      GIT_COMMITTER_DATE: '2026-07-01T10:00:00Z',
    })
    git(dir, ['checkout', 'main'])
    git(
      dir,
      ['merge', '--no-ff', 'feat/empty-body-merge', '-m', 'Merge pull request #63 from o/b'],
      {
        GIT_AUTHOR_DATE: '2026-07-01T11:00:00Z',
        GIT_COMMITTER_DATE: '2026-07-01T11:00:00Z',
      },
    )

    // PR #64 with branch commit having BREAKING CHANGE footer + Co-Authored-By trailer
    git(dir, ['checkout', '-b', 'feat/breaking-branch'])
    await writeFile(path.join(dir, 'b.txt'), 'b\n')
    git(dir, ['add', 'b.txt'])
    git(
      dir,
      [
        'commit',
        '-m',
        'feat(core): new handshake',
        '-m',
        'BREAKING CHANGE: requires v2 handshake\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>',
      ],
      {
        GIT_AUTHOR_DATE: '2026-07-02T10:00:00Z',
        GIT_COMMITTER_DATE: '2026-07-02T10:00:00Z',
      },
    )
    git(dir, ['checkout', 'main'])
    git(
      dir,
      [
        'merge',
        '--no-ff',
        'feat/breaking-branch',
        '-m',
        'Merge pull request #64 from o/b\n\nfeat(core): new handshake',
      ],
      {
        GIT_AUTHOR_DATE: '2026-07-02T11:00:00Z',
        GIT_COMMITTER_DATE: '2026-07-02T11:00:00Z',
      },
    )

    // Lightweight tag v0.2.0
    await writeFile(
      path.join(dir, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@electron-stagewright/core', version: '0.2.0' }, null, 2) + '\n',
    )
    git(dir, ['add', 'packages/core/package.json'])
    git(dir, ['commit', '-m', 'chore(release): prepare v0.2.0'], {
      GIT_AUTHOR_DATE: '2026-07-03T01:30:00Z',
      GIT_COMMITTER_DATE: '2026-07-03T01:30:00Z',
    })
    git(dir, ['tag', 'v0.2.0'])

    return dir
  }

  it('handles annotated + lightweight tags, branch fallback, breaking footers, TZ determinism, and double-run idempotency', async () => {
    const repo = await createFixtureRepo()
    const outUtc = execFileSync(process.execPath, [SCRIPT_PATH, '--all', '--dry-run'], {
      cwd: repo,
      encoding: 'utf8',
      env: cleanGitEnv({ TZ: 'UTC' }),
    })
    const outLa = execFileSync(process.execPath, [SCRIPT_PATH, '--all', '--dry-run'], {
      cwd: repo,
      encoding: 'utf8',
      env: cleanGitEnv({ TZ: 'America/Los_Angeles' }),
    })
    expect(outUtc).toBe(outLa)
    expect(outUtc).toContain('## [0.1.0] - 2026-06-22')
    expect(outUtc).toContain('Initial public release of Electron Stagewright.')
    expect(outUtc).toContain('## [0.2.0] - 2026-07-03')
    expect(outUtc).toContain('preflight launch diagnostics ([#63]')
    expect(outUtc).toContain('### Breaking Changes')
    expect(outUtc).toContain('new handshake — requires v2 handshake ([#64]')
    expect(outUtc).not.toMatch(/Co-Authored-By/i)

    // Double-run --all --write must be byte-identical
    generateChangelogFromGit({ cwd: repo, all: true, write: true })
    const first = await readFile(path.join(repo, 'CHANGELOG.md'), 'utf8')
    generateChangelogFromGit({ cwd: repo, all: true, write: true })
    const second = await readFile(path.join(repo, 'CHANGELOG.md'), 'utf8')
    expect(second).toBe(first)
  })

  it('auto-resolves post-tag --notes-only + --out and works via a symlinked entrypoint', async () => {
    const repo = await createFixtureRepo()
    const notesPath = path.join(repo, 'notes.md')
    const linkPath = path.join(repo, 'changelog-link.mjs')
    let entrypoint = linkPath
    try {
      await symlink(SCRIPT_PATH, linkPath)
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
        entrypoint = SCRIPT_PATH
      } else {
        throw error
      }
    }

    execFileSync(process.execPath, [entrypoint, '--notes-only', '--out', notesPath], {
      cwd: repo,
      encoding: 'utf8',
      env: cleanGitEnv(),
    })
    const notes = await readFile(notesPath, 'utf8')
    expect(notes).toContain('## [0.2.0] - 2026-07-03')
    expect(notes).toContain('preflight launch diagnostics')
    expect(notes).toContain('new handshake')

    // Also verify explicit --version 0.2.0 resolves v0.1.0..v0.2.0 via CLI without --to
    const byVersion = execFileSync(
      process.execPath,
      [entrypoint, '--notes-only', '--version', '0.2.0'],
      {
        cwd: repo,
        encoding: 'utf8',
        env: cleanGitEnv(),
      },
    )
    expect(byVersion).toBe(notes)
  })

  it('fails closed on tagged HEAD for --write (even with uncommitted version bump) and empty ranges', async () => {
    const repo = await createFixtureRepo()
    expect(() => generateChangelogFromGit({ cwd: repo, write: true })).toThrow(/no publishable/i)

    // Even when packages/core/package.json is bumped to 0.3.0 with no post-tag commits
    await writeFile(
      path.join(repo, 'packages', 'core', 'package.json'),
      JSON.stringify({ name: '@electron-stagewright/core', version: '0.3.0' }, null, 2) + '\n',
    )
    expect(() => generateChangelogFromGit({ cwd: repo, write: true })).toThrow(/no publishable/i)
    await expect(readFile(path.join(repo, 'CHANGELOG.md'), 'utf8')).rejects.toThrow()

    // Empty explicit range fails closed unless --allow-empty
    expect(() =>
      generateChangelogFromGit({ cwd: repo, notesOnly: true, from: 'v0.2.0', to: 'v0.2.0' }),
    ).toThrow(/no publishable/i)
    const allowed = generateChangelogFromGit({
      cwd: repo,
      notesOnly: true,
      from: 'v0.2.0',
      to: 'v0.2.0',
      allowEmpty: true,
    })
    expect(allowed.entryCount).toBe(0)
  })

  it('fails closed before noise filtering when main was merged into a feature branch', async () => {
    const repo = await createFixtureRepo()
    git(repo, ['checkout', '-b', 'feat/side'])
    await writeFile(path.join(repo, 'side.txt'), 'side\n')
    git(repo, ['add', 'side.txt'])
    git(repo, ['commit', '-m', 'feat(core): side work'], {
      GIT_AUTHOR_DATE: '2026-07-04T10:00:00Z',
      GIT_COMMITTER_DATE: '2026-07-04T10:00:00Z',
    })

    git(repo, ['checkout', 'main'])
    await writeFile(path.join(repo, 'main.txt'), 'main\n')
    git(repo, ['add', 'main.txt'])
    git(repo, ['commit', '-m', 'fix(core): main hotfix'], {
      GIT_AUTHOR_DATE: '2026-07-04T11:00:00Z',
      GIT_COMMITTER_DATE: '2026-07-04T11:00:00Z',
    })

    git(repo, ['checkout', 'feat/side'])
    git(repo, ['merge', '--no-ff', 'main', '-m', "Merge branch 'main' into feat/side"], {
      GIT_AUTHOR_DATE: '2026-07-04T12:00:00Z',
      GIT_COMMITTER_DATE: '2026-07-04T12:00:00Z',
    })

    expect(() => generateChangelogFromGit({ cwd: repo, dryRun: true })).toThrow(
      /--to origin\/main/i,
    )
  })

  it('resolves root tag, explicit --to tag, and ignores unreachable side-branch tags', async () => {
    const repo = await createFixtureRepo()

    // Create an unmerged side-branch tag v0.1.5 off v0.1.0
    git(repo, ['checkout', '-b', 'side/unmerged', 'v0.1.0'])
    await writeFile(path.join(repo, 'side-tag.txt'), 'side\n')
    git(repo, ['add', 'side-tag.txt'])
    git(repo, ['commit', '-m', 'feat(core): side branch feature'], {
      GIT_AUTHOR_DATE: '2026-06-28T10:00:00Z',
      GIT_COMMITTER_DATE: '2026-06-28T10:00:00Z',
    })
    git(repo, ['tag', 'v0.1.5'])
    git(repo, ['checkout', 'main'])

    // --notes-only --version 0.2.0 must resolve v0.1.0..v0.2.0 (ignoring unreachable v0.1.5)
    const v2Notes = generateChangelogFromGit({
      cwd: repo,
      notesOnly: true,
      version: '0.2.0',
    })
    expect(v2Notes.from).toBe('v0.1.0')
    expect(v2Notes.to).toBe('v0.2.0')

    // Explicit --to v0.2.0 with --version 0.2.0 also resolves v0.1.0..v0.2.0
    const v2ExplicitTo = generateChangelogFromGit({
      cwd: repo,
      notesOnly: true,
      version: '0.2.0',
      to: 'v0.2.0',
    })
    expect(v2ExplicitTo.from).toBe('v0.1.0')
    expect(v2ExplicitTo.to).toBe('v0.2.0')
    expect(v2ExplicitTo.markdown).toBe(v2Notes.markdown)

    // Root tag --version 0.1.0 resolves <root>..v0.1.0 (not v0.2.0..v0.1.0)
    const rootNotes = generateChangelogFromGit({
      cwd: repo,
      notesOnly: true,
      version: '0.1.0',
    })
    expect(rootNotes.from).toBeUndefined()
    expect(rootNotes.to).toBe('v0.1.0')
    expect(rootNotes.markdown).toContain('initial commit')

    // Single-tag repo at v0.1.0 with --notes-only (no --version) also resolves <root>..v0.1.0
    git(repo, ['checkout', 'v0.1.0'])
    const headRootNotes = generateChangelogFromGit({
      cwd: repo,
      notesOnly: true,
    })
    expect(headRootNotes.version).toBe('0.1.0')
    expect(headRootNotes.from).toBeUndefined()
    expect(headRootNotes.to).toBe('v0.1.0')
  })

  it('refuses writing through symlinks and preserves Unreleased when writing an older version', async () => {
    const repo = await createFixtureRepo()
    const victimPath = path.join(repo, 'victim.txt')
    const linkPath = path.join(repo, 'out-link.md')
    await writeFile(victimPath, 'untouched\n')
    let symlinkCreated = false
    try {
      await symlink(victimPath, linkPath)
      symlinkCreated = true
    } catch (error) {
      if (!(process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM')) {
        throw error
      }
    }
    if (symlinkCreated) {
      expect(() =>
        generateChangelogFromGit({ cwd: repo, notesOnly: true, version: '0.2.0', out: linkPath }),
      ).toThrow(/symlink/i)
      expect(await readFile(victimPath, 'utf8')).toBe('untouched\n')
    }

    // Backfill changelog, add an Unreleased item, then rewrite older version 0.1.0
    generateChangelogFromGit({ cwd: repo, all: true, write: true })
    const initial = await readFile(path.join(repo, 'CHANGELOG.md'), 'utf8')
    const withPending = initial.replace(
      '## [Unreleased]',
      '## [Unreleased]\n\n### Features\n\n- **core**: pending work',
    )
    await writeFile(path.join(repo, 'CHANGELOG.md'), withPending)

    generateChangelogFromGit({ cwd: repo, version: '0.1.0', write: true })
    const afterOlderWrite = await readFile(path.join(repo, 'CHANGELOG.md'), 'utf8')
    expect(afterOlderWrite).toContain('pending work')
    expect(afterOlderWrite).toContain('/compare/v0.2.0...HEAD')
  })
})

describe('repository release config and root CHANGELOG.md', () => {
  it('defines .github/release.yml with expected categories, catch-all, and noise exclusions', async () => {
    const raw = await readFile(path.join(REPO_ROOT, '.github', 'release.yml'), 'utf8')
    expect(raw).toContain('changelog:')
    expect(raw).toContain('exclude:')
    for (const label of ['ignore-for-release', 'duplicate', 'invalid', 'wontfix', 'triage']) {
      expect(raw).toContain(label)
    }
    for (const title of [
      'Breaking Changes',
      'Features',
      'Bug Fixes',
      'Performance',
      'Documentation',
      'CI & Tooling',
      'Other Changes',
    ]) {
      expect(raw).toContain(title)
    }
    expect(raw).toMatch(/Other Changes[\s\S]*labels:\s*\n\s*-\s*["']\*["']/)
  })

  it('ships a policy-clean root CHANGELOG.md covering Unreleased through v0.1.0 and uses mktemp in RELEASING.md', async () => {
    const changelog = await readFile(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8')
    expect(() => assertPublicPolicyClean(changelog)).not.toThrow()
    expect(changelog).toContain('## [Unreleased]')
    expect(changelog).toContain('## [0.13.0]')
    expect(changelog).toContain('## [0.1.0] - 2026-06-22')
    expect(changelog).toContain('`@modelcontextprotocol/server`')
    expect(changelog).not.toMatch(/Co-Authored-By/i)

    const releasing = await readFile(path.join(REPO_ROOT, '.github', 'RELEASING.md'), 'utf8')
    expect(releasing).toContain('mktemp "${TMPDIR:-/tmp}/release-notes-vX.Y.Z.XXXXXX"')
    expect(releasing).not.toContain('XXXXXX.md')
    expect(releasing).not.toContain('/tmp/release-notes-vX.Y.Z.md')
  })
})
