/**
 * Tests for the docs-site generator (ADR-013). Unit-tests the pure path/link helpers, then runs the
 * full build against the REAL public docs into a temp directory and asserts every page renders, the
 * build has no broken internal links, and no unresolved relative `.md` href survives in the output.
 * The generator lives under `scripts/` (never published); this test typechecks it via the import.
 */

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it } from 'vite-plus/test'

import {
  buildDocsSite,
  canLinkAsGitHubBlob,
  extractDescription,
  extractTitle,
  githubHeadingSlug,
  mapDocToOutput,
  rewriteLinks,
} from '../scripts/build-docs-site.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const GITHUB = 'https://github.com/electron-stagewright/electron-stagewright/blob/main/'

describe('mapDocToOutput', () => {
  it('maps the public docs to site-relative HTML paths', () => {
    expect(mapDocToOutput('README.md')).toBe('index.html')
    expect(mapDocToOutput('TOOL-REFERENCE.md')).toBe('tool-reference.html')
    expect(mapDocToOutput('docs/guides/concepts.md')).toBe('guides/concepts.html')
    expect(mapDocToOutput('docs/guides/README.md')).toBe('guides/index.html')
    expect(mapDocToOutput('docs/adr/005-snapshot-schema-v1.md')).toBe(
      'adr/005-snapshot-schema-v1.html',
    )
    expect(mapDocToOutput('.github/CONTRIBUTING.md')).toBe('contributing.html')
  })

  it('does not render internal, template, or local-only files', () => {
    expect(mapDocToOutput('.github/PULL_REQUEST_TEMPLATE.md')).toBeNull()
    expect(mapDocToOutput('docs/ROADMAP.md')).toBeNull()
    expect(mapDocToOutput('packages/core/src/index.ts')).toBeNull()
  })
})

describe('extractTitle', () => {
  it('uses the first H1, stripped of backticks', () => {
    expect(extractTitle('# Concepts — how it works\n\nbody', 'docs/guides/concepts.md')).toBe(
      'Concepts — how it works',
    )
    expect(extractTitle('# The `electron_eval` tool', 'x.md')).toBe('The electron_eval tool')
  })

  it('falls back to the file stem when there is no H1', () => {
    expect(extractTitle('no heading here', 'docs/guides/getting-started.md')).toBe(
      'getting-started',
    )
  })
})

describe('extractDescription', () => {
  it('uses the first prose paragraph as plain text, skipping quotes and status lines', () => {
    const markdown =
      '# Title\n\n> Generated file.\n\nStatus: Accepted (first version; later updates)\n\n' +
      'Use a [plugin](./plugins.md) when `core` needs\n**more** than the built-in tools.\n\nLater text.'
    expect(extractDescription(markdown)).toBe(
      'Use a plugin when core needs more than the built-in tools.',
    )
  })

  it('cuts a long paragraph at a word boundary within 160 characters', () => {
    const description = extractDescription(`# Title\n\n${'evidence '.repeat(40)}`)
    expect(description.length).toBeLessThanOrEqual(160)
    expect(description).toMatch(/evidence…$/)
  })
})

describe('githubHeadingSlug', () => {
  it('matches the GitHub-style anchors used by the source docs', () => {
    expect(githubHeadingSlug('What each response looks like (the agent-UX detail)')).toBe(
      'what-each-response-looks-like-the-agent-ux-detail',
    )
    expect(githubHeadingSlug('The `electron_eval` tool')).toBe('the-electron_eval-tool')
  })
})

describe('rewriteLinks', () => {
  const linkMap = new Map([
    ['docs/guides/concepts.md', 'guides/concepts.html'],
    ['TOOL-REFERENCE.md', 'tool-reference.html'],
  ])
  const exists = (rel: string): boolean => rel === 'examples/minimal-app/README.md'

  it('rewrites a relative .md link to a rendered page, relative to the current page', () => {
    const { html, broken } = rewriteLinks(
      '<a href="./concepts.md">x</a>',
      'docs/guides/getting-started.md',
      'guides/getting-started.html',
      linkMap,
      exists,
    )
    expect(html).toContain('href="concepts.html"')
    expect(broken).toEqual([])
  })

  it('preserves an anchor and resolves a parent path', () => {
    const { html } = rewriteLinks(
      '<a href="../../TOOL-REFERENCE.md#electron_snapshot">ref</a>',
      'docs/guides/concepts.md',
      'guides/concepts.html',
      linkMap,
      exists,
    )
    expect(html).toContain('href="../tool-reference.html#electron_snapshot"')
  })

  it('rewrites a link to a tracked-but-unrendered file to its GitHub blob URL', () => {
    const { html, broken } = rewriteLinks(
      '<a href="../../examples/minimal-app/README.md">example</a>',
      'docs/guides/getting-started.md',
      'guides/getting-started.html',
      linkMap,
      exists,
    )
    expect(html).toContain(`href="${GITHUB}examples/minimal-app/README.md"`)
    expect(broken).toEqual([])
  })

  it('leaves external links and pure anchors untouched', () => {
    const { html } = rewriteLinks(
      '<a href="https://example.com">x</a> <a href="#section">y</a>',
      'docs/guides/concepts.md',
      'guides/concepts.html',
      linkMap,
      exists,
    )
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('href="#section"')
  })

  it('collects a link whose target does not exist as broken', () => {
    const { broken } = rewriteLinks(
      '<a href="./does-not-exist.md">x</a>',
      'docs/guides/concepts.md',
      'guides/concepts.html',
      linkMap,
      exists,
    )
    expect(broken).toEqual(['docs/guides/concepts.md -> ./does-not-exist.md'])
  })
})

describe('canLinkAsGitHubBlob', () => {
  it('allows tracked files but rejects local-only planning docs', () => {
    expect(canLinkAsGitHubBlob(REPO_ROOT, 'LICENSE')).toBe(true)
    // Missing in a fresh public checkout, gitignored in a maintainer checkout; both must be rejected
    // so the generated site never turns local planning docs into public GitHub blob links.
    expect(canLinkAsGitHubBlob(REPO_ROOT, 'docs/PLAN.md')).toBe(false)
  })
})

describe('buildDocsSite (full build against the real docs)', () => {
  let outDir = ''
  afterAll(async () => {
    if (outDir !== '') await rm(outDir, { recursive: true, force: true })
  })

  it('renders every public doc with no broken internal link', async () => {
    outDir = await mkdtemp(path.join(tmpdir(), 'sw-docs-site-'))
    // buildDocsSite throws on a broken internal link, so this test fails before the assertions if
    // the real docs' cross-link graph is broken; the assertions below document the success shape.
    const result = await buildDocsSite({ repoRoot: REPO_ROOT, outDir })
    expect(result.brokenLinks).toEqual([])
    expect(result.pageCount).toBeGreaterThan(20)

    for (const rel of [
      'index.html',
      'guides/concepts.html',
      'guides/choosing-an-electron-mcp-server.html',
      'guides/compatibility.html',
      'adr/index.html',
      'tool-reference.html',
      'sitemap.xml',
      'llms.txt',
      'brand-mark.svg',
      'favicon.svg',
    ]) {
      await expect(readFile(path.join(outDir, rel), 'utf8')).resolves.toBeTruthy()
    }

    const home = await readFile(path.join(outDir, 'index.html'), 'utf8')
    expect(home).toContain('class="page-home"')
    expect(home).toContain('class="sidebar"')
    expect(home).toContain('class="home-hero"')
    expect(home).toContain('Cue the app.')
    expect(home).toContain('Prove the experience.')
    expect(home).toContain('Agentic UX testing for Electron')
    expect(home).toContain(
      'Agentic UX testing for real Electron apps: launch or attach, inspect the accessibility tree',
    )
    expect(home).toContain('Inspect. Act. Assert. Evidence.')
    expect(home).toContain('trace_stop')
    expect(home).not.toContain('electron_trace_stop')
    expect(home).not.toContain('Try the demo')
    expect(home).toContain('role="tablist"')
    expect(home).toContain('data-copy=')
    expect(home).toContain('playwright-electron')
    expect(home).toContain('id="content" tabindex="-1"')
    expect(home).toContain('budgetTokens')
    expect(home.replace(/<[^>]+>/g, '')).toContain('&quot;retryable&quot;: false')
    expect(home.replace(/<[^>]+>/g, '')).toContain('pw-01-surface-1')
    expect(home).not.toContain('console + pageerror checks included')
    expect(home).toContain('class="brand-mark"')
    expect(home).toContain('aria-current="page"')
    expect(home).toContain('id="what-each-response-looks-like-the-agent-ux-detail"')
    expect(home).toContain('Load, configure, and diagnose plugins')
    expect(home).toContain('Choose an Electron MCP server')
    expect(home).toContain('Compatibility')
    expect(home).toContain('<title>Electron Stagewright — Agentic UX testing for Electron</title>')
    expect(home).toContain('<details><summary>Decision records')
    // A project-local install must not replace the Electron version the app already pins.
    expect(home).not.toMatch(/pnpm add[^"<]*electron@\d/)
    const coreManifest = JSON.parse(
      await readFile(path.join(REPO_ROOT, 'packages', 'core', 'package.json'), 'utf8'),
    ) as { readonly devDependencies: Record<string, string> }
    const pwVer = coreManifest.devDependencies['playwright']?.replace(/^\^/, '')
    const electronVer = coreManifest.devDependencies['electron']?.replace(/^\^/, '')
    expect(pwVer).toMatch(/^\d+\.\d+\.\d+$/)
    expect(electronVer).toMatch(/^\d+\.\d+\.\d+$/)
    const copyAttr = home.match(/data-copy="([^"]+)"/)?.[1] ?? ''
    expect(copyAttr).toContain(`playwright@${pwVer}`)
    expect(copyAttr).not.toContain('electron@')
    const strippedHome = home.replace(/<[^>]+>/g, '')
    expect(strippedHome).toContain(`--package playwright@${pwVer}`)
    expect(strippedHome).toContain(`--package electron@${electronVer}`)
    const plugins = (await readdir(path.join(REPO_ROOT, 'packages'))).filter((name) =>
      name.startsWith('plugin-'),
    )
    expect(home).toContain(`${plugins.length} opt-in plugins`)
    // The homepage body is hand-written HTML, so the markdown link check never sees its hrefs.
    const homeBody = home.slice(home.indexOf('<main'), home.indexOf('</main>'))
    for (const [, target = '', fragment] of homeBody.matchAll(
      /href="(?!https?:)([^"#]*)(?:#([^"]+))?"/g,
    )) {
      const page = await readFile(path.join(outDir, target || 'index.html'), 'utf8')
      if (fragment !== undefined) expect(page, target).toContain(`id="${fragment}"`)
    }
    expect(await readFile(path.join(outDir, 'sitemap.xml'), 'utf8')).toContain(
      '<loc>https://electron-stagewright.github.io/electron-stagewright/</loc>',
    )
    // No unresolved RELATIVE `.md` href survives (GitHub-blob `.md` URLs start with https and are ok).
    expect(home).not.toMatch(/href="(?!https?:\/\/)[^"]*\.md"/)

    // SEO chrome: a canonical link + an Open Graph card, and the card image is copied to the root.
    expect(home).toContain('rel="canonical"')
    expect(home).toContain('rel="icon"')
    expect(home).toContain('favicon.svg')
    expect(home).toContain('property="og:image"')
    expect(home).toContain('social-card.png')
    expect((await readFile(path.join(outDir, 'social-card.png'))).byteLength).toBeGreaterThan(0)
    expect(await readFile(path.join(outDir, 'brand-mark.svg'), 'utf8')).toContain(
      'Electron Stagewright cue frame',
    )

    const nested = await readFile(path.join(outDir, 'guides/concepts.html'), 'utf8')
    expect(nested).toContain('href="../favicon.svg"')
    expect(nested).not.toContain('class="home-hero"')
    expect(nested).toContain('class="heading-anchor"')
    expect(await readFile(path.join(outDir, 'adr/index.html'), 'utf8')).toContain('<details open>')
    // Styled surfaces use background tints and full borders rather than leading accent bars.
    const styleMatch = nested.match(/<style>([\s\S]*?)<\/style>/)
    expect(styleMatch?.[1]).toBeTruthy()
    const css = styleMatch?.[1] ?? ''
    expect(css).not.toMatch(/border-(?:left|inline-start)\s*:/)
    expect(css).not.toMatch(/border-(?:left|inline-start)-color/)
    expect(css).not.toMatch(/box-shadow\s*:[^;]*inset[^;]*[2-9]px\s+0/)
    // Inline script must parse cleanly with no syntax errors.
    const scripts = [...home.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? '')
    expect(scripts.length).toBeGreaterThanOrEqual(2)
    for (const src of scripts) {
      expect(() => new Function(src)).not.toThrow()
    }
  }, 15_000)
})
