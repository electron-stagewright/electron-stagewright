/**
 * Real-Electron budget smoke: launch the fixture, measure every metric through the real main and
 * renderer, block the main thread on purpose, and gate the result against a loose and an
 * impossible budget. Opt-in via `STAGEWRIGHT_E2E=1`.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createServer } from '@electron-stagewright/core'
import { afterAll, describe, expect, it } from 'vite-plus/test'

import budgetPlugin from '../src/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const FIXTURE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'budget-app',
)
const LEAK_FIXTURE_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'leak-app',
)
const BUDGET = path.join(FIXTURE_DIR, 'perf-budget.json')

const closers: Array<() => Promise<void>> = []
afterAll(async () => {
  await Promise.all(closers.splice(0).map((c) => c().catch(() => undefined)))
})

interface Row {
  readonly id: string
  readonly value: number
  readonly metric?: string
}
interface Result {
  readonly id: string
  readonly status: string
  readonly actual?: number
}

describe('budget plugin smoke (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'measures a real app and gates it against a budget',
    async () => {
      const server = await createServer({ plugins: [budgetPlugin], allowEval: true })
      closers.push(() => server.close())
      const dispatch = (name: string, args: Record<string, unknown>) =>
        server.dispatcher.dispatch(name, args) as Promise<Record<string, unknown>>

      const launched = await dispatch('electron_launch', {
        main: path.join(FIXTURE_DIR, 'main.js'),
      })
      expect(launched['ok']).toBe(true)
      const sessionId = (launched['session_id'] ??
        (launched['_meta'] as { session_id?: string }).session_id) as string
      // loadEventEnd is only set once the load event has finished.
      const loaded = await dispatch('electron_eval_renderer', {
        sessionId,
        code: `await new Promise((resolve) => {
          if (document.readyState === 'complete') resolve();
          else addEventListener('load', resolve);
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        return document.title;`,
      })
      expect(loaded['ok']).toBe(true)

      // Idle window: every metric is present and the main thread is not blocked.
      const idle = await dispatch('budget_measure', { sessionId, budgetPath: BUDGET })
      expect(idle).toMatchObject({ ok: true, platform: process.platform })
      const rows = idle['measured'] as Row[]
      const value = (id: string, metric?: string) =>
        rows.find((r) => r.id === id && (metric === undefined || r.metric === metric))?.value
      const metric = { darwin: 'footprint', linux: 'pss', win32: 'privateBytes' }[
        process.platform as 'darwin' | 'linux' | 'win32'
      ]
      expect(idle['unavailable']).toBeUndefined()
      expect(value('memory.main', metric)).toBeGreaterThan(5)
      expect(value('memory.renderer', metric)).toBeGreaterThan(5)
      expect(value('memory.main', 'workingSet')).toBeGreaterThan(5)
      expect(value('startup.firstWindowMs')).toBeGreaterThan(0)
      expect(value('ipc.p99Ms')).toBeGreaterThanOrEqual(0)
      expect(value('mainThread.maxStallMs')).toBeLessThan(250)

      // Block the main thread inside an open window; the sampler must see it.
      expect(await dispatch('budget_start', { sessionId, budgetPath: BUDGET })).toMatchObject({
        ok: true,
        ipc_probe: true,
      })
      await dispatch('electron_eval_renderer', { sessionId, code: 'return window.api.block(400)' })
      const loose = await dispatch('budget_check', { sessionId, budgetPath: BUDGET })
      expect(loose).toMatchObject({ ok: true, passed: true })
      const results = loose['results'] as Result[]
      expect(results.filter((r) => r.status !== 'pass')).toEqual([])
      expect(results.find((r) => r.id === 'mainThread.maxStallMs')?.actual).toBeGreaterThan(300)
      expect(results.find((r) => r.id === 'bundle.renderer')?.actual).toBeGreaterThan(0)

      // An impossible budget fails, and names what failed.
      const dir = await mkdtemp(path.join(tmpdir(), 'sw-budget-smoke-'))
      closers.push(() => rm(dir, { recursive: true, force: true }))
      const impossible = path.join(dir, 'impossible.json')
      await writeFile(
        impossible,
        JSON.stringify({
          memory: { [process.platform]: { metric, perTypeMb: { main: 1 } } },
        }),
      )
      const failed = await dispatch('budget_check', { sessionId, budgetPath: impossible })
      expect(failed).toMatchObject({ ok: true, passed: false, reason: 'OVER_BUDGET' })
      expect((failed['results'] as Result[])[0]).toMatchObject({
        id: 'memory.main',
        status: 'fail',
      })

      expect((await dispatch('electron_stop', { sessionId }))['ok']).toBe(true)
    },
    90_000,
  )

  it.skipIf(!RUN_E2E)(
    'detects real main and renderer leaks with budget_memory_leak_check and avoids false positives on fixed paths',
    async () => {
      const server = await createServer({ plugins: [budgetPlugin], allowEval: true })
      closers.push(() => server.close())
      const dispatch = (name: string, args: Record<string, unknown>) =>
        server.dispatcher.dispatch(name, args) as Promise<Record<string, unknown>>

      const launched = await dispatch('electron_launch', {
        main: path.join(LEAK_FIXTURE_DIR, 'main.js'),
      })
      expect(launched['ok']).toBe(true)
      const sessionId = (launched['session_id'] ??
        (launched['_meta'] as { session_id?: string }).session_id) as string

      // 1. Main-process leak: retained BrowserWindow instances must surface BrowserWindow growth.
      const mainLeak = await dispatch('budget_memory_leak_check', {
        sessionId,
        target: 'main',
        action: { kind: 'click', selector: '#main-leak' },
        warmup: 1,
        repetitions: 6,
        settleMs: 150,
      })
      expect(mainLeak['ok']).toBe(true)
      expect(mainLeak['suspect']).toBe(true)
      const mainLeakReport = (mainLeak['targets'] as Record<string, Record<string, unknown>>)[
        'main'
      ]
      const mainLeakCandidates = (mainLeakReport?.['candidates'] ?? []) as Array<{
        constructor: string
        count_delta: number
      }>
      expect(
        mainLeakCandidates.some((c) => c.constructor === 'BrowserWindow' && c.count_delta >= 5),
      ).toBe(true)

      // 2. Main-process fixed path: zero false positives across two consecutive runs.
      for (let round = 0; round < 2; round += 1) {
        const mainFixed = await dispatch('budget_memory_leak_check', {
          sessionId,
          target: 'main',
          action: { kind: 'click', selector: '#main-fixed' },
          warmup: 2,
          repetitions: 6,
          settleMs: 150,
        })
        expect(mainFixed['ok']).toBe(true)
        const report = (mainFixed['targets'] as Record<string, Record<string, unknown>>)['main']
        const bwHit = ((report?.['candidates'] ?? []) as Array<{ constructor: string }>).find(
          (c) => c.constructor === 'BrowserWindow',
        )
        expect(bwHit).toBeUndefined()
      }

      // 3. Renderer leak: unremoved window listener retains RendererLeakPayload instances.
      const rendererLeak = await dispatch('budget_memory_leak_check', {
        sessionId,
        target: 'renderer',
        action: { kind: 'click', selector: '#renderer-leak' },
        warmup: 1,
        repetitions: 6,
        settleMs: 100,
      })
      expect(rendererLeak['ok']).toBe(true)
      expect(rendererLeak['suspect']).toBe(true)
      const rendererLeakReport = (
        rendererLeak['targets'] as Record<string, Record<string, unknown>>
      )['renderer']
      const rendererLeakCandidates = (rendererLeakReport?.['candidates'] ?? []) as Array<{
        constructor: string
        count_delta: number
      }>
      expect(
        rendererLeakCandidates.some(
          (c) => c.constructor === 'RendererLeakPayload' && c.count_delta >= 5,
        ),
      ).toBe(true)

      // 4. Renderer fixed path (including console.log): Runtime.discardConsoleEntries keeps it clean.
      for (let round = 0; round < 2; round += 1) {
        const rendererFixed = await dispatch('budget_memory_leak_check', {
          sessionId,
          target: 'renderer',
          action: { kind: 'click', selector: '#renderer-fixed' },
          warmup: 2,
          repetitions: 6,
          settleMs: 100,
        })
        expect(rendererFixed['ok']).toBe(true)
        const report = (rendererFixed['targets'] as Record<string, Record<string, unknown>>)[
          'renderer'
        ]
        const fixedHit = ((report?.['candidates'] ?? []) as Array<{ constructor: string }>).find(
          (c) => c.constructor === 'RendererFixedPayload',
        )
        expect(fixedHit).toBeUndefined()
      }

      // 5. Tight maxSnapshotMb cap rejects cleanly with HEAP_SNAPSHOT_TOO_LARGE.
      const capped = await dispatch('budget_memory_leak_check', {
        sessionId,
        target: 'renderer',
        action: { kind: 'click', selector: '#renderer-fixed' },
        warmup: 0,
        repetitions: 3,
        settleMs: 50,
        maxSnapshotMb: 1,
      })
      expect(capped).toMatchObject({ ok: false, code: 'HEAP_SNAPSHOT_TOO_LARGE' })

      expect((await dispatch('electron_stop', { sessionId }))['ok']).toBe(true)
    },
    120_000,
  )
})
