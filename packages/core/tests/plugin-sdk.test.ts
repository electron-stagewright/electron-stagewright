/** Tests for the stable plugin-authoring helpers exposed from the core plugin-sdk subpath. */

import { describe, expect, it, vi } from 'vite-plus/test'
import { z } from 'zod'

import {
  createPluginConfigState,
  createSessionCleanup,
  parsePluginConfig,
  PluginConfigValidationError,
  reloadWindowAndWait,
  requireTransportCapability,
  sessionIdField,
  type PluginSessionEndingEvent,
} from '../src/plugin-sdk/index.js'
import type { PluginServerContext, PluginSessionEndEvent } from '../src/plugins/types.js'
import type { TransportCapabilities, TransportSession } from '../src/transports/types.js'

const CAPABILITIES: TransportCapabilities = {
  canLaunch: true,
  canAttach: true,
  canInject: false,
  canIntercept: true,
  canControlClock: true,
  canAccessStorage: true,
  canAccessNativeUI: true,
  supportsMainEval: true,
  supportsRendererEval: true,
  supportsInteraction: true,
  supportsSurfaceTargeting: true,
}

describe('plugin SDK config helpers', () => {
  it('parses a detached deeply frozen config snapshot', () => {
    const raw = { nested: { label: 'before' }, values: ['one'] }
    const parsed = parsePluginConfig(
      z.object({ nested: z.object({ label: z.string() }), values: z.array(z.string()) }),
      raw,
    )

    raw.nested.label = 'after'
    raw.values.push('two')

    expect(parsed).toEqual({ nested: { label: 'before' }, values: ['one'] })
    expect(Object.isFrozen(parsed)).toBe(true)
    expect(Object.isFrozen(parsed.nested)).toBe(true)
    expect(Object.isFrozen(parsed.values)).toBe(true)
    expect(() => (parsed.values as string[]).push('blocked')).toThrow(TypeError)
  })

  it('reports schema failures with a public validation error', () => {
    let caught: unknown
    try {
      parsePluginConfig(z.object({ enabled: z.boolean() }), { enabled: 'yes' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PluginConfigValidationError)
    expect(caught).toMatchObject({
      issues: [{ path: '$.enabled' }],
    })
  })

  it('keeps config state isolated from both inputs and its initial defaults', () => {
    const defaults = { tags: ['default'] }
    const state = createPluginConfigState(defaults)
    defaults.tags.push('caller-change')

    const next = { tags: ['configured'] }
    state.set(next)
    next.tags.push('caller-change')
    expect(state.current).toEqual({ tags: ['configured'] })

    state.reset()
    expect(state.current).toEqual({ tags: ['default'] })
    expect(Object.isFrozen(state.current.tags)).toBe(true)
  })
})

describe('plugin SDK lifecycle helpers', () => {
  it('cleans released session state and unsubscribes before the final backstop', async () => {
    const listeners = new Set<(event: PluginSessionEndEvent) => void | Promise<void>>()
    const context: PluginServerContext = {
      onSessionEnd(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    const released = vi.fn()
    const final = vi.fn()
    const cleanup = createSessionCleanup(released, final)

    cleanup.setup(context)
    expect(listeners).toHaveLength(1)
    for (const listener of listeners) {
      await listener({ sessionId: 'session-a', reason: 'stop', remainingSessionIds: [] })
    }
    expect(released).toHaveBeenCalledWith('session-a')

    cleanup.teardown()
    cleanup.teardown()
    cleanup.setup(context)
    expect(listeners).toHaveLength(0)
    expect(final).toHaveBeenCalledTimes(1)
  })

  it('wires optional onSessionEnding and unsubscribes both hooks on teardown', async () => {
    const endListeners = new Set<(event: PluginSessionEndEvent) => void | Promise<void>>()
    const endingListeners = new Set<(event: PluginSessionEndingEvent) => void | Promise<void>>()
    const context: PluginServerContext = {
      onSessionEnding(listener) {
        endingListeners.add(listener)
        return () => endingListeners.delete(listener)
      },
      onSessionEnd(listener) {
        endListeners.add(listener)
        return () => endListeners.delete(listener)
      },
    }
    const ending = vi.fn()
    const released = vi.fn()
    const final = vi.fn()
    const cleanup = createSessionCleanup(released, final, { onSessionEnding: ending })

    cleanup.setup(context)
    expect(endingListeners).toHaveLength(1)
    expect(endListeners).toHaveLength(1)

    for (const listener of endingListeners) {
      await listener({ sessionId: 'session-b', reason: 'detach', ownsProcess: false })
    }
    expect(ending).toHaveBeenCalledWith({
      sessionId: 'session-b',
      reason: 'detach',
      ownsProcess: false,
    })

    cleanup.teardown()
    expect(endingListeners).toHaveLength(0)
    expect(endListeners).toHaveLength(0)
    expect(final).toHaveBeenCalledTimes(1)
  })
})

describe('plugin SDK capability and schema helpers', () => {
  it('defers the plugin-specific fallback until a capability is unavailable', () => {
    const fallback = vi.fn(() => ({ code: 'plugin.UNSUPPORTED' }))
    const supported = requireTransportCapability(CAPABILITIES, 'canIntercept', fallback)
    expect(supported).toEqual({ supported: true })
    expect(fallback).not.toHaveBeenCalled()

    const unsupported = requireTransportCapability(
      { ...CAPABILITIES, canIntercept: false },
      'canIntercept',
      fallback,
    )
    expect(unsupported).toEqual({ supported: false, fallback: { code: 'plugin.UNSUPPORTED' } })
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it('keeps the shared optional session field contract stable', () => {
    expect(sessionIdField.sessionId.safeParse(undefined).success).toBe(true)
    expect(sessionIdField.sessionId.safeParse('session-1').success).toBe(true)
  })
})

describe('plugin SDK reloadWindowAndWait', () => {
  it('activates the window, tags and reloads, invokes onReloadIssued, and waits for readiness', async () => {
    const events: string[] = []
    let docMark: string | undefined
    let checkCount = 0

    const session = {
      activateWindow: vi.fn(async (ref: { kind: string; id?: string }) => {
        events.push(`activate:${ref.id}`)
        return { id: ref.id ?? 'w1', index: 0, title: 'App', visible: true, focused: true }
      }),
      reload: vi.fn(async (_ref: unknown, opts?: { ignoreCache?: boolean }) => {
        events.push(`reload:${opts?.ignoreCache === true ? 'hard' : 'soft'}`)
      }),
      evaluate: vi.fn(async (_target: string, body: string, arg?: unknown) => {
        if (body.includes('__stagewrightReloadMark = arg.mark')) {
          docMark = (arg as { mark: string }).mark
          events.push('mark')
          return true
        }
        if (body.includes('__stagewrightReloadMark === arg.mark')) {
          checkCount += 1
          // First poll still sees the old document, second sees the new document (mark cleared).
          if (checkCount === 1) return docMark === (arg as { mark: string }).mark
          docMark = undefined
          events.push('new-doc')
          return false
        }
        if (body.includes('hasMeaningfulText')) {
          events.push('ready')
          return { ready: true }
        }
        if (body.includes('__stagewrightFrames')) {
          return { painted: true }
        }
        return undefined
      }),
    } as unknown as TransportSession

    const result = await reloadWindowAndWait(session, {
      windowId: 'win-1',
      ignoreCache: true,
      readyTimeoutMs: 2_000,
      onReloadIssued: () => events.push('cleared'),
    })

    expect(result.reloaded).toBe(true)
    expect(result.rendererReady).toBe(true)
    expect(result.remainingMs).toBeGreaterThan(0)
    expect(events).toEqual(['activate:win-1', 'mark', 'reload:hard', 'cleared', 'new-doc', 'ready'])
  })

  it('reports rendererReady false when the readiness probe never succeeds before budget expires', async () => {
    const session = {
      activateWindow: vi.fn(async () => ({
        id: 'win-1',
        index: 0,
        title: 'App',
        visible: true,
        focused: true,
      })),
      reload: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_target: string, body: string) => {
        if (body.includes('__stagewrightReloadMark = arg.mark')) return true
        if (body.includes('__stagewrightReloadMark === arg.mark')) return false
        return { ready: false }
      }),
    } as unknown as TransportSession

    const result = await reloadWindowAndWait(session, {
      windowId: 'win-1',
      readyTimeoutMs: 20,
    })

    expect(result.reloaded).toBe(true)
    expect(result.rendererReady).toBe(false)
  })
})
