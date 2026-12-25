/**
 * Real-Electron CDP lifecycle smoke — launches an executable-only fixture through
 * the transport-owned endpoint and also spawns the fixture with
 * `--remote-debugging-port=0` for attach coverage. Drives the REAL CDP transport
 * end to end through the dispatcher, including default-surface snapshot/find,
 * renderer eval, console/network capture, platform editing chords, covered
 * pointer targets, detach
 * ownership, and process reaping.
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1` (and the `electron` devDep binary
 * is installed). Skipped by default so `pnpm test` stays fast and headless-CI-safe.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, describe, expect, it, vi } from 'vite-plus/test'

import { type ErrorResponse, type SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { NOOP_LOGGER } from '../src/server/logger.js'
import { createServer } from '../src/server/server.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { attachTool } from '../src/tools/lifecycle/attach.js'
import { CDPTransport } from '../src/transports/cdp.js'
import { killProcessTree } from '../src/transports/process-tree.js'
import { type TransportSession } from '../src/transports/types.js'
import {
  clickTool,
  dragTool,
  hoverTool,
  keyboardTypeTool,
  keyTool,
  typeTool,
} from '../src/tools/interaction/index.js'
import { EVAL_TOOLS } from '../src/tools/eval/index.js'
import { detachTool, infoTool, launchTool, stopTool } from '../src/tools/lifecycle/index.js'
import { findTool, snapshotTool } from '../src/tools/snapshot/index.js'
import { waitForSelectorTool } from '../src/tools/wait/index.js'
import { expectListClicks } from './helpers/pointer-scenarios.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'minimal-electron',
  'main.js',
)

let child: ChildProcess | undefined

afterAll(() => {
  if (child !== undefined && child.exitCode === null) child.kill('SIGKILL')
})

/** Spawn the fixture with a random debugging port and resolve the advertised ws URL. */
async function spawnWithCdp(): Promise<{ readonly cdpUrl: string; readonly proc: ChildProcess }> {
  const electronPath = (await import('electron')).default as unknown as string
  // A window that others cover draws no frames, and then the browser answers no mouse input.
  const flags = ['--remote-debugging-port=0', '--disable-backgrounding-occluded-windows']
  const proc = spawn(electronPath, [FIXTURE_MAIN, ...flags], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  child = proc
  const cdpUrl = await new Promise<string>((resolve, reject) => {
    let stderr = ''
    const timer = setTimeout(
      () => reject(new Error(`DevTools endpoint never appeared on stderr:\n${stderr}`)),
      20_000,
    )
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr)
      if (match?.[1] !== undefined) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Electron exited (${code}) before advertising DevTools:\n${stderr}`))
    })
  })
  return { cdpUrl, proc }
}

/** Electron advertises DevTools before the window navigates, so an attach can land on about:blank. */
async function waitForFixturePage(session: Pick<TransportSession, 'evaluate'>): Promise<void> {
  await expect
    .poll(
      () =>
        session.evaluate<boolean>(
          'renderer',
          'return document.readyState === "complete" && document.querySelector("#name") !== null;',
        ),
      { timeout: 10_000 },
    )
    .toBe(true)
}

describe('CDP attach smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'disconnects a late cancelled attach while the existing app stays usable',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()
      const sessions = new SessionManager()
      const transport = new CDPTransport()
      const attach = transport.attach.bind(transport)
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let connected!: () => void
      const ready = new Promise<void>((resolve) => {
        connected = resolve
      })
      let live: Awaited<ReturnType<typeof attach>> | undefined
      vi.spyOn(transport, 'attach').mockImplementation(async (opts) => {
        live = await attach(opts)
        vi.spyOn(live, 'detach')
        connected()
        await gate
        return live
      })
      const stopped = vi.spyOn(transport, 'stop')
      const dispatcher = new Dispatcher({
        sessions,
        transports: new TransportRegistry({ transports: [transport] }),
      })
      dispatcher.register(attachTool)
      const controller = new AbortController()
      const pending = dispatcher.dispatch(
        'electron_attach',
        { cdpUrl, pid: proc.pid },
        { signal: controller.signal },
      )
      try {
        await Promise.race([
          ready,
          pending.then((result) => {
            throw new Error(`Attach ended before the test gate: ${JSON.stringify(result)}`)
          }),
        ])
        controller.abort()
        expect(await pending).toMatchObject({ code: 'OPERATION_CANCELLED' })
        release()
        await vi.waitFor(() => expect(live?.detach).toHaveBeenCalledTimes(1))
        expect(sessions.size).toBe(0)
        expect(stopped).not.toHaveBeenCalled()
        const recovered = await new CDPTransport().attach({ cdpUrl })
        try {
          await waitForFixturePage(recovered)
          await expect(recovered.evaluate('renderer', 'return document.title')).resolves.toBeTypeOf(
            'string',
          )
          expect(proc.exitCode).toBeNull()
        } finally {
          await recovered.detach()
        }
      } finally {
        release()
        controller.abort()
        await pending
        await live?.detach()
        if (proc.exitCode === null) proc.kill('SIGKILL')
      }
    },
    60000,
  )

  it.skipIf(!RUN_E2E)(
    'preserves the running app after window discovery fails during attach',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()
      const sessions = new SessionManager()
      const transport = new CDPTransport({
        fetchJson: async () => {
          throw new Error('discovery unavailable')
        },
      })
      const dispatcher = new Dispatcher({
        sessions,
        transports: new TransportRegistry({ transports: [transport] }),
      })
      dispatcher.register(attachTool)
      try {
        const response = await dispatcher.dispatch('electron_attach', { cdpUrl })
        expect(response).toMatchObject({ ok: false, code: 'CDP_DISCONNECTED' })
        expect(sessions.size).toBe(0)
        // Reattach and read from the same real process: a pid liveness check alone
        // could pass while Browser.close is still asynchronously shutting it down.
        const recovered = await new CDPTransport().attach({ cdpUrl })
        try {
          expect((await recovered.windowsList()).length).toBeGreaterThan(0)
          await waitForFixturePage(recovered)
          await expect(recovered.evaluate('renderer', 'return document.title')).resolves.toBeTypeOf(
            'string',
          )
          expect(proc.exitCode).toBeNull()
        } finally {
          await recovered.detach()
        }
      } finally {
        if (proc.exitCode === null) proc.kill('SIGKILL')
      }
    },
    30_000,
  )

  it.skipIf(!RUN_E2E)(
    'launches an executable-only app over CDP, snapshots/finds its default page, and reaps it',
    async () => {
      const electronPath = (await import('electron')).default as unknown as string
      const sessions = new SessionManager()
      const dispatcher = new Dispatcher({
        sessions,
        snapshots: new SnapshotStore(),
        transports: new TransportRegistry(),
      })
      dispatcher.registerAll([launchTool, snapshotTool, findTool, detachTool, stopTool])

      let sessionId: string | undefined
      try {
        const launched = (await dispatcher.dispatch('electron_launch', {
          executablePath: electronPath,
          // A packaged binary embeds its app. Passing the fixture as an argument lets the stock
          // Electron dev dependency exercise the same executable-only CDP lifecycle in CI.
          args: [FIXTURE_MAIN],
          timeoutMs: 30_000,
          readyTimeoutMs: 10_000,
        })) as SuccessResponse & {
          readonly session_id: string
          readonly transport: string
          readonly launch_mode: string
          readonly renderer_ready: boolean
          readonly capabilities: { readonly canLaunch: boolean }
        }
        sessionId = launched.session_id
        expect(launched).toMatchObject({
          ok: true,
          transport: 'cdp',
          launch_mode: 'packaged',
          renderer_ready: true,
          capabilities: { canLaunch: true },
        })

        const snapshot = (await dispatcher.dispatch('electron_snapshot', {
          sessionId,
        })) as SuccessResponse & {
          readonly surface_id: string
          readonly snapshot: { readonly entries: readonly { readonly name: string }[] }
        }
        expect(snapshot.ok).toBe(true)
        expect(snapshot.surface_id).toBeTruthy()
        expect(
          snapshot.snapshot.entries.some((entry) =>
            entry.name.includes('Stagewright minimal fixture'),
          ),
        ).toBe(true)

        const found = await dispatcher.dispatch('electron_find', {
          sessionId,
          role: 'button',
          name_exact: 'Ping',
        })
        expect(found).toMatchObject({ ok: true, count: 1, surface_id: snapshot.surface_id })

        const detached = await dispatcher.dispatch('electron_detach', { sessionId })
        expect(detached).toMatchObject({ ok: false, code: 'TRANSPORT_UNSUPPORTED' })
        expect(sessions.has(sessionId)).toBe(true)

        const stopped = await dispatcher.dispatch('electron_stop', { sessionId })
        expect(stopped).toMatchObject({ ok: true, stopped: true, escalated: false })
        expect(sessions.size).toBe(0)
        sessionId = undefined
      } finally {
        if (sessionId !== undefined && sessions.has(sessionId)) {
          await sessions.remove(sessionId, { force: true })
        }
      }
    },
    120_000,
  )

  it.skipIf(!RUN_E2E)(
    'detaches without terminating the attached Electron process',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()
      try {
        const sessions = new SessionManager()
        const dispatcher = new Dispatcher({
          sessions,
          snapshots: new SnapshotStore(),
          transports: new TransportRegistry(),
        })
        dispatcher.registerAll([attachTool, detachTool])
        const attached = (await dispatcher.dispatch('electron_attach', {
          cdpUrl,
        })) as SuccessResponse & { readonly session_id: string }
        expect(attached.ok).toBe(true)

        await expect(
          dispatcher.dispatch('electron_detach', { sessionId: attached.session_id }),
        ).resolves.toMatchObject({ ok: true, detached: true })
        expect(sessions.size).toBe(0)
        await new Promise((resolve) => setTimeout(resolve, 300))
        expect(proc.exitCode).toBeNull()
      } finally {
        if (proc.exitCode === null) proc.kill('SIGKILL')
      }
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'preserves an attached Electron process when the server closes',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()
      try {
        const server = await createServer({ logger: NOOP_LOGGER })
        const attached = (await server.dispatcher.dispatch('electron_attach', {
          cdpUrl,
          pid: proc.pid,
        })) as SuccessResponse & { readonly session_id: string }
        expect(attached.ok).toBe(true)

        await server.close()
        expect(server.sessions.size).toBe(0)
        expect(proc.exitCode).toBeNull()

        const reattached = await new CDPTransport().attach({ cdpUrl })
        try {
          expect((await reattached.windowsList()).length).toBeGreaterThan(0)
        } finally {
          await reattached.detach()
        }
      } finally {
        if (proc.pid !== undefined && proc.exitCode === null) {
          await killProcessTree(proc.pid).catch(() => {
            proc.kill('SIGKILL')
          })
        }
      }
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'attaches over CDP, lists windows, evaluates, captures console, and stops',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()

      const sessions = new SessionManager()
      const dispatcher = new Dispatcher({
        sessions,
        snapshots: new SnapshotStore(),
        transports: new TransportRegistry(),
      })
      dispatcher.registerAll([attachTool, stopTool])

      // electron_attach routes through requireCapability('canAttach') → the CDP transport.
      const attached = (await dispatcher.dispatch('electron_attach', {
        cdpUrl,
      })) as SuccessResponse & {
        session_id: string
        transport: string
        windows: readonly { readonly title: string }[]
      }
      expect(attached.ok).toBe(true)
      expect(attached.transport).toBe('cdp')
      expect(attached.windows.length).toBeGreaterThan(0)

      // Renderer evaluation over the pooled page connection (awaitPromise path).
      const session = sessions.get(attached.session_id)?.session
      if (session === undefined) throw new Error('attach returned no session')
      await waitForFixturePage(session)
      await expect(
        session.evaluate('renderer', 'return 40 + arg.delta;', { delta: 2 }),
      ).resolves.toBe(42)

      // Console capture: log in the renderer, then read the aggregated buffer.
      await session.evaluate('renderer', 'console.log("cdp-smoke-marker"); return true;')
      // The consoleAPICalled event is asynchronous; give it a short settle.
      await new Promise((resolve) => setTimeout(resolve, 500))
      const logs = await session.consoleLogs()
      expect(logs.entries.some((e) => e.text.includes('cdp-smoke-marker'))).toBe(true)

      // Stop must actually end the process (Browser.close), not just drop the socket.
      const stopped = await dispatcher.dispatch('electron_stop', {
        sessionId: attached.session_id,
      })
      expect(stopped).toMatchObject({ ok: true, stopped: true })
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null) {
          resolve()
          return
        }
        const timer = setTimeout(() => {
          proc.kill('SIGKILL')
          resolve()
        }, 10_000)
        proc.on('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
      expect(proc.exitCode).not.toBeNull()
    },
    120_000,
  )

  it.skipIf(!RUN_E2E)(
    'selects all and deletes a word in an input with the platform editing chords',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()
      const sessions = new SessionManager()
      const dispatcher = new Dispatcher({
        sessions,
        snapshots: new SnapshotStore(),
        transports: new TransportRegistry(),
      })
      dispatcher.registerAll([attachTool, typeTool, keyTool, keyboardTypeTool, stopTool])
      // On macOS these chords only work when the key event carries Chromium editing commands.
      const mac = process.platform === 'darwin'
      const selectAll = mac ? 'Meta+A' : 'Control+A'
      const deleteWord = mac ? 'Alt+Backspace' : 'Control+Backspace'
      try {
        const attached = (await dispatcher.dispatch('electron_attach', {
          cdpUrl,
        })) as SuccessResponse & { readonly session_id: string }
        expect(attached.ok).toBe(true)
        const sessionId = attached.session_id
        const session = sessions.get(sessionId)?.session
        if (session === undefined) throw new Error('attach returned no session')
        await waitForFixturePage(session)
        const field = () =>
          session.evaluate(
            'renderer',
            'const el = document.querySelector("#name"); return { value: el.value, start: el.selectionStart, end: el.selectionEnd };',
          ) as Promise<{ readonly value: string; readonly start: number; readonly end: number }>

        await expect(
          dispatcher.dispatch('electron_type', { sessionId, selector: '#name', text: 'old value' }),
        ).resolves.toMatchObject({ ok: true })
        await expect(
          dispatcher.dispatch('electron_key', { sessionId, selector: '#name', key: selectAll }),
        ).resolves.toMatchObject({ ok: true })
        expect(await field()).toEqual({ value: 'old value', start: 0, end: 'old value'.length })

        await expect(
          dispatcher.dispatch('electron_keyboard_type', { sessionId, text: 'new text' }),
        ).resolves.toMatchObject({ ok: true })
        expect((await field()).value).toBe('new text')

        await expect(
          dispatcher.dispatch('electron_key', { sessionId, key: deleteWord }),
        ).resolves.toMatchObject({ ok: true })
        expect((await field()).value).toBe('new ')

        await dispatcher.dispatch('electron_stop', { sessionId })
      } finally {
        if (proc.exitCode === null) proc.kill('SIGKILL')
      }
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'refuses a covered pointer target and still reaches every uncovered one',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()
      const sessions = new SessionManager()
      const dispatcher = new Dispatcher({
        sessions,
        snapshots: new SnapshotStore(),
        transports: new TransportRegistry(),
      })
      dispatcher.registerAll([attachTool, clickTool, hoverTool, dragTool])
      try {
        const attached = (await dispatcher.dispatch('electron_attach', {
          cdpUrl,
        })) as SuccessResponse & { readonly session_id: string }
        expect(attached.ok).toBe(true)
        const sessionId = attached.session_id
        const { session } = sessions.resolve(sessionId)
        await waitForFixturePage(session)

        /** Replace the page and log the ids each click passes through, target first. */
        const stage = (html: string, script = '') =>
          session.evaluate(
            'renderer',
            `document.body.setHTMLUnsafe(arg);
             window.__clicks = [];
             window.onclick = (e) => {
               const ids = e.composedPath().map((node) => node.id).filter(Boolean);
               window.__clicks.push(ids.join(' '));
             };
             ${script}; return true;`,
            html,
          )
        const clicks = () =>
          session.evaluate<readonly string[]>('renderer', 'return window.__clicks.splice(0);')
        const COVER = 'position:fixed;inset:0;background:#0003'
        const BACKDROP = `<div id="backdrop" role="dialog" aria-label="Confirm" style="${COVER}"></div>`
        const refused = { ok: false, code: 'POINTER_NOT_DELIVERED' }
        const pay = { sessionId, selector: '#pay', timeoutMs: 250 }

        await stage(`<button id="pay">Pay</button><p id="drop">Drop</p>${BACKDROP}`)
        const covered = (await dispatcher.dispatch('electron_click', pay)) as ErrorResponse
        expect(covered).toMatchObject({
          ...refused,
          details: { covered_by: 'div#backdrop[role=dialog]' },
        })
        expect(await dispatcher.dispatch('electron_hover', pay)).toMatchObject(refused)
        expect(
          await dispatcher.dispatch('electron_drag', { ...pay, targetSelector: '#drop' }),
        ).toMatchObject(refused)
        expect(await clicks()).toEqual([])
        await session.click('#pay', { force: true })
        expect(await clicks()).toEqual(['backdrop'])

        // The budget is generous: the click ends when the cover leaves, not when time runs out.
        let settled = false
        const waiting = session.click('#pay', { timeoutMs: 30_000 }).finally(() => {
          settled = true
        })
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(settled).toBe(false)
        await session.evaluate('renderer', 'document.querySelector("#backdrop").remove()')
        await waiting
        expect(await clicks()).toEqual(['pay'])

        // The page loads the saved state while the box is covered: a press would undo it.
        await stage(`<input id="agree" type="checkbox">${BACKDROP}`)
        const checking = session.setChecked('#agree', true, { timeoutMs: 30_000 })
        await new Promise((resolve) => setTimeout(resolve, 200))
        await session.evaluate(
          'renderer',
          `document.querySelector('#agree').checked = true;
           document.querySelector('#backdrop').remove()`,
        )
        await checking
        expect(
          await session.evaluate('renderer', 'return document.querySelector("#agree").checked'),
        ).toBe(true)
        expect(await clicks()).toEqual([])

        // A link inside the label takes the click instead of the box.
        await stage(
          `<label style="position:relative;display:block;width:90px">
             <input id="pay" type="checkbox" style="position:absolute;inset:0;opacity:0;z-index:-1">
             <a id="terms" href="#terms" style="display:block">Terms</a></label>`,
        )
        expect(await dispatcher.dispatch('electron_click', pay)).toMatchObject({
          ...refused,
          details: { covered_by: 'a#terms' },
        })
        expect(await clicks()).toEqual([])

        // The box scrolls its middle into view, so the first line is hidden above it.
        await stage(
          `<button id="above" style="display:block;height:70px">Above</button>
           <div style="width:120px;height:50px;overflow:auto">
             <a id="link" href="#l">${'word word word '.repeat(12)}</a></div>`,
        )
        await session.click('#link', { force: true })
        expect(await clicks()).toEqual(['link'])

        await stage(
          `<button id="pay">Pay</button><div id="card" hidden style="${COVER}"></div>`,
          `document.querySelector('#pay').onmousemove = () => {
             document.querySelector('#card').hidden = false;
           }`,
        )
        expect(await dispatcher.dispatch('electron_click', pay)).toMatchObject({
          ...refused,
          details: { covered_by: 'div#card' },
        })
        await stage('<button id="pay" style="position:fixed;left:-500px">Pay</button>')
        expect(await dispatcher.dispatch('electron_click', pay)).toMatchObject({
          ok: false,
          code: 'ELEMENT_NOT_VISIBLE',
        })
        expect(await clicks()).toEqual([])

        // Without a retry to hide it, the click must not leave before a smooth scroll ends.
        await stage(
          `<div style="height:60px;overflow:auto;scroll-behavior:smooth">
             <div style="height:3000px"></div><button id="pay">Pay</button></div>`,
        )
        await session.click('#pay', { force: true })
        expect(await clicks()).toEqual(['pay'])

        // Each entry: the page, the target, and the ids its click must pass through.
        const button = '<button id="t">Go</button>'
        const shadow = (html: string) => `<x-a><template shadowrootmode="open">${html}</template>`
        const slotted = '<button data-sw-ref="901"><slot></slot></button>'
        const reachable: readonly (readonly [string, string, string, string?])[] = [
          [`${button}<div style="${COVER};pointer-events:none"></div>`, '#t', 't'],
          ['<button id="t"><svg id="i"><rect width="99" height="99"/></svg></button>', '#i', 'i t'],
          ['<button id="t"><i id="i" style="pointer-events:none">x</i></button>', '#i', 't'],
          [
            '<div id="tab" role="tab"><i id="i" style="pointer-events:none">x</i></div>',
            '#i',
            'tab',
          ],
          [`<div id="host">${shadow(slotted)}text</x-a></div>`, '[data-sw-ref="901"]', 'host'],
          [
            `<div id="host">${shadow(slotted)}<b id="b">b</b></x-a></div>`,
            '[data-sw-ref="901"]',
            'b host',
          ],
          [
            `<div id="host">${shadow(`<x-b><template shadowrootmode="open">${slotted}</template><slot></slot></x-b>`)}text</x-a></div>`,
            '[data-sw-ref="901"]',
            'host',
          ],
          [
            `<label id="l" style="position:relative;display:block;width:90px;height:20px">
               <input id="t" type="checkbox" style="position:absolute;opacity:0">
               <span style="position:absolute;inset:0;background:#ccc"></span></label>`,
            '#t',
            'l',
          ],
          [
            '<p style="width:300px;text-align:right">zz <a id="t" href="#w">left part long<br>r</a></p>',
            '#t',
            't',
          ],
          [
            button,
            '#t',
            't',
            `document.querySelector('#t').addEventListener('mouseenter', (e) =>
               e.target.replaceWith(e.target.cloneNode(true)), { once: true })`,
          ],
          [
            `<div style="position:relative;overflow:hidden;width:200px;height:80px">
               <div id="t" style="position:absolute;width:5000px;height:4000px"></div></div>`,
            '#t',
            't',
          ],
          // The new node has no ref any more.
          [
            '<div id="w"><button data-sw-ref="901">Buy</button></div>',
            '[data-sw-ref="901"]',
            't w',
            `document.querySelector('#w').addEventListener('mouseover', (e) => {
               e.currentTarget.innerHTML = '<button id="t">Buy</button>';
             }, { once: true })`,
          ],
          [
            '<button id="t"><svg data-sw-ref="901" width="16" height="16"><rect width="16" height="16"/></svg></button>',
            '[data-sw-ref="901"]',
            't',
            `document.querySelector('#t').addEventListener('mouseenter', (e) => {
               e.target.innerHTML = '<b>x</b>';
             }, { once: true })`,
          ],
          // A code editor: a tiny textarea under the line it edits.
          [
            `<div id="editor" style="position:relative;width:200px;height:100px">
               <textarea data-sw-ref="901" style="position:absolute;left:20px;top:0;width:1px;height:18px;padding:0;border:0"></textarea>
               <div style="position:absolute;inset:0"><p id="line" style="margin:0">first line of code</p></div></div>`,
            '[data-sw-ref="901"]',
            'line editor',
          ],
          [
            `<div id="select" style="position:relative;width:150px;height:30px">
               <span style="position:absolute;inset:0"><input id="t" role="combobox"></span>
               <span id="value" style="position:relative;display:block;height:30px">Value</span></div>`,
            '#t',
            'value select',
          ],
          // A tooltip over the target that closes once the pointer leaves its trigger.
          [
            `<b id="trigger">?</b><div style="position:relative">${button}
               <i id="tip" style="position:absolute;inset:0;background:#ff0"></i></div>`,
            '#t',
            't',
            `document.querySelector('#trigger').onmouseleave = () =>
               document.querySelector('#tip').remove()`,
          ],
        ]
        for (const [html, selector, ids, script] of reachable) {
          // A pointer left on the target would hover it before the click does.
          await stage('<b id="away" style="position:fixed;right:0;bottom:0">x</b>')
          await session.hover('#away')
          await stage(html, script)
          if (html.includes('trigger')) await session.hover('#trigger')
          await clicks()
          await expect(session.click(selector, { timeoutMs: 5_000 }), html).resolves.toBeUndefined()
          expect((await clicks())[0], html).toBe(ids)
        }

        // The hover removes the row, so the next one moves under the pointer and matches too.
        for (const selector of ['[data-sw-ref="901"]', '.del', 'li:first-child button']) {
          await stage('<b id="away" style="position:fixed;right:0;bottom:0">x</b>')
          await session.hover('#away')
          await stage(
            `<ul><li id="ann">Ann <button class="del" data-sw-ref="901">Delete</button></li>
               <li id="bob">Bob <button class="del" data-sw-ref="902">Delete</button></li></ul>`,
            `document.querySelector('#ann button').onmouseover = () =>
               document.querySelector('#ann').remove()`,
          )
          expect(
            await dispatcher.dispatch('electron_click', { sessionId, selector, timeoutMs: 1_000 }),
            selector,
          ).toMatchObject({ ok: false, code: 'SELECTOR_NO_MATCH' })
          expect(await clicks(), selector).toEqual([])
        }

        await expectListClicks(session, 'the root page')
      } finally {
        await sessions.disposeAll().catch(() => {})
        if (proc.exitCode === null) proc.kill('SIGKILL')
      }
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'captures a stubbed renderer request over the CDP Network + Fetch domains',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()
      const sessions = new SessionManager()
      const dispatcher = new Dispatcher({
        sessions,
        snapshots: new SnapshotStore(),
        transports: new TransportRegistry(),
      })
      dispatcher.registerAll([attachTool, stopTool])
      const attached = (await dispatcher.dispatch('electron_attach', {
        cdpUrl,
      })) as SuccessResponse & {
        session_id: string
      }
      const session = sessions.get(attached.session_id)?.session
      if (session === undefined) throw new Error('attach returned no session')
      await waitForFixturePage(session)

      // Arm capture (with bodies), stub an unresolvable URL so the renderer fetch only succeeds via the
      // Fetch domain — a captured 200 proves the stub fired AND that a stubbed request is still captured
      // over CDP (capture and stubbing compose, as on Playwright).
      await session.startNetworkCapture({ urls: ['/api/'], captureBodies: true })
      await session.stubNetwork({
        urls: ['/api/probe'],
        fulfill: { status: 200, contentType: 'application/json', body: '{"cdp":true}' },
      })
      await session.evaluate(
        'renderer',
        'void fetch("https://stagewright.invalid/api/probe").then((r) => r.text()).catch(() => {}); return true;',
      )

      const deadline = Date.now() + 10_000
      let probe:
        | { readonly url: string; readonly status?: number; readonly responseBody?: string }
        | undefined
      while (Date.now() < deadline) {
        const { events } = await session.networkEvents()
        probe = events.find((e) => e.url.includes('/api/probe'))
        if (probe?.status === 200) break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      expect(probe, 'a stubbed /api/probe request should have been captured').toBeDefined()
      expect(probe?.status, JSON.stringify(probe)).toBe(200)
      expect(probe?.responseBody).toContain('"cdp":true')

      await session.clearNetworkStubs()
      await session.stopNetworkCapture()
      await dispatcher.dispatch('electron_stop', { sessionId: attached.session_id })
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null) {
          resolve()
          return
        }
        const timer = setTimeout(() => {
          proc.kill('SIGKILL')
          resolve()
        }, 10_000)
        proc.on('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
    120_000,
  )

  it.skipIf(!RUN_E2E)(
    'reports no main eval over CDP: eval_main is unsupported and electron_info degrades',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()
      const sessions = new SessionManager()
      const dispatcher = new Dispatcher({
        sessions,
        transports: new TransportRegistry({ transports: [new CDPTransport()] }),
        allowEval: true,
      })
      dispatcher.registerAll([attachTool, detachTool, infoTool, waitForSelectorTool, ...EVAL_TOOLS])
      try {
        const attached = (await dispatcher.dispatch('electron_attach', {
          cdpUrl,
        })) as SuccessResponse & { session_id: string }
        expect(attached.ok).toBe(true)
        const sessionId = attached.session_id
        const session = sessions.get(sessionId)?.session
        if (session === undefined) throw new Error('attach returned no session')
        await waitForFixturePage(session)

        await expect(
          dispatcher.dispatch('electron_eval_main', { sessionId, code: 'return 1' }),
        ).resolves.toMatchObject({ ok: false, code: 'TRANSPORT_UNSUPPORTED' })
        await expect(dispatcher.dispatch('electron_info', { sessionId })).resolves.toMatchObject({
          ok: true,
          transport: 'cdp',
          versions: { electron: null },
          capabilities: { supportsMainEval: false },
        })
        await expect(
          dispatcher.dispatch('electron_eval_renderer', { sessionId, code: 'return 1 + 1' }),
        ).resolves.toMatchObject({ ok: true, result: 2 })

        // A reload during the call is a navigation, not a runtime error; a real throw stays one.
        const navigated = await dispatcher.dispatch('electron_eval_renderer', {
          sessionId,
          code: 'location.reload(); await new Promise((resolve) => setTimeout(resolve, 5000)); return 1',
        })
        expect(navigated).toMatchObject({ ok: false, code: 'RENDERER_NAVIGATED', retryable: true })
        // The suggested next action settles the reloaded page.
        await expect(
          dispatcher.dispatch('electron_wait_for_selector', { sessionId, selector: 'body' }),
        ).resolves.toMatchObject({ ok: true })
        await expect(
          dispatcher.dispatch('electron_eval_renderer', {
            sessionId,
            code: "throw new Error('x')",
          }),
        ).resolves.toMatchObject({ ok: false, code: 'EVAL_RUNTIME_ERROR' })

        await dispatcher.dispatch('electron_detach', { sessionId })
      } finally {
        if (proc.exitCode === null) proc.kill('SIGKILL')
      }
    },
    30_000,
  )

  it.skipIf(!RUN_E2E)(
    'captures dialogs, console logs, and network traffic on a window opened after attach without touching it',
    async () => {
      const { cdpUrl, proc } = await spawnWithCdp()
      const session = await new CDPTransport().attach({ cdpUrl })
      try {
        const [initialWindow] = await session.windowsList()
        expect(initialWindow).toBeDefined()
        const initialId = initialWindow?.id
        await waitForFixturePage(session)

        await session.setDialogPolicy({ action: 'accept' })
        await session.startNetworkCapture({ urls: ['/api/'] })
        await session.stubNetwork({
          urls: ['/api/popup-probe'],
          fulfill: { status: 200, contentType: 'application/json', body: '{"popup":true}' },
        })

        // Open a second window from window 1; never list, switch to, or eval against window 2.
        await session.evaluate(
          'renderer',
          `return await new Promise((resolve, reject) => {
            const popup = window.open(location.href, 'stagewright-popup');
            if (!popup) return reject(new Error('window.open returned null'));
            window.__swPopup = popup;
            popup.addEventListener('load', () => resolve(true), { once: true });
          });`,
        )

        // Wait briefly for the newly created target socket to finish enabling capture domains,
        // then fire console, network, and a synchronous confirm() directly on the new window.
        await expect
          .poll(async () => {
            await session.evaluate(
              'renderer',
              'window.__swPopup.console.log("after-attach-probe"); return true;',
            )
            const { entries } = await session.consoleLogs()
            return entries.some(
              (entry) => entry.text.includes('after-attach-probe') && entry.windowId !== initialId,
            )
          })
          .toBe(true)

        const confirmed = await session.evaluate<boolean>(
          'renderer',
          `void window.__swPopup.fetch('https://stagewright.invalid/api/popup-probe')
            .then((r) => r.text())
            .catch(() => {});
          return window.__swPopup.confirm('popup-dialog-check');`,
        )
        expect(confirmed).toBe(true)

        await expect
          .poll(async () => {
            const { entries } = await session.dialogEvents()
            return entries.find(
              (entry) =>
                entry.message === 'popup-dialog-check' &&
                entry.action === 'accept' &&
                entry.windowId !== initialId,
            )
          })
          .toBeDefined()

        await expect
          .poll(async () => {
            const { events } = await session.networkEvents()
            return events.find(
              (event) =>
                event.url.includes('/api/popup-probe') &&
                event.status === 200 &&
                event.windowId !== initialId,
            )
          })
          .toBeDefined()

        await session.evaluate('renderer', 'window.__swPopup?.close(); return true;')
        await session.clearNetworkStubs()
        await session.stopNetworkCapture()
      } finally {
        await session.detach().catch(() => {})
        if (proc.exitCode === null) proc.kill('SIGKILL')
      }
    },
    60_000,
  )
})
