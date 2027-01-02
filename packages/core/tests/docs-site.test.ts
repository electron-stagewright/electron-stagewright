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

import { JSDOM, type DOMWindow } from 'jsdom'
import { afterAll, describe, expect, it } from 'vite-plus/test'

import {
  buildDocsSite,
  canLinkAsGitHubBlob,
  createMarkdownRenderer,
  extractDescription,
  extractHtmlHeadings,
  extractHtmlPlainBody,
  extractPlainBody,
  extractTitle,
  githubHeadingSlug,
  mapDocToOutput,
  renderToc,
  rewriteLinks,
  sectionForOutput,
  type DocPage,
  type SearchIndexEntry,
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
    // Topbar controls stay hidden without JS so no-JS readers never see dead controls.
    expect(css).toMatch(/\.topbar-controls\s*\{[^}]*display\s*:\s*none/)
    expect(css).toMatch(/\.js\s+\.topbar-controls\s*\{[^}]*display\s*:\s*flex/)
    // Inline script must parse cleanly with no syntax errors.
    const scripts = [...home.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? '')
    expect(scripts.length).toBeGreaterThanOrEqual(2)
    for (const src of scripts) {
      expect(() => new Function(src)).not.toThrow()
    }

    // Root metadata, search dialog, combobox input, and theme toggle markup.
    expect(home).toContain('data-root=""')
    expect(home).toContain('data-page="index.html"')
    expect(nested).toContain('data-root="../"')
    expect(nested).toContain('data-page="guides/concepts.html"')
    expect(home).toContain('id="search-dialog"')
    expect(home).toContain('closedby="any"')
    expect(home).toContain('type="text"')
    expect(home).toContain('inputmode="search"')
    expect(home).toContain('role="combobox"')
    expect(home).toContain('aria-controls="search-results"')
    expect(home).toContain('id="theme-toggle"')
    expect(home).not.toContain('<aside class="toc"')

    // Right-hand TOC is rendered on long inner pages.
    for (const rel of [
      'tool-reference.html',
      'adr/006-error-code-registry.html',
      'guides/plugins.html',
    ]) {
      const pageHtml = await readFile(path.join(outDir, rel), 'utf8')
      expect(pageHtml, rel).toContain('class="has-toc"')
      expect(pageHtml, rel).toContain('<aside class="toc" aria-label="On this page">')
    }

    // Search index matches every rendered HTML page and every indexed heading exists in DOM.
    const searchIndexRaw = await readFile(path.join(outDir, 'search-index.json'), 'utf8')
    const searchIndex = JSON.parse(searchIndexRaw) as SearchIndexEntry[]
    expect(searchIndex.length).toBe(result.pageCount)

    const builtHtmlFiles = await collectHtmlFiles(outDir)
    expect(searchIndex.map((entry) => entry.path).sort()).toEqual(builtHtmlFiles.sort())

    for (const entry of searchIndex) {
      expect(entry.title.trim().length, entry.path).toBeGreaterThan(0)
      expect(entry.section.trim().length, entry.path).toBeGreaterThan(0)
      const html = await readFile(path.join(outDir, entry.path), 'utf8')
      for (const heading of entry.headings) {
        expect(heading.depth === 2 || heading.depth === 3, `${entry.path}#${heading.id}`).toBe(true)
        expect(html, `${entry.path}#${heading.id}`).toContain(`id="${heading.id}"`)
      }
    }

    const homeEntry = searchIndex.find((entry) => entry.path === 'index.html')
    expect(homeEntry?.section).toBe('Home')
    expect(homeEntry?.headings.length).toBe(5)
    expect(homeEntry?.body).toContain('Cue the app. Prove the experience.')
    expect(homeEntry?.body).not.toContain('&amp;')
  }, 15_000)

  it('supports interactive search, XSS/ReDoS safety, and theme toggling in jsdom', async () => {
    const html = await readFile(path.join(outDir, 'tool-reference.html'), 'utf8')
    const indexJson = JSON.parse(
      await readFile(path.join(outDir, 'search-index.json'), 'utf8'),
    ) as SearchIndexEntry[]

    // Search behavior: real index, whitespace tokenization, heading deep links, ARIA combobox.
    let resolveFetch: ((value: unknown) => void) | undefined
    const deferredIndex = new Promise((resolve) => {
      resolveFetch = resolve
    })
    const { dom, window } = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
      fetchImpl: async () => ({
        ok: true,
        json: async () => deferredIndex,
      }),
    })
    const doc = window.document
    const trigger = doc.getElementById('search-trigger')
    const dialog = doc.getElementById('search-dialog') as HTMLDialogElement | null
    const input = doc.getElementById('search-input') as HTMLInputElement | null
    const results = doc.getElementById('search-results')
    expect(trigger).not.toBeNull()
    expect(dialog).not.toBeNull()
    expect(input).not.toBeNull()
    expect(results).not.toBeNull()

    // Typing before fetch resolves re-renders results once fetch completes.
    trigger?.click()
    expect(dialog?.open).toBe(true)
    if (input) {
      input.value = 'assert  state'
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    }
    resolveFetch?.(indexJson)
    await flushMicrotasks()

    const assertLinks = [...(results?.querySelectorAll('a[role="option"]') ?? [])]
    expect(assertLinks.length).toBeGreaterThan(0)
    expect(assertLinks.some((a) => a.getAttribute('href')?.includes('assert-ui-state.html'))).toBe(
      true,
    )
    expect(input?.getAttribute('aria-expanded')).toBe('true')
    expect(input?.getAttribute('aria-activedescendant')).toBe('search-opt-0')
    expect(assertLinks[0]?.getAttribute('aria-selected')).toBe('true')

    // ArrowDown / ArrowUp update aria-activedescendant and aria-selected.
    if (assertLinks.length >= 2) {
      input?.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      )
      expect(input?.getAttribute('aria-activedescendant')).toBe('search-opt-1')
      expect(assertLinks[1]?.getAttribute('aria-selected')).toBe('true')
      expect(assertLinks[0]?.getAttribute('aria-selected')).toBe('false')

      input?.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }),
      )
      expect(input?.getAttribute('aria-activedescendant')).toBe('search-opt-0')
    }

    // IME composition Enter must not navigate or close the dialog.
    const composingEnter = new window.KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(composingEnter, 'isComposing', { value: true })
    input?.dispatchEvent(composingEnter)
    expect(dialog?.open).toBe(true)

    // Snapshot query returns heading-level #id deep links and highlighted <mark> nodes.
    if (input) {
      input.value = 'snapshot'
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    }
    const snapshotLinks = [...(results?.querySelectorAll('a[role="option"]') ?? [])]
    expect(snapshotLinks.length).toBeGreaterThan(0)
    expect(snapshotLinks.some((a) => (a.getAttribute('href') ?? '').includes('#'))).toBe(true)
    expect(results?.querySelector('mark')).not.toBeNull()

    // Regex metacharacters must not throw.
    if (input) {
      input.value = '[('
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    }
    expect(results?.querySelectorAll('a[role="option"]').length).toBe(0)

    // Slash shortcut inside an input must NOT open search.
    dialog?.close()
    expect(dialog?.open).toBe(false)
    const outsideInput = doc.createElement('input')
    doc.body.appendChild(outsideInput)
    outsideInput.focus()
    outsideInput.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }),
    )
    expect(dialog?.open).toBe(false)
    dom.window.close()

    // Adversarial index payload: XSS strings render as plain text; unsafe paths are dropped.
    const maliciousIndex: SearchIndexEntry[] = [
      {
        path: '../secret.html',
        title: 'Traversal attempt',
        section: 'Evil',
        excerpt: 'xssprobe traversal',
        headings: [],
        body: 'xssprobe traversal',
      },
      {
        path: 'javascript:alert(1)',
        title: 'Scheme attempt',
        section: 'Evil',
        excerpt: 'xssprobe scheme',
        headings: [],
        body: 'xssprobe scheme',
      },
      {
        path: 'guides/concepts.html',
        title: '<img src=x onerror=alert(1)> xssprobe',
        section: 'Explanation',
        excerpt: '<script>window.__xss=1</script> xssprobe',
        headings: [{ id: 'safe-id', text: '<b>xssprobe</b>', depth: 2 }],
        body: 'xssprobe <svg onload=alert(1)>',
      },
    ]
    const xssEnv = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
      fetchImpl: async () => ({
        ok: true,
        json: async () => maliciousIndex,
      }),
    })
    xssEnv.window.document.getElementById('search-trigger')?.click()
    await flushMicrotasks()
    const xssInput = xssEnv.window.document.getElementById(
      'search-input',
    ) as HTMLInputElement | null
    if (xssInput) {
      xssInput.value = 'xssprobe'
      xssInput.dispatchEvent(new xssEnv.window.Event('input', { bubbles: true }))
    }
    const xssResults = xssEnv.window.document.getElementById('search-results')
    const xssOptions = [...(xssResults?.querySelectorAll('a[role="option"]') ?? [])]
    expect(xssOptions).toHaveLength(1)
    expect(xssOptions[0]?.getAttribute('href')).toBe('guides/concepts.html#safe-id')
    expect(xssResults?.querySelector('img, script, svg, b')).toBeNull()
    expect(xssResults?.textContent).toContain('<img src=x onerror=alert(1)>')
    xssEnv.dom.window.close()

    // Theme toggle: switch light -> dark -> system revert, meta sync, invalid storage, bfcache, throwing storage.
    const themeEnv = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
      prefersDark: false,
      initialTheme: 'invalid-theme',
    })
    const tDoc = themeEnv.window.document
    const tRoot = tDoc.documentElement
    const themeBtn = tDoc.getElementById('theme-toggle')
    const csMeta = tDoc.querySelector('meta[name="color-scheme"]')
    const tcLight = tDoc.querySelector('meta[name="theme-color"][media*="light"]')
    const tcDark = tDoc.querySelector('meta[name="theme-color"][media*="dark"]')

    // Invalid stored value is ignored.
    expect(tRoot.getAttribute('data-theme')).toBeNull()
    expect(csMeta?.getAttribute('content')).toBe('light dark')

    // Click once (OS is light -> overrides to dark).
    themeBtn?.click()
    expect(tRoot.getAttribute('data-theme')).toBe('dark')
    expect(themeEnv.window.localStorage.getItem('sw-theme')).toBe('dark')
    expect(csMeta?.getAttribute('content')).toBe('dark')
    expect(tcLight?.getAttribute('content')).toBe('#12110e')
    expect(tcDark?.getAttribute('content')).toBe('#12110e')

    // Click again (matches OS light -> reverts to system default).
    themeBtn?.click()
    expect(tRoot.getAttribute('data-theme')).toBeNull()
    expect(themeEnv.window.localStorage.getItem('sw-theme')).toBeNull()
    expect(csMeta?.getAttribute('content')).toBe('light dark')
    expect(tcLight?.getAttribute('content')).toBe('#f8f5ed')
    expect(tcDark?.getAttribute('content')).toBe('#12110e')

    // bfcache pageshow reapplies stored theme.
    themeEnv.window.localStorage.setItem('sw-theme', 'dark')
    const pageshow = new themeEnv.window.Event('pageshow')
    Object.defineProperty(pageshow, 'persisted', { value: true })
    themeEnv.window.dispatchEvent(pageshow)
    expect(tRoot.getAttribute('data-theme')).toBe('dark')
    themeEnv.dom.window.close()

    // Throwing localStorage must not crash initialization or clicks.
    const throwingEnv = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
      throwingStorage: true,
    })
    const throwBtn = throwingEnv.window.document.getElementById('theme-toggle')
    expect(() => throwBtn?.click()).not.toThrow()
    expect(throwingEnv.window.document.documentElement.getAttribute('data-theme')).toBe('dark')
    throwingEnv.dom.window.close()
  }, 15_000)

  it('scrolls search results relative to .search-results rather than <dialog>', async () => {
    const html = await readFile(path.join(outDir, 'tool-reference.html'), 'utf8')
    const indexJson = JSON.parse(
      await readFile(path.join(outDir, 'search-index.json'), 'utf8'),
    ) as SearchIndexEntry[]
    const { dom, window } = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
      fetchImpl: async () => ({ ok: true, json: async () => indexJson }),
    })
    const doc = window.document
    const results = doc.getElementById('search-results')
    const input = doc.getElementById('search-input') as HTMLInputElement | null
    expect(results).not.toBeNull()
    expect(input).not.toBeNull()
    if (!results || !input) return

    doc.getElementById('search-trigger')?.click()
    await flushMicrotasks()
    input.value = 'snapshot'
    input.dispatchEvent(new window.Event('input', { bubbles: true }))

    const links = [...results.querySelectorAll('a[role="option"]')]
    expect(links.length).toBeGreaterThanOrEqual(4)
    const headerOffset = window.getComputedStyle(results).position === 'relative' ? 0 : 92
    Object.defineProperty(results, 'clientHeight', { configurable: true, value: 150 })
    for (const [idx, link] of links.entries()) {
      Object.defineProperty(link, 'offsetTop', {
        configurable: true,
        value: headerOffset + idx * 60,
      })
      Object.defineProperty(link, 'offsetHeight', { configurable: true, value: 60 })
    }
    results.scrollTop = 0

    for (let i = 0; i < 3; i++) {
      input.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      )
    }
    expect(input.getAttribute('aria-activedescendant')).toBe('search-opt-3')
    expect(results.scrollTop).toBeGreaterThan(0)

    for (let i = 0; i < 3; i++) {
      input.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }),
      )
    }
    expect(input.getAttribute('aria-activedescendant')).toBe('search-opt-0')
    expect(results.scrollTop).toBe(0)
    dom.window.close()
  }, 15_000)

  it('keeps static aria-label="Dark theme" with dynamic aria-pressed on #theme-toggle', async () => {
    const html = await readFile(path.join(outDir, 'tool-reference.html'), 'utf8')
    expect(html).toContain('id="theme-toggle"')
    expect(html).toContain('aria-label="Dark theme"')

    const { dom, window } = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
      prefersDark: false,
    })
    const themeBtn = window.document.getElementById('theme-toggle')
    expect(themeBtn?.getAttribute('aria-label')).toBe('Dark theme')
    expect(themeBtn?.getAttribute('aria-pressed')).toBe('false')

    themeBtn?.click()
    expect(themeBtn?.getAttribute('aria-label')).toBe('Dark theme')
    expect(themeBtn?.getAttribute('aria-pressed')).toBe('true')

    themeBtn?.click()
    expect(themeBtn?.getAttribute('aria-label')).toBe('Dark theme')
    expect(themeBtn?.getAttribute('aria-pressed')).toBe('false')
    dom.window.close()
  }, 15_000)

  it('does not hijack Cmd/Ctrl+Shift+K while preserving Caps Lock Ctrl+K', async () => {
    const html = await readFile(path.join(outDir, 'tool-reference.html'), 'utf8')
    const { dom, window } = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
    })
    const doc = window.document
    const dialog = doc.getElementById('search-dialog') as HTMLDialogElement | null

    const ctrlShiftK = new window.KeyboardEvent('keydown', {
      key: 'K',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    doc.dispatchEvent(ctrlShiftK)
    expect(ctrlShiftK.defaultPrevented).toBe(false)
    expect(dialog?.open).toBe(false)

    const metaShiftK = new window.KeyboardEvent('keydown', {
      key: 'K',
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    doc.dispatchEvent(metaShiftK)
    expect(metaShiftK.defaultPrevented).toBe(false)
    expect(dialog?.open).toBe(false)

    const capsCtrlK = new window.KeyboardEvent('keydown', {
      key: 'K',
      ctrlKey: true,
      shiftKey: false,
      bubbles: true,
      cancelable: true,
    })
    doc.dispatchEvent(capsCtrlK)
    expect(capsCtrlK.defaultPrevented).toBe(true)
    expect(dialog?.open).toBe(true)
    dom.window.close()
  }, 15_000)

  it('gates search setup on native <dialog> support and catches showModal InvalidStateError', async () => {
    const html = await readFile(path.join(outDir, 'tool-reference.html'), 'utf8')
    let fetchCount = 0
    const noDialogEnv = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
      polyfillDialog: false,
      fetchImpl: async () => {
        fetchCount++
        return { ok: true, json: async () => [] }
      },
    })
    const noDialogErrors: unknown[] = []
    noDialogEnv.window.addEventListener('error', (ev) => {
      noDialogErrors.push(ev.error)
      ev.preventDefault()
    })
    const noDialogTrigger = noDialogEnv.window.document.getElementById('search-trigger')
    expect(noDialogTrigger?.hidden).toBe(true)
    expect(noDialogTrigger && noDialogEnv.window.getComputedStyle(noDialogTrigger).display).toBe(
      'none',
    )
    noDialogTrigger?.click()

    const ctrlK = new noDialogEnv.window.KeyboardEvent('keydown', {
      key: 'k',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    noDialogEnv.window.document.dispatchEvent(ctrlK)
    expect(ctrlK.defaultPrevented).toBe(false)

    const slash = new noDialogEnv.window.KeyboardEvent('keydown', {
      key: '/',
      bubbles: true,
      cancelable: true,
    })
    noDialogEnv.window.document.dispatchEvent(slash)
    expect(slash.defaultPrevented).toBe(false)
    expect(fetchCount).toBe(0)
    expect(noDialogErrors).toEqual([])
    noDialogEnv.dom.window.close()

    const invalidStateEnv = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
      showModalImpl() {
        throw new Error('InvalidStateError')
      },
    })
    const invalidStateErrors: unknown[] = []
    invalidStateEnv.window.addEventListener('error', (ev) => {
      invalidStateErrors.push(ev.error)
      ev.preventDefault()
    })
    invalidStateEnv.window.document.getElementById('search-trigger')?.click()
    expect(invalidStateErrors).toEqual([])
    invalidStateEnv.dom.window.close()
  }, 15_000)

  it('bounds search query length, deduplicates tokens, and truncates #search-status', async () => {
    const html = await readFile(path.join(outDir, 'tool-reference.html'), 'utf8')
    expect(html).toContain('maxlength="200"')
    const indexJson = JSON.parse(
      await readFile(path.join(outDir, 'search-index.json'), 'utf8'),
    ) as SearchIndexEntry[]
    const { dom, window } = createSiteDom(html, {
      url: 'http://127.0.0.1/tool-reference.html',
      fetchImpl: async () => ({ ok: true, json: async () => indexJson }),
    })
    const doc = window.document
    const input = doc.getElementById('search-input') as HTMLInputElement | null
    const statusEl = doc.getElementById('search-status')
    const results = doc.getElementById('search-results')
    expect(input?.getAttribute('maxlength')).toBe('200')

    doc.getElementById('search-trigger')?.click()
    await flushMicrotasks()

    const startMs = performance.now()
    if (input) {
      input.value = 'x'.repeat(65_536)
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    }
    expect(performance.now() - startMs).toBeLessThan(1000)
    expect(statusEl?.textContent).toBe(`No results for "${'x'.repeat(60)}…".`)

    // Clamping happens before .trim(): >200 leading spaces becomes an empty query.
    if (input) {
      input.value = `${' '.repeat(250)}snapshot`
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    }
    expect(statusEl?.textContent).toBe('Type to search documentation.')

    // Repeated tokens are deduplicated so later unique tokens still participate in matching.
    if (input) {
      input.value = `${'snapshot '.repeat(12)}zzznomatch`
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    }
    expect(results?.querySelectorAll('a[role="option"]').length).toBe(0)
    dom.window.close()
  }, 15_000)
})

describe('sectionForOutput', () => {
  const projectPages: DocPage[] = [
    { sourceRel: '.github/SECURITY.md', outputRel: 'security.html', title: 'Security Policy' },
  ]

  it('maps every nav group, decision records, and project pages to their section', () => {
    expect(sectionForOutput('index.html', projectPages)).toBe('Home')
    expect(sectionForOutput('guides/getting-started.html', projectPages)).toBe('Tutorial')
    expect(sectionForOutput('guides/plugins.html', projectPages)).toBe('How-to')
    expect(sectionForOutput('guides/concepts.html', projectPages)).toBe('Explanation')
    expect(sectionForOutput('tool-reference.html', projectPages)).toBe('Reference')
    expect(sectionForOutput('adr/index.html', projectPages)).toBe('Reference')
    expect(sectionForOutput('adr/006-error-code-registry.html', projectPages)).toBe(
      'Decision records',
    )
    expect(sectionForOutput('security.html', projectPages)).toBe('Project')
  })

  it('throws on an unmapped page', () => {
    expect(() => sectionForOutput('guides/unmapped-page.html', projectPages)).toThrow(/unmapped/i)
  })
})

describe('extractPlainBody', () => {
  it('extracts prose from paragraphs, tables, and lists while skipping code and headings', () => {
    const md = [
      '# Top Heading',
      '',
      '## Sub Heading',
      '',
      'Intro paragraph with `inline` and **bold**.',
      '',
      '```ts',
      'const skippedCodeBlock = true',
      '```',
      '',
      '| Tool | Purpose |',
      '| --- | --- |',
      '| `electron_snapshot` | Capture accessibility tree |',
      '',
      '- First list item',
      '  - Nested list item',
      '',
      '> Quoted guidance text.',
    ].join('\n')
    const body = extractPlainBody(md)
    expect(body).toContain('Intro paragraph with inline and bold.')
    expect(body).toContain('electron_snapshot')
    expect(body).toContain('Capture accessibility tree')
    expect(body).toContain('First list item')
    expect(body).toContain('Nested list item')
    expect(body).toContain('Quoted guidance text.')
    expect(body).not.toContain('skippedCodeBlock')
    expect(body).not.toContain('Top Heading')
    expect(body).not.toContain('Sub Heading')
  })
})

describe('extractHtmlHeadings and extractHtmlPlainBody', () => {
  it('extracts only h2/h3 headings with real DOM ids and decodes entities once', () => {
    const html = [
      '<h2 id="one">Security &amp; <code>plugins</code></h2>',
      '<h3>Unanchored card heading</h3>',
      '<h3 id="two">Sub &lt;section&gt;</h3>',
    ].join('')
    expect(extractHtmlHeadings(html)).toEqual([
      { id: 'one', text: 'Security & plugins', depth: 2 },
      { id: 'two', text: 'Sub <section>', depth: 3 },
    ])
  })

  it('decodes HTML entities once, preserves tag word boundaries, and strips pre/script/style', () => {
    const html =
      '<style>.x{color:red}</style><script>var secret=1</script><pre>code_ignored()</pre>' +
      '<h1>Cue the app.<span>Prove</span></h1><p>CLI &amp; plugins (&amp;lt;tag&amp;gt;)</p>'
    const body = extractHtmlPlainBody(html)
    expect(body).toBe('Cue the app. Prove CLI & plugins (&lt;tag&gt;)')
  })
})

describe('createMarkdownRenderer heading collection', () => {
  it('strips markdown escapes and backticks from collected h2/h3 headings', async () => {
    const { marked, headings } = createMarkdownRenderer()
    await marked.parse('# Ignored H1\n\n## Using `expect_*` and expect\\_\\*\n\n### Sub `tool`\n')
    expect(headings).toEqual([
      { id: 'using-expect_-and-expect_', text: 'Using expect_* and expect_*', depth: 2 },
      { id: 'sub-tool', text: 'Sub tool', depth: 3 },
    ])
  })
})

describe('renderToc', () => {
  it('omits TOC when fewer than 3 headings exist', () => {
    expect(
      renderToc([
        { id: 'a', text: 'Alpha', depth: 2 },
        { id: 'b', text: 'Beta', depth: 3 },
      ]),
    ).toBe('')
  })

  it('renders h2 and h3 hierarchy with escaped text when 3+ headings exist', () => {
    const toc = renderToc([
      { id: 'overview', text: 'Overview', depth: 2 },
      { id: 'details', text: 'A & <B>', depth: 3 },
      { id: 'summary', text: 'Summary', depth: 2 },
    ])
    expect(toc).toContain('<aside class="toc" aria-label="On this page">')
    expect(toc).toContain('<li><a href="#overview">Overview</a></li>')
    expect(toc).toContain('<li class="toc-h3"><a href="#details">A &amp; &lt;B&gt;</a></li>')
    expect(toc).toContain('<li><a href="#summary">Summary</a></li>')
  })
})

async function collectHtmlFiles(dir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...(await collectHtmlFiles(path.join(dir, entry.name), rel)))
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      files.push(rel)
    }
  }
  return files
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function createSiteDom(
  html: string,
  opts: {
    url?: string
    prefersDark?: boolean
    initialTheme?: string
    throwingStorage?: boolean
    polyfillDialog?: boolean
    showModalImpl?: (this: HTMLDialogElement) => void
    fetchImpl?: (input: unknown) => Promise<{ ok: boolean; json: () => Promise<unknown> }>
  } = {},
): { dom: JSDOM; window: DOMWindow } {
  const dom = new JSDOM(html, {
    url: opts.url ?? 'http://127.0.0.1/',
    runScripts: 'dangerously',
    beforeParse(win) {
      if (opts.throwingStorage) {
        Object.defineProperty(win, 'localStorage', {
          configurable: true,
          get() {
            throw new Error('Storage blocked')
          },
        })
      } else if (opts.initialTheme !== undefined) {
        win.localStorage.setItem('sw-theme', opts.initialTheme)
      }

      if (opts.polyfillDialog !== false) {
        const proto = win.HTMLDialogElement.prototype as HTMLDialogElement & {
          showModal?: () => void
          close?: () => void
        }
        proto.showModal =
          opts.showModalImpl ??
          function showModal(this: HTMLDialogElement) {
            this.setAttribute('open', '')
          }
        proto.close = function close(this: HTMLDialogElement) {
          if (!this.hasAttribute('open')) return
          this.removeAttribute('open')
          this.dispatchEvent(new win.Event('close'))
        }
      }

      Object.defineProperty(win, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        },
      })
      Object.defineProperty(win, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        },
      })
      Object.defineProperty(win, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (query: string) => ({
          matches: query.includes('dark') ? Boolean(opts.prefersDark) : false,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
      })
      Object.defineProperty(win, 'fetch', {
        configurable: true,
        writable: true,
        value:
          opts.fetchImpl ??
          (async () => ({
            ok: true,
            json: async () => [],
          })),
      })
    },
  })
  return { dom, window: dom.window }
}
