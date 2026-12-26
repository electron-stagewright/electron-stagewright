import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import { describe, expect, it } from 'vite-plus/test'

import { resolvePluginSpecifier } from '../src/plugins/resolve.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { createServer } from '../src/server/server.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import type { Snapshot } from '../src/snapshot/index.js'
import { makeOpenUrlTool, type OpenUrlSpawnProcess } from '../src/tools/lifecycle/open-url.js'
import { mapAbortReason } from '../src/transports/cdp-network.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

function fakeSnapshot(url: string): Snapshot {
  return {
    schemaVersion: 1,
    entries: [],
    meta: {
      viewport: { width: 800, height: 600 },
      url,
      title: url,
      navigation_started_at_ms: 1,
      diff_baseline: 'full',
      renderer_reloaded_since_last_snapshot: false,
    },
  }
}

describe('core robustness regressions', () => {
  it('mapAbortReason ignores Object.prototype keys and falls back to Failed', () => {
    expect(mapAbortReason('toString')).toBe('Failed')
    expect(mapAbortReason('constructor')).toBe('Failed')
    expect(mapAbortReason('__proto__')).toBe('Failed')
    expect(mapAbortReason('timedout')).toBe('TimedOut')
  })

  it('resolvePluginSpecifier ignores Object.prototype keys', () => {
    expect(resolvePluginSpecifier('toString')).toBe('toString')
    expect(resolvePluginSpecifier('constructor')).toBe('constructor')
    expect(resolvePluginSpecifier('trace')).toBe('@electron-stagewright/plugin-trace')
  })

  it('SnapshotStore bounds per-session surfaces via LRU eviction', () => {
    const store = new SnapshotStore()
    for (let i = 0; i < 40; i += 1) {
      store.set('s1', fakeSnapshot(`https://app.local/${i}`), `surf-${i}`)
    }
    expect(store.get('s1', 'surf-0')).toBeUndefined()
    expect(store.get('s1', 'surf-7')).toBeUndefined()
    expect(store.get('s1', 'surf-8')?.meta.url).toBe('https://app.local/8')
    // Touching surf-8 refreshed its recency; adding one more evicts surf-9 instead.
    store.set('s1', fakeSnapshot('https://app.local/40'), 'surf-40')
    expect(store.get('s1', 'surf-8')).toBeDefined()
    expect(store.get('s1', 'surf-9')).toBeUndefined()
  })

  it('connectStdio detaches stdin end/close listeners on server.close()', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const server = await createServer({
      transports: new TransportRegistry({ transports: [new FakeTransport()] }),
    })
    await server.connectStdio({ stdin, stdout })
    const endBefore = stdin.listenerCount('end')
    const closeBefore = stdin.listenerCount('close')
    expect(endBefore).toBeGreaterThanOrEqual(1)
    expect(closeBefore).toBeGreaterThanOrEqual(1)

    await server.close()
    expect(stdin.listenerCount('end')).toBeLessThan(endBefore)
    expect(stdin.listenerCount('close')).toBeLessThan(closeBefore)
    stdin.destroy()
    stdout.destroy()
  })

  it('electron_open_url drops space-separated values of denied launch switches', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession()
    const transport = new FakeTransport({ session })
    sessions.register(transport, session, {
      executablePath: '/app/Electron',
      args: ['--remote-debugging-port', '9222', '--inspect-port', '9229', '--safe-flag', 'keep-me'],
    })
    const capturedArgs: string[][] = []
    const spawnProcess: OpenUrlSpawnProcess = (_cmd, args) => {
      capturedArgs.push([...args])
      const child = Object.assign(new EventEmitter(), {
        pid: 1234,
        kill: () => true,
      })
      queueMicrotask(() => child.emit('exit', 0, null))
      return child
    }
    const dispatcher = new Dispatcher({
      sessions,
      transports: new TransportRegistry({ transports: [transport] }),
    })
    dispatcher.register(makeOpenUrlTool({ spawnProcess }))
    const res = await dispatcher.dispatch('electron_open_url', {
      url: 'myapp://open/item',
      mode: 'second-instance',
    })
    expect(res.ok).toBe(true)
    expect(capturedArgs).toEqual([['--safe-flag', 'keep-me', 'myapp://open/item']])
  })
})
