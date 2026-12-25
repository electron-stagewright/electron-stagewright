/**
 * Unit tests for CDP renderer-surface targeting (ADR-029) over the fake CDP endpoint: discovery
 * from `/json/list` parent links and per-target frame trees, opaque ids and tombstones, eval in
 * in-process frame contexts and OOPIF sockets, and input routed through the window target with
 * frame-owner offsets. Real Electron shapes are covered by `cdp-surface-targeting-smoke.test.ts`.
 */

import { describe, expect, it } from 'vite-plus/test'

import { CDPTransport, type FetchJson } from '../src/transports/cdp.js'
import type { SurfaceDescriptor } from '../src/transports/index.js'
import { FakeCdpServer, type Json } from './helpers/fake-cdp.js'

const BROWSER_WS = 'ws://127.0.0.1:9222/devtools/browser/b1'
const ws = (id: string) => `ws://127.0.0.1:9222/devtools/page/${id}`
const HOST = 'http://127.0.0.1:4000/host.html'

const target = (id: string, type: string, url: string, parentId?: string): Json => ({
  id,
  type,
  title: id,
  url,
  webSocketDebuggerUrl: ws(id),
  ...(parentId !== undefined ? { parentId } : {}),
})

const DEFAULT_TARGETS: readonly Json[] = [
  target('H', 'page', HOST),
  target('V', 'page', 'http://127.0.0.1:4000/view.html'),
  target('W', 'webview', 'http://127.0.0.1:4000/guest.html', 'H'),
  target('O', 'iframe', 'http://localhost:4000/cross.html', 'H'),
  target('O2', 'iframe', 'http://127.0.0.1:4000/nested-cross.html', 'O'),
  { id: 'SW', type: 'service_worker', title: 'sw', url: '', webSocketDebuggerUrl: ws('SW') },
]

const HOST_TREE: Json = {
  frame: { id: 'H', url: HOST },
  childFrames: [
    {
      frame: { id: 'S', parentId: 'H', url: 'http://127.0.0.1:4000/same.html' },
      childFrames: [
        { frame: { id: 'S2', parentId: 'S', url: 'http://127.0.0.1:4000/nested-same.html' } },
      ],
    },
  ],
}

/** Owner element per frame id, and its content box origin in the owning target's viewport. */
const OWNERS: Record<string, { readonly node: number; readonly x: number; readonly y: number }> = {
  S: { node: 101, x: 90, y: 8 },
  S2: { node: 102, x: 100, y: 40 },
  O: { node: 103, x: 10, y: 170 },
  O2: { node: 201, x: 10, y: 30 },
}

function setup() {
  const server = new FakeCdpServer()
  let targets: readonly Json[] = DEFAULT_TARGETS
  let hostTree: Json = HOST_TREE
  // What the frame reports after each move, in order; the last one repeats.
  let moves: unknown[] = [{ arrived: true }]
  let frameCover: string | null = null
  let pressed: unknown = { pressed: true }
  const fetchJson: FetchJson = async (url) => {
    if (url.endsWith('/json/version')) return { webSocketDebuggerUrl: BROWSER_WS }
    if (url.endsWith('/json/list')) return targets
    throw new Error(`unexpected discovery url ${url}`)
  }
  server.respond('Page.getFrameTree', (_params, url) => {
    if (url === ws('H')) return { frameTree: hostTree }
    const id = url.slice(url.lastIndexOf('/') + 1)
    return { frameTree: { frame: { id } } }
  })
  server.respond('Runtime.evaluate', (params) => {
    const expr = typeof params?.['expression'] === 'string' ? params['expression'] : ''
    if (expr.includes("return { status: 'ok', x: point.x")) {
      const value = { status: 'ok', x: 10, y: 20, visible: true, disabled: false }
      return { result: { value } }
    }
    // The page never hears this move, so only the check asked for after it answers.
    if (expr.includes('"wait":true')) return { result: { value: null } }
    if (expr.includes('action.check(')) {
      const seen = moves.length > 1 ? moves.shift() : moves[0]
      if (seen instanceof Error) throw seen
      return { result: { value: { hit: { hit: 'target' }, ...(seen as Json) } } }
    }
    if (expr.includes('pressed: action.pressed')) return { result: { value: pressed } }
    return { result: { value: 'ok' } }
  })
  server.respond('DOM.getFrameOwner', (params) => {
    const owner = OWNERS[String(params?.['frameId'])]
    if (owner === undefined) throw new Error('Frame with the given id was not found.')
    return { backendNodeId: owner.node }
  })
  server.respond('DOM.resolveNode', (params) => ({
    object: { objectId: `node-${String(params?.['backendNodeId'])}` },
  }))
  server.respond('Runtime.callFunctionOn', () => ({ result: { value: frameCover } }))
  server.respond('DOM.getBoxModel', (params) => {
    const owner = Object.values(OWNERS).find((o) => o.node === params?.['backendNodeId'])
    if (owner === undefined) throw new Error('Could not compute box model.')
    return { model: { content: [owner.x, owner.y, owner.x + 300, owner.y] } }
  })
  const transport = new CDPTransport({
    wsFactory: server.factory,
    fetchJson,
    killProcess: () => {},
    defaultMethodTimeoutMs: 500,
  })
  const context = (targetId: string, frameId: string, id: number, isDefault = true) =>
    server.emit(`page/${targetId}`, 'Runtime.executionContextCreated', {
      context: { id, auxData: { isDefault, frameId, type: isDefault ? 'default' : 'isolated' } },
    })
  return {
    server,
    transport,
    context,
    setTargets: (next: readonly Json[]) => {
      targets = next
    },
    setHostTree: (next: Json) => {
      hostTree = next
    },
    /** An `Error` makes that read fail. */
    setMoves: (next: unknown[]) => {
      moves = next
    },
    /** What the frame recorded of the press; null when the frame is gone. */
    setPressed: (next: unknown) => {
      pressed = next
    },
    /** What the window document has on top of the frame. */
    setFrameCover: (next: string | null) => {
      frameCover = next
    },
  }
}

const byUrl = (surfaces: readonly SurfaceDescriptor[], part: string): SurfaceDescriptor => {
  const found = surfaces.find((surface) => surface.url?.includes(part))
  if (found === undefined) throw new Error(`no surface for ${part}`)
  return found
}

describe('CDP surface discovery', () => {
  it('lists targets and in-process frames parent-first with honest kinds and origins', async () => {
    const { transport } = setup()
    expect(transport.capabilities.supportsSurfaceTargeting).toBe(true)
    expect(transport.capabilities.supportsPinnedEvaluate).toBe(true)
    const session = await transport.attach({ port: 9222 })

    const surfaces = await session.surfacesList()

    expect(surfaces.map((s) => [s.url?.replace(/^.*\//, ''), s.kind, s.originRelation])).toEqual([
      ['host.html', 'other', undefined],
      ['guest.html', 'webview', undefined],
      ['cross.html', 'frame', 'cross-origin'],
      ['nested-cross.html', 'frame', 'cross-origin'],
      ['same.html', 'frame', 'same-origin'],
      ['nested-same.html', 'frame', 'same-origin'],
      ['view.html', 'other', undefined],
    ])
    const host = byUrl(surfaces, 'host.html')
    expect(host).toMatchObject({ active: true, capabilities: { interaction: true } })
    expect(byUrl(surfaces, 'guest.html').parentId).toBe(host.id)
    expect(byUrl(surfaces, 'nested-cross').parentId).toBe(byUrl(surfaces, 'cross.html').id)
    expect(byUrl(surfaces, 'nested-same').parentId).toBe(byUrl(surfaces, 'same.html').id)
    expect(surfaces.every((s) => s.id.startsWith(`${session.id}-surface-`))).toBe(true)
    expect((await session.surfacesList()).map((s) => s.id)).toEqual(surfaces.map((s) => s.id))
  })

  it('lists webview guests as windows but never iframe targets', async () => {
    const { transport } = setup()
    const session = await transport.attach({ port: 9222 })

    expect((await session.windowsList()).map((w) => w.id)).toEqual(['H', 'V', 'W'])
  })

  it('keeps a surface id when its frame moves from in-process to out-of-process', async () => {
    const { server, transport, setTargets, setHostTree } = setup()
    const session = await transport.attach({ port: 9222 })
    const before = byUrl(await session.surfacesList(), '/same.html')

    setHostTree({ frame: { id: 'H', url: HOST } })
    setTargets([
      ...DEFAULT_TARGETS,
      target('S', 'iframe', 'http://localhost:4000/same-moved.html', 'H'),
    ])
    const after = await session.surfacesList()
    const moved = byUrl(after, 'same-moved.html')
    expect(moved.id).toBe(before.id)

    await session.activateSurface(moved.id)
    await session.evaluate('renderer', 'return 1')
    const evals = server.sentTo('page/S', 'Runtime.evaluate')
    expect(evals).toHaveLength(1)
    expect(evals[0]?.params?.['contextId']).toBeUndefined()
  })

  it('lists an iframe whose parent is unknown as an undriveable root', async () => {
    const { transport, setTargets } = setup()
    const session = await transport.attach({ port: 9222 })
    setTargets([target('H', 'page', HOST), target('X', 'iframe', 'http://x.test/', 'GONE')])

    const orphan = byUrl(await session.surfacesList(), 'x.test')
    expect(orphan).toMatchObject({ kind: 'frame', capabilities: { interaction: false } })
    expect(orphan.parentId).toBeUndefined()
    await expect(session.activateSurface(orphan.id)).rejects.toMatchObject({
      code: 'SURFACE_UNSUPPORTED',
    })
  })
})

describe('CDP surface selection', () => {
  it('evaluates in an in-process frame through its main-world context', async () => {
    const { server, transport, context } = setup()
    const session = await transport.attach({ port: 9222 })
    const nested = byUrl(await session.surfacesList(), 'nested-same')
    context('H', 'S2', 99, false)
    context('H', 'S2', 7)

    await expect(session.activateSurface(nested.id)).resolves.toMatchObject({
      id: nested.id,
      active: true,
    })
    await expect(session.evaluate('renderer', 'return 1')).resolves.toBe('ok')

    const evals = server.sentTo('page/H', 'Runtime.evaluate')
    expect(evals.at(-1)?.params?.['contextId']).toBe(7)
    await expect(session.activeSurface()).resolves.toMatchObject({ id: nested.id, kind: 'frame' })
  })

  it('waits for a frame context that appears mid-navigation', async () => {
    const { server, transport, context } = setup()
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), '/same.html').id)

    setTimeout(() => context('H', 'S', 11), 120)
    await expect(session.evaluate('renderer', 'return 1')).resolves.toBe('ok')
    expect(server.sentTo('page/H', 'Runtime.evaluate').at(-1)?.params?.['contextId']).toBe(11)
  })

  it('evaluates with expectedSurfaceId only while that surface is active', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })
    const cross = byUrl(await session.surfacesList(), 'nested-cross')
    await session.activateSurface(cross.id)
    await expect(
      session.evaluate('renderer', 'return 1', undefined, { expectedSurfaceId: cross.id }),
    ).resolves.toBe('ok')
    const sent = server.sentTo('page/O2', 'Runtime.evaluate').length

    const root = (await session.surfacesList())[0]
    if (root === undefined) throw new Error('no root surface')
    await session.activateSurface(root.id)
    await expect(
      session.evaluate('renderer', 'return 1', undefined, { expectedSurfaceId: cross.id }),
    ).rejects.toMatchObject({
      code: 'SURFACE_NOT_ACTIVE',
      details: { surfaceId: cross.id, activeSurfaceId: root.id },
    })
    await expect(
      session.evaluate('main', 'return 1', undefined, { expectedSurfaceId: root.id }),
    ).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
    expect(server.sentTo('page/O2', 'Runtime.evaluate')).toHaveLength(sent)
    await expect(session.activeSurface()).resolves.toMatchObject({ id: root.id })
  })

  it('refuses a pinned evaluation as not-active when the newly selected frame closed', async () => {
    const { transport, setTargets } = setup()
    const session = await transport.attach({ port: 9222 })
    const surfaces = await session.surfacesList()
    const root = surfaces[0]
    if (root === undefined) throw new Error('no root surface')
    const cross = byUrl(surfaces, 'nested-cross')
    await session.activateSurface(cross.id)
    setTargets(DEFAULT_TARGETS.filter((entry) => entry['id'] !== 'O2'))

    await expect(
      session.evaluate('renderer', 'return 1', undefined, { expectedSurfaceId: root.id }),
    ).rejects.toMatchObject({
      code: 'SURFACE_NOT_ACTIVE',
      details: { surfaceId: root.id, activeSurfaceId: cross.id },
    })
  })

  it('does not fall back to another window for a pinned evaluation', async () => {
    const { server, transport, setTargets } = setup()
    const session = await transport.attach({ port: 9222 })
    const surfaces = await session.surfacesList()
    const cross = byUrl(surfaces, 'cross.html')
    await session.activateSurface(cross.id)
    setTargets([target('V', 'page', 'http://127.0.0.1:4000/view.html')])

    await expect(
      session.evaluate('renderer', 'return 1', undefined, { expectedSurfaceId: cross.id }),
    ).rejects.toMatchObject({ code: 'SURFACE_CLOSED', details: { surfaceId: cross.id } })
    expect(server.sentTo('page/V', 'Runtime.evaluate')).toHaveLength(0)
    // The next unpinned call still recovers to the live window.
    await expect(session.activeSurface()).resolves.toMatchObject({
      id: byUrl(surfaces, 'view.html').id,
    })
  })

  it('refuses a pinned evaluation when the selection moves while its frame context resolves', async () => {
    const { server, transport, context } = setup()
    const session = await transport.attach({ port: 9222 })
    const surfaces = await session.surfacesList()
    const root = surfaces[0]
    if (root === undefined) throw new Error('no root surface')
    const same = byUrl(surfaces, '/same.html')
    await session.activateSurface(same.id)

    const pending = session.evaluate('renderer', 'return 1', undefined, {
      expectedSurfaceId: same.id,
    })
    const settled = pending.catch((error: unknown) => error)
    await new Promise((resolve) => setTimeout(resolve, 40))
    await session.activateSurface(root.id)
    context('H', 'S', 11)

    await expect(settled).resolves.toMatchObject({
      code: 'SURFACE_NOT_ACTIVE',
      details: { surfaceId: same.id, activeSurfaceId: root.id },
    })
    expect(
      server
        .sentTo('page/H', 'Runtime.evaluate')
        .filter((call) => call.params?.['contextId'] === 11),
    ).toHaveLength(0)
  })

  it('evaluates in an out-of-process frame on its own socket', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), 'nested-cross').id)

    await session.evaluate('renderer', 'return 1')

    const evals = server.sentTo('page/O2', 'Runtime.evaluate')
    expect(evals).toHaveLength(1)
    expect(evals[0]?.params?.['contextId']).toBeUndefined()
  })

  it('selects a webview guest as the active window and drives it directly', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })
    const guest = byUrl(await session.surfacesList(), 'guest.html')

    await session.activateSurface(guest.id)
    await session.click('#go')

    expect((await session.windowsList()).find((w) => w.focused)?.id).toBe('W')
    expect(server.sentTo('page/W', 'Input.dispatchMouseEvent')[0]?.params).toMatchObject({
      type: 'mouseMoved',
      x: 10,
      y: 20,
    })
    expect(server.sentTo('', 'DOM.getFrameOwner')).toHaveLength(0)
  })

  it('switching windows resets the selection to the window root', async () => {
    const { transport } = setup()
    const session = await transport.attach({ port: 9222 })
    const surfaces = await session.surfacesList()
    await session.activateSurface(byUrl(surfaces, 'cross.html').id)

    await session.activateWindow({ kind: 'id', id: 'V' })

    await expect(session.activeSurface()).resolves.toMatchObject({
      id: byUrl(surfaces, 'view.html').id,
      kind: 'other',
    })
  })
})

describe('CDP frame input', () => {
  it('clicks an in-process frame through the window target at the owner offset', async () => {
    const { server, transport, context } = setup()
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), 'nested-same').id)
    context('H', 'S2', 7)

    await session.click('#go')

    expect(server.sentTo('page/H', 'Input.dispatchMouseEvent').map((f) => f.params)).toEqual([
      { type: 'mouseMoved', x: 110, y: 60, button: 'none' },
      { type: 'mousePressed', x: 110, y: 60, button: 'left', clickCount: 1 },
      { type: 'mouseReleased', x: 110, y: 60, button: 'left', clickCount: 1 },
    ])
  })

  it('sums owner offsets across nested out-of-process frames', async () => {
    const { server, transport } = setup()
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), 'nested-cross').id)

    await session.click('#go')

    expect(server.sentTo('page/O', 'DOM.getFrameOwner')[0]?.params).toEqual({ frameId: 'O2' })
    expect(server.sentTo('page/H', 'DOM.getFrameOwner')[0]?.params).toEqual({ frameId: 'O' })
    expect(server.sentTo('page/O2', 'Input.dispatchMouseEvent')).toHaveLength(0)
    expect(server.sentTo('page/H', 'Input.dispatchMouseEvent')[0]?.params).toMatchObject({
      x: 30,
      y: 220,
    })
  })

  it('waits for a moving frame to stop before it presses', async () => {
    const { server, transport } = setup()
    const tops = [120, 60, 30, 30]
    server.respond('DOM.getBoxModel', () => {
      const y = tops.length > 1 ? tops.shift() : tops[0]
      return { model: { content: [0, y, 300, y] } }
    })
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), '/cross.html').id)

    await session.click('#go', { timeoutMs: 30_000 })

    const sent = server.sentTo('page/H', 'Input.dispatchMouseEvent').map((f) => f.params?.['y'])
    expect(sent).toEqual([50, 50, 50])
  })

  it.each(['nested-same', 'nested-cross'])(
    'reports a press that a %s frame did not see, unless a nested frame or a new page got it',
    async (frame) => {
      const { transport, context, setMoves, setPressed } = setup()
      const session = await transport.attach({ port: 9222 })
      const surface = byUrl(await session.surfacesList(), frame)
      await session.activateSurface(surface.id)
      context('H', 'S2', 7)

      setPressed({})
      await expect(session.click('#go')).rejects.toMatchObject({
        code: 'POINTER_UNCONFIRMED',
        details: { selector: '#go', surface_id: surface.id, outcome: 'unseen' },
      })
      setMoves([{ arrived: true, nested: true }])
      await expect(session.click('#go')).resolves.toBeUndefined()
      setMoves([{ arrived: true }])
      setPressed(null)
      await expect(session.click('#go')).resolves.toBeUndefined()
    },
  )

  it('moves again until the pointer reaches the frame', async () => {
    const { server, transport, setMoves } = setup()
    setMoves([{ arrived: false }, { arrived: false }, { arrived: true }])
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), 'nested-cross').id)

    await session.click('#go')

    expect(
      server.sentTo('page/H', 'Input.dispatchMouseEvent').map((f) => f.params?.['type']),
    ).toEqual(['mouseMoved', 'mouseMoved', 'mouseMoved', 'mousePressed', 'mouseReleased'])
  })

  it('refuses to press when the pointer never reaches the frame', async () => {
    const { server, transport, setMoves } = setup()
    setMoves([{ arrived: false }])
    const session = await transport.attach({ port: 9222 })
    const nested = byUrl(await session.surfacesList(), 'nested-cross')
    await session.activateSurface(nested.id)

    await expect(session.click('#go', { timeoutMs: 0 })).rejects.toMatchObject({
      code: 'POINTER_NOT_DELIVERED',
      details: { selector: '#go', surface_id: nested.id, attempts: 10 },
    })
    const sent = server.sentTo('page/H', 'Input.dispatchMouseEvent').map((f) => f.params?.['type'])
    expect(sent).toHaveLength(10)
    expect(sent).not.toContain('mousePressed')
  })

  it('skips the delivery checks with force', async () => {
    const { server, transport, setMoves } = setup()
    setMoves([{ arrived: false }])
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), 'nested-cross').id)

    await session.click('#go', { force: true })

    const sent = server.sentTo('page/H', 'Input.dispatchMouseEvent').map((f) => f.params?.['type'])
    expect(sent).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased'])
    const evals = server.sent.map((f) => String(f.params?.['expression']))
    expect(evals.some((e) => e.includes('pressed: action.pressed'))).toBe(false)
    expect(evals.some((e) => e.includes('"press":true'))).toBe(false)
  })

  it('does not fail a hover that lost its frame', async () => {
    const { transport, setMoves } = setup()
    setMoves([new Error('Inspected target navigated or closed')])
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), 'nested-cross').id)

    await expect(session.hover('#go')).resolves.toBeUndefined()
  })

  it.each(['nested-same', 'nested-cross'])(
    'refuses a %s target under a cover in the window document and names the cover',
    async (frame) => {
      const { server, transport, context, setMoves, setFrameCover } = setup()
      setMoves([{ arrived: false }])
      setFrameCover('div#backdrop')
      const session = await transport.attach({ port: 9222 })
      await session.activateSurface(byUrl(await session.surfacesList(), frame).id)
      context('H', 'S2', 7)

      const refusal = { code: 'POINTER_NOT_DELIVERED', details: { covered_by: 'div#backdrop' } }
      await expect(session.click('#go', { timeoutMs: 0 })).rejects.toMatchObject(refusal)
      await expect(session.hover('#go', { timeoutMs: 0 })).rejects.toMatchObject(refusal)
      const sent = server
        .sentTo('page/H', 'Input.dispatchMouseEvent')
        .map((f) => f.params?.['type'])
      expect(sent).not.toContain('mousePressed')
    },
  )

  it('presses a target over a nested frame unless something is on top of its own frame', async () => {
    const { server, transport, setMoves, setFrameCover } = setup()
    setMoves([{ arrived: false, nested: true }])
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), 'nested-cross').id)

    await session.click('#go', { timeoutMs: 0 })
    // Every document around the frame is asked, at the point in that frame's own viewport.
    const asked = (id: string) =>
      server.sentTo(`page/${id}`, 'Runtime.callFunctionOn').map((f) => f.params)
    expect(asked('O')[0]).toMatchObject({
      objectId: 'node-201',
      arguments: [{ value: 10 }, { value: 20 }],
    })
    expect(asked('H')[0]).toMatchObject({
      objectId: 'node-103',
      arguments: [{ value: 20 }, { value: 50 }],
    })

    setFrameCover('iframe#modal')
    await expect(session.click('#go', { timeoutMs: 0 })).rejects.toMatchObject({
      details: { covered_by: 'iframe#modal' },
    })
    const sent = server.sentTo('page/H', 'Input.dispatchMouseEvent').map((f) => f.params?.['type'])
    expect(sent.filter((type) => type === 'mousePressed')).toHaveLength(1)
  })

  it('focuses a frame before dispatching keys on its window', async () => {
    const { server, transport, context } = setup()
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), 'nested-same').id)
    context('H', 'S2', 7)

    await session.press('a')

    const focus = server
      .sentTo('page/H', 'Runtime.evaluate')
      .find((f) => String(f.params?.['expression']).includes('window.focus()'))
    expect(focus?.params?.['contextId']).toBe(7)
    expect(server.sentTo('page/H', 'Input.dispatchKeyEvent')).toHaveLength(2)
  })

  it('resolves file inputs in an in-process frame through its context', async () => {
    const { server, transport, context } = setup()
    server.respond('Runtime.evaluate', () => ({ result: { objectId: 'file-input' } }))
    const session = await transport.attach({ port: 9222 })
    await session.activateSurface(byUrl(await session.surfacesList(), 'nested-same').id)
    context('H', 'S2', 7)

    await session.setInputFiles('#upload', ['/tmp/a.txt'])

    expect(server.sentTo('page/H', 'Runtime.evaluate').at(-1)?.params?.['contextId']).toBe(7)
    expect(server.sentTo('page/H', 'DOM.setFileInputFiles')[0]?.params).toEqual({
      files: ['/tmp/a.txt'],
      objectId: 'file-input',
    })
    expect(server.sentTo('page/H', 'DOM.getDocument')).toHaveLength(0)
  })
})

describe('CDP surface lifecycle', () => {
  it('tombstones a detached frame and distinguishes unknown ids', async () => {
    const { transport, setHostTree } = setup()
    const session = await transport.attach({ port: 9222 })
    const same = byUrl(await session.surfacesList(), '/same.html')
    await session.activateSurface(same.id)

    setHostTree({ frame: { id: 'H', url: HOST } })

    await expect(session.activeSurface()).rejects.toMatchObject({ code: 'SURFACE_CLOSED' })
    await expect(session.activateSurface(same.id)).rejects.toMatchObject({
      code: 'SURFACE_CLOSED',
    })
    await expect(session.activateSurface('never-seen')).rejects.toMatchObject({
      code: 'SURFACE_NOT_FOUND',
    })
    expect((await session.surfacesList()).some((s) => s.id === same.id)).toBe(false)
  })

  it('falls back to a live window root when the selected frame window closes', async () => {
    const { transport, setTargets } = setup()
    const session = await transport.attach({ port: 9222 })
    const surfaces = await session.surfacesList()
    await session.activateSurface(byUrl(surfaces, 'cross.html').id)

    setTargets([target('V', 'page', 'http://127.0.0.1:4000/view.html')])

    await expect(session.activeSurface()).resolves.toMatchObject({
      id: byUrl(surfaces, 'view.html').id,
      active: true,
    })
  })

  it('drops a stale frame selection when a reconnect restores the window under a new id', async () => {
    const { server, transport, setTargets, setHostTree } = setup()
    const session = await transport.attach({ port: 9222 })
    const surfaces = await session.surfacesList()
    await session.activateSurface(byUrl(surfaces, 'same.html').id)

    // The app restarted: same window url, new target and frame ids, frames not loaded yet.
    setTargets([target('H2', 'page', HOST)])
    setHostTree({ frame: { id: 'H2', url: HOST } })
    server.closeSockets('browser')

    await expect(session.activeSurface()).resolves.toMatchObject({ url: HOST, active: true })
  })
})
