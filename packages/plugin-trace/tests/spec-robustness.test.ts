import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { ToolResult } from '@electron-stagewright/core'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { Recorder } from '../src/recorder.js'
import { ReplayParameterError, replaySpec, type ReplaySpec } from '../src/spec.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function okResult(extra: Record<string, unknown> = {}): ToolResult {
  return { ok: true, _meta: { estimated_tokens: 1, elapsed_ms: 1 }, ...extra } as ToolResult
}

describe('plugin-trace robustness regressions', () => {
  it('rejects catastrophic parameter patterns and pathological regexes in linear time', async () => {
    const start = performance.now()
    const spec: ReplaySpec = {
      format: 'stagewright-replay',
      version: 2,
      normalizers: [],
      redactions: [],
      parameters: {
        token: { type: 'string', pattern: '(a?a?)+$' },
      },
      steps: [
        {
          tool: 'electron_info',
          args: { token: { $param: 'token' } },
          expect: { ok: true },
        },
      ],
    }

    await expect(
      replaySpec(spec, { dispatch: async () => okResult() }, { parameters: { token: 'aaaa!' } }),
    ).rejects.toThrow(ReplayParameterError)
    expect(performance.now() - start).toBeLessThan(200)
  })

  it('rejects pathological and nested-quantifier regex matchers in linear time', async () => {
    const pathological = `(${'\\'.repeat(40)}`
    for (const pattern of [pathological, '((a+))+', '(\\d{1,3})+', '(a?a?)+$']) {
      const start = performance.now()
      const spec: ReplaySpec = {
        format: 'stagewright-replay',
        version: 1,
        normalizers: [],
        redactions: [],
        steps: [
          {
            tool: 'electron_info',
            args: {},
            expect: {
              ok: true,
              result: { mode: 'regex', value: pattern },
            },
          },
        ],
      }
      const report = await replaySpec(spec, { dispatch: async () => okResult({ text: 'aaaa' }) })
      expect(performance.now() - start).toBeLessThan(200)
      expect(report.passed, pattern).toBe(false)
    }
  })

  it('matchesSubset ignores inherited Object.prototype keys', async () => {
    const spec: ReplaySpec = {
      format: 'stagewright-replay',
      version: 1,
      normalizers: [],
      redactions: [],
      steps: [
        {
          tool: 'electron_info',
          args: {},
          expect: {
            ok: true,
            result: {
              mode: 'subset',
              value: { toString: 'not-own' },
            },
          },
        },
      ],
    }
    const report = await replaySpec(spec, { dispatch: async () => okResult() })
    expect(report.passed).toBe(false)
  })

  it('Recorder handles circular arguments without crashing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-trace-circ-'))
    tempDirs.push(dir)
    const recorder = new Recorder({
      path: path.join(dir, 'trace.jsonl'),
      maxRecords: 10,
      redact: ['secret'],
      coreVersion: '0.12.0',
      startedAt: Date.now(),
    })
    await recorder.start()
    const circular: Record<string, unknown> = { secret: 'hidden' }
    circular['self'] = circular
    expect(() =>
      recorder.record({
        tool: 'custom_tool',
        args: circular,
        result: okResult(),
        startedAt: 1,
        finishedAt: 2,
      }),
    ).not.toThrow()
    const summary = await recorder.stop()
    expect(summary.records).toBe(1)
  })
})
