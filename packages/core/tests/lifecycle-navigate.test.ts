/**
 * Unit tests for `electron_navigate` and `resolveNavigationTarget`:
 * same-origin / custom-protocol URL & path resolution, blocked scheme / cross-origin guards,
 * history back/forward, full-document vs same-document SPA transitions, waitForSelector, and
 * no-eval execution.
 */

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import type { ErrorResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { walkAccessibilityTree } from '../src/snapshot/index.js'
import { navigateTool, resolveNavigationTarget } from '../src/tools/lifecycle/navigate.js'
import type {
  NavigateResult,
  TransportCapabilities,
  WindowDescriptor,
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
    if (body.includes('__stagewrightNavMark = arg.mark')) {
      bodies.push('mark')
      markSet = true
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
    navigateResult?: NavigateResult
    windows?: readonly WindowDescriptor[]
  } = {},
) {
  const sessions = new SessionManager()
  const snapshots = new SnapshotStore()
  const session = new FakeSession({
    id: 'sess',
    evaluate,
    windows: opts.windows ?? [MAIN, SETTINGS],
  })
  if (opts.navigateResult !== undefined) {
    session.navigateResult = opts.navigateResult
  }
  sessions.register(
    new FakeTransport(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
    session,
  )
  const dispatcher = new Dispatcher({ sessions, snapshots, allowEval: false })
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
})
