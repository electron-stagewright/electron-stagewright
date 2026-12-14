/**
 * Real Electron proof for a VS Code Extension Host–shaped workbench:
 * - strict nonce-based Content-Security-Policy (no unsafe-eval / unsafe-inline) verified via
 *   blocked un-nonced inline scripts and `securitypolicyviolation` counters across the workbench,
 *   two sandboxed `<webview>` guests, and a cross-origin extension `<iframe>`
 * - multi-webview surface discovery, isolated per-surface refs (stale cross-surface click fails
 *   closed with `REF_NOT_FOUND`), and ref-driven interaction
 * - real Chromium EditContext code editor input via `electron_type_into_editor` (replace + append)
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import type { ErrorResponse, SuccessResponse } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { expectTextTool } from '../src/tools/expect/index.js'
import { clickTool, typeIntoEditorTool } from '../src/tools/interaction/index.js'
import {
  launchTool,
  stopTool,
  surfacesListTool,
  switchSurfaceTool,
} from '../src/tools/lifecycle/index.js'
import { findTool, snapshotTool } from '../src/tools/snapshot/index.js'
import { PlaywrightElectronTransport } from '../src/transports/index.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'vscode-webview-csp',
  'main.js',
)

const managers = new Set<SessionManager>()
afterEach(async () => {
  await Promise.all([...managers].map((sessions) => sessions.disposeAll()))
  managers.clear()
}, 20_000)

interface SurfaceRow {
  readonly id: string
  readonly kind: string
  readonly originRelation?: string
  readonly url?: string
}

async function waitForExtensionSurfaces(
  dispatcher: Dispatcher,
  sessionId: string,
): Promise<readonly SurfaceRow[]> {
  const deadline = Date.now() + 20_000
  let latest: readonly SurfaceRow[] = []
  let lastError: string | undefined
  while (Date.now() < deadline) {
    const res = (await dispatcher.dispatch('electron_surfaces_list', {
      sessionId,
    })) as (SuccessResponse & { readonly surfaces: readonly SurfaceRow[] }) | ErrorResponse
    if (res.ok) {
      latest = res.surfaces
      const hasWindow = latest.some(
        (s) => s.kind === 'window' && s.url?.includes('/workbench.html'),
      )
      const hasGreeter = latest.some(
        (s) => s.kind === 'webview' && s.url?.includes('/webview-greeter.html'),
      )
      const hasInspector = latest.some(
        (s) => s.kind === 'webview' && s.url?.includes('/webview-inspector.html'),
      )
      const hasPreview = latest.some(
        (s) =>
          s.kind === 'frame' &&
          s.originRelation === 'cross-origin' &&
          s.url?.includes('/ext-preview.html'),
      )
      if (hasWindow && hasGreeter && hasInspector && hasPreview) return latest
    } else {
      lastError = `${res.code}: ${res.error}`
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(
    `Timed out waiting for VS Code extension surfaces (lastError=${lastError ?? 'none'}); observed: ${latest
      .map((s) => `${s.kind}:${s.originRelation ?? 'n/a'}:${s.url ?? ''}`)
      .join(', ')}`,
  )
}

describe('VS Code extension host workbench: multi-webview, strict CSP, and EditContext (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'drives two sandboxed webviews, a cross-origin extension frame, and an EditContext editor under strict CSP',
    async () => {
      const sessions = new SessionManager()
      managers.add(sessions)
      const dispatcher = new Dispatcher({
        sessions,
        snapshots: new SnapshotStore(),
        transports: new TransportRegistry({ transports: [new PlaywrightElectronTransport()] }),
      })
      dispatcher.registerAll([
        launchTool,
        surfacesListTool,
        switchSurfaceTool,
        snapshotTool,
        findTool,
        clickTool,
        typeIntoEditorTool,
        expectTextTool,
        stopTool,
      ])

      const launched = (await dispatcher.dispatch('electron_launch', {
        main: FIXTURE_MAIN,
      })) as SuccessResponse & { readonly session_id: string }
      expect(launched).toMatchObject({ ok: true })
      const sessionId = launched.session_id

      const surfaces = await waitForExtensionSurfaces(dispatcher, sessionId)
      const workbench = surfaces.find(
        (s) => s.kind === 'window' && s.url?.includes('/workbench.html'),
      )
      const greeter = surfaces.find(
        (s) => s.kind === 'webview' && s.url?.includes('/webview-greeter.html'),
      )
      const inspector = surfaces.find(
        (s) => s.kind === 'webview' && s.url?.includes('/webview-inspector.html'),
      )
      const preview = surfaces.find(
        (s) =>
          s.kind === 'frame' &&
          s.originRelation === 'cross-origin' &&
          s.url?.includes('/ext-preview.html'),
      )
      expect(workbench).toBeDefined()
      expect(greeter).toBeDefined()
      expect(inspector).toBeDefined()
      expect(preview).toBeDefined()
      if (!workbench || !greeter || !inspector || !preview) {
        throw new Error('Expected workbench, greeter, inspector, and preview surfaces.')
      }

      // 1. Verify strict CSP actively blocked un-nonced inline script and EditContext is active.
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#csp-breach',
          regex: '^blocked$',
        }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#csp-violations',
          regex: '^[1-9][0-9]*$',
        }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#editcontext-support',
          contains: 'editcontext-active',
        }),
      ).resolves.toMatchObject({ ok: true })

      // 2. Drive real Chromium EditContext with replace (exact match proves "initial" was removed)
      //    followed by append (replace: false).
      await expect(
        dispatcher.dispatch('electron_type_into_editor', {
          sessionId,
          selector: '#code-editor',
          text: 'const ready = true',
          replace: true,
        }),
      ).resolves.toMatchObject({ ok: true, replaced: true })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#code-editor',
          regex: '^const ready = true$',
        }),
      ).resolves.toMatchObject({ ok: true })

      await expect(
        dispatcher.dispatch('electron_type_into_editor', {
          sessionId,
          selector: '#code-editor',
          text: '; const x = 1',
          replace: false,
        }),
      ).resolves.toMatchObject({ ok: true, replaced: false })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#code-editor',
          regex: '^const ready = true; const x = 1$',
        }),
      ).resolves.toMatchObject({ ok: true })

      // 3. Switch to Greeter webview, verify strict CSP + compact text snapshot, click by ref.
      await expect(
        dispatcher.dispatch('electron_switch_surface', {
          sessionId,
          surfaceId: greeter.id,
        }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#greeter-csp-breach',
          regex: '^blocked$',
        }),
      ).resolves.toMatchObject({ ok: true })

      const greeterSnap = (await dispatcher.dispatch('electron_snapshot', {
        sessionId,
        format: 'text',
      })) as SuccessResponse & { readonly snapshot_text?: string }
      expect(greeterSnap).toMatchObject({ ok: true })
      expect(greeterSnap.snapshot_text).toContain('Run Greeter')

      const greeterBtn = (await dispatcher.dispatch('electron_find', {
        sessionId,
        role: 'button',
        name_contains: 'Run Greeter',
      })) as SuccessResponse & { readonly matches: ReadonlyArray<{ readonly ref: number }> }
      expect(greeterBtn).toMatchObject({ ok: true })
      const greeterRef = greeterBtn.matches[0]?.ref
      expect(greeterRef).toBeDefined()

      await expect(
        dispatcher.dispatch('electron_click', { sessionId, ref: greeterRef }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#greeter-state',
          regex: '^Greeter Active$',
        }),
      ).resolves.toMatchObject({ ok: true })

      // 4. Switch to Inspector webview; prove Greeter's ref cannot target Inspector's DOM.
      await expect(
        dispatcher.dispatch('electron_switch_surface', {
          sessionId,
          surfaceId: inspector.id,
        }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_click', { sessionId, ref: greeterRef, timeoutMs: 500 }),
      ).resolves.toMatchObject({ ok: false, code: 'SELECTOR_NO_MATCH' })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#inspector-state',
          regex: '^Waiting$',
        }),
      ).resolves.toMatchObject({ ok: true })

      const inspectorBtn = (await dispatcher.dispatch('electron_find', {
        sessionId,
        role: 'button',
        name_contains: 'Run Scan',
      })) as SuccessResponse & { readonly matches: ReadonlyArray<{ readonly ref: number }> }
      expect(inspectorBtn).toMatchObject({ ok: true })
      const inspectorRef = inspectorBtn.matches[0]?.ref
      expect(inspectorRef).toBeDefined()

      await expect(
        dispatcher.dispatch('electron_click', { sessionId, ref: inspectorRef }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#inspector-state',
          regex: '^Scan Complete$',
        }),
      ).resolves.toMatchObject({ ok: true })

      // 5. Switch to cross-origin extension preview iframe under strict CSP and interact by ref.
      await expect(
        dispatcher.dispatch('electron_switch_surface', {
          sessionId,
          surfaceId: preview.id,
        }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#preview-csp-breach',
          regex: '^blocked$',
        }),
      ).resolves.toMatchObject({ ok: true })

      const previewBtn = (await dispatcher.dispatch('electron_find', {
        sessionId,
        role: 'button',
        name_contains: 'Refresh Preview',
      })) as SuccessResponse & { readonly matches: ReadonlyArray<{ readonly ref: number }> }
      expect(previewBtn).toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_click', { sessionId, ref: previewBtn.matches[0]?.ref }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#preview-state',
          regex: '^Preview Updated$',
        }),
      ).resolves.toMatchObject({ ok: true })

      // 6. Switch back to workbench root window and confirm exact EditContext state is preserved.
      await expect(
        dispatcher.dispatch('electron_switch_surface', {
          sessionId,
          surfaceId: workbench.id,
        }),
      ).resolves.toMatchObject({ ok: true })
      await expect(
        dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#code-editor',
          regex: '^const ready = true; const x = 1$',
        }),
      ).resolves.toMatchObject({ ok: true })

      await expect(dispatcher.dispatch('electron_stop', { sessionId })).resolves.toMatchObject({
        ok: true,
      })
    },
    60_000,
  )
})
