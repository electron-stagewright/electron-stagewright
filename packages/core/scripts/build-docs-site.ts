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
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import hljs from 'highlight.js'
import { Marked, type RendererObject, type Tokens } from 'marked'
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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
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

function createMarkdownRenderer(): Marked {
  const headingCounts = new Map<string, number>()
  const renderer: RendererObject = {
    heading(this, token: Tokens.Heading) {
      const base = githubHeadingSlug(token.text)
      const count = headingCounts.get(base) ?? 0
      headingCounts.set(base, count + 1)
      const id = count === 0 ? base : `${base}-${count}`
      return `<h${token.depth} id="${escapeHtml(id)}">${this.parser.parseInline(token.tokens)}</h${token.depth}>\n`
    },
  }

  return new Marked(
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
  const groups: Array<{ heading: string | null; items: Array<{ target: string; label: string }> }> =
    [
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
      {
        heading: 'Project',
        items: projectPages.map((p) => ({ target: p.outputRel, label: p.title })),
      },
      {
        heading: 'Decision records',
        items: adrPages
          .filter((p) => p.outputRel !== 'adr/index.html')
          .map((p) => ({ target: p.outputRel, label: p.title })),
      },
    ]
  const sections = groups
    .map(({ heading, items }) => {
      const head = heading === null ? '' : `<h3>${escapeHtml(heading)}</h3>`
      return `${head}<ul>${items.map((i) => link(i.target, i.label)).join('')}</ul>`
    })
    .join('\n')
  return sections
}

/** Self-contained styling: Cue Frame tokens, software landing rhythm, docs layout, and WCAG-checked syntax palette. */
const CSS = `
:root{color-scheme:light dark;
--bg:#f8f5ed;--bg-elev:#fffdf8;--surface:#efe9dc;--surface-2:#e5dccb;
--fg:#191813;--muted:#524d43;--faint:#5d574c;--line:#ded6c6;--line-2:#857d70;
--accent:#964204;--accent-strong:#753202;--accent-soft:#f6e4c3;--signal:#2b5c38;
--action:#191813;--action-ink:#f8f5ed;--action-hover:#8c3d04;--action-hover-ink:#fffdf8;
--closing-bg:#15130e;--closing-surface:#1e1b14;--closing-fg:#f0ecdf;--closing-muted:#bcb5a5;--closing-accent:#f0b552;--closing-line:#332e22;
--shadow:0 1px 2px rgba(32,25,14,.06),0 18px 46px -26px rgba(32,25,14,.22);
--hl-comment:#5c5649;--hl-kw:#9e2f24;--hl-str:#2b5c38;--hl-num:#195d75;--hl-fn:#8c4e05;--hl-type:#1b6870;
--font-display:"Avenir Next",Avenir,"Segoe UI Variable Display","Segoe UI",sans-serif;
--font-sans:"Avenir Next",Avenir,"Segoe UI Variable Text","Segoe UI",sans-serif;
--font-mono:"SFMono-Regular","SF Mono","Cascadia Code","Roboto Mono",Menlo,Consolas,monospace;
--measure:1248px;--edge:clamp(64px,6.25vw,96px);--gutter:24px;--nav-h:72px;--r:6px;
--m-in:150ms;--m-out:120ms;--m-ease:cubic-bezier(.2,.8,.2,1);--m-enter:cubic-bezier(.22,1,.36,1)}
@media (prefers-color-scheme:dark){:root{
--bg:#12110e;--bg-elev:#1a1812;--surface:#191712;--surface-2:#232018;
--fg:#f0ecdf;--muted:#bcb5a5;--faint:#a8a190;--line:#2d2920;--line-2:#746b5a;
--accent:#f0b552;--accent-strong:#ffd081;--accent-soft:rgba(240,181,82,.14);--signal:#97c49a;
--action:#f0b552;--action-ink:#12110e;--action-hover:#ffd081;--action-hover-ink:#12110e;
--closing-bg:#171510;--closing-surface:#211e16;--closing-fg:#f0ecdf;--closing-muted:#bcb5a5;--closing-accent:#f0b552;--closing-line:#342f24;
--shadow:0 1px 2px rgba(0,0,0,.4),0 24px 54px -26px rgba(0,0,0,.78);
--hl-comment:#a49d8d;--hl-kw:#f29278;--hl-str:#a6cf8a;--hl-num:#6fc2d8;--hl-fn:#f0b552;--hl-type:#6fc2d8}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font-family:var(--font-sans);font-size:16px;line-height:1.65;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
button,input,select,textarea{font-family:inherit}
::selection{background:var(--accent-soft);color:var(--fg)}
a{color:inherit}
:focus-visible{outline:2px solid var(--fg);outline-offset:2px;border-radius:4px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
.skip-link{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0;z-index:90}
.skip-link:focus-visible{position:fixed;top:14px;left:var(--edge);width:auto;height:auto;margin:0;overflow:visible;clip-path:none;display:inline-flex;align-items:center;min-height:44px;padding:10px 16px;background:var(--action);color:var(--action-ink);font-size:14px;font-weight:600;text-decoration:none;border-radius:var(--r)}
.wrap{width:min(var(--measure),calc(100% - 2 * var(--edge)));margin-inline:auto}
.brand-mark{width:26px;height:26px;flex:none}
.mini-mark{width:20px;height:20px;flex:none}
.brand-mark .frame-secondary,.mini-mark .frame-secondary{stroke:var(--fg)}
.brand-mark .frame-primary,.mini-mark .frame-primary{stroke:var(--accent)}
.brand-mark .cue,.mini-mark .cue{fill:var(--accent)}
.brand-mark .cue-cutout,.mini-mark .cue-cutout{fill:var(--bg)}
.app-window__foot .mini-mark .cue-cutout{fill:var(--surface)}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;height:44px;padding:0 20px;border-radius:var(--r);font-family:var(--font-sans);font-size:15px;font-weight:600;line-height:1.1;text-decoration:none;cursor:pointer;white-space:nowrap;border:1px solid transparent;transition:background-color var(--m-out) var(--m-ease),color var(--m-out) var(--m-ease),border-color var(--m-out) var(--m-ease),transform var(--m-out) var(--m-ease)}
.btn--primary{background:var(--action);color:var(--action-ink);border-color:var(--action)}
.btn--primary:hover,.btn--primary:focus-visible{background:var(--action-hover);color:var(--action-hover-ink);border-color:var(--action-hover)}
.btn--secondary{background:transparent;color:var(--fg);border-color:var(--line-2)}
.btn--secondary:hover,.btn--secondary:focus-visible{background:var(--surface);border-color:var(--fg)}
.btn:hover{transform:translateY(-1px)}
.btn:active{transform:translateY(0)}
.m-arrow{width:13px;height:13px;flex:none;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;transition:transform var(--m-out) var(--m-ease)}
.btn:hover .m-arrow,.card-link:hover .m-arrow,.feat-row:hover .m-arrow,.docs-list a:hover .m-arrow{transform:translateX(3px)}
.nav{position:fixed;inset-block-start:0;inset-inline:0;z-index:40;height:var(--nav-h);background:var(--bg);border-bottom:1px solid var(--line)}
.nav__bar{display:flex;align-items:center;justify-content:space-between;gap:20px;height:100%}
.nav__logo{display:inline-flex;align-items:center;gap:10px;min-height:44px;text-decoration:none;font-family:var(--font-display);font-size:16px;font-weight:620;letter-spacing:-.02em;color:var(--fg);white-space:nowrap}
.nav__links{display:flex;align-items:center;gap:4px}
.nav__item{position:relative}
.nav__link{display:inline-flex;align-items:center;gap:5px;min-height:44px;padding:0 12px;font-size:14.5px;font-weight:500;color:var(--muted);text-decoration:none;border-radius:var(--r);transition:color var(--m-out) var(--m-ease),background-color var(--m-out) var(--m-ease)}
.nav__link:hover,.nav__link:focus-visible,.nav__link[aria-current="page"]{color:var(--fg);background:var(--surface)}
.nav__link .chev{width:12px;height:12px}
.nav__menu{position:absolute;top:100%;left:0;min-width:520px;padding:20px;margin-top:4px;background:var(--bg-elev);border:1px solid var(--line-2);border-radius:var(--r);box-shadow:var(--shadow);display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;opacity:0;visibility:hidden;transform:translateY(-4px);transition:opacity var(--m-out) var(--m-ease),transform var(--m-out) var(--m-ease),visibility 0s linear var(--m-out)}
.nav__item:not(.is-suppressed):is(:hover,:focus-within) > .nav__menu{opacity:1;visibility:visible;transform:none;transition-delay:60ms}
.nav__menu-col{display:grid;gap:4px;align-content:start}
.nav__menu-label{margin:0 0 6px;font-family:var(--font-mono);font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--faint)}
.nav__menu a{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border-radius:var(--r);text-decoration:none;font-size:14px;font-weight:550;color:var(--fg)}
.nav__menu a span{font-size:13px;font-weight:400;color:var(--muted)}
.nav__menu a:hover,.nav__menu a:focus-visible{background:var(--surface);color:var(--accent)}
.nav__actions{display:flex;align-items:center;gap:10px}
.nav__toggle{display:none;align-items:center;justify-content:center;width:44px;height:44px;padding:0;border:1px solid var(--line-2);border-radius:var(--r);background:var(--surface);color:var(--fg);cursor:pointer}
.nav-sheet{display:none}
html.nav-locked,body.nav-locked{overflow:hidden}
@media (max-width:1023px){
.nav__links{display:none}
.nav__toggle{display:inline-flex}
.nav.is-open .nav-sheet{position:fixed;top:var(--nav-h);inset-inline:0;bottom:0;z-index:39;display:flex;flex-direction:column;justify-content:space-between;gap:24px;padding:24px var(--edge) 32px;background:var(--bg);overflow-y:auto}
.nav-sheet__list{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.nav-sheet__list a{display:flex;align-items:center;justify-content:space-between;min-height:48px;padding:0 12px;border-radius:var(--r);text-decoration:none;font-size:17px;font-weight:550;color:var(--fg);border:1px solid var(--line)}
.nav-sheet__list a:hover,.nav-sheet__list a:focus-visible{background:var(--surface);border-color:var(--accent)}
.nav-sheet__cta{display:grid;gap:12px}
}
@media (max-width:639px){
:root{--nav-h:56px;--edge:20px;--gutter:12px}
.nav__actions{display:none}
.nav__logo{font-size:15px}
}
@media (max-width:359px){:root{--edge:16px}}
.band-contrast,.closing{--fg:var(--closing-fg)}
.page-home main > section{min-height:calc(var(--h,1) * 100svh);display:flex;flex-direction:column;justify-content:flex-start;padding-block:calc(var(--nav-h) + 24px) 40px;position:relative}
.page-home main > section.band-surface{background:var(--surface)}
.page-home main > section.band-contrast{background:var(--closing-bg);color:var(--closing-fg)}
.page-home main > section.hero{min-height:100svh;padding-block:calc(var(--nav-h) + 64px) 48px;justify-content:flex-start;overflow-x:clip}
.hero-text{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));column-gap:var(--gutter);row-gap:32px;align-items:start}
.hero__copy{grid-column:1 / span 5;display:grid;gap:22px;align-content:start;min-width:0}
.hero__visual{grid-column:7 / span 6;min-width:0}
.hero__kicker{margin:0;font-family:var(--font-mono);font-size:13.5px;font-weight:600;color:var(--accent)}
.hero__copy h1{margin:0;font-family:var(--font-display);font-size:clamp(2.25rem,3.6vw,3.25rem);font-weight:620;line-height:1.05;letter-spacing:-.035em;color:var(--fg);text-wrap:balance}
.hero__lead{margin:0;font-size:17px;line-height:1.58;color:var(--muted);max-width:46ch;text-wrap:pretty}
.hero__actions{display:flex;flex-wrap:wrap;gap:12px;align-items:center;padding-top:4px}
.cl{display:block}
.cl--gap{margin-top:10px}
.copy-btn{min-height:44px;min-width:72px;padding:0 14px;border:1px solid var(--line-2);border-radius:4px;background:var(--surface-2);color:var(--fg);font-family:var(--font-sans);font-size:13.5px;font-weight:600;cursor:pointer;flex:none;transition:background-color var(--m-out) var(--m-ease),border-color var(--m-out) var(--m-ease)}
.copy-btn:hover,.copy-btn:focus-visible{background:var(--accent-soft);border-color:var(--accent)}
.app-window{border:1px solid var(--line-2);border-radius:var(--r);background:var(--bg-elev);box-shadow:var(--shadow);overflow:hidden}
.app-window__bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;background:var(--surface);border-bottom:1px solid var(--line);font-family:var(--font-mono);font-size:13px;color:var(--muted)}
.app-window__dots{display:inline-flex;align-items:center;gap:6px;flex:none}
.app-window__dots i{width:9px;height:9px;border-radius:50%;background:var(--line-2);display:block}
.app-window__dots i:first-child{background:var(--accent)}
.app-window__status{color:var(--signal);font-weight:600;white-space:nowrap}
.app-window__rows{padding:6px 16px}
.session-row{display:grid;grid-template-columns:28px minmax(0,1fr) auto;align-items:center;gap:12px;padding:17px 0;border-bottom:1px solid var(--line);font-family:var(--font-mono);font-size:13.5px}
.session-row:last-child{border-bottom:0}
.session-row__step{color:var(--faint)}
.session-row__tool{color:var(--fg);font-weight:600;overflow-wrap:anywhere}
.session-row__res{color:var(--muted);text-align:right}
.session-row.is-proof .session-row__tool{color:var(--accent)}
.session-row.is-proof .session-row__res{color:var(--signal);font-weight:600}
.app-window__snap{margin:0 16px 16px;padding:16px;border:1px solid var(--line);border-radius:4px;background:var(--surface);font-family:var(--font-mono);font-size:13px;line-height:1.62;color:var(--fg);white-space:pre-wrap;overflow-wrap:anywhere}
.app-window__snap .tok-k{color:var(--hl-fn)}
.app-window__snap .tok-s{color:var(--hl-str)}
.app-window__snap .tok-c{color:var(--hl-comment)}
.app-window__foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 16px;border-top:1px solid var(--line);background:var(--surface);font-family:var(--font-mono);font-size:13px;color:var(--muted)}
.app-window__cue{display:inline-flex;align-items:center;gap:8px;color:var(--fg);font-weight:600}
.mini-mark{width:20px;height:20px;flex:none}
.sec-head{display:grid;gap:10px;margin-bottom:28px;max-width:58ch}
.sec-head h2,.section-h2{margin:0;font-family:var(--font-display);font-size:clamp(1.65rem,2.4vw,2.2rem);font-weight:620;line-height:1.12;letter-spacing:-.03em;color:var(--fg);text-wrap:balance}
.band-contrast .sec-head h2{color:var(--closing-fg)}
.band-contrast .sec-head p{color:var(--closing-muted)}
.sec-head p{margin:0;font-size:16.5px;line-height:1.55;color:var(--muted);text-wrap:pretty}
.split-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));column-gap:var(--gutter);row-gap:24px;align-items:start}
.split-grid__left{grid-column:1 / span 5;display:grid;gap:14px;align-content:start;min-width:0}
.split-grid__right{grid-column:7 / span 6;min-width:0}
.split-grid--even .split-grid__left{grid-column:1 / span 6}
.split-grid--even .split-grid__right{grid-column:7 / span 6}
.tab-stack{display:grid;gap:20px}
.tab-list{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
.tab-btn{display:grid;gap:6px;width:100%;min-height:44px;padding:16px 18px;text-align:left;border:1px solid var(--line-2);border-radius:var(--r);background:var(--bg-elev);color:var(--fg);cursor:pointer;transition:background-color var(--m-out) var(--m-ease),border-color var(--m-out) var(--m-ease)}
.tab-btn strong{font-family:var(--font-sans);font-size:16px;font-weight:620;color:var(--fg)}
.tab-btn span{font-family:var(--font-sans);font-size:14.5px;line-height:1.48;color:var(--muted)}
.tab-btn:hover{border-color:var(--fg);background:var(--bg)}
.tab-btn:focus-visible{outline:2px solid var(--fg);outline-offset:2px;box-shadow:inset 0 0 0 3px var(--fg);background:var(--surface-2)}
.tab-btn[aria-selected="true"]{border-color:var(--accent);background:var(--accent-soft)}
.tab-btn[aria-selected="true"] strong{color:var(--accent-strong)}
@media (prefers-color-scheme:dark){.tab-btn[aria-selected="true"] strong{color:var(--accent)}}
.tab-panel{border:1px solid var(--line-2);border-radius:var(--r);background:var(--bg-elev);box-shadow:var(--shadow);overflow:hidden}
.tab-panel[hidden]{display:none}
.tab-panel__head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 18px;border-bottom:1px solid var(--line);background:var(--surface);font-family:var(--font-mono);font-size:13px;color:var(--muted)}
.tab-panel__head strong{color:var(--fg)}
.tab-panel pre{margin:0;padding:18px 20px;min-height:265px;white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--font-mono);font-size:13.5px;line-height:1.62;color:var(--fg);background:var(--bg-elev)}
.cards-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--gutter)}
.card{display:flex;flex-direction:column;justify-content:space-between;gap:16px;min-width:0;padding:24px;border:1px solid var(--line-2);border-radius:var(--r);background:var(--bg-elev);transition:border-color var(--m-out) var(--m-ease),transform var(--m-out) var(--m-ease),box-shadow var(--m-out) var(--m-ease)}
.card:hover{transform:translateY(-2px);border-color:var(--accent);box-shadow:var(--shadow)}
.card__body{display:grid;gap:12px}
.card__tag{display:inline-flex;align-items:center;width:max-content;max-width:100%;padding:3px 9px;border:1px solid var(--line);border-radius:4px;background:var(--surface);font-family:var(--font-mono);font-size:13px;color:var(--accent);font-weight:600}
.card h3{margin:0;font-family:var(--font-display);font-size:18.5px;font-weight:620;line-height:1.25;letter-spacing:-.015em;color:var(--fg)}
.card p{margin:0;font-size:15.5px;line-height:1.52;color:var(--muted);text-wrap:pretty}
.card__panel{margin-top:6px;border:1px solid var(--line);border-radius:4px;background:var(--surface);overflow:hidden}
.card__panel-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;padding:9px 12px;border-bottom:1px solid var(--line);font-family:var(--font-mono);font-size:13px;color:var(--muted)}
.card__panel-bar b{color:var(--fg);font-weight:600}
.card__panel pre{margin:0;padding:15px 14px;min-height:172px;font-family:var(--font-mono);font-size:13px;line-height:1.62;color:var(--fg);white-space:pre-wrap;overflow-wrap:anywhere}
.card-link{display:inline-flex;align-items:center;gap:6px;min-height:44px;width:max-content;font-size:14.5px;font-weight:600;color:var(--accent);text-decoration:none}
.card-link:hover,.card-link:focus-visible{text-decoration:underline;text-underline-offset:4px}
.feat-rows{display:grid;gap:6px}
.feat-row{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;min-height:44px;padding:15px 0;text-decoration:none;transition:background-color var(--m-out) var(--m-ease),color var(--m-out) var(--m-ease)}
.feat-row:hover,.feat-row:focus-visible{color:var(--accent)}
.feat-row__copy{display:grid;gap:4px;min-width:0}
.feat-row strong{font-family:var(--font-display);font-size:17px;font-weight:620;color:var(--fg)}
.feat-row span{font-size:14.5px;line-height:1.48;color:var(--muted)}
.feat-row__tag{flex:none;display:inline-flex;align-items:center;gap:6px;font-family:var(--font-mono);font-size:13px;font-weight:600;color:var(--accent);padding-top:3px}
#capabilities .app-window__snap{margin:16px;min-height:385px}
.workflow-board{border:1px solid var(--closing-line);border-radius:var(--r);background:var(--closing-surface);overflow:hidden}
.workflow-board__bar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 18px;border-bottom:1px solid var(--closing-line);font-family:var(--font-mono);font-size:13px;color:var(--closing-muted)}
.workflow-board__bar strong{color:var(--closing-fg)}
.workflow-cols{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--gutter);padding:28px 24px}
.workflow-step{padding:22px;border:1px solid var(--closing-line);border-radius:var(--r);background:var(--closing-bg);display:grid;gap:12px;align-content:start}
.workflow-step__k{font-family:var(--font-mono);font-size:13px;color:var(--closing-accent);font-weight:600}
.workflow-step strong{font-family:var(--font-display);font-size:17.5px;color:var(--closing-fg)}
.workflow-step p{margin:0;font-size:14.5px;line-height:1.5;color:var(--closing-muted)}
.workflow-step pre{margin:4px 0 0;padding:12px;border:1px solid var(--closing-line);border-radius:4px;background:var(--closing-surface);font-family:var(--font-mono);font-size:13px;line-height:1.5;color:var(--closing-fg);white-space:pre-wrap;overflow-wrap:anywhere}
.docs-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--gutter);align-items:start}
.docs-group{display:grid;gap:10px;align-content:start}
.docs-label{margin:0;font-family:var(--font-mono);font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--accent)}
.docs-list{list-style:none;margin:0;padding:0;display:grid;gap:4px}
.docs-list a{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:54px;padding:8px 0;text-decoration:none;font-size:15px;font-weight:520;color:var(--fg);transition:color var(--m-out) var(--m-ease)}
.docs-list a:hover,.docs-list a:focus-visible{color:var(--accent);text-decoration:underline;text-underline-offset:4px}
.quick-box{display:grid;gap:14px}
.quick-box pre{margin:0;padding:18px;min-height:365px;font-family:var(--font-mono);font-size:13px;line-height:1.68;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--fg);background:var(--bg-elev)}
.closing{min-height:100svh;display:flex;flex-direction:column;justify-content:space-between;padding-block:88px 44px;background:var(--closing-bg);color:var(--closing-fg)}
.closing__inner{flex:1;display:flex;flex-direction:column;justify-content:center;gap:48px}
.closing__top{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));column-gap:var(--gutter);row-gap:20px;align-items:end}
.closing__cta{grid-column:1 / span 7;display:grid;gap:16px}
.closing__action{grid-column:9 / span 4;display:flex;justify-content:flex-end}
.closing__head{margin:0;font-family:var(--font-display);font-size:clamp(1.85rem,3.1vw,2.65rem);font-weight:620;line-height:1.08;letter-spacing:-.035em;color:var(--closing-fg);text-wrap:balance}
.closing__sub{margin:0;font-size:16px;line-height:1.55;color:var(--closing-muted);max-width:46ch}
.closing .btn--primary{background:var(--closing-accent);color:#12110e;border-color:var(--closing-accent)}
.closing .btn--primary:hover,.closing .btn--primary:focus-visible{background:#ffd081;color:#12110e;border-color:#ffd081}
.footer__panel{padding:28px;border:1px solid var(--closing-line);border-radius:var(--r);background:var(--closing-surface)}
.footer__cols{display:grid;grid-template-columns:1.5fr repeat(3,minmax(0,1fr));gap:24px}
.footer__brand{display:grid;gap:10px;align-content:start}
.footer__brand-row{display:inline-flex;align-items:center;gap:10px;font-family:var(--font-display);font-size:16px;font-weight:620;color:var(--closing-fg)}
.footer__brand p{margin:0;font-size:14px;line-height:1.55;color:var(--closing-muted);max-width:32ch}
.footer__brand .brand-mark .frame-secondary{stroke:var(--closing-fg)}
.footer__brand .brand-mark .frame-primary{stroke:var(--closing-accent)}
.footer__brand .brand-mark .cue{fill:var(--closing-accent)}
.footer__brand .brand-mark .cue-cutout{fill:var(--closing-surface)}
.footer__col h3{margin:0 0 10px;font-family:var(--font-mono);font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--closing-muted)}
.footer__col ul{list-style:none;margin:0;padding:0;display:grid;gap:4px}
.footer__col a{display:inline-flex;align-items:center;min-height:36px;font-size:14.5px;color:var(--closing-fg);text-decoration:none}
.footer__col a:hover,.footer__col a:focus-visible{color:var(--closing-accent);text-decoration:underline;text-underline-offset:4px}
@media (min-width:1024px) and (max-width:1279px){
.page-home main > section#transports,.page-home main > section#capabilities,.page-home main > section#docs{padding-block:calc(var(--nav-h) + 20px) 28px}
.page-home main > section#transports .sec-head,.page-home main > section#capabilities .sec-head,.page-home main > section#docs .sec-head{margin-bottom:18px}
.cards-3 .card{padding:18px;gap:12px}
.cards-3 .card__panel pre{min-height:142px;padding:12px}
#capabilities .app-window__snap,.quick-box pre{min-height:310px}
}
@media (max-width:1023px){
.hero__copy,.split-grid__left,.hero__visual,.split-grid__right,.split-grid--even .split-grid__left,.split-grid--even .split-grid__right,.closing__cta,.closing__action{grid-column:1 / -1}
.closing__action{justify-content:flex-start}
.workflow-cols{grid-template-columns:1fr}
.footer__col a{min-height:44px}
.page-home main > section{padding-block:calc(var(--nav-h) + 28px) 48px}
.page-home main > section.hero{padding-block:calc(var(--nav-h) + 28px) 40px}
.hero-text{row-gap:40px}
.split-grid{row-gap:28px}
.tab-stack{gap:40px}
.session-row{padding:15px 0}
.hero .app-window__snap{margin:0 16px 12px;padding:10px 12px}
.sec-head{margin-bottom:20px}
.feat-row{padding:10px 0}
.workflow-cols{padding:12px;gap:10px}
.workflow-step{padding:12px;gap:8px}
.workflow-step pre{margin:0;padding:8px 10px}
.tab-panel pre{min-height:0;padding:34px 20px;line-height:2.1}
.quick-box pre,#capabilities .app-window__snap{min-height:0}
}
@media (max-width:1023px) and (min-width:640px){
.page-home main > section#transports{padding-block:calc(var(--nav-h) + 20px) 32px}
.page-home main > section#transports .sec-head{margin-bottom:14px}
.closing{padding-block:calc(var(--nav-h) + 28px) 48px}
.closing__inner{justify-content:flex-start;gap:112px}
.cards-3{grid-template-columns:1fr;gap:12px}
.cards-3 .card{display:grid;grid-template-columns:1fr 1.05fr;column-gap:18px;row-gap:6px;padding:16px 18px;align-items:center}
.cards-3 .card__body{display:contents}
.cards-3 .card__tag,.cards-3 .card h3,.cards-3 .card p,.cards-3 .card-link{grid-column:1;margin:0}
.cards-3 .card__panel{grid-column:2;grid-row:1 / span 4;margin-top:0}
.cards-3 .card__panel pre{min-height:132px;padding:12px 14px}
}
@media (max-width:767px){
.footer__cols{grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
.footer__brand{grid-column:1 / -1}
}
@media (max-width:639px){
.cards-3{grid-template-columns:1fr;gap:12px}
.cards-3 .card{padding:18px;gap:10px}
.cards-3 .card__panel pre{min-height:112px;padding:10px 12px}
.page-home main > section#transports{--h:2;padding-block:calc(var(--nav-h) + 14px) 20px}
.page-home main > section:not(.hero):not(#transports){--h:1;padding-block:calc(var(--nav-h) + 14px) 20px}
.page-home main > section#capabilities .feat-rows{gap:0}
.page-home main > section#capabilities .feat-row{padding:2px 0;min-height:44px;align-items:center}
.page-home main > section#capabilities .feat-row__copy span{display:none}
.page-home main > section#capabilities .app-window__snap{margin:8px 10px;padding:8px 10px;font-size:11.5px;line-height:1.36}
.page-home main > section#capabilities .app-window__foot{padding:6px 10px;font-size:11.5px}
.page-home main > section#capabilities .sec-head{margin-bottom:8px;gap:6px}
.page-home main > section#capabilities .sec-head p{font-size:14.5px;line-height:1.35}
.page-home main > section#capabilities .split-grid{row-gap:10px}
.page-home main > section.hero{justify-content:flex-start;padding-block:calc(var(--nav-h) + 32px) 24px}
.hero-text{row-gap:40px}
.hero__copy{gap:14px}
.hero__copy h1{font-size:clamp(1.85rem,7.8vw,2.2rem)}
.hero__lead{font-size:15px;line-height:1.45}
.hero__actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.hero__actions .btn{width:100%;padding-inline:10px;font-size:14px}
.app-window__bar,.tab-panel__head,.app-window__foot{flex-wrap:wrap;gap:6px 12px}
.app-window__bar{padding:10px 12px;font-size:12px}
.app-window__rows{padding:2px 12px}
.session-row{grid-template-columns:22px minmax(0,1fr) auto;gap:6px;padding:13px 0;font-size:12.5px}
.session-row__tool{white-space:nowrap}
.hero .app-window__snap{display:none}
.hero .app-window__foot{padding:10px 12px;font-size:12px}
.tab-list{gap:8px}
.tab-btn{padding:10px 8px;text-align:center}
.tab-btn span{display:none}
.tab-panel pre{min-height:0;padding:12px;font-size:12.5px;line-height:1.54}
.tab-panel .app-window__foot{padding:10px 12px;font-size:12px}
.workflow-board__bar{display:none}
.workflow-cols{padding:8px;gap:6px}
.workflow-step{padding:7px 10px;gap:4px}
.workflow-step strong{font-size:15.5px}
.workflow-step p{font-size:13px;line-height:1.35}
.workflow-step pre{padding:5px 8px;font-size:12px;line-height:1.38}
#mission .sec-head{margin-bottom:10px;gap:6px}
#mission .sec-head p{font-size:14.5px;line-height:1.38}
.docs-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.docs-group{gap:4px}
.docs-list{gap:0}
.docs-list a{min-height:44px;font-size:13.5px;padding:2px 0}
.quick-box{gap:6px}
.quick-box pre{padding:8px 10px;font-size:12px;line-height:1.36}
.quick-box .app-window__foot{display:none}
#docs .sec-head{margin-bottom:8px;gap:6px}
#docs .sec-head p{font-size:14.5px;line-height:1.35}
#docs .split-grid{row-gap:10px}
.closing{min-height:100svh;padding-block:calc(var(--nav-h) + 16px) 32px}
.closing__inner{gap:16px;justify-content:flex-start}
.closing__head{font-size:1.35rem}
.closing__sub,.footer__brand p:first-of-type{display:none}
.footer__panel{padding:12px}
.footer__cols{gap:14px 18px}
.footer__col h3{margin-bottom:4px}
.footer__col--wide{grid-column:1 / -1}
.footer__col--wide ul{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media (max-width:359px){
.hero__actions,.footer__cols,.tab-list{grid-template-columns:1fr}
.hero .session-row{grid-template-columns:22px minmax(0,1fr);row-gap:2px}
.hero .session-row__res{grid-column:2;text-align:left}
}
@media screen and (prefers-reduced-motion:no-preference){
html.m-enter:not(.m-enter-done) .hero[data-enter]:not(.is-entered) :is(.hero__lead,.hero__actions){opacity:0;transform:translateY(8px)}
.hero[data-enter] :is(.hero__lead,.hero__actions){transition:opacity 300ms var(--m-enter),transform 300ms var(--m-enter)}
}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
@media (forced-colors:active){
.btn,.card,.tab-btn,.app-window,.nav,.footer__panel{border-color:CanvasText}
.btn--primary{background:ButtonFace;color:ButtonText;border:2px solid Highlight}
}
.page-doc .layout{display:flex;align-items:flex-start;max-width:var(--measure);margin:var(--nav-h) auto 0;padding-inline:var(--edge);gap:36px}
.page-doc .sidebar{width:272px;flex:none;padding:28px 16px 64px 0;height:calc(100svh - var(--nav-h));position:sticky;top:var(--nav-h);overflow:auto;border-right:1px solid var(--line)}
.page-doc .sidebar-toggle{display:none}
.page-doc .sidebar h3{font-family:var(--font-mono);font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:var(--faint);margin:22px 8px 8px}
.page-doc .sidebar ul{list-style:none;margin:0;padding:0}.page-doc .sidebar li{margin:2px 0}
.page-doc .sidebar a{display:flex;align-items:center;min-height:36px;font-size:14px;line-height:1.35;color:var(--muted);padding:6px 10px;border-radius:var(--r);border:1px solid transparent;text-decoration:none}
.page-doc .sidebar a:hover,.page-doc .sidebar a:focus-visible{background:var(--surface);color:var(--fg)}
.page-doc .sidebar a.active{background:var(--accent-soft);color:var(--accent-strong);font-weight:600;border-color:var(--accent)}
@media (prefers-color-scheme:dark){.page-doc .sidebar a.active{color:var(--accent)}}
.page-doc .content{flex:1 1 auto;min-width:0;max-width:820px;padding:36px 0 96px}
.page-doc .content h1{font-family:var(--font-display);font-size:clamp(1.9rem,3.4vw,2.5rem);line-height:1.1;letter-spacing:-.03em;margin:0 0 .6em;text-wrap:balance}
.page-doc .content h2{font-family:var(--font-display);font-size:1.45rem;line-height:1.22;letter-spacing:-.02em;margin:2.2em 0 .7em;padding-top:1.3em;border-top:1px solid var(--line)}
.page-doc .content h3{font-family:var(--font-display);font-size:1.15rem;line-height:1.3;margin:1.7em 0 .5em}
.page-doc .content h1,.page-doc .content h2,.page-doc .content h3{scroll-margin-top:calc(var(--nav-h) + 18px)}
.page-doc .content p,.page-doc .content li{max-width:72ch;text-wrap:pretty}
.page-doc .content a{color:var(--accent);text-decoration:underline;text-underline-offset:3px}
.page-doc .content code{font-family:var(--font-mono);font-size:.88em;background:var(--surface);border:1px solid var(--line);border-radius:4px;padding:.1em .35em;overflow-wrap:anywhere}
.page-doc .content pre{font-family:var(--font-mono);background:var(--bg-elev);border:1px solid var(--line-2);border-radius:var(--r);padding:16px 18px;margin:1.4em 0;overflow-x:auto;box-shadow:var(--shadow);line-height:1.6;max-width:100%}
.page-doc .content pre code{background:none;border:0;padding:0;font-size:13.5px}
.page-doc .content blockquote{margin:1.4em 0;padding:.9em 1.15em;background:var(--surface);border:1px solid var(--line-2);border-radius:var(--r)}
.page-doc .content table{border-collapse:collapse;display:block;max-width:100%;overflow-x:auto;margin:1.3em 0;font-size:14.5px}
.page-doc .content thead th{font-family:var(--font-mono);font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);text-align:left;font-weight:600;border-bottom:1px solid var(--line-2);padding:8px 12px;white-space:nowrap}
.page-doc .content tbody td{border-bottom:1px solid var(--line);padding:9px 12px;vertical-align:top}
.page-doc .doc-footer{border-top:1px solid var(--line);background:var(--surface);padding:24px var(--edge);font-family:var(--font-mono);font-size:13px;color:var(--muted)}
.page-doc .doc-footer-inner{max-width:var(--measure);margin-inline:auto;display:flex;flex-wrap:wrap;justify-content:space-between;gap:16px}
.page-doc .doc-footer nav{display:flex;flex-wrap:wrap;gap:16px}
.page-doc .doc-footer a{min-height:44px;display:inline-flex;align-items:center;text-decoration:none}
.page-doc .doc-footer a:hover{color:var(--accent)}
@media (min-width:1024px){.page-doc .sidebar-panel{display:block!important}}
@media (max-width:1023px){
.page-doc .layout{flex-direction:column;gap:16px}
.page-doc .sidebar{width:100%;height:auto;position:static;border-right:0;border-bottom:1px solid var(--line);padding:16px 0}
.page-doc .sidebar-toggle{display:flex;align-items:center;justify-content:space-between;width:100%;min-height:44px;padding:10px 14px;border:1px solid var(--line-2);border-radius:var(--r);background:var(--surface);color:var(--fg);font-family:var(--font-sans);font-size:15px;font-weight:600;cursor:pointer}
.page-doc .sidebar-toggle .chev{width:14px;height:14px;transition:transform var(--m-out) var(--m-ease)}
.page-doc .sidebar-toggle[aria-expanded="true"] .chev{transform:rotate(180deg)}
.page-doc .sidebar-panel{margin-top:12px}
.page-doc .sidebar-panel[hidden]{display:none}
.page-doc .sidebar a{min-height:44px}
.page-doc .content{max-width:none;width:100%;padding:12px 0 64px}
}
.hljs-comment,.hljs-quote{color:var(--hl-comment);font-style:italic}
.hljs-keyword,.hljs-selector-tag,.hljs-built_in,.hljs-literal{color:var(--hl-kw)}
.hljs-string,.hljs-attr,.hljs-template-tag,.hljs-addition{color:var(--hl-str)}
.hljs-number,.hljs-meta{color:var(--hl-num)}
.hljs-title,.hljs-section,.hljs-function .hljs-title,.hljs-name{color:var(--hl-fn)}
.hljs-type,.hljs-class .hljs-title{color:var(--hl-type)}
`.trim()

/** Shared right-arrow icon matching house stroke rules. */
const ARROW_SVG =
  '<svg class="m-arrow" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 7h9.5M8 3l4 4-4 4"/></svg>'

/** The compact Cue Frame mark used in the header, hero panel, and footer. */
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

/** Shared fixed header across landing and docs pages with responsive sheet navigation. */
function renderHeader(prefix: string, currentOutputRel: string): string {
  const isCurrent = (target: string): string =>
    target === currentOutputRel ? ' aria-current="page"' : ''
  return `<header class="nav">
<div class="wrap nav__bar">
<a class="skip-link" href="#top">Skip to main content</a>
<a class="nav__logo" href="${prefix}index.html"${isCurrent('index.html')}>${renderBrandMark()}<span>Electron Stagewright</span></a>
<nav class="nav__links" aria-label="Main">
<div class="nav__item">
<a class="nav__link" href="${prefix}guides/index.html"${isCurrent('guides/index.html')}>Guides <svg class="chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></a>
<div class="nav__menu">
<div class="nav__menu-col">
<p class="nav__menu-label">Workflows</p>
<a href="${prefix}guides/getting-started.html">Getting started<span>First session in five minutes</span></a>
<a href="${prefix}guides/demo.html">Try the packaged demo<span>Explore real Electron test calls</span></a>
<a href="${prefix}guides/launch-or-attach.html">Launch, attach, or inject<span>Pick Playwright, CDP, or Node inspect</span></a>
<a href="${prefix}guides/assert-ui-state.html">Assert UI state<span>Retries and test spec export</span></a>
</div>
<div class="nav__menu-col">
<p class="nav__menu-label">Architecture</p>
<a href="${prefix}guides/concepts.html">Concepts<span>Refs, token budgets, and recovery</span></a>
<a href="${prefix}guides/cli-driver.html">Drive Electron from the CLI<span>Script flows from bash or CI</span></a>
<a href="${prefix}guides/plugins.html">Load, configure, and diagnose plugins<span>Ten opt-in packages</span></a>
<a href="${prefix}guides/compatibility.html">Compatibility<span>Node, Electron, OS support table</span></a>
</div>
</div>
</div>
<div class="nav__item"><a class="nav__link" href="${prefix}tool-reference.html"${isCurrent('tool-reference.html')}>Tools</a></div>
<div class="nav__item"><a class="nav__link" href="${prefix}guides/plugins.html"${isCurrent('guides/plugins.html')}>Plugins</a></div>
<div class="nav__item"><a class="nav__link" href="${prefix}guides/security-model.html"${isCurrent('guides/security-model.html')}>Security</a></div>
<div class="nav__item"><a class="nav__link" href="${prefix}adr/index.html"${isCurrent('adr/index.html')}>ADRs</a></div>
<div class="nav__item"><a class="nav__link" href="https://github.com/electron-stagewright/electron-stagewright">GitHub</a></div>
</nav>
<div class="nav__actions">
<a class="btn btn--primary" href="${prefix}guides/demo.html">Try the demo</a>
</div>
<button class="nav__toggle" type="button" aria-expanded="false" aria-controls="mobile-nav" aria-label="Menu">
<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 5h14M2 13h14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
</button>
</div>
<nav class="nav-sheet" id="mobile-nav" aria-label="Mobile menu">
<ul class="nav-sheet__list">
<li><a href="${prefix}guides/getting-started.html">Getting started ${ARROW_SVG}</a></li>
<li><a href="${prefix}guides/index.html">Guides index ${ARROW_SVG}</a></li>
<li><a href="${prefix}tool-reference.html">Tool reference ${ARROW_SVG}</a></li>
<li><a href="${prefix}guides/plugins.html">Plugins ${ARROW_SVG}</a></li>
<li><a href="${prefix}guides/security-model.html">Security model ${ARROW_SVG}</a></li>
<li><a href="${prefix}adr/index.html">Architecture decisions ${ARROW_SVG}</a></li>
<li><a href="https://github.com/electron-stagewright/electron-stagewright">GitHub ${ARROW_SVG}</a></li>
</ul>
<div class="nav-sheet__cta">
<a class="btn btn--primary" href="${prefix}guides/demo.html">Try the demo</a>
</div>
</nav>
</header>`
}

/** Product landing page rendered for index.html, keeping direct entry points to every public doc. */
function renderHomePage(): string {
  return `<section class="hero hero--split home-hero" data-enter aria-labelledby="hero-h">
<div class="wrap">
<div class="hero-text">
<div class="hero__copy">
<p class="hero__kicker">Agentic UX testing for Electron · v0.11.0</p>
<h1 id="hero-h">Electron MCP server for desktop app UX</h1>
<p class="hero__lead">Launch, attach to, or inject Electron builds, inspect accessibility trees with stable refs, assert UI state, and return replayable diagnostic traces.</p>
<div class="hero__actions">
<a class="btn btn--primary" href="guides/demo.html">Try the demo</a>
<a class="btn btn--secondary" href="guides/getting-started.html">Get started ${ARROW_SVG}</a>
</div>
</div>
<div class="hero__visual" data-enter-media>
<div class="app-window frame" data-visual data-ui aria-label="Example Electron Stagewright session">
<div class="app-window__bar">
<span class="app-window__dots" aria-hidden="true"><i></i><i></i><i></i></span>
<span>stagewright-mcp · desktop-app</span>
<span class="app-window__status">connected</span>
</div>
<div class="app-window__rows">
<div class="session-row"><span class="session-row__step">01</span><span class="session-row__tool">electron_launch</span><span class="session-row__res">window #1 · 1280×800</span></div>
<div class="session-row"><span class="session-row__step">02</span><span class="session-row__tool">electron_snapshot</span><span class="session-row__res">43 refs · 280 tokens</span></div>
<div class="session-row"><span class="session-row__step">03</span><span class="session-row__tool">electron_expect_text</span><span class="session-row__res">matched in 40ms</span></div>
<div class="session-row is-proof"><span class="session-row__step">04</span><span class="session-row__tool">trace_stop</span><span class="session-row__res">evidence saved</span></div>
</div>
<pre class="app-window__snap"><code><span class="cl">[1] textbox "Email" value="" focused</span><span class="cl">[2] button  "Verify build"</span><span class="cl">[3] status  "Ready"</span><span class="cl">_meta: { estimated_tokens: 89, elapsed_ms: 23 }</span></code></pre>
<div class="app-window__foot">
<span class="app-window__cue">${renderBrandMark('mini-mark')}<span>Inspect. Act. Assert. Evidence.</span></span>
<span>Playwright 1.63.0 · Node 26+</span>
</div>
</div>
</div>
</div>
</div>
</section>

<section class="section band-surface" id="what-each-response-looks-like-the-agent-ux-detail" aria-labelledby="env-h">
<div class="wrap">
<div class="sec-head">
<h2 id="env-h">Stagewright MCP tool responses</h2>
<p>Every tool call returns compact accessibility refs, token counts, and recovery hints built for multi-step coding agents.</p>
</div>
<div class="tab-stack">
<div class="tab-list" role="tablist" aria-label="MCP response modes">
<button class="tab-btn" type="button" role="tab" id="tab-diff" aria-selected="true" aria-controls="panel-diff">
<strong>Snapshot diffs</strong>
<span>Inspect only refs that changed since the previous call.</span>
</button>
<button class="tab-btn" type="button" role="tab" id="tab-recover" aria-selected="false" aria-controls="panel-recover" tabindex="-1">
<strong>Structured recovery</strong>
<span>Receive nearest matching refs and valid next actions on failure.</span>
</button>
<button class="tab-btn" type="button" role="tab" id="tab-assert" aria-selected="false" aria-controls="panel-assert" tabindex="-1">
<strong>Server-side assertions</strong>
<span>Poll expected text and zero error signals inside one turn.</span>
</button>
</div>
<div class="tab-panel frame" data-visual data-ui id="panel-diff" role="tabpanel" aria-labelledby="tab-diff">
<div class="tab-panel__head"><strong>electron_snapshot</strong><span>since: "last" · format: "text"</span></div>
<pre><code><span class="cl">{</span><span class="cl">  "ok": true,</span><span class="cl">  "kind": "diff",</span><span class="cl">  "surface_id": "top-level",</span><span class="cl">  "format": "text",</span><span class="cl">  "diff_text": "~ [3] button \"Save settings\" | + [5] switch \"Auto-sync\" checked",</span><span class="cl">  "renderer_reloaded": false,</span><span class="cl">  "truncated": false,</span><span class="cl">  "_meta": { "estimated_tokens": 89, "elapsed_ms": 23, "session_id": "pw-01" }</span><span class="cl">}</span></code></pre>
<div class="app-window__foot">
<span>text mode · delta only</span>
<span>2000-entry default cap · Playwright + CDP</span>
</div>
</div>
<div class="tab-panel frame" data-visual data-ui id="panel-recover" role="tabpanel" aria-labelledby="tab-recover" hidden>
<div class="tab-panel__head"><strong>REF_NOT_FOUND</strong><span>actionable recovery</span></div>
<pre><code><span class="cl">{</span><span class="cl">  "ok": false,</span><span class="cl">  "error": "ref 7 not found in current snapshot",</span><span class="cl">  "code": "REF_NOT_FOUND",</span><span class="cl">  "hint": "The DOM may have rerendered since the last snapshot.",</span><span class="cl">  "next_actions": ["electron_snapshot()", "electron_find({ role: \"button\" })"],</span><span class="cl">  "similar_refs": [{ "ref": 9, "role": "button", "name": "Submit" }],</span><span class="cl">  "retryable": false,</span><span class="cl">  "http": 404,</span><span class="cl">  "_meta": { "estimated_tokens": 89, "elapsed_ms": 23 }</span><span class="cl">}</span></code></pre>
<div class="app-window__foot">
<span>machine-readable failure code</span>
<span>retryable: false · similar_refs included</span>
</div>
</div>
<div class="tab-panel frame" data-visual data-ui id="panel-assert" role="tabpanel" aria-labelledby="tab-assert" hidden>
<div class="tab-panel__head"><strong>electron_expect_text</strong><span>bounded polling</span></div>
<pre><code><span class="cl">{</span><span class="cl">  "ok": true,</span><span class="cl">  "session_id": "pw-01",</span><span class="cl">  "matched": true,</span><span class="cl">  "actual": "Welcome back",</span><span class="cl">  "_meta": {</span><span class="cl">    "estimated_tokens": 24,</span><span class="cl">    "elapsed_ms": 142,</span><span class="cl">    "session_id": "pw-01"</span><span class="cl">  }</span><span class="cl">}</span></code></pre>
<div class="app-window__foot">
<span>server-side retry loop</span>
<span>bounded polling · 0 client sleeps</span>
</div>
</div>
</div>
</div>
</section>

<section class="section" id="transports" aria-labelledby="transports-h">
<div class="wrap">
<div class="sec-head">
<h2 id="transports-h">Three Electron Stagewright transports</h2>
<p>Drive development builds or running packaged binaries on macOS, Linux, and Windows using identical MCP tool signatures.</p>
</div>
<div class="cards-3">
<article class="card">
<div class="card__body">
<span class="card__tag">Playwright launch</span>
<h3>Launch Electron dev builds</h3>
<p>Boot Electron with clean user data, environment variables, arguments, and main-process inspection.</p>
<div class="card__panel frame" data-visual data-ui>
<div class="card__panel-bar"><b>Playwright launch</b><span>Electron >= 12.2.0</span></div>
<pre><code><span class="cl">electron_launch({</span><span class="cl">  main: "/abs/app/dist/main.js",</span><span class="cl">  cwd: "/workspace/app",</span><span class="cl">  readyTimeoutMs: 5000</span><span class="cl">})</span><span class="cl cl--gap">transport: "playwright-electron"</span></code></pre>
</div>
</div>
<a class="card-link" href="guides/launch-or-attach.html">Launch guide ${ARROW_SVG}</a>
</article>
<article class="card">
<div class="card__body">
<span class="card__tag">Chromium CDP</span>
<h3>Attach to Electron via CDP</h3>
<p>Discover and attach over a loopback Chromium debug port to running Electron windows.</p>
<div class="card__panel frame" data-visual data-ui>
<div class="card__panel-bar"><b>CDP attach</b><span>port 9222</span></div>
<pre><code><span class="cl">electron_discover_running()</span><span class="cl">electron_attach({</span><span class="cl">  port: 9222,</span><span class="cl">  pid: 48210</span><span class="cl">})</span><span class="cl cl--gap">transport: "cdp"</span></code></pre>
</div>
</div>
<a class="card-link" href="guides/launch-or-attach.html">Attach guide ${ARROW_SVG}</a>
</article>
<article class="card">
<div class="card__body">
<span class="card__tag">Node inspect</span>
<h3>Inject via Electron Inspector</h3>
<p>Connect over Node Inspector to inspect main-process state and windows without launch flags.</p>
<div class="card__panel frame" data-visual data-ui>
<div class="card__panel-bar"><b>Injector transport</b><span>PID handshake</span></div>
<pre><code><span class="cl">electron_inject({</span><span class="cl">  pid: 48210</span><span class="cl">})</span><span class="cl cl--gap">transport: "injector"</span><span class="cl">--allow-eval=main required for eval</span></code></pre>
</div>
</div>
<a class="card-link" href="guides/launch-or-attach.html">Inject guide ${ARROW_SVG}</a>
</article>
</div>
</div>
</section>

<section class="section band-surface" id="capabilities" aria-labelledby="cap-h">
<div class="wrap">
<div class="sec-head">
<h2 id="cap-h">Stagewright assertions, CLI, and security</h2>
<p>Five runtime dependencies, zero native deps, explicit evaluation gates, and workspace path isolation.</p>
</div>
<div class="split-grid">
<div class="split-grid__left feat-rows">
<a class="feat-row" href="guides/assert-ui-state.html">
<div class="feat-row__copy"><strong>Server-side assertions and spec export</strong><span>Poll UI state and export Playwright tests.</span></div>
<span class="feat-row__tag">Guide ${ARROW_SVG}</span>
</a>
<a class="feat-row" href="guides/cli-driver.html">
<div class="feat-row__copy"><strong>Stagewright CLI driver</strong><span>Run call and exec flows from CI shells.</span></div>
<span class="feat-row__tag">Guide ${ARROW_SVG}</span>
</a>
<a class="feat-row" href="guides/security-model.html">
<div class="feat-row__copy"><strong>Explicit eval and app-root policy</strong><span>Gate eval flags and isolate file paths.</span></div>
<span class="feat-row__tag">Policy ${ARROW_SVG}</span>
</a>
<a class="feat-row" href="guides/plugins.html">
<div class="feat-row__copy"><strong>Load, configure, and diagnose plugins</strong><span>Enable trace, a11y, visual, IPC, or clock.</span></div>
<span class="feat-row__tag">Plugins ${ARROW_SVG}</span>
</a>
</div>
<div class="split-grid__right">
<div class="app-window frame" data-visual data-ui aria-label="Stagewright policy and exported test configuration">
<div class="app-window__bar">
<span class="app-window__dots" aria-hidden="true"><i></i><i></i><i></i></span>
<span>stagewright-policy.sh</span>
<span class="app-window__status">5 runtime deps</span>
</div>
<pre class="app-window__snap"><code><span class="cl">npx -y --prefix ~/ \</span><span class="cl">  --package @electron-stagewright/core@0.11.0 \</span><span class="cl">  --package @electron-stagewright/plugin-trace@0.6.0 \</span><span class="cl">  --package playwright@1.63.0 \</span><span class="cl">  --package electron@42.11.10 \</span><span class="cl">  electron-stagewright --plugin trace \</span><span class="cl">  --app-root ./desktop-app</span><span class="cl cl--gap">electron-stagewright-replay flow.replay.json \</span><span class="cl">  --emit-playwright tests/flow.spec.ts</span></code></pre>
<div class="app-window__foot">
<span>--allow-eval disabled by default</span>
<span>10 opt-in plugins</span>
</div>
</div>
</div>
</div>
</div>
</section>

<section class="section band-contrast" id="mission" aria-labelledby="moment-h">
<div class="wrap">
<div class="sec-head">
<h2 id="moment-h">Electron Stagewright verification loop</h2>
<p>Agentic UX testing inspects real accessibility trees, verifies UI state on the server, and returns bounded diagnostic evidence.</p>
</div>
<div class="workflow-board frame" data-visual data-ui aria-label="Stagewright verification workflow">
<div class="workflow-board__bar"><strong>Electron Stagewright session lifecycle</strong><span>Inspect · Assert · Evidence</span></div>
<div class="workflow-cols">
<div class="workflow-step">
<span class="workflow-step__k">Step 01</span>
<strong>Inspect accessibility refs</strong>
<p>Request compact text mode and incremental deltas with <code>since: "last"</code>.</p>
<pre><code><span class="cl">electron_snapshot({ format: "text", since: "last" })</span><span class="cl">~ [1] textbox "Email" focused</span><span class="cl">+ [4] button  "Verify build"</span></code></pre>
</div>
<div class="workflow-step">
<span class="workflow-step__k">Step 02</span>
<strong>Assert UI state on server</strong>
<p>Poll expected text, visibility state, and element counts without manual sleep loops.</p>
<pre><code><span class="cl">electron_expect_text({ selector: "h1", contains: "Ready" })</span><span class="cl">-> { "ok": true, "matched": true }</span></code></pre>
</div>
<div class="workflow-step">
<span class="workflow-step__k">Step 03</span>
<strong>Capture diagnostic evidence</strong>
<p>Record traces, console logs, and promote verified runs into Playwright specs.</p>
<pre><code><span class="cl">trace_stop({})</span><span class="cl">-> artifacts/trace.jsonl</span><span class="cl">-> trace_promote -> Playwright spec</span></code></pre>
</div>
</div>
</div>
</div>
</section>

<section class="section" id="docs" aria-labelledby="docs-h">
<div class="wrap">
<div class="sec-head">
<h2 id="docs-h">Electron Stagewright quickstart and docs</h2>
<p>Configure your MCP client with pinned versions and browse tutorials, guides, tool references, and ADRs.</p>
</div>
<div class="split-grid split-grid--even">
<div class="split-grid__left docs-grid">
<div class="docs-group">
<p class="docs-label">Stagewright tutorials</p>
<ul class="docs-list">
<li><a href="guides/getting-started.html">Getting started ${ARROW_SVG}</a></li>
<li><a href="guides/concepts.html">Concepts ${ARROW_SVG}</a></li>
<li><a href="guides/choosing-an-electron-mcp-server.html">Choose an Electron MCP server ${ARROW_SVG}</a></li>
<li><a href="guides/compatibility.html">Compatibility ${ARROW_SVG}</a></li>
</ul>
</div>
<div class="docs-group">
<p class="docs-label">Stagewright reference</p>
<ul class="docs-list">
<li><a href="tool-reference.html">Tool reference ${ARROW_SVG}</a></li>
<li><a href="guides/verify-desktop-change.html">Verify a desktop change ${ARROW_SVG}</a></li>
<li><a href="guides/capture-diagnostics.html">Capture diagnostics ${ARROW_SVG}</a></li>
<li><a href="adr/index.html">Architecture decisions ${ARROW_SVG}</a></li>
</ul>
</div>
</div>
<div class="split-grid__right quick-box">
<div class="app-window frame" data-visual data-ui>
<div class="app-window__bar"><strong>mcp-client-setup.sh</strong><button class="copy-btn" type="button" data-copy-target="install-cmd" aria-label="Copy quickstart commands">Copy</button><span class="sr-only" id="copy-status" role="status" aria-live="polite"></span></div>
<pre><code id="install-cmd"><span class="cl">pnpm add -D -E @electron-stagewright/core@0.11.0 \</span><span class="cl">  playwright@1.63.0 electron@42.11.10</span><span class="cl cl--gap">pnpm exec electron-stagewright init \</span><span class="cl">  --client claude-code \</span><span class="cl">  --app-root "$PWD" --write</span><span class="cl cl--gap">pnpm exec electron-stagewright doctor --json</span></code></pre>
<div class="app-window__foot">
<span>ESM only · Node 26+</span>
<span>MIT licensed</span>
</div>
</div>
<a class="card-link" href="guides/connect-your-mcp-client.html">Connect your MCP client ${ARROW_SVG}</a>
</div>
</div>
</div>
</section>`
}

function renderTemplate(
  title: string,
  bodyHtml: string,
  navHtml: string,
  outputRel: string,
): string {
  const prefix = relativePrefix(outputRel)
  const canonical = `${SITE_BASE_URL}${outputRel === 'index.html' ? '' : outputRel}`
  const isHome = outputRel === 'index.html'
  const pageTitle = isHome
    ? 'Electron Stagewright — Electron MCP server for desktop app UX'
    : `${escapeHtml(title)} — Electron Stagewright docs`
  const htmlAttrs = isHome
    ? 'lang="en" data-type="software" data-radius="sharp" data-buttons="arrow"'
    : 'lang="en"'
  const softwareMetas = isHome
    ? `\n<meta name="site-kind" content="software">\n<meta name="page-type" content="software">`
    : ''
  const mainMarkup = isHome
    ? `<main id="top">${renderHomePage()}</main>
<footer class="closing" aria-labelledby="close-h">
<div class="wrap closing__inner">
<div class="closing__top">
<div class="closing__cta">
<h2 class="closing__head" id="close-h">Inspect live Electron UI and collect replayable proof.</h2>
<p class="closing__sub">Start with the packaged demo application or generate your client configuration in one command.</p>
</div>
<div class="closing__action"><a class="btn btn--primary" href="guides/demo.html">Try the demo</a></div>
</div>
<div class="footer__panel frame" data-visual data-ui>
<div class="footer__cols">
<div class="footer__brand">
<span class="footer__brand-row">${renderBrandMark()}<span>Electron Stagewright</span></span>
<p>Open-source Electron automation for AI coding agents. MIT licensed, five runtime dependencies.</p>
<p>© 2026 Electron Stagewright</p>
</div>
<div class="footer__col">
<h3>Learn</h3>
<ul>
<li><a href="guides/getting-started.html">Getting started</a></li>
<li><a href="guides/demo.html">Try the packaged demo</a></li>
<li><a href="guides/concepts.html">Concepts</a></li>
<li><a href="guides/compatibility.html">Compatibility</a></li>
</ul>
</div>
<div class="footer__col">
<h3>Reference</h3>
<ul>
<li><a href="tool-reference.html">Tool reference</a></li>
<li><a href="guides/cli-driver.html">CLI driver</a></li>
<li><a href="guides/plugins.html">Plugins</a></li>
<li><a href="adr/index.html">ADRs</a></li>
</ul>
</div>
<div class="footer__col footer__col--wide">
<h3>Project</h3>
<ul>
<li><a href="guides/security-model.html">Security model</a></li>
<li><a href="guides/choosing-an-electron-mcp-server.html">Choosing a server</a></li>
<li><a href="governance.html">Governance</a></li>
<li><a href="llms.txt">llms.txt</a></li>
<li><a href="https://www.npmjs.com/package/@electron-stagewright/core">npm package</a></li>
<li><a href="https://github.com/electron-stagewright/electron-stagewright">GitHub</a></li>
</ul>
</div>
</div>
</div>
</div>
</footer>`
    : `<div class="layout">
<nav class="sidebar" id="sidebar" aria-label="Documentation">
<button class="sidebar-toggle" type="button" aria-expanded="false" aria-controls="doc-nav-panel">Documentation menu <svg class="chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
<div class="sidebar-panel" id="doc-nav-panel">${navHtml}</div>
</nav>
<main class="content" id="top">${bodyHtml}</main>
</div>
<footer class="doc-footer">
<div class="doc-footer-inner">
<span>© 2026 Electron Stagewright · Independent open-source tooling</span>
<nav aria-label="Footer links">
<a href="https://github.com/electron-stagewright/electron-stagewright/blob/main/LICENSE">MIT license</a>
<a href="${prefix}security.html">Security</a>
<a href="${prefix}governance.html">Governance</a>
<a href="${prefix}llms.txt">llms.txt</a>
</nav>
</div>
</footer>`

  return `<!doctype html>
<html ${htmlAttrs}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">${softwareMetas}
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f8f5ed">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#12110e">
<meta name="description" content="${SITE_DESCRIPTION}">
<link rel="canonical" href="${canonical}">
<link rel="icon" href="${prefix}favicon.svg" type="image/svg+xml">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Electron Stagewright">
<meta property="og:title" content="${pageTitle}">
<meta property="og:description" content="${SITE_DESCRIPTION}">
<meta property="og:url" content="${canonical}">
<meta property="og:image" content="${SOCIAL_CARD_URL}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${pageTitle}">
<meta name="twitter:description" content="${SITE_DESCRIPTION}">
<meta name="twitter:image" content="${SOCIAL_CARD_URL}">
<title>${pageTitle}</title>
<style>${CSS}</style>
<script>document.documentElement.classList.add('js','m-enter');setTimeout(function(){document.documentElement.classList.add('m-enter-done')},400)</script>
</head>
<body class="${isHome ? 'page-home' : 'page-doc'}">
${renderHeader(prefix, outputRel)}
${mainMarkup}
<script>
(function(){
  var nav=document.querySelector('.nav'),toggle=document.querySelector('.nav__toggle'),sheet=document.getElementById('mobile-nav');
  if(nav&&toggle&&sheet){
    var bgNodes=Array.prototype.slice.call(document.querySelectorAll('main, footer, .layout'));
    function setOpen(open){
      nav.classList.toggle('is-open',open);
      document.documentElement.classList.toggle('nav-locked',open);
      document.body.classList.toggle('nav-locked',open);
      toggle.setAttribute('aria-expanded',open?'true':'false');
      bgNodes.forEach(function(n){n.inert=open});
    }
    toggle.addEventListener('click',function(){
      var next=!nav.classList.contains('is-open');
      setOpen(next);
      if(next){var firstLink=sheet.querySelector('a[href]');if(firstLink)firstLink.focus()}
    });
    sheet.addEventListener('click',function(e){if(e.target.closest&&e.target.closest('a[href]'))setOpen(false)});
    document.addEventListener('keydown',function(e){
      if(e.key==='Escape'&&nav.classList.contains('is-open')){setOpen(false);toggle.focus();return}
      if(e.key==='Escape'&&nav.contains(document.activeElement)){
        var drop=document.activeElement.closest&&document.activeElement.closest('.nav__item');
        if(drop&&drop.querySelector('.nav__menu')){
          drop.classList.add('is-suppressed');
          var trigger=drop.querySelector('.nav__link');
          if(trigger)trigger.focus();
          drop.addEventListener('pointerleave',function clr(){drop.classList.remove('is-suppressed');drop.removeEventListener('pointerleave',clr)});
          drop.addEventListener('focusout',function fclr(fe){if(!drop.contains(fe.relatedTarget)){drop.classList.remove('is-suppressed');drop.removeEventListener('focusout',fclr)}});
        }
      }
    });
    window.matchMedia('(min-width:1024px)').addEventListener('change',function(e){if(e.matches)setOpen(false)});
  }
  var sToggle=document.querySelector('.sidebar-toggle'),sPanel=document.getElementById('doc-nav-panel');
  if(sToggle&&sPanel){
    var mq=window.matchMedia('(max-width:1023px)');
    function syncSidebar(isMobile){
      if(isMobile){
        sPanel.hidden=sToggle.getAttribute('aria-expanded')!=='true';
      }else{
        sPanel.hidden=false;
      }
    }
    syncSidebar(mq.matches);
    mq.addEventListener('change',function(e){syncSidebar(e.matches)});
    sToggle.addEventListener('click',function(){
      var next=sToggle.getAttribute('aria-expanded')!=='true';
      sToggle.setAttribute('aria-expanded',next?'true':'false');
      sPanel.hidden=!next;
    });
  }
  document.querySelectorAll('[role="tablist"]').forEach(function(list){
    var tabs=Array.prototype.slice.call(list.querySelectorAll('[role="tab"]'));
    function select(tab,moveFocus){
      tabs.forEach(function(t){
        var on=t===tab;
        t.setAttribute('aria-selected',on?'true':'false');
        t.tabIndex=on?0:-1;
        var panel=document.getElementById(t.getAttribute('aria-controls')||'');
        if(panel)panel.hidden=!on;
      });
      if(moveFocus)tab.focus();
    }
    tabs.forEach(function(t,i){
      t.addEventListener('click',function(){select(t,false)});
      t.addEventListener('keydown',function(e){
        var step=e.key==='ArrowRight'||e.key==='ArrowDown'?1:e.key==='ArrowLeft'||e.key==='ArrowUp'?-1:0;
        if(e.key==='Home'){e.preventDefault();select(tabs[0],true);return}
        if(e.key==='End'){e.preventDefault();select(tabs[tabs.length-1],true);return}
        if(!step)return;
        e.preventDefault();
        select(tabs[(i+step+tabs.length)%tabs.length],true);
      });
    });
  });
  var copyBtn=document.querySelector('[data-copy-target]');
  if(copyBtn){
    var statusEl=document.getElementById('copy-status');
    function announceCopied(){
      copyBtn.textContent='Copied';
      if(statusEl)statusEl.textContent='Copied commands to clipboard';
      setTimeout(function(){copyBtn.textContent='Copy';if(statusEl)statusEl.textContent=''},1800);
    }
    copyBtn.addEventListener('click',function(){
      var src=document.getElementById(copyBtn.getAttribute('data-copy-target')||'');
      if(!src)return;
      var lines=src.querySelectorAll('.cl');
      var txt=lines.length?Array.prototype.map.call(lines,function(l){return l.textContent||''}).join('\\n'):(src.textContent||'');
      if(navigator.clipboard&&navigator.clipboard.writeText){
        navigator.clipboard.writeText(txt).then(announceCopied).catch(function(){});
      }else{
        var ta=document.createElement('textarea');ta.value=txt;ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.opacity='0';
        document.body.appendChild(ta);ta.select();
        try{if(document.execCommand('copy'))announceCopied()}catch(err){}
        document.body.removeChild(ta);
      }
    });
  }
  document.documentElement.classList.add('m-enter-done');
  var hero=document.querySelector('.hero[data-enter]');
  if(hero)hero.classList.add('is-entered');
  document.documentElement.setAttribute('data-ready','1');
})();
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
  // Render every page to memory first. Only touch the output directory once the whole link graph is
  // known to be intact, so a broken build throws WITHOUT leaving a partial or stale-broken site.
  const repoFileCanLink = (rel: string): boolean => canLinkAsGitHubBlob(repoRoot, rel)
  const outputs: Array<{ outPath: string; document: string }> = []
  const allBroken: string[] = []
  for (const page of pages) {
    const markdown = markdownBySource.get(page.sourceRel) ?? ''
    const marked = createMarkdownRenderer()
    const rendered = await marked.parse(markdown)
    const { html, broken } = rewriteLinks(
      rendered,
      page.sourceRel,
      page.outputRel,
      linkMap,
      repoFileCanLink,
    )
    allBroken.push(...broken)
    const document = renderTemplate(
      page.title,
      html,
      renderNav(page.outputRel, adrPages, projectPages),
      page.outputRel,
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

/** A minimal `sitemap.xml` listing every rendered page against {@link SITE_BASE_URL}. */
function renderSitemap(pages: readonly DocPage[]): string {
  const urls = pages.map((p) => `  <url><loc>${SITE_BASE_URL}${p.outputRel}</loc></url>`).join('\n')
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
