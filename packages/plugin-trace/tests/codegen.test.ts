import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { createServer, DEFAULT_TOOLS, NOOP_LOGGER } from '@electron-stagewright/core'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import type { z } from 'zod'

import { parseReplayCliArgs, REPLAY_EXIT_CODES, runReplayCli } from '../src/cli.js'
import { emitPlaywrightSpec, renderPlaywrightSpec } from '../src/codegen.js'
import tracePlugin from '../src/index.js'
import { REPLAY_SPEC_FORMAT, REPLAY_SPEC_VERSION, type ReplaySpec } from '../src/spec.js'
import type { TraceCallRecord } from '../src/recorder.js'

const execFileAsync = promisify(execFile)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const coreRequire = createRequire(path.join(REPO_ROOT, 'packages', 'core', 'package.json'))
const PLAYWRIGHT_TEST_DTS = path.join(
  path.dirname(coreRequire.resolve('playwright/package.json')),
  'test',
)
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')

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
    expect(result.translatedSteps).toBe(6)
    expect(result.partialSteps).toBe(1)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).toContain('app2 = await electron.launch({ args: ["/b/main.js"] })')
    expect(result.code).toContain('TODO: replace snapshot ref 7 with a stable locator')
    expect(result.code).toContain('page.locator("[data-sw-ref=\\"7\\"]").click()')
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

  it('covers hover, keyboard_type, key, set_files, scroll, reload, window size, switch window, wait, value/attribute/count/url/screenshot, and typed params', () => {
    const spec: ReplaySpec = {
      format: REPLAY_SPEC_FORMAT,
      version: 2,
      normalizers: ['session_id', 'timestamps', 'absolute_paths'],
      redactions: [],
      parameters: {
        retryCount: { type: 'integer', default: 2 },
        ratio: { type: 'number' },
        enabled: { type: 'boolean', default: true },
        strictFlag: { type: 'boolean' },
      },
      steps: [
        {
          tool: 'electron_launch',
          args: { main: '/app/main.js', executablePath: '/bin/electron' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_hover',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#menu',
            force: true,
            timeoutMs: 500,
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_keyboard_type',
          args: { sessionId: '$stagewright.session.1', selector: '#search', text: 'abc' },
          expect: { ok: true },
        },
        {
          tool: 'electron_key',
          args: { sessionId: '$stagewright.session.1', selector: '#search', key: 'Enter' },
          expect: { ok: true },
        },
        {
          tool: 'electron_key',
          args: { sessionId: '$stagewright.session.1', keys: ['ArrowDown', 'Enter'] },
          expect: { ok: true },
        },
        {
          tool: 'electron_set_files',
          args: {
            sessionId: '$stagewright.session.1',
            selector: 'input[type=file]',
            paths: ['/tmp/a.txt'],
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_scroll',
          args: { sessionId: '$stagewright.session.1', selector: '#list', deltaX: 0, deltaY: 200 },
          expect: { ok: true },
        },
        {
          tool: 'electron_reload',
          args: { sessionId: '$stagewright.session.1' },
          expect: { ok: true },
        },
        {
          tool: 'electron_set_window_size',
          args: { sessionId: '$stagewright.session.1', width: 1280, height: 800 },
          expect: { ok: true },
        },
        {
          tool: 'electron_switch_window',
          args: { sessionId: '$stagewright.session.1', index: 1 },
          expect: { ok: true },
        },
        {
          tool: 'electron_wait',
          args: { sessionId: '$stagewright.session.1', ms: 100 },
          expect: { ok: true },
        },
        {
          tool: 'electron_wait_for_selector',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#ready',
            state: 'visible',
            timeoutMs: 2000,
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_text',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#btn',
            attribute: 'aria-label',
            equals: 'Save',
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_text',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#btn',
            attribute: 'data-state',
            contains: 'ok',
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_value',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#qty',
            equals: { $param: 'retryCount' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_value',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#ratio',
            contains: { $param: 'ratio' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_value',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#flag',
            regex: { $param: 'enabled' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_text',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#strict',
            not_equals: { $param: 'strictFlag' },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_url',
          args: { sessionId: '$stagewright.session.1', equals: 'app://main/home' },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_url',
          args: { sessionId: '$stagewright.session.1', contains: '/home' },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_state',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#item',
            state: { focused: true, editable: false, attached: true, selected: false },
          },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_count',
          args: { sessionId: '$stagewright.session.1', selector: '.card', min: 1, max: 5 },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_count',
          args: { sessionId: '$stagewright.session.1', selector: '.tag', min: 2 },
          expect: { ok: true },
        },
        {
          tool: 'electron_expect_count',
          args: { sessionId: '$stagewright.session.1', selector: '.err', max: 0 },
          expect: { ok: true },
        },
        {
          tool: 'electron_screenshot',
          args: { sessionId: '$stagewright.session.1', path: '/tmp/shot.png', fullPage: true },
          expect: { ok: true },
        },
      ],
    }

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(25)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).toContain('.hover({ force: true, timeout: 500 })')
    expect(result.code).toContain('.keyboard.type("abc")')
    expect(result.code).toContain('.keyboard.press("ArrowDown")')
    expect(result.code).toContain('.setInputFiles(["/tmp/a.txt"])')
    expect(result.code).toContain('.scrollIntoViewIfNeeded()')
    expect(result.code).toContain('.mouse.wheel(0, 200)')
    expect(result.code).toContain('.reload()')
    expect(result.code).toContain('.setViewportSize({ width: 1280, height: 800 })')
    expect(result.code).toContain('Expected Electron window at index 1')
    expect(result.code).toContain('.waitForTimeout(100)')
    expect(result.code).toContain('.waitFor({ state: "visible", timeout: 2000 })')
    expect(result.code).toContain('.toHaveAttribute("aria-label", "Save")')
    expect(result.code).toContain('.toHaveURL("app://main/home")')
    expect(result.code).toContain('return c >= 1 && c <= 5')
    expect(result.code).toContain('.screenshot({ path: "/tmp/shot.png", fullPage: true })')
    expect(result.code).toContain('!Number.isInteger(param_retryCount)')
  })

  it('omits unused page binding for launch-only specs and rejects invalid tool args cleanly', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#x', button: 'invalid' },
        expect: { ok: true },
      },
      {
        tool: 'electron_wait_for_selector',
        args: { sessionId: '$stagewright.session.1', selector: '#x', state: 'invalid' },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_url',
        args: { sessionId: '$stagewright.session.1', regex: '[unclosed' },
        expect: { ok: true },
      },
      {
        tool: 'electron_stop',
        args: { sessionId: '$stagewright.session.1' },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(2)
    expect(result.commentedSteps).toBe(3)
    expect(result.code).not.toContain('let page:')
    expect(result.code).not.toContain('firstWindow()')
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
    expect(result.report.playwright_spec?.partial_steps).toBe(0)
    const written = await readFile(outPath, 'utf8')
    expect(written).toContain('test("checkout", async () => {')
    expect(written).toContain('await page.locator("#pay").click()')
  })

  it('reports partial_steps in both JSON and human CLI output for --emit-playwright', async () => {
    const dir = await makeTempDir()
    const specPath = path.join(dir, 'partial.replay.json')
    const outPath = path.join(dir, 'partial.spec.ts')
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js', credentialStore: 'testing' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#ok' },
        expect: { ok: true },
      },
      {
        tool: 'electron_snapshot',
        args: { sessionId: '$stagewright.session.1' },
        expect: { ok: true },
      },
    ])
    await writeFile(specPath, JSON.stringify(spec), 'utf8')

    const stdout: string[] = []
    const options = parseReplayCliArgs([specPath, '--emit-playwright', outPath])
    const result = await runReplayCli(
      options,
      { stdout: (t) => stdout.push(t), stderr: () => {} },
      {
        readFile: (p, enc) => readFile(p, enc),
        importPlugin: vi.fn(),
        createServer: vi.fn(),
      },
    )

    expect(result.exitCode).toBe(REPLAY_EXIT_CODES.SUCCESS)
    expect(result.report.playwright_spec).toMatchObject({
      path: outPath,
      translated_steps: 1,
      partial_steps: 1,
      commented_steps: 1,
    })
    expect(stdout.join('')).toContain(
      `PASS emitted Playwright spec ${outPath} (1 translated, 1 partial, 1 commented)`,
    )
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
        expect(res['partial_steps']).toBe(0)
        expect(res['commented_steps']).toBe(0)
        const content = await readFile(String(res['path']), 'utf8')
        expect(content).toContain('await expect(page.locator("#status")).toHaveText("Ready")')
      }
    } finally {
      await server.close()
    }
  })

  it('reports partial_steps from trace_promote when a step emits TODO caveats', async () => {
    const dir = await makeTempDir()
    const tracePath = path.join(dir, 'partial.jsonl')
    const lines = [
      JSON.stringify({
        kind: 'header',
        format: 'stagewright-trace',
        version: 2,
        started_at: 1000,
        core_version: '0.12.0',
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
        tool: 'electron_click',
        args: { sessionId: 's1', ref: 4 },
        ok: true,
        estimated_tokens: 15,
        result: { ok: true, session_id: 's1' },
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
        expect(res['translated_steps']).toBe(1)
        expect(res['partial_steps']).toBe(1)
        expect(res['commented_steps']).toBe(0)
        const content = await readFile(String(res['path']), 'utf8')
        expect(content).toContain('[data-sw-ref=\\"4\\"]')
      }
    } finally {
      await server.close()
    }
  })
})

describe('Playwright codegen argument accounting, env safety, and window/visibility parity', () => {
  it('exports non-sensitive env via strict-TypeScript-valid baseEnv helper', async () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          env: {
            STAGEWRIGHT_TEST_PROFILE: 'isolated-profile-1',
            'CUSTOM-FLAG': 'yes',
            ...JSON.parse('{"__proto__":"safe-value"}'),
          },
          timeoutMs: 12_000,
          waitForUrl: '/ready?x=1',
          waitForSelector: '#app-ready',
          readyTimeoutMs: 4_000,
          allowMultiple: true,
          credentialStore: 'system',
          instrumentNative: false,
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#go' },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec, {
      testName: 'env typecheck',
      importFrom: PLAYWRIGHT_TEST_DTS,
    })
    expect(result.translatedSteps).toBe(2)
    expect(result.partialSteps).toBe(0)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).toContain('const baseEnv: Record<string, string> = Object.fromEntries(')
    expect(result.code).not.toContain('...process.env')
    expect(result.code).toContain('STAGEWRIGHT_TEST_PROFILE: "isolated-profile-1"')
    expect(result.code).toContain('["CUSTOM-FLAG"]: "yes"')
    expect(result.code).toContain('["__proto__"]: "safe-value"')
    expect(result.code).toContain('timeout: 12000')
    expect(result.code).toContain('page = await app.firstWindow({ timeout: 12000 })')
    expect(result.code).toContain(
      'await expect(page).toHaveURL(new RegExp("/ready\\\\?x=1"), { timeout: 4000 })',
    )
    expect(result.code).toContain(
      'await page.locator("#app-ready").waitFor({ state: "visible", timeout: 4000 })',
    )

    // Verify strict TypeScript compilation against Playwright's real types and @types/node
    // (including baseEnv, sensitive env bindings, windowTitle lookup, shotPage, and filter({ visible })).
    const richSpec = makeSpec([
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          env: {
            STAGEWRIGHT_TEST_PROFILE: 'isolated-profile-1',
            API_TOKEN: 'secret-value',
          },
          timeoutMs: 12_000,
          waitForUrl: '/ready?x=1',
          waitForSelector: '#app-ready',
          readyTimeoutMs: 4_000,
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1', windowTitle: 'Settings' },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: { sessionId: '$stagewright.session.1', selector: '.row', visible: true, equals: 2 },
        expect: { ok: true },
      },
      {
        tool: 'electron_screenshot',
        args: {
          sessionId: '$stagewright.session.1',
          windowTitle: 'Main',
          format: 'jpeg',
          quality: 80,
          clip: { x: 0, y: 0, width: 100, height: 100 },
          settleMs: 50,
          path: '/tmp/out.jpg',
        },
        expect: { ok: true },
      },
    ])
    const richResult = renderPlaywrightSpec(richSpec, {
      testName: 'rich typecheck',
      importFrom: PLAYWRIGHT_TEST_DTS,
    })

    const dir = await makeTempDir()
    const specFile = path.join(dir, 'generated.spec.ts')
    const richFile = path.join(dir, 'rich.spec.ts')
    const tsconfigFile = path.join(dir, 'tsconfig.json')
    await writeFile(specFile, result.code, 'utf8')
    await writeFile(richFile, richResult.code, 'utf8')
    await writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: true,
          typeRoots: [path.join(REPO_ROOT, 'node_modules', '@types')],
          types: ['node'],
        },
        include: ['generated.spec.ts', 'rich.spec.ts'],
      }),
      'utf8',
    )
    await execFileAsync(process.execPath, [TSC_BIN, '-p', tsconfigFile, '--noEmit'])
  })

  it('never writes sensitive env values, credentialed URLs, or redacted literals into specs and deduplicates hoisted bindings', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          env: {
            API_TOKEN: 'tok-live-secret-1',
            'API-TOKEN': 'tok-live-secret-2',
            PASSWORD: 'pw-secret',
            ENCRYPTION_KEY: 'enc-secret',
            AWS_ACCESS_KEY_ID: 'aws-secret',
            DB_PASSPHRASE: 'phrase-secret',
            SENTRY_DSN: 'https://sentry.example/1',
            DATABASE_URL: 'postgres://user:pass@host/db',
            REDIS_URL: 'redis://:redispass@host',
            GIT_REMOTE: 'https://ghp_token123@github.com/org/repo',
            REDACTED_VAR: '[redacted]',
            SAFE_MODE: 'staging',
          },
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          env: {
            API_TOKEN: 'tok-second-launch',
          },
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(0)
    expect(result.partialSteps).toBe(2)
    expect(result.commentedSteps).toBe(0)

    for (const secret of [
      'tok-live-secret-1',
      'tok-live-secret-2',
      'tok-second-launch',
      'pw-secret',
      'enc-secret',
      'aws-secret',
      'phrase-secret',
      'https://sentry.example/1',
      'postgres://user:pass@host/db',
      'redis://:redispass@host',
      'https://ghp_token123@github.com/org/repo',
    ]) {
      expect(result.code).not.toContain(secret)
    }
    expect(result.code).toContain('SAFE_MODE: "staging"')
    expect(result.code).toContain('const env_API_TOKEN = process.env["API_TOKEN"]')
    expect(result.code).toContain('const env_API_TOKEN_2 = process.env["API-TOKEN"]')
    // Repeated API_TOKEN across launches is deduplicated to a single const binding.
    expect(result.code.match(/process\.env\["API_TOKEN"\]/g)).toHaveLength(1)
    expect(result.code).toContain('Missing required sensitive environment variable: API_TOKEN')
    expect(result.code).toContain('Missing required sensitive environment variable: DATABASE_URL')
    expect(result.code).toContain('Missing required sensitive environment variable: REDACTED_VAR')
  })

  it('suppresses parameter defaults when bound to sensitive env keys or credentialed URL defaults', () => {
    const spec: ReplaySpec = {
      format: REPLAY_SPEC_FORMAT,
      version: 2,
      normalizers: ['session_id', 'timestamps', 'absolute_paths'],
      redactions: [],
      parameters: {
        declaredSecret: { type: 'string', sensitive: true },
        unmarkedToken: { type: 'string', default: 'leaked-token-default' },
        dbUrl: { type: 'string', default: 'postgres://admin:supersecret@db.internal/app' },
      },
      steps: [
        {
          tool: 'electron_launch',
          args: {
            main: '/app/main.js',
            env: {
              AUTH_TOKEN: { $param: 'declaredSecret' },
              API_TOKEN: { $param: 'unmarkedToken' },
              DATABASE_URL: { $param: 'dbUrl' },
            },
          },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_type',
          args: {
            sessionId: '$stagewright.session.1',
            selector: '#token',
            text: { $param: 'unmarkedToken' },
          },
          expect: { ok: true },
        },
      ],
    }

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(1)
    expect(result.partialSteps).toBe(1)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).not.toContain('leaked-token-default')
    expect(result.code).not.toContain('postgres://admin:supersecret@db.internal/app')
    expect(result.code).toContain(
      'Missing required parameter environment variable: STAGEWRIGHT_PARAM_UNMARKEDTOKEN',
    )
    expect(result.code).toContain(
      'Missing required parameter environment variable: STAGEWRIGHT_PARAM_DBURL',
    )
    expect(result.code).toContain('AUTH_TOKEN: String(param_declaredSecret)')
  })

  it('handles redacted/non-record env without cascade-skipping and rolls back env state on skipped launches', () => {
    const redactedEnvSpec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js', env: '[redacted]' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_click',
        args: { sessionId: '$stagewright.session.1', selector: '#ok' },
        expect: { ok: true },
      },
    ])
    const redactedRes = renderPlaywrightSpec(redactedEnvSpec)
    expect(redactedRes.translatedSteps).toBe(1)
    expect(redactedRes.partialSteps).toBe(1)
    expect(redactedRes.commentedSteps).toBe(0)
    expect(redactedRes.code).toContain('await page.locator("#ok").click()')
    expect(redactedRes.code).toContain('TODO:')
    expect(redactedRes.code).not.toContain('const baseEnv')

    const skippedLaunchSpec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: 123 as unknown as string, env: { API_TOKEN: 'secret', MODE: 'dev' } },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
    ])
    const skippedRes = renderPlaywrightSpec(skippedLaunchSpec)
    expect(skippedRes.translatedSteps).toBe(0)
    expect(skippedRes.partialSteps).toBe(0)
    expect(skippedRes.commentedSteps).toBe(1)
    expect(skippedRes.code).not.toContain('const baseEnv')
    expect(skippedRes.code).not.toContain('env_API_TOKEN')
    expect(skippedRes.code).not.toContain('secret')
  })

  it('handles launch readyTimeoutMs: 0, standalone readyTimeoutMs, credentialStore, runtime, and instrumentNative accurately', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          readyTimeoutMs: 0,
          waitForSelector: '#app',
          credentialStore: 'testing',
          runtime: 'project',
          instrumentNative: true,
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_launch',
        args: {
          main: '/app/main.js',
          readyTimeoutMs: 3000,
        },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(0)
    expect(result.partialSteps).toBe(2)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).not.toContain('timeout: 0')
    expect(result.code).not.toContain('firstWindow({ timeout: 3000 })')
    expect(result.code).toContain('readyTimeoutMs')
    expect(result.code).toContain('credentialStore "testing"')
    expect(result.code).toContain('option "runtime"')
    expect(result.code).toContain('instrumentNative')
  })

  it('translates multi-window switching, reload options, visibility count filtering, element/window screenshots, and state flags', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js' },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1', windowIndex: 1 },
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1', windowTitle: 'Settings', windowIndex: 0 },
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1' },
        expect: { ok: true },
      },
      {
        tool: 'electron_switch_window',
        args: { sessionId: '$stagewright.session.1', windowId: 'win-42', windowTitle: 'Ignored' },
        expect: { ok: true },
      },
      {
        tool: 'electron_reload',
        args: {
          sessionId: '$stagewright.session.1',
          waitForSelector: '#loaded',
          readyTimeoutMs: 2500,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_reload',
        args: {
          sessionId: '$stagewright.session.1',
          windowId: 'win-2',
          ignoreCache: true,
          readyTimeoutMs: 0,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: { sessionId: '$stagewright.session.1', selector: '.row', visible: true, equals: 2 },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: { sessionId: '$stagewright.session.1', selector: '.row', visible: false, max: 1 },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_count',
        args: {
          sessionId: '$stagewright.session.1',
          role: 'button',
          name_exact: 'Save',
          equals: 1,
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_screenshot',
        args: {
          sessionId: '$stagewright.session.1',
          windowTitle: 'Settings',
          format: 'jpeg',
          quality: 85,
          clip: { x: 10, y: 20, width: 300, height: 200 },
          settleMs: 150,
          path: '/tmp/settings.jpg',
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_screenshot',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#card',
          format: 'png',
          quality: 90,
          fullPage: true,
          path: '/tmp/card.png',
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_screenshot',
        args: {
          sessionId: '$stagewright.session.1',
          ref: 9,
          path: '/tmp/ref.png',
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_state',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#btn',
          state: { disabled: true },
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_wait_for_state',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#panel',
          state: { visible: true, expanded: true },
        },
        expect: { ok: true },
      },
      {
        tool: 'electron_expect_state',
        args: {
          sessionId: '$stagewright.session.1',
          selector: '#panel',
          state: { expanded: true, busy: false },
        },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps + result.partialSteps + result.commentedSteps).toBe(
      spec.steps.length,
    )
    expect(result.commentedSteps).toBe(3)
    expect(result.code).toContain('Expected Electron window at index 1')
    expect(result.code).toContain('(await win')
    expect(result.code).toContain('.title()) === "Settings"')
    expect(result.code).toContain('prefers the focused window in Stagewright')
    expect(result.code).toContain('subsequent steps may target the wrong window')
    expect(result.code).toContain(
      'await page.locator("#loaded").waitFor({ state: "visible", timeout: 2500 })',
    )
    expect(result.code).toContain('ignoreCache')
    expect(result.code).toContain('page.locator(".row").filter({ visible: true })')
    expect(result.code).toContain('page.locator(".row").filter({ visible: false })')
    expect(result.code).toContain('translate to getByRole() manually')
    expect(result.code).toContain('await shotPage')
    expect(result.code).toContain(
      '.screenshot({ path: "/tmp/settings.jpg", type: "jpeg", quality: 85, clip: { x: 10, y: 20, width: 300, height: 200 } })',
    )
    expect(result.code).toContain(
      'await page.locator("#card").screenshot({ path: "/tmp/card.png", type: "png" })',
    )
    expect(result.code).toContain('option "quality" was not translated')
    expect(result.code).toContain('option "fullPage" was not translated')
    expect(result.code).toContain(
      'page.locator("[data-sw-ref=\\"9\\"]").screenshot({ path: "/tmp/ref.png" })',
    )
    expect(result.code).toContain('await expect(page.locator("#btn")).toBeDisabled()')
    expect(result.code).toContain('state flag "expanded" was not translated')
    expect(result.code).toContain('checks unsupported state flags (busy, expanded)')
  })

  it('detects redacted placeholder leaves recursively inside arrays and nested args', () => {
    const spec = makeSpec([
      {
        tool: 'electron_launch',
        args: { main: '/app/main.js', args: ['--token', '[redacted]'] },
        captureSession: '$stagewright.session.1',
        expect: { ok: true },
      },
      {
        tool: 'electron_select_option',
        args: { sessionId: '$stagewright.session.1', selector: '#sel', values: ['[redacted]'] },
        expect: { ok: true },
      },
      {
        tool: 'electron_set_files',
        args: { sessionId: '$stagewright.session.1', selector: '#f', paths: ['[redacted]'] },
        expect: { ok: true },
      },
    ])

    const result = renderPlaywrightSpec(spec)
    expect(result.translatedSteps).toBe(0)
    expect(result.partialSteps).toBe(3)
    expect(result.commentedSteps).toBe(0)
    expect(result.code).toContain('argument "args" contains a redacted placeholder')
    expect(result.code).toContain('argument "values" contains a redacted placeholder')
    expect(result.code).toContain('argument "paths" contains a redacted placeholder')
  })

  it('accounts for every registered core schema key across all 25 translated tools', () => {
    const SILENT_NOOP_ALLOWLIST: Readonly<Record<string, ReadonlySet<string>>> = {
      electron_launch: new Set(['allowMultiple', 'credentialStore', 'instrumentNative']),
      electron_stop: new Set(['force']),
      electron_click: new Set(['force']),
      electron_hover: new Set(['force']),
      electron_drag: new Set(['force']),
      electron_type: new Set(['force']),
      electron_keyboard_type: new Set(['force']),
      electron_key: new Set(['force']),
      electron_check: new Set(['force']),
      electron_select_option: new Set(['force']),
      electron_reload: new Set(['ignoreCache']),
      electron_set_window_size: new Set(['area']),
      electron_switch_window: new Set(['windowIndex']),
      electron_screenshot: new Set(['waitForFrame', 'fullPage']),
    }

    const TOOL_CASES: Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>> = {
      electron_launch: [
        {
          main: '/app/main.js',
          args: ['--flag'],
          env: { APP_ENV: 'test' },
          cwd: '/app',
          timeoutMs: 8000,
          readyTimeoutMs: 2000,
          waitForUrl: '/home',
          waitForSelector: '#ready',
          allowMultiple: true,
          credentialStore: 'system',
          instrumentNative: false,
        },
        {
          executablePath: '/bin/app',
          runtime: 'project',
          credentialStore: 'testing',
          instrumentNative: true,
        },
      ],
      electron_stop: [{ force: false }, { force: true }, { timeoutMs: 5000 }],
      electron_click: [
        { selector: '#a', button: 'right', clickCount: 2, force: true, timeoutMs: 1000 },
        { ref: 3 },
      ],
      electron_hover: [{ selector: '#a', force: true, timeoutMs: 1000 }, { ref: 3 }],
      electron_drag: [
        { selector: '#a', targetSelector: '#b', force: true, timeoutMs: 1000 },
        { ref: 3, targetRef: 4 },
      ],
      electron_type: [
        { selector: '#a', text: 'hello', force: true, timeoutMs: 1000 },
        { ref: 3, text: 'world' },
      ],
      electron_keyboard_type: [
        {
          selector: '#a',
          text: 'abc',
          force: true,
          timeoutMs: 1000,
          waitForFocusMs: 500,
          requireEditable: true,
        },
        { ref: 3, text: 'def' },
      ],
      electron_type_into_editor: [
        { selector: '#ed', text: 'code', replace: true, timeoutMs: 1000 },
        { ref: 3, text: 'more' },
      ],
      electron_key: [
        {
          selector: '#a',
          key: 'Enter',
          force: true,
          timeoutMs: 1000,
          waitForFocusMs: 300,
          requireEditable: true,
        },
        { ref: 3, keys: ['Tab', 'Enter'] },
      ],
      electron_check: [
        { selector: '#c', checked: false, force: true, timeoutMs: 1000 },
        { ref: 3 },
      ],
      electron_select_option: [
        { selector: '#s', values: ['a'], force: true, timeoutMs: 1000 },
        { ref: 3, values: ['b'] },
      ],
      electron_set_files: [
        { selector: '#f', paths: ['/tmp/a.txt'], timeoutMs: 1000 },
        { ref: 3, paths: ['/tmp/b.txt'] },
      ],
      electron_scroll: [
        { selector: '#list', timeoutMs: 1000 },
        { ref: 3 },
        { dx: 10, dy: 200, timeoutMs: 1000 },
      ],
      electron_reload: [
        { waitForSelector: '#ok', readyTimeoutMs: 1500, ignoreCache: false },
        { ignoreCache: true, windowId: 'win-1' },
      ],
      electron_set_window_size: [
        { width: 800, height: 600, area: 'content' },
        { width: 800, height: 600, area: 'window', windowId: 'win-1' },
      ],
      electron_switch_window: [{ windowIndex: 1 }, { windowTitle: 'Main' }, { windowId: 'win-1' }],
      electron_wait: [{ ms: 250 }],
      electron_wait_for_selector: [
        { selector: '#el', state: 'visible', timeoutMs: 1000 },
        { ref: 3 },
      ],
      electron_wait_for_state: [
        { selector: '#el', state: { visible: true, disabled: false }, timeoutMs: 1000 },
        { ref: 3, state: { visible: true } },
      ],
      electron_expect_state: [
        { selector: '#el', state: { visible: true, disabled: true }, timeoutMs: 1000 },
        { ref: 3, state: { visible: true } },
      ],
      electron_expect_text: [
        { selector: '#el', attribute: 'title', equals: 'A', timeoutMs: 1000 },
        { selector: '#el', contains: 'B' },
        { selector: '#el', regex: '^C$', flags: 'i' },
        { selector: '#el', not_equals: 'D' },
        { ref: 3, not_contains: 'E' },
      ],
      electron_expect_value: [
        { selector: '#in', equals: '1', timeoutMs: 1000 },
        { selector: '#in', contains: '2' },
        { selector: '#in', regex: '^3$', flags: 'i' },
        { selector: '#in', not_equals: '4' },
        { ref: 3, not_contains: '5' },
      ],
      electron_expect_url: [
        { contains: '/dash', timeoutMs: 1000 },
        { regex: '/dash$', flags: 'i' },
      ],
      electron_expect_count: [
        { selector: '.item', visible: true, equals: 2, timeoutMs: 1000 },
        { selector: '.item', min: 1, max: 3 },
        { role: 'button', name_contains: 'ok', enabled: true, interactive: true, equals: 1 },
        { role: 'button', name_exact: 'OK', equals: 1 },
      ],
      electron_screenshot: [
        {
          windowTitle: 'Main',
          fullPage: true,
          clip: { x: 0, y: 0, width: 100, height: 100 },
          format: 'jpeg',
          quality: 80,
          path: '/tmp/a.jpg',
          waitForFrame: true,
          settleMs: 100,
        },
        { windowIndex: 0, dir: '/tmp', waitForFrame: false },
        { windowId: 'win-1', path: '/tmp/b.png' },
        { selector: '#card', path: '/tmp/c.png' },
        { ref: 3, path: '/tmp/d.png' },
      ],
    }

    expect(Object.keys(TOOL_CASES)).toHaveLength(25)

    const toolsByName = new Map(DEFAULT_TOOLS.map((tool) => [tool.name, tool]))
    for (const [toolName, cases] of Object.entries(TOOL_CASES)) {
      const def = toolsByName.get(toolName)
      expect(def, `missing core tool ${toolName}`).toBeDefined()
      if (def === undefined) continue
      const shape = (def.inputSchema as z.ZodObject<Record<string, z.ZodTypeAny>>).shape
      const schemaKeys = Object.keys(shape).filter((key) => key !== 'sessionId')
      const coveredKeys = new Set<string>()
      for (const caseArgs of cases) {
        for (const key of Object.keys(caseArgs)) coveredKeys.add(key)
      }
      // Every core schema key must be exercised by at least one valid mode case.
      for (const key of schemaKeys) {
        expect(coveredKeys.has(key), `${toolName} schema key "${key}" missing from matrix`).toBe(
          true,
        )
      }

      // Every mode case must either cleanly translate, mark partial with a TODO naming the option,
      // or explicitly skip with a specific reason (never silently dropping an unknown option).
      for (const caseArgs of cases) {
        const steps: ReplaySpec['steps'] =
          toolName === 'electron_launch'
            ? [
                {
                  tool: 'electron_launch',
                  args: caseArgs,
                  captureSession: '$stagewright.session.1',
                  expect: { ok: true },
                },
              ]
            : [
                {
                  tool: 'electron_launch',
                  args: { main: '/app/main.js' },
                  captureSession: '$stagewright.session.1',
                  expect: { ok: true },
                },
                {
                  tool: toolName,
                  args: { sessionId: '$stagewright.session.1', ...caseArgs },
                  expect: { ok: true },
                },
              ]
        const rendered = renderPlaywrightSpec(makeSpec(steps))
        expect(rendered.translatedSteps + rendered.partialSteps + rendered.commentedSteps).toBe(
          steps.length,
        )

        // Verify every non-allowlisted key in this case either visibly changes the generated code,
        // emits a TODO naming the key with partialSteps > 0, or is part of a skipped step.
        const noopKeys = SILENT_NOOP_ALLOWLIST[toolName] ?? new Set<string>()
        if (rendered.commentedSteps === 0) {
          for (const key of Object.keys(caseArgs)) {
            if (noopKeys.has(key)) continue
            const withoutKey = { ...caseArgs }
            delete withoutKey[key]
            const baselineSteps: ReplaySpec['steps'] =
              toolName === 'electron_launch'
                ? [
                    {
                      tool: 'electron_launch',
                      args: withoutKey,
                      captureSession: '$stagewright.session.1',
                      expect: { ok: true },
                    },
                  ]
                : [
                    {
                      tool: 'electron_launch',
                      args: { main: '/app/main.js' },
                      captureSession: '$stagewright.session.1',
                      expect: { ok: true },
                    },
                    {
                      tool: toolName,
                      args: { sessionId: '$stagewright.session.1', ...withoutKey },
                      expect: { ok: true },
                    },
                  ]
            const withoutRendered = renderPlaywrightSpec(makeSpec(baselineSteps))
            const changedOutput = withoutRendered.code !== rendered.code
            const hasTodo = rendered.partialSteps > 0 && rendered.code.includes('TODO:')
            expect(
              changedOutput || hasTodo,
              `${toolName}.${key} had no observable effect in codegen or TODO output`,
            ).toBe(true)
          }
        }

        // Probe an injected synthetic unknown key to prove structural unhandled-arg accounting
        // catches unrecognized keys on every translated tool (when not skipped).
        if (rendered.commentedSteps === 0) {
          const probeSteps: ReplaySpec['steps'] =
            toolName === 'electron_launch'
              ? [
                  {
                    tool: 'electron_launch',
                    args: { ...caseArgs, __probeUnknownOption: true },
                    captureSession: '$stagewright.session.1',
                    expect: { ok: true },
                  },
                ]
              : [
                  {
                    tool: 'electron_launch',
                    args: { main: '/app/main.js' },
                    captureSession: '$stagewright.session.1',
                    expect: { ok: true },
                  },
                  {
                    tool: toolName,
                    args: {
                      sessionId: '$stagewright.session.1',
                      ...caseArgs,
                      __probeUnknownOption: true,
                    },
                    expect: { ok: true },
                  },
                ]
          const probed = renderPlaywrightSpec(makeSpec(probeSteps))
          expect(
            probed.partialSteps,
            `${toolName} failed to mark unknown arg partial`,
          ).toBeGreaterThan(0)
          expect(probed.code).toContain('option "__probeUnknownOption" was not translated')
        }
      }

      // Silence lint on allowlist documentation constant by verifying keys exist in schema.
      for (const noopKey of SILENT_NOOP_ALLOWLIST[toolName] ?? []) {
        expect(schemaKeys.includes(noopKey), `stale no-op key ${toolName}.${noopKey}`).toBe(true)
      }
    }
  })

  it('exports relative detected_main from raw traces and promoted specs for empty electron_launch({})', async () => {
    const rawCalls: TraceCallRecord[] = [
      {
        kind: 'call',
        seq: 1,
        started_at: 1000,
        finished_at: 1050,
        elapsed_ms: 50,
        tool: 'electron_launch',
        args: { args: ['--no-sandbox'] },
        ok: true,
        estimated_tokens: 20,
        result: { ok: true, session_id: 's1' },
        detected_main: 'dist/main.js',
      } as TraceCallRecord,
      {
        kind: 'call',
        seq: 2,
        started_at: 1060,
        finished_at: 1080,
        elapsed_ms: 20,
        tool: 'electron_click',
        args: { sessionId: 's1', selector: '#go' },
        ok: true,
        estimated_tokens: 10,
        result: { ok: true },
      },
    ]

    const fromTrace = emitPlaywrightSpec(rawCalls, { testName: 'detected main from trace' })
    expect(fromTrace.translatedSteps).toBe(2)
    expect(fromTrace.partialSteps).toBe(0)
    expect(fromTrace.commentedSteps).toBe(0)
    expect(fromTrace.code).toContain(
      '// Run from the project root so the relative entry path resolves.',
    )
    expect(fromTrace.code).toContain(
      'app = await electron.launch({ args: ["dist/main.js", "--no-sandbox"] })',
    )

    const promotedSpec: ReplaySpec = {
      ...makeSpec([
        {
          tool: 'electron_launch',
          args: {},
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_click',
          args: { sessionId: '$stagewright.session.1', selector: '#go' },
          expect: { ok: true },
        },
      ]),
      app: { main: 'dist/main.js' },
    }
    const fromSpec = renderPlaywrightSpec(promotedSpec, {
      testName: 'detected main from spec',
      importFrom: PLAYWRIGHT_TEST_DTS,
    })
    expect(fromSpec.translatedSteps).toBe(2)
    expect(fromSpec.partialSteps).toBe(0)
    expect(fromSpec.commentedSteps).toBe(0)
    expect(fromSpec.code).toContain('app = await electron.launch({ args: ["dist/main.js"] })')
    expect(fromSpec.code).toContain(
      '// Run from the project root so the relative entry path resolves.',
    )

    // Verify strict TypeScript compilation of the exported spec.
    const dir = await makeTempDir()
    const specFile = path.join(dir, 'detected-main.spec.ts')
    const tsconfigFile = path.join(dir, 'tsconfig.json')
    await writeFile(specFile, fromSpec.code, 'utf8')
    await writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          skipLibCheck: true,
          typeRoots: [path.join(REPO_ROOT, 'node_modules', '@types')],
          types: ['node'],
        },
        include: ['detected-main.spec.ts'],
      }),
      'utf8',
    )
    const { stderr } = await execFileAsync(process.execPath, [
      TSC_BIN,
      '-p',
      tsconfigFile,
      '--noEmit',
    ])
    expect(stderr).toBe('')
  })

  it('marks cwd-overridden relative entry and missing-entry launches as partial with TODOs, and honors explicit main/executablePath priority', () => {
    // Explicit cwd with relative detected_main warns that cwd may not match project root.
    const withCwd = renderPlaywrightSpec({
      ...makeSpec([
        {
          tool: 'electron_launch',
          args: { cwd: '/other/dir' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
      ]),
      app: { main: 'dist/main.js' },
    })
    expect(withCwd.translatedSteps).toBe(0)
    expect(withCwd.partialSteps).toBe(1)
    expect(withCwd.code).toContain(
      'app = await electron.launch({ args: ["dist/main.js"], cwd: "/other/dir" })',
    )
    expect(withCwd.code).toContain('TODO:')
    expect(withCwd.code).toContain('cwd')

    // Legacy trace without detected_main marks the empty launch partial with actionable TODO.
    const legacy = renderPlaywrightSpec(
      makeSpec([
        {
          tool: 'electron_launch',
          args: {},
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
      ]),
    )
    expect(legacy.translatedSteps).toBe(0)
    expect(legacy.partialSteps).toBe(1)
    expect(legacy.commentedSteps).toBe(0)
    expect(legacy.code).toContain('electron_launch had no recorded main or executablePath')
    expect(legacy.code).toContain('app = await electron.launch({})')

    // Multi-launch trace mixing an explicit absolute main and an empty launch must NOT inherit
    // the absolute spec.app.main onto the second launch.
    const mixed = emitPlaywrightSpec([
      {
        kind: 'call',
        seq: 1,
        started_at: 1000,
        finished_at: 1020,
        elapsed_ms: 20,
        tool: 'electron_launch',
        args: { main: '/abs/first/main.js' },
        ok: true,
        estimated_tokens: 10,
        result: { ok: true, session_id: 's1' },
      },
      {
        kind: 'call',
        seq: 2,
        started_at: 1030,
        finished_at: 1050,
        elapsed_ms: 20,
        tool: 'electron_launch',
        args: {},
        ok: true,
        estimated_tokens: 10,
        result: { ok: true, session_id: 's2' },
      },
    ])
    expect(mixed.translatedSteps).toBe(1)
    expect(mixed.partialSteps).toBe(1)
    expect(mixed.code).toContain('app = await electron.launch({ args: ["/abs/first/main.js"] })')
    expect(mixed.code).toContain('app2 = await electron.launch({})')
    expect(mixed.code).toContain('electron_launch had no recorded main or executablePath')

    // Explicit main and explicit executablePath both take priority over spec.app.main.
    const prioritized = renderPlaywrightSpec({
      ...makeSpec([
        {
          tool: 'electron_launch',
          args: { main: '/explicit/main.js' },
          captureSession: '$stagewright.session.1',
          expect: { ok: true },
        },
        {
          tool: 'electron_launch',
          args: { executablePath: '/Applications/MyApp.app/Contents/MacOS/MyApp' },
          captureSession: '$stagewright.session.2',
          expect: { ok: true },
        },
      ]),
      app: { main: 'dist/detected.js' },
    })
    expect(prioritized.translatedSteps).toBe(2)
    expect(prioritized.partialSteps).toBe(0)
    expect(prioritized.code).toContain(
      'app = await electron.launch({ args: ["/explicit/main.js"] })',
    )
    expect(prioritized.code).toContain(
      'app2 = await electron.launch({ executablePath: "/Applications/MyApp.app/Contents/MacOS/MyApp" })',
    )
    expect(prioritized.code).not.toContain('dist/detected.js')
  })
})
