import { describe, expect, it } from 'vite-plus/test'
import { z } from 'zod'

import { makeSuccess } from '../src/errors/envelope.js'
import type { Logger } from '../src/server/logger.js'
import { ToolResultCodec } from '../src/server/tool-result.js'
import { resolveWindow } from '../src/tools/lifecycle/window-ref.js'
import { copyDialogPolicy, resolveDialogResponse } from '../src/transports/dialog-policy.js'
import { originRelation } from '../src/transports/surface-origin.js'
import type { WindowDescriptor } from '../src/transports/types.js'

describe('shared transport and tool-result helpers', () => {
  it('resolveDialogResponse applies perType precedence and strips promptText outside accepted prompts', () => {
    const policy = {
      action: 'accept' as const,
      promptText: 'secret-answer',
      perType: { confirm: 'dismiss' as const, prompt: 'accept' as const },
      oneShot: true,
    }
    expect(resolveDialogResponse(policy, 'prompt')).toEqual({
      action: 'accept',
      promptText: 'secret-answer',
    })
    expect(resolveDialogResponse(policy, 'confirm')).toEqual({ action: 'dismiss' })
    expect(resolveDialogResponse(policy, 'alert')).toEqual({ action: 'accept' })
    expect(resolveDialogResponse({ action: 'dismiss', promptText: 'ignored' }, 'prompt')).toEqual({
      action: 'dismiss',
    })

    const copied = copyDialogPolicy(policy)
    expect(copied).toEqual(policy)
    expect(copied).not.toBe(policy)
    expect(copied.perType).not.toBe(policy.perType)
  })

  it('originRelation classifies opaque, same-origin, and cross-origin URLs', () => {
    expect(originRelation(undefined, 'https://app.test')).toBe('opaque')
    expect(originRelation('not-a-url', 'https://app.test')).toBe('opaque')
    expect(originRelation('https://app.test', 'not-a-url')).toBe('opaque')
    expect(originRelation('file:///app/index.html', 'file:///app/other.html')).toBe('opaque')
    expect(originRelation('https://app.test/a', 'about:blank')).toBe('opaque')
    expect(originRelation('https://app.test/a', 'https://app.test/b')).toBe('same-origin')
    expect(originRelation('https://app.test/a', 'https://other.test/b')).toBe('cross-origin')
  })

  it('resolveWindow enforces strict precedence without falling through on a miss', () => {
    const firstWindow: WindowDescriptor = {
      id: 'w1',
      index: 0,
      title: 'Main',
      url: 'https://a',
      focused: false,
      visible: true,
    }
    const windows: WindowDescriptor[] = [
      firstWindow,
      { id: 'w2', index: 1, title: 'Settings', url: 'https://b', focused: true, visible: true },
    ]
    expect(resolveWindow([], {})).toBeUndefined()
    expect(resolveWindow(windows, { windowId: 'missing', windowTitle: 'Main' })).toBeUndefined()
    expect(resolveWindow(windows, { windowId: 'w1', windowTitle: 'Settings' })?.id).toBe('w1')
    expect(resolveWindow(windows, { windowTitle: 'Missing', windowIndex: 0 })).toBeUndefined()
    expect(resolveWindow(windows, { windowTitle: 'Settings' })?.id).toBe('w2')
    expect(resolveWindow(windows, { windowIndex: 0 })?.id).toBe('w1')
    expect(resolveWindow(windows, {})?.id).toBe('w2')
    expect(resolveWindow([firstWindow], {})?.id).toBe('w1')
  })

  it('ToolResultCodec enforces structuredContent size cutoff, multipleOf precision, and immutability', () => {
    const now = () => 100
    const noopLogger: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    }
    const codec = new ToolResultCodec(noopLogger, now)
    expect(() => codec.toMcp(makeSuccess({}, { startedAt: 100, now }), false)).toThrow(
      /not prepared/i,
    )

    // Schema-less payload > 50,000 chars omits structuredContent; schema-backed retains it.
    const big = makeSuccess({ data: 'x'.repeat(55_000) }, { startedAt: 100, now })
    const preparedPlain = codec.prepare('big_plain', big, undefined, 100)
    expect(codec.toMcp(preparedPlain, false).structuredContent).toBeUndefined()

    const schema = z.object({ data: z.string() })
    const preparedSchema = codec.prepare('big_schema', big, schema, 100)
    expect(codec.toMcp(preparedSchema, true).structuredContent).toBeDefined()

    // Float precision tolerance (0.07 with multipleOf 0.01 in IEEE-754).
    const floatSchema = z.object({ amount: z.number().multipleOf(0.01) })
    const preparedFloat = codec.prepare(
      'float_tool',
      makeSuccess({ amount: 0.07 }, { startedAt: 100, now }),
      floatSchema,
      100,
    )
    expect(preparedFloat.ok).toBe(true)

    // Mutating the prepared object after prepare() does not alter serialized MCP wire text.
    const preparedMutable = codec.prepare(
      'mut_tool',
      makeSuccess({ tag: 'original' }, { startedAt: 100, now }),
      undefined,
      100,
    )
    ;(preparedMutable as unknown as { tag: string }).tag = 'mutated'
    const mcp = codec.toMcp(preparedMutable, false)
    expect((mcp.content[0] as { text?: string })?.text).toContain('"original"')
  })
})
