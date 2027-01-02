/**
 * Integration tests for the trace plugin (ADR-009) loaded into a real server. The in-process
 * block drives the plugin through `createServer(...).dispatcher` (start -> tool calls -> stop ->
 * read artifact, plus tokens/status and the error paths); the MCP block loads it over a real
 * Client<->Server pair (InMemoryTransport) and confirms a tools/call session is captured.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { CallToolResult } from '@modelcontextprotocol/client'
import { createServer, defineTool, makeSuccess } from '@electron-stagewright/core'
import { connectMcpTestClient } from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it } from 'vite-plus/test'
import { z } from 'zod'

import packageJson from '../package.json' with { type: 'json' }
import tracePlugin, { readTrace } from '../src/index.js'

const demoTool = defineTool({
  name: 'demo_echo',
  description: 'Echo for trace tests.',
  inputSchema: z.object({ value: z.string() }),
  operationType: 'query',
  handler: async (args, ctx) =>
    makeSuccess({ echo: args.value }, { startedAt: ctx.startedAt, now: ctx.now }),
})

const created: string[] = []
afterEach(async () => {
  await Promise.all(created.splice(0).map((p) => rm(p, { recursive: true, force: true })))
})

async function tmpFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-trace-plugin-'))
  created.push(dir)
  return path.join(dir, 'trace.jsonl')
}

function envelopeOf(result: CallToolResult): Record<string, unknown> {
  const blocks = result.content as ReadonlyArray<{ type: string; text?: string }>
  const first = blocks[0]
  if (first?.type !== 'text' || typeof first.text !== 'string') {
    throw new Error('expected a text content block')
  }
  return JSON.parse(first.text) as Record<string, unknown>
}

describe('trace plugin (in-process)', () => {
  it('delivers trace, report and replay evidence through MCP resources and advertised output schemas', async () => {
    const file = await tmpFile()
    const server = await createServer({ tools: [demoTool], plugins: [tracePlugin] })
    const connection = await connectMcpTestClient(server)
    try {
      const { client } = connection
      const listed = await client.listTools()
      for (const name of ['trace_stop', 'trace_view', 'trace_promote']) {
        expect(listed.tools.find((tool) => tool.name === name)?.outputSchema).toMatchObject({
          type: 'object',
        })
      }
      await client.callTool({ name: 'trace_start', arguments: { path: file } })
      await client.callTool({ name: 'demo_echo', arguments: { value: 'portable' } })
      for (const [name, args, mimeType] of [
        ['trace_stop', {}, 'application/x-ndjson'],
        ['trace_view', { path: file }, 'text/html'],
        ['trace_promote', { path: file }, 'application/json'],
      ] as const) {
        const result = (await client.callTool({ name, arguments: args })) as CallToolResult
        expect(result.isError).toBe(false)
        const envelope = envelopeOf(result)
        expect(envelope).toEqual(result.structuredContent)
        const link = result.content.find((content) => content.type === 'resource_link')
        if (link?.type !== 'resource_link') throw new Error('Missing evidence link')
        expect(link.mimeType).toBe(mimeType)
        const resource = await client.readResource({ uri: link.uri })
        const content = resource.contents[0]
        if (content === undefined || !('text' in content) || typeof content.text !== 'string')
          throw new Error('Expected text evidence')
        expect(content.text).toBe(await readFile(String(envelope['path']), 'utf8'))
        expect(Buffer.byteLength(content.text)).toBe(link.size)
      }
    } finally {
      await connection.close()
      await server.close()
    }
  })

  it('advertises its own package version through plugin introspection', async () => {
    const server = await createServer({ plugins: [tracePlugin] })
    try {
      expect(await server.dispatcher.dispatch('electron_plugins', {})).toMatchObject({
        ok: true,
        plugins: [{ name: 'trace', version: packageJson.version }],
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('records non-trace tool calls between start and stop, and reports tokens', async () => {
    const file = await tmpFile()
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      expect(await server.dispatcher.dispatch('trace_start', { path: file })).toMatchObject({
        ok: true,
        recording: true,
        path: file,
      })
      await server.dispatcher.dispatch('demo_echo', { value: 'a' })
      await server.dispatcher.dispatch('demo_echo', { value: 'b' })
      // Live token report is aggregated while calls stream to the partial artifact. trace_* calls
      // are not counted.
      expect(
        await server.dispatcher.dispatch('trace_status', { includeTokens: true }),
      ).toMatchObject({
        ok: true,
        recording: true,
        calls: 2,
      })

      expect(await server.dispatcher.dispatch('trace_stop', {})).toMatchObject({
        ok: true,
        records: 2,
        overflowed: false,
      })

      const { calls } = await readTrace(file)
      expect(calls).toHaveLength(2)
      expect(calls.every((c) => c.tool === 'demo_echo')).toBe(true)

      expect(
        await server.dispatcher.dispatch('trace_status', { path: file, includeTokens: true }),
      ).toMatchObject({
        ok: true,
        path: file,
        calls: 2,
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('rejects a second start, a stop with no trace, and status for a missing/invalid artifact', async () => {
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      expect(await server.dispatcher.dispatch('trace_stop', {})).toMatchObject({
        ok: false,
        code: 'trace.NOT_RECORDING',
      })
      await server.dispatcher.dispatch('trace_start', { path: await tmpFile() })
      expect(await server.dispatcher.dispatch('trace_start', {})).toMatchObject({
        ok: false,
        code: 'trace.ALREADY_RECORDING',
      })
      expect(
        await server.dispatcher.dispatch('trace_status', {
          path: '/no/such/trace-xyz.jsonl',
          includeTokens: true,
        }),
      ).toMatchObject({ ok: false, code: 'trace.ARTIFACT_NOT_FOUND' })
      const invalid = await tmpFile()
      await writeFile(invalid, '{"kind":"meta"}\nnot-json\n', 'utf8')
      expect(
        await server.dispatcher.dispatch('trace_status', { path: invalid, includeTokens: true }),
      ).toMatchObject({
        ok: false,
        code: 'trace.ARTIFACT_INVALID',
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('reports recording status', async () => {
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      expect(await server.dispatcher.dispatch('trace_status', {})).toMatchObject({
        ok: true,
        recording: false,
      })
      const file = await tmpFile()
      await server.dispatcher.dispatch('trace_start', { path: file })
      expect(await server.dispatcher.dispatch('trace_status', {})).toMatchObject({
        ok: true,
        recording: true,
        path: file,
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('preserves overflow disclosure when reading tokens from a written artifact', async () => {
    const file = await tmpFile()
    const server = await createServer({
      plugins: [tracePlugin],
      pluginConfigs: { trace: { maxRecords: 1 } },
      tools: [demoTool],
    })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file })
      await server.dispatcher.dispatch('demo_echo', { value: 'a' })
      await server.dispatcher.dispatch('demo_echo', { value: 'b' })
      expect(await server.dispatcher.dispatch('trace_stop', {})).toMatchObject({
        ok: true,
        records: 1,
        overflowed: true,
      })
      expect(
        await server.dispatcher.dispatch('trace_status', { path: file, includeTokens: true }),
      ).toMatchObject({
        ok: true,
        calls: 1,
        overflowed: true,
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('promotes a trace into a redacted, reviewable replay spec', async () => {
    const file = await tmpFile()
    const out = file.replace(/\.jsonl$/, '.replay.json')
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file })
      await server.dispatcher.dispatch('demo_echo', { value: 'secret-to-remove' })
      await server.dispatcher.dispatch('trace_stop', {})
      expect(
        await server.dispatcher.dispatch('trace_promote', {
          path: file,
          redactions: ['args.value'],
        }),
      ).toMatchObject({ ok: true, path: out, source: file, steps: 1 })
      const spec = await readFile(out, 'utf8')
      expect(spec).toContain('stagewright-replay')
      expect(spec).toContain('[redacted]')
      expect(spec).not.toContain('secret-to-remove')
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('promotes recorded values into declared parameters of a v2 spec', async () => {
    const file = await tmpFile()
    const out = file.replace(/\.jsonl$/, '.replay.json')
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file })
      await server.dispatcher.dispatch('demo_echo', { value: 'es' })
      await server.dispatcher.dispatch('demo_echo', { value: 'es' })
      await server.dispatcher.dispatch('trace_stop', {})
      expect(
        await server.dispatcher.dispatch('trace_promote', {
          path: file,
          parameters: { language: { type: 'string', enum: ['en', 'es'], value: 'es' } },
        }),
      ).toMatchObject({ ok: true, steps: 2, parameters: { language: 2 } })
      const spec = JSON.parse(await readFile(out, 'utf8')) as Record<string, unknown>
      expect(spec).toMatchObject({
        version: 2,
        parameters: { language: { type: 'string', enum: ['en', 'es'], default: 'es' } },
        steps: [
          { args: { value: { $param: 'language' } } },
          { args: { value: { $param: 'language' } } },
        ],
      })

      for (const parameters of [
        { theme: { type: 'string', value: 'dark' } },
        { language: { type: 'colour', value: 'es' } },
      ]) {
        expect(
          await server.dispatcher.dispatch('trace_promote', { path: file, parameters }),
        ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      }
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('reports an invalid output target when starting without leaving a fake active recording', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-trace-stop-fails-'))
    created.push(dir)
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      expect(await server.dispatcher.dispatch('trace_start', { path: dir })).toMatchObject({
        ok: false,
        code: 'trace.ARTIFACT_WRITE_FAILED',
        retryable: true,
      })
      expect(await server.dispatcher.dispatch('trace_status', {})).toMatchObject({
        ok: true,
        recording: false,
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })
})

describe('trace plugin budget (in-process)', () => {
  it('reports budget status live and persists it to the artifact', async () => {
    const file = await tmpFile()
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file, budgetTokens: 1 })
      await server.dispatcher.dispatch('demo_echo', { value: 'hello world' })
      expect(await server.dispatcher.dispatch('trace_status', {})).toMatchObject({
        ok: true,
        recording: true,
        budget: { budget_tokens: 1, over_budget: true },
      })
      expect(
        await server.dispatcher.dispatch('trace_status', { includeTokens: true }),
      ).toMatchObject({
        ok: true,
        recording: true,
        calls: 1,
        budget: { over_budget: true },
      })
      await server.dispatcher.dispatch('trace_stop', {})
      // Artifact status works both without and with includeTokens.
      expect(await server.dispatcher.dispatch('trace_status', { path: file })).toMatchObject({
        ok: true,
        recording: false,
        records: 1,
        budget: { budget_tokens: 1, over_budget: true },
      })
      expect(
        await server.dispatcher.dispatch('trace_status', { path: file, includeTokens: true }),
      ).toMatchObject({
        ok: true,
        recording: false,
        calls: 1,
        budget: { budget_tokens: 1, over_budget: true },
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('advisory budget (no enforce) does not block calls', async () => {
    const file = await tmpFile()
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file, budgetTokens: 1 })
      await server.dispatcher.dispatch('demo_echo', { value: 'over budget now' })
      expect(await server.dispatcher.dispatch('demo_echo', { value: 'again' })).toMatchObject({
        ok: true,
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('enforce blocks over-budget calls with trace.BUDGET_EXCEEDED but never the trace tools', async () => {
    const file = await tmpFile()
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', {
        path: file,
        budgetTokens: 1,
        enforce: true,
      })
      // The first call tips the budget over (its cost is unknown until it runs), so it is allowed.
      expect(await server.dispatcher.dispatch('demo_echo', { value: 'first' })).toMatchObject({
        ok: true,
      })
      // The next non-trace call is now vetoed before its handler runs.
      const blocked = await server.dispatcher.dispatch('demo_echo', { value: 'second' })
      expect(blocked).toMatchObject({ ok: false, code: 'trace.BUDGET_EXCEEDED', retryable: false })
      // The trace plugin's own tools are never blocked, so the agent can still stop/inspect.
      expect(await server.dispatcher.dispatch('trace_status', {})).toMatchObject({
        ok: true,
        recording: true,
      })
      expect(await server.dispatcher.dispatch('trace_stop', {})).toMatchObject({ ok: true })
      // The guard is released on stop — calls run again.
      expect(await server.dispatcher.dispatch('demo_echo', { value: 'after' })).toMatchObject({
        ok: true,
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })
})

describe('trace plugin replay (in-process)', () => {
  it('replays a recorded session and reports all calls matched', async () => {
    const file = await tmpFile()
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file })
      await server.dispatcher.dispatch('demo_echo', { value: 'a' })
      await server.dispatcher.dispatch('demo_echo', { value: 'b' })
      await server.dispatcher.dispatch('trace_stop', {})

      expect(await server.dispatcher.dispatch('trace_replay', { path: file })).toMatchObject({
        ok: true,
        replayed: 2,
        matched: 2,
        diverged: 0,
        skipped: 0,
        dry_run: false,
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('dry-run re-validates without dispatching', async () => {
    const file = await tmpFile()
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file })
      await server.dispatcher.dispatch('demo_echo', { value: 'a' })
      await server.dispatcher.dispatch('trace_stop', {})
      expect(
        await server.dispatcher.dispatch('trace_replay', { path: file, dryRun: true }),
      ).toMatchObject({ ok: true, replayed: 1, matched: 1, dry_run: true })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('rejects replay of a missing or invalid artifact', async () => {
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      expect(
        await server.dispatcher.dispatch('trace_replay', { path: '/no/such/trace-xyz.jsonl' }),
      ).toMatchObject({ ok: false, code: 'trace.ARTIFACT_NOT_FOUND' })
      const invalid = await tmpFile()
      await writeFile(invalid, 'not-json\n', 'utf8')
      expect(await server.dispatcher.dispatch('trace_replay', { path: invalid })).toMatchObject({
        ok: false,
        code: 'trace.ARTIFACT_INVALID',
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('rejects a trace whose call record has no tool name (ARTIFACT_INVALID, never a crash)', async () => {
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      const file = await tmpFile()
      // A JSON-parseable record of kind "call" but with no `tool` would otherwise reach replay and
      // TypeError on skipTool(tool); it must fail as a classified artifact error.
      await writeFile(file, '{"kind":"call","ok":true,"args":{},"result":{}}\n', 'utf8')
      expect(await server.dispatcher.dispatch('trace_replay', { path: file })).toMatchObject({
        ok: false,
        code: 'trace.ARTIFACT_INVALID',
      })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('never dispatches a hidden eval tool when replaying a crafted trace (allowEval off)', async () => {
    // The full core surface is registered but eval is hidden (no --allow-eval). A hand-crafted
    // trace naming electron_eval_main must NOT reach the eval handler on replay: re-dispatch funnels
    // through the same dispatch() whose tool map omits the hidden tool, so it returns unknown-tool.
    // This pins the central reason --allow-eval exists, on the re-dispatch path.
    const file = await tmpFile()
    await writeFile(
      file,
      `${JSON.stringify({
        kind: 'call',
        tool: 'electron_eval_main',
        ok: true,
        args: { code: 'return 1', sessionId: 's1' },
        result: { ok: true, _meta: { session_id: 's1' } },
      })}\n`,
      'utf8',
    )
    const server = await createServer({ plugins: [tracePlugin], allowEval: false })
    try {
      const report = (await server.dispatcher.dispatch('trace_replay', {
        path: file,
      })) as unknown as {
        ok: boolean
        calls: ReadonlyArray<{
          tool: string
          replayed_ok: boolean
          replayed_code?: string
          diverged: boolean
        }>
      }
      expect(report.ok).toBe(true)
      const evalCall = report.calls.find((c) => c.tool === 'electron_eval_main')
      expect(evalCall?.replayed_ok).toBe(false)
      expect(evalCall?.replayed_code).toBe('BAD_ARGUMENT') // unknown tool — the gate held
      expect(evalCall?.diverged).toBe(true)
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('detects schema drift in dry-run (a recorded tool no longer registered)', async () => {
    // Record a demo_echo call, then dry-run replay against a server WHERE demo_echo is absent: the
    // call no longer validates (unknown tool), so it diverges — without any dispatch.
    const file = await tmpFile()
    const recordServer = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await recordServer.dispatcher.dispatch('trace_start', { path: file })
      await recordServer.dispatcher.dispatch('demo_echo', { value: 'a' })
      await recordServer.dispatcher.dispatch('trace_stop', {})
    } finally {
      await recordServer.close().catch(() => undefined)
    }
    const replayServer = await createServer({ plugins: [tracePlugin] })
    try {
      expect(
        await replayServer.dispatcher.dispatch('trace_replay', { path: file, dryRun: true }),
      ).toMatchObject({ ok: true, replayed: 1, diverged: 1, dry_run: true })
    } finally {
      await replayServer.close().catch(() => undefined)
    }
  })
})

describe('trace plugin view (in-process)', () => {
  it('renders a recorded trace to a self-contained HTML report next to the artifact', async () => {
    const file = await tmpFile()
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file })
      await server.dispatcher.dispatch('demo_echo', { value: 'a' })
      await server.dispatcher.dispatch('demo_echo', { value: 'b' })
      await server.dispatcher.dispatch('trace_stop', {})

      const out = file.replace(/\.jsonl$/, '.html')
      const view = await server.dispatcher.dispatch('trace_view', { path: file })
      expect(view).toMatchObject({ ok: true, path: out, source: file, calls: 2 })

      const html = await readFile(out, 'utf8')
      expect(html.startsWith('<!doctype html>')).toBe(true)
      expect(html).toContain('demo_echo')
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('honours an explicit out path', async () => {
    const file = await tmpFile()
    const out = path.join(path.dirname(file), 'report.html')
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file })
      await server.dispatcher.dispatch('demo_echo', { value: 'a' })
      await server.dispatcher.dispatch('trace_stop', {})
      expect(await server.dispatcher.dispatch('trace_view', { path: file, out })).toMatchObject({
        ok: true,
        path: out,
      })
      expect((await readFile(out, 'utf8')).length).toBeGreaterThan(0)
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('rejects rendering a missing artifact', async () => {
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      expect(
        await server.dispatcher.dispatch('trace_view', { path: '/no/such/trace-xyz.jsonl' }),
      ).toMatchObject({ ok: false, code: 'trace.ARTIFACT_NOT_FOUND' })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('reports a write failure when the out path cannot be written', async () => {
    const file = await tmpFile()
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file })
      await server.dispatcher.dispatch('demo_echo', { value: 'a' })
      await server.dispatcher.dispatch('trace_stop', {})
      // `out` is an existing directory (the trace's parent), so writeFile fails with EISDIR.
      expect(
        await server.dispatcher.dispatch('trace_view', { path: file, out: path.dirname(file) }),
      ).toMatchObject({ ok: false, code: 'trace.ARTIFACT_WRITE_FAILED' })
    } finally {
      await server.close().catch(() => undefined)
    }
  })

  it('threads server appRoot into trace_start so electron_launch({}) preserves relative detected_main through trace_promote', async () => {
    const appRoot = await mkdtemp(path.join(tmpdir(), 'sw-trace-approot-'))
    created.push(appRoot)
    const file = path.join(appRoot, 'trace.jsonl')
    const fakeLaunch = defineTool({
      name: 'electron_launch',
      description: 'Stub launch returning detected_main inside appRoot.',
      inputSchema: z.object({}),
      operationType: 'command',
      handler: async (_args, ctx) =>
        makeSuccess(
          {
            session_id: 's1',
            detected_main: path.join(ctx.appRoot ?? appRoot, 'dist', 'main.js'),
          },
          { startedAt: ctx.startedAt, now: ctx.now },
        ),
    })

    const server = await createServer({ appRoot, plugins: [tracePlugin], tools: [fakeLaunch] })
    try {
      await server.dispatcher.dispatch('trace_start', { path: file })
      expect((await server.dispatcher.dispatch('electron_launch', {})).ok).toBe(true)
      await server.dispatcher.dispatch('trace_stop', {})

      const { calls } = await readTrace(file)
      expect(calls[0]?.detected_main).toBe('dist/main.js')

      const promoted = await server.dispatcher.dispatch('trace_promote', {
        path: file,
        format: 'playwright',
      })
      expect(promoted.ok).toBe(true)
      if (promoted.ok) {
        expect(promoted['translated_steps']).toBe(1)
        expect(promoted['partial_steps']).toBe(0)
        const specText = await readFile(String(promoted['path']), 'utf8')
        expect(specText).toContain('args: ["dist/main.js", ...testingStore]')
        expect(specText).not.toContain(appRoot)
      }
    } finally {
      await server.close().catch(() => undefined)
    }
  })
})

describe('trace plugin (over the MCP protocol)', () => {
  it('loads via the plugin model and captures a tools/call session', async () => {
    const file = await tmpFile()
    const server = await createServer({ plugins: [tracePlugin], tools: [demoTool] })
    const connection = await connectMcpTestClient(server)
    const { client } = connection
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name)
      expect(tools).toEqual(expect.arrayContaining(['trace_start', 'trace_stop', 'trace_status']))

      await client.callTool({ name: 'trace_start', arguments: { path: file } })
      await client.callTool({ name: 'demo_echo', arguments: { value: 'x' } })
      const stop = (await client.callTool({ name: 'trace_stop', arguments: {} })) as CallToolResult
      expect(envelopeOf(stop)).toMatchObject({ ok: true, records: 1 })

      const { calls } = await readTrace(file)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.tool).toBe('demo_echo')
    } finally {
      await connection.close()
      await server.close().catch(() => undefined)
    }
  })

  it('captures window recording events in trace_stop and matches published artifact bytes to disk', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-trace-video-plugin-'))
    created.push(dir)
    const file = path.join(dir, 'trace.jsonl')
    const { FakeSession, FakeTransport, fullCapabilities } =
      await import('../../testkit/src/index.js')
    const { TransportRegistry, OBSERVE_TOOLS } = await import('@electron-stagewright/core')
    const session = new FakeSession({
      windows: [{ id: 'win-0', index: 0, title: 'Main', visible: true, focused: true }],
    })
    const transport = new FakeTransport({
      id: 'playwright-electron',
      session,
      capabilities: fullCapabilities(),
    })
    const server = await createServer({
      screenshotDir: dir,
      plugins: [tracePlugin],
      tools: [...OBSERVE_TOOLS],
      transports: new TransportRegistry({ transports: [transport] }),
    })
    server.sessions.register(transport, session)
    const connection = await connectMcpTestClient(server)
    const { client } = connection
    try {
      await client.callTool({ name: 'trace_start', arguments: { path: file } })
      await server.dispatcher.dispatch('electron_record_start', {})
      const head = Buffer.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0xf0, 0x01, 0x40, 0x01, 0x01, 0x11, 0x00,
        0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xff, 0xd9,
      ])
      await session.emitScreencastFrame({ dataBase64: head.toString('base64') })
      await server.dispatcher.dispatch('electron_record_stop', {})

      const stop = (await client.callTool({ name: 'trace_stop', arguments: {} })) as CallToolResult
      const envelope = envelopeOf(stop)
      expect(envelope['ok']).toBe(true)
      expect((envelope['recordings'] as unknown[]).length).toBe(2)

      const link = stop.content.find((c) => c.type === 'resource_link')
      if (link?.type !== 'resource_link') throw new Error('Expected trace resource_link')
      const res = await client.readResource({ uri: link.uri })
      const content = res.contents[0]
      if (content === undefined || !('text' in content)) throw new Error('Expected text artifact')
      expect(content.text).toBe(await readFile(file, 'utf8'))
    } finally {
      await connection.close()
      await server.close().catch(() => undefined)
    }
  })
})
