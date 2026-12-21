/**
 * In-process contract and security coverage for `@electron-stagewright/plugin-webmcp`.
 *
 * Executes the real fixed renderer bodies inside a `node:vm` sandbox so list,
 * lookup-before-cap, TOCTOU, timeout, result bounding, and error-envelope
 * behavior are verified without requiring a Chromium binary. Real Electron
 * runtime behavior is covered in `webmcp-smoke.test.ts`.
 */

import { createContext, runInContext } from 'node:vm'

import { type StagewrightServer, type TransportCapabilities } from '@electron-stagewright/core'
import { FakeSession, fullCapabilities, TestLifecycle } from '@electron-stagewright/testkit'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import packageJson from '../package.json' with { type: 'json' }
import webmcpPlugin from '../src/index.js'
import {
  MAX_REF_EXPANSIONS,
  MAX_RESULT_CHARS,
  MAX_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_TEXT_CHARS,
  MAX_TOOLS,
  validateToolArgs,
} from '../src/webmcp.js'

const lifecycle = new TestLifecycle()
afterEach(() => lifecycle.cleanup())

interface MockRegisteredTool {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly annotations?: Record<string, unknown>
  readonly origin?: string
  readonly window?: unknown
  readonly source?: unknown
  readonly naturalLanguageProperties?: { readonly title?: string; readonly description?: string }
  readonly execute?: (args: unknown, opts?: { readonly signal?: AbortSignal }) => unknown
}

interface MockModelContextOptions {
  readonly tools?: () => MockRegisteredTool[]
  readonly executeTool?: (tool: MockRegisteredTool, args: unknown) => unknown
  readonly throwOnRead?: () => never
  readonly exposeModelContext?: boolean
  readonly window?: unknown
}

function makeRendererEvaluator(options: MockModelContextOptions = {}) {
  const expose = options.exposeModelContext ?? true
  return async (_target: 'main' | 'renderer', body: string, arg?: unknown): Promise<unknown> => {
    const doc: Record<string, unknown> = {}
    if (options.throwOnRead !== undefined) {
      Object.defineProperty(doc, 'modelContext', {
        configurable: true,
        get: options.throwOnRead,
      })
    } else if (expose) {
      const mc: Record<string, unknown> = {
        getTools: async () => (options.tools ? options.tools() : []),
      }
      const executeTool = options.executeTool
      if (executeTool !== undefined) {
        mc['executeTool'] = async (tool: MockRegisteredTool, callArgs: unknown) =>
          executeTool(tool, callArgs)
      }
      doc['modelContext'] = mc
    }
    const sandbox = createContext({
      document: doc,
      ...(options.window !== undefined ? { window: options.window } : {}),
      AbortController,
      setTimeout,
      clearTimeout,
      Promise,
      JSON,
      Array,
      Object,
      Error,
      Set,
      Number,
      String,
      Boolean,
    })
    const fn = runInContext(`(function(arg) { ${body} })`, sandbox) as (
      input: unknown,
    ) => Promise<unknown>
    return await fn(arg)
  }
}

async function open(
  session: FakeSession,
  capabilities: TransportCapabilities = fullCapabilities(),
): Promise<StagewrightServer> {
  const { server } = await lifecycle.createPluginTestServer(webmcpPlugin, { session, capabilities })
  return server
}

async function launch(server: StagewrightServer): Promise<string> {
  return lifecycle.launch(server)
}

describe('webmcp plugin — manifest & surface policy', () => {
  it('registers 3 experimental tools with correct operationTypes and no eval gate', async () => {
    const server = await open(new FakeSession())
    expect(await server.dispatcher.dispatch('electron_plugins', {})).toMatchObject({
      ok: true,
      plugins: [
        {
          name: 'webmcp',
          version: packageJson.version,
          state: 'enabled',
          tools: [
            { name: 'webmcp_expect_tool', state: 'enabled' },
            { name: 'webmcp_invoke', state: 'enabled' },
            { name: 'webmcp_list', state: 'enabled' },
          ],
          requirements: { transportCapabilities: ['supportsRendererEval'] },
        },
      ],
    })

    const manifest = server.dispatcher.listManifest()
    const listEntry = manifest.find((t) => t.name === 'webmcp_list')
    const invokeEntry = manifest.find((t) => t.name === 'webmcp_invoke')
    const expectEntry = manifest.find((t) => t.name === 'webmcp_expect_tool')

    expect(listEntry).toMatchObject({ operationType: 'query' })
    expect(invokeEntry).toMatchObject({ operationType: 'command' })
    expect(expectEntry).toMatchObject({ operationType: 'query' })
    for (const entry of [listEntry, invokeEntry, expectEntry]) {
      expect(entry?.requiresEvalFlag).toBeUndefined()
      expect(entry?.description).toContain('[Experimental]')
      expect(entry?.description).not.toContain('--allow-eval')
      expect(entry?.description).not.toContain('EVAL_REQUIRED')
    }
  })

  it('returns webmcp.UNAVAILABLE when WebMCP is not exposed or throws SecurityError', async () => {
    const missingServer = await open(
      new FakeSession({ evaluate: makeRendererEvaluator({ exposeModelContext: false }) }),
    )
    const missingSid = await launch(missingServer)
    expect(
      await missingServer.dispatcher.dispatch('webmcp_list', { sessionId: missingSid }),
    ).toMatchObject({
      ok: false,
      code: 'webmcp.UNAVAILABLE',
      retryable: false,
      details: { reason: 'not_exposed' },
    })

    const secServer = await open(
      new FakeSession({
        evaluate: makeRendererEvaluator({
          throwOnRead: () => {
            throw new DOMException(
              'document.modelContext cannot be used when document.domain is enabled.',
              'SecurityError',
            )
          },
        }),
      }),
    )
    const secSid = await launch(secServer)
    expect(await secServer.dispatcher.dispatch('webmcp_list', { sessionId: secSid })).toMatchObject(
      {
        ok: false,
        code: 'webmcp.UNAVAILABLE',
        retryable: false,
        details: { reason: 'security_error' },
      },
    )
  })

  it('enforces supportsRendererEval, supportsSurfaceTargeting, and active surface without calling activateSurface', async () => {
    const noEvalCaps: TransportCapabilities = {
      ...fullCapabilities(),
      supportsRendererEval: false,
    }
    const noEvalServer = await open(new FakeSession(), noEvalCaps)
    const noEvalSid = await launch(noEvalServer)
    expect(
      await noEvalServer.dispatcher.dispatch('webmcp_list', { sessionId: noEvalSid }),
    ).toMatchObject({ ok: false, code: 'webmcp.UNSUPPORTED' })

    const noSurfaceCaps: TransportCapabilities = {
      ...fullCapabilities(),
      supportsSurfaceTargeting: false,
    }
    const noSurfaceServer = await open(
      new FakeSession({ evaluate: makeRendererEvaluator({ tools: () => [] }) }),
      noSurfaceCaps,
    )
    const noSurfaceSid = await launch(noSurfaceServer)
    expect(
      await noSurfaceServer.dispatcher.dispatch('webmcp_list', {
        sessionId: noSurfaceSid,
        surfaceId: 'surf-other',
      }),
    ).toMatchObject({ ok: false, code: 'webmcp.UNSUPPORTED' })
    const noSurfaceOk = (await noSurfaceServer.dispatcher.dispatch('webmcp_list', {
      sessionId: noSurfaceSid,
    })) as Record<string, unknown>
    expect(noSurfaceOk['ok']).toBe(true)
    expect('surface_id' in noSurfaceOk).toBe(false)

    const session = new FakeSession({ evaluate: makeRendererEvaluator({ tools: () => [] }) })
    const activateSpy = vi.spyOn(session, 'activateSurface')
    const server = await open(session)
    const sid = await launch(server)
    expect(
      await server.dispatcher.dispatch('webmcp_list', {
        sessionId: sid,
        surfaceId: 'wrong-surface',
      }),
    ).toMatchObject({
      ok: false,
      code: 'webmcp.SURFACE_NOT_ACTIVE',
      next_actions: ['electron_surfaces_list', 'electron_switch_surface'],
      details: { requested_surface_id: 'wrong-surface', active_surface_id: '__default__' },
    })
    expect(activateSpy).not.toHaveBeenCalled()
  })
})

describe('webmcp plugin — listing, caps, and lookup-before-cap', () => {
  it('marks untrusted_app_content, strips canonicalSchemaJson publicly, truncates texts/lists, and finds tool #201', async () => {
    const executed: unknown[] = []
    const manyTools: MockRegisteredTool[] = Array.from({ length: MAX_TOOLS + 1 }, (_, i) => ({
      name: `tool_${i + 1}`,
      description: i === 0 ? 'x'.repeat(MAX_TEXT_CHARS + 500) : `Tool ${i + 1}`,
      origin: 'http://127.0.0.1:4123',
      inputSchema: {
        type: 'object',
        properties: { n: { type: 'number' } },
        required: ['n'],
      },
      annotations: { readOnlyHint: i === MAX_TOOLS },
      execute: async (callArgs) => {
        executed.push(callArgs)
        return { index: i + 1, echoed: callArgs }
      },
    }))

    const server = await open(
      new FakeSession({ evaluate: makeRendererEvaluator({ tools: () => manyTools }) }),
    )
    const sid = await launch(server)

    const listed = (await server.dispatcher.dispatch('webmcp_list', {
      sessionId: sid,
    })) as unknown as Record<string, unknown> & { tools: Array<Record<string, unknown>> }
    expect(listed).toMatchObject({
      ok: true,
      experimental: true,
      webmcp_available: true,
      api_surface: 'document.modelContext',
      surface_id: '__default__',
      trust: 'untrusted_app_content',
      count: MAX_TOOLS + 1,
      truncated: true,
    })
    expect(listed.tools).toHaveLength(MAX_TOOLS)
    const firstTool = listed.tools[0]
    expect(typeof firstTool?.['description']).toBe('string')
    expect((firstTool?.['description'] as string | undefined)?.length).toBe(MAX_TEXT_CHARS)
    expect('canonicalSchemaJson' in (firstTool ?? {})).toBe(false)
    expect('canonicalSchemas' in listed).toBe(false)

    // Tool #201 must still be found by webmcp_expect_tool and webmcp_invoke (lookup before cap).
    const expected = (await server.dispatcher.dispatch('webmcp_expect_tool', {
      sessionId: sid,
      name: `tool_${MAX_TOOLS + 1}`,
      requiredArgs: ['n'],
      expectedProperties: ['n'],
      readOnlyHint: true,
    })) as unknown as Record<string, unknown> & { tool: Record<string, unknown> }
    expect(expected).toMatchObject({ ok: true, matched: true, trust: 'untrusted_app_content' })
    expect('canonicalSchemaJson' in expected.tool).toBe(false)

    const invoked = await server.dispatcher.dispatch('webmcp_invoke', {
      sessionId: sid,
      name: `tool_${MAX_TOOLS + 1}`,
      args: { n: 201 },
    })
    expect(invoked).toMatchObject({
      ok: true,
      tool: `tool_${MAX_TOOLS + 1}`,
      enforced_operation_type: 'command',
      declared_annotations: { readOnlyHint: true },
      result: { index: MAX_TOOLS + 1, echoed: { n: 201 } },
      truncated: false,
    })
    expect(executed).toEqual([{ n: 201 }])
  })
})

describe('webmcp plugin — hardened server-side Ajv validation', () => {
  it('accepts Draft-07 (http/https), Draft 2020-12 (http/https), omitted schema, null schema, and repeated $id', () => {
    const uris = [
      undefined,
      'http://json-schema.org/draft-07/schema',
      'http://json-schema.org/draft-07/schema#',
      'https://json-schema.org/draft-07/schema',
      'https://json-schema.org/draft-07/schema#',
      'http://json-schema.org/draft/2020-12/schema',
      'https://json-schema.org/draft/2020-12/schema',
      'https://json-schema.org/draft/2020-12/schema#',
    ]
    for (const $schema of uris) {
      const schema = {
        ...($schema !== undefined ? { $schema } : {}),
        $id: 'https://example.test/same-id.json',
        type: 'object',
        properties: { count: { type: 'integer' } },
        required: ['count'],
        additionalProperties: false,
      }
      expect(validateToolArgs(schema, { count: 3 })).toEqual({ ok: true })
      expect(validateToolArgs(schema, { count: 'bad' })).toMatchObject({
        ok: false,
        kind: 'invalid_args',
      })
    }

    expect(validateToolArgs(undefined, { anything: 1 })).toEqual({ ok: true })
    expect(validateToolArgs(null, { anything: 1 })).toEqual({ ok: true })
  })

  it('rejects unknown $schema, non-object schema, oversized/deep schema, external/cyclic/bomb $ref', () => {
    expect(
      validateToolArgs({ $schema: 'https://example.test/custom-draft', type: 'object' }, {}),
    ).toMatchObject({ ok: false, kind: 'invalid_schema' })
    expect(validateToolArgs('not-an-object', {})).toMatchObject({
      ok: false,
      kind: 'invalid_schema',
    })
    expect(validateToolArgs([], {})).toMatchObject({ ok: false, kind: 'invalid_schema' })

    const hugeSchema = {
      type: 'object',
      description: 'a'.repeat(MAX_SCHEMA_BYTES + 100),
    }
    expect(validateToolArgs(hugeSchema, {})).toMatchObject({ ok: false, kind: 'invalid_schema' })

    let deep: Record<string, unknown> = { type: 'string' }
    for (let i = 0; i <= MAX_SCHEMA_DEPTH + 2; i++) {
      deep = { type: 'object', properties: { nested: deep } }
    }
    expect(validateToolArgs(deep, {})).toMatchObject({ ok: false, kind: 'invalid_schema' })

    expect(
      validateToolArgs({ type: 'object', properties: { a: { $ref: 'https://evil.test/s' } } }, {}),
    ).toMatchObject({ ok: false, kind: 'invalid_schema' })
    expect(
      validateToolArgs({ type: 'object', properties: { a: { $ref: '#' } } }, {}),
    ).toMatchObject({ ok: false, kind: 'invalid_schema' })
    expect(
      validateToolArgs({ type: 'object', properties: { a: { $dynamicRef: '#meta' } } }, {}),
    ).toMatchObject({ ok: false, kind: 'invalid_schema' })

    // Cyclic local $ref
    expect(
      validateToolArgs(
        {
          $defs: {
            a: { $ref: '#/$defs/b' },
            b: { $ref: '#/$defs/a' },
          },
          $ref: '#/$defs/a',
        },
        {},
      ),
    ).toMatchObject({ ok: false, kind: 'invalid_schema' })

    // Exponential DAG $ref bomb (2^9 = 512 > MAX_REF_EXPANSIONS)
    const defs: Record<string, unknown> = {
      d0: { type: 'object' },
    }
    for (let i = 1; i <= 9; i++) {
      defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] }
    }
    expect(MAX_REF_EXPANSIONS).toBeLessThan(512)
    expect(validateToolArgs({ $defs: defs, $ref: '#/$defs/d9' }, {})).toMatchObject({
      ok: false,
      kind: 'invalid_schema',
    })
  })

  it('blocks ReDoS via patternProperties (including additionalProperties:false) and skips pattern execution', () => {
    const evilInput = 'a'.repeat(40) + '!'

    const t0 = performance.now()
    const ppResult = validateToolArgs(
      {
        type: 'object',
        additionalProperties: false,
        patternProperties: { '^(a+)+$': { type: 'string' } },
      },
      { [evilInput]: 'x' },
    )
    expect(ppResult).toMatchObject({ ok: false, kind: 'invalid_schema' })
    expect(performance.now() - t0).toBeLessThan(500)

    const t1 = performance.now()
    const patternResult = validateToolArgs(
      {
        type: 'object',
        properties: { text: { type: 'string', pattern: '^(a+)+$' } },
        required: ['text'],
      },
      { text: evilInput },
    )
    expect(patternResult).toEqual({ ok: true })
    expect(performance.now() - t1).toBeLessThan(500)
  })
})

describe('webmcp plugin — invocation, ambiguity, TOCTOU, timeout, cancellation, and expect_tool', () => {
  it('supports Chromium 156 executeTool fallback and rejects INVALID_ARGS before calling handler', async () => {
    const calls: unknown[] = []
    const tool: MockRegisteredTool = {
      name: 'sum',
      description: 'Add two numbers',
      inputSchema: {
        type: 'object',
        properties: { a: { type: 'number' }, b: { type: 'number' } },
        required: ['a', 'b'],
        additionalProperties: false,
      },
    }
    const server = await open(
      new FakeSession({
        evaluate: makeRendererEvaluator({
          tools: () => [tool],
          executeTool: (t, callArgs) => {
            calls.push({ name: t.name, callArgs })
            const { a, b } = callArgs as { a: number; b: number }
            return JSON.stringify({ total: a + b })
          },
        }),
      }),
    )
    const sid = await launch(server)

    expect(
      await server.dispatcher.dispatch('webmcp_invoke', {
        sessionId: sid,
        name: 'sum',
        args: { a: 'bad', b: 2 },
      }),
    ).toMatchObject({ ok: false, code: 'webmcp.INVALID_ARGS' })
    expect(
      await server.dispatcher.dispatch('webmcp_invoke', { sessionId: sid, name: 'missing' }),
    ).toMatchObject({
      ok: false,
      code: 'webmcp.TOOL_NOT_FOUND',
      details: { name: 'missing' },
      next_actions: ['webmcp_list'],
    })
    expect(calls).toHaveLength(0)

    expect(
      await server.dispatcher.dispatch('webmcp_invoke', {
        sessionId: sid,
        name: 'sum',
        args: { a: 2, b: 3 },
      }),
    ).toMatchObject({
      ok: true,
      tool: 'sum',
      enforced_operation_type: 'command',
      result: { total: 5 },
      raw_text: '{"total":5}',
      truncated: false,
    })
    expect(calls).toHaveLength(1)
  })

  it('fails closed with webmcp.TOOL_AMBIGUOUS on duplicate names (with or without tool.source)', async () => {
    const executed = vi.fn()
    const dupTools: MockRegisteredTool[] = [
      { name: 'shared', origin: 'http://127.0.0.1:4000', execute: executed },
      {
        name: 'shared',
        origin: 'http://127.0.0.1:4000',
        source: { location: { href: 'http://127.0.0.1:4000/child' } },
        execute: executed,
      },
    ]
    const server = await open(
      new FakeSession({ evaluate: makeRendererEvaluator({ tools: () => dupTools }) }),
    )
    const sid = await launch(server)

    expect(
      await server.dispatcher.dispatch('webmcp_invoke', { sessionId: sid, name: 'shared' }),
    ).toMatchObject({
      ok: false,
      code: 'webmcp.TOOL_AMBIGUOUS',
      next_actions: ['electron_surfaces_list', 'electron_switch_surface'],
      details: {
        name: 'shared',
        candidates: [
          { name: 'shared', origin: 'http://127.0.0.1:4000', frame_url: null },
          {
            name: 'shared',
            origin: 'http://127.0.0.1:4000',
            frame_url: 'http://127.0.0.1:4000/child',
          },
        ],
      },
    })
    expect(
      await server.dispatcher.dispatch('webmcp_expect_tool', { sessionId: sid, name: 'shared' }),
    ).toMatchObject({ ok: false, code: 'webmcp.TOOL_AMBIGUOUS' })
    expect(executed).not.toHaveBeenCalled()
  })

  it('scopes active subframe tools to window and descendants, excluding ancestor frame tools', async () => {
    const hostWin: Record<string, unknown> = {
      location: { href: 'http://127.0.0.1:4000/host.html' },
    }
    hostWin['parent'] = hostWin
    const childWin: Record<string, unknown> = {
      location: { href: 'http://127.0.0.1:4000/child.html' },
      parent: hostWin,
    }
    const hostExec = vi.fn(async () => ({ owner: 'host' }))
    const childExec = vi.fn(async () => ({ owner: 'child' }))
    const bothTools: MockRegisteredTool[] = [
      { name: 'shared', origin: 'http://127.0.0.1:4000', window: hostWin, execute: hostExec },
      { name: 'shared', origin: 'http://127.0.0.1:4000', window: childWin, execute: childExec },
    ]

    const childServer = await open(
      new FakeSession({
        evaluate: makeRendererEvaluator({ tools: () => bothTools, window: childWin }),
      }),
    )
    const sid = await launch(childServer)
    expect(
      await childServer.dispatcher.dispatch('webmcp_invoke', { sessionId: sid, name: 'shared' }),
    ).toMatchObject({ ok: true, result: { owner: 'child' } })
    expect(childExec).toHaveBeenCalledTimes(1)
    expect(hostExec).not.toHaveBeenCalled()
  })

  it('aborts with webmcp.TOOL_CHANGED when inputSchema mutates between lookup and invocation', async () => {
    let calls = 0
    const executed = vi.fn()
    const server = await open(
      new FakeSession({
        evaluate: makeRendererEvaluator({
          tools: () => {
            calls += 1
            return [
              {
                name: 'mutate',
                inputSchema:
                  calls === 1
                    ? { type: 'object', properties: { x: { type: 'number' } } }
                    : { type: 'object', properties: { x: { type: 'string' } } },
                execute: executed,
              },
            ]
          },
        }),
      }),
    )
    const sid = await launch(server)

    expect(
      await server.dispatcher.dispatch('webmcp_invoke', {
        sessionId: sid,
        name: 'mutate',
        args: { x: 1 },
      }),
    ).toMatchObject({ ok: false, code: 'webmcp.TOOL_CHANGED', retryable: false })
    expect(executed).not.toHaveBeenCalled()
  })

  it('returns non-retryable webmcp.INVOCATION_TIMEOUT and aborts AbortSignal when handler hangs', async () => {
    let aborted = false
    const server = await open(
      new FakeSession({
        evaluate: makeRendererEvaluator({
          tools: () => [
            {
              name: 'hang',
              execute: (_args, opts) =>
                new Promise(() => {
                  opts?.signal?.addEventListener('abort', () => {
                    aborted = true
                  })
                }),
            },
          ],
        }),
      }),
    )
    const sid = await launch(server)

    expect(
      await server.dispatcher.dispatch('webmcp_invoke', {
        sessionId: sid,
        name: 'hang',
        timeoutMs: 120,
      }),
    ).toMatchObject({
      ok: false,
      code: 'webmcp.INVOCATION_TIMEOUT',
      retryable: false,
      details: { tool: 'hang', timeout_ms: 120, outcome: 'unknown' },
    })
    expect(aborted).toBe(true)
  })

  it('bounds oversized results, rejects circular results, and maps context destruction on invoke', async () => {
    const server = await open(
      new FakeSession({
        evaluate: makeRendererEvaluator({
          tools: () => [
            { name: 'big', execute: async () => 'z'.repeat(MAX_RESULT_CHARS + 500) },
            {
              name: 'circ',
              execute: async () => {
                const a: Record<string, unknown> = {}
                a['self'] = a
                return a
              },
            },
          ],
        }),
      }),
    )
    const sid = await launch(server)

    const bigRes = (await server.dispatcher.dispatch('webmcp_invoke', {
      sessionId: sid,
      name: 'big',
    })) as Record<string, unknown>
    expect(bigRes).toMatchObject({ ok: true, truncated: true })
    expect((bigRes['result'] as string).length).toBe(MAX_RESULT_CHARS)

    expect(
      await server.dispatcher.dispatch('webmcp_invoke', { sessionId: sid, name: 'circ' }),
    ).toMatchObject({ ok: false, code: 'webmcp.INVOCATION_FAILED', retryable: false })

    // Context destroyed during the invoke evaluate call.
    let evalCount = 0
    const navServer = await open(
      new FakeSession({
        evaluate: async (_target, body, arg) => {
          evalCount += 1
          if (evalCount === 1) {
            return makeRendererEvaluator({ tools: () => [{ name: 'nav' }] })('renderer', body, arg)
          }
          throw new Error('Execution context was destroyed, most likely because of a navigation.')
        },
      }),
    )
    const navSid = await launch(navServer)
    evalCount = 0
    expect(
      await navServer.dispatcher.dispatch('webmcp_invoke', { sessionId: navSid, name: 'nav' }),
    ).toMatchObject({
      ok: false,
      code: 'webmcp.INVOCATION_FAILED',
      retryable: false,
      details: { tool: 'nav', outcome: 'unknown', reason: 'context_destroyed' },
    })
  })

  it('respects cooperative cancellation via ctx.signal before invoking', async () => {
    const executed = vi.fn()
    const server = await open(
      new FakeSession({
        evaluate: makeRendererEvaluator({
          tools: () => [{ name: 'cancel_me', execute: executed }],
        }),
      }),
    )
    const sid = await launch(server)
    const controller = new AbortController()
    controller.abort()
    const res = await server.dispatcher.dispatch(
      'webmcp_invoke',
      { sessionId: sid, name: 'cancel_me' },
      { signal: controller.signal },
    )
    expect(res).toMatchObject({ ok: false, code: 'OPERATION_CANCELLED' })
    expect(executed).not.toHaveBeenCalled()
  })

  it('asserts exists:false and reports detailed webmcp.EXPECTATION_FAILED mismatches', async () => {
    const server = await open(
      new FakeSession({
        evaluate: makeRendererEvaluator({
          tools: () => [
            {
              name: 'get_status',
              inputSchema: {
                type: 'object',
                properties: { id: { type: 'string' } },
                required: ['id'],
              },
              annotations: { readOnlyHint: false },
            },
          ],
        }),
      }),
    )
    const sid = await launch(server)

    expect(
      await server.dispatcher.dispatch('webmcp_expect_tool', {
        sessionId: sid,
        name: 'missing_tool',
        exists: false,
      }),
    ).toMatchObject({ ok: true, matched: true, name: 'missing_tool', exists: false })

    expect(
      await server.dispatcher.dispatch('webmcp_expect_tool', {
        sessionId: sid,
        name: 'missing_tool',
      }),
    ).toMatchObject({
      ok: false,
      code: 'webmcp.EXPECTATION_FAILED',
      details: { actual: { exists: false } },
      next_actions: ['webmcp_list'],
    })

    expect(
      await server.dispatcher.dispatch('webmcp_expect_tool', {
        sessionId: sid,
        name: 'get_status',
        exists: false,
      }),
    ).toMatchObject({ ok: false, code: 'webmcp.EXPECTATION_FAILED' })

    expect(
      await server.dispatcher.dispatch('webmcp_expect_tool', {
        sessionId: sid,
        name: 'get_status',
        requiredArgs: ['id', 'tenant'],
        expectedProperties: ['id', 'region'],
        readOnlyHint: true,
      }),
    ).toMatchObject({
      ok: false,
      code: 'webmcp.EXPECTATION_FAILED',
      details: {
        mismatches: [
          expect.stringContaining('tenant'),
          expect.stringContaining('region'),
          expect.stringContaining('readOnlyHint'),
        ],
      },
    })
  })
})
