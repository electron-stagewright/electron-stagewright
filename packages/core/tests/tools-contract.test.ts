/**
 * Contract tests for the default MCP tool surface. These pin the agent-facing
 * invariants that make the server predictable to hosts and LLM callers: granular
 * `electron_*` names, inline error-code documentation, valid operation metadata,
 * and JSON-schema-renderable inputs.
 */

import { describe, expect, it } from 'vite-plus/test'

import { OperationTypeSchema } from '../src/errors/index.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { DEFAULT_TOOLS } from '../src/tools/index.js'

describe('default tool surface contract', () => {
  it('uses unique granular electron_* names', () => {
    const names = DEFAULT_TOOLS.map((tool) => tool.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names.length).toBeGreaterThan(30)
    for (const name of names) {
      expect(name).toMatch(/^electron_[a-z0-9_]+$/)
    }
  })

  it('documents errors inline in agent-facing descriptions', () => {
    for (const tool of DEFAULT_TOOLS) {
      expect(tool.description, tool.name).toContain('Errors:')
    }
  })

  it('declares a valid operation type for every default tool', () => {
    for (const tool of DEFAULT_TOOLS) {
      expect(OperationTypeSchema.safeParse(tool.operationType).success, tool.name).toBe(true)
    }
  })

  it('uses specific operation types for observe tools', () => {
    const byName = new Map(DEFAULT_TOOLS.map((tool) => [tool.name, tool.operationType]))
    expect(byName.get('electron_screenshot')).toBe('screenshot')
    expect(byName.get('electron_console_logs')).toBe('logs')
    expect(byName.get('electron_dialog_handler')).toBe('dialog')
  })

  it('exposes the expect_* assertion family as query tools', () => {
    const byName = new Map(DEFAULT_TOOLS.map((tool) => [tool.name, tool.operationType]))
    const expectNames = [
      'electron_expect_text',
      'electron_expect_value',
      'electron_expect_state',
      'electron_expect_count',
      'electron_expect_url',
    ]
    for (const name of expectNames) {
      expect(byName.get(name), name).toBe('query')
    }
  })

  it('registers into the dispatcher with JSON-schema-renderable input manifests', () => {
    // allowEval: true so the eval-gated tools register too — otherwise the
    // dispatcher hides them and the manifest is short of DEFAULT_TOOLS. (The
    // default-deny gate is exercised in eval-tools.test.ts.)
    const dispatcher = new Dispatcher({ sessions: new SessionManager(), allowEval: true })
    dispatcher.registerAll(DEFAULT_TOOLS)
    const manifest = dispatcher.listManifest()
    expect(manifest).toHaveLength(DEFAULT_TOOLS.length)
    for (const entry of manifest) {
      expect(entry.inputJsonSchema['type'], entry.name).toBe('object')
    }
    const byName = new Map(manifest.map((entry) => [entry.name, entry.inputJsonSchema]))
    // Defaulted input fields must stay optional in emitted input JSON Schema (io: 'input').
    const waitSelectorSchema = byName.get('electron_wait_for_selector') as {
      required?: string[]
      properties?: Record<string, { default?: unknown }>
    }
    expect(waitSelectorSchema.required ?? []).not.toContain('state')
    expect(waitSelectorSchema.properties?.['state']?.default).toBe('visible')

    const screenshotSchema = byName.get('electron_screenshot') as {
      required?: string[]
      properties?: Record<string, { default?: unknown }>
    }
    expect(screenshotSchema.required ?? []).not.toContain('format')
    expect(screenshotSchema.required ?? []).not.toContain('waitForFrame')
    expect(screenshotSchema.properties?.['format']?.default).toBe('png')
    expect(screenshotSchema.properties?.['waitForFrame']?.default).toBe(true)

    for (const toolName of ['electron_wait_for_state', 'electron_expect_state']) {
      const schema = byName.get(toolName) as {
        properties?: Record<string, { description?: string }>
      }
      expect(schema.properties?.['state']?.description?.length ?? 0, toolName).toBeGreaterThan(0)
    }

    // Every core tool rejects unknown top-level parameters instead of silently stripping them.
    for (const entry of manifest) {
      expect(entry.inputJsonSchema['additionalProperties'], entry.name).toBe(false)
    }
    const invalidSnapshot = dispatcher.validate('electron_snapshot', {
      diff: true,
      format: 'text',
    })
    expect(invalidSnapshot).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      details: {
        issues: [
          expect.objectContaining({
            code: 'unrecognized_keys',
            keys: ['diff'],
            accepted_parameters: expect.arrayContaining(['since', 'format', 'diffFormat']),
          }),
        ],
      },
    })
    const invalidRoot = dispatcher.validate('electron_snapshot', { root: { id: '#app' } })
    expect(invalidRoot).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      details: {
        issues: [
          expect.objectContaining({
            field: 'root',
            code: 'unrecognized_keys',
            keys: ['id'],
            accepted_parameters: ['ref', 'selector'],
          }),
        ],
      },
    })
  })
})
