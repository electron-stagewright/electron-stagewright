/**
 * Static-site generator for the public docs (ADR-013). A deliberately lean markdown→HTML pipeline —
 * one markdown library, no framework — that consumes the tracked public docs in place (the guides,
 * the ADRs, the generated tool reference, the root README) and emits a browsable `site/` of linked
 * HTML pages with a Diátaxis-grouped sidebar, syntax-highlighted code, a copied `llms.txt`, and a
 * `sitemap.xml`. Relative `.md` links are rewritten to the mapped `.html` path; an unresolvable
 * internal link FAILS the build (a guard that complements the source-link check in
 * `docs-guides.test.ts`).
 *
 * It lives under `scripts/` (never `src/`), so neither it nor its build-only `marked`/`highlight.js`
 * dependencies ship in the published `dist/`. Run it with `pnpm docs:site`.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import hljs from 'highlight.js'
import { lexer, Marked, type RendererObject, type Token, type Tokens } from 'marked'
import { markedHighlight } from 'marked-highlight'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(HERE, '..', '..', '..')
/** Base URL for `sitemap.xml` — the project's GitHub Pages origin. */
const SITE_BASE_URL = 'https://electron-stagewright.github.io/electron-stagewright/'
/** Site-wide meta description — the search snippet and the Open Graph / Twitter card description. */
const SITE_DESCRIPTION =
  'Agentic UX testing for real Electron apps: launch or attach, inspect the accessibility tree, assert behavior, and capture bounded evidence through MCP.'
/** Social-card image (1200x630) served at the site root; the Open Graph / Twitter card image. */
const SOCIAL_CARD_URL = `${SITE_BASE_URL}social-card.png`
const SOCIAL_CARD_ALT = 'Electron Stagewright: Cue the app. Prove the experience.'
/** GitHub blob base for links to tracked repo files that are not rendered into the site. */
const GITHUB_BLOB_BASE = 'https://github.com/electron-stagewright/electron-stagewright/blob/main/'

/**
 * One source doc to render. `sourceRel` is repo-root-relative (`docs/guides/concepts.md`);
 * `outputRel` is site-root-relative (`guides/concepts.html`); `title` feeds the `<title>` and nav.
 */
export interface DocPage {
  readonly sourceRel: string
  readonly outputRel: string
  readonly title: string
}

/** One H2/H3 heading collected for the right-hand TOC and client-side search index. */
export interface HeadingItem {
  readonly id: string
  readonly text: string
  readonly depth: 2 | 3
}

/** One entry emitted to `search-index.json` for client-side documentation search. */
export interface SearchIndexEntry {
  readonly path: string
  readonly title: string
  readonly section: string
  readonly excerpt: string
  readonly headings: readonly HeadingItem[]
  readonly body: string
}

/** The site-relative output path for a repo-relative source doc, or `null` if it is not rendered. */
export function mapDocToOutput(sourceRel: string): string | null {
  const normalized = sourceRel.replace(/\\/g, '/')
  if (normalized === 'README.md') return 'index.html'
  if (normalized === 'TOOL-REFERENCE.md') return 'tool-reference.html'
  for (const [dir, prefix] of [
    ['docs/guides/', 'guides/'],
    ['docs/adr/', 'adr/'],
  ] as const) {
    if (normalized.startsWith(dir) && normalized.endsWith('.md')) {
      const base = normalized.slice(dir.length, -'.md'.length)
      // The directory README becomes that section's index.html.
      return `${prefix}${base === 'README' ? 'index' : base}.html`
    }
  }
  // The public community docs — an allowlist, so GitHub templates (PULL_REQUEST_TEMPLATE, issue
  // forms) are not rendered as doc pages. Links to a non-rendered file fall back to its GitHub URL.
  if (normalized.startsWith('.github/') && normalized.endsWith('.md')) {
    const base = normalized.slice('.github/'.length, -'.md'.length)
    const COMMUNITY = new Set([
      'CONTRIBUTING',
      'GOVERNANCE',
      'SECURITY',
      'RELEASING',
      'CODE_OF_CONDUCT',
    ])
    return COMMUNITY.has(base) ? `${base.toLowerCase()}.html` : null
  }
  return null
}

/** The first `# H1` of a markdown doc, or the file stem when it has none — used as the page title. */
export function extractTitle(markdown: string, sourceRel: string): string {
  const h1 = markdown.match(/^#\s+(.+?)\s*$/m)
  if (h1?.[1] !== undefined) return h1[1].replace(/`/g, '')
  return path.basename(sourceRel).replace(/\.[^.]+$/, '')
}

/** Visible text of inline markdown tokens, without link targets or emphasis markers. */
function plainText(tokens: readonly Token[]): string {
  return tokens
    .map((token) =>
      'tokens' in token && token.tokens
        ? plainText(token.tokens)
        : 'text' in token
          ? token.text
          : '',
    )
    .join('')
}

/** The first prose paragraph as a search-snippet-sized `<meta name="description">`. */
export function extractDescription(markdown: string): string {
  const lead = lexer(markdown).find(
    (token) => token.type === 'paragraph' && !token.raw.startsWith('Status:'),
  )
  const text = lead ? plainText([lead]).replace(/\s+/g, ' ').trim() : ''
  if (text.length < 30) return SITE_DESCRIPTION
  return text.length <= 160 ? text : `${text.slice(0, 159).replace(/\s+\S*$/, '')}…`
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Decode standard HTML entities in a single pass so `&amp;lt;` becomes `&lt;`, never `<`. */
function decodeHtmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39|apos);/g, (entity) => {
    switch (entity) {
      case '&amp;':
        return '&'
      case '&lt;':
        return '<'
      case '&gt;':
        return '>'
      case '&quot;':
        return '"'
      case '&#39;':
      case '&apos;':
        return "'"
      default:
        return entity
    }
  })
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const cut = text.slice(0, maxChars).replace(/\s+\S*$/, '')
  return cut.length > 0 ? cut : text.slice(0, maxChars)
}

/** Extract searchable prose from markdown, including tables and lists, skipping code and headings. */
export function extractPlainBody(markdown: string, maxChars = 1200): string {
  const parts: string[] = []
  const walk = (tokens: readonly Token[]): void => {
    for (const token of tokens) {
      if (token.type === 'code' || token.type === 'heading' || token.type === 'html') continue
      if (token.type === 'paragraph') {
        const text = plainText(token.tokens ?? [token]).trim()
        if (text !== '') parts.push(text)
      } else if (token.type === 'blockquote' && 'tokens' in token && Array.isArray(token.tokens)) {
        walk(token.tokens)
      } else if (token.type === 'list' && 'items' in token && Array.isArray(token.items)) {
        for (const item of token.items as readonly Tokens.ListItem[]) {
          walk(item.tokens)
        }
      } else if (token.type === 'table') {
        const table = token as Tokens.Table
        for (const cell of table.header) {
          const text = plainText(cell.tokens).trim()
          if (text !== '') parts.push(text)
        }
        for (const row of table.rows) {
          for (const cell of row) {
            const text = plainText(cell.tokens).trim()
            if (text !== '') parts.push(text)
          }
        }
      } else if (token.type === 'text') {
        const text =
          'tokens' in token && Array.isArray(token.tokens)
            ? plainText(token.tokens).trim()
            : token.text.trim()
        if (text !== '') parts.push(text)
      }
    }
  }
  walk(lexer(markdown))
  return truncateText(parts.join(' ').replace(/\s+/g, ' ').trim(), maxChars)
}

/** Extract `<h2|h3 id="...">` headings with real DOM ids from hand-written HTML (e.g. homepage). */
export function extractHtmlHeadings(html: string): HeadingItem[] {
  const headings: HeadingItem[] = []
  for (const match of html.matchAll(/<h([23])\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const depth = Number(match[1]) === 3 ? 3 : 2
    const id = decodeHtmlEntities(match[2] ?? '').trim()
    const rawInner = match[3] ?? ''
    const text = decodeHtmlEntities(rawInner.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim()
    if (id !== '' && text !== '') {
      headings.push({ id, text, depth })
    }
  }
  return headings
}

/** Extract searchable prose from hand-written HTML, stripping code/style/script and decoding entities once. */
export function extractHtmlPlainBody(html: string, maxChars = 1200): string {
  const stripped = html
    .replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
  const collapsed = decodeHtmlEntities(stripped).replace(/\s+/g, ' ').trim()
  return truncateText(collapsed, maxChars)
}

/** Render the right-hand "On this page" TOC when a page has at least 3 H2/H3 headings. */
export function renderToc(headings: readonly HeadingItem[]): string {
  if (headings.length < 3) return ''
  const items = headings
    .map((h) => {
      const cls = h.depth === 3 ? ' class="toc-h3"' : ''
      return `<li${cls}><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`
    })
    .join('')
  return `<aside class="toc" aria-label="On this page"><p class="toc-title">On this page</p><ul>${items}</ul></aside>`
}

/** GitHub-style heading slug, matching the anchors our markdown docs already link to. */
export function githubHeadingSlug(text: string): string {
  const slug = text
    .replace(/`([^`]*)`/g, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]+/gu, '')
    .trim()
    .replace(/\s+/g, '-')
  return slug === '' ? 'section' : slug
}

/** Create a per-page markdown renderer that also collects deduplicated H2/H3 headings. */
export function createMarkdownRenderer(): { marked: Marked; headings: HeadingItem[] } {
  const headingCounts = new Map<string, number>()
  const headings: HeadingItem[] = []
  const renderer: RendererObject = {
    heading(this, token: Tokens.Heading) {
      const base = githubHeadingSlug(token.text)
      const count = headingCounts.get(base) ?? 0
      headingCounts.set(base, count + 1)
      const id = count === 0 ? base : `${base}-${count}`
      const labelText = plainText(token.tokens).replace(/\s+/g, ' ').trim()
      if (token.depth === 2 || token.depth === 3) {
        headings.push({ id, text: labelText, depth: token.depth })
      }
      const anchor =
        token.depth === 2 || token.depth === 3
          ? `<a class="heading-anchor" href="#${escapeHtml(id)}" aria-label="Link to ${escapeHtml(labelText)}">#</a>`
          : ''
      return `<h${token.depth} id="${escapeHtml(id)}">${this.parser.parseInline(token.tokens)}${anchor}</h${token.depth}>\n`
    },
  }

  const marked = new Marked(
    markedHighlight({
      emptyLangClass: 'hljs',
      langPrefix: 'hljs language-',
      highlight(code, lang) {
        const language = lang && hljs.getLanguage(lang) ? lang : undefined
        return language ? hljs.highlight(code, { language }).value : hljs.highlightAuto(code).value
      },
    }),
    { renderer },
  )
  return { marked, headings }
}

/** The `../`-prefix that turns a site-root-relative path into one relative to `fromOutputRel`. */
function relativePrefix(fromOutputRel: string): string {
  const depth = fromOutputRel.split('/').length - 1
  return '../'.repeat(depth)
}

/**
 * Rewrite relative links in rendered HTML. A relative link to a rendered page becomes the mapped
 * `.html`, relative to the current page; a relative link to any other tracked repo file (an example
 * README, `LICENSE`, …) becomes its GitHub blob URL; a relative link whose target does not exist is
 * collected as broken. External (`scheme:`) links and pure `#anchors` are left untouched.
 */
export function rewriteLinks(
  html: string,
  sourceRel: string,
  outputRel: string,
  linkMap: ReadonlyMap<string, string>,
  repoFileCanLink: (repoRel: string) => boolean,
): { html: string; broken: string[] } {
  const broken: string[] = []
  const fromOutputDir = path.posix.dirname(outputRel)
  const sourceDir = path.posix.dirname(sourceRel.replace(/\\/g, '/'))

  const rewriteHrefs = (segment: string): string =>
    segment.replace(/href="([^"]*)"/g, (match, href: string) => {
      if (href === '' || href.startsWith('#')) return match
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return match // http:, https:, mailto:, …
      const hashIndex = href.indexOf('#')
      const filePart = hashIndex === -1 ? href : href.slice(0, hashIndex)
      const suffix = hashIndex === -1 ? '' : href.slice(hashIndex)
      const targetRel = path.posix.normalize(path.posix.join(sourceDir, filePart))

      const mapped = linkMap.get(targetRel)
      if (mapped !== undefined) {
        return `href="${path.posix.relative(fromOutputDir, mapped)}${suffix}"`
      }
      if (repoFileCanLink(targetRel)) {
        return `href="${GITHUB_BLOB_BASE}${targetRel}${suffix}"`
      }
      broken.push(`${sourceRel} -> ${href}`)
      return match
    })

  // Rewrite hrefs only OUTSIDE <pre>…</pre> — a code sample may contain a literal href="…/x.md".
  // Splitting on a capturing group puts the <pre> blocks at odd indices, which are left verbatim.
  const rewritten = html
    .split(/(<pre[\s\S]*?<\/pre>)/g)
    .map((segment, index) => (index % 2 === 0 ? rewriteHrefs(segment) : segment))
    .join('')

  return { html: rewritten, broken }
}

/**
 * Whether a non-rendered repo path is safe to expose as a GitHub blob link. Existence alone is not
 * enough: local planning files under `docs/` exist in the maintainer checkout but are gitignored, so
 * linking them would ship a public 404 and leak private planning vocabulary. `git ls-files` answers
 * against the index, so staged public docs also count during local review.
 */
export function canLinkAsGitHubBlob(repoRoot: string, repoRel: string): boolean {
  const normalized = repoRel.replace(/\\/g, '/')
  if (!existsSync(path.join(repoRoot, normalized))) return false
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', normalized], {
      cwd: repoRoot,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

interface NavGroup {
  readonly heading: string | null
  readonly items: readonly { readonly target: string; readonly label: string }[]
}

const NAV_GROUPS: readonly NavGroup[] = [
  { heading: null, items: [{ target: 'index.html', label: 'Home' }] },
  {
    heading: 'Tutorial',
    items: [{ target: 'guides/getting-started.html', label: 'Getting started' }],
  },
  {
    heading: 'How-to',
    items: [
      { target: 'guides/connect-your-mcp-client.html', label: 'Connect your MCP client' },
      { target: 'guides/demo.html', label: 'Try the packaged demo' },
      { target: 'guides/launch-or-attach.html', label: 'Launch, attach, or inject' },
      { target: 'guides/assert-ui-state.html', label: 'Assert UI state' },
      { target: 'guides/type-into-code-editors.html', label: 'Type into code editors' },
      { target: 'guides/verify-desktop-change.html', label: 'Verify a desktop change' },
      { target: 'guides/cli-driver.html', label: 'Drive Electron from the CLI' },
      { target: 'guides/capture-diagnostics.html', label: 'Capture diagnostics' },
      { target: 'guides/plugins.html', label: 'Load, configure, and diagnose plugins' },
      {
        target: 'guides/migrate-from-electron-driver.html',
        label: 'Migrate from electron-driver',
      },
    ],
  },
  {
    heading: 'Explanation',
    items: [
      { target: 'guides/concepts.html', label: 'Concepts' },
      {
        target: 'guides/choosing-an-electron-mcp-server.html',
        label: 'Choose an Electron MCP server',
      },
      { target: 'guides/compatibility.html', label: 'Compatibility' },
      { target: 'guides/security-model.html', label: 'Security model' },
    ],
  },
  {
    heading: 'Reference',
    items: [
      { target: 'tool-reference.html', label: 'Tool reference' },
      { target: 'guides/index.html', label: 'Guides index' },
      { target: 'adr/index.html', label: 'Architecture decisions' },
    ],
  },
]

/** Map a site-relative output path to its navigation section name; throws on unmapped pages. */
export function sectionForOutput(outputRel: string, projectPages: readonly DocPage[]): string {
  for (const group of NAV_GROUPS) {
    if (group.items.some((item) => item.target === outputRel)) {
      return group.heading ?? 'Home'
    }
  }
  if (outputRel.startsWith('adr/')) return 'Decision records'
  if (projectPages.some((page) => page.outputRel === outputRel)) return 'Project'
  throw new Error(`Unmapped docs page in sectionForOutput: ${outputRel}`)
}

/** Build the shared Diátaxis-grouped sidebar, with hrefs relative to `currentOutputRel`. */
function renderNav(
  currentOutputRel: string,
  adrPages: readonly DocPage[],
  projectPages: readonly DocPage[],
): string {
  const prefix = relativePrefix(currentOutputRel)
  const link = (target: string, label: string): string => {
    const active = target === currentOutputRel
    const cls = active ? ' class="active"' : ''
    const current = active ? ' aria-current="page"' : ''
    return `<li><a href="${prefix}${target}"${cls}${current}>${escapeHtml(label)}</a></li>`
  }
  const groups: readonly NavGroup[] = [
    ...NAV_GROUPS,
    {
      heading: 'Project',
      items: projectPages.map((p) => ({ target: p.outputRel, label: p.title })),
    },
  ]
  const sections = groups
    .map(({ heading, items }) => {
      const head = heading === null ? '' : `<h3>${escapeHtml(heading)}</h3>`
      return `${head}<ul>${items.map((i) => link(i.target, i.label)).join('')}</ul>`
    })
    .join('\n')
  const records = adrPages.filter((p) => p.outputRel !== 'adr/index.html')
  const open = currentOutputRel.startsWith('adr/') ? ' open' : ''
  return `${sections}
<details${open}><summary>Decision records (${records.length})</summary><ul>${records.map((p) => link(p.outputRel, p.title)).join('')}</ul></details>`
}

/** Shared Cue Frame dark palette tokens, reused for OS dark mode and manual `[data-theme="dark"]`. */
const DARK_TOKENS = `--bg:#12110e;--bg-elev:#191712;--surface:#1e1b15;--surface-2:#28231a;
--fg:#f0ecdf;--muted:#b6afa0;--faint:#9b9485;--line:#2e2a20;--line-2:#4f4737;
--accent:#f0b552;--accent-strong:#ffd081;--accent-soft:rgba(240,181,82,.14);--signal:#8dbb91;
--shadow:0 1px 2px rgba(0,0,0,.35),0 22px 54px -28px rgba(0,0,0,.8);
--shadow-lift:0 8px 24px rgba(0,0,0,.45),0 28px 64px -24px rgba(0,0,0,.88);
--hl-comment:#979181;--hl-kw:#f0876a;--hl-str:#a6cf8a;--hl-num:#6fc2d8;--hl-fn:#f0b552;--hl-type:#6cc5c0`

/** Self-contained styling: the Cue Frame identity, responsive docs layout, and tuned hljs palette. */
const CSS = `
:root{color-scheme:light dark;
--bg:#f8f5ed;--bg-elev:#fffdf8;--surface:#f1ede3;--surface-2:#e8e1d3;
--fg:#191813;--muted:#524d43;--faint:#5c564a;--line:#dfd8c8;--line-2:#b7ae9c;
--accent:#a94e08;--accent-strong:#843b06;--accent-soft:#f7e7c9;--signal:#2d613b;
--shadow:0 1px 2px rgba(45,36,22,.05),0 18px 50px -28px rgba(55,39,17,.28);
--shadow-lift:0 4px 12px rgba(45,36,22,.08),0 24px 56px -26px rgba(55,39,17,.32);
--hl-comment:#686357;--hl-kw:#b03a2e;--hl-str:#2f6b36;--hl-num:#185f78;--hl-fn:#945305;--hl-type:#0f6d73;
--font-display:"Avenir Next",Avenir,"Segoe UI Variable Display","Segoe UI",sans-serif;
--font-sans:"Avenir Next",Avenir,"Segoe UI Variable Text","Segoe UI",sans-serif;
--font-mono:"SFMono-Regular","SF Mono","Cascadia Code","Roboto Mono",Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${DARK_TOKENS}}}
:root[data-theme="dark"]{color-scheme:dark;${DARK_TOKENS}}
:root[data-theme="light"]{color-scheme:light}
*{box-sizing:border-box}html{scroll-behavior:smooth}
html.nav-open,html.nav-open body{overflow:hidden}
body{margin:0;font-family:var(--font-sans);font-size:16px;line-height:1.72;color:var(--fg);background:
radial-gradient(circle at 82% -10%,color-mix(in srgb,var(--accent) 10%,transparent),transparent 30rem),
radial-gradient(circle at 14% 28%,color-mix(in srgb,var(--accent) 5%,transparent),transparent 26rem),
linear-gradient(color-mix(in srgb,var(--line) 28%,transparent) 1px,transparent 1px),
linear-gradient(90deg,color-mix(in srgb,var(--line) 22%,transparent) 1px,transparent 1px),
var(--bg);background-size:auto,auto,64px 64px,64px 64px,auto;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
body:before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;opacity:.2;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 180 180' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.08'/%3E%3C/svg%3E")}
::selection{background:var(--accent-soft)}
a{color:var(--accent);text-decoration:none}
.skip{position:fixed;left:8px;top:8px;z-index:30;display:inline-flex;align-items:center;min-height:44px;background:var(--fg);color:var(--bg);font-size:13px;font-weight:620;padding:0 16px;border-radius:8px;transform:translateY(-180%);transition:transform .16s}
.skip:focus{transform:none}
.topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:18px;height:68px;padding:0 max(22px,calc((100vw - 1380px)/2));border-bottom:1px solid color-mix(in srgb,var(--line) 82%,transparent);background:color-mix(in srgb,var(--bg) 86%,transparent);-webkit-backdrop-filter:saturate(1.3) blur(16px);backdrop-filter:saturate(1.3) blur(16px)}
.topbar:after{content:"";position:absolute;left:0;bottom:-1px;width:clamp(120px,18vw,260px);height:1px;background:var(--accent)}
.topbar-left{display:flex;align-items:center;gap:12px;min-width:0}
.topbar-right{display:flex;align-items:center;gap:10px;flex:0 0 auto}
.topbar-controls{display:none}
.js .topbar-controls{display:flex;align-items:center;gap:8px;flex:0 0 auto}
.search-trigger{display:inline-flex;align-items:center;gap:9px;min-height:44px;min-width:44px;padding:0 12px;border:1px solid var(--line-2);border-radius:9px;background:color-mix(in srgb,var(--bg-elev) 82%,transparent);color:var(--muted);font-family:var(--font-sans);font-size:13px;font-weight:520;cursor:pointer;transition:border-color .16s,color .16s,background .16s}
.search-trigger[hidden]{display:none}
.search-trigger:hover{border-color:var(--accent);color:var(--fg);background:var(--bg-elev)}
.search-trigger__kbd{font-family:var(--font-mono);font-size:10.5px;font-weight:600;color:var(--faint);background:var(--surface);border:1px solid var(--line);border-radius:5px;padding:2px 6px;line-height:1.2}
.theme-toggle{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;border:1px solid var(--line-2);border-radius:9px;background:color-mix(in srgb,var(--bg-elev) 82%,transparent);color:var(--muted);cursor:pointer;transition:border-color .16s,color .16s,background .16s}
.theme-toggle:hover{border-color:var(--accent);color:var(--fg);background:var(--bg-elev)}
.theme-toggle .icon-sun{display:none}
.theme-toggle .icon-moon{display:block}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .theme-toggle .icon-sun{display:block}:root:not([data-theme="light"]) .theme-toggle .icon-moon{display:none}}
:root[data-theme="dark"] .theme-toggle .icon-sun{display:block}
:root[data-theme="dark"] .theme-toggle .icon-moon{display:none}
:root[data-theme="light"] .theme-toggle .icon-sun{display:none}
:root[data-theme="light"] .theme-toggle .icon-moon{display:block}
.topbar .brand{display:flex;align-items:center;gap:10px;min-width:0;min-height:44px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:var(--font-display);font-weight:640;font-size:15px;letter-spacing:-.015em;color:var(--fg)}
.topbar .brand>span:first-of-type{min-width:0;overflow:hidden;text-overflow:ellipsis}
.brand-mark{width:30px;height:30px;flex:0 0 auto;filter:drop-shadow(0 5px 10px color-mix(in srgb,var(--accent) 18%,transparent))}
.brand-mark .frame-secondary{stroke:var(--fg)}
.brand-mark .frame-primary{stroke:var(--accent)}.brand-mark .cue{fill:var(--accent)}
.brand-mark .cue-cutout{fill:var(--bg)}
.hamburger{display:none;flex:0 0 auto;flex-direction:column;justify-content:center;gap:4px;width:44px;height:44px;padding:11px;border:1px solid var(--line-2);border-radius:8px;background:var(--bg-elev);cursor:pointer}
.hamburger span{display:block;height:2px;width:100%;background:var(--fg);border-radius:2px;transition:transform .2s,opacity .2s}
.nav-scrim{display:none}
.topbar .brand .tag{font-family:var(--font-mono);font-size:9.5px;text-transform:uppercase;letter-spacing:.14em;color:var(--faint);background:var(--surface);border:1px solid var(--line-2);border-radius:5px;padding:2px 7px}
.topnav{display:flex;align-items:center;gap:4px}
.topnav a{display:inline-flex;align-items:center;min-height:44px;font-size:13.5px;font-weight:540;color:var(--muted);padding:0 12px;border-radius:8px;transition:background .18s,color .18s}
.topnav a:hover{background:var(--surface-2);color:var(--fg)}
.topnav .topnav-cta{color:var(--bg);background:var(--fg);border:1px solid var(--fg);padding-inline:15px;font-weight:620;margin-left:4px}
.topnav .topnav-cta:hover{color:var(--bg);background:var(--accent);border-color:var(--accent)}
.layout{display:flex;align-items:flex-start;max-width:1380px;margin:0 auto}
.sidebar{width:280px;flex:0 0 280px;padding:30px 20px 64px;max-height:calc(100vh - 68px);position:sticky;top:68px;overflow:auto;overscroll-behavior:contain;border-right:1px solid var(--line);scrollbar-width:thin;scrollbar-color:var(--line-2) transparent}
.sidebar::-webkit-scrollbar{width:9px}.sidebar::-webkit-scrollbar-thumb{background:var(--line-2);border-radius:9px;border:3px solid var(--bg)}
.sidebar h3{font-family:var(--font-mono);font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.15em;color:var(--faint);margin:24px 8px 8px}
.sidebar summary{font-family:var(--font-mono);font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.15em;color:var(--faint);margin:16px 0 0;padding:8px;border-radius:7px;cursor:pointer}
.sidebar summary:hover{background:var(--surface-2);color:var(--fg)}
.sidebar ul{list-style:none;margin:0;padding:0}.sidebar li{margin:2px 0}
.sidebar a{display:block;font-size:13.5px;line-height:1.4;color:var(--muted);padding:6px 10px;border-radius:7px;border:1px solid transparent;transition:background .16s,color .16s,border-color .16s}
.sidebar a:hover{background:var(--surface-2);color:var(--fg)}
.sidebar a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.sidebar a.active{background:var(--accent-soft);color:var(--accent-strong);font-weight:620;border-color:color-mix(in srgb,var(--accent) 32%,transparent)}
.content{flex:1 1 auto;min-width:0;max-width:880px;padding:54px 60px 108px;animation:rise .5s cubic-bezier(.2,.7,.2,1) both}
.content:focus{outline:none}
@keyframes rise{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.content>*:first-child{margin-top:0}
.content h1{font-family:var(--font-display);font-size:2.45rem;line-height:1.08;letter-spacing:-.04em;font-weight:650;margin:.15em 0 .6em;text-wrap:balance}
.content h2{font-family:var(--font-display);font-size:1.48rem;line-height:1.22;letter-spacing:-.025em;font-weight:640;margin:2.6em 0 .75em;padding-top:1.45em;border-top:1px solid var(--line);text-wrap:balance}
.content h3{font-family:var(--font-display);font-size:1.17rem;line-height:1.3;letter-spacing:-.012em;font-weight:650;margin:2em 0 .55em}
.content h1,.content h2,.content h3{scroll-margin-top:80px;overflow-wrap:break-word}
.content .heading-anchor{margin-left:.4em;font-family:var(--font-mono);font-size:.82em;font-weight:500;text-decoration:none;opacity:0;transition:opacity .15s}
.content :is(h2,h3):hover .heading-anchor,.heading-anchor:focus-visible{opacity:1}
.content p,.content li{max-width:72ch;text-wrap:pretty;overflow-wrap:break-word}
.content a{text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--accent) 42%,transparent);text-underline-offset:2px;text-decoration-thickness:1px;transition:text-decoration-color .15s}
.content a:hover{text-decoration-color:var(--accent)}
.content strong{font-weight:650}
.content code{font-family:var(--font-mono);font-size:.86em;background:var(--surface);border:1px solid var(--line);border-radius:5px;padding:.1em .36em}
.content pre{font-family:var(--font-mono);background:var(--bg-elev);border:1px solid var(--line-2);border-radius:12px;padding:18px 20px;margin:1.45em 0;overflow:auto;box-shadow:var(--shadow);line-height:1.65}
.content pre code{background:none;border:0;padding:0;font-size:.85em}
.content pre::-webkit-scrollbar{height:9px}.content pre::-webkit-scrollbar-thumb{background:var(--line-2);border-radius:9px}
.content blockquote{margin:1.5em 0;padding:.85em 1.15em;background:var(--surface);border:1px solid var(--line);border-radius:10px;color:var(--fg);overflow-wrap:break-word}
.content blockquote>:first-child{margin-top:0}.content blockquote>:last-child{margin-bottom:0}
.content blockquote p{margin:.4em 0}
.content blockquote code{background:var(--bg-elev);border-color:var(--line-2)}
.content table{border-collapse:collapse;display:block;overflow:auto;margin:1.3em 0;font-size:.93em}
.content thead th{font-family:var(--font-mono);font-size:.8em;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);text-align:left;font-weight:500;border-bottom:1px solid var(--line-2);padding:8px 14px}
.content tbody td{border-bottom:1px solid var(--line);padding:9px 14px;vertical-align:top}
.content tbody tr:hover{background:var(--surface)}
.content hr{border:0;border-top:1px solid var(--line);margin:2.4em 0}
/* Homepage Cue Frame showcase */
.page-home .layout{max-width:1380px}
.page-home .content{max-width:1100px;padding:0 52px 96px}
.page-home .content a{text-decoration:none}
.home-hero{position:relative;margin:0 -16px;padding:76px 16px 52px;overflow-x:clip}
.home-hero:before{content:"";position:absolute;right:-150px;top:-130px;width:520px;height:520px;border:1px solid color-mix(in srgb,var(--accent) 14%,transparent);border-radius:50%;box-shadow:0 0 0 72px color-mix(in srgb,var(--accent) 3.5%,transparent),0 0 0 144px color-mix(in srgb,var(--accent) 2%,transparent);pointer-events:none}
.hero-kicker{position:relative;display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:20px;font-family:var(--font-mono);font-size:10.5px;line-height:1.3;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.hero-kicker:before{content:"";width:32px;height:1px;background:var(--accent);flex:0 0 auto}
.hero-kicker .status-dot{width:7px;height:7px;border-radius:50%;background:var(--signal);box-shadow:0 0 0 4px color-mix(in srgb,var(--signal) 18%,transparent);flex:0 0 auto}
.hero-grid{position:relative;display:grid;grid-template-columns:minmax(0,1.08fr) minmax(320px,.92fr);gap:clamp(32px,4.5vw,64px);align-items:center}
.hero-copy h1{font-family:var(--font-display);font-size:clamp(3.05rem,4.7vw,4.65rem);font-weight:660;line-height:.98;letter-spacing:-.055em;margin:0;color:var(--fg);text-wrap:balance}
.hero-copy h1 span{display:block;color:var(--accent);font-style:normal}
.hero-deck{max-width:560px;margin:22px 0 0;font-size:1.08rem;line-height:1.62;color:var(--muted);text-wrap:pretty}
.hero-actions{display:flex;align-items:center;gap:12px;margin-top:26px;flex-wrap:wrap}
.button-primary,.button-secondary{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:10px 18px;border-radius:8px;font-size:13.5px;font-weight:620;transition:background .18s,color .18s,border-color .18s,box-shadow .18s}
.button-primary{color:var(--bg)!important;background:var(--fg);border:1px solid var(--fg);box-shadow:0 6px 20px -12px rgba(0,0,0,.45)}
.button-primary:hover{background:var(--accent);border-color:var(--accent);box-shadow:0 10px 26px -12px color-mix(in srgb,var(--accent) 60%,transparent)}
.button-secondary{color:var(--fg)!important;border:1px solid var(--line-2);background:color-mix(in srgb,var(--bg-elev) 76%,transparent)}
.button-secondary:hover{border-color:var(--accent);color:var(--accent)!important;background:var(--bg-elev)}
.install-line{display:flex;align-items:center;justify-content:space-between;gap:10px;max-width:100%;margin-top:22px;padding:8px 10px 8px 13px;border:1px solid var(--line-2);border-radius:9px;background:color-mix(in srgb,var(--bg-elev) 82%,transparent);font-family:var(--font-mono);font-size:11.5px;color:var(--muted);box-shadow:var(--shadow)}
.install-line__cmd{display:flex;align-items:flex-start;gap:9px;min-width:0;flex:1 1 auto}
.install-line .prompt{color:var(--accent);font-weight:700;flex:0 0 auto}
.install-line code{padding:0;border:0;background:none;color:var(--fg);font-size:inherit;overflow-wrap:anywhere;line-height:1.5}
.copy-btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:64px;padding:0 13px;border-radius:8px;border:1px solid var(--line-2);background:var(--surface);color:var(--fg);font-family:var(--font-mono);font-size:11.5px;font-weight:600;cursor:pointer;flex:0 0 auto;transition:border-color .16s,background .16s,color .16s}
.copy-btn:hover{border-color:var(--accent);color:var(--accent-strong);background:var(--bg-elev)}
.copy-btn[data-copied="true"]{border-color:var(--signal);color:var(--signal);background:color-mix(in srgb,var(--signal) 12%,var(--bg-elev))}
.code-block{position:relative;margin:1.45em 0}
.code-block pre{margin:0;padding-right:82px}
.code-block .copy-btn{position:absolute;top:10px;right:10px;min-height:32px;min-width:54px;padding:0 10px;font-size:11px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.session-card{position:relative;border:1px solid var(--line-2);border-radius:18px 4px 18px 4px;background:color-mix(in srgb,var(--bg-elev) 90%,transparent);box-shadow:var(--shadow-lift);overflow:hidden;transform:rotate(.5deg);transition:transform .28s cubic-bezier(.2,.7,.2,1),border-color .22s}
.session-card:hover{transform:rotate(0deg);border-color:color-mix(in srgb,var(--accent) 45%,var(--line-2))}
.session-card:before{content:"";position:absolute;inset:0;background:linear-gradient(125deg,color-mix(in srgb,var(--accent) 9%,transparent),transparent 42%);pointer-events:none}
.session-head{position:relative;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:13px 17px;border-bottom:1px solid var(--line);font-family:var(--font-mono);font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:var(--faint)}
.session-head span:last-child{color:var(--signal);font-weight:600}
.session-body{position:relative;padding:6px 18px 10px}
.session-row{display:grid;grid-template-columns:28px 1fr auto;align-items:center;gap:10px;min-height:48px;border-bottom:1px solid var(--line);font-family:var(--font-mono);font-size:11.5px}
.session-row .step{color:var(--faint)}.session-row .tool{color:var(--fg);font-weight:560}.session-row .result{color:var(--muted);text-align:right}
.session-row.is-proof .result{color:var(--signal);font-weight:600}.session-row.is-proof .tool{color:var(--accent)}
.session-preview{position:relative;margin:12px 0 4px;padding:11px 13px;border:1px solid var(--line);border-radius:8px;background:color-mix(in srgb,var(--surface) 78%,var(--bg));font-family:var(--font-mono);font-size:11px;line-height:1.58;color:var(--muted);overflow-x:auto}
.session-preview .cl{display:block;white-space:pre-wrap;overflow-wrap:anywhere}
.session-preview .cl-accent{color:var(--fg)}
.session-preview .cl-meta{color:var(--faint)}
.session-foot{position:relative;display:flex;align-items:center;justify-content:space-between;gap:14px;padding:13px 18px;border-top:1px solid var(--line);font-family:var(--font-mono);font-size:10px;color:var(--faint)}
.session-foot strong{font-weight:620;color:var(--fg)}.session-cue{display:flex;align-items:center;gap:8px}
.mini-mark{width:20px;height:20px}
.proof-rail{position:relative;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin-top:44px}
.proof-item{position:relative;padding:18px 20px;border:1px solid var(--line);border-radius:12px 4px 12px 4px;background:color-mix(in srgb,var(--bg-elev) 74%,transparent);box-shadow:var(--shadow);transition:border-color .18s}
.proof-item:hover{border-color:color-mix(in srgb,var(--accent) 42%,var(--line-2))}
.proof-item .label{display:block;margin-bottom:6px;font-family:var(--font-mono);font-size:10px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--accent)}
.proof-item strong{display:block;font-size:14.5px;font-weight:640;color:var(--fg);line-height:1.3}
.proof-item p{margin:6px 0 0;font-size:13px;line-height:1.55;color:var(--muted)}
/* Cue Frame landing sections */
.home-band{position:relative;margin-top:0;padding:64px 0 48px;border-top:1px solid var(--line);scroll-margin-top:68px}
.band-eyebrow{display:flex;align-items:center;gap:10px;margin:0 0 12px;font-family:var(--font-mono);font-size:10.5px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;color:var(--accent)}
.band-eyebrow:before{content:"";width:22px;height:1px;background:var(--accent);flex:0 0 auto}
.page-home .home-band h2{margin:0;padding:0;border:0;font-family:var(--font-display);font-size:clamp(1.65rem,2.6vw,2.2rem);line-height:1.12;letter-spacing:-.035em;font-weight:650;color:var(--fg)}
.band-lead{margin:10px 0 0;max-width:64ch;font-size:15.5px;line-height:1.62;color:var(--muted)}
.cue-frame{position:relative;min-width:0;margin-top:24px;border:1px solid var(--line-2);border-radius:16px 4px 16px 4px;background:color-mix(in srgb,var(--bg-elev) 88%,transparent);box-shadow:var(--shadow);overflow:hidden}
.cue-frame:before{content:"";position:absolute;inset:0;background:linear-gradient(125deg,color-mix(in srgb,var(--accent) 7%,transparent),transparent 36%);pointer-events:none}
.cue-head{position:relative;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 18px;border-bottom:1px solid var(--line);font-family:var(--font-mono);font-size:11px;color:var(--faint)}
.cue-head:has(.copy-btn){padding-block:6px}
.cue-head strong{color:var(--fg);font-weight:620}
.cue-foot{position:relative;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:11px 18px;border-top:1px solid var(--line);font-family:var(--font-mono);font-size:11px;color:var(--faint)}
.cue-code{position:relative;margin:0!important;padding:16px 18px!important;border:0!important;border-radius:0!important;box-shadow:none!important;background:transparent!important;font-family:var(--font-mono);font-size:12.5px;line-height:1.62;color:var(--fg);overflow-x:auto}
.cue-code code,.transport-snippet pre code,.loop-step pre code{font-size:1em}
/* Response tabs */
.tab-list{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:24px}
.tab-btn{position:relative;display:flex;flex-direction:column;align-items:flex-start;gap:4px;min-height:44px;padding:14px 16px;text-align:left;border:1px solid var(--line-2);border-radius:12px 4px 12px 4px;background:color-mix(in srgb,var(--bg-elev) 72%,transparent);color:var(--fg);cursor:pointer;font-family:var(--font-sans);transition:border-color .18s,background .18s,box-shadow .18s}
.tab-btn:hover{border-color:color-mix(in srgb,var(--accent) 55%,var(--line-2));background:var(--bg-elev)}
.tab-btn[aria-selected="true"]{border-color:var(--accent);background:color-mix(in srgb,var(--accent-soft) 55%,var(--bg-elev));box-shadow:var(--shadow)}
.tab-btn__title{font-size:14px;font-weight:640;color:var(--fg)}
.tab-btn[aria-selected="true"] .tab-btn__title{color:var(--accent-strong)}
.tab-btn__desc{font-size:12.5px;line-height:1.45;color:var(--muted)}
.tab-panel[hidden]{display:none}
/* Transport cards */
.transport-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:24px}
.transport-card{position:relative;min-width:0;display:flex;flex-direction:column;padding:20px;border:1px solid var(--line-2);border-radius:16px 4px 16px 4px;background:color-mix(in srgb,var(--bg-elev) 86%,transparent);box-shadow:var(--shadow);overflow:hidden;transition:border-color .18s,box-shadow .18s}
.transport-card:before{content:"";position:absolute;inset:0;background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 6%,transparent),transparent 38%);pointer-events:none}
.transport-card:hover{border-color:color-mix(in srgb,var(--accent) 50%,var(--line-2));box-shadow:var(--shadow-lift)}
.transport-tag{position:relative;display:inline-flex;align-self:flex-start;padding:3px 9px;border-radius:6px;border:1px solid color-mix(in srgb,var(--accent) 32%,var(--line));background:var(--accent-soft);font-family:var(--font-mono);font-size:10px;font-weight:620;letter-spacing:.08em;text-transform:uppercase;color:var(--accent-strong)}
.page-home .transport-card h3{position:relative;margin:14px 0 6px;font-size:1.08rem;line-height:1.25;color:var(--fg)}
.transport-card p{position:relative;margin:0;font-size:13.5px;line-height:1.55;color:var(--muted)}
.transport-snippet{position:relative;min-width:0;margin:16px 0;border:1px solid var(--line);border-radius:9px;background:color-mix(in srgb,var(--surface) 74%,var(--bg));overflow:hidden;flex:1 1 auto;display:flex;flex-direction:column}
.transport-snippet__bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-bottom:1px solid var(--line);font-family:var(--font-mono);font-size:10.5px;color:var(--faint)}
.transport-snippet__bar strong{color:var(--fg);font-weight:600}
.transport-snippet pre{margin:0!important;padding:12px!important;border:0!important;border-radius:0!important;box-shadow:none!important;background:transparent!important;font-size:12px;line-height:1.58;overflow-x:auto}
.inline-link{position:relative;display:inline-flex;align-items:center;gap:6px;min-height:44px;font-family:var(--font-mono);font-size:12px;font-weight:600;color:var(--accent)!important;margin-top:auto}
.inline-link:hover{color:var(--accent-strong)!important;text-decoration:underline!important;text-underline-offset:3px}
/* Verification loop */
.loop-grid{position:relative;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;padding:18px}
.loop-step{min-width:0;display:flex;flex-direction:column;padding:16px;border:1px solid var(--line);border-radius:10px;background:color-mix(in srgb,var(--surface) 64%,var(--bg))}
.loop-step__num{font-family:var(--font-mono);font-size:10.5px;font-weight:620;letter-spacing:.12em;text-transform:uppercase;color:var(--accent)}
.page-home .loop-step h3{margin:8px 0 6px;font-size:1rem;color:var(--fg)}
.loop-step p{margin:0 0 12px;font-size:13px;line-height:1.52;color:var(--muted)}
.loop-step pre{margin:auto 0 0!important;padding:10px 12px!important;border:1px solid var(--line)!important;border-radius:8px!important;box-shadow:none!important;background:var(--bg-elev)!important;font-size:12px;line-height:1.55;overflow-x:auto}
/* Capabilities & Quickstart split */
.split-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.06fr);gap:24px;align-items:start;margin-top:24px}
.split-grid>*{min-width:0}
.feat-list{display:grid;gap:10px}
.feat-row{display:flex;align-items:center;justify-content:space-between;gap:14px;min-height:56px;padding:14px 16px;border:1px solid var(--line-2);border-radius:12px 4px 12px 4px;background:color-mix(in srgb,var(--bg-elev) 78%,transparent);transition:border-color .18s,background .18s}
.feat-row:hover{border-color:var(--accent);background:var(--bg-elev)}
.feat-row__copy{min-width:0}
.feat-row__title{display:block;font-size:14.5px;font-weight:640;color:var(--fg);line-height:1.3}
.feat-row__desc{display:block;margin-top:3px;font-size:13px;line-height:1.45;color:var(--muted)}
.feat-row__tag{flex:0 0 auto;font-family:var(--font-mono);font-size:11.5px;font-weight:600;color:var(--accent)}
.docs-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
.docs-group__label{margin:0 0 10px;font-family:var(--font-mono);font-size:10px;font-weight:620;letter-spacing:.14em;text-transform:uppercase;color:var(--accent)}
.docs-links{list-style:none;margin:0;padding:0;display:grid;gap:4px}
.docs-links a{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:44px;padding:0 10px;border-radius:8px;border:1px solid transparent;font-size:14px;font-weight:540;color:var(--fg);transition:background .16s,border-color .16s,color .16s}
.docs-links a:hover{background:var(--surface);border-color:var(--line-2);color:var(--accent-strong)}
.docs-links a span:last-child{color:var(--faint);font-family:var(--font-mono);font-size:12px}
.site-footer{border-top:1px solid var(--line);background:color-mix(in srgb,var(--bg) 90%,transparent)}
.site-footer-inner{display:flex;align-items:center;justify-content:space-between;gap:12px 24px;max-width:1380px;margin:0 auto;padding:16px max(22px,calc((100vw - 1380px)/2));font-family:var(--font-mono);font-size:11px;color:var(--faint)}
.site-footer nav{display:flex;flex-wrap:wrap;gap:4px 16px}.site-footer a{display:inline-flex;align-items:center;min-height:44px;color:var(--muted)}.site-footer a:hover{color:var(--accent)}
/* Right-hand table of contents (>= 1200px) */
.toc{display:none}
.toc-title{font-family:var(--font-mono);font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.15em;color:var(--faint);margin:0 8px 10px}
.toc ul{list-style:none;margin:0;padding:0}
.toc li{margin:2px 0}
.toc a{display:block;font-size:12.5px;line-height:1.4;color:var(--muted);padding:5px 10px;border-radius:7px;border:1px solid transparent;overflow-wrap:anywhere;transition:background .16s,color .16s,border-color .16s}
.toc li.toc-h3 a{padding-left:22px;font-size:12px}
.toc a:hover{background:var(--surface-2);color:var(--fg)}
.toc a.active{background:var(--accent-soft);color:var(--accent-strong);font-weight:620;border-color:color-mix(in srgb,var(--accent) 32%,transparent)}
.toc::-webkit-scrollbar{width:8px}.toc::-webkit-scrollbar-thumb{background:var(--line-2);border-radius:8px;border:2px solid var(--bg)}
/* Native search dialog */
dialog:modal{overscroll-behavior:contain}
.search-dialog{margin:min(10vh,88px) auto auto;padding:0;width:min(640px,calc(100vw - 24px));max-height:min(76vh,620px);border:1px solid var(--line-2);border-radius:16px 4px 16px 4px;background:var(--bg-elev);color:var(--fg);box-shadow:var(--shadow-lift);overflow:hidden}
.search-dialog[open]{display:flex;flex-direction:column}
.search-dialog::backdrop{background:rgba(15,13,10,.56);-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px);overflow:hidden;overscroll-behavior:contain}
.search-panel{display:flex;flex-direction:column;min-height:0;max-height:inherit;width:100%}
.search-head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--line);color:var(--muted)}
.search-input{flex:1 1 auto;min-width:0;min-height:36px;border:0;background:transparent;color:var(--fg);font-family:var(--font-sans);font-size:15px;outline:none}
.search-input::placeholder{color:var(--faint)}
.search-close{display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:36px;padding:0 9px;border:1px solid var(--line-2);border-radius:7px;background:var(--surface);color:var(--muted);font-family:var(--font-mono);font-size:11px;cursor:pointer;transition:border-color .16s,color .16s,background .16s}
.search-close:hover{border-color:var(--accent);color:var(--fg);background:var(--bg-elev)}
.search-close kbd{font:inherit}
.search-status{padding:8px 16px;font-family:var(--font-mono);font-size:11px;color:var(--faint);border-bottom:1px solid var(--line)}
.search-status:empty{display:none}
.search-results{position:relative;flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:8px}
.search-result{display:block;padding:10px 12px;margin:2px 0;border-radius:9px;border:1px solid transparent;color:var(--fg);transition:background .14s,border-color .14s}
.search-result:hover{background:var(--surface);border-color:var(--line)}
.search-result.is-active,.search-result[aria-selected="true"]{background:var(--accent-soft);border-color:color-mix(in srgb,var(--accent) 42%,transparent)}
.search-result__top{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.search-result__title{font-size:14px;font-weight:640;color:var(--fg);overflow-wrap:anywhere}
.search-result.is-active .search-result__title,.search-result[aria-selected="true"] .search-result__title{color:var(--accent-strong)}
.search-result__section{flex:0 0 auto;font-family:var(--font-mono);font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.1em;color:var(--faint);background:var(--surface);border:1px solid var(--line);border-radius:5px;padding:1px 6px}
.search-result__heading{margin-top:3px;font-family:var(--font-mono);font-size:11.5px;color:var(--accent);overflow-wrap:anywhere}
.search-result__snippet{margin-top:4px;font-size:12.5px;line-height:1.45;color:var(--muted);overflow-wrap:anywhere}
.search-result mark{background:color-mix(in srgb,var(--accent) 26%,transparent);color:inherit;border-radius:3px;padding:0 2px}
.search-foot{display:flex;align-items:center;gap:16px;padding:9px 16px;border-top:1px solid var(--line);background:var(--surface);font-family:var(--font-mono);font-size:10.5px;color:var(--faint)}
.search-foot kbd{display:inline-block;padding:1px 5px;margin-right:4px;border:1px solid var(--line-2);border-radius:4px;background:var(--bg-elev);color:var(--muted);font:inherit}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
@media (min-width:1200px){
.has-toc .sidebar{width:260px;flex:0 0 260px}
.has-toc .toc{display:block;width:220px;flex:0 0 220px;position:sticky;top:68px;max-height:calc(100vh - 68px);overflow:auto;overscroll-behavior:contain;padding:30px 18px 64px 14px;scrollbar-width:thin;scrollbar-color:var(--line-2) transparent}
}
@media (min-width:1200px) and (max-width:1360px){
.has-toc .content{padding-inline:36px}
}
@media (max-width:1180px){
.page-home .content{padding:0 34px 88px}
.hero-grid{grid-template-columns:1fr;gap:34px}
.session-card{max-width:600px;transform:none}
.transport-grid,.loop-grid{grid-template-columns:1fr}
.split-grid{grid-template-columns:1fr}
}
@media (max-width:1040px){
.content{padding-inline:36px}
.proof-rail{grid-template-columns:1fr}
.tab-list{grid-template-columns:1fr}
}
@media (max-width:860px){
.topbar{height:60px;padding:0 14px;gap:10px}
.topbar .brand{font-size:14px}
.topbar .brand .tag{display:none}
.brand-mark{width:27px;height:27px}
.topbar-right{gap:8px}
.topbar-controls{gap:6px}
.search-trigger{padding:0;justify-content:center}
.search-trigger__label,.search-trigger__kbd{display:none}
.topnav a:not(.topnav-cta){display:none}.topnav a{padding:0 12px;font-size:12.5px}
.search-dialog{margin:14px auto auto;width:calc(100vw - 20px);max-height:calc(100dvh - 28px)}
.js .hamburger{display:flex}
.layout{flex-direction:column;align-items:stretch;max-width:none}
.content{padding:30px 20px 76px;max-width:none;width:100%}
.page-home .content{padding:0 20px 76px;max-width:none;width:100%}
.content h1{font-size:2rem}
.content pre:not(.cue-code),.content table{font-size:.84em}
.transport-snippet pre,.loop-step pre{font-size:11.5px}
.cue-code{font-size:12px}
.content code{overflow-wrap:anywhere}
.sidebar{width:100%;flex-basis:auto;height:auto;position:static;border-right:0;border-bottom:1px solid var(--line)}
.js .sidebar{position:fixed;top:60px;left:0;bottom:0;max-height:none;width:min(86vw,340px);transform:translateX(-100%);transition:transform .24s ease,visibility 0s linear .24s;z-index:19;background:var(--surface);border:0;border-right:1px solid var(--line);box-shadow:var(--shadow);overflow:auto;padding:20px 14px 44px;visibility:hidden}
.js .sidebar a{display:flex;align-items:center;min-height:44px}
.js .sidebar summary{padding-block:14px}
.nav-open .sidebar{transform:none;visibility:visible;transition:transform .24s ease,visibility 0s linear 0s}
.js .nav-scrim{display:block;position:fixed;inset:60px 0 0 0;z-index:18;background:rgba(0,0,0,.52);opacity:0;pointer-events:none;transition:opacity .2s}
.nav-open .nav-scrim{opacity:1;pointer-events:auto}
.nav-open .hamburger span:nth-child(1){transform:translateY(6px) rotate(45deg)}
.nav-open .hamburger span:nth-child(2){opacity:0}
.nav-open .hamburger span:nth-child(3){transform:translateY(-6px) rotate(-45deg)}
.home-hero{margin:0;padding:68px 0 36px}
.hero-copy h1{font-size:clamp(2.55rem,11vw,3.6rem)}
.hero-deck{font-size:1rem}
.home-band{margin-top:0;padding:56px 0 36px}
.docs-columns{grid-template-columns:1fr}
.site-footer-inner{align-items:flex-start;flex-direction:column;padding:18px 20px}
}
@media (max-width:480px){
.topbar .brand{font-size:13.5px}.topnav{display:none}
.search-foot{display:none}
.hero-kicker{gap:7px;font-size:9.5px;letter-spacing:.11em}.hero-kicker:before{width:18px}
.hero-copy h1{font-size:clamp(2.3rem,10.5vw,2.95rem)}
.hero-actions{align-items:stretch;flex-direction:column}.hero-actions a{width:100%}
.install-line{flex-direction:column;align-items:stretch;font-size:11px}
.install-line .copy-btn{width:100%}
.session-card{border-radius:14px 4px}
.session-row{grid-template-columns:24px 1fr;min-height:58px;padding:6px 0}
.session-row .result{grid-column:2;text-align:left;margin-top:-6px}
.cue-head{flex-wrap:wrap}
}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important;scroll-behavior:auto!important}.session-card{transform:none!important}}
.hljs-comment,.hljs-quote{color:var(--hl-comment);font-style:italic}
.hljs-keyword,.hljs-selector-tag,.hljs-built_in,.hljs-literal{color:var(--hl-kw)}
.hljs-string,.hljs-attr,.hljs-template-tag,.hljs-addition{color:var(--hl-str)}
.hljs-number,.hljs-meta{color:var(--hl-num)}
.hljs-title,.hljs-section,.hljs-function .hljs-title,.hljs-name{color:var(--hl-fn)}
.hljs-type,.hljs-class .hljs-title{color:var(--hl-type)}
`.trim()

/** Highlight a code block with the site's Cue Frame hljs palette. */
function highlightCode(lines: readonly string[], language: string): string {
  const code = lines.join('\n')
  return hljs.getLanguage(language) ? hljs.highlight(code, { language }).value : escapeHtml(code)
}

/** The compact Cue Frame mark used in the top bar and homepage session panel. */
function renderBrandMark(className = 'brand-mark'): string {
  return `<svg class="${className}" viewBox="0 0 64 64" aria-hidden="true">
<path class="frame-primary" d="M8 27V10a2 2 0 0 1 2-2h17" fill="none" stroke-width="6"/>
<path class="frame-secondary" d="M37 8h17a2 2 0 0 1 2 2v17" fill="none" stroke-width="6"/>
<path class="frame-primary" d="M56 37v17a2 2 0 0 1-2 2H37" fill="none" stroke-width="6"/>
<path class="frame-secondary" d="M27 56H10a2 2 0 0 1-2-2V37" fill="none" stroke-width="6"/>
<path class="cue" d="m32 23 9 9-9 9-9-9 9-9Z" stroke="none"/>
<rect class="cue-cutout" x="29" y="29" width="6" height="6"/>
</svg>`
}

/** The workspace version of a first-party package, so the homepage never pins a stale release. */
function packageVersion(name: string): string {
  const manifest = path.join(DEFAULT_REPO_ROOT, 'packages', name, 'package.json')
  return (JSON.parse(readFileSync(manifest, 'utf8')) as { version: string }).version
}

const CORE_VERSION = packageVersion('core')

const INSTALL_CMD = `pnpm add -D -E @electron-stagewright/core@${CORE_VERSION} playwright@1.66.0`

const QUICKSTART_LINES = [
  `pnpm add -D -E @electron-stagewright/core@${CORE_VERSION} \\`,
  '  playwright@1.66.0',
  '',
  'pnpm exec electron-stagewright init \\',
  '  --client claude-code \\',
  '  --app-root "$PWD" --write',
  '',
  'pnpm exec electron-stagewright doctor --json',
] as const

const RESPONSE_PANELS = [
  {
    id: 'diff',
    title: 'Snapshot diffs',
    desc: 'Inspect only refs that changed since the previous call.',
    tool: 'electron_snapshot',
    meta: 'since: "last" · format: "text"',
    leftFoot: 'text mode · delta only',
    rightFoot: 'budgetTokens cap · Playwright + CDP',
    lines: [
      '{',
      '  "ok": true,',
      '  "kind": "diff",',
      '  "surface_id": "pw-01-surface-1",',
      '  "format": "text",',
      '  "diff_text": "diff +1 -0 ~1\\n+ [5] switch \\"Auto-sync\\" checked\\n~ [3] button \\"Save settings\\" — disabled: true -> false",',
      '  "renderer_reloaded": false,',
      '  "truncated": false,',
      '  "_meta": { "estimated_tokens": 89, "elapsed_ms": 23, "session_id": "pw-01" }',
      '}',
    ],
  },
  {
    id: 'recovery',
    title: 'Structured recovery',
    desc: 'Receive nearest matching refs and valid next actions on failure.',
    tool: 'electron_click',
    meta: 'code: "REF_NOT_FOUND" · http: 404',
    leftFoot: 'retryable: false · deterministic code registry',
    rightFoot: 'ADR-006 error envelope',
    lines: [
      '{',
      '  "ok": false,',
      '  "code": "REF_NOT_FOUND",',
      '  "error": "No element with ref 99 in current snapshot.",',
      '  "retryable": false,',
      '  "http": 404,',
      '  "hint": "Call electron_snapshot to refresh refs after DOM updates.",',
      '  "similar_refs": [{ "ref": 3, "role": "button", "name": "Save settings" }],',
      '  "next_actions": ["electron_snapshot()", "electron_find({ role: \\"button\\" })"],',
      '  "_meta": { "estimated_tokens": 94, "elapsed_ms": 6, "session_id": "pw-01" }',
      '}',
    ],
  },
  {
    id: 'assertions',
    title: 'Server-side assertions',
    desc: 'Poll element text, value, state, count, or URL in one MCP turn.',
    tool: 'electron_expect_text',
    meta: 'server-side retry loop',
    leftFoot: 'eliminates agent sleep-and-poll loops',
    rightFoot: '5 expect_* tools · retryable EXPECTATION_FAILED',
    lines: [
      '{',
      '  "ok": true,',
      '  "session_id": "pw-01",',
      '  "matched": true,',
      '  "actual": "Build verified",',
      '  "_meta": { "estimated_tokens": 42, "elapsed_ms": 38, "session_id": "pw-01" }',
      '}',
    ],
  },
] as const

/** Homepage product showcase styled with the Cue Frame identity while preserving the docs sidebar. */
function renderHomePage(): string {
  const tabsHtml = RESPONSE_PANELS.map(
    (panel, i) =>
      `<button class="tab-btn" type="button" role="tab" id="tab-${panel.id}" aria-controls="panel-${panel.id}" aria-selected="${i === 0 ? 'true' : 'false'}" tabindex="${i === 0 ? '0' : '-1'}" data-tab="${panel.id}"><span class="tab-btn__title">${escapeHtml(panel.title)}</span><span class="tab-btn__desc">${escapeHtml(panel.desc)}</span></button>`,
  ).join('\n')

  const panelsHtml = RESPONSE_PANELS.map(
    (panel, i) =>
      `<div class="cue-frame tab-panel" role="tabpanel" id="panel-${panel.id}" aria-labelledby="tab-${panel.id}"${i === 0 ? '' : ' hidden'}>
<div class="cue-head"><strong>${escapeHtml(panel.tool)}</strong><span>${escapeHtml(panel.meta)}</span></div>
<pre class="cue-code"><code class="hljs language-json">${highlightCode(panel.lines, 'json')}</code></pre>
<div class="cue-foot"><span>${escapeHtml(panel.leftFoot)}</span><span>${escapeHtml(panel.rightFoot)}</span></div>
</div>`,
  ).join('\n')

  const policySnippet = [
    'npx -y --prefix ~/ \\',
    `  --package @electron-stagewright/core@${CORE_VERSION} \\`,
    `  --package @electron-stagewright/plugin-trace@${packageVersion('plugin-trace')} \\`,
    '  --package playwright@1.66.0 \\',
    '  --package electron@45.7.0 \\',
    '  electron-stagewright --plugin trace \\',
    '  --app-root ./desktop-app',
    '',
    'electron-stagewright-replay flow.replay.json \\',
    '  --emit-playwright tests/flow.spec.ts',
  ]

  return `<section class="home-hero" aria-labelledby="hero-title">
<div class="hero-kicker"><span>Agentic UX testing for Electron</span><span class="status-dot" aria-hidden="true"></span><span>v${CORE_VERSION}</span></div>
<div class="hero-grid">
<div class="hero-copy">
<h1 id="hero-title">Cue the app.<span>Prove the experience.</span></h1>
<p class="hero-deck">Launch or attach to real Electron apps, inspect what users can reach, assert behavior, and return bounded evidence to the agent that asked.</p>
<div class="hero-actions">
<a class="button-primary" href="guides/getting-started.html">Get started</a>
<a class="button-secondary" href="tool-reference.html">Explore tool reference</a>
</div>
<div class="install-line" aria-label="Install the pinned package set">
<div class="install-line__cmd"><span class="prompt" aria-hidden="true">$</span><code>${escapeHtml(INSTALL_CMD)}</code></div>
<button class="copy-btn" type="button" data-copy="${escapeHtml(INSTALL_CMD)}" aria-label="Copy install command">Copy</button>
</div>
</div>
<div class="session-card" aria-label="Example Electron Stagewright session">
<div class="session-head"><span>Session / desktop-app</span><span>connected</span></div>
<div class="session-body">
<div class="session-row"><span class="step">01</span><span class="tool">electron_launch</span><span class="result">window #1 · ready</span></div>
<div class="session-row"><span class="step">02</span><span class="tool">electron_snapshot</span><span class="result">43 refs · 280 tok</span></div>
<div class="session-row"><span class="step">03</span><span class="tool">electron_expect_text</span><span class="result">matched in 38ms</span></div>
<div class="session-row is-proof"><span class="step">04</span><span class="tool">trace_stop</span><span class="result">evidence saved</span></div>
<div class="session-preview" aria-label="Compact accessibility snapshot excerpt">
<span class="cl cl-accent">[1] textbox &quot;Email&quot; value=&quot;&quot; focused</span>
<span class="cl cl-accent">[2] button &quot;Verify build&quot;</span>
<span class="cl cl-meta">_meta: { estimated_tokens: 89, elapsed_ms: 23 }</span>
</div>
</div>
<div class="session-foot"><span class="session-cue">${renderBrandMark('brand-mark mini-mark')}<strong>Inspect. Act. Assert. Evidence.</strong></span><span>4 calls</span></div>
</div>
</div>
<div class="proof-rail" aria-label="Core product qualities">
<div class="proof-item"><span class="label">Control</span><strong>Launch, attach, or inject</strong><p>Reach development builds and running desktop applications over one MCP surface.</p></div>
<div class="proof-item"><span class="label">Context</span><strong>Accessibility-first inspection</strong><p>Give agents stable refs and compact text diffs instead of raw screenshots.</p></div>
<div class="proof-item"><span class="label">Proof</span><strong>Assertions, traces, and diagnostics</strong><p>Return replayable evidence and Playwright specs instead of optimistic clicks.</p></div>
</div>
</section>

<section class="home-band" id="what-each-response-looks-like-the-agent-ux-detail" aria-labelledby="responses-heading">
<p class="band-eyebrow">01 · Agent-native responses</p>
<h2 id="responses-heading">Structured MCP envelopes built for coding agents</h2>
<p class="band-lead">Every tool returns compact accessibility refs, token budgets, and deterministic recovery codes so an agent can decide its next step without guessing.</p>
<div class="tab-list" role="tablist" aria-label="MCP response examples">
${tabsHtml}
</div>
${panelsHtml}
</section>

<section class="home-band" id="transports" aria-labelledby="transports-heading">
<p class="band-eyebrow">02 · Three transports</p>
<h2 id="transports-heading">One tool contract for launch, attach, and inspect</h2>
<p class="band-lead">Drive local Electron dev builds or running packaged binaries on macOS, Linux, and Windows using identical MCP tool signatures.</p>
<div class="transport-grid">
<article class="transport-card">
<span class="transport-tag">Playwright launch</span>
<h3>Launch Electron dev builds</h3>
<p>Boot Electron with test credential-store defaults, env vars, arguments, and main-process hooks.</p>
<div class="transport-snippet">
<div class="transport-snippet__bar"><strong>Playwright</strong><span>Electron &gt;= 32.0.0</span></div>
<pre><code class="hljs language-typescript">${highlightCode(['electron_launch({', '  main: "/abs/app/dist/main.js",', '  cwd: "/workspace/app",', '  readyTimeoutMs: 5000', '})', '', '// transport: "playwright-electron"'], 'typescript')}</code></pre>
</div>
<a class="inline-link" href="guides/launch-or-attach.html#launch-stagewright-owns-the-process">Launch guide →</a>
</article>
<article class="transport-card">
<span class="transport-tag">Chromium CDP</span>
<h3>Attach to running apps</h3>
<p>Discover and connect over a loopback Chromium debugging port without restarting your desktop app.</p>
<div class="transport-snippet">
<div class="transport-snippet__bar"><strong>CDP attach</strong><span>port 9222</span></div>
<pre><code class="hljs language-typescript">${highlightCode(['electron_discover_running()', 'electron_attach({', '  port: 9222,', '  pid: 48210', '})', '', '// transport: "cdp"', '// --tool-profile debug for discover'], 'typescript')}</code></pre>
</div>
<a class="inline-link" href="guides/launch-or-attach.html#attach-the-app-is-running-with-a-debug-endpoint">Attach guide →</a>
</article>
<article class="transport-card">
<span class="transport-tag">Node inspect</span>
<h3>Inject via Electron Inspector</h3>
<p>Attach over Node Inspector by PID to inspect main-process state and windows without launch flags.</p>
<div class="transport-snippet">
<div class="transport-snippet__bar"><strong>Injector</strong><span>PID handshake</span></div>
<pre><code class="hljs language-typescript">${highlightCode(['electron_inject({', '  pid: 48210', '})', '', '// transport: "injector"', '// --tool-profile debug', '// --allow-eval=main for eval'], 'typescript')}</code></pre>
</div>
<a class="inline-link" href="guides/launch-or-attach.html#inject-the-app-is-running-with-no-debug-flag">Inject guide →</a>
</article>
</div>
</section>

<section class="home-band" id="verification-loop" aria-labelledby="loop-heading">
<p class="band-eyebrow">03 · Verification loop</p>
<h2 id="loop-heading">Inspect real trees, assert on the server, export proof</h2>
<p class="band-lead">Collapse fragile multi-turn screenshot loops into bounded accessibility snapshots, server-side assertions, and replayable traces.</p>
<div class="cue-frame">
<div class="cue-head"><strong>Electron Stagewright session lifecycle</strong><span>Inspect · Assert · Evidence</span></div>
<div class="loop-grid">
<div class="loop-step">
<span class="loop-step__num">Step 01</span>
<h3>Inspect accessibility refs</h3>
<p>Request compact text mode and incremental deltas with <code>since: "last"</code>.</p>
<pre><code class="hljs language-typescript">${highlightCode(['electron_snapshot({', '  format: "text",', '  since: "last"', '})', '// diff +1 -0 ~1', '// + [4] button "Verify build"', '// ~ [1] textbox "Email" — focused: false -> true'], 'typescript')}</code></pre>
</div>
<div class="loop-step">
<span class="loop-step__num">Step 02</span>
<h3>Assert UI state on server</h3>
<p>Poll text, visibility, URL, or element counts in one call without sleep loops.</p>
<pre><code class="hljs language-typescript">${highlightCode(['electron_expect_text({', '  selector: "h1",', '  contains: "Ready"', '})', '// => { ok: true, matched: true }'], 'typescript')}</code></pre>
</div>
<div class="loop-step">
<span class="loop-step__num">Step 03</span>
<h3>Capture replayable proof</h3>
<p>Record traces and console diagnostics, then promote verified runs to Playwright specs.</p>
<pre><code class="hljs language-typescript">${highlightCode(['trace_stop({})', '// => path: "artifacts/trace.jsonl"', 'trace_promote({', '  path,', '  format: "playwright"', '})'], 'typescript')}</code></pre>
</div>
</div>
</div>
</section>

<section class="home-band" id="capabilities" aria-labelledby="capabilities-heading">
<p class="band-eyebrow">04 · Security, CLI &amp; plugins</p>
<h2 id="capabilities-heading">Explicit eval gates, opt-in plugins, and CI replay</h2>
<p class="band-lead">Five runtime dependencies, zero native addons, workspace path isolation, and eleven opt-in plugins for traces, a11y, IPC, network, visual baselines, WebMCP, and production checks.</p>
<div class="split-grid">
<div class="feat-list">
<a class="feat-row" href="guides/assert-ui-state.html">
<span class="feat-row__copy"><span class="feat-row__title">Server-side assertions and spec export</span><span class="feat-row__desc">Poll UI state on the server and export verified runs to Playwright tests.</span></span>
<span class="feat-row__tag">Guide →</span>
</a>
<a class="feat-row" href="guides/cli-driver.html">
<span class="feat-row__copy"><span class="feat-row__title">Stagewright CLI driver</span><span class="feat-row__desc">Run call and exec flows directly from CI shells without an MCP host.</span></span>
<span class="feat-row__tag">Guide →</span>
</a>
<a class="feat-row" href="guides/security-model.html">
<span class="feat-row__copy"><span class="feat-row__title">Explicit eval and app-root policy</span><span class="feat-row__desc">Arbitrary JS evaluation is disabled by default and paths stay confined to app-root.</span></span>
<span class="feat-row__tag">Policy →</span>
</a>
<a class="feat-row" href="guides/plugins.html">
<span class="feat-row__copy"><span class="feat-row__title">Load, configure, and diagnose plugins</span><span class="feat-row__desc">Enable trace, a11y, visual, network, storage, native UI, budget, IPC, clock, WebMCP, or production.</span></span>
<span class="feat-row__tag">Plugins →</span>
</a>
</div>
<div class="cue-frame" style="margin-top:0">
<div class="cue-head"><strong>stagewright-policy.sh</strong><span>5 runtime deps</span></div>
<pre class="cue-code"><code class="hljs language-bash">${highlightCode(policySnippet, 'bash')}</code></pre>
<div class="cue-foot"><span>--allow-eval disabled by default</span><span>11 opt-in plugins</span></div>
</div>
</div>
</section>

<section class="home-band" id="quickstart" aria-labelledby="quickstart-heading">
<p class="band-eyebrow">05 · Quickstart &amp; docs</p>
<h2 id="quickstart-heading">Configure your MCP client in one command</h2>
<p class="band-lead">Install pinned versions, generate your client config with <code>init</code>, and verify the environment with <code>doctor --json</code>.</p>
<div class="split-grid">
<div class="docs-columns">
<div>
<p class="docs-group__label">Start here</p>
<ul class="docs-links">
<li><a href="guides/getting-started.html"><span>Getting started</span><span>→</span></a></li>
<li><a href="guides/connect-your-mcp-client.html"><span>Connect your MCP client</span><span>→</span></a></li>
<li><a href="guides/demo.html"><span>Packaged demo guide</span><span>→</span></a></li>
<li><a href="guides/concepts.html"><span>Concepts</span><span>→</span></a></li>
</ul>
</div>
<div>
<p class="docs-group__label">Reference</p>
<ul class="docs-links">
<li><a href="tool-reference.html"><span>Tool reference</span><span>→</span></a></li>
<li><a href="guides/choosing-an-electron-mcp-server.html"><span>Choose an Electron MCP server</span><span>→</span></a></li>
<li><a href="guides/compatibility.html"><span>Compatibility</span><span>→</span></a></li>
<li><a href="adr/index.html"><span>Architecture decisions</span><span>→</span></a></li>
</ul>
</div>
</div>
<div class="cue-frame" style="margin-top:0">
<div class="cue-head"><strong>mcp-client-setup.sh</strong><button class="copy-btn" type="button" data-copy="${escapeHtml(QUICKSTART_LINES.join('\n'))}" aria-label="Copy quickstart commands">Copy</button></div>
<pre class="cue-code"><code class="hljs language-bash">${highlightCode(QUICKSTART_LINES, 'bash')}</code></pre>
<div class="cue-foot"><span>ESM only · Node 26+</span><span>MIT licensed</span></div>
</div>
</div>
</section>
`
}

/** Pre-paint script in `<head>`: marks `.js` and applies any valid stored theme before first paint. */
const HEAD_SCRIPT = String.raw`(function(){var d=document.documentElement;d.classList.add('js');try{var t=localStorage.getItem('sw-theme');if(t==='dark'||t==='light'){d.setAttribute('data-theme',t);var c=document.querySelector('meta[name="color-scheme"]');if(c)c.setAttribute('content',t);var col=t==='dark'?'#12110e':'#f8f5ed';document.querySelectorAll('meta[name="theme-color"]').forEach(function(m){m.setAttribute('content',col)})}}catch(_){}})()`

/** Bottom client runtime: drawer, tabs, code copy, theme toggle, search modal, and TOC scroll-spy. */
const CLIENT_SCRIPT = String.raw`
(function () {
  var h = document.querySelector('.hamburger'),
    root = document.documentElement,
    sidebar = document.getElementById('sidebar'),
    main = document.getElementById('content'),
    footer = document.querySelector('.site-footer'),
    brand = document.querySelector('.topbar .brand'),
    topbarRight = document.querySelector('.topbar-right'),
    toc = document.querySelector('.toc'),
    skip = document.querySelector('.skip'),
    scrim = document.querySelector('.nav-scrim')
  function syncDrawerInert() {
    var open = root.classList.contains('nav-open')
    var mobile = window.innerWidth <= 860
    if (sidebar) sidebar.inert = mobile && !open
    ;[main, footer, brand, topbarRight, toc, skip].forEach(function (el) {
      if (el) el.inert = open
    })
  }
  function closeNav(restoreFocus) {
    if (!root.classList.contains('nav-open')) return
    root.classList.remove('nav-open')
    if (h) h.setAttribute('aria-expanded', 'false')
    syncDrawerInert()
    if (restoreFocus && h) h.focus()
  }
  if (h) {
    syncDrawerInert()
    h.addEventListener('click', function () {
      var open = root.classList.toggle('nav-open')
      h.setAttribute('aria-expanded', open ? 'true' : 'false')
      syncDrawerInert()
      if (open && sidebar) {
        var first = sidebar.querySelector('a')
        if (first) first.focus()
      }
    })
    if (scrim) scrim.addEventListener('click', function () { closeNav(true) })
    document.addEventListener('keydown', function (e) {
      if (!root.classList.contains('nav-open')) return
      if (e.key === 'Escape') {
        closeNav(true)
        return
      }
      if (e.key === 'Tab' && sidebar) {
        // Links inside the collapsed group have no box, so they cannot be the last stop.
        var stops = Array.prototype.filter.call(
          sidebar.querySelectorAll('a, summary'),
          function (el) { return typeof el.checkVisibility === 'function' ? el.checkVisibility() : true }
        )
        var last = stops.length ? stops[stops.length - 1] : h
        if (e.shiftKey && document.activeElement === h) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          h.focus()
        }
      }
    })
    if (sidebar) {
      sidebar.querySelectorAll('a').forEach(function (a) {
        a.addEventListener('click', function () { closeNav(false) })
      })
    }
    window.addEventListener('resize', function () {
      if (window.innerWidth > 860) closeNav(false)
      syncDrawerInert()
    })
  }
  var tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"]'))
  function activateTab(btn, moveFocus) {
    tabs.forEach(function (t) {
      var active = t === btn
      t.setAttribute('aria-selected', active ? 'true' : 'false')
      t.setAttribute('tabindex', active ? '0' : '-1')
      var panel = document.getElementById('panel-' + t.getAttribute('data-tab'))
      if (panel) panel.hidden = !active
    })
    if (moveFocus) btn.focus()
  }
  tabs.forEach(function (btn, idx) {
    btn.addEventListener('click', function () { activateTab(btn, false) })
    btn.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault()
        activateTab(tabs[(idx + 1) % tabs.length], true)
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault()
        activateTab(tabs[(idx - 1 + tabs.length) % tabs.length], true)
      } else if (e.key === 'Home') {
        e.preventDefault()
        activateTab(tabs[0], true)
      } else if (e.key === 'End') {
        e.preventDefault()
        activateTab(tabs[tabs.length - 1], true)
      }
    })
  })
  document.querySelectorAll('.content > pre, .content :is(li, blockquote) > pre').forEach(function (pre) {
    var wrap = document.createElement('div')
    wrap.className = 'code-block'
    var btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'copy-btn'
    btn.textContent = 'Copy'
    btn.setAttribute('aria-label', 'Copy code block')
    btn.setAttribute('data-copy', (pre.textContent || '').replace(/\n$/, ''))
    pre.replaceWith(wrap)
    wrap.append(pre, btn)
  })
  // Not every browser makes a scrolling block focusable, so add a tab stop only while one scrolls.
  if (typeof ResizeObserver === 'function') {
    var scrollers = new ResizeObserver(function (entries) {
      entries.forEach(function (entry) {
        var el = entry.target
        if (el.scrollWidth > el.clientWidth) el.setAttribute('tabindex', '0')
        else el.removeAttribute('tabindex')
      })
    })
    document.querySelectorAll('.content pre, .content table').forEach(function (el) {
      scrollers.observe(el)
    })
  }
  var status = document.getElementById('copy-status')
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    var timer = 0
    btn.addEventListener('click', function () {
      var text = btn.getAttribute('data-copy') || ''
      function markCopied() {
        if (timer) clearTimeout(timer)
        btn.setAttribute('data-copied', 'true')
        btn.textContent = 'Copied'
        if (status) {
          status.textContent = ''
          setTimeout(function () {
            status.textContent = 'Copied to clipboard.'
          }, 16)
        }
        timer = setTimeout(function () {
          btn.removeAttribute('data-copied')
          btn.textContent = 'Copy'
          if (status) status.textContent = ''
          timer = 0
        }, 1800)
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(markCopied).catch(fallbackCopy)
      } else {
        fallbackCopy()
      }
      function fallbackCopy() {
        var ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        try { document.execCommand('copy'); markCopied() } catch (_) {}
        document.body.removeChild(ta)
      }
    })
  })

  // Theme toggle with system-default revert, cross-tab storage sync, and bfcache sync.
  var themeBtn = document.getElementById('theme-toggle')
  var csMeta = document.querySelector('meta[name="color-scheme"]')
  var tcLight = document.querySelector('meta[name="theme-color"][media*="light"]')
  var tcDark = document.querySelector('meta[name="theme-color"][media*="dark"]')
  var darkMq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
  function readStoredTheme() {
    try {
      var v = localStorage.getItem('sw-theme')
      return v === 'dark' || v === 'light' ? v : null
    } catch (_) {
      return null
    }
  }
  function systemPrefersDark() {
    return darkMq ? Boolean(darkMq.matches) : false
  }
  function effectiveTheme() {
    var attr = root.getAttribute('data-theme')
    if (attr === 'dark' || attr === 'light') return attr
    return systemPrefersDark() ? 'dark' : 'light'
  }
  function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
      root.setAttribute('data-theme', theme)
      if (csMeta) csMeta.setAttribute('content', theme)
      var col = theme === 'dark' ? '#12110e' : '#f8f5ed'
      if (tcLight) tcLight.setAttribute('content', col)
      if (tcDark) tcDark.setAttribute('content', col)
    } else {
      root.removeAttribute('data-theme')
      if (csMeta) csMeta.setAttribute('content', 'light dark')
      if (tcLight) tcLight.setAttribute('content', '#f8f5ed')
      if (tcDark) tcDark.setAttribute('content', '#12110e')
    }
  }
  function syncThemeUi() {
    if (!themeBtn) return
    var current = effectiveTheme()
    themeBtn.setAttribute('aria-pressed', current === 'dark' ? 'true' : 'false')
  }
  if (themeBtn) {
    syncThemeUi()
    themeBtn.addEventListener('click', function () {
      var next = effectiveTheme() === 'dark' ? 'light' : 'dark'
      var osTheme = systemPrefersDark() ? 'dark' : 'light'
      if (next === osTheme) {
        try { localStorage.removeItem('sw-theme') } catch (_) {}
        applyTheme(null)
      } else {
        try { localStorage.setItem('sw-theme', next) } catch (_) {}
        applyTheme(next)
      }
      syncThemeUi()
    })
    window.addEventListener('storage', function (e) {
      if (e.key === 'sw-theme' || e.key === null) {
        applyTheme(readStoredTheme())
        syncThemeUi()
      }
    })
    window.addEventListener('pageshow', function (e) {
      if (e.persisted) {
        applyTheme(readStoredTheme())
        syncThemeUi()
      }
    })
    if (darkMq && typeof darkMq.addEventListener === 'function') {
      darkMq.addEventListener('change', syncThemeUi)
    }
  }

  // Client-side search modal (native <dialog>, DOM-API rendering, ARIA combobox).
  var searchTrigger = document.getElementById('search-trigger')
  var searchKbd = document.getElementById('search-kbd')
  var searchDialog = document.getElementById('search-dialog')
  var searchInput = document.getElementById('search-input')
  var searchClose = document.getElementById('search-close')
  var searchStatus = document.getElementById('search-status')
  var searchResults = document.getElementById('search-results')
  if (searchKbd && typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '')) {
    searchKbd.textContent = '⌘K'
  }
  var supportsDialog = Boolean(
    searchDialog &&
      typeof searchDialog.showModal === 'function' &&
      typeof searchDialog.close === 'function',
  )
  if (!supportsDialog) {
    if (searchTrigger) searchTrigger.hidden = true
  } else if (searchInput && searchResults) {
    var rootPrefix = root.getAttribute('data-root') || ''
    var currentPage = root.getAttribute('data-page') || ''
    var MAX_QUERY_LEN = 200
    var MAX_STATUS_QUERY_LEN = 60
    var SAFE_PATH_RE = /^(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*\.html$/i
    var SAFE_HASH_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u
    var indexData = null
    var indexPromise = null
    var indexError = false
    var activeIndex = -1
    var currentLinks = []

    function isSafePath(p) {
      return typeof p === 'string' && p.indexOf('..') === -1 && SAFE_PATH_RE.test(p)
    }
    function isSafeHash(id) {
      return typeof id === 'string' && SAFE_HASH_RE.test(id)
    }
    function loadIndex() {
      if (indexData) return Promise.resolve(indexData)
      if (indexPromise) return indexPromise
      indexError = false
      if (typeof fetch !== 'function') {
        indexError = true
        return Promise.resolve(null)
      }
      indexPromise = fetch(rootPrefix + 'search-index.json')
        .then(function (res) {
          if (!res || !res.ok) throw new Error('HTTP error')
          return res.json()
        })
        .then(function (data) {
          if (!Array.isArray(data)) throw new Error('Invalid index')
          indexData = data
          if (searchDialog.open && searchInput.value.slice(0, MAX_QUERY_LEN).trim() !== '') {
            renderSearchResults(searchInput.value)
          }
          return indexData
        })
        .catch(function () {
          indexError = true
          indexPromise = null
          if (searchDialog.open && searchStatus) {
            searchStatus.textContent = 'Search index could not be loaded.'
          }
          return null
        })
      return indexPromise
    }
    function appendHighlighted(parent, text, tokens) {
      if (!text) return
      var lower = text.toLowerCase()
      var ranges = []
      for (var i = 0; i < tokens.length; i++) {
        var tok = tokens[i]
        if (!tok) continue
        var from = 0
        var idx = lower.indexOf(tok, from)
        while (idx !== -1) {
          ranges.push([idx, idx + tok.length])
          from = idx + tok.length
          idx = lower.indexOf(tok, from)
        }
      }
      if (!ranges.length) {
        parent.appendChild(document.createTextNode(text))
        return
      }
      ranges.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1] })
      var merged = [ranges[0]]
      for (var j = 1; j < ranges.length; j++) {
        var prev = merged[merged.length - 1]
        var cur = ranges[j]
        if (cur[0] <= prev[1]) {
          if (cur[1] > prev[1]) prev[1] = cur[1]
        } else {
          merged.push(cur)
        }
      }
      var pos = 0
      for (var k = 0; k < merged.length; k++) {
        var start = merged[k][0]
        var end = merged[k][1]
        if (start > pos) parent.appendChild(document.createTextNode(text.slice(pos, start)))
        var mark = document.createElement('mark')
        mark.textContent = text.slice(start, end)
        parent.appendChild(mark)
        pos = end
      }
      if (pos < text.length) parent.appendChild(document.createTextNode(text.slice(pos)))
    }
    function pickSnippet(entry, tokens) {
      var excerpt = typeof entry.excerpt === 'string' ? entry.excerpt : ''
      var body = typeof entry.body === 'string' ? entry.body : ''
      var source = body || excerpt
      if (!source) return ''
      var lower = source.toLowerCase()
      var firstPos = -1
      for (var i = 0; i < tokens.length; i++) {
        var p = lower.indexOf(tokens[i])
        if (p !== -1 && (firstPos === -1 || p < firstPos)) firstPos = p
      }
      if (firstPos === -1) source = excerpt || body
      if (source.length <= 150) return source
      var start = firstPos > 48 ? firstPos - 48 : 0
      if (start > 0) {
        var ws = source.indexOf(' ', start)
        if (ws !== -1 && ws < start + 18) start = ws + 1
      }
      var end = Math.min(source.length, start + 150)
      var slice = source.slice(start, end).trim()
      return (start > 0 ? '…' : '') + slice + (end < source.length ? '…' : '')
    }
    function setActiveOption(idx) {
      activeIndex = idx
      for (var i = 0; i < currentLinks.length; i++) {
        var isActive = i === activeIndex
        currentLinks[i].classList.toggle('is-active', isActive)
        currentLinks[i].setAttribute('aria-selected', isActive ? 'true' : 'false')
      }
      if (activeIndex >= 0 && currentLinks[activeIndex]) {
        searchInput.setAttribute('aria-activedescendant', currentLinks[activeIndex].id)
        var el = currentLinks[activeIndex]
        if (el.offsetTop < searchResults.scrollTop) {
          searchResults.scrollTop = el.offsetTop
        } else if (el.offsetTop + el.offsetHeight > searchResults.scrollTop + searchResults.clientHeight) {
          searchResults.scrollTop = el.offsetTop + el.offsetHeight - searchResults.clientHeight
        }
      } else {
        searchInput.removeAttribute('aria-activedescendant')
      }
    }
    function clearResults(msg) {
      while (searchResults.firstChild) searchResults.removeChild(searchResults.firstChild)
      currentLinks = []
      activeIndex = -1
      searchInput.setAttribute('aria-expanded', 'false')
      searchInput.removeAttribute('aria-activedescendant')
      if (searchStatus) searchStatus.textContent = msg
    }
    function navigateToOption(link) {
      var targetPage = link.getAttribute('data-page-path') || ''
      var hashId = link.getAttribute('data-hash-id') || ''
      if (targetPage === currentPage && hashId) {
        searchDialog.close()
        window.location.hash = '#' + encodeURIComponent(hashId)
        var targetEl = document.getElementById(hashId)
        if (targetEl) {
          if (!targetEl.hasAttribute('tabindex')) targetEl.setAttribute('tabindex', '-1')
          targetEl.focus()
        }
        return
      }
      if (targetPage === currentPage) {
        searchDialog.close()
        window.scrollTo(0, 0)
        if (main) main.focus()
        return
      }
      searchDialog.close()
      window.location.href = link.href
    }
    function renderSearchResults(rawQuery) {
      var clamped = typeof rawQuery === 'string' ? rawQuery.slice(0, MAX_QUERY_LEN) : ''
      var query = clamped.trim()
      if (!query) {
        clearResults('Type to search documentation.')
        return
      }
      if (indexError) {
        clearResults('Search index could not be loaded.')
        return
      }
      if (!indexData) {
        clearResults('Loading search index…')
        loadIndex()
        return
      }
      var queryLower = query.toLowerCase()
      var rawTokens = queryLower.split(/\s+/)
      var tokens = []
      var seenTokens = Object.create(null)
      for (var ti = 0; ti < rawTokens.length && tokens.length < 10; ti++) {
        var rt = rawTokens[ti]
        if (!rt || seenTokens[rt]) continue
        seenTokens[rt] = true
        tokens.push(rt)
      }
      var scored = []
      for (var i = 0; i < indexData.length; i++) {
        var entry = indexData[i]
        if (!entry || !isSafePath(entry.path)) continue
        var title = typeof entry.title === 'string' ? entry.title : ''
        var section = typeof entry.section === 'string' ? entry.section : ''
        var excerpt = typeof entry.excerpt === 'string' ? entry.excerpt : ''
        var body = typeof entry.body === 'string' ? entry.body : ''
        var headings = Array.isArray(entry.headings) ? entry.headings : []
        var titleL = title.toLowerCase()
        var sectionL = section.toLowerCase()
        var excerptL = excerpt.toLowerCase()
        var bodyL = body.toLowerCase()
        var allMatched = true
        var score = 0
        var bestHeading = null
        var bestHeadingHits = 0
        var bestHeadingExact = false
        for (var hIdx = 0; hIdx < headings.length; hIdx++) {
          var hd = headings[hIdx]
          if (!hd || typeof hd.text !== 'string' || !isSafeHash(hd.id)) continue
          var hdL = hd.text.toLowerCase()
          var hits = 0
          for (var t = 0; t < tokens.length; t++) {
            if (hdL.indexOf(tokens[t]) !== -1) hits++
          }
          var exact = hdL.indexOf(queryLower) !== -1
          if (hits > bestHeadingHits || (hits === bestHeadingHits && exact && !bestHeadingExact)) {
            bestHeadingHits = hits
            bestHeadingExact = exact
            bestHeading = hd
          }
        }
        for (var tIdx = 0; tIdx < tokens.length; tIdx++) {
          var tok = tokens[tIdx]
          var inTitle = titleL.indexOf(tok)
          var inSection = sectionL.indexOf(tok)
          var inExcerpt = excerptL.indexOf(tok)
          var inBody = bodyL.indexOf(tok)
          var inHeading = false
          for (var hi = 0; hi < headings.length; hi++) {
            if (headings[hi] && typeof headings[hi].text === 'string' && headings[hi].text.toLowerCase().indexOf(tok) !== -1) {
              inHeading = true
              break
            }
          }
          if (inTitle === -1 && inSection === -1 && inExcerpt === -1 && inBody === -1 && !inHeading) {
            allMatched = false
            break
          }
          if (inTitle !== -1) score += inTitle === 0 ? 60 : 40
          if (inHeading) score += 28
          if (inSection !== -1) score += 12
          if (inExcerpt !== -1) score += 10
          if (inBody !== -1) score += 6
        }
        if (!allMatched) continue
        if (titleL.indexOf(queryLower) !== -1) score += 120
        if (bestHeadingExact) score += 35
        scored.push({ entry: entry, score: score, heading: bestHeadingHits > 0 ? bestHeading : null })
      }
      scored.sort(function (a, b) {
        return b.score - a.score || (a.entry.title || '').localeCompare(b.entry.title || '')
      })
      var top = scored.slice(0, 12)
      while (searchResults.firstChild) searchResults.removeChild(searchResults.firstChild)
      currentLinks = []
      if (!top.length) {
        activeIndex = -1
        searchInput.setAttribute('aria-expanded', 'false')
        searchInput.removeAttribute('aria-activedescendant')
        if (searchStatus) {
          var echoed =
            query.length > MAX_STATUS_QUERY_LEN
              ? query.slice(0, MAX_STATUS_QUERY_LEN) + '…'
              : query
          searchStatus.textContent = 'No results for "' + echoed + '".'
        }
        return
      }
      for (var r = 0; r < top.length; r++) {
        var item = top[r]
        var a = document.createElement('a')
        a.className = 'search-result'
        a.id = 'search-opt-' + r
        a.setAttribute('role', 'option')
        a.setAttribute('aria-selected', 'false')
        a.setAttribute('data-page-path', item.entry.path)
        var href = rootPrefix + item.entry.path
        if (item.heading && isSafeHash(item.heading.id)) {
          href += '#' + encodeURIComponent(item.heading.id)
          a.setAttribute('data-hash-id', item.heading.id)
        }
        a.href = href

        var topRow = document.createElement('div')
        topRow.className = 'search-result__top'
        var titleSpan = document.createElement('span')
        titleSpan.className = 'search-result__title'
        appendHighlighted(titleSpan, item.entry.title || item.entry.path, tokens)
        var secSpan = document.createElement('span')
        secSpan.className = 'search-result__section'
        secSpan.textContent = item.entry.section || ''
        topRow.appendChild(titleSpan)
        topRow.appendChild(secSpan)
        a.appendChild(topRow)

        if (item.heading) {
          var headDiv = document.createElement('div')
          headDiv.className = 'search-result__heading'
          headDiv.appendChild(document.createTextNode('# '))
          appendHighlighted(headDiv, item.heading.text, tokens)
          a.appendChild(headDiv)
        }

        var snippet = pickSnippet(item.entry, tokens)
        if (snippet) {
          var snipDiv = document.createElement('div')
          snipDiv.className = 'search-result__snippet'
          appendHighlighted(snipDiv, snippet, tokens)
          a.appendChild(snipDiv)
        }

        ;(function (linkEl, optionIdx) {
          linkEl.addEventListener('mouseenter', function () { setActiveOption(optionIdx) })
          linkEl.addEventListener('click', function (e) {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
            if (linkEl.getAttribute('data-page-path') === currentPage) {
              e.preventDefault()
              navigateToOption(linkEl)
            }
          })
        })(a, r)

        searchResults.appendChild(a)
        currentLinks.push(a)
      }
      searchInput.setAttribute('aria-expanded', 'true')
      setActiveOption(0)
      if (searchStatus) {
        searchStatus.textContent =
          top.length === 1 ? '1 result.' : scored.length > top.length ? top.length + ' of ' + scored.length + ' results.' : top.length + ' results.'
      }
    }
    function openSearch() {
      if (searchDialog.open || !searchDialog.isConnected) return
      if (root.classList.contains('nav-open')) closeNav(true)
      try {
        searchDialog.showModal()
      } catch (_) {
        return
      }
      loadIndex()
      searchInput.focus()
      searchInput.select()
      if (searchInput.value.slice(0, MAX_QUERY_LEN).trim() !== '') renderSearchResults(searchInput.value)
      else clearResults('Type to search documentation.')
    }
    if (searchTrigger) {
      searchTrigger.addEventListener('click', openSearch)
    }
    if (searchClose) {
      searchClose.addEventListener('click', function () { searchDialog.close() })
    }
    searchDialog.addEventListener('close', function () {
      searchInput.setAttribute('aria-expanded', 'false')
      searchInput.removeAttribute('aria-activedescendant')
    })
    if (typeof HTMLDialogElement === 'undefined' || !('closedBy' in HTMLDialogElement.prototype)) {
      var backdropDown = false
      searchDialog.addEventListener('pointerdown', function (e) {
        backdropDown = e.target === searchDialog
      })
      searchDialog.addEventListener('pointerup', function (e) {
        if (backdropDown && e.target === searchDialog) searchDialog.close()
        backdropDown = false
      })
    }
    searchInput.addEventListener('input', function () {
      renderSearchResults(searchInput.value)
    })
    searchInput.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') {
        if (!currentLinks.length) return
        e.preventDefault()
        setActiveOption((activeIndex + 1) % currentLinks.length)
      } else if (e.key === 'ArrowUp') {
        if (!currentLinks.length) return
        e.preventDefault()
        setActiveOption((activeIndex - 1 + currentLinks.length) % currentLinks.length)
      } else if (e.key === 'Enter') {
        if (e.isComposing || e.keyCode === 229) return
        if (activeIndex >= 0 && currentLinks[activeIndex]) {
          e.preventDefault()
          navigateToOption(currentLinks[activeIndex])
        }
      }
    })
    document.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (searchDialog.open) searchDialog.close()
        else openSearch()
        return
      }
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !searchDialog.open) {
        var ae = document.activeElement
        if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) {
          return
        }
        e.preventDefault()
        openSearch()
      }
    })
  }

  // Right-hand TOC scroll-spy with click/hash target lock and bottom-of-page handling.
  if (toc) {
    var tocItems = []
    toc.querySelectorAll('a[href^="#"]').forEach(function (link) {
      var raw = (link.getAttribute('href') || '').slice(1)
      var id = raw
      try { id = decodeURIComponent(raw) } catch (_) {}
      var heading = id ? document.getElementById(id) : null
      if (heading) tocItems.push({ id: id, link: link, heading: heading })
    })
    if (tocItems.length) {
      var activeTocId = null
      var lockedTocId = null
      var lockSettledY = null
      var lockSettleTimer = 0
      var tocRaf = 0

      function setActiveToc(id) {
        if (!id || id === activeTocId) return
        activeTocId = id
        var activeLink = null
        for (var i = 0; i < tocItems.length; i++) {
          var match = tocItems[i].id === id
          tocItems[i].link.classList.toggle('active', match)
          if (match) {
            tocItems[i].link.setAttribute('aria-current', 'location')
            activeLink = tocItems[i].link
          } else {
            tocItems[i].link.removeAttribute('aria-current')
          }
        }
        if (activeLink && toc.scrollHeight > toc.clientHeight) {
          var top = activeLink.offsetTop
          var bottom = top + activeLink.offsetHeight
          if (top < toc.scrollTop + 16) toc.scrollTop = Math.max(0, top - 16)
          else if (bottom > toc.scrollTop + toc.clientHeight - 16) {
            toc.scrollTop = bottom - toc.clientHeight + 16
          }
        }
      }
      function armSettleTimer() {
        if (lockSettleTimer) clearTimeout(lockSettleTimer)
        lockSettleTimer = setTimeout(function () {
          lockSettledY = window.scrollY
          lockSettleTimer = 0
        }, 180)
      }
      function lockTocTo(id) {
        if (!tocItems.some(function (it) { return it.id === id })) return
        lockedTocId = id
        lockSettledY = null
        setActiveToc(id)
        armSettleTimer()
      }
      function unlockToc() {
        if (lockedTocId === null) return
        lockedTocId = null
        lockSettledY = null
        if (lockSettleTimer) {
          clearTimeout(lockSettleTimer)
          lockSettleTimer = 0
        }
      }
      function computeActiveHeading() {
        if (lockedTocId !== null) {
          setActiveToc(lockedTocId)
          return
        }
        var docEl = document.documentElement
        if (docEl.scrollHeight > window.innerHeight && window.innerHeight + window.scrollY >= docEl.scrollHeight - 2) {
          setActiveToc(tocItems[tocItems.length - 1].id)
          return
        }
        var current = tocItems[0].id
        for (var i = 0; i < tocItems.length; i++) {
          if (tocItems[i].heading.getBoundingClientRect().top <= 82) {
            current = tocItems[i].id
          } else {
            break
          }
        }
        setActiveToc(current)
      }
      function scheduleTocUpdate() {
        if (tocRaf) return
        tocRaf = requestAnimationFrame(function () {
          tocRaf = 0
          computeActiveHeading()
        })
      }
      tocItems.forEach(function (item) {
        item.link.addEventListener('click', function () { lockTocTo(item.id) })
      })
      window.addEventListener('hashchange', function () {
        var hId = window.location.hash.slice(1)
        try { hId = decodeURIComponent(hId) } catch (_) {}
        if (hId) lockTocTo(hId)
      })
      window.addEventListener('wheel', function () { unlockToc(); scheduleTocUpdate() }, { passive: true })
      window.addEventListener('touchmove', function () { unlockToc(); scheduleTocUpdate() }, { passive: true })
      window.addEventListener('keydown', function (e) {
        if (searchDialog && searchDialog.open) return
        var ae = document.activeElement
        if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) return
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'PageDown' || e.key === 'PageUp' || e.key === 'Home' || e.key === 'End' || e.key === ' ') {
          unlockToc()
          scheduleTocUpdate()
        }
      })
      window.addEventListener('scroll', function () {
        if (lockedTocId !== null) {
          if (lockSettledY !== null && Math.abs(window.scrollY - lockSettledY) > 10) {
            unlockToc()
          } else {
            armSettleTimer()
            return
          }
        }
        scheduleTocUpdate()
      }, { passive: true })
      if (typeof IntersectionObserver === 'function') {
        var tocObserver = new IntersectionObserver(scheduleTocUpdate, { rootMargin: '-80px 0px -65% 0px' })
        tocItems.forEach(function (item) { tocObserver.observe(item.heading) })
      }
      var initialHash = window.location.hash ? window.location.hash.slice(1) : ''
      try { initialHash = decodeURIComponent(initialHash) } catch (_) {}
      if (initialHash && tocItems.some(function (it) { return it.id === initialHash })) {
        lockTocTo(initialHash)
      } else {
        computeActiveHeading()
      }
    }
  }
})()
`.trim()

function renderTemplate(
  title: string,
  description: string,
  bodyHtml: string,
  navHtml: string,
  outputRel: string,
  headings: readonly HeadingItem[] = [],
): string {
  const prefix = relativePrefix(outputRel)
  const home = `${prefix}index.html`
  const guidesIndex = `${prefix}guides/index.html`
  const toolRef = `${prefix}tool-reference.html`
  const canonical = pageUrl(outputRel)
  const isHome = outputRel === 'index.html'
  const pageTitle = isHome
    ? 'Electron Stagewright — Agentic UX testing for Electron'
    : `${escapeHtml(title)} — Electron Stagewright docs`
  const pageDescription = escapeHtml(isHome ? SITE_DESCRIPTION : description)
  const tocHtml = isHome ? '' : renderToc(headings)
  const bodyClass = isHome ? ' class="page-home"' : tocHtml !== '' ? ' class="has-toc"' : ''
  return `<!doctype html>
<html lang="en" data-root="${prefix}" data-page="${escapeHtml(outputRel)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f8f5ed">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#12110e">
<meta name="description" content="${pageDescription}">
<link rel="canonical" href="${canonical}">
<link rel="icon" href="${prefix}favicon.svg" type="image/svg+xml">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Electron Stagewright">
<meta property="og:title" content="${pageTitle}">
<meta property="og:description" content="${pageDescription}">
<meta property="og:url" content="${canonical}">
<meta property="og:image" content="${SOCIAL_CARD_URL}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${SOCIAL_CARD_ALT}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${pageTitle}">
<meta name="twitter:description" content="${pageDescription}">
<meta name="twitter:image" content="${SOCIAL_CARD_URL}">
<meta name="twitter:image:alt" content="${SOCIAL_CARD_ALT}">
<title>${pageTitle}</title>
<style>${CSS}</style>
<script>${HEAD_SCRIPT}</script>
</head>
<body${bodyClass}>
<a class="skip" href="#content">Skip to content</a>
<header class="topbar">
<div class="topbar-left">
<button class="hamburger" type="button" aria-label="Toggle navigation" aria-controls="sidebar" aria-expanded="false"><span></span><span></span><span></span></button>
<a class="brand" href="${home}">${renderBrandMark()}<span>Electron Stagewright</span><span class="tag">docs</span></a>
</div>
<div class="topbar-right">
<div class="topbar-controls">
<button class="search-trigger" id="search-trigger" type="button" aria-label="Search documentation" aria-haspopup="dialog" aria-controls="search-dialog">
<svg class="search-icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.75" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m13 13 4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
<span class="search-trigger__label">Search</span>
<kbd class="search-trigger__kbd" id="search-kbd">Ctrl K</kbd>
</button>
<button class="theme-toggle" id="theme-toggle" type="button" aria-label="Dark theme" aria-pressed="false">
<svg class="icon-sun" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><circle cx="10" cy="10" r="3.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
<svg class="icon-moon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M15.8 12.6A6.5 6.5 0 0 1 7.4 4.2a6.6 6.6 0 1 0 8.4 8.4Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>
</button>
</div>
<nav class="topnav" aria-label="Project links">
<a href="${guidesIndex}">Guides</a>
<a href="${toolRef}">Tools</a>
<a href="https://github.com/electron-stagewright/electron-stagewright">GitHub</a>
<a class="topnav-cta" href="https://www.npmjs.com/package/@electron-stagewright/core">View on npm</a>
</nav>
</div>
</header>
<div class="layout">
<nav class="sidebar" id="sidebar" aria-label="Documentation">${navHtml}</nav>
<main class="content" id="content" tabindex="-1">${bodyHtml}
<div class="sr-only" id="copy-status" aria-live="polite"></div></main>
${tocHtml}
</div>
<div class="nav-scrim" aria-hidden="true"></div>
<footer class="site-footer">
<div class="site-footer-inner">
<span>Electron Stagewright · Independent open-source tooling</span>
<nav aria-label="Footer links">
<a href="https://github.com/electron-stagewright/electron-stagewright/blob/main/LICENSE">MIT license</a>
<a href="${prefix}security.html">Security</a>
<a href="${prefix}governance.html">Governance</a>
<a href="${prefix}llms.txt">llms.txt</a>
<a href="https://www.npmjs.com/package/@electron-stagewright/core">npm</a>
<a href="https://github.com/electron-stagewright/electron-stagewright">GitHub</a>
</nav>
</div>
</footer>
<dialog id="search-dialog" class="search-dialog" closedby="any" aria-label="Search documentation">
<div class="search-panel">
<div class="search-head">
<svg class="search-icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.75" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m13 13 4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
<input id="search-input" class="search-input" type="text" inputmode="search" role="combobox" maxlength="200" autocomplete="off" spellcheck="false" placeholder="Search documentation…" aria-label="Search documentation" aria-autocomplete="list" aria-expanded="false" aria-controls="search-results">
<button id="search-close" class="search-close" type="button" aria-label="Close search"><kbd>Esc</kbd></button>
</div>
<div id="search-status" class="search-status" role="status" aria-live="polite"></div>
<div id="search-results" class="search-results" role="listbox" aria-label="Search results"></div>
<div class="search-foot">
<span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
<span><kbd>↵</kbd> Open</span>
<span><kbd>Esc</kbd> Close</span>
</div>
</div>
</dialog>
<script>
${CLIENT_SCRIPT}
</script>
</body>
</html>
`
}

/** List every immediate `*.md` under a repo-relative directory, repo-root-relative and sorted. */
async function listMarkdown(repoRoot: string, dirRel: string): Promise<string[]> {
  const entries = await readdir(path.join(repoRoot, dirRel), { withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => `${dirRel}/${entry.name}`)
    .sort()
}

/** Result of a site build: the page count and any broken internal links found. */
export interface BuildResult {
  readonly pageCount: number
  readonly brokenLinks: readonly string[]
}

/**
 * Render the public docs to a static site under `outDir`. Throws if any internal `.md` link cannot
 * be mapped (the build-time broken-link guard). Reads only the tracked public docs — never the
 * gitignored local-only planning docs.
 */
export async function buildDocsSite(
  opts: { repoRoot?: string; outDir?: string } = {},
): Promise<BuildResult> {
  const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT
  const outDir = opts.outDir ?? path.join(repoRoot, 'site')

  const sources = [
    'README.md',
    'TOOL-REFERENCE.md',
    ...(await listMarkdown(repoRoot, 'docs/guides')),
    ...(await listMarkdown(repoRoot, 'docs/adr')),
    ...(await listMarkdown(repoRoot, '.github')),
  ]

  const pages: DocPage[] = []
  const linkMap = new Map<string, string>()
  const markdownBySource = new Map<string, string>()
  for (const sourceRel of sources) {
    const outputRel = mapDocToOutput(sourceRel)
    if (outputRel === null) continue
    const markdown = await readFile(path.join(repoRoot, sourceRel), 'utf8')
    markdownBySource.set(sourceRel, markdown)
    pages.push({ sourceRel, outputRel, title: extractTitle(markdown, sourceRel) })
    linkMap.set(sourceRel.replace(/\\/g, '/'), outputRel)
  }

  const adrPages = pages.filter((p) => p.outputRel.startsWith('adr/'))
  const projectPages = pages.filter((p) => p.sourceRel.startsWith('.github/'))
  // Render every page and build the search index in memory first. Only touch the output directory
  // once the whole link graph and section map are validated, avoiding partial or stale output.
  const repoFileCanLink = (rel: string): boolean => canLinkAsGitHubBlob(repoRoot, rel)
  const outputs: Array<{ outPath: string; document: string }> = []
  const searchIndex: SearchIndexEntry[] = []
  const allBroken: string[] = []
  for (const page of pages) {
    const markdown = markdownBySource.get(page.sourceRel) ?? ''
    const { marked, headings: mdHeadings } = createMarkdownRenderer()
    const rendered = await marked.parse(markdown)
    const { html, broken } = rewriteLinks(
      rendered,
      page.sourceRel,
      page.outputRel,
      linkMap,
      repoFileCanLink,
    )
    allBroken.push(...broken)

    const isHome = page.outputRel === 'index.html'
    const pageBodyHtml = isHome ? renderHomePage() : html
    const excerpt = isHome ? SITE_DESCRIPTION : extractDescription(markdown)
    const indexedHeadings = isHome ? extractHtmlHeadings(pageBodyHtml) : mdHeadings
    const indexedBody = isHome ? extractHtmlPlainBody(pageBodyHtml) : extractPlainBody(markdown)
    const section = sectionForOutput(page.outputRel, projectPages)

    searchIndex.push({
      path: page.outputRel,
      title: page.title,
      section,
      excerpt,
      headings: indexedHeadings,
      body: indexedBody,
    })

    const document = renderTemplate(
      page.title,
      excerpt,
      pageBodyHtml,
      renderNav(page.outputRel, adrPages, projectPages),
      page.outputRel,
      mdHeadings,
    )
    outputs.push({ outPath: path.join(outDir, page.outputRel), document })
  }
  if (allBroken.length > 0) {
    throw new Error(
      `Docs site has ${allBroken.length} unresolved internal link(s):\n${allBroken.join('\n')}`,
    )
  }

  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })
  for (const { outPath, document } of outputs) {
    await mkdir(path.dirname(outPath), { recursive: true })
    await writeFile(outPath, document, 'utf8')
  }
  await writeFile(path.join(outDir, 'search-index.json'), JSON.stringify(searchIndex), 'utf8')
  // Serve llms.txt verbatim (it is an AI-discovery artifact, not a human page) and a sitemap.
  await copyFile(path.join(repoRoot, 'llms.txt'), path.join(outDir, 'llms.txt'))
  await writeFile(path.join(outDir, 'sitemap.xml'), renderSitemap(pages), 'utf8')
  // The Open Graph / Twitter card image, served at the root and referenced by every page's meta.
  await copyFile(
    path.join(repoRoot, 'docs/assets/social-card.png'),
    path.join(outDir, 'social-card.png'),
  )
  await copyFile(
    path.join(repoRoot, 'docs/assets/brand-mark.svg'),
    path.join(outDir, 'brand-mark.svg'),
  )
  await copyFile(path.join(repoRoot, 'docs/assets/favicon.svg'), path.join(outDir, 'favicon.svg'))

  return { pageCount: pages.length, brokenLinks: allBroken }
}

/** The canonical public URL of a page; the homepage is the bare site root. */
function pageUrl(outputRel: string): string {
  return `${SITE_BASE_URL}${outputRel === 'index.html' ? '' : outputRel}`
}

/** A minimal `sitemap.xml` listing every rendered page against {@link SITE_BASE_URL}. */
function renderSitemap(pages: readonly DocPage[]): string {
  const urls = pages.map((p) => `  <url><loc>${pageUrl(p.outputRel)}</loc></url>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
}

// Run as a script (pnpm docs:site) — not when imported by the test.
if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  buildDocsSite()
    .then((r) => process.stdout.write(`Docs site built: ${r.pageCount} pages.\n`))
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    })
}
