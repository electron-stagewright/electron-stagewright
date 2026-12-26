import { describe, expect, it } from 'vite-plus/test'

import { INDEXEDDB_BODY } from '../src/indexeddb.js'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...callArgs: unknown[]) => Promise<unknown>

function fakeReq<T>(result: T) {
  const req: { result?: T; onsuccess?: () => void; onerror?: () => void } = {}
  queueMicrotask(() => {
    req.result = result
    req.onsuccess?.()
  })
  return req
}

describe('plugin-storage IndexedDB robustness regressions', () => {
  it('preserves DAG shared objects, BigInt, Map, Set, and reports index_not_found', async () => {
    const shared = { tag: 'shared' }
    const record = {
      a: shared,
      b: shared,
      big: 42n,
      set: new Set(['x', 'y']),
      map: new Map([['k', 1]]),
    }

    const store = {
      keyPath: 'id',
      autoIncrement: false,
      indexNames: {
        contains: (name: string) => name === 'by_name',
        length: 1,
        0: 'by_name',
      },
      get: () => fakeReq(record),
    }

    const db = {
      objectStoreNames: {
        contains: (name: string) => name === 'items',
        length: 1,
        0: 'items',
      },
      transaction: () => {
        const tx: {
          objectStore: () => typeof store
          oncomplete?: () => void
        } = {
          objectStore: () => store,
        }
        queueMicrotask(() => tx.oncomplete?.())
        return tx
      },
      close: () => undefined,
    }

    const fakeWindow = {
      location: { origin: 'https://app.test' },
      indexedDB: {
        open: () => fakeReq(db),
      },
    }

    const run = new AsyncFunction('window', 'arg', INDEXEDDB_BODY)

    const got = (await run(fakeWindow, {
      op: 'get',
      database: 'app',
      store: 'items',
      key: '1',
    })) as { ok: boolean; record?: { value: Record<string, unknown> } }
    expect(got.ok).toBe(true)
    expect(got.record?.value['a']).toEqual({ tag: 'shared' })
    expect(got.record?.value['b']).toEqual({ tag: 'shared' })
    expect(got.record?.value['big']).toBe('42n')
    expect(got.record?.value['set']).toEqual({ __type: 'Set', values: ['x', 'y'] })
    expect(got.record?.value['map']).toEqual({ __type: 'Map', entries: [['k', 1]] })

    const missingIndex = (await run(fakeWindow, {
      op: 'count',
      database: 'app',
      store: 'items',
      index: 'nonexistent',
    })) as { ok: boolean; reason?: string }
    expect(missingIndex.ok).toBe(false)
    expect(missingIndex.reason).toBe('index_not_found')
  })
})
