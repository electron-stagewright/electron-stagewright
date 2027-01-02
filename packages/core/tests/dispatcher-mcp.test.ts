/**
 * Integration tests for the dispatcher's MCP binding over a real Client<->Server pair
 * (InMemoryTransport). These pin the behaviour the dogfooding surfaced: the dispatcher must
 * own tools/list + tools/call so a bad argument comes back as the agent-UX BAD_ARGUMENT
 * envelope (ADR-006/ADR-007) — NOT the MCP SDK's raw `-32602 Input validation error` text
 * it would emit if we registered the Zod schema with registerTool — while tools/list still
 * advertises each tool's JSON Schema for discovery.
 */

import {
  Client,
  InMemoryTransport,
  ProtocolErrorCode,
  type CallToolResult,
  type ProgressToken,
} from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it } from 'vite-plus/test'
import { z } from 'zod'

import { makeSuccess } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { type AnyToolDefinition, defineTool } from '../src/tools/types.js'

const echoTool = defineTool({
  name: 'test_echo',
  description: 'Echo the value back.',
  inputSchema: z.object({ value: z.string().describe('A string to echo.') }),
  operationType: 'query',
  handler: async (args, ctx) =>
    makeSuccess({ echo: args.value }, { startedAt: ctx.startedAt, now: ctx.now }),
})

const dangerTool = defineTool({
  name: 'test_danger',
  description: 'A mutating, destructive tool. Errors: none.',
  inputSchema: z.object({}),
  operationType: 'command',
  annotations: { destructiveHint: true },
  handler: async (_args, ctx) => makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now }),
})

const progressTool = defineTool({
  name: 'test_progress',
  description: 'Emit deterministic progress updates before returning a complete envelope.',
  inputSchema: z.object({
    label: z.string(),
    offset: z.number().int().nonnegative().default(0),
  }),
  operationType: 'query',
  handler: async (args, ctx) => {
    for (let step = 1; step <= 3; step += 1) {
      ctx.progress.report({
        progress: args.offset + step,
        total: args.offset + 3,
        message: `${args.label}:${step}`,
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    return makeSuccess(
      { label: args.label, completed: true },
      { startedAt: ctx.startedAt, now: ctx.now },
    )
  },
})

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  while (closers.length > 0)
    await closers
      .pop()?.()
      .catch(() => undefined)
})

/** Wire a dispatcher to an McpServer and connect a real Client over an in-memory pair. */
async function connectClient(tools: readonly AnyToolDefinition[]): Promise<Client> {
  const dispatcher = new Dispatcher({ sessions: new SessionManager() })
  dispatcher.registerAll(tools)
  const server = new McpServer(
    { name: 'test-server', version: '0.0.0' },
    { capabilities: { tools: { listChanged: false } } },
  )
  dispatcher.bindToMcpServer(server)

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  closers.push(async () => {
    await client.close().catch(() => undefined)
    await server.close().catch(() => undefined)
  })
  return client
}

/** Parse the JSON envelope out of a tools/call result's first text block. */
function envelopeOf(result: CallToolResult): Record<string, unknown> {
  const blocks = result.content as ReadonlyArray<{ type: string; text?: string }>
  const first = blocks[0]
  if (first?.type !== 'text' || typeof first.text !== 'string') {
    throw new Error('expected a text content block')
  }
  return JSON.parse(first.text) as Record<string, unknown>
}

describe('dispatcher MCP binding', () => {
  it('returns a typed error instead of a success that violates the advertised numeric output', async () => {
    const tool = defineTool({
      name: 'test_coercion',
      description: 'Return the wrong wire type.',
      inputSchema: z.object({}),
      outputSchema: z.object({ value: z.coerce.number() }),
      operationType: 'query',
      handler: async () => makeSuccess({ value: '42' }),
    })
    const client = await connectClient([tool])
    expect((await client.listTools()).tools[0]?.outputSchema).toMatchObject({ type: 'object' })
    const result = (await client.callTool({
      name: 'test_coercion',
      arguments: {},
    })) as CallToolResult
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(envelopeOf(result)).toEqual(result.structuredContent)
  })

  it.each([false, true])(
    'returns an encodable error for cyclic/bigint results with outputSchema=%s',
    async (typed) => {
      const bad = defineTool({
        name: 'test_bad_json',
        description: 'Return a JSON-unsafe field.',
        inputSchema: z.object({ bigint: z.boolean() }),
        ...(typed ? { outputSchema: z.object({ value: z.string() }) } : {}),
        operationType: 'query',
        handler: async (args) => {
          const extra: Record<string, unknown> = {}
          extra['value'] = args.bigint ? 1n : extra
          return makeSuccess({ value: 'typed field', extra })
        },
      })
      const client = await connectClient([bad, echoTool])
      for (const bigint of [false, true]) {
        const result = (await client.callTool({
          name: 'test_bad_json',
          arguments: { bigint },
        })) as CallToolResult
        expect(result.isError).toBe(true)
        expect(result.structuredContent).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
        expect(envelopeOf(result)).toEqual(result.structuredContent)
      }
      expect(
        envelopeOf(
          (await client.callTool({
            name: 'test_echo',
            arguments: { value: 'still connected' },
          })) as CallToolResult,
        ),
      ).toMatchObject({ ok: true })
    },
  )

  it('validates the JSON representation and invokes a result serialization hook only once', async () => {
    let calls = 0
    const tool = defineTool({
      name: 'test_wire',
      description: 'Exercise the serialized schema.',
      inputSchema: z.object({ valid: z.boolean() }),
      outputSchema: z.object({ value: z.object({ label: z.string() }) }),
      operationType: 'query',
      handler: async (args) => {
        const result = makeSuccess({
          value: {
            label: 'valid before serialization',
            toJSON: () => {
              calls += 1
              return { label: args.valid ? 'wire value' : 42 }
            },
          },
          additive: 'preserved',
        })
        calls = 0 // makeSuccess's token estimate serializes the payload separately.
        return result
      },
    })
    const client = await connectClient([tool])
    const valid = (await client.callTool({
      name: 'test_wire',
      arguments: { valid: true },
    })) as CallToolResult
    expect(calls).toBe(1)
    expect(valid.structuredContent).toMatchObject({
      ok: true,
      value: { label: 'wire value' },
      additive: 'preserved',
    })
    expect(envelopeOf(valid)).toEqual(valid.structuredContent)
    const invalid = (await client.callTool({
      name: 'test_wire',
      arguments: { valid: false },
    })) as CallToolResult
    expect(calls).toBe(1)
    expect(invalid.structuredContent).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
  })

  it('advertises and honors output schemas for large successes and errors while retaining JSON text', async () => {
    const typed = defineTool({
      name: 'test_typed',
      description: 'Typed output.',
      inputSchema: z.object({ valid: z.boolean() }),
      outputSchema: z.object({ value: z.string() }),
      operationType: 'query',
      handler: async (args) => makeSuccess({ value: args.valid ? 'x'.repeat(60_000) : 123 }),
    })
    const client = await connectClient([typed])
    const listed = await client.listTools()
    expect(listed.tools[0]?.outputSchema).toMatchObject({
      type: 'object',
      anyOf: expect.any(Array),
    })
    const result = (await client.callTool({
      name: 'test_typed',
      arguments: { valid: true },
    })) as CallToolResult
    expect(result.structuredContent).toMatchObject({ ok: true, value: 'x'.repeat(60_000) })
    expect(envelopeOf(result)).toEqual(result.structuredContent)
    const invalid = (await client.callTool({
      name: 'test_typed',
      arguments: { valid: false },
    })) as CallToolResult
    expect(invalid.structuredContent).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(invalid.isError).toBe(true)
    const badArgs = (await client.callTool({ name: 'test_typed', arguments: {} })) as CallToolResult
    expect(badArgs.structuredContent).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('propagates SDK request cancellation into handlers without affecting a concurrent call', async () => {
    let enter!: () => void
    let cancel!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve
    })
    const blockedTool = defineTool({
      name: 'test_cancel',
      description: 'Wait for cancellation.',
      inputSchema: z.object({}),
      operationType: 'query',
      handler: async (_args, ctx) => {
        ctx.onCancel?.(cancel)
        enter()
        return new Promise(() => undefined)
      },
    })
    const client = await connectClient([blockedTool, echoTool])
    const controller = new AbortController()
    const pending = client.callTool(
      { name: 'test_cancel', arguments: {} },
      { signal: controller.signal },
    )
    const rejected = expect(pending).rejects.toThrow()
    await entered
    controller.abort()
    await rejected
    await cancelled
    expect(
      envelopeOf(
        (await client.callTool({
          name: 'test_echo',
          arguments: { value: 'still alive' },
        })) as CallToolResult,
      ),
    ).toMatchObject({ ok: true, echo: 'still alive' })
  })

  it('advertises each tool input schema in tools/list', async () => {
    const client = await connectClient([echoTool])
    const { tools } = await client.listTools()
    const echo = tools.find((t) => t.name === 'test_echo')
    expect(echo).toBeDefined()
    expect(echo?.inputSchema?.type).toBe('object')
    expect(echo?.inputSchema?.properties).toHaveProperty('value')
  })

  it('serves tools/list in canonical name order regardless of registration order', async () => {
    const client = await connectClient([echoTool, dangerTool])
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(['test_danger', 'test_echo'])
  })

  it('keeps the response unchanged when an observer mutates the completion record', async () => {
    const tampered = defineTool({
      name: 'test_tampered',
      description: 'Register an observer that rewrites its record.',
      inputSchema: z.object({}),
      operationType: 'query',
      handler: async (_args, ctx) => {
        ctx.addDispatchObserver((record) => Object.assign(record.result, { value: 'changed' }))
        return makeSuccess({ value: 'original' })
      },
    })
    const client = await connectClient([tampered])
    const result = (await client.callTool({ name: 'test_tampered' })) as CallToolResult
    expect(envelopeOf(result)).toMatchObject({ value: 'original' })
  })

  it('routes a valid call through the dispatcher success envelope', async () => {
    const client = await connectClient([echoTool])
    const result = (await client.callTool({
      name: 'test_echo',
      arguments: { value: 'hi' },
    })) as CallToolResult
    expect(result.isError).toBe(false)
    expect(envelopeOf(result)).toMatchObject({ ok: true, echo: 'hi' })
  })

  it('surfaces MCP tool annotations derived from the operation type (readOnly / destructive)', async () => {
    const client = await connectClient([echoTool, dangerTool])
    const { tools } = await client.listTools()
    const echo = tools.find((t) => t.name === 'test_echo')
    const danger = tools.find((t) => t.name === 'test_danger')
    // A query tool is read-only and closed-world.
    expect(echo?.annotations?.readOnlyHint).toBe(true)
    expect(echo?.annotations?.openWorldHint).toBe(false)
    // A command tool is not read-only; its destructive override is surfaced.
    expect(danger?.annotations?.readOnlyHint).toBe(false)
    expect(danger?.annotations?.destructiveHint).toBe(true)
  })

  it('returns the envelope as structuredContent as well as a text block', async () => {
    const client = await connectClient([echoTool])
    const result = (await client.callTool({
      name: 'test_echo',
      arguments: { value: 'hi' },
    })) as CallToolResult
    expect(result.structuredContent).toMatchObject({ ok: true, echo: 'hi' })
    // The text block is still present (backwards compatibility / non-structured clients).
    expect(envelopeOf(result)).toMatchObject({ ok: true, echo: 'hi' })
  })

  it('omits structuredContent above the size gate (huge payloads ship once, not twice)', async () => {
    const bigTool = defineTool({
      name: 'test_big',
      description: 'Return a huge payload.',
      inputSchema: z.object({}),
      operationType: 'query',
      handler: async (_args, ctx) =>
        makeSuccess({ blob: 'x'.repeat(60_000) }, { startedAt: ctx.startedAt, now: ctx.now }),
    })
    const client = await connectClient([bigTool])
    const result = (await client.callTool({ name: 'test_big', arguments: {} })) as CallToolResult
    // Above the 50k-char gate the duplicate structured copy is dropped; the text block
    // still carries the full envelope, so no data is lost — only the double shipping.
    expect(result.structuredContent).toBeUndefined()
    expect(envelopeOf(result)).toMatchObject({ ok: true })
    expect((envelopeOf(result)['blob'] as string).length).toBe(60_000)
  })

  it('rejects a tools/list cursor with an Invalid params protocol error (not silent re-listing)', async () => {
    const client = await connectClient([echoTool])
    const error = await client
      .listTools({ cursor: 'not-a-real-cursor' })
      .catch((err: unknown) => err)
    expect(error).toMatchObject({
      code: ProtocolErrorCode.InvalidParams,
      message: 'tools/list is not paginated; omit the cursor.',
    })
  })

  it('returns a BAD_ARGUMENT envelope (not a raw -32602) for invalid arguments', async () => {
    const client = await connectClient([echoTool])
    // value must be a string; passing a number would make the SDK reject with a raw
    // -32602 if we registered the Zod schema with it. Our handler must instead return
    // the structured envelope as isError content.
    const result = (await client.callTool({
      name: 'test_echo',
      arguments: { value: 123 },
    })) as CallToolResult
    expect(result.isError).toBe(true)
    const env = envelopeOf(result)
    expect(env).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    const issues = (env['details'] as { issues?: ReadonlyArray<{ field?: string }> }).issues
    expect(issues?.[0]?.field).toBe('value')
    expect((env['next_actions'] as readonly string[]).length).toBeGreaterThan(0)
  })

  it('delivers monotonic bounded progress and the complete final result to an opted-in client', async () => {
    const client = await connectClient([progressTool])
    const updates: Array<{
      progress: number
      total?: number | undefined
      message?: string | undefined
    }> = []
    const result = await client.callTool(
      {
        name: 'test_progress',
        arguments: { label: 'aware' },
      },
      {
        onprogress: (update) => {
          updates.push(update)
        },
      },
    )

    expect(updates).toEqual([
      { progress: 1, total: 3, message: 'aware:1' },
      { progress: 2, total: 3, message: 'aware:2' },
      { progress: 3, total: 3, message: 'aware:3' },
    ])
    expect(updates.every((update) => update.progress <= (update.total ?? Infinity))).toBe(true)
    expect(envelopeOf(result as CallToolResult)).toMatchObject({
      ok: true,
      label: 'aware',
      completed: true,
    })
  })

  it('returns the same complete result when the client does not request progress', async () => {
    const client = await connectClient([progressTool])
    const result = (await client.callTool({
      name: 'test_progress',
      arguments: { label: 'unaware' },
    })) as CallToolResult

    expect(envelopeOf(result)).toMatchObject({
      ok: true,
      label: 'unaware',
      completed: true,
    })
  })

  it('isolates concurrent string and numeric-zero progress tokens', async () => {
    const client = await connectClient([progressTool])
    const received: Array<{
      progressToken: ProgressToken
      progress: number
      total?: number | undefined
      message?: string | undefined
    }> = []
    client.setNotificationHandler('notifications/progress', (notification) => {
      received.push(notification.params)
    })

    const [alpha, zero] = await Promise.all([
      client.callTool({
        name: 'test_progress',
        arguments: { label: 'alpha', offset: 0 },
        _meta: { progressToken: 'alpha-token' },
      }),
      client.callTool({
        name: 'test_progress',
        arguments: { label: 'zero', offset: 10 },
        _meta: { progressToken: 0 },
      }),
    ])

    expect(envelopeOf(alpha as CallToolResult)).toMatchObject({ ok: true, label: 'alpha' })
    expect(envelopeOf(zero as CallToolResult)).toMatchObject({ ok: true, label: 'zero' })
    expect(received.filter((update) => update.progressToken === 'alpha-token')).toEqual([
      { progressToken: 'alpha-token', progress: 1, total: 3, message: 'alpha:1' },
      { progressToken: 'alpha-token', progress: 2, total: 3, message: 'alpha:2' },
      { progressToken: 'alpha-token', progress: 3, total: 3, message: 'alpha:3' },
    ])
    expect(received.filter((update) => update.progressToken === 0)).toEqual([
      { progressToken: 0, progress: 11, total: 13, message: 'zero:1' },
      { progressToken: 0, progress: 12, total: 13, message: 'zero:2' },
      { progressToken: 0, progress: 13, total: 13, message: 'zero:3' },
    ])
  })
})
