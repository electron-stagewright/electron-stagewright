/** Unit tests for promoted replay specs: privacy-preserving promotion and explicit checkpoints. */

import type { ToolResult } from '@electron-stagewright/core'
import { describe, expect, it, vi } from 'vite-plus/test'

import { parseReplaySpec, promoteTrace, replaySpec, type ReplaySpec } from '../src/spec.js'
import type { TraceCallRecord } from '../src/recorder.js'

function call(tool: string, args: unknown, result: unknown, ok = true): TraceCallRecord {
  return {
    kind: 'call',
    tool,
    ok,
    started_at: 0,
    finished_at: 1,
    elapsed_ms: 1,
    estimated_tokens: 1,
    args,
    result,
  }
}

function result(value: Record<string, unknown>): ToolResult {
  return { ok: true, _meta: { estimated_tokens: 1, elapsed_ms: 1 }, ...value } as ToolResult
}

describe('promoteTrace', () => {
  it('redacts args before writing and replaces recorded session ids with stable placeholders', () => {
    const spec = promoteTrace([
      call(
        'electron_launch',
        { main: '/app/main.js' },
        { ok: true, _meta: { session_id: 'old-1' } },
      ),
      call(
        'electron_type',
        { sessionId: 'old-1', password: 'do-not-write' },
        { ok: true, _meta: { session_id: 'old-1' } },
      ),
    ])
    expect(spec.app).toEqual({ main: '/app/main.js' })
    expect(spec.steps[0]?.captureSession).toBe('$stagewright.session.1')
    expect(spec.steps[1]?.args).toEqual({
      sessionId: '$stagewright.session.1',
      password: '[redacted]',
    })
    expect(JSON.stringify(spec)).not.toContain('do-not-write')
  })

  it('retains session creators required by a filtered dependent call', () => {
    const spec = promoteTrace(
      [
        call(
          'electron_launch',
          { main: '/app/main.js' },
          { ok: true, _meta: { session_id: 'old-1' } },
        ),
        call('electron_snapshot', { sessionId: 'old-1' }, { ok: true }),
      ],
      { include: ['electron_snapshot'], exclude: ['electron_launch'] },
    )
    expect(spec.steps).toMatchObject([
      { tool: 'electron_launch', captureSession: '$stagewright.session.1' },
      { tool: 'electron_snapshot', args: { sessionId: '$stagewright.session.1' } },
    ])
    expect(spec.app).toEqual({ main: '/app/main.js' })
  })

  it('preserves relative detected_main in spec.app.main while keeping empty launch args and strict v1/v2 schemas', () => {
    const launchCall = {
      ...call('electron_launch', {}, { ok: true, _meta: { session_id: 'old-1' } }),
      detected_main: 'dist/main.js',
    } as TraceCallRecord
    const clickCall = call(
      'electron_type',
      { sessionId: 'old-1', selector: '#q', text: 'hello' },
      { ok: true, _meta: { session_id: 'old-1' } },
    )

    const v1 = promoteTrace([launchCall, clickCall])
    expect(v1.app).toEqual({ main: 'dist/main.js' })
    expect(v1.steps[0]?.args).toEqual({})
    expect(parseReplaySpec(v1)).toEqual(v1)
    expect(() =>
      parseReplaySpec({
        ...v1,
        steps: [{ ...v1.steps[0], detectedMain: 'dist/main.js' }],
      }),
    ).toThrow('Invalid replay spec')

    const v2 = promoteTrace([launchCall, clickCall], {
      parameters: { query: { definition: { type: 'string' }, value: 'hello' } },
    })
    expect(v2.version).toBe(2)
    expect(v2.app).toEqual({ main: 'dist/main.js' })
    expect(v2.steps[0]?.args).toEqual({})
    expect(parseReplaySpec(v2)).toEqual(v2)
  })

  it('uses the first valid selected detected_main across failed retries, executablePath launches, and filters', () => {
    const failedLaunch = call('electron_launch', {}, { ok: false }, false)
    const retryLaunch = {
      ...call('electron_launch', {}, { ok: true, _meta: { session_id: 's1' } }),
      detected_main: 'dist/retry-main.js',
    } as TraceCallRecord
    const afterRetry = promoteTrace([failedLaunch, retryLaunch])
    expect(afterRetry.app).toEqual({ main: 'dist/retry-main.js' })

    const packagedLaunch = call(
      'electron_launch',
      { executablePath: '/bin/app' },
      { ok: true, _meta: { session_id: 's-pack' } },
    )
    const withPackagedFirst = promoteTrace([packagedLaunch, retryLaunch])
    expect(withPackagedFirst.app).toEqual({ main: 'dist/retry-main.js' })

    const filteredOut = promoteTrace([retryLaunch, call('electron_doctor', {}, { ok: true })], {
      include: ['electron_doctor'],
    })
    expect(filteredOut.app).toBeUndefined()
  })

  it('ignores a failed explicit main and keeps app.main only when detected entries agree', () => {
    const launch = (session: string, detected?: string) =>
      ({
        ...call('electron_launch', {}, { ok: true, _meta: { session_id: session } }),
        ...(detected !== undefined ? { detected_main: detected } : {}),
      }) as TraceCallRecord
    const failed = call('electron_launch', { main: '/proj/wrong.js' }, { ok: false }, false)

    expect(promoteTrace([failed, launch('s1', 'dist/main.js')]).app).toEqual({
      main: 'dist/main.js',
    })
    expect(promoteTrace([launch('s1', 'a.js'), launch('s2', 'a.js')]).app).toEqual({ main: 'a.js' })
    expect(promoteTrace([launch('s1', 'a.js'), launch('s2', 'b.js')]).app).toBeUndefined()
    expect(promoteTrace([launch('s1', 'a.js'), launch('s2')]).app).toBeUndefined()
  })

  it('refuses an unsafe parameter pattern or an oversized value before matching', () => {
    const promote = (pattern: string, value: string) =>
      promoteTrace([call('electron_type', { text: value }, { ok: true })], {
        parameters: { text: { definition: { type: 'string', pattern }, value } },
      })
    expect(() => promote('^(a+)+$', 'aaa')).toThrow(/unsafe pattern/)
    expect(() => promote('^a*$', 'a'.repeat(10_001))).toThrow(/at most 10000 characters/)
  })

  it('does not add a field for a redaction rule that names an absent one', () => {
    const typed = call('electron_type', { text: 'hi' }, { ok: true })
    const spec = promoteTrace([typed], { redactions: ['args.constructor'] })
    expect(spec.steps[0]?.args).toEqual({ text: 'hi' })
  })

  it('applies promotion redactions and sensitive parameters to the detected entry', () => {
    const launch = {
      ...call('electron_launch', {}, { ok: true, _meta: { session_id: 's1' } }),
      detected_main: 'dist/main.js',
    } as TraceCallRecord
    for (const rule of ['args', 'args.main', 'result', 'result.detected_main']) {
      expect(promoteTrace([launch], { redactions: [rule] }).app, rule).toBeUndefined()
    }
    expect(promoteTrace([launch], { redactions: ['args.env'] }).app).toBeDefined()

    const typed = call('electron_type', { selector: '#q', text: 'dist/main.js' }, { ok: true })
    const spec = promoteTrace([launch, typed], {
      parameters: {
        entry: { definition: { type: 'string', sensitive: true }, value: 'dist/main.js' },
      },
    })
    expect(JSON.stringify(spec)).not.toContain('dist/main.js')
  })

  it('withholds a detected entry that is the tail of a sensitive path, by whole segments', () => {
    const appFor = (value: string, detected: string) => {
      const explicit = call(
        'electron_launch',
        { main: value },
        { ok: true, _meta: { session_id: 's1' } },
      )
      const detectedLaunch = {
        ...call('electron_launch', {}, { ok: true, _meta: { session_id: 's2' } }),
        detected_main: detected,
      } as TraceCallRecord
      return promoteTrace([explicit, detectedLaunch], {
        parameters: { entry: { definition: { type: 'string', sensitive: true }, value } },
      }).app
    }
    const entry = 'acme-secret/dist/main.js'
    for (const value of [
      '/proj/acme-secret/dist/main.js',
      '/proj/acme-secret/./dist/main.js',
      'C:\\proj\\acme-secret\\dist\\main.js',
    ]) {
      expect(appFor(value, entry), value).toBeUndefined()
    }
    for (const value of ['main.js', '/proj/other/main.js', '/proj/not-acme-secret/dist/main.js']) {
      expect(appFor(value, entry), value).toEqual({ main: entry })
    }
  })

  it('rejects absolute, Windows, UNC, redacted, and traversing detected_main values in hand-edited traces', () => {
    for (const bad of [
      '/Users/alice/app/dist/main.js',
      '../outside/main.js',
      'a/../../escape.js',
      'C:\\app\\main.js',
      'C:main.js',
      '\\\\server\\share\\main.js',
      '//server/share/main.js',
      '.',
      '[redacted]',
    ]) {
      const spec = promoteTrace([
        {
          ...call('electron_launch', {}, { ok: true, _meta: { session_id: 's1' } }),
          detected_main: bad,
        } as TraceCallRecord,
      ])
      expect(spec.app, `expected ${bad} to be rejected`).toBeUndefined()
    }
  })
})

describe('replaySpec', () => {
  it('only fails a changed text when an explicit checkpoint observes it', async () => {
    const dispatch = vi.fn(async () => result({ status: 'Changed' }))
    const withoutCheckpoint: ReplaySpec = {
      format: 'stagewright-replay',
      version: 1,
      normalizers: [],
      redactions: [],
      steps: [{ tool: 'demo', args: {}, expect: { ok: true } }],
    }
    await expect(replaySpec(withoutCheckpoint, { dispatch })).resolves.toMatchObject({
      passed: true,
    })

    const withCheckpoint: ReplaySpec = {
      ...withoutCheckpoint,
      steps: [
        {
          tool: 'demo',
          args: {},
          expect: { result: { mode: 'subset', value: { status: 'Ready' } } },
        },
      ],
    }
    await expect(replaySpec(withCheckpoint, { dispatch })).resolves.toMatchObject({
      passed: false,
      mismatched: 1,
      steps: [
        { tool: 'demo', matcher: 'subset', message: expect.stringContaining('did not match') },
      ],
    })
  })

  it('supports exact, subset, regex, ignore, numeric tolerance, and declared normalizers', async () => {
    const dispatch = vi
      .fn()
      .mockResolvedValueOnce(result({ value: 10.04 }))
      .mockResolvedValueOnce(result({ status: 'Ready now' }))
      .mockResolvedValueOnce(
        result({ password: 'secret', _meta: { session_id: 'new', elapsed_ms: 99 } }),
      )
      .mockResolvedValueOnce(
        result({ path: '/private/file', timestamp: 1, _meta: { session_id: 'new' } }),
      )
    const spec: ReplaySpec = {
      format: 'stagewright-replay',
      version: 1,
      normalizers: ['session_id', 'timestamps', 'absolute_paths'],
      redactions: ['result.password'],
      steps: [
        {
          tool: 'numeric',
          args: {},
          expect: { result: { mode: 'subset', value: { value: 10 }, numericTolerance: 0.1 } },
        },
        { tool: 'regex', args: {}, expect: { result: { mode: 'regex', value: 'Ready\\s+now' } } },
        { tool: 'ignore', args: {}, expect: { result: { mode: 'ignore' } } },
        {
          tool: 'normalizers',
          args: {},
          expect: { result: { mode: 'subset', value: { path: '<absolute-path>' } } },
        },
      ],
    }
    const report = await replaySpec(spec, { dispatch })
    expect(report).toMatchObject({ passed: true, matched: 4, mismatched: 0 })
  })

  it('redacts mismatched actual results before putting them in a report', async () => {
    const spec: ReplaySpec = {
      format: 'stagewright-replay',
      version: 1,
      normalizers: [],
      redactions: ['result.password'],
      steps: [
        {
          tool: 'secret',
          args: {},
          expect: { result: { mode: 'subset', value: { status: 'Ready' } } },
        },
      ],
    }
    const report = await replaySpec(spec, {
      dispatch: async () => result({ password: 'never-report', status: 'Changed' }),
    })
    expect(report.passed).toBe(false)
    expect(JSON.stringify(report)).not.toContain('never-report')
    expect(JSON.stringify(report)).toContain('[redacted]')
  })

  it('checks a backslash-heavy regex matcher without backtracking itself', async () => {
    const spec: ReplaySpec = {
      format: 'stagewright-replay',
      version: 1,
      normalizers: [],
      redactions: [],
      steps: [
        {
          tool: 'regex',
          args: {},
          expect: { result: { mode: 'regex', value: `(${'\\'.repeat(40)}` } },
        },
      ],
    }
    const started = performance.now()
    const report = await replaySpec(spec, { dispatch: async () => result({ text: 'x' }) })
    expect(report.passed).toBe(false)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('refuses nested, counted, and optional repetitions, and says so', async () => {
    for (const value of ['((a+))+$', '(a{1,})+$', '(a?a?)+$']) {
      const spec: ReplaySpec = {
        format: 'stagewright-replay',
        version: 1,
        normalizers: [],
        redactions: [],
        steps: [{ tool: 'regex', args: {}, expect: { result: { mode: 'regex', value } } }],
      }
      // Short enough to settle even when the pattern does run.
      const report = await replaySpec(spec, { dispatch: async () => result({ text: 'aaa' }) })
      expect(report.steps[0]?.message, value).toMatch(/was not run/)
    }
  })

  it('still runs fixed-count repetitions such as grouped digits', async () => {
    const spec: ReplaySpec = {
      format: 'stagewright-replay',
      version: 1,
      normalizers: [],
      redactions: [],
      steps: [
        {
          tool: 'regex',
          args: {},
          expect: { result: { mode: 'regex', value: '\\d{1,3}(?:,\\d{3})+' } },
        },
      ],
    }
    const report = await replaySpec(spec, { dispatch: async () => result({ total: '1,234,567' }) })
    expect(report.passed).toBe(true)
  })

  it('refuses a catastrophic regex matcher instead of running it on the event loop', async () => {
    const spec: ReplaySpec = {
      format: 'stagewright-replay',
      version: 1,
      normalizers: [],
      redactions: [],
      steps: [{ tool: 'regex', args: {}, expect: { result: { mode: 'regex', value: '(a+)+$' } } }],
    }
    const report = await replaySpec(spec, {
      dispatch: async () => result({ text: `${'a'.repeat(500)}!` }),
    })
    expect(report).toMatchObject({ passed: false, mismatched: 1 })
  })

  it('resolves promoted session placeholders from a launch result', async () => {
    const spec = promoteTrace([
      call(
        'electron_launch',
        { main: '/app/main.js' },
        { ok: true, _meta: { session_id: 'old-1' } },
      ),
      call(
        'electron_snapshot',
        { sessionId: 'old-1' },
        { ok: true, _meta: { session_id: 'old-1' } },
      ),
    ])
    const seen: unknown[] = []
    const report = await replaySpec(spec, {
      dispatch: async (tool, args) => {
        seen.push({ tool, args })
        return result({ _meta: { session_id: 'new-1' } })
      },
    })
    expect(report.passed).toBe(true)
    expect(seen[1]).toEqual({ tool: 'electron_snapshot', args: { sessionId: 'new-1' } })
  })

  it('retains captured session creators when replay filters select a later step', async () => {
    const spec = promoteTrace([
      call(
        'electron_launch',
        { main: '/app/main.js' },
        { ok: true, _meta: { session_id: 'old-1' } },
      ),
      call('electron_snapshot', { sessionId: 'old-1' }, { ok: true }),
    ])
    const seen: unknown[] = []
    const report = await replaySpec(
      spec,
      {
        dispatch: async (tool, args) => {
          seen.push({ tool, args })
          return result({ _meta: { session_id: 'new-1' } })
        },
      },
      { include: ['electron_snapshot'], exclude: ['electron_launch'] },
    )
    expect(report).toMatchObject({ passed: true, matched: 2, skipped: 0 })
    expect(seen).toEqual([
      { tool: 'electron_launch', args: { main: '/app/main.js' } },
      { tool: 'electron_snapshot', args: { sessionId: 'new-1' } },
    ])
  })
})
