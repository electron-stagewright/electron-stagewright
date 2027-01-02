/**
 * Integration tests for the production plugin (ADR-012) loaded into a real server. Driven through
 * `createServer(...).dispatcher` against a synthetic `.app` on disk. Assertions are host-agnostic:
 * bundle-structure is deterministic (a well-formed bundle passes), while code-signing/gatekeeper
 * are pass|fail|unknown depending on whether the macOS toolchain is present — so the suite asserts
 * the result SHAPE and the bundle outcome, plus the input-error and subset paths, not a
 * host-dependent signing verdict.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  StagewrightError,
  createServer,
  type EvalPolicy,
  type ToolContext,
} from '@electron-stagewright/core'
import {
  FakeSession,
  FakeTransport,
  TestLifecycle,
  fullCapabilities,
} from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import packageJson from '../package.json' with { type: 'json' }
import productionPlugin, { createProductionPlugin } from '../src/index.js'
import type { RawWebPreferencesInspection, WebPreferencesSnapshot } from '../src/webpreferences.js'

const created: string[] = []
const lifecycle = new TestLifecycle()
afterEach(async () => {
  await lifecycle.cleanup()
  await Promise.all(created.splice(0).map((p) => rm(p, { recursive: true, force: true })))
})

/**
 * A realistic XML Info.plist so the in-process info-plist check exercises a real parse on macOS.
 * Declares one custom URL scheme so protocol-schemes exercises a real declaration there too.
 */
const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.example.demo</string>
  <key>CFBundleShortVersionString</key><string>1.2.3</string>
  <key>CFBundleExecutable</key><string>Demo</string>
  <key>CFBundleName</key><string>Demo</string>
  <key>CFBundleVersion</key><string>42</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>Demo links</string>
      <key>CFBundleURLSchemes</key>
      <array><string>swdemo</string></array>
    </dict>
  </array>
</dict>
</plist>
`

async function makeApp(opts: { info?: boolean } = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-prod-'))
  created.push(dir)
  const app = path.join(dir, 'Demo.app')
  await mkdir(path.join(app, 'Contents', 'MacOS'), { recursive: true })
  if (opts.info ?? true) await writeFile(path.join(app, 'Contents', 'Info.plist'), INFO_PLIST)
  await writeFile(path.join(app, 'Contents', 'MacOS', 'Demo'), '#!/bin/sh\n')
  // A packaged electron-updater feed and the crash-capture machinery, so the two pure-fs checks
  // (updater-feed, crash-reporter) have deterministic outcomes on every host.
  await mkdir(path.join(app, 'Contents', 'Resources'), { recursive: true })
  await writeFile(
    path.join(app, 'Contents', 'Resources', 'app-update.yml'),
    'provider: github\nowner: acme\nrepo: demo\n',
  )
  const helpers = path.join(
    app,
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Versions',
    'A',
    'Helpers',
  )
  await mkdir(helpers, { recursive: true })
  await writeFile(path.join(helpers, 'chrome_crashpad_handler'), '\x7fELF', { mode: 0o755 })
  return app
}

interface ValidateResult {
  readonly ok: boolean
  readonly app_path: string
  readonly artifact_type: string
  readonly passed: boolean
  readonly summary: { pass: number; warn: number; fail: number; unknown: number }
  readonly checks: ReadonlyArray<{ id: string; status: string }>
}

describe('production plugin (in-process)', () => {
  it('registers production_validate via the plugin model', async () => {
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      expect(server.dispatcher.has('production_validate')).toBe(true)
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('advertises its own package version through plugin introspection', async () => {
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      expect(await server.dispatcher.dispatch('electron_plugins', {})).toMatchObject({
        ok: true,
        plugins: [{ name: 'production', version: packageJson.version }],
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('validates a well-formed bundle and returns structured per-check results', async () => {
    const app = await makeApp()
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      const res = (await server.dispatcher.dispatch('production_validate', {
        appPath: app,
      })) as unknown as ValidateResult
      expect(res.ok).toBe(true)
      expect(res.app_path).toBe(app)
      expect(res.artifact_type).toBe('macos-app')
      expect(res.checks).toHaveLength(9)
      // Host-agnostic: the pure-fs checks (bundle-structure, updater-feed, crash-reporter,
      // security-posture) are deterministic on every host; the shell-out checks (info-plist/
      // protocol-schemes/code-signing/notarization/gatekeeper) vary with the macOS toolchain.
      expect(res.checks.find((c) => c.id === 'bundle-structure')?.status).toBe('pass')
      expect(res.checks.find((c) => c.id === 'updater-feed')?.status).toBe('pass')
      expect(res.checks.find((c) => c.id === 'crash-reporter')?.status).toBe('pass')
      expect(res.checks.find((c) => c.id === 'security-posture')?.status).toBe('unknown')
      expect(res.summary.pass + res.summary.warn + res.summary.fail + res.summary.unknown).toBe(9)
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('runs only the requested subset of checks', async () => {
    const app = await makeApp()
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      const res = (await server.dispatcher.dispatch('production_validate', {
        appPath: app,
        checks: ['bundle-structure'],
      })) as unknown as ValidateResult
      expect(res.checks).toHaveLength(1)
      expect(res.checks[0]).toMatchObject({ id: 'bundle-structure', status: 'pass' })
      expect(res.passed).toBe(true)
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('rejects an empty check subset before reporting a false green result', async () => {
    const app = await makeApp()
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      expect(
        await server.dispatcher.dispatch('production_validate', {
          appPath: app,
          checks: [],
        }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('reports a structural failure as a check result, with the tool still ok', async () => {
    const app = await makeApp({ info: false })
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      const res = (await server.dispatcher.dispatch('production_validate', {
        appPath: app,
        checks: ['bundle-structure'],
      })) as unknown as ValidateResult
      expect(res.ok).toBe(true) // the tool succeeded at validating
      expect(res.passed).toBe(false) // the app failed validation
      expect(res.summary.fail).toBe(1)
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('rejects a missing app path with APP_NOT_FOUND', async () => {
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      expect(
        await server.dispatcher.dispatch('production_validate', {
          appPath: path.join(tmpdir(), 'sw-prod-does-not-exist', 'Demo.app'),
        }),
      ).toMatchObject({ ok: false, code: 'production.APP_NOT_FOUND' })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('rejects a relative app path with ABSOLUTE_PATH_REQUIRED', async () => {
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      expect(
        await server.dispatcher.dispatch('production_validate', {
          appPath: 'relative/Demo.app',
        }),
      ).toMatchObject({ ok: false, code: 'ABSOLUTE_PATH_REQUIRED' })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('rejects a non-directory path with NOT_A_BUNDLE', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-prod-'))
    created.push(dir)
    const file = path.join(dir, 'Demo.app')
    await writeFile(file, 'x')
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      expect(
        await server.dispatcher.dispatch('production_validate', { appPath: file }),
      ).toMatchObject({ ok: false, code: 'production.NOT_A_BUNDLE' })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('rejects an unsupported release artifact with UNSUPPORTED_ARTIFACT', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-prod-'))
    created.push(dir)
    const file = path.join(dir, 'Demo.zip')
    await writeFile(file, 'x')
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      expect(
        await server.dispatcher.dispatch('production_validate', { appPath: file }),
      ).toMatchObject({ ok: false, code: 'production.UNSUPPORTED_ARTIFACT' })
    } finally {
      await server.close().catch(() => undefined)
    }
  })
})

describe('production_expect_secure_webpreferences (in-process)', () => {
  const MAIN_ONLY: EvalPolicy = { main: true, renderer: false }

  const DEFAULT_WEB_PREFERENCES: WebPreferencesSnapshot = {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    webviewTag: false,
    navigateOnDragDrop: null,
  }

  function securePayload(
    overrides: Partial<WebPreferencesSnapshot> & { available?: boolean } = {},
  ): RawWebPreferencesInspection {
    const { available = true, ...prefOverrides } = overrides
    return {
      ok: true,
      skipped_devtools: 0,
      entries: [
        {
          web_contents_id: 1,
          window_id: 1,
          type: 'window',
          title: 'Demo',
          url: 'file:///app/index.html',
          available,
          web_preferences: {
            ...DEFAULT_WEB_PREFERENCES,
            ...prefOverrides,
          },
        },
      ],
    }
  }

  async function openWithPayload(
    payload: unknown,
    opts: {
      allowEval?: boolean | EvalPolicy
      supportsMainEval?: boolean
      throwError?: Error
    } = {},
  ) {
    const session = new FakeSession({
      evaluate: async (target) => {
        expect(target).toBe('main')
        if (opts.throwError !== undefined) throw opts.throwError
        return payload
      },
    })
    const transport = new FakeTransport({
      capabilities: {
        ...fullCapabilities(),
        ...(opts.supportsMainEval === undefined ? {} : { supportsMainEval: opts.supportsMainEval }),
      },
      session,
    })
    const { server } = await lifecycle.createPluginTestServer(productionPlugin, {
      allowEval: opts.allowEval ?? MAIN_ONLY,
      transport,
    })
    const sessionId = await lifecycle.launch(server)
    return { server, sessionId }
  }

  it('hides the tool unless --allow-eval=main is granted and reports it as disabled in electron_plugins', async () => {
    const off = await createServer({ plugins: [productionPlugin] })
    try {
      expect(off.dispatcher.has('production_expect_secure_webpreferences')).toBe(false)
      expect(await off.dispatcher.dispatch('electron_plugins', {})).toMatchObject({
        ok: true,
        plugins: [
          {
            name: 'production',
            tools: [
              {
                name: 'production_expect_secure_webpreferences',
                state: 'disabled',
                disabledReason: { kind: 'eval_policy_disabled', target: 'main' },
              },
              { name: 'production_validate', state: 'enabled' },
            ],
          },
        ],
      })
    } finally {
      await off.close().catch(() => undefined)
    }

    const rendererOnly = await createServer({
      plugins: [productionPlugin],
      allowEval: { main: false, renderer: true },
    })
    try {
      expect(rendererOnly.dispatcher.has('production_expect_secure_webpreferences')).toBe(false)
    } finally {
      await rendererOnly.close().catch(() => undefined)
    }

    const mainOn = await createServer({ plugins: [productionPlugin], allowEval: MAIN_ONLY })
    try {
      expect(mainOn.dispatcher.has('production_expect_secure_webpreferences')).toBe(true)
    } finally {
      await mainOn.close().catch(() => undefined)
    }
  })

  it('re-asserts production.EVAL_REQUIRED at the handler boundary if invoked without main eval', async () => {
    const server = await createServer({ plugins: [productionPlugin] })
    try {
      const plugin = createProductionPlugin()
      const tool = plugin.tools?.find((entry) => entry.name === 'expect_secure_webpreferences')
      expect(tool).toBeDefined()
      if (tool === undefined) throw new Error('expected expect_secure_webpreferences tool')
      const res = await tool.handler({}, {
        allowEval: false,
        allowEvalRenderer: false,
        startedAt: 0,
        now: () => 1,
      } as unknown as ToolContext)
      expect(res).toMatchObject({ ok: false, code: 'production.EVAL_REQUIRED' })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('returns production.MAIN_EVAL_UNSUPPORTED when the transport cannot evaluate in main', async () => {
    const { server, sessionId } = await openWithPayload(securePayload(), {
      supportsMainEval: false,
    })
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', { sessionId }),
    ).toMatchObject({ ok: false, code: 'production.MAIN_EVAL_UNSUPPORTED' })
  })

  it('passes when all windows have secure webPreferences and preserves null omitted flags', async () => {
    const { server, sessionId } = await openWithPayload(securePayload({ navigateOnDragDrop: null }))
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', { sessionId }),
    ).toMatchObject({
      ok: true,
      session_id: sessionId,
      passed: true,
      checked_count: 1,
      insecure_count: 0,
      findings: [],
      windows: [
        {
          web_preferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            nodeIntegrationInWorker: false,
            nodeIntegrationInSubFrames: false,
            allowRunningInsecureContent: false,
            experimentalFeatures: false,
            webviewTag: false,
            navigateOnDragDrop: null,
          },
        },
      ],
    })
  })

  it('fails with production.INSECURE_WEBPREFERENCES on nodeIntegration: true', async () => {
    const { server, sessionId } = await openWithPayload(securePayload({ nodeIntegration: true }))
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', { sessionId }),
    ).toMatchObject({
      ok: false,
      code: 'production.INSECURE_WEBPREFERENCES',
      details: {
        passed: false,
        insecure_count: 1,
        findings: [{ setting: 'nodeIntegration', actual: true, expected: false }],
      },
    })
  })

  it('fails on contextIsolation: false', async () => {
    const { server, sessionId } = await openWithPayload(securePayload({ contextIsolation: false }))
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', { sessionId }),
    ).toMatchObject({
      ok: false,
      code: 'production.INSECURE_WEBPREFERENCES',
      details: {
        findings: [{ setting: 'contextIsolation', actual: false, expected: true }],
      },
    })
  })

  it('fails on sandbox: false', async () => {
    const { server, sessionId } = await openWithPayload(securePayload({ sandbox: false }))
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', { sessionId }),
    ).toMatchObject({
      ok: false,
      code: 'production.INSECURE_WEBPREFERENCES',
      details: {
        findings: [{ setting: 'sandbox', actual: false, expected: true }],
      },
    })
  })

  it('fails on webSecurity: false unless allowWebSecurityFalse is true, and still enforces allowRunningInsecureContent', async () => {
    const { server, sessionId } = await openWithPayload(securePayload({ webSecurity: false }))
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', { sessionId }),
    ).toMatchObject({
      ok: false,
      code: 'production.INSECURE_WEBPREFERENCES',
      details: {
        findings: [{ setting: 'webSecurity', actual: false, expected: true }],
      },
    })
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId,
        allowWebSecurityFalse: true,
      }),
    ).toMatchObject({ ok: true, passed: true, checked_count: 1 })

    const coupled = await openWithPayload(
      securePayload({ webSecurity: false, allowRunningInsecureContent: true }),
    )
    expect(
      await coupled.server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId: coupled.sessionId,
        allowWebSecurityFalse: true,
      }),
    ).toMatchObject({
      ok: false,
      code: 'production.INSECURE_WEBPREFERENCES',
      details: {
        findings: [{ setting: 'allowRunningInsecureContent', actual: true, expected: false }],
      },
    })
  })

  it('fails on each of the six additional critical webPreferences flags', async () => {
    for (const flag of [
      'nodeIntegrationInWorker',
      'nodeIntegrationInSubFrames',
      'allowRunningInsecureContent',
      'experimentalFeatures',
      'webviewTag',
      'navigateOnDragDrop',
    ] as const) {
      const { server, sessionId } = await openWithPayload(securePayload({ [flag]: true }))
      expect(
        await server.dispatcher.dispatch('production_expect_secure_webpreferences', { sessionId }),
      ).toMatchObject({
        ok: false,
        code: 'production.INSECURE_WEBPREFERENCES',
        details: {
          findings: [{ setting: flag, actual: true, expected: false }],
        },
      })
    }
  })

  it('fails on webviewTag: true unless allowWebviewTag is true', async () => {
    const { server, sessionId } = await openWithPayload(securePayload({ webviewTag: true }))
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId,
        allowWebviewTag: false,
      }),
    ).toMatchObject({
      ok: false,
      code: 'production.INSECURE_WEBPREFERENCES',
      details: {
        findings: [{ setting: 'webviewTag', actual: true, expected: false }],
      },
    })
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId,
        allowWebviewTag: true,
      }),
    ).toMatchObject({ ok: true, passed: true, checked_count: 1 })
  })

  it('rejects a legacy 4-key payload from main-process inspection with production.INSPECTION_FAILED', async () => {
    const { server, sessionId } = await openWithPayload({
      ok: true,
      skipped_devtools: 0,
      entries: [
        {
          web_contents_id: 1,
          window_id: 1,
          type: 'window',
          title: 'Legacy',
          url: 'file:///app/index.html',
          available: true,
          web_preferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
          },
        },
      ],
    })
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', { sessionId }),
    ).toMatchObject({ ok: false, code: 'production.INSPECTION_FAILED' })
  })

  it('returns production.NO_WINDOWS when no inspectable windows remain', async () => {
    const { server, sessionId } = await openWithPayload({
      ok: true,
      skipped_devtools: 1,
      entries: [],
    })
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', { sessionId }),
    ).toMatchObject({ ok: false, code: 'production.NO_WINDOWS', retryable: true })
  })

  it('returns non-retryable BAD_ARGUMENT when excludeWindowIds excludes every open window', async () => {
    const { server, sessionId } = await openWithPayload(securePayload())
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId,
        excludeWindowIds: [1],
      }),
    ).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      retryable: false,
      details: { checked_count: 0, excluded_count: 1 },
    })
  })

  it('preserves structured StagewrightError codes thrown during main-process evaluation', async () => {
    const exited = await openWithPayload(null, {
      throwError: new StagewrightError('NOT_RUNNING', 'Electron session exited mid-inspection'),
    })
    expect(
      await exited.server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId: exited.sessionId,
      }),
    ).toMatchObject({ ok: false, code: 'NOT_RUNNING', retryable: false })
  })

  it('returns production.INSPECTION_FAILED when evaluation throws or returns malformed data', async () => {
    const failed = await openWithPayload(null, { throwError: new Error('eval crashed') })
    expect(
      await failed.server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId: failed.sessionId,
      }),
    ).toMatchObject({ ok: false, code: 'production.INSPECTION_FAILED' })

    const malformed = await openWithPayload({ unexpected: true })
    expect(
      await malformed.server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId: malformed.sessionId,
      }),
    ).toMatchObject({ ok: false, code: 'production.INSPECTION_FAILED' })

    const emptyError = await openWithPayload({ ok: false, error: '   ' })
    const emptyRes = await emptyError.server.dispatcher.dispatch(
      'production_expect_secure_webpreferences',
      { sessionId: emptyError.sessionId },
    )
    expect(emptyRes).toMatchObject({
      ok: false,
      code: 'production.INSPECTION_FAILED',
      error: 'Main-process webPreferences inspection returned an unexpected payload.',
    })
  })

  it('rejects unknown arguments via strict schema', async () => {
    const { server, sessionId } = await openWithPayload(securePayload())
    expect(
      await server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId,
        extraFlag: true,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })
})
