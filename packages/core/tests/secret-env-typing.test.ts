/**
 * Secret environment-variable typing (`textFromEnv`) and sensitive-input scrubbing tests.
 * Covers operator opt-in allowlists, anti-exfiltration boundaries, validation contracts,
 * pre-truncation error scrubbing, and Node permission-denial preservation.
 */

import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vite-plus/test'

import type { ErrorResponse, SuccessResponse } from '../src/errors/envelope.js'
import { StagewrightError } from '../src/errors/registry.js'
import { Dispatcher } from '../src/server/dispatcher.js'
import type { Logger } from '../src/server/logger.js'
import {
  isSecretEnvAllowed,
  normalizeSecretEnvPatterns,
  parseSecretEnvSpec,
} from '../src/server/secret-env.js'
import { SessionManager } from '../src/server/session-manager.js'
import { SnapshotStore } from '../src/server/snapshot-store.js'
import { walkAccessibilityTree } from '../src/snapshot/index.js'
import { INTERACTION_TOOLS } from '../src/tools/interaction/index.js'
import { FakeSession, FakeTransport, type FakeSessionOptions } from './helpers/fake-transport.js'

const TYPING_TOOLS = [
  'electron_type',
  'electron_keyboard_type',
  'electron_type_into_editor',
] as const

function setup(
  opts: {
    readonly allowSecretEnv?: readonly string[]
    readonly secretEnv?: Readonly<Record<string, string | undefined>>
    readonly sessionOpts?: FakeSessionOptions
    readonly logger?: Logger
  } = {},
) {
  const sessions = new SessionManager()
  const snapshots = new SnapshotStore()
  const session = new FakeSession({ id: 'sess', ...opts.sessionOpts })
  const transport = new FakeTransport()
  sessions.register(transport, session)
  const dispatcher = new Dispatcher({
    sessions,
    snapshots,
    ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
    ...(opts.allowSecretEnv !== undefined ? { allowSecretEnv: opts.allowSecretEnv } : {}),
    ...(opts.secretEnv !== undefined ? { secretEnv: opts.secretEnv } : {}),
  })
  dispatcher.registerAll(INTERACTION_TOOLS)
  return { dispatcher, session, snapshots }
}

function spyLogger(): { readonly logger: Logger; readonly entries: unknown[] } {
  const entries: unknown[] = []
  const record =
    (level: string) =>
    (message: string, fields?: Record<string, unknown>): void => {
      entries.push({ level, message, fields })
    }
  return {
    entries,
    logger: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
  }
}

describe('secret-env allowlist pattern validation', () => {
  it('accepts exact env var names and 2+-char namespaced prefix wildcards', () => {
    expect(parseSecretEnvSpec('TEST_PASSWORD, E2E_* , QA_* , STAGEWRIGHT_SECRET_*')).toEqual([
      'TEST_PASSWORD',
      'E2E_*',
      'QA_*',
      'STAGEWRIGHT_SECRET_*',
    ])
    expect(normalizeSecretEnvPatterns(['E2E_*', 'TEST_PASSWORD', 'E2E_*'])).toEqual([
      'E2E_*',
      'TEST_PASSWORD',
    ])
  })

  it.each([
    '',
    ' ',
    'E2E_*,',
    '*',
    '_*',
    'A*',
    'A_*',
    '_AB_*',
    '1BAD',
    '1B_*',
    'FOO=BAR',
    'FOO-BAR',
    'E2E_*_EXTRA',
    '__proto__',
    'constructor',
    'prototype',
  ])('rejects invalid allowlist pattern %j fail-closed', (bad) => {
    expect(() => parseSecretEnvSpec(bad)).toThrow()
    expect(() => normalizeSecretEnvPatterns([bad])).toThrow()
  })

  it('matches case-sensitively and never permits forbidden prototype keys', () => {
    const patterns = normalizeSecretEnvPatterns(['TEST_PASSWORD', 'E2E_*'])
    expect(isSecretEnvAllowed('TEST_PASSWORD', patterns)).toBe(true)
    expect(isSecretEnvAllowed('test_password', patterns)).toBe(false)
    expect(isSecretEnvAllowed('E2E_LOGIN_PASS', patterns)).toBe(true)
    expect(isSecretEnvAllowed('e2e_login_pass', patterns)).toBe(false)
    expect(isSecretEnvAllowed('E2E', patterns)).toBe(false)
    expect(isSecretEnvAllowed('AWS_SECRET_ACCESS_KEY', patterns)).toBe(false)
    expect(isSecretEnvAllowed('__proto__', patterns)).toBe(false)
    expect(isSecretEnvAllowed('constructor', patterns)).toBe(false)
    expect(isSecretEnvAllowed('prototype', patterns)).toBe(false)
  })
})

describe('textFromEnv anti-exfiltration policy & validation', () => {
  it('rejects textFromEnv by default even when the env var is present', async () => {
    const { dispatcher, session } = setup({
      secretEnv: { TEST_PASSWORD: 'synthetic-default-deny-val' },
    })
    for (const tool of TYPING_TOOLS) {
      const res = (await dispatcher.dispatch(tool, {
        selector: '#pw',
        textFromEnv: 'TEST_PASSWORD',
      })) as ErrorResponse
      expect(res.ok).toBe(false)
      expect(res.code).toBe('BAD_ARGUMENT')
      expect(res.details).toEqual({ reason: 'secret_env_disabled', env_var: 'TEST_PASSWORD' })
      expect(res.next_actions?.length).toBeGreaterThan(0)
      expect(JSON.stringify(res)).not.toContain('synthetic-default-deny-val')
    }
    expect(session.interactions).toHaveLength(0)
  })

  it('returns identical error for disallowed vars whether set or unset and never echoes allowlist', async () => {
    const { dispatcher } = setup({
      allowSecretEnv: ['E2E_*', 'QA_LOGIN_PASS'],
      secretEnv: {
        AWS_SECRET_ACCESS_KEY: 'synthetic-aws-cred-value',
        GITHUB_TOKEN: 'synthetic-gh-cred-value',
      },
    })
    const setRes = (await dispatcher.dispatch('electron_type', {
      selector: '#pw',
      textFromEnv: 'AWS_SECRET_ACCESS_KEY',
    })) as ErrorResponse
    const unsetRes = (await dispatcher.dispatch('electron_type', {
      selector: '#pw',
      textFromEnv: 'NPM_TOKEN',
    })) as ErrorResponse

    expect(setRes.ok).toBe(false)
    expect(unsetRes.ok).toBe(false)
    expect(setRes.code).toBe('BAD_ARGUMENT')
    expect(unsetRes.code).toBe('BAD_ARGUMENT')
    expect(setRes.details).toEqual({
      reason: 'secret_env_not_allowed',
      env_var: 'AWS_SECRET_ACCESS_KEY',
    })
    expect(unsetRes.details).toEqual({ reason: 'secret_env_not_allowed', env_var: 'NPM_TOKEN' })
    expect(setRes.hint).toBe(unsetRes.hint)
    expect(setRes.next_actions).toEqual(unsetRes.next_actions)
    const serialized = JSON.stringify(setRes)
    expect(serialized).not.toContain('synthetic-aws-cred-value')
    expect(serialized).not.toContain('E2E_*')
    expect(serialized).not.toContain('QA_LOGIN_PASS')
  })

  it('accepts exact and 2+-char prefix allowlisted vars across all three typing tools without echoing value', async () => {
    const secretVal = 'synthetic-allowlisted-pass-987'
    const { dispatcher, session } = setup({
      allowSecretEnv: ['TEST_PASSWORD', 'E2E_*'],
      secretEnv: {
        TEST_PASSWORD: secretVal,
        E2E_CODE_SECRET: secretVal,
      },
    })

    const r1 = (await dispatcher.dispatch('electron_type', {
      selector: '#pw',
      textFromEnv: 'TEST_PASSWORD',
    })) as SuccessResponse
    expect(r1.ok).toBe(true)
    expect(JSON.stringify(r1)).not.toContain(secretVal)

    const r2 = (await dispatcher.dispatch('electron_keyboard_type', {
      selector: '#pw',
      textFromEnv: 'E2E_CODE_SECRET',
    })) as SuccessResponse & { typed: number }
    expect(r2.ok).toBe(true)
    expect(r2.typed).toBe(secretVal.length)
    expect(JSON.stringify(r2)).not.toContain(secretVal)

    const r3 = (await dispatcher.dispatch('electron_type_into_editor', {
      selector: '.editor',
      textFromEnv: 'E2E_CODE_SECRET',
    })) as SuccessResponse & { typed: number }
    expect(r3.ok).toBe(true)
    expect(r3.typed).toBe(secretVal.length)
    expect(JSON.stringify(r3)).not.toContain(secretVal)

    expect(session.interactions.some((i) => i.method === 'fill' && i.args[1] === secretVal)).toBe(
      true,
    )
    expect(
      session.interactions.filter((i) => i.method === 'typeText' && i.args[0] === secretVal),
    ).toHaveLength(2)
  })

  it('rejects missing, empty, oversized, and invalid env var names with next_actions intact', async () => {
    const oversized = 'x'.repeat(10_001)
    const { dispatcher } = setup({
      allowSecretEnv: ['E2E_*'],
      secretEnv: {
        E2E_EMPTY: '',
        E2E_HUGE: oversized,
      },
    })

    const missing = (await dispatcher.dispatch('electron_type', {
      selector: '#pw',
      textFromEnv: 'E2E_MISSING',
    })) as ErrorResponse
    expect(missing).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      details: { reason: 'secret_env_missing', env_var: 'E2E_MISSING' },
    })
    expect(missing.next_actions?.length).toBeGreaterThan(0)

    const empty = (await dispatcher.dispatch('electron_type', {
      selector: '#pw',
      textFromEnv: 'E2E_EMPTY',
    })) as ErrorResponse
    expect(empty).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      details: { reason: 'secret_env_empty', env_var: 'E2E_EMPTY' },
    })
    expect(empty.next_actions?.length).toBeGreaterThan(0)

    const huge = (await dispatcher.dispatch('electron_keyboard_type', {
      selector: '#pw',
      textFromEnv: 'E2E_HUGE',
    })) as ErrorResponse
    expect(huge).toMatchObject({
      ok: false,
      code: 'BAD_ARGUMENT',
      details: { reason: 'secret_env_too_long', env_var: 'E2E_HUGE' },
    })
    expect(huge.next_actions?.length).toBeGreaterThan(0)
    expect(JSON.stringify(huge)).not.toContain('10001')
    expect(JSON.stringify(huge)).not.toContain(oversized.slice(0, 50))

    for (const badName of ['__proto__', 'constructor', 'FOO=BAR', 'E2E_*', '']) {
      const invalid = (await dispatcher.dispatch('electron_type', {
        selector: '#pw',
        textFromEnv: badName,
      })) as ErrorResponse
      expect(invalid).toMatchObject({
        ok: false,
        code: 'BAD_ARGUMENT',
        details: { reason: 'invalid_env_var_name' },
      })
      expect(invalid.next_actions?.length).toBeGreaterThan(0)
    }
  })

  it('rejects mutual exclusivity, textFromEnv + sensitive: false, and sensitive: true + "[redacted]"', async () => {
    const { dispatcher } = setup({
      allowSecretEnv: ['E2E_*'],
      secretEnv: { E2E_PW: 'synthetic-val-42' },
    })

    for (const tool of TYPING_TOOLS) {
      const neither = (await dispatcher.dispatch(tool, { selector: '#pw' })) as ErrorResponse
      expect(neither).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(neither.next_actions?.length).toBeGreaterThan(0)

      const both = (await dispatcher.dispatch(tool, {
        selector: '#pw',
        text: '',
        textFromEnv: 'E2E_PW',
      })) as ErrorResponse
      expect(both).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(both.next_actions?.length).toBeGreaterThan(0)

      const optOut = (await dispatcher.dispatch(tool, {
        selector: '#pw',
        textFromEnv: 'E2E_PW',
        sensitive: false,
      })) as ErrorResponse
      expect(optOut).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(optOut.next_actions?.length).toBeGreaterThan(0)

      const literalRedacted = (await dispatcher.dispatch(tool, {
        selector: '#pw',
        text: '[redacted]',
        sensitive: true,
      })) as ErrorResponse
      expect(literalRedacted).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      expect(literalRedacted.next_actions?.length).toBeGreaterThan(0)
    }
  })
})

describe('pre-truncation secret scrubbing in errors, envelopes, and logs', () => {
  it('scrubs multiline secrets, secrets straddling char 200, and JSON-escaped secrets before shorten()', async () => {
    const multilineSecret = 'synth-line-one-abc\nsynth-line-two-def\nsynth-line-three-ghi'
    const straddleSecret = 'straddle-boundary-secret-value-xyz-999'
    const escapedSecret = 'quote-"and"-newline\nsecret-val'
    const { logger, entries } = spyLogger()

    const cases: ReadonlyArray<{
      readonly tool: (typeof TYPING_TOOLS)[number]
      readonly secret: string
      readonly buildError: (secret: string) => Error
    }> = [
      {
        tool: 'electron_type',
        secret: multilineSecret,
        buildError: (s) => new Error(`locator.fill('${s}'): Element is not visible`),
      },
      {
        tool: 'electron_keyboard_type',
        secret: straddleSecret,
        buildError: (s) => new Error(`${'p'.repeat(175)} failed typing ${s} into input`),
      },
      {
        tool: 'electron_type_into_editor',
        secret: escapedSecret,
        buildError: (s) =>
          new Error(`keyboard.type(${JSON.stringify(s)}) failed: element disabled`),
      },
    ]

    for (const c of cases) {
      const { dispatcher } = setup({
        allowSecretEnv: ['E2E_*'],
        secretEnv: { E2E_SECRET: c.secret },
        logger,
        sessionOpts: {
          interactionError: c.buildError(c.secret),
        },
      })
      const res = (await dispatcher.dispatch(c.tool, {
        selector: '#target',
        textFromEnv: 'E2E_SECRET',
      })) as ErrorResponse
      expect(res.ok).toBe(false)
      const dump = JSON.stringify(res)
      const firstLine = c.secret.split('\n')[0] ?? c.secret
      expect(dump).not.toContain(c.secret)
      expect(dump).not.toContain(firstLine)
      expect(dump).not.toContain(c.secret.slice(0, 10))
      expect(dump).toContain('[redacted]')
    }
    expect(JSON.stringify(entries)).not.toContain('synth-line-one')
    expect(JSON.stringify(entries)).not.toContain('straddle-boundary')
    expect(JSON.stringify(entries)).not.toContain('secret-val')
  })

  it('scrubs StagewrightError details/hint/nextActions and similar_refs without losing classification', async () => {
    const secret = 'synthetic-details-secret-777'
    // 1. SELECTOR_NO_MATCH with similar_refs containing the secret.
    const { dispatcher: missDispatcher, snapshots } = setup({
      allowSecretEnv: ['E2E_*'],
      secretEnv: { E2E_PW: secret },
      sessionOpts: {
        interactionError: new StagewrightError('SELECTOR_NO_MATCH', `Could not fill ${secret}`),
      },
    })
    snapshots.set(
      'sess',
      walkAccessibilityTree(new JSDOM(`<input aria-label="Field ${secret}">`).window.document, {}),
    )

    const missRes = (await missDispatcher.dispatch('electron_type', {
      selector: '#missing',
      textFromEnv: 'E2E_PW',
    })) as ErrorResponse

    expect(missRes.ok).toBe(false)
    expect(missRes.code).toBe('SELECTOR_NO_MATCH')
    expect(missRes.similar_refs?.length).toBeGreaterThan(0)
    const missDump = JSON.stringify(missRes)
    expect(missDump).not.toContain(secret)
    expect(missDump).toContain('[redacted]')

    // 2. Non-miss StagewrightError carrying details, hint, and nextActions.
    const { dispatcher: detailDispatcher } = setup({
      allowSecretEnv: ['E2E_*'],
      secretEnv: { E2E_PW: secret },
      sessionOpts: {
        interactionError: new StagewrightError(
          'ELEMENT_DISABLED',
          `Disabled input ${secret}`,
          { echoed: secret, nested: { value: `prefix-${secret}-suffix` } },
          `Hint mentioning ${secret}`,
          [`retry with ${secret}`],
        ),
      },
    })
    const detailRes = (await detailDispatcher.dispatch('electron_type', {
      selector: '#disabled',
      textFromEnv: 'E2E_PW',
    })) as ErrorResponse
    expect(detailRes.ok).toBe(false)
    expect(detailRes.code).toBe('ELEMENT_DISABLED')
    const detailDump = JSON.stringify(detailRes)
    expect(detailDump).not.toContain(secret)
    expect(detailDump).toContain('[redacted]')
  })

  it('preserves HOST_PERMISSION_DENIED mapping on ERR_ACCESS_DENIED while scrubbing message/resource', async () => {
    const secret = 'synthetic-perm-secret-555'
    const err = Object.assign(
      new Error(`Access to API restricted for ${secret} (use --allow-fs-read)`),
      {
        code: 'ERR_ACCESS_DENIED',
        permission: 'FileSystemRead',
        resource: `/tmp/${secret}/file`,
      },
    )
    const { dispatcher } = setup({
      allowSecretEnv: ['E2E_*'],
      secretEnv: { E2E_PW: secret },
      sessionOpts: {
        interactionError: err,
      },
    })

    const res = (await dispatcher.dispatch('electron_keyboard_type', {
      selector: '#pw',
      textFromEnv: 'E2E_PW',
    })) as ErrorResponse

    expect(res.ok).toBe(false)
    expect(res.code).toBe('HOST_PERMISSION_DENIED')
    const dump = JSON.stringify(res)
    expect(dump).not.toContain(secret)
    expect(dump).toContain('[redacted]')
  })
})
