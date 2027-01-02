/**
 * Integration tests for the storage plugin (ADR-018) loaded into a real server. The session transport is
 * a FakeTransport whose FakeSession records each storage-seam call and holds a cookie/localStorage store,
 * so the plugin's orchestration — the canAccessStorage gate, the relay to the seam, the cookie filter,
 * the url-or-domain refine, and (above all) the default cookie-value redaction — is exercised without
 * launching Electron. The real BrowserContext / CDP Network path is covered by the gated real-Electron
 * smoke and the transport-session unit tests.
 */

import {
  type EvalPolicy,
  StagewrightError,
  type StagewrightServer,
  type TransportCapabilities,
} from '@electron-stagewright/core'
import { FakeSession, fullCapabilities, TestLifecycle } from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import packageJson from '../package.json' with { type: 'json' }
import storagePlugin from '../src/index.js'
import { INDEXEDDB_BODY, type IdbRequest, type IdbResult } from '../src/indexeddb.js'

const lifecycle = new TestLifecycle()
afterEach(() => lifecycle.cleanup())

async function open(
  session: FakeSession,
  opts: {
    capabilities?: TransportCapabilities
    revealValues?: boolean
    redactValues?: boolean
    allowEval?: boolean | EvalPolicy
  } = {},
): Promise<StagewrightServer> {
  const storageConfig: { revealValues?: boolean; redactValues?: boolean } = {}
  if (opts.revealValues !== undefined) storageConfig.revealValues = opts.revealValues
  if (opts.redactValues !== undefined) storageConfig.redactValues = opts.redactValues
  const { server } = await lifecycle.createPluginTestServer(storagePlugin, {
    session,
    capabilities: opts.capabilities ?? fullCapabilities(),
    ...(Object.keys(storageConfig).length > 0 ? { pluginConfigs: { storage: storageConfig } } : {}),
    ...(opts.allowEval !== undefined ? { allowEval: opts.allowEval } : {}),
  })
  return server
}

/** A FakeSession whose storage seam holds the given localStorage / sessionStorage items. */
function webStorageSession(seed?: {
  local?: Record<string, string>
  session?: Record<string, string>
  origin?: string
}): FakeSession {
  const session = new FakeSession()
  for (const [key, value] of Object.entries(seed?.local ?? {})) {
    session.webStorageAreas.local.set(key, value)
  }
  for (const [key, value] of Object.entries(seed?.session ?? {})) {
    session.webStorageAreas.session.set(key, value)
  }
  if (seed?.origin !== undefined) session.webStorageOrigin = seed.origin
  return session
}

async function launch(server: StagewrightServer): Promise<string> {
  return lifecycle.launch(server)
}

describe('storage plugin', () => {
  it('advertises the package version through plugin introspection', async () => {
    const server = await open(new FakeSession())
    expect(await server.dispatcher.dispatch('electron_plugins', {})).toMatchObject({
      ok: true,
      plugins: [{ name: 'storage', version: packageJson.version }],
    })
  })

  it('sets a cookie and relays it verbatim to the seam', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)

    expect(
      await server.dispatcher.dispatch('storage_cookies', {
        sessionId,
        action: 'set',
        name: 'auth',
        value: 'super-secret-token',
        url: 'https://app.example.com',
      }),
    ).toMatchObject({ ok: true, set: 'auth' })

    // The write path passes the agent's own value through unredacted.
    expect(session.setCookieCalls).toEqual([
      { name: 'auth', value: 'super-secret-token', url: 'https://app.example.com' },
    ])
  })

  it('defaults path to / for a domain-seeded cookie (Playwright needs a domain+path pair)', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)

    await server.dispatcher.dispatch('storage_cookies', {
      sessionId,
      action: 'set',
      name: 'auth',
      value: 'tok',
      domain: 'app.example.com',
    })
    expect(session.setCookieCalls).toEqual([
      { name: 'auth', value: 'tok', domain: 'app.example.com', path: '/' },
    ])
  })

  it('does not force a path when the cookie is seeded by url', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)

    await server.dispatcher.dispatch('storage_cookies', {
      sessionId,
      action: 'set',
      name: 'auth',
      value: 'tok',
      url: 'https://app.example.com/admin',
    })
    // url-seeded: let Playwright/CDP derive the path from the url; we must not override it.
    expect(session.setCookieCalls[0]).not.toHaveProperty('path')
  })

  it('redacts cookie VALUES by default on the read paths', async () => {
    const session = new FakeSession()
    session.storageCookies = [
      { name: 'auth', value: 'super-secret-token', domain: 'app.example.com' },
      { name: 'theme', value: 'dark', domain: 'app.example.com' },
    ]
    const server = await open(session)
    const sessionId = await launch(server)

    const cookies = (await server.dispatcher.dispatch('storage_cookies', {
      sessionId,
    })) as unknown as {
      ok: boolean
      count: number
      cookies: Array<{ name: string; value: string }>
    }
    expect(cookies.ok).toBe(true)
    expect(cookies.count).toBe(2)
    // Names survive; every value is masked.
    expect(cookies.cookies.map((c) => c.name)).toEqual(['auth', 'theme'])
    expect(cookies.cookies.every((c) => c.value === '[redacted]')).toBe(true)

    const snap = (await server.dispatcher.dispatch('storage_snapshot', {
      sessionId,
    })) as unknown as {
      ok: boolean
      cookies: Array<{ value: string }>
    }
    expect(snap.cookies.every((c) => c.value === '[redacted]')).toBe(true)
  })

  it('reveals cookie values verbatim when revealValues is configured', async () => {
    const session = new FakeSession()
    session.storageCookies = [
      { name: 'auth', value: 'super-secret-token', domain: 'app.example.com' },
    ]
    const server = await open(session, { revealValues: true })
    const sessionId = await launch(server)

    const cookies = (await server.dispatcher.dispatch('storage_cookies', {
      sessionId,
    })) as unknown as {
      cookies: Array<{ value: string }>
    }
    expect(cookies.cookies[0]?.value).toBe('super-secret-token')
  })

  it('passes url and name through as a cookie filter on read and clear', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)

    await server.dispatcher.dispatch('storage_cookies', {
      sessionId,
      url: 'https://app.example.com',
      name: 'auth',
    })
    expect(session.getCookieCalls).toEqual([{ urls: ['https://app.example.com'], name: 'auth' }])

    await server.dispatcher.dispatch('storage_cookies', {
      sessionId,
      action: 'clear',
      name: 'auth',
    })
    expect(session.clearCookieCalls).toEqual([{ name: 'auth' }])
  })

  it('clears all cookies when no filter is given', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_cookies', { sessionId, action: 'clear' }),
    ).toMatchObject({
      ok: true,
      cleared: 'all',
    })
    expect(session.clearCookieCalls).toEqual([undefined])
  })

  it('returns the localStorage origins in the snapshot', async () => {
    const session = new FakeSession()
    session.storageOrigins = [
      { origin: 'https://app.example.com', localStorage: [{ name: 'cart', value: '3-items' }] },
    ]
    const server = await open(session)
    const sessionId = await launch(server)
    expect(await server.dispatcher.dispatch('storage_snapshot', { sessionId })).toMatchObject({
      ok: true,
      origins: [
        { origin: 'https://app.example.com', localStorage: [{ name: 'cart', value: '3-items' }] },
      ],
    })
  })

  it('returns a wire-serialisable snapshot payload (no Map/Set/Date round-trip loss)', async () => {
    // The cookies + origins payloads are JSON.stringify'd before reaching the agent; assert they survive
    // a round-trip intact (the repo's documented Map-ships-empty defect class), mirroring the network
    // plugin's NetworkEvent round-trip guard.
    const session = new FakeSession()
    session.storageCookies = [{ name: 'auth', value: 'tok', domain: 'app.example.com', path: '/' }]
    session.storageOrigins = [
      { origin: 'https://app.example.com', localStorage: [{ name: 'cart', value: '3-items' }] },
    ]
    const server = await open(session, { revealValues: true })
    const sessionId = await launch(server)
    const snap = (await server.dispatcher.dispatch('storage_snapshot', {
      sessionId,
    })) as unknown as { cookies: unknown; origins: unknown }
    expect(JSON.parse(JSON.stringify(snap.cookies))).toEqual(snap.cookies)
    expect(JSON.parse(JSON.stringify(snap.origins))).toEqual(snap.origins)
  })

  it('rejects a transport that cannot access storage with storage.UNSUPPORTED', async () => {
    const server = await open(new FakeSession(), {
      capabilities: fullCapabilities({ canAccessStorage: false }),
    })
    const sessionId = await launch(server)
    for (const [tool, args] of [
      ['storage_cookies', { action: 'list' }],
      ['storage_cookies', { action: 'set', name: 'a', value: 'b', url: 'https://x.example' }],
      ['storage_cookies', { action: 'clear' }],
      ['storage_snapshot', {}],
    ] as const) {
      expect(await server.dispatcher.dispatch(tool, { sessionId, ...args })).toMatchObject({
        ok: false,
        code: 'storage.UNSUPPORTED',
      })
    }
  })

  it('rejects bad cookie action arguments as BAD_ARGUMENT', async () => {
    const session = new FakeSession()
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_cookies', {
        sessionId,
        action: 'set',
        name: 'auth',
        value: 'x',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_cookies', {
        sessionId,
        action: 'set',
        url: 'https://app.example.com',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_cookies', {
        sessionId,
        action: 'list',
        value: 'unexpected',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_cookies', {
        sessionId,
        action: 'clear',
        domain: 'app.example.com',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_cookies', {
        sessionId,
        action: 'set',
        name: 'auth',
        value: 'x',
        url: 'https://app.example.com',
        domain: 'app.example.com',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_cookies', {
        sessionId,
        action: 'set',
        name: 'auth',
        value: 'x',
        url: 'https://app.example.com',
        sameSite: 'None',
        secure: false,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_cookies', {
        sessionId,
        action: 'set',
        name: 'auth',
        value: 'x',
        url: '',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    // Nothing reached the seam.
    expect(session.setCookieCalls).toEqual([])
    expect(session.getCookieCalls).toEqual([])
    expect(session.clearCookieCalls).toEqual([])
  })
})

const RENDERER_ON: EvalPolicy = { main: false, renderer: true }

describe('storage plugin — per-key web storage (no-eval seam)', () => {
  it('registers storage_kv without renderer eval and marks it not eval gated', async () => {
    const server = await open(new FakeSession()) // no allowEval
    const manifest = server.dispatcher.listManifest()
    const entry = manifest.find((e) => e.name === 'storage_kv')
    expect(entry).toBeDefined()
    expect(entry).not.toMatchObject({ requiresEvalFlag: true })
    // IndexedDB still runs renderer JS and stays hidden without the eval grant.
    expect(manifest.map((e) => e.name)).not.toContain('storage_idb_read')
    expect(manifest.map((e) => e.name)).not.toContain('storage_idb_write')
  })

  it('reads a localStorage key through the seam and surfaces the origin', async () => {
    const session = webStorageSession({ local: { cart: '3-items' } })
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'get',
        key: 'cart',
      }),
    ).toMatchObject({
      ok: true,
      scope: 'local',
      origin: 'https://app.example.com',
      key: 'cart',
      value: '3-items',
    })
    expect(session.webStorageCalls).toEqual([{ area: 'local', op: 'items' }])
  })

  it('returns value:null for an absent key', async () => {
    const server = await open(webStorageSession())
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'get',
        key: 'nope',
      }),
    ).toMatchObject({ ok: true, value: null })
  })

  it('reads several keys at once with keys[] in one seam call', async () => {
    const session = webStorageSession({ local: { a: '1', b: '2' } })
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'get',
        keys: ['a', 'z', 'b'],
      }),
    ).toMatchObject({
      ok: true,
      scope: 'local',
      items: [
        { key: 'a', value: '1' },
        { key: 'z', value: null },
        { key: 'b', value: '2' },
      ],
    })
    expect(session.webStorageCalls).toHaveLength(1)
  })

  it('rejects invalid kv argument combinations as BAD_ARGUMENT', async () => {
    const session = webStorageSession()
    const server = await open(session)
    const sessionId = await launch(server)
    for (const args of [
      { scope: 'local', action: 'get' },
      { scope: 'local', action: 'get', key: 'a', keys: ['b'] },
      { scope: 'local', action: 'get', key: 'a', value: 'v' },
      { scope: 'local', action: 'set', key: 'a' },
      { scope: 'local', action: 'set', value: 'v' },
      { scope: 'local', action: 'remove' },
      { scope: 'local', action: 'keys', key: 'a' },
      { scope: 'local', action: 'clear', value: 'v' },
    ]) {
      expect(await server.dispatcher.dispatch('storage_kv', { sessionId, ...args })).toMatchObject({
        ok: false,
        code: 'BAD_ARGUMENT',
      })
    }
    expect(session.webStorageCalls).toEqual([])
  })

  it('sets, lists, removes, and clears localStorage through the seam', async () => {
    const session = webStorageSession()
    const server = await open(session)
    const sessionId = await launch(server)

    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'set',
        key: 'k',
        value: 'v',
      }),
    ).toMatchObject({ ok: true, scope: 'local', set: 'k' })
    expect(session.webStorageCalls.at(-1)).toEqual({
      area: 'local',
      op: 'set',
      key: 'k',
      value: 'v',
    })
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'get',
        key: 'k',
      }),
    ).toMatchObject({ value: 'v' })
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'keys',
      }),
    ).toMatchObject({
      ok: true,
      count: 1,
      keys: ['k'],
    })
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'remove',
        key: 'k',
      }),
    ).toMatchObject({ ok: true, removed: 'k' })
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'get',
        key: 'k',
      }),
    ).toMatchObject({ value: null })
    await server.dispatcher.dispatch('storage_kv', {
      sessionId,
      scope: 'local',
      action: 'set',
      key: 'a',
      value: '1',
    })
    await server.dispatcher.dispatch('storage_kv', {
      sessionId,
      scope: 'local',
      action: 'set',
      key: 'b',
      value: '2',
    })
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'clear',
      }),
    ).toMatchObject({
      ok: true,
      cleared: true,
    })
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'keys',
      }),
    ).toMatchObject({
      count: 0,
    })
  })

  it('supports empty-string Web Storage keys consistently', async () => {
    const server = await open(webStorageSession())
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'set',
        key: '',
        value: 'blank',
      }),
    ).toMatchObject({ ok: true, set: '' })
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'get',
        key: '',
      }),
    ).toMatchObject({ ok: true, value: 'blank' })
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'remove',
        key: '',
      }),
    ).toMatchObject({ ok: true, removed: '' })
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'get',
        key: '',
      }),
    ).toMatchObject({ ok: true, value: null })
  })

  it('targets sessionStorage independently of localStorage', async () => {
    const session = webStorageSession({ local: { k: 'L' }, session: { k: 'S' } })
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'session',
        action: 'get',
        key: 'k',
      }),
    ).toMatchObject({ ok: true, scope: 'session', value: 'S' })
    expect(session.webStorageCalls[0]).toEqual({ area: 'session', op: 'items' })
  })

  it('rejects a transport without storage access with storage.UNSUPPORTED', async () => {
    const session = webStorageSession()
    const server = await open(session, {
      capabilities: fullCapabilities({ canAccessStorage: false }),
    })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'get',
        key: 'k',
      }),
    ).toMatchObject({ ok: false, code: 'storage.UNSUPPORTED' })
    expect(session.webStorageCalls).toEqual([])
  })

  it('maps a storage protocol failure to storage.ACCESS_FAILED with its message', async () => {
    const session = webStorageSession()
    session.webStorageError = new StagewrightError(
      'INTERNAL_ERROR',
      'CDP DOMStorage.setDOMStorageItem failed: QuotaExceededError',
    )
    const server = await open(session)
    const sessionId = await launch(server)
    const res = (await server.dispatcher.dispatch('storage_kv', {
      sessionId,
      scope: 'local',
      action: 'set',
      key: 'k',
      value: 'v',
    })) as { ok: boolean; code?: string; error?: string }
    expect(res).toMatchObject({ ok: false, code: 'storage.ACCESS_FAILED' })
    expect(res.error).toContain('QuotaExceededError')
  })

  it('keeps session-level errors as their core code', async () => {
    const session = webStorageSession()
    session.webStorageError = new StagewrightError('SESSION_DISCONNECTED', 'app exited')
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'keys',
      }),
    ).toMatchObject({
      ok: false,
      code: 'SESSION_DISCONNECTED',
    })
  })

  it('maps a Playwright protocol storage error to storage.ACCESS_FAILED', async () => {
    const session = webStorageSession()
    session.webStorageError = new Error(
      'Protocol error (DOMStorage.setDOMStorageItem): QuotaExceededError',
    )
    const server = await open(session)
    const sessionId = await launch(server)
    await expect(
      server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'set',
        key: 'k',
        value: 'v',
      }),
    ).resolves.toMatchObject({ ok: false, code: 'storage.ACCESS_FAILED' })
  })

  it('does not report a closed window as a storage failure', async () => {
    const session = webStorageSession()
    session.webStorageError = new Error('Target page, context or browser has been closed')
    const server = await open(session)
    const sessionId = await launch(server)
    const res = await server.dispatcher.dispatch('storage_kv', {
      sessionId,
      scope: 'local',
      action: 'keys',
    })
    expect(res).toMatchObject({ ok: false })
    expect(res).not.toMatchObject({ code: 'storage.ACCESS_FAILED' })
  })

  it('maps a malformed seam result to storage.ACCESS_FAILED', async () => {
    const session = webStorageSession()
    session.webStorage = async () => ({ origin: 'x' }) // no entries for an items read
    const server = await open(session)
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_kv', {
        sessionId,
        scope: 'local',
        action: 'get',
        key: 'k',
      }),
    ).toMatchObject({ ok: false, code: 'storage.ACCESS_FAILED' })
  })

  it('returns wire-serialisable per-key payloads (no round-trip loss)', async () => {
    const server = await open(webStorageSession({ local: { a: '1', b: '2' } }))
    const sessionId = await launch(server)
    for (const args of [
      { scope: 'local', action: 'get', key: 'a' },
      { scope: 'local', action: 'get', keys: ['a', 'z'] },
      { scope: 'local', action: 'keys' },
    ] as const) {
      const res = await server.dispatcher.dispatch('storage_kv', { sessionId, ...args })
      expect(JSON.parse(JSON.stringify(res))).toEqual(res)
    }
  })
})

const IDB_ORIGIN = 'https://app.example.com'

/** Canned IdbResult per op — the body is covered in indexeddb.test.ts; these tests assert the relay. */
function cannedIdb(req: IdbRequest): IdbResult {
  switch (req.op) {
    case 'schema':
      return req.database === undefined
        ? { ok: true, origin: IDB_ORIGIN, databases: [{ name: 'appdb', version: 1 }] }
        : {
            ok: true,
            origin: IDB_ORIGIN,
            stores: [{ name: 'docs', keyPath: 'id', autoIncrement: false, indexes: ['byKind'] }],
          }
    case 'get':
      return req.key !== undefined
        ? {
            ok: true,
            origin: IDB_ORIGIN,
            record: { key: req.key, value: { id: req.key, secret: 'tok' } },
          }
        : {
            ok: true,
            origin: IDB_ORIGIN,
            records: [{ key: 'a', value: { id: 'a', secret: 'tok' } }],
            truncated: false,
          }
    case 'keys':
      return { ok: true, origin: IDB_ORIGIN, keys: ['a', 'b'], count: 2, truncated: false }
    case 'count':
      return { ok: true, origin: IDB_ORIGIN, count: 2 }
    case 'set':
      return { ok: true, origin: IDB_ORIGIN, key: req.key ?? 'gen-1' }
    case 'delete':
      return { ok: true, origin: IDB_ORIGIN, deleted: req.key }
    case 'clear':
      return { ok: true, origin: IDB_ORIGIN, cleared: true }
  }
}

/**
 * A FakeSession whose `evaluate('renderer', INDEXEDDB_BODY, req)` asserts the plugin relays the fixed
 * body, records the request, and returns a canned result (or an override for error cases). The body
 * itself runs for real against fake-indexeddb in indexeddb.test.ts.
 */
function idbSession(override?: (req: IdbRequest) => IdbResult | undefined): {
  session: FakeSession
  calls: IdbRequest[]
} {
  const calls: IdbRequest[] = []
  const session = new FakeSession({
    evaluate: async (target, body, arg) => {
      expect(target).toBe('renderer')
      expect(body).toBe(INDEXEDDB_BODY)
      const req = arg as IdbRequest
      calls.push(req)
      return override?.(req) ?? cannedIdb(req)
    },
  })
  return { session, calls }
}

describe('storage plugin — IndexedDB (renderer-eval gated)', () => {
  it('hides the IndexedDB tools unless renderer eval is permitted (registration gate)', async () => {
    const off = await open(new FakeSession())
    const offNames = off.dispatcher.listManifest().map((e) => e.name)
    expect(offNames).not.toContain('storage_idb_read')
    expect(offNames).not.toContain('storage_idb_write')

    const on = await open(new FakeSession(), { allowEval: RENDERER_ON })
    const onNames = on.dispatcher.listManifest().map((e) => e.name)
    for (const t of ['storage_idb_read', 'storage_idb_write']) {
      expect(onNames).toContain(t)
    }
  })

  it('marks the IndexedDB tools renderer-eval gated in the manifest', async () => {
    const server = await open(new FakeSession(), { allowEval: RENDERER_ON })
    for (const name of ['storage_idb_read', 'storage_idb_write']) {
      const entry = server.dispatcher.listManifest().find((e) => e.name === name)
      expect(entry).toMatchObject({ requiresEvalFlag: true, evalTarget: 'renderer' })
    }
  })

  it('lists databases (schema, no database) and stores (schema, with database)', async () => {
    const { session, calls } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_read', { sessionId, action: 'schema' }),
    ).toMatchObject({
      ok: true,
      databases: [{ name: 'appdb', version: 1 }],
    })
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'schema',
        database: 'appdb',
      }),
    ).toMatchObject({
      ok: true,
      database: 'appdb',
      stores: [{ name: 'docs', indexes: ['byKind'] }],
    })
    expect(calls.map((c) => c.op)).toEqual(['schema', 'schema'])
  })

  it('rejects invalid idb read/write arguments before the renderer', async () => {
    const { session, calls } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'schema',
        database: '',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'schema',
        store: 'docs',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'get',
        database: 'appdb',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'count',
        database: 'appdb',
        store: 'docs',
        limit: 5,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_write', {
        sessionId,
        action: 'set',
        database: 'appdb',
        store: 'docs',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_write', {
        sessionId,
        action: 'delete',
        database: 'appdb',
        store: 'docs',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_write', {
        sessionId,
        action: 'clear',
        database: 'appdb',
        store: 'docs',
        key: 'a',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'get',
        database: 'appdb',
        store: 'docs',
        range: {},
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'get',
        database: 'appdb',
        store: 'docs',
        range: { lowerOpen: true },
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'get',
        database: 'appdb',
        store: 'docs',
        key: 'a',
        limit: 10,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'get',
        database: 'appdb',
        store: 'docs',
        index: '',
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(calls).toEqual([])
  })

  it('gets one record by key, relaying the database/store/key', async () => {
    const { session, calls } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'get',
        database: 'appdb',
        store: 'docs',
        key: 'a',
      }),
    ).toMatchObject({ ok: true, origin: IDB_ORIGIN, record: { key: 'a', value: { id: 'a' } } })
    expect(calls[0]).toMatchObject({ op: 'get', database: 'appdb', store: 'docs', key: 'a' })
  })

  it('gets all records (no key) with a truncated flag', async () => {
    const { session } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'get',
        database: 'appdb',
        store: 'docs',
      }),
    ).toMatchObject({ ok: true, records: [{ key: 'a' }], truncated: false })
  })

  it('relays index and range on a get', async () => {
    const { session, calls } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('storage_idb_read', {
      sessionId,
      action: 'get',
      database: 'appdb',
      store: 'docs',
      index: 'byKind',
      range: { lower: 'note', upper: 'task' },
    })
    expect(calls[0]).toMatchObject({
      op: 'get',
      index: 'byKind',
      range: { lower: 'note', upper: 'task' },
    })
  })

  it('rejects a get with both key and range as BAD_ARGUMENT', async () => {
    const { session, calls } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'get',
        database: 'appdb',
        store: 'docs',
        key: 'a',
        range: { lower: 'a' },
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(calls).toEqual([])
  })

  it('lists keys and counts records', async () => {
    const { session } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'keys',
        database: 'appdb',
        store: 'docs',
      }),
    ).toMatchObject({ ok: true, count: 2, keys: ['a', 'b'], truncated: false })
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'count',
        database: 'appdb',
        store: 'docs',
      }),
    ).toMatchObject({ ok: true, count: 2 })
  })

  it('puts a record (echoing the effective key, generated when none is given)', async () => {
    const { session, calls } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_write', {
        sessionId,
        action: 'set',
        database: 'appdb',
        store: 'docs',
        value: { id: 'z', title: 'Zeta' },
      }),
    ).toMatchObject({ ok: true, key: 'gen-1' })
    expect(calls[0]).toMatchObject({ op: 'set', value: { id: 'z', title: 'Zeta' } })
  })

  it('deletes and clears', async () => {
    const { session } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_write', {
        sessionId,
        action: 'delete',
        database: 'appdb',
        store: 'docs',
        key: 'a',
      }),
    ).toMatchObject({ ok: true, deleted: 'a' })
    expect(
      await server.dispatcher.dispatch('storage_idb_write', {
        sessionId,
        action: 'clear',
        database: 'appdb',
        store: 'docs',
      }),
    ).toMatchObject({ ok: true, cleared: true })
  })

  it('maps a missing database/store to storage.NOT_FOUND', async () => {
    const { session } = idbSession(() => ({
      ok: false,
      origin: null,
      reason: 'database_not_found',
    }))
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'get',
        database: 'ghost',
        store: 'docs',
        key: 'a',
      }),
    ).toMatchObject({ ok: false, code: 'storage.NOT_FOUND' })

    const { session: s2 } = idbSession(() => ({
      ok: false,
      origin: null,
      reason: 'store_not_found',
    }))
    const server2 = await open(s2, { allowEval: RENDERER_ON })
    const sid2 = await launch(server2)
    expect(
      await server2.dispatcher.dispatch('storage_idb_read', {
        sessionId: sid2,
        action: 'get',
        database: 'appdb',
        store: 'ghost',
        key: 'a',
      }),
    ).toMatchObject({ ok: false, code: 'storage.NOT_FOUND' })
  })

  it('maps a transaction fault and a malformed result to storage.ACCESS_FAILED', async () => {
    const { session } = idbSession(() => ({
      ok: false,
      origin: IDB_ORIGIN,
      reason: 'transaction_error',
    }))
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_write', {
        sessionId,
        action: 'clear',
        database: 'appdb',
        store: 'docs',
      }),
    ).toMatchObject({ ok: false, code: 'storage.ACCESS_FAILED' })

    const malformed = new FakeSession({ evaluate: async () => undefined })
    const server2 = await open(malformed, { allowEval: RENDERER_ON })
    const sid2 = await launch(server2)
    expect(
      await server2.dispatcher.dispatch('storage_idb_read', {
        sessionId: sid2,
        action: 'count',
        database: 'appdb',
        store: 'docs',
      }),
    ).toMatchObject({ ok: false, code: 'storage.ACCESS_FAILED' })

    const malformedSuccess = new FakeSession({
      evaluate: async () => ({ ok: true, origin: IDB_ORIGIN }),
    })
    const server3 = await open(malformedSuccess, { allowEval: RENDERER_ON })
    const sid3 = await launch(server3)
    expect(
      await server3.dispatcher.dispatch('storage_idb_read', {
        sessionId: sid3,
        action: 'get',
        database: 'appdb',
        store: 'docs',
        key: 'a',
      }),
    ).toMatchObject({ ok: false, code: 'storage.ACCESS_FAILED' })
  })

  it('surfaces an out-of-line key_required as storage.ACCESS_FAILED with a guiding message', async () => {
    const { session } = idbSession(() => ({
      ok: false,
      origin: IDB_ORIGIN,
      reason: 'key_required',
    }))
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    const res = (await server.dispatcher.dispatch('storage_idb_write', {
      sessionId,
      action: 'set',
      database: 'appdb',
      store: 'blobs',
      value: { x: 1 },
    })) as { ok: boolean; code?: string; error?: string }
    expect(res).toMatchObject({ ok: false, code: 'storage.ACCESS_FAILED' })
    expect(res.error).toContain('out-of-line')
  })

  it('rejects a transport without renderer eval with storage.UNSUPPORTED', async () => {
    const { session } = idbSession()
    const server = await open(session, {
      allowEval: RENDERER_ON,
      capabilities: fullCapabilities({ supportsRendererEval: false }),
    })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('storage_idb_read', {
        sessionId,
        action: 'count',
        database: 'appdb',
        store: 'docs',
      }),
    ).toMatchObject({ ok: false, code: 'storage.UNSUPPORTED' })
  })

  it('returns record values verbatim by default, and redacts them when redactValues is configured', async () => {
    const { session } = idbSession()
    const shown = await open(session, { allowEval: RENDERER_ON })
    const sid = await launch(shown)
    expect(
      await shown.dispatcher.dispatch('storage_idb_read', {
        sessionId: sid,
        action: 'get',
        database: 'appdb',
        store: 'docs',
        key: 'a',
      }),
    ).toMatchObject({ record: { value: { secret: 'tok' } } })

    const { session: s2 } = idbSession()
    const redacted = await open(s2, { allowEval: RENDERER_ON, redactValues: true })
    const sid2 = await launch(redacted)
    expect(
      await redacted.dispatcher.dispatch('storage_idb_read', {
        sessionId: sid2,
        action: 'get',
        database: 'appdb',
        store: 'docs',
        key: 'a',
      }),
    ).toMatchObject({ record: { key: 'a', value: '[redacted]' } })
    // A multi-record read redacts each value too.
    const all = (await redacted.dispatcher.dispatch('storage_idb_read', {
      sessionId: sid2,
      action: 'get',
      database: 'appdb',
      store: 'docs',
    })) as unknown as { records: Array<{ value: unknown }> }
    expect(all.records.every((r) => r.value === '[redacted]')).toBe(true)
  })

  it('returns wire-serialisable IndexedDB payloads', async () => {
    const { session } = idbSession()
    const server = await open(session, { allowEval: RENDERER_ON })
    const sessionId = await launch(server)
    for (const args of [
      { action: 'schema' },
      { action: 'get', database: 'appdb', store: 'docs', key: 'a' },
      { action: 'keys', database: 'appdb', store: 'docs' },
    ] as const) {
      const res = await server.dispatcher.dispatch('storage_idb_read', { sessionId, ...args })
      expect(JSON.parse(JSON.stringify(res))).toEqual(res)
    }
  })
})

describe('storage plugin — wire-size cap', () => {
  it('returns RESULT_TOO_LARGE for oversized storage_snapshot and storage_kv reads while keeping subsequent reads working', async () => {
    const hugeValue = 'v'.repeat(11 * 1024 * 1024)
    const session = webStorageSession({ local: { huge: hugeValue, small: 'ok' } })
    session.storageOrigins = [
      { origin: 'https://app.example.com', localStorage: [{ name: 'huge', value: hugeValue }] },
    ]
    const server = await open(session)
    const sessionId = await launch(server)

    const snap = await server.dispatcher.dispatch('storage_snapshot', { sessionId })
    expect(snap).toMatchObject({ ok: false, code: 'RESULT_TOO_LARGE', retryable: false })

    const kvHuge = await server.dispatcher.dispatch('storage_kv', {
      sessionId,
      scope: 'local',
      action: 'get',
      key: 'huge',
    })
    expect(kvHuge).toMatchObject({ ok: false, code: 'RESULT_TOO_LARGE', retryable: false })

    const kvSmall = await server.dispatcher.dispatch('storage_kv', {
      sessionId,
      scope: 'local',
      action: 'get',
      key: 'small',
    })
    expect(kvSmall).toMatchObject({ ok: true, key: 'small', value: 'ok' })
  })
})
