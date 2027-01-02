/**
 * Unit tests for the {@link Dispatcher}: registration-time validation, input
 * validation, error mapping, eval-flag gating, slow-op logging, the manifest,
 * and session-id correlation through AsyncLocalStorage.
 */

import { describe, expect, it } from 'vite-plus/test'
import { z } from 'zod'

import { type ErrorResponse, type SuccessResponse, makeSuccess } from '../src/errors/envelope.js'
import { StagewrightError } from '../src/errors/registry.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { StderrLogger } from '../src/server/logger.js'
import { type AnyToolDefinition, defineTool } from '../src/tools/types.js'

function newDispatcher(
  opts: { allowEval?: boolean; operationTimeoutMs?: number } = {},
): Dispatcher {
  return new Dispatcher({
    sessions: new SessionManager(),
    allowEval: opts.allowEval ?? false,
    ...(opts.operationTimeoutMs !== undefined
      ? { operationTimeoutMs: opts.operationTimeoutMs }
      : {}),
  })
}

const echoTool = defineTool({
  name: 'test_echo',
  description: 'Echo the value back.',
  inputSchema: z.object({ value: z.string() }),
  operationType: 'query',
  handler: async (args, ctx) =>
    makeSuccess({ echo: args.value }, { startedAt: ctx.startedAt, now: ctx.now }),
})

describe('Dispatcher registration', () => {
  it('rejects a tool with an invalid operationType at registration', () => {
    const d = newDispatcher()
    const bad = {
      name: 'test_bad',
      description: 'x',
      inputSchema: z.object({}),
      operationType: 'frobnicate',
      handler: async () => makeSuccess({}),
    } as unknown as AnyToolDefinition
    expect(() => d.register(bad)).toThrow(/invalid operationType/i)
  })

  it('rejects a duplicate tool name', () => {
    const d = newDispatcher()
    d.register(echoTool)
    expect(() => d.register(echoTool)).toThrow(/duplicate/i)
  })

  it('hides eval-gated tools unless the eval flag is set', () => {
    const evalTool = defineTool({
      name: 'test_eval',
      description: 'x',
      inputSchema: z.object({}),
      operationType: 'eval',
      requiresEvalFlag: true,
      handler: async (_args, ctx) => makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now }),
    })
    const off = newDispatcher({ allowEval: false })
    off.register(evalTool)
    expect(off.has('test_eval')).toBe(false)

    const on = newDispatcher({ allowEval: true })
    on.register(evalTool)
    expect(on.has('test_eval')).toBe(true)
  })

  it('rejects eval tools that do not declare the eval flag gate', () => {
    const d = newDispatcher({ allowEval: true })
    const evalTool = defineTool({
      name: 'test_eval_ungated',
      description: 'x',
      inputSchema: z.object({ body: z.string() }),
      operationType: 'eval',
      handler: async (_args, ctx) => makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now }),
    })

    expect(() => d.register(evalTool)).toThrow(/requiresEvalFlag/i)
  })
})

describe('Dispatcher dispatch', () => {
  it('runs a tool and returns its success envelope', async () => {
    const d = newDispatcher()
    d.register(echoTool)
    const res = await d.dispatch('test_echo', { value: 'hi' })
    expect(res).toMatchObject({ ok: true, echo: 'hi' })
    expect((res as SuccessResponse)._meta.estimated_tokens).toBeGreaterThan(0)
  })

  it('returns BAD_ARGUMENT for an unknown tool', async () => {
    const d = newDispatcher()
    const res = await d.dispatch('test_missing', {})
    expect(res.ok).toBe(false)
    expect((res as ErrorResponse).code).toBe('BAD_ARGUMENT')
  })

  it('returns BAD_ARGUMENT with issues for invalid arguments', async () => {
    const d = newDispatcher()
    d.register(echoTool)
    const res = await d.dispatch('test_echo', { value: 123 })
    expect(res.ok).toBe(false)
    expect((res as ErrorResponse).code).toBe('BAD_ARGUMENT')
    const issues = (res as ErrorResponse).details?.['issues']
    expect(Array.isArray(issues)).toBe(true)
  })

  it('enforces strict input schemas by default and formats unrecognized_keys with accepted params and suggestions', async () => {
    const d = newDispatcher()
    d.register(
      defineTool({
        name: 'test_wait_like',
        description: 'Wait-like tool.',
        inputSchema: z.object({
          selector: z.string(),
          timeoutMs: z.number().optional(),
        }),
        operationType: 'query',
        handler: async (_args, ctx) => makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now }),
      }),
    )
    const res = (await d.dispatch('test_wait_like', {
      selector: '#go',
      timeout: 5000,
    })) as ErrorResponse
    expect(res.ok).toBe(false)
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('"timeout"')
    expect(res.error).toContain('timeoutMs')
    expect(res.error).toContain('Accepted parameters: selector, timeoutMs')
    expect(res.next_actions?.[0]).toContain('timeoutMs')
    expect(res.details).toMatchObject({
      issues: [
        {
          field: '(root)',
          code: 'unrecognized_keys',
          keys: ['timeout'],
          accepted_parameters: ['selector', 'timeoutMs'],
          suggestions: { timeout: 'timeoutMs' },
        },
      ],
    })
  })

  it('reports no-parameter tools clearly when passed unrecognized arguments', async () => {
    const d = newDispatcher()
    d.register(
      defineTool({
        name: 'test_zero_args',
        description: 'Zero-arg tool.',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async (_args, ctx) => makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now }),
      }),
    )
    const res = (await d.dispatch('test_zero_args', { verbose: true })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('takes no parameters')
    expect(res.next_actions).toEqual(['Retry test_zero_args({}) with no parameters.'])
  })

  it('respects schemas that explicitly opt into passthrough/catchall', async () => {
    const d = newDispatcher()
    d.register(
      defineTool({
        name: 'test_open',
        description: 'Intentionally open schema.',
        inputSchema: z.object({ known: z.string() }).passthrough(),
        operationType: 'query',
        handler: async (args, ctx) =>
          makeSuccess({ got: args }, { startedAt: ctx.startedAt, now: ctx.now }),
      }),
    )
    const res = await d.dispatch('test_open', { known: 'ok', extra: 42 })
    expect(res).toMatchObject({ ok: true, got: { known: 'ok', extra: 42 } })
  })

  it('surfaces typo suggestions when a required parameter is misspelled, and qualifies nested object errors', async () => {
    const d = newDispatcher()
    d.register(
      defineTool({
        name: 'test_nested_strict',
        description: 'Tool with required param and strict nested objects.',
        inputSchema: z.object({
          selector: z.string(),
          x: z.number().optional(),
          y: z.number().optional(),
          filter: z
            .object({ role: z.string().optional(), name: z.string().optional() })
            .strict()
            .optional(),
          emptyOpts: z.object({}).strict().optional(),
        }),
        operationType: 'query',
        handler: async (_args, ctx) => makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now }),
      }),
    )

    // Misspelled required field: suggestion must be promoted into top-level error + next_actions.
    const typo = (await d.dispatch('test_nested_strict', { selctor: '#go' })) as ErrorResponse
    expect(typo.code).toBe('BAD_ARGUMENT')
    expect(typo.error).toContain('"selector" instead of "selctor"')
    expect(typo.next_actions?.[0]).toContain('use "selector" instead of "selctor"')

    // Nested strict object with typo qualifies the nested field instead of top-level params.
    const nestedTypo = (await d.dispatch('test_nested_strict', {
      selector: '#go',
      filter: { rol: 'button' },
    })) as ErrorResponse
    expect(nestedTypo.error).toContain('Accepted "filter" properties: role, name')
    expect(nestedTypo.next_actions?.[0]).toContain('corrected "filter" property name(s)')
    expect(nestedTypo.next_actions?.[0]).toContain('use "role" instead of "rol"')

    // Nested empty strict object must not instruct retrying the whole tool with `{}`.
    const nestedEmpty = (await d.dispatch('test_nested_strict', {
      selector: '#go',
      emptyOpts: { extra: 1 },
    })) as ErrorResponse
    expect(nestedEmpty.error).toContain('"emptyOpts" takes no properties')
    expect(nestedEmpty.next_actions?.[0]).toContain('empty "emptyOpts" object')
    expect(nestedEmpty.next_actions?.[0]).not.toContain('test_nested_strict({})')

    // Short/zero-overlap unknown keys ("id", "to", "xpath") must not suggest unrelated "x" / "y".
    const noFalsePositive = (await d.dispatch('test_nested_strict', {
      selector: '#go',
      id: 1,
      to: 2,
      xpath: '//div',
    })) as ErrorResponse
    const issue = (
      noFalsePositive.details?.['issues'] as Array<{ suggestions?: unknown }> | undefined
    )?.[0]
    expect(issue?.suggestions).toBeUndefined()
  })

  it('bounds unrecognized key reporting when a caller sends many or very long bogus keys', async () => {
    const d = newDispatcher()
    d.register(
      defineTool({
        name: 'test_bounded_keys',
        description: 'Tool with one param.',
        inputSchema: z.object({ ok: z.boolean().optional() }),
        operationType: 'query',
        handler: async (_args, ctx) => makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now }),
      }),
    )
    const many: Record<string, number> = { ['k'.repeat(200)]: 1 }
    for (let i = 0; i < 30; i += 1) many[`bogus_${i}`] = i
    const res = (await d.dispatch('test_bounded_keys', many)) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('+11 more')
    const issue = (
      res.details?.['issues'] as
        | Array<{ keys: string[]; truncated_keys_count?: number }>
        | undefined
    )?.[0]
    expect(issue?.keys).toHaveLength(20)
    expect(issue?.keys[0]?.length).toBeLessThanOrEqual(65)
    expect(issue?.truncated_keys_count).toBe(11)
  })

  it('maps a thrown StagewrightError to its code', async () => {
    const d = newDispatcher()
    d.register(
      defineTool({
        name: 'test_throw_sw',
        description: 'x',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async () => {
          throw new StagewrightError('NOT_RUNNING', 'no app here')
        },
      }),
    )
    const res = await d.dispatch('test_throw_sw', {})
    expect(res.ok).toBe(false)
    expect((res as ErrorResponse).code).toBe('NOT_RUNNING')
    expect((res as ErrorResponse).error).toBe('no app here')
  })

  it('maps a Node permission-model denial to HOST_PERMISSION_DENIED', async () => {
    const d = newDispatcher()
    d.register(
      defineTool({
        name: 'test_throw_denied',
        description: 'x',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async () => {
          throw Object.assign(new Error('Access to this API has been restricted.'), {
            code: 'ERR_ACCESS_DENIED',
            permission: 'FileSystemRead',
            resource: '/outside/main.js',
          })
        },
      }),
    )
    expect(await d.dispatch('test_throw_denied', {})).toMatchObject({
      ok: false,
      code: 'HOST_PERMISSION_DENIED',
      retryable: false,
      details: { permission: 'FileSystemRead', resource: '/outside/main.js' },
    })
  })

  it('maps an unexpected throw to INTERNAL_ERROR', async () => {
    const d = newDispatcher()
    d.register(
      defineTool({
        name: 'test_throw_raw',
        description: 'x',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async () => {
          throw new Error('boom')
        },
      }),
    )
    const res = await d.dispatch('test_throw_raw', {})
    expect(res.ok).toBe(false)
    expect((res as ErrorResponse).code).toBe('INTERNAL_ERROR')
    expect((res as ErrorResponse).error).toBe('boom')
  })

  it('routes object-shaped eval arguments through the keyword blocklist', async () => {
    const d = newDispatcher({ allowEval: true })
    let called = false
    d.register(
      defineTool({
        name: 'test_eval_body',
        description: 'x',
        inputSchema: z.object({ body: z.string() }),
        operationType: 'eval',
        requiresEvalFlag: true,
        handler: async (_args, ctx) => {
          called = true
          return makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now })
        },
      }),
    )

    const res = await d.dispatch('test_eval_body', { body: 'process.exit(0)' })
    expect(res.ok).toBe(false)
    expect((res as ErrorResponse).code).toBe('EVAL_BLOCKED_KEYWORD')
    expect(called).toBe(false)
  })

  it('logs a slow-op warning when a dispatch exceeds the threshold', async () => {
    let clock = 0
    const now = (): number => clock
    const lines: string[] = []
    const logger = new StderrLogger({ level: 'debug', sink: (l) => lines.push(l) })
    const d = new Dispatcher({
      sessions: new SessionManager(),
      logger,
      now,
      slowOpThresholdMs: 1000,
    })
    d.register(
      defineTool({
        name: 'test_slow',
        description: 'x',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async (_args, ctx) => {
          clock += 2000
          return makeSuccess({}, { startedAt: ctx.startedAt, now: ctx.now })
        },
      }),
    )
    await d.dispatch('test_slow', {})
    expect(lines.some((l) => l.includes('Slow tool execution'))).toBe(true)
  })

  it('never throws — a non-serialisable detail falls back to a clean envelope', async () => {
    const d = newDispatcher()
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    d.register(
      defineTool({
        name: 'test_bad_details',
        description: 'x',
        inputSchema: z.object({}),
        operationType: 'query',
        handler: async () => {
          throw new StagewrightError('INTERNAL_ERROR', 'with bad details', circular)
        },
      }),
    )
    const res = await d.dispatch('test_bad_details', {})
    expect(res.ok).toBe(false)
    expect((res as ErrorResponse).code).toBe('INTERNAL_ERROR')
    expect((res as ErrorResponse).details).toBeUndefined()
  })

  it('keeps a thrown per-call hint, including when its details are dropped', async () => {
    const d = newDispatcher()
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    d.register(
      defineTool({
        name: 'test_hint',
        description: 'x',
        inputSchema: z.object({ bad: z.boolean() }),
        operationType: 'query',
        handler: async (args) => {
          throw new StagewrightError(
            'INTERNAL_ERROR',
            'with a hint',
            args.bad ? circular : { ok: 1 },
            'call-specific hint',
          )
        },
      }),
    )
    for (const bad of [false, true]) {
      const res = (await d.dispatch('test_hint', { bad })) as ErrorResponse
      expect(res.hint).toBe('call-specific hint')
    }
  })
})

describe('Dispatcher manifest', () => {
  it('lists registered tools with a JSON Schema for input', () => {
    const d = newDispatcher()
    d.register(echoTool)
    const manifest = d.listManifest()
    expect(manifest).toHaveLength(1)
    expect(manifest[0]).toMatchObject({ name: 'test_echo', operationType: 'query' })
    expect((manifest[0]?.inputJsonSchema as { type?: string } | undefined)?.type).toBe('object')
  })
})

describe('Dispatcher session correlation (AsyncLocalStorage)', () => {
  const sidTool = defineTool({
    name: 'test_sid',
    description: 'x',
    inputSchema: z.object({ sessionId: z.string().optional() }),
    operationType: 'query',
    // Intentionally does NOT pass session_id — it must be filled from the ambient context.
    handler: async (_args, ctx) =>
      makeSuccess({ seen: true }, { startedAt: ctx.startedAt, now: ctx.now }),
  })

  it('stamps _meta.session_id from the request args', async () => {
    const d = newDispatcher()
    d.register(sidTool)
    const res = await d.dispatch('test_sid', { sessionId: 'abc' })
    expect((res as SuccessResponse)._meta.session_id).toBe('abc')
  })

  it('omits _meta.session_id when no sessionId is supplied', async () => {
    const d = newDispatcher()
    d.register(sidTool)
    const res = await d.dispatch('test_sid', {})
    expect((res as SuccessResponse)._meta.session_id).toBeUndefined()
  })

  it('stamps _meta.session_id on a THROWN error too (correlation survives the catch)', async () => {
    const d = newDispatcher()
    d.register(
      defineTool({
        name: 'test_throw_with_sid',
        description: 'x',
        inputSchema: z.object({ sessionId: z.string().optional() }),
        operationType: 'query',
        handler: () => {
          throw new StagewrightError('NOT_RUNNING', 'no app here')
        },
      }),
    )
    const res = (await d.dispatch('test_throw_with_sid', { sessionId: 'abc' })) as ErrorResponse
    expect(res.code).toBe('NOT_RUNNING')
    expect(res._meta.session_id).toBe('abc')
  })
})

describe('Dispatcher operation-timeout backstop (ADR-011)', () => {
  const hangTool = defineTool({
    name: 'test_hang',
    description: 'Never settles — simulates a hung app whose transport call never returns.',
    inputSchema: z.object({}),
    operationType: 'query',
    handler: () => new Promise<never>(() => undefined),
  })

  it('resolves a hung handler as a retryable OPERATION_TIMEOUT instead of hanging', async () => {
    const d = newDispatcher({ operationTimeoutMs: 20 })
    d.register(hangTool)
    const res = (await d.dispatch('test_hang', {})) as ErrorResponse & {
      details?: { timeout_ms?: number }
    }
    expect(res.ok).toBe(false)
    expect(res.code).toBe('OPERATION_TIMEOUT')
    expect(res.retryable).toBe(true)
    expect(res.details?.timeout_ms).toBe(20)
  })

  it('does not wedge the dispatcher: a normal call still works after a timeout', async () => {
    const d = newDispatcher({ operationTimeoutMs: 20 })
    d.register(hangTool)
    d.register(echoTool)
    expect((await d.dispatch('test_hang', {})).ok).toBe(false)
    const ok = (await d.dispatch('test_echo', { value: 'hi' })) as SuccessResponse & {
      echo: string
    }
    expect(ok.ok).toBe(true)
    expect(ok.echo).toBe('hi')
  })

  it('disables the backstop when operationTimeoutMs is 0 (a fast handler still returns)', async () => {
    const d = newDispatcher({ operationTimeoutMs: 0 })
    d.register(echoTool)
    expect((await d.dispatch('test_echo', { value: 'x' })).ok).toBe(true)
  })

  it('rejects negative, fractional or timer-overflowing operation-timeout budgets at construction', () => {
    expect(() => newDispatcher({ operationTimeoutMs: -1 })).toThrow(/non-negative integer/)
    expect(() => newDispatcher({ operationTimeoutMs: 1.5 })).toThrow(/non-negative integer/)
    expect(() => newDispatcher({ operationTimeoutMs: 2 ** 31 })).toThrow(/up to 2147483647/)
  })

  it('warns at construction when the budget could preempt a legitimate maximum-length wait', () => {
    const lines: string[] = []
    new Dispatcher({
      sessions: new SessionManager(),
      operationTimeoutMs: 5000,
      logger: new StderrLogger({ level: 'warn', sink: (l) => lines.push(l) }),
    })
    expect(lines.some((l) => /could be preempted/.test(l))).toBe(true)
  })

  it('does not warn for the safe default budget', () => {
    const lines: string[] = []
    new Dispatcher({
      sessions: new SessionManager(),
      logger: new StderrLogger({ level: 'warn', sink: (l) => lines.push(l) }),
    })
    expect(lines.some((l) => /could be preempted/.test(l))).toBe(false)
  })
})
