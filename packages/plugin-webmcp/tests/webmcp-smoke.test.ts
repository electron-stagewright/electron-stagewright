/** Real Electron 45+ (Chromium 156+) proof for `@electron-stagewright/plugin-webmcp`. */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createServer, NOOP_LOGGER, type CreateServerOptions } from '@electron-stagewright/core'
import { waitForTestSurfaces } from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import webmcpPlugin from '../src/index.js'
import { SCHEMA_TOO_LARGE } from '../src/webmcp.js'

const RUN_E2E = process.env['STAGEWRIGHT_E2E'] === '1'
const FIXTURE_MAIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'webmcp-electron',
  'main.js',
)

const servers = new Set<Awaited<ReturnType<typeof createServer>>>()
afterEach(async () => {
  await Promise.all([...servers].map((server) => server.close().catch(() => undefined)))
  servers.clear()
}, 30_000)

async function launchFixture(
  args: readonly string[] = [],
  options: Pick<CreateServerOptions, 'allowEval' | 'toolProfile'> = {},
) {
  const server = await createServer({
    toolProfile: 'testing',
    ...options,
    plugins: [webmcpPlugin],
    logger: NOOP_LOGGER,
  })
  servers.add(server)
  const launched = (await server.dispatcher.dispatch('electron_launch', {
    main: FIXTURE_MAIN,
    ...(args.length > 0 ? { args: [...args] } : {}),
  })) as {
    readonly ok: boolean
    readonly session_id?: string
    readonly _meta?: { readonly session_id?: string }
  }
  expect(launched.ok).toBe(true)
  const sessionId = launched.session_id ?? launched._meta?.session_id
  if (typeof sessionId !== 'string') throw new Error('launch returned no session id')

  const listed = await waitForTestSurfaces(
    server.dispatcher,
    sessionId,
    (result) =>
      result.surfaces.some(
        (surface) => surface.kind === 'window' && surface.url?.includes('/host.html'),
      ) &&
      result.surfaces.some(
        (surface) => surface.kind === 'frame' && surface.url?.includes('/child.html'),
      ),
  )
  const host = listed.surfaces.find(
    (surface) => surface.kind === 'window' && surface.url?.includes('/host.html'),
  )
  const child = listed.surfaces.find(
    (surface) => surface.kind === 'frame' && surface.url?.includes('/child.html'),
  )
  if (host === undefined || child === undefined) {
    throw new Error('fixture surfaces were not discovered')
  }
  await expect(
    server.dispatcher.dispatch('electron_switch_surface', { sessionId, surfaceId: host.id }),
  ).resolves.toMatchObject({ ok: true, active_surface_id: host.id })

  return { server, sessionId, host, child }
}

describe('webmcp plugin (real Electron)', () => {
  it.skipIf(!RUN_E2E)(
    'detects webmcp_available in snapshot, lists tools, validates contracts, rejects invalid args, invokes real DOM mutation, cancels a timed-out tool, and still runs tools once the page replaced AbortController',
    async () => {
      const { server, sessionId, host } = await launchFixture(['--enable-blink-features=WebMCP'])

      const snap = (await server.dispatcher.dispatch('electron_snapshot', {
        sessionId,
        format: 'text',
      })) as Record<string, unknown>
      expect(snap).toMatchObject({ ok: true, surface_id: host.id, webmcp_available: true })

      const listed = (await server.dispatcher.dispatch('webmcp_list', {
        sessionId,
      })) as unknown as Record<string, unknown> & { tools: Array<{ readonly name: string }> }
      expect(listed).toMatchObject({
        ok: true,
        experimental: true,
        webmcp_available: true,
        api_surface: 'document.modelContext',
        surface_id: host.id,
        trust: 'untrusted_app_content',
      })
      const names = listed.tools.map((tool) => tool.name)
      expect(names).toContain('create_invoice')
      expect(names).toContain('get_invoice_summary')

      await expect(
        server.dispatcher.dispatch('webmcp_expect_tool', {
          sessionId,
          name: 'create_invoice',
          requiredArgs: ['customer', 'amount'],
          expectedProperties: ['customer', 'amount'],
          readOnlyHint: false,
        }),
      ).resolves.toMatchObject({ ok: true, matched: true, surface_id: host.id })

      await expect(
        server.dispatcher.dispatch('webmcp_expect_tool', {
          sessionId,
          name: 'get_invoice_summary',
          readOnlyHint: true,
        }),
      ).resolves.toMatchObject({ ok: true, matched: true, surface_id: host.id })

      // Server-side Ajv must reject invalid args before Blink's unvalidated executeTool runs.
      await expect(
        server.dispatcher.dispatch('webmcp_invoke', {
          sessionId,
          name: 'create_invoice',
          args: { customer: 'Acme', amount: 'invalid-amount' },
        }),
      ).resolves.toMatchObject({ ok: false, code: 'webmcp.INVALID_ARGS' })

      await expect(
        server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#invoice-status',
          equals: 'No invoices yet',
        }),
      ).resolves.toMatchObject({ ok: true })

      const invoked = await server.dispatcher.dispatch('webmcp_invoke', {
        sessionId,
        name: 'create_invoice',
        args: { customer: 'Acme', amount: 42 },
      })
      expect(invoked).toMatchObject({
        ok: true,
        experimental: true,
        surface_id: host.id,
        tool: 'create_invoice',
        trust: 'untrusted_app_content',
        enforced_operation_type: 'command',
        result: { id: 'inv-1', customer: 'Acme', amount: 42 },
        truncated: false,
      })

      await expect(
        server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#invoice-status',
          equals: 'Invoice created for Acme: $42',
        }),
      ).resolves.toMatchObject({ ok: true })

      await expect(
        server.dispatcher.dispatch('webmcp_invoke', {
          sessionId,
          name: 'slow_action',
          timeoutMs: 1_000,
        }),
      ).resolves.toMatchObject({
        ok: false,
        code: 'webmcp.INVOCATION_TIMEOUT',
        retryable: false,
        details: { tool: 'slow_action', timeout_ms: 1_000, outcome: 'unknown' },
      })
      // The handler reports cancelled on abort, or applied if its delay runs out first.
      await expect(
        server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#slow-status',
          equals: 'Slow action cancelled',
          timeoutMs: 10_000,
        }),
      ).resolves.toMatchObject({ ok: true })

      await expect(
        server.dispatcher.dispatch('webmcp_invoke', {
          sessionId,
          name: 'replace_abort_controller',
        }),
      ).resolves.toMatchObject({ ok: true, result: 'replaced' })
      // Chromium refuses the page's non-native signal; `inv-2` proves the tool ran exactly once.
      await expect(
        server.dispatcher.dispatch('webmcp_invoke', {
          sessionId,
          name: 'create_invoice',
          args: { customer: 'Globex', amount: 7 },
        }),
      ).resolves.toMatchObject({ ok: true, result: { id: 'inv-2', customer: 'Globex' } })
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'runs the host tool over a same-named iframe tool, and the iframe tool after electron_switch_surface',
    async () => {
      const { server, sessionId, host, child } = await launchFixture([
        '--enable-blink-features=WebMCP',
      ])

      await expect(
        server.dispatcher.dispatch('webmcp_invoke', {
          sessionId,
          name: 'shared_action',
          args: { tag: 'host-test' },
        }),
      ).resolves.toMatchObject({
        ok: true,
        surface_id: host.id,
        tool: 'shared_action',
        result: { owner: 'host', tag: 'host-test' },
        shadowed_tools: [{ name: 'shared_action', frame_url: expect.stringContaining('child') }],
      })

      await expect(
        server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#shared-status',
          equals: 'Host handled host-test',
        }),
      ).resolves.toMatchObject({ ok: true })

      await expect(
        server.dispatcher.dispatch('electron_switch_surface', { sessionId, surfaceId: child.id }),
      ).resolves.toMatchObject({ ok: true, active_surface_id: child.id })

      await expect(
        server.dispatcher.dispatch('webmcp_invoke', {
          sessionId,
          name: 'shared_action',
          args: { tag: 'frame-test' },
        }),
      ).resolves.toMatchObject({
        ok: true,
        surface_id: child.id,
        tool: 'shared_action',
        result: { owner: 'child', tag: 'frame-test' },
      })

      await expect(
        server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#child-shared-status',
          equals: 'Child handled frame-test',
        }),
      ).resolves.toMatchObject({ ok: true })

      // The iframe call left the host's last result untouched.
      await expect(
        server.dispatcher.dispatch('electron_switch_surface', { sessionId, surfaceId: host.id }),
      ).resolves.toMatchObject({ ok: true, active_surface_id: host.id })
      await expect(
        server.dispatcher.dispatch('electron_expect_text', {
          sessionId,
          selector: '#shared-status',
          equals: 'Host handled host-test',
        }),
      ).resolves.toMatchObject({ ok: true })
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'refuses a tool with an oversized inputSchema while other tools on the page keep working',
    async () => {
      const { server, sessionId } = await launchFixture(['--enable-blink-features=WebMCP'], {
        allowEval: true,
        toolProfile: 'full',
      })
      await expect(
        server.dispatcher.dispatch('electron_eval_renderer', {
          sessionId,
          code: `
            const properties = {};
            for (let i = 0; i < 100000; i += 1) properties['k' + i] = {};
            window.oversizedCalls = 0;
            await document.modelContext.registerTool({
              name: 'oversized',
              description: 'Publishes 100,000 properties.',
              inputSchema: { type: 'object', properties },
              execute: async () => { window.oversizedCalls += 1; },
            });
            return true;
          `,
        }),
      ).resolves.toMatchObject({ ok: true, result: true })

      const listed = (await server.dispatcher.dispatch('webmcp_list', {
        sessionId,
      })) as unknown as { readonly tools: readonly Record<string, unknown>[] }
      expect(listed.tools.find((tool) => tool['name'] === 'oversized')).toMatchObject({
        inputSchema: SCHEMA_TOO_LARGE,
      })

      await expect(
        server.dispatcher.dispatch('webmcp_invoke', { sessionId, name: 'oversized' }),
      ).resolves.toMatchObject({
        ok: false,
        code: 'webmcp.INVALID_SCHEMA',
        error: expect.stringContaining('exceeds limit'),
      })
      await expect(
        server.dispatcher.dispatch('electron_eval_renderer', {
          sessionId,
          code: 'return window.oversizedCalls',
        }),
      ).resolves.toMatchObject({ ok: true, result: 0 })

      await expect(
        server.dispatcher.dispatch('webmcp_invoke', {
          sessionId,
          name: 'create_invoice',
          args: { customer: 'Acme', amount: 7 },
        }),
      ).resolves.toMatchObject({ ok: true, result: { customer: 'Acme', amount: 7 } })
    },
    60_000,
  )

  it.skipIf(!RUN_E2E)(
    'returns webmcp.UNAVAILABLE and omits webmcp_available when launched without --enable-blink-features=WebMCP',
    async () => {
      const { server, sessionId } = await launchFixture()

      const snap = (await server.dispatcher.dispatch('electron_snapshot', {
        sessionId,
        format: 'text',
      })) as Record<string, unknown>
      expect(snap['ok']).toBe(true)
      expect('webmcp_available' in snap).toBe(false)

      await expect(server.dispatcher.dispatch('webmcp_list', { sessionId })).resolves.toMatchObject(
        {
          ok: false,
          code: 'webmcp.UNAVAILABLE',
          details: { reason: 'not_exposed' },
        },
      )

      await expect(
        server.dispatcher.dispatch('webmcp_invoke', {
          sessionId,
          name: 'create_invoice',
          args: { customer: 'Acme', amount: 1 },
        }),
      ).resolves.toMatchObject({
        ok: false,
        code: 'webmcp.UNAVAILABLE',
        details: { reason: 'not_exposed' },
      })
    },
    60_000,
  )
})
