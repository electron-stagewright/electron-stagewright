/**
 * Unit tests for `electron_navigate` and `resolveNavigationTarget`:
 * same-origin / custom-protocol URL & path resolution, blocked scheme / cross-origin guards,
 * history back/forward, full-document vs same-document SPA transitions, waitForSelector, and
 * no-eval execution.
 */

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vite-plus/test'

import type { ErrorResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { walkAccessibilityTree } from '../src/snapshot/index.js'
import { navigateTool, resolveNavigationTarget } from '../src/tools/lifecycle/navigate.js'
import { assertSafeNavigationUrl } from '../src/transports/navigation.js'
import type {
  NavigateRequest,
  NavigateResult,
  TransportCapabilities,
  TransportId,
  WindowDescriptor,
  WindowRef,
} from '../src/transports/index.js'
import { fullCapabilities } from '../../testkit/src/capabilities.js'
import { FakeSession, FakeTransport, type FakeEvaluate } from './helpers/fake-transport.js'

const MAIN: WindowDescriptor = {
  id: 'w1',
  index: 0,
  title: 'Main',
  url: 'http://localhost:3000/company?tab=general',
  visible: true,
  focused: true,
}
const SETTINGS: WindowDescriptor = {
  id: 'w2',
  index: 1,
  title: 'Settings',
  url: 'http://localhost:3000/settings',
  visible: true,
  focused: false,
}

interface NavRendererState {
  currentUrl?: string
  nextUrl?: string
  /** True for full document swap (mark cleared); false for same-document SPA/hash change. */
  sameDocument?: boolean
  oldDocumentChecks?: number
  navigatingFirst?: boolean
  ready?: boolean
  selector?: unknown
}

function navRenderer(state: NavRendererState = {}): { evaluate: FakeEvaluate; bodies: string[] } {
  const bodies: string[] = []
  let url = state.currentUrl ?? 'http://localhost:3000/company?tab=general'
  const nextUrl = state.nextUrl ?? 'http://localhost:3000/day-close'
  let oldChecks = state.oldDocumentChecks ?? 1
  let navigating = state.navigatingFirst === true
  let markSet = false

  const evaluate: FakeEvaluate = async (_target, body) => {
    if (body.includes('Object.defineProperty(globalThis, "__stagewrightNavMark"')) {
      bodies.push('mark')
      markSet = true
      return url
    }
    if (body.includes('delete globalThis.__stagewrightNavMark')) {
      bodies.push('clear-mark')
      return true
    }
    if (body.includes('__stagewrightNavMark === arg.mark')) {
      bodies.push('state')
      if (navigating) {
        navigating = false
        throw new Error(
          'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
        )
      }
      if (oldChecks > 0) {
        oldChecks -= 1
        return { sameDoc: true, url }
      }
      url = nextUrl
      return { sameDoc: state.sameDocument === true, url }
    }
    if (body.includes('hasMeaningfulText')) {
      bodies.push('ready')
      return { ready: state.ready ?? true }
    }
    if (body === 'return location.href') {
      bodies.push(markSet ? 'url-after' : 'url-before')
      return url
    }
    bodies.push('selector')
    return state.selector ?? { satisfied: true }
  }
  return { evaluate, bodies }
}

function setup(
  evaluate: FakeEvaluate,
  opts: {
    capabilities?: TransportCapabilities
    transport?: TransportId
    now?: () => number
    navigateResult?:
      | NavigateResult
      | ((request: NavigateRequest, target: WindowRef) => NavigateResult | Promise<NavigateResult>)
    windows?: readonly WindowDescriptor[]
  } = {},
) {
  const sessions = new SessionManager()
  const snapshots = new SnapshotStore()
  const transportId = opts.transport ?? 'playwright-electron'
  const session = new FakeSession({
    id: 'sess',
    transport: transportId,
    evaluate,
    windows: opts.windows ?? [MAIN, SETTINGS],
  })
  if (opts.navigateResult !== undefined) {
    session.navigateResult = opts.navigateResult
  }
  sessions.register(
    new FakeTransport({
      id: transportId,
      ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
    }),
    session,
  )
  const dispatcher = new Dispatcher({
    sessions,
    snapshots,
    allowEval: false,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  })
  dispatcher.register(navigateTool)
  return { dispatcher, session, snapshots }
}

describe('resolveNavigationTarget', () => {
  it('resolves relative paths, queries, and hashes against the current origin', () => {
    const base = 'http://localhost:3000/company?tab=general'
    expect(resolveNavigationTarget(base, { path: '/day-close' })).toEqual({
      ok: true,
      url: 'http://localhost:3000/day-close',
    })
    expect(resolveNavigationTarget(base, { path: '?tab=payments' })).toEqual({
      ok: true,
      url: 'http://localhost:3000/company?tab=payments',
    })
    expect(resolveNavigationTarget(base, { path: '#summary' })).toEqual({
      ok: true,
      url: 'http://localhost:3000/company?tab=general#summary',
    })
  })

  it('allows same-origin http(s), matching custom protocols, and file-to-file URLs', () => {
    expect(
      resolveNavigationTarget('http://localhost:3000/a', { url: 'http://localhost:3000/b?x=1' }),
    ).toEqual({ ok: true, url: 'http://localhost:3000/b?x=1' })

    expect(
      resolveNavigationTarget('app://main/index.html', { url: 'app://main/settings.html' }),
    ).toEqual({ ok: true, url: 'app://main/settings.html' })

    expect(resolveNavigationTarget('app://main/index.html', { path: '/day-close' })).toEqual({
      ok: true,
      url: 'app://main/day-close',
    })

    expect(
      resolveNavigationTarget('file:///app/index.html', { url: 'file:///app/other.html' }),
    ).toEqual({ ok: true, url: 'file:///app/other.html' })
  })

  it('blocks untrusted schemes and cross-origin transitions', () => {
    const base = 'http://localhost:3000/home'
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'blob:http://localhost:3000/123',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'https://evil.example/phish',
      'http://localhost:4000/other-port',
    ]) {
      expect(resolveNavigationTarget(base, { url }), url).toMatchObject({ ok: false })
    }
    expect(
      resolveNavigationTarget('app://main/index.html', { url: 'app://other/index.html' }),
    ).toMatchObject({ ok: false })
    expect(resolveNavigationTarget(base, { path: '//evil.example/x' })).toMatchObject({ ok: false })
    expect(resolveNavigationTarget(base, { path: 'https://evil.example/x' })).toMatchObject({
      ok: false,
    })
    expect(resolveNavigationTarget('about:blank', { path: '/login' })).toMatchObject({ ok: false })
    expect(resolveNavigationTarget('about:blank', { url: 'https://evil.example/x' })).toMatchObject(
      { ok: false },
    )
    expect(resolveNavigationTarget('about:blank', { url: 'http://localhost:3000/login' })).toEqual({
      ok: true,
      url: 'http://localhost:3000/login',
    })
  })

  it('hardens against empty currentUrl, remote file hosts, privileged schemes, and path bypasses', () => {
    // Missing or unparsable currentUrl must fail closed rather than falling into about:blank rules.
    expect(resolveNavigationTarget('', { url: 'http://localhost:3000/login' })).toMatchObject({
      ok: false,
    })
    expect(resolveNavigationTarget('', { url: 'file:///etc/passwd' })).toMatchObject({ ok: false })
    expect(resolveNavigationTarget('not-a-url', { url: 'http://localhost:3000/' })).toMatchObject({
      ok: false,
    })

    // Remote file:// hosts (UNC/SMB) are blocked from both file: pages and about:blank.
    expect(
      resolveNavigationTarget('file:///app/index.html', {
        url: 'file://attacker.example/share/payload.html',
      }),
    ).toMatchObject({ ok: false })
    expect(
      resolveNavigationTarget('about:blank', { url: 'file://attacker.example/share/payload.html' }),
    ).toMatchObject({ ok: false })
    expect(
      resolveNavigationTarget('file:///app/index.html', { url: 'file://localhost/app/next.html' }),
    ).toEqual({ ok: true, url: 'file:///app/next.html' })

    // Privileged / bypass schemes from about:blank are rejected.
    for (const url of [
      'view-source:https://evil.example/',
      'chrome://settings',
      'chrome-untrusted://media-app',
      'chrome-extension://abcdef/popup.html',
      'devtools://devtools/bundled/inspector.html',
      'filesystem:http://localhost:3000/temporary/a',
      'ftp://evil.example/a',
      'ws://localhost:3000/',
      'wss://localhost:3000/',
      'about:srcdoc',
    ]) {
      expect(resolveNavigationTarget('about:blank', { url }), url).toMatchObject({ ok: false })
    }

    // Recovery from chrome-error:// allows loopback / app schemes, blocks remote and local file:.
    expect(
      resolveNavigationTarget('chrome-error://chromewebdata/', {
        url: 'http://localhost:5173/home',
      }),
    ).toEqual({ ok: true, url: 'http://localhost:5173/home' })
    expect(
      resolveNavigationTarget('chrome-error://chromewebdata/', { url: 'https://evil.example/' }),
    ).toMatchObject({ ok: false })

    // Leading spaces, mixed slashes, backslashes, and control chars cannot bypass the path guard.
    for (const path of [
      ' https://localhost:3000/x',
      ' //evil.example/x',
      '/\\attacker.example/share/x.html',
      '\\/attacker.example/share/x.html',
      '\\attacker.example\\share',
      '\t/foo',
      '/a\nb',
      '   ',
    ]) {
      expect(resolveNavigationTarget('file:///app/index.html', { path }), path).toMatchObject({
        ok: false,
      })
      expect(resolveNavigationTarget('http://localhost:3000/home', { path }), path).toMatchObject({
        ok: false,
      })
    }
  })

  it('confines file: navigation to the directory of the current file: document', () => {
    const base = 'file:///app/index.html'
    for (const input of [
      { url: 'file:///app/other.html' },
      { url: 'file:///app/pages/settings.html' },
      { url: 'file:///app/' },
      { path: 'pages/settings.html' },
      { path: './other.html' },
      { path: '#/settings' },
      { path: '?tab=1' },
    ]) {
      expect(resolveNavigationTarget(base, input), JSON.stringify(input)).toMatchObject({
        ok: true,
      })
    }

    for (const input of [
      { url: 'file:///home/user/.ssh/id_ed25519' },
      { url: 'file:///etc/passwd' },
      { url: 'file:///app-secrets/key.pem' },
      { url: 'file://localhost/etc/passwd' },
      { path: '/etc/passwd' },
      { path: '/home/user/.ssh/config' },
      { path: '../home/user/.ssh/config' },
      { path: '../../../../etc/passwd' },
      // Dot segments, encoded separators, NUL, and malformed escapes cannot climb out.
      { url: 'file:///app/%2e%2e/etc/passwd' },
      { url: 'file:///app/.%2E/etc/passwd' },
      { url: 'file:///app/..%2F..%2Fetc/passwd' },
      { url: 'file:///app/..%2f..%2fetc/passwd' },
      { url: 'file:///app/..%5C..%5Cetc%5Cpasswd' },
      { url: 'file:///app\\..\\etc\\passwd' },
      { url: 'file:///app/x%00.html' },
      { url: 'file:///app/bad%E0%A4%A.html' },
      { path: '%2e%2e/etc/passwd' },
      { path: '..%2Fetc%2Fpasswd' },
    ]) {
      expect(resolveNavigationTarget(base, input), JSON.stringify(input)).toMatchObject({
        ok: false,
      })
    }
    expect(resolveNavigationTarget(base, { url: 'file:///etc/passwd' })).toMatchObject({
      ok: false,
      message: expect.stringContaining("outside the current document's directory (file:///app/)"),
    })

    // A nested page is scoped to its own directory: climbing to a parent directory is refused.
    expect(resolveNavigationTarget('file:///app/pages/a.html', { path: 'b.html' })).toEqual({
      ok: true,
      url: 'file:///app/pages/b.html',
    })
    expect(
      resolveNavigationTarget('file:///app/pages/a.html', { path: '../index.html' }),
    ).toMatchObject({ ok: false })

    // Windows drive paths follow the same rule.
    expect(
      resolveNavigationTarget('file:///C:/app/index.html', { url: 'file:///C:/app/b.html' }),
    ).toEqual({ ok: true, url: 'file:///C:/app/b.html' })
    expect(
      resolveNavigationTarget('file:///C:/app/index.html', {
        url: 'file:///C:/Users/me/.ssh/id_rsa',
      }),
    ).toMatchObject({ ok: false })
    expect(
      resolveNavigationTarget('file:///C:/app/index.html', { path: '/C:/Windows/win.ini' }),
    ).toMatchObject({ ok: false })

    // A document at a filesystem or drive root never opens the whole disk.
    expect(
      resolveNavigationTarget('file:///index.html', { url: 'file:///etc/passwd' }),
    ).toMatchObject({ ok: false })
    expect(
      resolveNavigationTarget('file:///C:/index.html', { url: 'file:///C:/Windows/win.ini' }),
    ).toMatchObject({ ok: false })
  })

  it('keeps query and hash navigation on the current file: document when it grants no scope', () => {
    for (const current of [
      'file:///index.html',
      'file:///C:/index.html',
      'file:///opt/app%2Fv2/index.html',
      'file:///opt/100%%20app/index.html',
    ]) {
      for (const suffix of ['#/settings', '?tab=1']) {
        const expected = { ok: true, url: `${current}${suffix}` }
        expect(resolveNavigationTarget(current, { path: suffix })).toEqual(expected)
        expect(resolveNavigationTarget(current, { url: `${current}${suffix}` })).toEqual(expected)
      }
      expect(resolveNavigationTarget(current, { path: 'other.html' }), current).toMatchObject({
        ok: false,
      })
    }
  })

  it('grants no file: scope to a root spelled with repeated slashes', () => {
    for (const [current, url] of [
      ['file:////index.html', 'file:////etc/passwd'],
      ['file:///C://index.html', 'file:///C://Windows/win.ini'],
    ] as const) {
      expect(resolveNavigationTarget(current, { url }), current).toMatchObject({ ok: false })
    }
  })

  it('refuses local file: targets from about:blank and Chromium error pages', () => {
    for (const current of ['about:blank', 'chrome-error://chromewebdata/']) {
      for (const url of [
        'file:///etc/passwd',
        'file:///home/user/.ssh/id_ed25519',
        'file:///app/index.html',
      ]) {
        expect(resolveNavigationTarget(current, { url }), `${current} -> ${url}`).toMatchObject({
          ok: false,
          message: expect.stringContaining('to local file'),
        })
      }
    }
    expect(
      resolveNavigationTarget('chrome-error://chromewebdata/', { url: 'file:///app/index.html' }),
    ).toMatchObject({ message: expect.stringContaining('action "back"') })
  })

  it('enforces transport-level URL safety in assertSafeNavigationUrl', () => {
    expect(assertSafeNavigationUrl('http://localhost:3000/app')).toBe('http://localhost:3000/app')
    expect(assertSafeNavigationUrl('file:///app/index.html')).toBe('file:///app/index.html')
    expect(assertSafeNavigationUrl('app://main/index.html')).toBe('app://main/index.html')
    for (const bad of [
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>1</script>',
      'view-source:https://example.com',
      'chrome://settings',
      'devtools://devtools/bundled/inspector.html',
      'file://attacker.example/share/x.html',
      ' http://localhost:3000/',
      'http://localhost:3000/\nfoo',
      '',
    ]) {
      expect(() => assertSafeNavigationUrl(bad), bad).toThrow()
    }
  })
})

describe('electron_navigate', () => {
  it('navigates via path without --allow-eval=renderer and clears refs on document swap', async () => {
    const page = navRenderer({
      currentUrl: 'http://localhost:3000/company?tab=general',
      nextUrl: 'http://localhost:3000/day-close',
      sameDocument: false,
      oldDocumentChecks: 1,
    })
    const { dispatcher, session, snapshots } = setup(page.evaluate)
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<button>Old</button>').window.document))

    const res = await dispatcher.dispatch('electron_navigate', { path: '/day-close' })
    expect(res).toMatchObject({
      ok: true,
      navigated: true,
      renderer_ready: true,
      previous_url: 'http://localhost:3000/company?tab=general',
      url: 'http://localhost:3000/day-close',
    })
    expect(session.navigateCalls).toEqual([
      {
        target: { kind: 'id', id: 'w1' },
        request: { action: 'goto', url: 'http://localhost:3000/day-close' },
      },
    ])
    expect(snapshots.get('sess')).toBeUndefined()
  })

  it('keeps stored refs on same-document SPA or hash transitions', async () => {
    const page = navRenderer({
      currentUrl: 'http://localhost:3000/company?tab=controls',
      nextUrl: 'http://localhost:3000/company?tab=payments',
      sameDocument: true,
      oldDocumentChecks: 0,
    })
    const { dispatcher, snapshots } = setup(page.evaluate)
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<button>Keep</button>').window.document))

    const res = await dispatcher.dispatch('electron_navigate', { path: '?tab=payments' })
    expect(res).toMatchObject({
      ok: true,
      navigated: true,
      renderer_ready: true,
      previous_url: 'http://localhost:3000/company?tab=controls',
      url: 'http://localhost:3000/company?tab=payments',
    })
    expect(snapshots.get('sess')).toBeDefined()
  })

  it('supports history back and forward actions and handles history boundaries cleanly', async () => {
    const backPage = navRenderer({
      currentUrl: 'http://localhost:3000/day-close',
      nextUrl: 'http://localhost:3000/company',
      sameDocument: true,
      oldDocumentChecks: 0,
    })
    const { dispatcher, session } = setup(backPage.evaluate)
    const back = await dispatcher.dispatch('electron_navigate', { action: 'back' })
    expect(back).toMatchObject({
      ok: true,
      navigated: true,
      previous_url: 'http://localhost:3000/day-close',
      url: 'http://localhost:3000/company',
    })
    expect(session.navigateCalls[0]?.request).toEqual({ action: 'back' })

    const atStart = setup(navRenderer().evaluate, { navigateResult: { navigated: false } })
    const noop = await atStart.dispatcher.dispatch('electron_navigate', { action: 'forward' })
    expect(noop).toMatchObject({ ok: true, navigated: false, renderer_ready: true })
    expect(atStart.session.navigateCalls[0]?.request).toEqual({ action: 'forward' })
  })

  it('surfaces browser-rejected navigations (e.g. will-navigate) as BAD_ARGUMENT', async () => {
    const { dispatcher } = setup(navRenderer().evaluate, {
      navigateResult: { navigated: false, errorText: 'net::ERR_ABORTED' },
    })
    const res = (await dispatcher.dispatch('electron_navigate', {
      path: '/blocked',
    })) as ErrorResponse
    expect(res).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      details: { error_text: 'net::ERR_ABORTED' },
    })
  })

  it('validates mutually exclusive path/url and rejects cross-origin or dangerous URLs before navigating', async () => {
    const { dispatcher, session } = setup(navRenderer().evaluate)
    for (const bad of [
      {},
      { path: '/a', url: 'http://localhost:3000/a' },
      { action: 'back', path: '/a' },
      { action: 'forward', url: 'http://localhost:3000/a' },
      { url: 'javascript:alert(1)' },
      { url: 'file:///etc/passwd' },
      { url: 'https://evil.example/steal' },
    ]) {
      const res = (await dispatcher.dispatch('electron_navigate', bad)) as ErrorResponse
      expect(res.code, JSON.stringify(bad)).toBe('BAD_ARGUMENT')
    }
    expect(session.navigateCalls).toHaveLength(0)
  })

  it('refuses file: targets outside the current document directory before navigating', async () => {
    const fileWindow: WindowDescriptor = { ...MAIN, url: 'file:///app/index.html' }
    const { dispatcher, session } = setup(
      navRenderer({ currentUrl: 'file:///app/index.html' }).evaluate,
      { windows: [fileWindow] },
    )
    for (const bad of [
      { url: 'file:///etc/passwd' },
      { url: 'file:///home/user/.ssh/id_ed25519' },
      { path: '../home/user/.ssh/id_ed25519' },
      { path: '/etc/passwd' },
    ]) {
      const res = (await dispatcher.dispatch('electron_navigate', bad)) as ErrorResponse
      expect(res, JSON.stringify(bad)).toMatchObject({
        ok: false,
        code: 'BAD_ARGUMENT',
        details: { current_url: 'file:///app/index.html' },
      })
    }
    expect(session.navigateCalls).toHaveLength(0)

    const ok = await dispatcher.dispatch('electron_navigate', { path: 'settings.html' })
    expect(ok).toMatchObject({ ok: true })
    expect(session.navigateCalls).toEqual([
      {
        target: { kind: 'id', id: 'w1' },
        request: { action: 'goto', url: 'file:///app/settings.html' },
      },
    ])
  })

  it('waits for waitForSelector and maps timeout / invalid selector appropriately', async () => {
    const okPage = navRenderer({ oldDocumentChecks: 0, selector: { satisfied: true } })
    await expect(
      setup(okPage.evaluate).dispatcher.dispatch('electron_navigate', {
        path: '/day-close',
        waitForSelector: '#close-summary',
      }),
    ).resolves.toMatchObject({ ok: true, navigated: true })
    expect(okPage.bodies).toContain('selector')

    const missing = navRenderer({ oldDocumentChecks: 0, selector: { satisfied: false } })
    await expect(
      setup(missing.evaluate).dispatcher.dispatch('electron_navigate', {
        path: '/day-close',
        waitForSelector: '#missing',
        readyTimeoutMs: 50,
      }),
    ).resolves.toMatchObject({ ok: false, code: 'WAIT_TIMEOUT' })

    const invalid = navRenderer({
      oldDocumentChecks: 0,
      selector: { satisfied: false, invalid_selector: true, error: 'syntax' },
    })
    await expect(
      setup(invalid.evaluate).dispatcher.dispatch('electron_navigate', {
        path: '/day-close',
        waitForSelector: '[[',
      }),
    ).resolves.toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('selects windowId and refuses transports without renderer evaluation', async () => {
    const { dispatcher, session } = setup(navRenderer({ oldDocumentChecks: 0 }).evaluate)
    await expect(
      dispatcher.dispatch('electron_navigate', { path: '/settings', windowId: 'w2' }),
    ).resolves.toMatchObject({ ok: true })
    expect(session.activateWindowCalls).toEqual([{ kind: 'id', id: 'w2' }])

    const unsupported = setup(navRenderer().evaluate, {
      capabilities: { ...fullCapabilities(), supportsRendererEval: false },
    })
    await expect(
      unsupported.dispatcher.dispatch('electron_navigate', { path: '/x' }),
    ).resolves.toMatchObject({ ok: false, code: 'TRANSPORT_UNSUPPORTED' })
  })

  it('rejects malformed/blocked goto inputs before activating a window', async () => {
    const { dispatcher, session } = setup(navRenderer().evaluate)
    const res = (await dispatcher.dispatch('electron_navigate', {
      url: 'javascript:alert(1)',
      windowId: 'w2',
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(session.activateWindowCalls).toHaveLength(0)
    expect(session.navigateCalls).toHaveLength(0)
  })

  it('returns WAIT_TIMEOUT without evaluating waitForSelector on the old DOM when settle times out', async () => {
    const page = navRenderer({
      oldDocumentChecks: 100,
      selector: { satisfied: true },
    })
    const { dispatcher, snapshots } = setup(page.evaluate)
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<main>Old</main>').window.document))

    const res = (await dispatcher.dispatch('electron_navigate', {
      path: '/slow',
      waitForSelector: 'main',
      readyTimeoutMs: 10,
    })) as ErrorResponse
    expect(res).toMatchObject({
      ok: false,
      code: 'WAIT_TIMEOUT',
      details: { renderer_ready: false, navigating: true },
    })
    expect(page.bodies).not.toContain('selector')
    // Refs must be cleared whenever navigation did not positively confirm a same-document swap.
    expect(snapshots.get('sess')).toBeUndefined()
  })

  it('clears stored refs when a full-document navigation tears down the context and times out', async () => {
    const evaluate: FakeEvaluate = async (_target, body) => {
      if (body.includes('__stagewrightNavMark"')) return 'http://localhost:3000/start'
      if (body.includes('__stagewrightNavMark === arg.mark')) {
        throw new Error(
          'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
        )
      }
      return { ready: false }
    }
    const { dispatcher, snapshots } = setup(evaluate)
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<button>Old</button>').window.document))

    const res = await dispatcher.dispatch('electron_navigate', {
      path: '/slow-doc',
      readyTimeoutMs: 10,
    })
    expect(res).toMatchObject({ ok: true, navigated: true, renderer_ready: false })
    expect(snapshots.get('sess')).toBeUndefined()
  })

  it('returns WAIT_TIMEOUT if the renderer stays mid-navigation before marking', async () => {
    const evaluate: FakeEvaluate = async () => {
      throw new Error(
        'page.evaluate: Execution context was destroyed, most likely because of a navigation.',
      )
    }
    const { dispatcher } = setup(evaluate)
    const res = (await dispatcher.dispatch('electron_navigate', {
      path: '/next',
      readyTimeoutMs: 10,
    })) as ErrorResponse
    expect(res).toMatchObject({
      ok: false,
      code: 'WAIT_TIMEOUT',
      details: { renderer_ready: false, navigating: true },
    })
  })

  it('probes renderer readiness on history boundary no-op instead of hardcoding true', async () => {
    const notReady = setup(navRenderer({ ready: false }).evaluate, {
      navigateResult: { navigated: false },
    })
    const res = await notReady.dispatcher.dispatch('electron_navigate', {
      action: 'back',
      readyTimeoutMs: 10,
    })
    expect(res).toMatchObject({ ok: true, navigated: false, renderer_ready: false })
  })

  it('returns NAVIGATION_PREVENTED and preserves snapshots on goto net::ERR_ABORTED with beforeunload (even delayed with readyTimeoutMs: 0)', async () => {
    const page = navRenderer({ oldDocumentChecks: 100 })
    const { dispatcher, session, snapshots } = setup(page.evaluate)
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<button>Stay</button>').window.document))
    session.navigateResult = () => {
      setTimeout(() => {
        session.pushDialogEvent({
          type: 'beforeunload',
          message: 'Unsaved work',
          action: 'dismiss',
          timestamp: Date.now(),
          windowId: 'w1',
        })
      }, 20)
      return { navigated: false, errorText: 'net::ERR_ABORTED' }
    }

    const res = await dispatcher.dispatch('electron_navigate', {
      path: '/next',
      readyTimeoutMs: 0,
    })
    expect(res).toMatchObject({
      ok: false,
      code: 'NAVIGATION_PREVENTED',
      retryable: false,
      http: 409,
    })
    expect(snapshots.get('sess')).toBeDefined()
    expect(page.bodies).toContain('clear-mark')
  })

  it('keeps BAD_ARGUMENT and clears snapshots for non-beforeunload net::ERR_ABORTED', async () => {
    const page = navRenderer({ oldDocumentChecks: 100 })
    const { dispatcher, snapshots } = setup(page.evaluate, {
      navigateResult: { navigated: false, errorText: 'net::ERR_ABORTED' },
    })
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<button>Old</button>').window.document))

    const res = await dispatcher.dispatch('electron_navigate', {
      path: '/download',
      readyTimeoutMs: 50,
    })
    expect(res).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(snapshots.get('sess')).toBeUndefined()
  })

  it('returns NAVIGATION_PREVENTED before waitForSelector on blocked back/forward and preserves snapshots', async () => {
    const page = navRenderer({ oldDocumentChecks: 100, selector: { satisfied: true } })
    const { dispatcher, session, snapshots } = setup(page.evaluate)
    snapshots.set('sess', walkAccessibilityTree(new JSDOM('<main>Dirty</main>').window.document))
    session.navigateResult = () => {
      session.pushDialogEvent({
        type: 'beforeunload',
        message: 'Leave?',
        action: 'dismiss',
        timestamp: Date.now(),
        windowId: 'w1',
      })
      return { navigated: true }
    }

    const res = await dispatcher.dispatch('electron_navigate', {
      action: 'back',
      waitForSelector: 'main',
      readyTimeoutMs: 200,
    })
    expect(res).toMatchObject({ ok: false, code: 'NAVIGATION_PREVENTED' })
    expect(page.bodies).not.toContain('selector')
    expect(snapshots.get('sess')).toBeDefined()
  })

  it('overrides hint and next_actions on NAVIGATION_PREVENTED for CDP transport', async () => {
    const page = navRenderer({ oldDocumentChecks: 100 })
    const { dispatcher, session } = setup(page.evaluate, { transport: 'cdp' })
    session.navigateResult = () => {
      session.pushDialogEvent({
        type: 'beforeunload',
        message: '',
        action: 'dismiss',
        timestamp: Date.now(),
        windowId: 'w1',
      })
      return { navigated: false, errorText: 'net::ERR_ABORTED' }
    }

    const res = await dispatcher.dispatch('electron_navigate', { path: '/other' })
    expect(res).toMatchObject({
      ok: false,
      code: 'NAVIGATION_PREVENTED',
      hint: expect.stringMatching(/electron_launch/i),
      next_actions: ['electron_snapshot({ format: "text" })'],
    })
  })

  it('starts the prevented-unload grace window after session.navigate returns on goto ERR_ABORTED and history navigation', async () => {
    // 1. goto net::ERR_ABORTED after 200ms inside session.navigate, dialog arrives 30ms later.
    let clockGoto = 0
    const gotoPage = navRenderer({ oldDocumentChecks: 100 })
    const gotoSetup = setup(gotoPage.evaluate, { now: () => clockGoto })
    gotoSetup.snapshots.set(
      'sess',
      walkAccessibilityTree(new JSDOM('<button>Stay</button>').window.document),
    )
    gotoSetup.session.navigateResult = () => {
      clockGoto += 200
      setTimeout(() => {
        gotoSetup.session.pushDialogEvent({
          type: 'beforeunload',
          message: 'Unsaved on goto',
          action: 'dismiss',
          timestamp: Date.now(),
          windowId: 'w1',
        })
      }, 30)
      return { navigated: false, errorText: 'net::ERR_ABORTED' }
    }
    const gotoRes = await gotoSetup.dispatcher.dispatch('electron_navigate', {
      path: '/next',
      readyTimeoutMs: 500,
    })
    expect(gotoRes).toMatchObject({ ok: false, code: 'NAVIGATION_PREVENTED' })
    expect(gotoSetup.snapshots.get('sess')).toBeDefined()

    // 2. back navigation with readyTimeoutMs: 0 after 200ms inside session.navigate, dialog arrives 30ms later.
    let clockBack = 0
    const backPage = navRenderer({ oldDocumentChecks: 100 })
    const backSetup = setup(backPage.evaluate, { now: () => clockBack })
    backSetup.snapshots.set(
      'sess',
      walkAccessibilityTree(new JSDOM('<button>Stay</button>').window.document),
    )
    backSetup.session.navigateResult = () => {
      clockBack += 200
      setTimeout(() => {
        backSetup.session.pushDialogEvent({
          type: 'beforeunload',
          message: 'Unsaved on back',
          action: 'dismiss',
          timestamp: Date.now(),
          windowId: 'w1',
        })
      }, 30)
      return { navigated: true }
    }
    const backRes = await backSetup.dispatcher.dispatch('electron_navigate', {
      action: 'back',
      readyTimeoutMs: 0,
    })
    expect(backRes).toMatchObject({ ok: false, code: 'NAVIGATION_PREVENTED' })
    expect(backSetup.snapshots.get('sess')).toBeDefined()
  })
})
