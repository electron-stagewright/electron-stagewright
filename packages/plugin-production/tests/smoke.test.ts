/**
 * Gated real-CLI smoke (ADR-012). Runs the ACTUAL `codesign` / `xcrun stapler` / `spctl` / `plutil`
 * through the real {@link makeRunCommand} against a synthetic `.app`, exercising the execFile path
 * the unit tests fake. Opt-in via `STAGEWRIGHT_E2E=1` so the default suite never depends on the
 * macOS toolchain. Proves classification is sane: the bundle and its Info.plist pass, every check
 * yields a registered status, and on macOS an unsigned, un-notarized app is correctly a
 * code-signing AND a notarization FAIL (the real codesign / stapler ran).
 *
 * @module
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createServer } from '@electron-stagewright/core'
import { afterAll, describe, expect, it } from 'vite-plus/test'

import { runChecks } from '../src/checks.js'
import { makeRunCommand } from '../src/command.js'
import productionPlugin from '../src/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO_MAIN = path.resolve(HERE, '..', '..', 'demo', 'src', 'main.js')
const INSECURE_MAIN = path.join(HERE, 'fixtures', 'insecure-app', 'main.js')

const created: string[] = []
const closers: Array<() => Promise<void>> = []
afterAll(async () => {
  await Promise.all(closers.splice(0).map((close) => close().catch(() => undefined)))
  await Promise.all(created.splice(0).map((p) => rm(p, { recursive: true, force: true })))
})

describe('production plugin smoke (real CLIs & real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'runs the real checks against a synthetic unsigned app and classifies sanely',
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'sw-prod-smoke-'))
      created.push(dir)
      const app = path.join(dir, 'Demo.app')
      await mkdir(path.join(app, 'Contents', 'MacOS'), { recursive: true })
      await writeFile(
        path.join(app, 'Contents', 'Info.plist'),
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.example.demo</string>
  <key>CFBundleShortVersionString</key><string>1.2.3</string>
  <key>CFBundleExecutable</key><string>Demo</string>
</dict>
</plist>
`,
      )
      await writeFile(path.join(app, 'Contents', 'MacOS', 'Demo'), '#!/bin/sh\n')

      const results = await runChecks(app, makeRunCommand(10_000))
      expect(results.find((r) => r.id === 'bundle-structure')?.status).toBe('pass')
      for (const r of results) expect(['pass', 'warn', 'fail', 'unknown']).toContain(r.status)
      // The pure-fs checks are deterministic on every host: no app-update.yml was packaged
      // (unknown — runtime feeds are not statically visible) and no Electron Framework exists in
      // this synthetic bundle (unknown — not an Electron-shaped bundle).
      expect(results.find((r) => r.id === 'updater-feed')?.status).toBe('unknown')
      expect(results.find((r) => r.id === 'crash-reporter')?.status).toBe('unknown')
      expect(results.find((r) => r.id === 'security-posture')?.status).toBe('unknown')
      // On macOS the real CLIs ran against a well-formed but unsigned, un-notarized bundle: the
      // Info.plist is valid (pass), its lack of URL schemes is a verified pass through the real
      // plutil, but signing and notarization must fail.
      if (process.platform === 'darwin') {
        expect(results.find((r) => r.id === 'info-plist')?.status).toBe('pass')
        expect(results.find((r) => r.id === 'protocol-schemes')?.status).toBe('pass')
        expect(results.find((r) => r.id === 'code-signing')?.status).toBe('fail')
        expect(results.find((r) => r.id === 'notarization')?.status).toBe('fail')
      }
    },
    30_000,
  )

  it.skipIf(!RUN_E2E)(
    'passes production_expect_secure_webpreferences on the hardened demo app',
    async () => {
      const server = await createServer({
        plugins: [productionPlugin],
        allowEval: { main: true, renderer: false },
      })
      closers.push(() => server.close())

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: DEMO_MAIN,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      expect(launched.ok).toBe(true)
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      const checked = await server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId,
      })
      expect(checked).toMatchObject({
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

      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'fails production_expect_secure_webpreferences on a window with nodeIntegration enabled',
    async () => {
      const server = await createServer({
        plugins: [productionPlugin],
        allowEval: { main: true, renderer: false },
      })
      closers.push(() => server.close())

      const launched = (await server.dispatcher.dispatch('electron_launch', {
        main: INSECURE_MAIN,
      })) as { ok: boolean; session_id?: string; _meta?: { session_id?: string } }
      expect(launched.ok).toBe(true)
      const sessionId = launched.session_id ?? launched._meta?.session_id
      if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

      const checked = await server.dispatcher.dispatch('production_expect_secure_webpreferences', {
        sessionId,
      })
      expect(checked).toMatchObject({
        ok: false,
        code: 'production.INSECURE_WEBPREFERENCES',
        details: {
          passed: false,
          checked_count: 1,
          insecure_count: 1,
        },
      })
      const details = (
        checked as {
          details?: {
            findings?: ReadonlyArray<{ setting: string }>
            windows?: ReadonlyArray<{ web_preferences?: Record<string, boolean | null> }>
          }
        }
      ).details
      const findings = details?.findings?.map((f) => f.setting)
      expect(findings).toEqual([
        'nodeIntegration',
        'contextIsolation',
        'sandbox',
        'webSecurity',
        'nodeIntegrationInWorker',
        'nodeIntegrationInSubFrames',
        'allowRunningInsecureContent',
        'experimentalFeatures',
        'webviewTag',
      ])
      // Electron 45 omits navigateOnDragDrop from getLastWebPreferences() even when enabled.
      expect(details?.windows?.[0]?.web_preferences?.['navigateOnDragDrop']).toBeNull()

      expect((await server.dispatcher.dispatch('electron_stop', { sessionId })).ok).toBe(true)
    },
    60_000,
  )
})
