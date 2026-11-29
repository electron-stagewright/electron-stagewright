import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createServer, NOOP_LOGGER } from '@electron-stagewright/core'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { parseReplayCliArgs, REPLAY_EXIT_CODES, runReplayCli } from '../src/cli.js'
import { emitPlaywrightSpec, renderPlaywrightSpec } from '../src/codegen.js'
import tracePlugin from '../src/index.js'
import { REPLAY_SPEC_FORMAT, REPLAY_SPEC_VERSION, type ReplaySpec } from '../src/spec.js'
import type { TraceCallRecord } from '../src/recorder.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-codegen-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

function makeSpec(steps: ReplaySpec['steps']): ReplaySpec {
  return {
    format: REPLAY_SPEC_FORMAT,
    version: REPLAY_SPEC_VERSION,
    normalizers: ['session_id', 'timestamps', 'absolute_paths'],
    redactions: [],
    steps,
  }
}

describe('renderPlaywrightSpec', () => {
  it('translates launch, interactions, assertions, and cleanup into a runnable Playwright spec', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/dist/main.js', args: ['--no-sandbox'], cwd: '/app' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_type',
        args: { sessionId: '$stagewright.session.1', selector: '#email', text: 'dev@example.com' },
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#submit', clickCount: 2 },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_text',
        args: {
          sessionId: '$stagewright.session.1',
          selector: 'h1',
          contains: 'Welcome',
          timeoutMs: 3000,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_text',
        args: {
          sessionId: '$stagewright.session.1',
          selector: 'h1',
          not_contains: 'Error',
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_state',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#submit',
          state: { visible: true, enabled: false, checked: true },
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_url',
        args: { sessionId: '$stagewright.session.1', regex: '/dashboard$', flags: 'i' },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: { sessionId: '$stagewright.session.1', selector: 'li.row', equals: 3 },
        expect: { ok: true },
      },
      {
        tool: 'electron_snapshot',
        args: { sessionId: '$stagewright.session.1', format: 'text' },
        expect: { ok: true },
      },
      {
        tool: 'electron_stop',
        args: { sessionId: '$stagewright.session.1' },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec, { testName: 'login flow' })
    expect(result.translatedSteps).toBe(9)
    expect(result.commentedSteps).toBe(1)
    expect(result.unsupportedTools).toEqual(['electron_snapshot'])
    expect(result.code).toContain(
      'import { _electron as electron, expect, test } from "@playwright/test"',
    )
    expect(result.code).toContain('test("login flow", async () => {')
    expect(result.code).toContain(
      'app = await electron.launch({ args: ["/app/dist/main.js", "--no-sandbox"], cwd: "/app" })',
    )
    expect(result.code).toContain('page = await app.firstWindow()')
    expect(result.code).toContain('await page.locator("#email").fill("dev@example.com")')
    expect(result.code).toContain('await page.locator("#submit").click({ clickCount: 2 })')
    expect(result.code).toContain(
      'await expect(page.locator("h1")).toContainText("Welcome", { timeout: 3000 })',
    )
    expect(result.code).toContain('await expect(page.locator("h1")).not.toContainText("Error")')
    expect(result.code).toContain('await expect(page.locator("#submit")).toBeVisible()')
    expect(result.code).toContain('await expect(page.locator("#submit")).toBeDisabled()')
    expect(result.code).toContain('await expect(page.locator("#submit")).toBeChecked()')
    expect(result.code).toContain('await expect(page).toHaveURL(new RegExp("/dashboard$", "i"))')
    expect(result.code).toContain('await expect(page.locator("li.row")).toHaveCount(3)')
    expect(result.code).toContain(
      '// [stagewright] step 9 (electron_snapshot) has no direct Playwright equivalent',
    )
    expect(result.code).toContain('finally {')
    expect(result.code).toContain(
      'if (app !== undefined) { try { await app.close() } catch { /* ignore */ } }',
    )
  })

  it('handles snapshot refs with TODO comments, editor typing, drag, check, select, and multi-session specs', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/a/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_launch',
        args: { main: '/b/main.js' },
        captureSession: '$stagewright.session.2',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', ref: 7 },
        expect: { ok: true },
      },
      {
        tool: 'electron_type_into_editor',
        args: {
          sessionId: '$stagewright.session.2',
          selector: '.monaco-editor .view-lines',
          text: 'hello',
          replace: true,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_drag',
        args: { sessionId: '$stagewright.session.1', selector: '#a', targetSelector: '#b' },
        expect: { ok: true },
      },
      {
        tool: 'electron_check',
        args: { sessionId: '$stagewright.session.1', selector: '#agree', checked: false },
        expect: { ok: true },
      },
      {
        tool: 'electron_select_option',
        args: { sessionId: '$stagewright.session.1', selector: '#role', values: ['admin'] },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(7)
    expect(result.code).toContain('app2 = await electron.launch({ args: ["/b/main.js"] })')
    expect(result.code).toContain('TODO: replace snapshot ref 7 with a stable locator')
    expect(result.code).toContain('page.locator("[data-stagewright-ref=\\"7\\"]").click()')
    expect(result.code).toContain('await page2.locator(".monaco-editor .view-lines").click()')
    expect(result.code).toContain("process.platform === 'darwin' ? 'Meta+a' : 'Control+a'")
    expect(result.code).toContain("await page2.keyboard.press('Backspace')")
    expect(result.code).toContain('await page.locator("#a").dragTo(page.locator("#b"))')
    expect(result.code).toContain('await page.locator("#agree").setChecked(false)')
    expect(result.code).toContain('await page.locator("#role").selectOption(["admin"])')
    expect(result.code).toContain(
      'if (app2 !== undefined) { try { await app2.close() } catch { /* ignore */ } }',
    )
  })

  it('never hardcodes sensitive v2 parameters and escapes JS line separators safely', () => {
    const spec: ReplaySpec = {
      format: REPLAY_SPEC_FORMAT,
      version: 2,
      normalizers: ['session_id', 'timestamps', 'absolute_paths'],
      redactions: [],
      parameters: {
        apiToken: { type: 'string', sensitive: true },
        greeting: { type: 'string', default: 'hi\u2028there' },
      },
      steps: [
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#token',
            text: { $param: 'apiToken' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_text',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#msg',
            equals: { $param: 'greeting' },
          },
          expect: { ok: true },
        },
      ],
    }

    const result = renderPlaywrightSpec(spec)
    expect(result.code).toContain(
      'const param_apiToken = process.env["STAGEWRIGHT_PARAM_APITOKEN"]',
    )
    expect(result.code).toContain(
      'Missing required parameter environment variable: STAGEWRIGHT_PARAM_APITOKEN',
    )
    expect(result.code).toContain(
      'const param_greeting = process.env["STAGEWRIGHT_PARAM_GREETING"] ?? "hi\\u2028there"',
    )
    expect(result.code).toContain('await page.locator("#token").fill(String(param_apiToken))')
    expect(result.code).toContain(
      'await expect(page.locator("#msg")).toHaveText(String(param_greeting))',
    )
  })

  it('promotes raw trace calls via emitPlaywrightSpec', () => {
    const calls: TraceCallRecord[] = [
      {
        kind: 'call',
        seq: 1,
        started_at: 1000,
        finished_at: 1120,
        elapsed_ms: 120,
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        ok: true,
        estimated_tokens: 40,
        result: { ok: true, session_id: 's1' },
      },
      {
        kind: 'call',
        seq: 2,
        started_at: 2000,
        finished_at: 2015,
        elapsed_ms: 15,
        tool: 'electron_click',
        args: { sessionId: 's1', selector: '#go' },
        ok: true,
        estimated_tokens: 20,
        result: { ok: true, session_id: 's1' },
      },
    ]

    const result = emitPlaywrightSpec(calls)
    expect(result.translatedSteps).toBe(2)
    expect(result.code).toContain('await page.locator("#go").click()')
  })

  it('neutralizes U+2028/U+2029 comment injection, deduplicates colliding param names, and skips unlaunched or ok:false steps', () => {
    const spec: ReplaySpec = {
      format: REPLAY_SPEC_FORMAT,
      version: 2,
      normalizers: ['session_id', 'timestamps', 'absolute_paths'],
      redactions: [],
      parameters: {
        user_id: { type: 'string', default: 'u1' },
        USER_ID: { type: 'string', default: 'u2' },
      },
      steps: [
        {
          tool: 'electron_click',
          args: { selector: '#before-launch' },
          expect: { ok: true },
        },
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#a',
            text: { $param: 'user_id' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#b',
            text: { $param: 'USER_ID' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_click',
          args: { sessionId: '$stagewright.session.1', selector: '#fails' },
          expect: { ok: false },
        },
        {
          tool: 'evil\u2028process.exit(1)',
          args: {},
          expect: { ok: true },
        },
      ],
    }

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(3)
    expect(result.commentedSteps).toBe(3)
    expect(result.code).not.toContain('\u2028')
    expect(result.code).toContain('// [stagewright] step 6 (evil process.exit(1))')
    expect(result.code).toContain('expected failure checkpoint')
    expect(result.code).toContain('STAGEWRIGHT_PARAM_USER_ID_2')
    expect(result.code).toContain('const param_user_id')
    expect(result.code).toContain('const param_USER_ID')
  })
})

describe('replay CLI --emit-playwright and trace_promote format: playwright', () => {
  it('writes a Playwright spec via --emit-playwright without launching Electron', async () => {
    const dir = await makeTempDir()
    const specPath = path.join(dir, 'checkout.replay.json')
    const outPath = path.join(dir, 'out', 'checkout.spec.ts')
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#pay' },
        expect: { ok: true },
      },
    ])
    await writeFile(specPath, JSON.stringify(spec), 'utf8')

    const createServerSpy = vi.fn()
    const stdout: string[] = []
    const options = parseReplayCliArgs([specPath, '--emit-playwright', outPath, '--json'])
    const result = await runReplayCli(
      options,
      { stdout: (t) => stdout.push(t), stderr: () => {} },
      {
        readFile: (p, enc) => readFile(p, enc),
        importPlugin: vi.fn(),
        createServer: createServerSpy,
      },
    )

    expect(result.exitCode).toBe(REPLAY_EXIT_CODES.SUCCESS)
    expect(createServerSpy).not.toHaveBeenCalled()
    expect(result.report.playwright_spec?.path).toBe(outPath)
    expect(result.report.playwright_spec?.translated_steps).toBe(2)
    const written = await readFile(outPath, 'utf8')
    expect(written).toContain('test("checkout", async () => {')
    expect(written).toContain('await page.locator("#pay").click()')
  })

  it('refuses to overwrite a symlink target or input file and rejects --param with --emit-playwright', async () => {
    const dir = await makeTempDir()
    const specPath = path.join(dir, 'flow.replay.json')
    const targetFile = path.join(dir, 'real.txt')
    const linkPath = path.join(dir, 'link.spec.ts')
    const launchSpec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
    ])
    await writeFile(specPath, JSON.stringify(launchSpec), 'utf8')
    await writeFile(targetFile, 'keep me', 'utf8')
    await symlink(targetFile, linkPath)

    expect(() =>
      parseReplayCliArgs([specPath, '--emit-playwright', linkPath, '--param', 'x=1']),
    ).toThrow('--emit-playwright cannot be combined')

    const sameFileResult = await runReplayCli(
      parseReplayCliArgs([specPath, '--emit-playwright', specPath, '--json']),
      { stdout: () => {}, stderr: () => {} },
      {
        readFile: (p, enc) => readFile(p, enc),
        importPlugin: vi.fn(),
        createServer: vi.fn(),
      },
    )
    expect(sameFileResult.exitCode).toBe(REPLAY_EXIT_CODES.INFRASTRUCTURE)

    const options = parseReplayCliArgs([specPath, '--emit-playwright', linkPath, '--json'])
    const result = await runReplayCli(
      options,
      { stdout: () => {}, stderr: () => {} },
      {
        readFile: (p, enc) => readFile(p, enc),
        importPlugin: vi.fn(),
        createServer: vi.fn(),
      },
    )

    expect(result.exitCode).toBe(REPLAY_EXIT_CODES.INFRASTRUCTURE)
    expect(result.report.error?.message).toContain('symlink')
    expect(await readFile(targetFile, 'utf8')).toBe('keep me')
  })

  it('supports format: "playwright" in trace_promote', async () => {
    const dir = await makeTempDir()
    const tracePath = path.join(dir, 'session.jsonl')
    const lines = [
      JSON.stringify({
        kind: 'header',
        format: 'stagewright-trace',
        version: 2,
        started_at: 1000,
        core_version: '0.10.0',
      }),
      JSON.stringify({
        kind: 'call',
        seq: 1,
        started_at: 1000,
        finished_at: 1050,
        elapsed_ms: 50,
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        ok: true,
        estimated_tokens: 30,
        result: { ok: true, session_id: 's1' },
      }),
      JSON.stringify({
        kind: 'call',
        seq: 2,
        started_at: 2000,
        finished_at: 2010,
        elapsed_ms: 10,
        tool: 'electron_expect_text',
        args: { sessionId: 's1', selector: '#status', equals: 'Ready' },
        ok: true,
        estimated_tokens: 15,
        result: { ok: true, session_id: 's1', matched: true, actual: 'Ready' },
      }),
      JSON.stringify({ kind: 'footer', complete: true, calls: 2, overflowed: false }),
    ]
    await writeFile(tracePath, `${lines.join('\n')}\n`, 'utf8')

    const server = await createServer({ plugins: [tracePlugin], logger: NOOP_LOGGER })
    try {
      const res = await server.dispatcher.dispatch('trace_promote', {
        path: tracePath,
        format: 'playwright',
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res['format']).toBe('playwright')
        expect(res['path']).toBe(path.join(dir, 'session.spec.ts'))
        expect(res['translated_steps']).toBe(2)
        const content = await readFile(String(res['path']), 'utf8')
        expect(content).toContain('await expect(page.locator("#status")).toHaveText("Ready")')
      }
    } finally {
      await server.close()
    }
  })
})
