import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

import type { EvaluateOptions, TransportSession } from '../src/transports/index.js'
import { awaitRendererReady } from '../src/tools/lifecycle/ready.js'

type FrameCallback = () => void

/** A populated page whose requestAnimationFrame is driven by the test instead of a real compositor. */
function pageSession(
  opts: { hidden?: boolean; noRaf?: boolean; iframe?: boolean; failFrameProbe?: boolean } = {},
): {
  readonly session: TransportSession
  readonly frames: FrameCallback[]
  readonly flushFrame: () => void
  readonly sliceTimeouts: number[]
} {
  const dom = new JSDOM('<!doctype html><body><button>Save</button><iframe></iframe></body>', {
    runScripts: 'outside-only',
  })
  const frame = dom.window.document.querySelector('iframe')?.contentWindow
  if (!frame) throw new Error('fixture iframe missing')
  frame.document.body.innerHTML = '<button>Save</button>'
  // The probe runs in the child frame when `iframe` is set, as for an iframe surface.
  const target = (opts.iframe === true ? frame : dom.window) as unknown as typeof dom.window
  const frames: FrameCallback[] = []
  const win = target as unknown as Record<string, unknown>
  if (opts.noRaf !== true) win['requestAnimationFrame'] = (cb: FrameCallback) => frames.push(cb)
  if (opts.hidden === true) {
    Object.defineProperty(target.document, 'visibilityState', { value: 'hidden' })
  }
  const sliceTimeouts: number[] = []
  const session = {
    evaluate: async (_target: string, body: string, arg: unknown) => {
      if (body.includes('requestAnimationFrame')) {
        if (opts.failFrameProbe === true) throw new Error('page.evaluate: raw probe failure')
        sliceTimeouts.push((arg as { timeoutMs: number }).timeoutMs)
      }
      await new Promise<void>((resolve) => target.setTimeout(resolve, 0))
      const probe = target.eval(`(async function(arg) { ${body} })`) as (
        payload: unknown,
      ) => Promise<unknown>
      return probe(arg)
    },
  } as unknown as TransportSession
  const flushFrame = (): void => {
    for (const cb of frames.splice(0)) cb()
  }
  return { session, frames, flushFrame, sliceTimeouts }
}

const settleTicks = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

describe('awaitRendererReady first frame', () => {
  it('holds readiness until two frames have painted', async () => {
    const { session, flushFrame } = pageSession()
    let settled = false
    const ready = awaitRendererReady(session, 5000).then((value) => {
      settled = true
      return value
    })
    await settleTicks()
    expect(settled).toBe(false)
    flushFrame()
    await settleTicks()
    expect(settled).toBe(false)
    flushFrame()
    await expect(ready).resolves.toBe(true)
  })

  it('leaves part of the budget unspent and reports ready when frames never fire', async () => {
    const { session } = pageSession()
    const started = Date.now()
    await expect(awaitRendererReady(session, 1000)).resolves.toBe(true)
    expect(Date.now() - started).toBeLessThan(800)
  })

  it('asks the renderer for short frame slices even with a large budget', async () => {
    const { session, sliceTimeouts } = pageSession()
    const controller = new AbortController()
    const ready = awaitRendererReady(session, 60_000, controller.signal)
    await new Promise((resolve) => setTimeout(resolve, 600))
    controller.abort()
    await expect(ready).rejects.toThrow()
    expect(sliceTimeouts.length).toBeGreaterThan(1)
    expect(Math.max(...sliceTimeouts)).toBeLessThanOrEqual(250)
  })

  it('cancels promptly while frames are stalled', async () => {
    const { session } = pageSession()
    const controller = new AbortController()
    const started = Date.now()
    const ready = awaitRendererReady(session, 60_000, controller.signal)
    setTimeout(() => controller.abort(), 100)
    await expect(ready).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('keeps frame progress across slices on a slow compositor', async () => {
    const { session, flushFrame } = pageSession()
    const started = Date.now()
    const ready = awaitRendererReady(session, 8000)
    await new Promise((resolve) => setTimeout(resolve, 400))
    flushFrame()
    await new Promise((resolve) => setTimeout(resolve, 400))
    flushFrame()
    await expect(ready).resolves.toBe(true)
    expect(Date.now() - started).toBeLessThan(1500)
  })

  it('keeps a confirmed-ready result when the frame probe throws', async () => {
    const { session } = pageSession({ failFrameProbe: true })
    await expect(awaitRendererReady(session, 5000)).resolves.toBe(true)
  })

  it('does not wait for frames in a child frame', async () => {
    const { session, frames } = pageSession({ iframe: true })
    const started = Date.now()
    await expect(awaitRendererReady(session, 5000)).resolves.toBe(true)
    expect(Date.now() - started).toBeLessThan(500)
    expect(frames).toHaveLength(0)
  })

  it('does not wait for frames in a hidden window', async () => {
    const { session, frames } = pageSession({ hidden: true })
    await expect(awaitRendererReady(session, 5000)).resolves.toBe(true)
    expect(frames).toHaveLength(0)
  })

  it('does not wait for frames when requestAnimationFrame is unavailable', async () => {
    const { session } = pageSession({ noRaf: true })
    await expect(awaitRendererReady(session, 5000)).resolves.toBe(true)
  })

  it('skips the frame wait for an instantaneous check', async () => {
    const { session, frames } = pageSession()
    await expect(awaitRendererReady(session, 0)).resolves.toBe(true)
    expect(frames).toHaveLength(0)
  })
})

describe('awaitRendererReady against a page that stops answering', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  type Probe = 'ready' | 'frames'
  const LIVENESS = 'return true'
  const never = (): Promise<never> => new Promise(() => undefined)

  /** Session that answers each probe with `answers[probe]`, recording the probes and their options. */
  function scripted(answers: Record<Probe, () => Promise<unknown>>) {
    const probes: (Probe | 'alive')[] = []
    const options: (EvaluateOptions | undefined)[] = []
    const session = {
      evaluate: (_target: string, body: string, _arg: unknown, opts?: EvaluateOptions) => {
        if (body === LIVENESS) {
          probes.push('alive')
          return never()
        }
        const probe = body.includes('requestAnimationFrame') ? 'frames' : 'ready'
        probes.push(probe)
        options.push(opts)
        return answers[probe]()
      },
    } as unknown as TransportSession
    return { session, probes, options }
  }

  it('runs both probes on real timers', async () => {
    const { session, probes, options } = scripted({
      ready: async () => ({ ready: true }),
      frames: async () => ({ painted: true }),
    })
    await expect(awaitRendererReady(session, 1000)).resolves.toBe(true)
    expect(probes).toEqual(['ready', 'frames'])
    expect(options).toEqual([{ realTimers: true }, { realTimers: true }])
  })

  it('reports not ready, without probing frames, when the ready probe never answers', async () => {
    const { session, probes } = scripted({ ready: never, frames: never })
    const ready = awaitRendererReady(session, 1000)
    await vi.advanceTimersByTimeAsync(3000)
    await expect(ready).resolves.toBe(false)
    expect(probes).toEqual(['ready', 'alive'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps ready when the frame probe never answers, leaving half the budget', async () => {
    const { session } = scripted({ ready: async () => ({ ready: true }), frames: never })
    const ready = awaitRendererReady(session, 1000)
    await vi.advanceTimersByTimeAsync(500)
    await expect(ready).resolves.toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still retries a probe interrupted by a navigation', async () => {
    let attempts = 0
    const { session } = scripted({
      ready: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('page.evaluate: Execution context was destroyed')
        return { ready: true }
      },
      frames: async () => ({ painted: true }),
    })
    const ready = awaitRendererReady(session, 1000)
    await vi.advanceTimersByTimeAsync(50)
    await expect(ready).resolves.toBe(true)
    expect(attempts).toBe(2)
  })

  it.each(['ready', 'frames'] as const)(
    'cancels at once while the %s probe is pending, ignoring its late failure',
    async (pending) => {
      let failLate = (_error: Error): void => undefined
      const stuck = (): Promise<never> =>
        new Promise((_resolve, reject) => {
          failLate = reject
        })
      const { session } = scripted({
        ready: async () => ({ ready: true }),
        frames: stuck,
        ...(pending === 'ready' ? { ready: stuck } : {}),
      })
      const controller = new AbortController()
      const ready = awaitRendererReady(session, 60_000, controller.signal)
      const cancelled = expect(ready).rejects.toThrow('stop')
      await vi.advanceTimersByTimeAsync(10)
      controller.abort(new Error('stop'))
      await cancelled
      expect(vi.getTimerCount()).toBe(0)
      // Vitest fails the run on an unhandled rejection.
      failLate(new Error('late'))
      await vi.advanceTimersByTimeAsync(0)
    },
  )
})
