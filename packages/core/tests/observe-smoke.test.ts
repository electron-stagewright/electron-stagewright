/**
 * Real-Electron observe smoke — proves `electron_screenshot` writes a real PNG,
 * `electron_console_logs` captures a real renderer console message, and
 * `electron_dialog_handler` auto-responds to real native dialogs end to end (none
 * of which is reproducible under JSDOM, which has no renderer or layout).
 *
 * Opt-in: runs only when `STAGEWRIGHT_E2E=1` (and `electron` + `playwright` are
 * installed with their binaries). Skipped by default. Run it locally with:
 *
 *   pnpm -F @electron-stagewright/core add -D electron playwright
 *   pnpm test:real
 *
 * The captured PNG is written under output/review/observe-smoke/ (gitignored) so
 * the operator can open it during review.
 *
 * @module
 */

import { mkdir, stat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client, InMemoryTransport, type CallToolResult } from '@modelcontextprotocol/client'
import { afterAll, describe, expect, it } from 'vite-plus/test'

import { type SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { createServer } from '../src/server/server.js'
import { SessionManager } from '../src/server/session-manager.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { clickTool } from '../src/tools/interaction/index.js'
import { launchTool, stopTool } from '../src/tools/lifecycle/index.js'
import { OBSERVE_TOOLS } from '../src/tools/observe/index.js'
import { PlaywrightElectronTransport } from '../src/transports/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_MAIN = path.join(HERE, 'fixtures', 'minimal-electron', 'main.js')
const ARTIFACT_DIR = path.join(HERE, '..', '..', '..', 'output', 'review', 'observe-smoke')

const sessions = new SessionManager()

afterAll(async () => {
  await sessions.disposeAll()
})

describe('observe smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'captures screenshot evidence through the testing tool profile',
    async () => {
      await mkdir(ARTIFACT_DIR, { recursive: true })
      const server = await createServer({
        toolProfile: 'testing',
        screenshotDir: ARTIFACT_DIR,
        transports: new TransportRegistry({ transports: [new PlaywrightElectronTransport()] }),
      })
      const client = new Client({ name: 'portable-screenshot-smoke', version: '1.0.0' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.mcp.connect(serverTransport), client.connect(clientTransport)])
      try {
        await client.listTools()
        expect(server.dispatcher.has('electron_screenshot')).toBe(true)
        const launched = await server.dispatcher.dispatch('electron_launch', {
          main: FIXTURE_MAIN,
        })
        const sessionId = (launched as SuccessResponse & { session_id: string }).session_id

        for (const format of ['png', 'jpeg'] as const) {
          const result = (await client.callTool({
            name: 'electron_screenshot',
            arguments: { sessionId, fullPage: true, format },
          })) as CallToolResult
          const shot = result.structuredContent as { path: string; bytes: number }
          expect(result.isError).toBe(false)
          expect(path.dirname(shot.path)).toBe(ARTIFACT_DIR)
          expect(shot.bytes).toBeGreaterThan(0)
          expect((await stat(shot.path)).size).toBe(shot.bytes)
          const link = result.content.find((content) => content.type === 'resource_link')
          if (link?.type !== 'resource_link') throw new Error('Expected portable screenshot')
          expect(link.mimeType).toBe(`image/${format}`)
          const resource = await client.readResource({ uri: link.uri })
          const content = resource.contents[0]
          if (content === undefined || !('blob' in content) || typeof content.blob !== 'string')
            throw new Error('Expected image content')
          expect(Buffer.from(content.blob, 'base64')).toEqual(await readFile(shot.path))
        }

        const stopped = await server.dispatcher.dispatch('electron_stop', { sessionId })
        expect(stopped.ok).toBe(true)
      } finally {
        await client.close()
        await server.close()
      }
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'writes a PNG screenshot and captures a console log from a live renderer',
    async () => {
      await mkdir(ARTIFACT_DIR, { recursive: true })
      const transports = new TransportRegistry({ transports: [new PlaywrightElectronTransport()] })
      const dispatcher = new Dispatcher({ sessions, transports })
      dispatcher.registerAll([launchTool, stopTool, clickTool, ...OBSERVE_TOOLS])

      const launched = await dispatcher.dispatch('electron_launch', { main: FIXTURE_MAIN })
      const sessionId = (launched as SuccessResponse & { session_id: string }).session_id

      const shot = (await dispatcher.dispatch('electron_screenshot', {
        sessionId,
        path: path.join(ARTIFACT_DIR, 'fixture.png'),
        fullPage: true,
      })) as SuccessResponse & { path: string; bytes: number }
      expect(shot.bytes).toBeGreaterThan(0)
      expect((await stat(shot.path)).size).toBe(shot.bytes)

      // Click logs to the console; then read it back through the capture buffer.
      await dispatcher.dispatch('electron_click', { sessionId, selector: '#log' })
      const logs = (await dispatcher.dispatch('electron_console_logs', {
        sessionId,
        match: 'stagewright-console-probe',
      })) as SuccessResponse & { count: number }
      expect(logs.count).toBeGreaterThanOrEqual(1)

      // Arm accept, trigger a real confirm() and alert(), then read the captured
      // dialog events back. The clicks only resolve because the session's dialog
      // listener auto-responds. (Electron has no window.prompt(), so prompt-text
      // handling is exercised in the unit tests, not here.)
      await dispatcher.dispatch('electron_dialog_handler', { sessionId, action: 'accept' })
      await dispatcher.dispatch('electron_click', { sessionId, selector: '#confirm' })
      await dispatcher.dispatch('electron_click', { sessionId, selector: '#alert' })
      const dialogs = (await dispatcher.dispatch('electron_dialog_handler', {
        sessionId,
      })) as SuccessResponse & {
        count: number
        entries: { type: string; action: string }[]
      }
      expect(dialogs.count).toBeGreaterThanOrEqual(2)
      expect(dialogs.entries.map((e) => e.type)).toEqual(
        expect.arrayContaining(['confirm', 'alert']),
      )
      const confirmed = dialogs.entries.find((e) => e.type === 'confirm')
      expect(confirmed?.action).toBe('accept')

      const stopped = await dispatcher.dispatch('electron_stop', { sessionId })
      expect(stopped.ok).toBe(true)
      expect(sessions.size).toBe(0)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'records a ~2s live renderer animation to a valid .mov, handles mid-recording resize, and finalizes on session stop',
    async () => {
      await mkdir(ARTIFACT_DIR, { recursive: true })
      const server = await createServer({
        toolProfile: 'testing',
        allowEval: { main: false, renderer: true },
        screenshotDir: ARTIFACT_DIR,
        transports: new TransportRegistry({ transports: [new PlaywrightElectronTransport()] }),
      })
      try {
        const launched = await server.dispatcher.dispatch('electron_launch', {
          main: FIXTURE_MAIN,
        })
        expect(launched.ok).toBe(true)
        const sessionId = (launched as SuccessResponse & { session_id: string }).session_id

        // Drive a ~2s rAF animation in the renderer so Chromium emits multiple compositor frames.
        const animPath = path.join(ARTIFACT_DIR, 'animation.mov')
        const recStart = await server.dispatcher.dispatch('electron_record_start', {
          sessionId,
          path: animPath,
          fps: 10,
        })
        expect(recStart.ok).toBe(true)

        await server.dispatcher.dispatch('electron_eval_renderer', {
          sessionId,
          code: `
            const box = document.createElement('div');
            box.id = 'anim-box';
            box.style.cssText = 'width:80px;height:80px;background:#0969da;position:fixed;top:20px;left:20px;';
            document.body.appendChild(box);
            let step = 0;
            window.__animStop = false;
            function tick() {
              if (window.__animStop) return;
              step += 1;
              box.style.transform = 'translateX(' + ((step * 6) % 240) + 'px)';
              box.style.background = step % 2 === 0 ? '#0969da' : '#cf222e';
              requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
            return true;
          `,
        })
        await new Promise((r) => setTimeout(r, 2_000))

        const recStop = (await server.dispatcher.dispatch('electron_record_stop', {
          sessionId,
        })) as SuccessResponse & {
          path: string
          bytes: number
          frames: number
          duration_ms: number
          width: number
          height: number
          stopped_reason: string
        }
        expect(recStop.ok).toBe(true)
        expect(recStop.stopped_reason).toBe('manual')
        expect(recStop.frames).toBeGreaterThan(1)
        expect(recStop.duration_ms).toBeGreaterThanOrEqual(1_500)
        expect(recStop.bytes).toBeGreaterThan(0)
        expect((await stat(recStop.path)).size).toBe(recStop.bytes)
        const movBytes = await readFile(recStop.path)
        expect(movBytes.subarray(4, 8).toString('ascii')).toBe('ftyp')
        expect(movBytes.includes(Buffer.from('moov'))).toBe(true)

        // Mid-recording resize -> valid prefix finalized with frame_size_changed.
        const resizePath = path.join(ARTIFACT_DIR, 'resize.mov')
        expect(
          (
            await server.dispatcher.dispatch('electron_record_start', {
              sessionId,
              path: resizePath,
              fps: 10,
            })
          ).ok,
        ).toBe(true)
        await new Promise((r) => setTimeout(r, 400))
        await server.dispatcher.dispatch('electron_set_window_size', {
          sessionId,
          width: 640,
          height: 420,
        })
        await new Promise((r) => setTimeout(r, 500))
        const resizeStop = (await server.dispatcher.dispatch('electron_record_stop', {
          sessionId,
        })) as SuccessResponse & {
          path: string | null
          frames: number
          stopped_reason: string
        }
        expect(resizeStop.ok).toBe(true)
        expect(resizeStop.stopped_reason).toBe('frame_size_changed')
        expect(resizeStop.frames).toBeGreaterThanOrEqual(1)
        expect(typeof resizeStop.path).toBe('string')
        if (resizeStop.path === null) throw new Error('Expected resize.mov path')
        const resizeBytes = await readFile(resizeStop.path)
        expect(resizeBytes.subarray(4, 8).toString('ascii')).toBe('ftyp')

        // Stopping session mid-recording finalizes valid .mov retrievable via electron_record_stop.
        const endPath = path.join(ARTIFACT_DIR, 'session-end.mov')
        expect(
          (
            await server.dispatcher.dispatch('electron_record_start', {
              sessionId,
              path: endPath,
              fps: 10,
            })
          ).ok,
        ).toBe(true)
        await new Promise((r) => setTimeout(r, 500))
        const stoppedSession = await server.dispatcher.dispatch('electron_stop', { sessionId })
        expect(stoppedSession.ok).toBe(true)

        const endStop = (await server.dispatcher.dispatch('electron_record_stop', {
          sessionId,
        })) as SuccessResponse & {
          path: string | null
          frames: number
          stopped_reason: string
        }
        expect(endStop.ok).toBe(true)
        expect(endStop.stopped_reason).toBe('session_ended')
        expect(endStop.frames).toBeGreaterThanOrEqual(1)
        expect(typeof endStop.path).toBe('string')
        if (endStop.path === null) throw new Error('Expected session-end.mov path')
        const endBytes = await readFile(endStop.path)
        expect(endBytes.subarray(4, 8).toString('ascii')).toBe('ftyp')
      } finally {
        await server.close()
      }
    },
    90_000,
  )
})
