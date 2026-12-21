import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vite-plus/test'

import type { TransportSession } from '../src/transports/index.js'
import { awaitRendererReady } from '../src/tools/lifecycle/ready.js'

type FrameCallback = () => void

/** A populated page whose requestAnimationFrame is driven by the test instead of a real compositor. */
function pageSession(opts: { hidden?: boolean; noRaf?: boolean } = {}): {
  readonly session: TransportSession
  readonly frames: FrameCallback[]
  readonly flushFrame: () => void
  readonly sliceTimeouts: number[]
} {
  const dom = new JSDOM('<!doctype html><body><button>Save</button></body>', {
    runScripts: 'outside-only',
  })
  const frames: FrameCallback[] = []
  const win = dom.window as unknown as Record<string, unknown>
  if (opts.noRaf !== true) win['requestAnimationFrame'] = (cb: FrameCallback) => frames.push(cb)
  if (opts.hidden === true) {
    Object.defineProperty(dom.window.document, 'visibilityState', { value: 'hidden' })
  }
  const sliceTimeouts: number[] = []
  const session = {
    evaluate: async (_target: string, body: string, arg: unknown) => {
      if (body.includes('requestAnimationFrame')) {
        sliceTimeouts.push((arg as { timeoutMs: number }).timeoutMs)
      }
      await new Promise<void>((resolve) => dom.window.setTimeout(resolve, 0))
      const probe = dom.window.eval(`(async function(arg) { ${body} })`) as (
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
