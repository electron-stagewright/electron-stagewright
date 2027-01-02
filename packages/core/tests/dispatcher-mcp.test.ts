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
  ReadBuffer,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
  serializeMessage,
  type CallToolResult,
  type ProgressToken,
} from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it } from 'vite-plus/test'
import { z } from 'zod'

import { makeError, makeSuccess } from '../src/errors/envelope.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { MAX_TOOL_RESULT_WIRE_BYTES } from '../src/server/tool-result.js'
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
    const rejected = expect(pending).rejects.toBeDefined()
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

  it('routes a valid call through the dispatcher success envelope', async () => {
    const client = await connectClient([echoTool])
    const result = (await client.callTool({
      name: 'test_echo',
      arguments: { value: 'hi' },
    })) as CallToolResult
    expect(result.isError).toBeFalsy()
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

  describe('ToolResultCodec wire-size cap', () => {
    const MAX_WIRE_BYTES = STDIO_DEFAULT_MAX_BUFFER_SIZE - 128 * 1024

    it('derives MAX_TOOL_RESULT_WIRE_BYTES from STDIO_DEFAULT_MAX_BUFFER_SIZE minus 128 KiB', () => {
      expect(MAX_TOOL_RESULT_WIRE_BYTES).toBe(MAX_WIRE_BYTES)
    })

    it('rejects oversized schema-less payloads (fast-reject, quote-escaped, multi-byte UTF-8) and keeps the client connected', async () => {
      const oversizeTool = defineTool({
        name: 'test_oversize',
        description: 'Return an oversized payload.',
        inputSchema: z.object({ mode: z.enum(['fast-reject', 'quotes', 'multibyte']) }),
        operationType: 'query',
        handler: async (args) => {
          if (args.mode === 'fast-reject') {
            // Raw JSON string exceeds MAX_WIRE_BYTES -> fast-reject omits details.bytes.
            return makeSuccess({ blob: 'a'.repeat(MAX_WIRE_BYTES + 1024) })
          }
          if (args.mode === 'quotes') {
            // 3.5M quotes -> ~7M chars in `text` (below fast-reject), then ~14M bytes once JSON-escaped inside content[0].text.
            return makeSuccess({ blob: '"'.repeat(3_500_000) })
          }
          // 4M 3-byte CJK chars = 12M UTF-8 bytes while text.length < MAX_WIRE_BYTES.
          return makeSuccess({ blob: '漢'.repeat(4_000_000) })
        },
      })
      const client = await connectClient([oversizeTool, echoTool])

      const fast = (await client.callTool({
        name: 'test_oversize',
        arguments: { mode: 'fast-reject' },
      })) as CallToolResult
      expect(fast.isError).toBe(true)
      const fastEnv = envelopeOf(fast)
      expect(fastEnv).toMatchObject({
        ok: false,
        code: 'RESULT_TOO_LARGE',
        retryable: false,
        http: 413,
        details: { max_bytes: MAX_WIRE_BYTES },
      })
      expect(
        Object.prototype.hasOwnProperty.call(
          fastEnv['details'] as Record<string, unknown>,
          'bytes',
        ),
      ).toBe(false)

      for (const mode of ['quotes', 'multibyte'] as const) {
        const res = (await client.callTool({
          name: 'test_oversize',
          arguments: { mode },
        })) as CallToolResult
        expect(res.isError).toBe(true)
        const env = envelopeOf(res)
        expect(env).toMatchObject({
          ok: false,
          code: 'RESULT_TOO_LARGE',
          details: { max_bytes: MAX_WIRE_BYTES },
        })
        const bytes = (env['details'] as { bytes?: number }).bytes
        expect(bytes).toBeGreaterThan(MAX_WIRE_BYTES)
        const line = serializeMessage({ jsonrpc: '2.0', id: 1, result: res })
        expect(() => new ReadBuffer().append(Buffer.from(line))).not.toThrow()
      }

      // Follow-up call succeeds on the same connected client.
      const followUp = (await client.callTool({
        name: 'test_echo',
        arguments: { value: 'alive-after-too-large' },
      })) as CallToolResult
      expect(followUp.isError).toBeFalsy()
      expect(envelopeOf(followUp)).toMatchObject({ ok: true, echo: 'alive-after-too-large' })
    })

    it('counts both content[0].text and structuredContent for outputSchema tools', async () => {
      const typedTool = defineTool({
        name: 'test_typed_large',
        description: 'Typed output tool.',
        inputSchema: z.object({}),
        outputSchema: z.object({ blob: z.string() }),
        operationType: 'query',
        handler: async () => makeSuccess({ blob: 'a'.repeat(5_500_000) }),
      })
      const client = await connectClient([typedTool])
      const result = (await client.callTool({
        name: 'test_typed_large',
        arguments: {},
      })) as CallToolResult
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toMatchObject({
        ok: false,
        code: 'RESULT_TOO_LARGE',
        details: { max_bytes: MAX_WIRE_BYTES },
      })
      expect(envelopeOf(result)).toEqual(result.structuredContent)
      const line = serializeMessage({ jsonrpc: '2.0', id: 1, result })
      expect(() => new ReadBuffer().append(Buffer.from(line))).not.toThrow()
    })

    it('accepts payloads right at the wire cap and passes ReadBuffer with 64 KiB reserve', async () => {
      const boundaryTool = defineTool({
        name: 'test_boundary',
        description: 'Return a payload near the cap.',
        inputSchema: z.object({ size: z.number().int().positive() }),
        operationType: 'query',
        handler: async (args) => makeSuccess({ blob: 'a'.repeat(args.size) }),
      })
      const typedBoundaryTool = defineTool({
        name: 'test_typed_boundary',
        description: 'Return a typed payload near the cap.',
        inputSchema: z.object({ size: z.number().int().positive() }),
        outputSchema: z.object({ blob: z.string() }),
        operationType: 'query',
        handler: async (args) => makeSuccess({ blob: 'a'.repeat(args.size) }),
      })
      const client = await connectClient([boundaryTool, typedBoundaryTool])

      // Schema-less: envelope overhead is ~100 bytes; leave 4 KiB margin so it is just under MAX_WIRE_BYTES.
      const resPlain = (await client.callTool({
        name: 'test_boundary',
        arguments: { size: MAX_WIRE_BYTES - 4096 },
      })) as CallToolResult
      expect(resPlain.isError).toBeFalsy()
      const plainLine = serializeMessage({
        jsonrpc: '2.0',
        id: Number.MAX_SAFE_INTEGER,
        result: resPlain,
      })
      expect(() => new ReadBuffer().append(Buffer.from(plainLine))).not.toThrow()
      expect(Buffer.byteLength(plainLine) + 64 * 1024).toBeLessThanOrEqual(
        STDIO_DEFAULT_MAX_BUFFER_SIZE,
      )

      // Typed: two copies on the wire, so ~half of MAX_WIRE_BYTES minus margin fits.
      const resTyped = (await client.callTool({
        name: 'test_typed_boundary',
        arguments: { size: Math.floor(MAX_WIRE_BYTES / 2) - 4096 },
      })) as CallToolResult
      expect(resTyped.isError).toBeFalsy()
      const typedLine = serializeMessage({
        jsonrpc: '2.0',
        id: Number.MAX_SAFE_INTEGER,
        result: resTyped,
      })
      expect(() => new ReadBuffer().append(Buffer.from(typedLine))).not.toThrow()
      expect(Buffer.byteLength(typedLine) + 64 * 1024).toBeLessThanOrEqual(
        STDIO_DEFAULT_MAX_BUFFER_SIZE,
      )
    })

    it('runs a mutating handler once and warns about standing side effects in the hint', async () => {
      let calls = 0
      const mutatingTool = defineTool({
        name: 'test_mutating_oversize',
        description: 'Mutating tool returning oversized result.',
        inputSchema: z.object({}),
        operationType: 'command',
        handler: async () => {
          calls += 1
          return makeSuccess({ blob: 'a'.repeat(MAX_WIRE_BYTES + 1024) })
        },
      })
      const client = await connectClient([mutatingTool])
      const result = (await client.callTool({
        name: 'test_mutating_oversize',
        arguments: {},
      })) as CallToolResult
      expect(calls).toBe(1)
      expect(result.isError).toBe(true)
      const env = envelopeOf(result)
      expect(env).toMatchObject({ ok: false, code: 'RESULT_TOO_LARGE', retryable: false })
      expect(String(env['hint'])).toMatch(/already ran/i)
      expect(String(env['hint'])).toMatch(/mutating/i)
    })

    it('preserves known original_code on oversized errors and drops unknown codes or oversized session_ids', async () => {
      const errorOversizeTool = defineTool({
        name: 'test_error_oversize',
        description: 'Return an oversized error envelope.',
        inputSchema: z.object({ mode: z.enum(['known', 'unknown-and-huge-session']) }),
        operationType: 'query',
        handler: async (args) => {
          if (args.mode === 'known') {
            return makeError('BAD_ARGUMENT', {
              details: { dump: 'a'.repeat(MAX_WIRE_BYTES + 1024) },
            })
          }
          // Malformed error with an unregistered huge code and huge _meta.session_id.
          return {
            ok: false as const,
            code: 'X'.repeat(500_000),
            error: 'x',
            hint: 'x',
            retryable: false,
            http: 500,
            details: { dump: 'a'.repeat(MAX_WIRE_BYTES + 1024) },
            _meta: {
              estimated_tokens: 1,
              elapsed_ms: 0,
              session_id: 's'.repeat(500_000),
            },
          }
        },
      })
      const client = await connectClient([errorOversizeTool])

      const known = (await client.callTool({
        name: 'test_error_oversize',
        arguments: { mode: 'known' },
      })) as CallToolResult
      expect(envelopeOf(known)).toMatchObject({
        ok: false,
        code: 'RESULT_TOO_LARGE',
        details: { max_bytes: MAX_WIRE_BYTES, original_code: 'BAD_ARGUMENT' },
      })

      const unknown = (await client.callTool({
        name: 'test_error_oversize',
        arguments: { mode: 'unknown-and-huge-session' },
      })) as CallToolResult
      const unknownEnv = envelopeOf(unknown)
      expect(unknownEnv).toMatchObject({
        ok: false,
        code: 'RESULT_TOO_LARGE',
        details: { max_bytes: MAX_WIRE_BYTES },
      })
      expect(
        Object.prototype.hasOwnProperty.call(
          unknownEnv['details'] as Record<string, unknown>,
          'original_code',
        ),
      ).toBe(false)
      expect(
        Object.prototype.hasOwnProperty.call(
          unknownEnv['_meta'] as Record<string, unknown>,
          'session_id',
        ),
      ).toBe(false)
      const line = serializeMessage({ jsonrpc: '2.0', id: 1, result: unknown })
      expect(Buffer.byteLength(line)).toBeLessThan(4096)
    })

    it('returns INTERNAL_ERROR when JSON.stringify(raw) produces undefined', async () => {
      const undefinedJsonTool = defineTool({
        name: 'test_undefined_json',
        description: 'Return an object whose toJSON returns undefined.',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async () =>
          Object.assign(makeSuccess({ value: 'x' }), {
            toJSON: () => undefined,
          }),
      })
      const client = await connectClient([undefinedJsonTool])
      const result = (await client.callTool({
        name: 'test_undefined_json',
        arguments: {},
      })) as CallToolResult
      expect(result.isError).toBe(true)
      expect(envelopeOf(result)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    })

    it('drops an oversized ambient sessionId in INTERNAL_ERROR fallback envelopes while preserving bounded ones', async () => {
      const badJsonTool = defineTool({
        name: 'test_failure_session_cap',
        description: 'Trigger ToolResultCodec.#failure() with an ambient sessionId.',
        inputSchema: z.object({ sessionId: z.string() }),
        outputSchema: z.object({ value: z.string() }),
        operationType: 'query',
        handler: async () => makeSuccess({ value: 'ok', extra: 1n }),
      })
      const client = await connectClient([badJsonTool])

      const bounded = (await client.callTool({
        name: 'test_failure_session_cap',
        arguments: { sessionId: 'sess-normal' },
      })) as CallToolResult
      expect(bounded.isError).toBe(true)
      expect(envelopeOf(bounded)).toMatchObject({
        ok: false,
        code: 'INTERNAL_ERROR',
        _meta: { session_id: 'sess-normal' },
      })

      const oversized = (await client.callTool({
        name: 'test_failure_session_cap',
        arguments: { sessionId: 's'.repeat(6_000_000) },
      })) as CallToolResult
      expect(oversized.isError).toBe(true)
      const env = envelopeOf(oversized)
      expect(env).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
      expect(
        Object.prototype.hasOwnProperty.call(env['_meta'] as Record<string, unknown>, 'session_id'),
      ).toBe(false)
      const line = serializeMessage({ jsonrpc: '2.0', id: 1, result: oversized })
      expect(() => new ReadBuffer().append(Buffer.from(line))).not.toThrow()
      expect(Buffer.byteLength(line)).toBeLessThan(4096)
    })
  })
})
