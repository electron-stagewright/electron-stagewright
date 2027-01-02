/**
 * Emit runnable `@playwright/test` Electron specifications from promoted replay specs or raw
 * trace call records.
 *
 * Every recorded string is serialized via JS-safe escaping, sensitive v2 parameters and launch
 * environment values that are not clearly harmless resolve from `process.env`, unhandled options emit explicit
 * TODO comments counted under `partialSteps`, and unsupported or diagnostic-only tools are
 * preserved as structured comments rather than silently dropped.
 *
 * @module
 */

import { isValidSecretEnvVarName } from '@electron-stagewright/core'

import {
  isSensitiveTypingArgs,
  SECURE_DEFAULT_REDACT,
  TYPING_TOOLS,
  type TraceCallRecord,
} from './recorder.js'
import {
  detectedMainOf,
  promoteTrace,
  type PromoteTraceOptions,
  type ReplayParameter,
  type ReplaySpec,
  type ReplayStep,
} from './spec.js'

const PARAM_KEY = '$param'
const REDACTED = '[redacted]'
const DEFAULT_TEST_NAME = 'recorded electron workflow'
const DEFAULT_IMPORT_FROM = '@playwright/test'
const VALID_MOUSE_BUTTONS = new Set(['left', 'right', 'middle'])
const VALID_WAIT_STATES = new Set(['attached', 'visible', 'hidden', 'detached'])
const VALID_SCREENSHOT_FORMATS = new Set(['png', 'jpeg'])
const SAFE_PROP_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/
/** Env values plain enough to write, numbers included; anything else is read at runtime. */
const HARMLESS_ENV_VALUE_RE =
  /^(?:|-?\d+(?:\.\d+)?|true|false|yes|no|on|off|test|testing|dev|development|prod|production|staging|local|ci|trace|verbose|debug|info|notice|warn|warning|error|fatal|silent|quiet)$/i
const SENSITIVE_ENV_FRAGMENTS = [
  ...SECURE_DEFAULT_REDACT.map(normalizeEnvKey),
  'passphrase',
  'passcode',
  'accesskey',
  'auth',
  'credential',
  'dsn',
  'bearer',
  'webhook',
  'sessionid',
  'signature',
]
/** Too short to match inside a longer word (`COMPASS`, `PATH`), so only as a whole segment. */
const SENSITIVE_ENV_SEGMENTS = new Set(['pass', 'pwd', 'pin', 'pat', 'sig', 'otp', 'mfa', 'cvv'])
/** Options that only bound how long a step may take, so a step is still worth exporting without them. */
const TIMING_OPTIONS = ['timeoutMs', 'readyTimeoutMs', 'settleMs']
/** Playwright's own default for `expect`. */
const WINDOW_LOOKUP_TIMEOUT_MS = 5_000
const TODO_PREFIX = '// TODO: '

export interface PlaywrightCodegenOptions {
  /** Test title passed to `test('<title>', async () => { ... })`. */
  readonly testName?: string
  /** Test runner package to import `_electron`, `expect`, and `test` from. */
  readonly importFrom?: string
  /** Emit single-line comments for diagnostic or plugin steps. Default true. */
  readonly includeSkippedComments?: boolean
}

export interface PlaywrightCodegenResult {
  /** Complete runnable TypeScript `@playwright/test` file content. */
  readonly code: string
  /** Number of steps fully translated into Playwright statements with no TODO caveats. */
  readonly translatedSteps: number
  /** Number of steps that emitted runnable Playwright statements plus one or more TODO caveats. */
  readonly partialSteps: number
  /** Number of steps emitted as comments (diagnostic, plugin, or unsupported). */
  readonly commentedSteps: number
  /** Distinct tool names that could not be directly translated to Playwright calls. */
  readonly unsupportedTools: readonly string[]
}

interface SessionVars {
  readonly app: string
  readonly page: string
  launched: boolean
  pageUsed: boolean
}

interface RuntimeEnvBinding {
  readonly id: string
  readonly envVar: string
}

interface CodegenContext {
  readonly spec: ReplaySpec
  readonly explicitSessions: Map<string, SessionVars>
  readonly allSessions: SessionVars[]
  readonly declaredParams: Readonly<Record<string, ReplayParameter>>
  readonly usedParams: Set<string>
  /** Smallest value each numeric parameter may take, checked when the exported test starts. */
  readonly paramMins: Map<string, number>
  readonly forcedSensitiveParams: ReadonlySet<string>
  readonly paramIds: Map<string, string>
  readonly usedIdentifiers: Set<string>
  readonly paramEnvs: Map<string, string>
  readonly usedEnvVars: Set<string>
  readonly runtimeEnvVars: Map<string, RuntimeEnvBinding>
  readonly secretEnvVars: Map<string, string>
  readonly secretPlaceholders: RuntimeEnvBinding[]
  usesTestingCredentialStore: boolean
  lastLaunchedSession: SessionVars | undefined
  usesExpect: boolean
  usesElectron: boolean
  nextTempVar: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === null || proto === Object.prototype
}

function normalizeEnvKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function isSensitiveEnvKey(key: string): boolean {
  const normalized = normalizeEnvKey(key)
  return (
    normalized.endsWith('key') ||
    key
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .some((segment) => SENSITIVE_ENV_SEGMENTS.has(segment)) ||
    SENSITIVE_ENV_FRAGMENTS.some((fragment) => normalized.includes(fragment))
  )
}

/** Whether a recorded env value, or the default of a parameter bound to it, may be written. */
function isWritableEnvValue(key: string, value: string | number | boolean): boolean {
  return value === '' || (!isSensitiveEnvKey(key) && HARMLESS_ENV_VALUE_RE.test(String(value)))
}

function formatEnvPropertyKey(key: string): string {
  return key !== '__proto__' && SAFE_PROP_IDENT_RE.test(key) ? key : `[${jsString(key)}]`
}

function paramNameOf(value: unknown): string | undefined {
  if (!isPlainRecord(value)) return undefined
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== PARAM_KEY) return undefined
  const name = value[PARAM_KEY]
  return typeof name === 'string' && name.length > 0 ? name : undefined
}

/** Serialize a JS string safely, escaping line/paragraph separators valid in JSON but not JS. */
function jsString(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** Strip every JS line terminator (`\r`, `\n`, U+2028, U+2029) so comments cannot inject code. */
function sanitizeComment(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
}

/** A review comment; any step that emits one is counted as partial. */
function todo(text: string): string {
  return `${TODO_PREFIX}${sanitizeComment(text)}`
}

function allocateUniqueName(base: string, used: Set<string>): string {
  let candidate = base
  let suffix = 2
  while (used.has(candidate)) {
    candidate = `${base}_${suffix}`
    suffix += 1
  }
  used.add(candidate)
  return candidate
}

function resolveParamIdentifier(name: string, ctx: CodegenContext): string {
  const existing = ctx.paramIds.get(name)
  if (existing !== undefined) return existing
  const sanitized = name.replace(/[^A-Za-z0-9_]/g, '_')
  const id = allocateUniqueName(`param_${sanitized || 'value'}`, ctx.usedIdentifiers)
  ctx.paramIds.set(name, id)
  return id
}

/** Reserve a runtime variable that no app reads; `<prefix><NAME>`, suffixed when already taken. */
function allocateRuntimeEnvVar(prefix: string, name: string, ctx: CodegenContext): string {
  const sanitized = name
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  return allocateUniqueName(`${prefix}${sanitized || 'VALUE'}`, ctx.usedEnvVars)
}

function resolveParamEnvVar(name: string, ctx: CodegenContext): string {
  const existing = ctx.paramEnvs.get(name)
  if (existing !== undefined) return existing
  const envVar = allocateRuntimeEnvVar('STAGEWRIGHT_PARAM_', name, ctx)
  ctx.paramEnvs.set(name, envVar)
  return envVar
}

/**
 * One binding per distinct value of a launch env key. Reading the key itself would accept the
 * runner's own `HOME` or `PATH`, and setting it would reach launches that never recorded it.
 */
function resolveRuntimeEnvBinding(
  envKey: string,
  value: string,
  ctx: CodegenContext,
): RuntimeEnvBinding {
  const mapKey = JSON.stringify([envKey, value])
  const existing = ctx.runtimeEnvVars.get(mapKey)
  if (existing !== undefined) return existing
  const envVar = allocateRuntimeEnvVar('STAGEWRIGHT_ENV_', envKey, ctx)
  const id = allocateUniqueName(
    `env_${envKey.replace(/[^A-Za-z0-9_]/g, '_') || 'value'}`,
    ctx.usedIdentifiers,
  )
  const binding = { id, envVar }
  ctx.runtimeEnvVars.set(mapKey, binding)
  return binding
}

/** Deduplicated fail-closed `process.env[envName]` binding for `textFromEnv`. */
function resolveSecretEnvBinding(envName: string, ctx: CodegenContext): string {
  const existing = ctx.secretEnvVars.get(envName)
  if (existing !== undefined) return existing
  ctx.usedEnvVars.add(envName)
  const id = allocateUniqueName(`secret_${envName}`, ctx.usedIdentifiers)
  ctx.secretEnvVars.set(envName, id)
  return id
}

/** Allocate the next unused `STAGEWRIGHT_SECRET_<N>` placeholder env var and local binding. */
function allocateSecretPlaceholder(ctx: CodegenContext): RuntimeEnvBinding {
  let index = 1
  while (ctx.usedEnvVars.has(`STAGEWRIGHT_SECRET_${index}`)) {
    index += 1
  }
  const envVar = `STAGEWRIGHT_SECRET_${index}`
  ctx.usedEnvVars.add(envVar)
  const id = allocateUniqueName(`secret_${index}`, ctx.usedIdentifiers)
  const binding: RuntimeEnvBinding = { id, envVar }
  ctx.secretPlaceholders.push(binding)
  return binding
}

type ResolvedTypingText =
  | {
      readonly kind: 'expr'
      readonly expr: string
      readonly isEmptyClear: boolean
      readonly todos: readonly string[]
      readonly skipRedactedKeys?: ReadonlySet<string>
    }
  | SkippedStep

function resolveTypingTextExpr(
  tool: string,
  args: Record<string, unknown>,
  ctx: CodegenContext,
  handled: string[],
): ResolvedTypingText {
  const hasText = Object.prototype.hasOwnProperty.call(args, 'text') && args['text'] !== undefined
  const hasEnv =
    Object.prototype.hasOwnProperty.call(args, 'textFromEnv') && args['textFromEnv'] !== undefined
  if (hasText && hasEnv) return skipped('provides both text and textFromEnv')
  if (!hasText && !hasEnv) return skipped('is missing both text and textFromEnv')

  if (hasEnv) {
    if (paramNameOf(args['textFromEnv']) !== undefined) {
      return skipped('parameterized textFromEnv is not supported in Playwright export')
    }
    if (args['sensitive'] === false) {
      return skipped('textFromEnv cannot disable sensitive mode')
    }
    if (typeof args['textFromEnv'] !== 'string' || !isValidSecretEnvVarName(args['textFromEnv'])) {
      return skipped('has an invalid textFromEnv argument')
    }
    handled.push('textFromEnv')
    if (args['sensitive'] === true) handled.push('sensitive')
    const id = resolveSecretEnvBinding(args['textFromEnv'], ctx)
    return { kind: 'expr', expr: id, isEmptyClear: false, todos: [] }
  }

  const sensitiveRaw = Object.prototype.hasOwnProperty.call(args, 'sensitive')
    ? args['sensitive']
    : undefined
  const isSensitive = sensitiveRaw !== undefined && sensitiveRaw !== false
  if (!isSensitive) {
    const expr = stringExprOf(args['text'], ctx)
    if (expr === undefined) return skipped('has an invalid text argument')
    handled.push('text')
    if (sensitiveRaw === false) handled.push('sensitive')
    return { kind: 'expr', expr, isEmptyClear: args['text'] === '', todos: [] }
  }

  const paramName = paramNameOf(args['text'])
  if (paramName !== undefined) {
    handled.push('text')
    if (sensitiveRaw === true) handled.push('sensitive')
    ctx.usedParams.add(paramName)
    const expr = `String(${resolveParamIdentifier(paramName, ctx)})`
    const todos = ctx.forcedSensitiveParams.has(paramName)
      ? [
          todo(
            `${tool} sensitive text needs parameter ${jsString(paramName)} at runtime; its default was not written`,
          ),
        ]
      : []
    return { kind: 'expr', expr, isEmptyClear: false, todos }
  }
  if (typeof args['text'] !== 'string') return skipped('has an invalid text argument')
  handled.push('text')
  if (sensitiveRaw === true) handled.push('sensitive')
  if (args['text'] === '') {
    return { kind: 'expr', expr: jsString(''), isEmptyClear: true, todos: [] }
  }
  const { id, envVar } = allocateSecretPlaceholder(ctx)
  return {
    kind: 'expr',
    expr: id,
    isEmptyClear: false,
    todos: [
      todo(
        `provide environment variable ${jsString(envVar)} at runtime for sensitive ${tool} text; the recorded value was not written`,
      ),
    ],
    skipRedactedKeys: new Set(['text']),
  }
}

function stringExprOf(value: unknown, ctx: CodegenContext): string | undefined {
  const param = paramNameOf(value)
  if (param !== undefined) {
    ctx.usedParams.add(param)
    return `String(${resolveParamIdentifier(param, ctx)})`
  }
  if (typeof value === 'string') return jsString(value)
  return undefined
}

function nonEmptyStringExprOf(value: unknown, ctx: CodegenContext): string | undefined {
  if (typeof value === 'string' && value.length === 0) return undefined
  return stringExprOf(value, ctx)
}

function stringArrayExprOf(values: readonly unknown[], ctx: CodegenContext): string | undefined {
  const items: string[] = []
  for (const item of values) {
    const expr = stringExprOf(item, ctx)
    if (expr === undefined) return undefined
    items.push(expr)
  }
  return `[${items.join(', ')}]`
}

/** Name of a parameter that is bound to a number at runtime. */
function numberParamOf(value: unknown, ctx: CodegenContext): string | undefined {
  const name = paramNameOf(value)
  const type = name === undefined ? undefined : ctx.declaredParams[name]?.type
  return type === 'number' || type === 'integer' ? name : undefined
}

/** Render a finite number of at least `min`, or a numeric parameter held to the same minimum. */
function numberExprOf(value: unknown, ctx: CodegenContext, min = -Infinity): string | undefined {
  const param = numberParamOf(value, ctx)
  if (param !== undefined) {
    const fallback = ctx.declaredParams[param]?.default
    if (typeof fallback === 'number' && fallback < min) return undefined
    ctx.usedParams.add(param)
    ctx.paramMins.set(param, Math.max(min, ctx.paramMins.get(param) ?? -Infinity))
    return resolveParamIdentifier(param, ctx)
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= min
    ? String(value)
    : undefined
}

function intExprOf(value: unknown, ctx: CodegenContext, min = 0): string | undefined {
  if (typeof value === 'number' && !Number.isInteger(value)) return undefined
  return numberExprOf(value, ctx, min)
}

/** Assertion timeout: a recorded 0 checks once, while Playwright reads 0 as "no limit". */
function expectTimeoutOf(value: unknown, ctx: CodegenContext): string | undefined {
  const expr = intExprOf(value, ctx)
  if (expr === '0') return '1'
  return expr === undefined || typeof value === 'number' ? expr : `${expr} || 1`
}

function hasRedactedLeaf(value: unknown): boolean {
  if (value === REDACTED) return true
  if (Array.isArray(value)) return value.some(hasRedactedLeaf)
  if (isPlainRecord(value)) return Object.values(value).some(hasRedactedLeaf)
  return false
}

function allocateSession(alias: string | undefined, ctx: CodegenContext): SessionVars {
  if (alias !== undefined) {
    const existing = ctx.explicitSessions.get(alias)
    if (existing !== undefined) return existing
  }
  const index = ctx.allSessions.length + 1
  const suffix = index === 1 ? '' : String(index)
  const vars: SessionVars = {
    app: `app${suffix}`,
    page: `page${suffix}`,
    launched: false,
    pageUsed: false,
  }
  ctx.allSessions.push(vars)
  if (alias !== undefined) ctx.explicitSessions.set(alias, vars)
  return vars
}

function resolveLaunchedSession(
  args: Record<string, unknown>,
  ctx: CodegenContext,
): SessionVars | undefined {
  if (args['sessionId'] !== undefined) {
    if (typeof args['sessionId'] !== 'string') return undefined
    const found = ctx.explicitSessions.get(args['sessionId'])
    return found?.launched === true ? found : undefined
  }
  if (ctx.lastLaunchedSession?.launched === true) return ctx.lastLaunchedSession
  for (let i = ctx.allSessions.length - 1; i >= 0; i -= 1) {
    const candidate = ctx.allSessions[i]
    if (candidate?.launched === true) return candidate
  }
  return undefined
}

interface ResolvedLocator {
  readonly expr: string
  readonly todos: readonly string[]
}

function resolveLocator(
  pageVar: string,
  args: Record<string, unknown>,
  ctx: CodegenContext,
  selectorKey = 'selector',
  refKey = 'ref',
): ResolvedLocator | undefined {
  const rawSelector = args[selectorKey]
  if (rawSelector !== undefined) {
    const selectorExpr = nonEmptyStringExprOf(rawSelector, ctx)
    if (selectorExpr !== undefined) {
      return { expr: `${pageVar}.locator(${selectorExpr})`, todos: [] }
    }
    return undefined
  }
  const ref = args[refKey]
  if (typeof ref === 'number' && Number.isInteger(ref) && ref > 0) {
    return {
      expr: `${pageVar}.locator(${jsString(`[data-sw-ref="${ref}"]`)})`,
      todos: [
        todo(`replace snapshot ref ${ref} with a stable locator (e.g. getByRole or getByTestId)`),
      ],
    }
  }
  return undefined
}

function escapeRegExpSource(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function renderContainsRegExpExpr(rawValue: unknown, expr: string): string {
  if (typeof rawValue === 'string') {
    return `new RegExp(${jsString(escapeRegExpSource(rawValue))})`
  }
  return `new RegExp(${expr}.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'))`
}

function renderRegExpExpr(
  patternValue: unknown,
  flagsValue: unknown,
  ctx: CodegenContext,
): string | undefined {
  if (flagsValue !== undefined && typeof flagsValue !== 'string') return undefined
  const flags = flagsValue ?? ''
  if (typeof patternValue === 'string') {
    try {
      new RegExp(patternValue, flags)
    } catch {
      return undefined
    }
  } else if (flags.length > 0) {
    try {
      new RegExp('', flags)
    } catch {
      return undefined
    }
  }
  const patternExpr = stringExprOf(patternValue, ctx)
  if (patternExpr === undefined) return undefined
  return flags.length > 0
    ? `new RegExp(${patternExpr}, ${jsString(flags)})`
    : `new RegExp(${patternExpr})`
}

function buildOptionsLiteral(entries: readonly (readonly [string, string])[]): string {
  if (entries.length === 0) return ''
  return `{ ${entries.map(([k, v]) => `${k}: ${v}`).join(', ')} }`
}

function renderStringExpectation(
  targetExpr: string,
  kind: 'text' | 'value' | 'attribute' | 'url',
  args: Record<string, unknown>,
  ctx: CodegenContext,
): string[] | undefined {
  const timeout = expectTimeoutOf(args['timeoutMs'], ctx)
  if (args['timeoutMs'] !== undefined && timeout === undefined) return undefined
  const optArg = timeout !== undefined ? `, { timeout: ${timeout} }` : ''
  const attrExpr = kind === 'attribute' ? stringExprOf(args['attribute'], ctx) : undefined

  const assertMatch = (
    negated: boolean,
    mode: 'equals' | 'contains' | 'regex',
    rawValue: unknown,
  ): string[] | undefined => {
    const head = negated ? `await expect(${targetExpr}).not` : `await expect(${targetExpr})`
    if (kind === 'url') {
      if (mode === 'equals') {
        const expr = stringExprOf(rawValue, ctx)
        return expr === undefined ? undefined : [`${head}.toHaveURL(${expr}${optArg})`]
      }
      if (mode === 'contains') {
        const expr = stringExprOf(rawValue, ctx)
        if (expr === undefined) return undefined
        return [`${head}.toHaveURL(${renderContainsRegExpExpr(rawValue, expr)}${optArg})`]
      }
      const re = renderRegExpExpr(rawValue, args['flags'], ctx)
      return re === undefined ? undefined : [`${head}.toHaveURL(${re}${optArg})`]
    }

    if (kind === 'attribute') {
      if (attrExpr === undefined) return undefined
      if (mode === 'equals') {
        const expr = stringExprOf(rawValue, ctx)
        return expr === undefined
          ? undefined
          : [`${head}.toHaveAttribute(${attrExpr}, ${expr}${optArg})`]
      }
      if (mode === 'contains') {
        const expr = stringExprOf(rawValue, ctx)
        return expr === undefined
          ? undefined
          : [
              `${head}.toHaveAttribute(${attrExpr}, ${renderContainsRegExpExpr(rawValue, expr)}${optArg})`,
            ]
      }
      const re = renderRegExpExpr(rawValue, args['flags'], ctx)
      return re === undefined ? undefined : [`${head}.toHaveAttribute(${attrExpr}, ${re}${optArg})`]
    }

    if (kind === 'value') {
      if (mode === 'equals') {
        const expr = stringExprOf(rawValue, ctx)
        return expr === undefined ? undefined : [`${head}.toHaveValue(${expr}${optArg})`]
      }
      if (mode === 'contains') {
        const expr = stringExprOf(rawValue, ctx)
        return expr === undefined
          ? undefined
          : [`${head}.toHaveValue(${renderContainsRegExpExpr(rawValue, expr)}${optArg})`]
      }
      const re = renderRegExpExpr(rawValue, args['flags'], ctx)
      return re === undefined ? undefined : [`${head}.toHaveValue(${re}${optArg})`]
    }

    // kind === 'text'
    if (mode === 'equals') {
      const expr = stringExprOf(rawValue, ctx)
      return expr === undefined ? undefined : [`${head}.toHaveText(${expr}${optArg})`]
    }
    if (mode === 'contains') {
      const expr = stringExprOf(rawValue, ctx)
      return expr === undefined ? undefined : [`${head}.toContainText(${expr}${optArg})`]
    }
    const re = renderRegExpExpr(rawValue, args['flags'], ctx)
    return re === undefined ? undefined : [`${head}.toHaveText(${re}${optArg})`]
  }

  const predicates: Array<readonly [boolean, 'equals' | 'contains' | 'regex', unknown]> = []
  if (args['equals'] !== undefined) predicates.push([false, 'equals', args['equals']])
  if (args['contains'] !== undefined) predicates.push([false, 'contains', args['contains']])
  if (args['regex'] !== undefined) predicates.push([false, 'regex', args['regex']])
  if (args['not_equals'] !== undefined) predicates.push([true, 'equals', args['not_equals']])
  if (args['not_contains'] !== undefined) predicates.push([true, 'contains', args['not_contains']])
  if (predicates.length === 0) return undefined

  const lines: string[] = []
  for (const [negated, mode, rawValue] of predicates) {
    const rendered = assertMatch(negated, mode, rawValue)
    if (rendered === undefined) return undefined
    lines.push(...rendered)
  }
  return lines
}

const SUPPORTED_STATE_KEYS = new Set([
  'visible',
  'enabled',
  'disabled',
  'checked',
  'focused',
  'editable',
  'attached',
  'selected',
])

interface RenderedStateExpectations {
  readonly lines: readonly string[]
  readonly unsupportedFlags: readonly string[]
}

function renderStateExpectations(
  locatorExpr: string,
  stateObj: Record<string, unknown>,
  timeoutMs: string | undefined,
): RenderedStateExpectations | undefined {
  const entries = Object.entries(stateObj)
  if (entries.length === 0) return undefined
  const opt = timeoutMs !== undefined ? `{ timeout: ${timeoutMs} }` : ''
  const lines: string[] = []
  const unsupportedFlags: string[] = []
  for (const [key, val] of entries) {
    if (typeof val !== 'boolean') return undefined
    if (!SUPPORTED_STATE_KEYS.has(key)) {
      unsupportedFlags.push(key)
      continue
    }
    if (key === 'visible') {
      lines.push(`await expect(${locatorExpr}).${val ? 'toBeVisible' : 'toBeHidden'}(${opt})`)
    } else if (key === 'enabled') {
      lines.push(`await expect(${locatorExpr}).${val ? 'toBeEnabled' : 'toBeDisabled'}(${opt})`)
    } else if (key === 'disabled') {
      lines.push(`await expect(${locatorExpr}).${val ? 'toBeDisabled' : 'toBeEnabled'}(${opt})`)
    } else if (key === 'checked') {
      lines.push(`await expect(${locatorExpr}).${val ? 'toBeChecked' : 'not.toBeChecked'}(${opt})`)
    } else if (key === 'focused') {
      lines.push(`await expect(${locatorExpr}).${val ? 'toBeFocused' : 'not.toBeFocused'}(${opt})`)
    } else if (key === 'editable') {
      lines.push(
        `await expect(${locatorExpr}).${val ? 'toBeEditable' : 'not.toBeEditable'}(${opt})`,
      )
    } else if (key === 'attached') {
      lines.push(
        `await expect(${locatorExpr}).${val ? 'toBeAttached' : 'not.toBeAttached'}(${opt})`,
      )
    } else if (key === 'selected') {
      const optArg = opt.length > 0 ? `, ${opt}` : ''
      lines.push(
        val
          ? `await expect(${locatorExpr}).toHaveAttribute('aria-selected', 'true'${optArg})`
          : `await expect(${locatorExpr}).not.toHaveAttribute('aria-selected', 'true'${optArg})`,
      )
    }
  }
  unsupportedFlags.sort()
  return { lines, unsupportedFlags }
}

type OptionEntry = readonly [string, string]

/** Lines emitted after `firstWindow()`, which is only rendered once every step has been read. */
interface LaunchTail {
  readonly session: SessionVars
  readonly firstWindowTimeoutMs: string | undefined
  readonly readyLines: readonly string[]
}

interface SkippedStep {
  readonly kind: 'skipped'
  readonly reason: string
}

type TranslateStepResult =
  | { readonly kind: 'translated'; readonly lines: readonly string[]; readonly launch?: LaunchTail }
  | SkippedStep

function skipped(reason: string): SkippedStep {
  return { kind: 'skipped', reason }
}

/** Build a translated step, adding a TODO for every argument no translation claimed. */
function finalizeTranslatedStep(
  tool: string,
  args: Record<string, unknown>,
  handled: ReadonlySet<string>,
  lines: readonly string[],
  launch?: LaunchTail,
  skipRedactedKeys?: ReadonlySet<string>,
): TranslateStepResult {
  const todos: string[] = []
  for (const key of Object.keys(args).sort()) {
    if (args[key] === undefined) continue
    if (!handled.has(key)) {
      todos.push(todo(`${tool} option ${jsString(key)} was not translated; review manually`))
    }
    // Launch `env` and sensitive typing `text` replace their own placeholders with runtime bindings.
    if (
      !(tool === 'electron_launch' && key === 'env') &&
      skipRedactedKeys?.has(key) !== true &&
      hasRedactedLeaf(args[key])
    ) {
      todos.push(
        todo(
          `${tool} argument ${jsString(key)} contains a redacted placeholder ("${REDACTED}"); replace with a runtime value or parameter`,
        ),
      )
    }
  }
  return {
    kind: 'translated',
    lines: [...todos, ...lines],
    ...(launch !== undefined ? { launch } : {}),
  }
}

/** Claim the shared `force`/`timeoutMs` action arguments; undefined when `timeoutMs` is invalid. */
function takeActionOptions(
  args: Record<string, unknown>,
  ctx: CodegenContext,
  handled: Set<string>,
  supportsForce: boolean,
): OptionEntry[] | undefined {
  const opts: OptionEntry[] = []
  if (args['force'] === false || (supportsForce && args['force'] === true)) {
    handled.add('force')
    if (args['force'] === true) opts.push(['force', 'true'])
  }
  if (args['timeoutMs'] !== undefined) {
    const timeout = intExprOf(args['timeoutMs'], ctx)
    if (timeout === undefined) return undefined
    handled.add('timeoutMs')
    opts.push(['timeout', timeout])
  }
  return opts
}

interface LocatorAction {
  readonly method: string
  readonly callArgs?: readonly string[]
  readonly opts?: readonly OptionEntry[]
  /** Tool-specific arguments already rendered into `callArgs` or `opts`. */
  readonly handled?: readonly string[]
  readonly todos?: readonly string[]
  readonly skipRedactedKeys?: ReadonlySet<string>
  readonly supportsForce?: boolean
}

/** Translate a tool that maps to one `locator.<method>(...callArgs, options)` call. */
function translateLocatorAction(
  tool: string,
  args: Record<string, unknown>,
  ctx: CodegenContext,
  action: LocatorAction,
): TranslateStepResult {
  const session = resolveLaunchedSession(args, ctx)
  if (session === undefined) return skipped('has no active launched session')
  const loc = resolveLocator(session.page, args, ctx)
  if (loc === undefined) return skipped('has an invalid target locator')
  const handled = new Set<string>(['sessionId', 'selector', 'ref', ...(action.handled ?? [])])
  const shared = takeActionOptions(args, ctx, handled, action.supportsForce ?? true)
  if (shared === undefined) return skipped('has an invalid timeoutMs')
  session.pageUsed = true
  const options = buildOptionsLiteral([...(action.opts ?? []), ...shared])
  const callArgs = [...(action.callArgs ?? []), ...(options.length > 0 ? [options] : [])]
  return finalizeTranslatedStep(
    tool,
    args,
    handled,
    [
      ...(action.todos ?? []),
      ...loc.todos,
      `await ${loc.expr}.${action.method}(${callArgs.join(', ')})`,
    ],
    undefined,
    action.skipRedactedKeys,
  )
}

/** Render `waitForUrl`/`waitForSelector`, claiming `readyTimeoutMs` only when a wait can use it. */
function renderReadyWaits(
  session: SessionVars,
  args: Record<string, unknown>,
  ctx: CodegenContext,
  handled: Set<string>,
): { readonly kind: 'waits'; readonly lines: readonly string[] } | SkippedStep {
  const hasWait = args['waitForUrl'] !== undefined || args['waitForSelector'] !== undefined
  // Playwright reads `timeout: 0` as "wait forever", so a recorded 0 stays a TODO.
  const readyTimeoutMs = hasWait ? intExprOf(args['readyTimeoutMs'], ctx, 1) : undefined
  const timeout: OptionEntry[] = readyTimeoutMs !== undefined ? [['timeout', readyTimeoutMs]] : []
  const lines: string[] = []
  if (args['waitForUrl'] !== undefined) {
    const expr = nonEmptyStringExprOf(args['waitForUrl'], ctx)
    if (expr === undefined) return skipped('has an invalid waitForUrl argument')
    handled.add('waitForUrl')
    ctx.usesExpect = true
    const options = timeout.length > 0 ? `, ${buildOptionsLiteral(timeout)}` : ''
    lines.push(
      `await expect(${session.page}).toHaveURL(${renderContainsRegExpExpr(args['waitForUrl'], expr)}${options})`,
    )
  }
  if (args['waitForSelector'] !== undefined) {
    const expr = nonEmptyStringExprOf(args['waitForSelector'], ctx)
    if (expr === undefined) return skipped('has an invalid waitForSelector argument')
    handled.add('waitForSelector')
    const options = buildOptionsLiteral([['state', '"visible"'], ...timeout])
    // Core waits for the first match; a bare locator would reject several.
    lines.push(`await ${session.page}.locator(${expr}).first().waitFor(${options})`)
  }
  if (lines.length > 0) {
    session.pageUsed = true
    if (timeout.length > 0) handled.add('readyTimeoutMs')
  }
  return { kind: 'waits', lines }
}

/** Look up a window by exact title or index, waiting for it as the recorded flow implicitly did. */
function renderWindowLookup(
  session: SessionVars,
  titleValue: unknown,
  indexValue: unknown,
  prefix: string,
  ctx: CodegenContext,
):
  | { readonly kind: 'window'; readonly page: string; readonly lines: readonly string[] }
  | SkippedStep {
  let search: string
  let missing: string
  if (titleValue !== undefined) {
    const titleExpr = stringExprOf(titleValue, ctx)
    if (titleExpr === undefined) return skipped('has an invalid windowTitle argument')
    search = `for (const win of ${session.app}?.windows() ?? []) if ((await win.title().catch(() => '')) === ${titleExpr}) return win`
    missing = `"Expected Electron window with title: " + ${titleExpr}`
  } else {
    const index = intExprOf(indexValue, ctx)
    if (index === undefined) return skipped('has an invalid windowIndex argument')
    search = `const win = ${session.app}?.windows()[${index}]; if (win !== undefined) return win`
    missing = `"Expected Electron window at index " + ${index}`
  }
  ctx.nextTempVar += 1
  const page = `${prefix}${ctx.nextTempVar}`
  return {
    kind: 'window',
    page,
    lines: [
      `const ${page} = await (async () => {`,
      `  for (const deadline = Date.now() + ${WINDOW_LOOKUP_TIMEOUT_MS}; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 100))) {`,
      `    ${search}`,
      `  }`,
      `  throw new Error(${missing})`,
      `})()`,
    ],
  }
}

/** Transport window ids do not exist in Playwright, so the step runs on the current page. */
function windowIdTodos(
  tool: string,
  args: Record<string, unknown>,
  session: SessionVars,
  handled: Set<string>,
): string[] {
  if (args['windowId'] === undefined) return []
  handled.add('windowId')
  return [
    todo(
      `${tool} targeted windowId ${JSON.stringify(args['windowId'])}; select the target window from ${session.app}.windows() first`,
    ),
  ]
}

function closeAppLine(session: SessionVars, prefix: string, ctx: CodegenContext): string {
  ctx.nextTempVar += 1
  const prevVar = `${prefix}${ctx.nextTempVar}`
  return `if (${session.app} !== undefined) { const ${prevVar} = ${session.app}; ${session.app} = undefined; await ${prevVar}.close() }`
}

/** Parameters whose default no launch `env` or sensitive typing step may reveal; read before translating a step. */
function collectForcedSensitiveParams(
  spec: ReplaySpec,
  declaredParams: Readonly<Record<string, ReplayParameter>>,
): ReadonlySet<string> {
  const names = new Set<string>()
  for (const step of spec.steps) {
    if (!isPlainRecord(step.args)) continue
    if (step.tool === 'electron_launch') {
      const env = step.args['env']
      if (!isPlainRecord(env)) continue
      for (const [key, value] of Object.entries(env)) {
        const name = paramNameOf(value)
        if (name === undefined) continue
        const def = declaredParams[name]
        if (def?.default === undefined || def.sensitive === true) continue
        if (!isWritableEnvValue(key, def.default)) names.add(name)
      }
    } else if (isSensitiveTypingArgs(step.tool, step.args)) {
      const name = paramNameOf(step.args['text'])
      if (name === undefined) continue
      const def = declaredParams[name]
      if (def?.default !== undefined && def.sensitive !== true) names.add(name)
    }
  }
  return names
}

/** Render launch `env` over the inherited environment, reading every value that is not harmless at runtime. */
function renderLaunchEnv(
  env: unknown,
  ctx: CodegenContext,
): { readonly literal: string | undefined; readonly todos: readonly string[] } {
  if (!isPlainRecord(env)) {
    return {
      literal: undefined,
      todos: [todo('electron_launch env was not recorded as a string map; provide it at runtime')],
    }
  }
  const entries: string[] = []
  const todos: string[] = []
  for (const [key, value] of Object.entries(env)) {
    const property = `${formatEnvPropertyKey(key)}: `
    const paramName = paramNameOf(value)
    if (paramName !== undefined) {
      ctx.usedParams.add(paramName)
      if (ctx.forcedSensitiveParams.has(paramName)) {
        todos.push(
          todo(
            `electron_launch env key ${jsString(key)} needs parameter ${jsString(paramName)} at runtime; its default was not written`,
          ),
        )
      }
      entries.push(`${property}String(${resolveParamIdentifier(paramName, ctx)})`)
    } else if (typeof value !== 'string') {
      todos.push(
        todo(`electron_launch env key ${jsString(key)} had a non-string value and was omitted`),
      )
    } else if (isWritableEnvValue(key, value)) {
      entries.push(`${property}${jsString(value)}`)
    } else {
      const { id, envVar } = resolveRuntimeEnvBinding(key, value, ctx)
      todos.push(
        todo(
          `provide environment variable ${jsString(envVar)} at runtime for env key ${jsString(key)}; its recorded value was not written`,
        ),
      )
      entries.push(`${property}${id}`)
    }
  }
  return {
    literal:
      entries.length > 0
        ? `{ ...(process.env as Record<string, string>), ${entries.join(', ')} }`
        : undefined,
    todos,
  }
}

function translateLaunchStep(
  step: ReplayStep,
  args: Record<string, unknown>,
  ctx: CodegenContext,
): TranslateStepResult {
  const handled = new Set<string>(['main', 'args', 'executablePath', 'cwd', 'env'])
  // These values already match what a plain Playwright launch does.
  if (typeof args['allowMultiple'] === 'boolean') handled.add('allowMultiple')
  if (args['instrumentNative'] === false) handled.add('instrumentNative')

  const launchArgs: string[] = []
  const todos: string[] = []
  if (args['main'] !== undefined) {
    const mainExpr = stringExprOf(args['main'], ctx)
    if (mainExpr === undefined) return skipped('has an invalid main argument')
    launchArgs.push(mainExpr)
  } else if (args['executablePath'] === undefined) {
    const detectedMain = detectedMainOf(ctx.spec)
    if (detectedMain === undefined) {
      todos.push(
        todo(
          'electron_launch had no recorded main or executablePath; pass the app entry (e.g. args: ["./dist/main.js"]) or executablePath',
        ),
      )
    } else {
      launchArgs.push(jsString(detectedMain))
      todos.push(
        args['cwd'] === undefined
          ? '// Run from the project root so the relative entry path resolves.'
          : todo(
              'electron_launch uses a project-root-relative entry path with an explicit cwd; verify the entry path resolves from cwd',
            ),
      )
    }
  }
  // Core defaults to the testing store, and Chromium lets a later caller switch win.
  const store = args['credentialStore'] ?? 'testing'
  if (store === 'testing' || store === 'system') handled.add('credentialStore')
  if (store !== 'system') {
    ctx.usesTestingCredentialStore = true
    launchArgs.push('...testingStore')
  }
  if (args['args'] !== undefined) {
    if (!Array.isArray(args['args'])) return skipped('has an invalid args array')
    for (const item of args['args']) {
      const expr = stringExprOf(item, ctx)
      if (expr === undefined) return skipped('has an invalid args element')
      launchArgs.push(expr)
    }
  }
  const fields: OptionEntry[] = []
  if (launchArgs.length > 0) fields.push(['args', `[${launchArgs.join(', ')}]`])
  for (const key of ['executablePath', 'cwd'] as const) {
    if (args[key] === undefined) continue
    const expr = stringExprOf(args[key], ctx)
    if (expr === undefined) return skipped(`has an invalid ${key} argument`)
    fields.push([key, expr])
  }
  if (args['env'] !== undefined) {
    const env = renderLaunchEnv(args['env'], ctx)
    todos.push(...env.todos)
    if (env.literal !== undefined) fields.push(['env', env.literal])
  }
  // Skipping the launch would comment out the whole test, so an unusable timeout stays a TODO.
  const timeoutMs = intExprOf(args['timeoutMs'], ctx, 1)
  if (timeoutMs !== undefined) {
    handled.add('timeoutMs')
    fields.push(['timeout', timeoutMs])
  }

  ctx.usesElectron = true
  const session = allocateSession(step.captureSession, ctx)
  const waits = renderReadyWaits(session, args, ctx, handled)
  if (waits.kind === 'skipped') return waits
  const lines = [...todos]
  if (session.launched) lines.push(closeAppLine(session, 'prevApp', ctx))
  session.launched = true
  ctx.lastLaunchedSession = session
  lines.push(
    `${session.app} = await electron.launch(${fields.length > 0 ? buildOptionsLiteral(fields) : '{}'})`,
  )
  return finalizeTranslatedStep(step.tool, args, handled, lines, {
    session,
    firstWindowTimeoutMs: timeoutMs,
    readyLines: waits.lines,
  })
}

const STRING_EXPECTATION_KEYS = [
  'equals',
  'contains',
  'regex',
  'not_equals',
  'not_contains',
  'timeoutMs',
]

function translateStep(step: ReplayStep, ctx: CodegenContext): TranslateStepResult {
  // Expected-failure checkpoints cannot be emitted as plain Playwright actions without inverting them.
  if (step.expect.ok === false) return skipped('expected failure checkpoint; assert manually')

  const todos: string[] = []
  const args = isPlainRecord(step.args) ? { ...step.args } : {}
  if (step.args !== undefined && !isPlainRecord(step.args)) {
    todos.push(todo(`${step.tool} arguments were redacted or not recorded; review manually`))
  }
  if (step.expect.result !== undefined && step.expect.result.mode !== 'ignore') {
    todos.push(todo(`${step.tool} result expectation was not translated; assert manually`))
  }
  for (const key of TIMING_OPTIONS) {
    const value = args[key]
    if (value === undefined) continue
    // `waitFor` has no single-check mode: 0 means "no limit".
    const unresolved =
      value === REDACTED ||
      (paramNameOf(value) !== undefined && numberParamOf(value, ctx) === undefined) ||
      (step.tool === 'electron_wait_for_selector' && intExprOf(value, ctx, 1) === undefined)
    if (unresolved) {
      delete args[key]
      todos.push(todo(`${step.tool} option ${jsString(key)} was not translated; review manually`))
    }
  }
  const result = translateTool(step, args, ctx)
  return result.kind === 'skipped' ? result : { ...result, lines: [...todos, ...result.lines] }
}

function translateTool(
  step: ReplayStep,
  args: Record<string, unknown>,
  ctx: CodegenContext,
): TranslateStepResult {
  switch (step.tool) {
    case 'electron_launch':
      return translateLaunchStep(step, args, ctx)

    case 'electron_stop': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      session.launched = false
      if (ctx.lastLaunchedSession === session) {
        ctx.lastLaunchedSession = undefined
      }
      const handled = new Set<string>(['sessionId'])
      if (args['force'] === false) handled.add('force')
      return finalizeTranslatedStep(step.tool, args, handled, [
        closeAppLine(session, 'closingApp', ctx),
      ])
    }

    case 'electron_click': {
      const opts: OptionEntry[] = []
      if (args['button'] !== undefined) {
        if (typeof args['button'] !== 'string' || !VALID_MOUSE_BUTTONS.has(args['button'])) {
          return skipped('has an invalid mouse button')
        }
        opts.push(['button', jsString(args['button'])])
      }
      if (args['clickCount'] !== undefined) {
        const count = intExprOf(args['clickCount'], ctx, 1)
        if (count === undefined) return skipped('has an invalid clickCount')
        opts.push(['clickCount', count])
      }
      return translateLocatorAction(step.tool, args, ctx, {
        method: 'click',
        opts,
        handled: ['button', 'clickCount'],
      })
    }

    case 'electron_hover':
      return translateLocatorAction(step.tool, args, ctx, { method: 'hover' })

    case 'electron_drag': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const src = resolveLocator(session.page, args, ctx, 'selector', 'ref')
      const dst = resolveLocator(session.page, args, ctx, 'targetSelector', 'targetRef')
      if (src === undefined || dst === undefined) {
        return skipped('has an invalid drag source or target')
      }
      const handled = new Set<string>([
        'sessionId',
        'selector',
        'ref',
        'targetSelector',
        'targetRef',
      ])
      const opts = takeActionOptions(args, ctx, handled, true)
      if (opts === undefined) return skipped('has an invalid timeoutMs')
      session.pageUsed = true
      const options = opts.length > 0 ? `, ${buildOptionsLiteral(opts)}` : ''
      return finalizeTranslatedStep(step.tool, args, handled, [
        ...src.todos,
        ...dst.todos,
        `await ${src.expr}.dragTo(${dst.expr}${options})`,
      ])
    }

    case 'electron_type': {
      const handled: string[] = []
      const resolvedText = resolveTypingTextExpr(step.tool, args, ctx, handled)
      if (resolvedText.kind === 'skipped') return resolvedText
      return translateLocatorAction(step.tool, args, ctx, {
        method: 'fill',
        callArgs: [resolvedText.expr],
        handled,
        todos: resolvedText.todos,
        ...(resolvedText.skipRedactedKeys !== undefined
          ? { skipRedactedKeys: resolvedText.skipRedactedKeys }
          : {}),
      })
    }

    case 'electron_keyboard_type':
    case 'electron_type_into_editor': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const handled = new Set<string>(['sessionId', 'selector', 'ref'])
      const textHandled: string[] = []
      const resolvedText = resolveTypingTextExpr(step.tool, args, ctx, textHandled)
      if (resolvedText.kind === 'skipped') return resolvedText
      for (const key of textHandled) handled.add(key)
      const isEditor = step.tool === 'electron_type_into_editor'
      const hasTargetArg = args['selector'] !== undefined || args['ref'] !== undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined && (isEditor || hasTargetArg)) {
        return skipped('has an invalid target locator')
      }
      const lines: string[] = [...resolvedText.todos]
      if (loc !== undefined) {
        const opts = takeActionOptions(args, ctx, handled, !isEditor)
        if (opts === undefined) return skipped('has an invalid timeoutMs')
        lines.push(...loc.todos, `await ${loc.expr}.click(${buildOptionsLiteral(opts)})`)
      } else if (args['force'] === false) {
        handled.add('force')
      }
      session.pageUsed = true
      const replaces = isEditor && args['replace'] === true
      if (isEditor && typeof args['replace'] === 'boolean') handled.add('replace')
      if (replaces) {
        lines.push(
          `await ${session.page}.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')`,
          `await ${session.page}.keyboard.press('Backspace')`,
        )
      }
      if (!replaces || !resolvedText.isEmptyClear) {
        lines.push(`await ${session.page}.keyboard.type(${resolvedText.expr})`)
      }
      return finalizeTranslatedStep(
        step.tool,
        args,
        handled,
        lines,
        undefined,
        resolvedText.skipRedactedKeys,
      )
    }

    case 'electron_key': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const hasTargetArg = args['selector'] !== undefined || args['ref'] !== undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (hasTargetArg && loc === undefined) return skipped('has an invalid target locator')
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'key', 'keys'])
      const lines: string[] = []
      if (loc !== undefined) {
        const opts = takeActionOptions(args, ctx, handled, false)
        if (opts === undefined) return skipped('has an invalid timeoutMs')
        lines.push(...loc.todos, `await ${loc.expr}.focus(${buildOptionsLiteral(opts)})`)
      } else if (args['force'] === false) {
        handled.add('force')
      }
      const single = stringExprOf(args['key'], ctx)
      const keys = single !== undefined ? [args['key']] : args['keys']
      if (!Array.isArray(keys) || keys.length === 0) {
        return skipped('has no valid key or keys argument')
      }
      for (const item of keys) {
        const keyExpr = stringExprOf(item, ctx)
        if (keyExpr === undefined) return skipped('has an invalid keys element')
        lines.push(`await ${session.page}.keyboard.press(${keyExpr})`)
      }
      session.pageUsed = true
      return finalizeTranslatedStep(step.tool, args, handled, lines)
    }

    case 'electron_check': {
      if (args['checked'] !== undefined && typeof args['checked'] !== 'boolean') {
        return skipped('has an invalid checked argument')
      }
      return translateLocatorAction(step.tool, args, ctx, {
        method: 'setChecked',
        callArgs: [String(args['checked'] ?? true)],
        handled: ['checked'],
      })
    }

    case 'electron_select_option': {
      const valuesExpr = Array.isArray(args['values'])
        ? stringArrayExprOf(args['values'], ctx)
        : undefined
      if (valuesExpr === undefined) return skipped('has an invalid values array')
      return translateLocatorAction(step.tool, args, ctx, {
        method: 'selectOption',
        callArgs: [valuesExpr],
        handled: ['values'],
      })
    }

    case 'electron_set_files': {
      const pathsExpr = Array.isArray(args['paths'])
        ? stringArrayExprOf(args['paths'], ctx)
        : undefined
      if (pathsExpr === undefined) return skipped('has an invalid paths array')
      return translateLocatorAction(step.tool, args, ctx, {
        method: 'setInputFiles',
        callArgs: [pathsExpr],
        handled: ['paths'],
        supportsForce: false,
      })
    }

    case 'electron_scroll': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      for (const deltaKey of ['dx', 'dy', 'deltaX', 'deltaY'] as const) {
        if (args[deltaKey] !== undefined && numberExprOf(args[deltaKey], ctx) === undefined) {
          return skipped(`has an invalid ${deltaKey} value`)
        }
      }
      const hasTargetArg = args['selector'] !== undefined || args['ref'] !== undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (hasTargetArg && loc === undefined) return skipped('has an invalid target locator')
      const deltaX = numberExprOf(args['dx'] ?? args['deltaX'], ctx)
      const deltaY = numberExprOf(args['dy'] ?? args['deltaY'], ctx)
      const hasDelta = deltaX !== undefined || deltaY !== undefined
      if (loc === undefined && !hasDelta) {
        return skipped('has neither target locator nor wheel delta')
      }
      const handled = new Set<string>([
        'sessionId',
        'selector',
        'ref',
        'dx',
        'dy',
        'deltaX',
        'deltaY',
      ])
      const lines: string[] = []
      if (loc !== undefined) {
        const opts = takeActionOptions(args, ctx, handled, false)
        if (opts === undefined) return skipped('has an invalid timeoutMs')
        lines.push(
          ...loc.todos,
          `await ${loc.expr}.scrollIntoViewIfNeeded(${buildOptionsLiteral(opts)})`,
        )
      }
      session.pageUsed = true
      if (loc === undefined || (deltaX ?? '0') !== '0' || (deltaY ?? '0') !== '0') {
        if (loc !== undefined) lines.push(`await ${loc.expr}.hover()`)
        lines.push(`await ${session.page}.mouse.wheel(${deltaX ?? 0}, ${deltaY ?? 0})`)
      }
      return finalizeTranslatedStep(step.tool, args, handled, lines)
    }

    case 'electron_reload': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const handled = new Set<string>(['sessionId'])
      if (args['ignoreCache'] === false) handled.add('ignoreCache')
      const waits = renderReadyWaits(session, args, ctx, handled)
      if (waits.kind === 'skipped') return waits
      session.pageUsed = true
      return finalizeTranslatedStep(step.tool, args, handled, [
        ...windowIdTodos(step.tool, args, session, handled),
        `await ${session.page}.reload()`,
        ...waits.lines,
      ])
    }

    case 'electron_set_window_size': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const width = intExprOf(args['width'], ctx, 1)
      const height = intExprOf(args['height'], ctx, 1)
      if (width === undefined || height === undefined) {
        return skipped('has invalid window dimensions')
      }
      const handled = new Set<string>(['sessionId', 'width', 'height', 'area'])
      const lines = windowIdTodos(step.tool, args, session, handled)
      // An omitted `area` sizes the whole window, exactly like "window".
      if (args['area'] !== 'content') {
        lines.push(
          todo(
            'setViewportSize resizes the renderer viewport rather than the native BrowserWindow frame',
          ),
        )
      }
      session.pageUsed = true
      lines.push(`await ${session.page}.setViewportSize({ width: ${width}, height: ${height} })`)
      return finalizeTranslatedStep(step.tool, args, handled, lines)
    }

    case 'electron_switch_window': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      // Core precedence: windowId > windowTitle > windowIndex (with legacy index alias) > default.
      if (args['windowId'] !== undefined) {
        return skipped(
          'targets windowId (runtime transport id); select by windowIndex or windowTitle instead — subsequent steps may target the wrong window',
        )
      }
      const handled = new Set<string>(['sessionId', 'windowTitle', 'windowIndex', 'index'])
      const index = args['windowIndex'] ?? args['index']
      if (args['windowTitle'] === undefined && index === undefined) {
        // Core keeps the active window, or takes the first open one once it has closed.
        const first = renderWindowLookup(session, undefined, 0, 'targetWindow', ctx)
        if (first.kind === 'skipped') return first
        session.pageUsed = true
        return finalizeTranslatedStep(step.tool, args, handled, [
          `if (${session.page}.isClosed()) {`,
          ...first.lines.map((line) => `  ${line}`),
          `  ${session.page} = ${first.page}`,
          '}',
        ])
      }
      const target = renderWindowLookup(session, args['windowTitle'], index, 'targetWindow', ctx)
      if (target.kind === 'skipped') return target
      session.pageUsed = true
      return finalizeTranslatedStep(step.tool, args, handled, [
        ...target.lines,
        `${session.page} = ${target.page}`,
      ])
    }

    case 'electron_wait': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const ms = intExprOf(args['ms'], ctx) ?? intExprOf(args['durationMs'], ctx)
      if (ms === undefined) return skipped('has an invalid wait duration')
      const handled = new Set<string>(['sessionId', 'ms', 'durationMs'])
      session.pageUsed = true
      return finalizeTranslatedStep(step.tool, args, handled, [
        `await ${session.page}.waitForTimeout(${ms})`,
      ])
    }

    case 'electron_wait_for_selector': {
      const opts: OptionEntry[] = []
      if (args['state'] !== undefined) {
        if (typeof args['state'] !== 'string' || !VALID_WAIT_STATES.has(args['state'])) {
          return skipped('has an invalid wait state')
        }
        opts.push(['state', jsString(args['state'])])
      }
      return translateLocatorAction(step.tool, args, ctx, {
        method: 'waitFor',
        opts,
        handled: ['state'],
        supportsForce: false,
      })
    }

    case 'electron_wait_for_state':
    case 'electron_expect_state': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      const stateObj = isPlainRecord(args['state']) ? args['state'] : undefined
      if (loc === undefined || stateObj === undefined) {
        return skipped('has an invalid target locator or state object')
      }
      const timeout = expectTimeoutOf(args['timeoutMs'], ctx)
      if (args['timeoutMs'] !== undefined && timeout === undefined) {
        return skipped('has an invalid timeoutMs')
      }
      const rendered = renderStateExpectations(loc.expr, stateObj, timeout)
      if (rendered === undefined) return skipped('has invalid state flags')
      if (rendered.lines.length === 0) {
        return skipped(
          `checks unsupported state flags (${rendered.unsupportedFlags.join(', ')}); assert attributes manually`,
        )
      }
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'state', 'timeoutMs'])
      session.pageUsed = true
      ctx.usesExpect = true
      return finalizeTranslatedStep(step.tool, args, handled, [
        ...loc.todos,
        ...rendered.unsupportedFlags.map((flag) =>
          todo(`${step.tool} state flag ${jsString(flag)} was not translated; assert manually`),
        ),
        ...rendered.lines,
      ])
    }

    case 'electron_expect_text':
    case 'electron_expect_value':
    case 'electron_expect_url': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const handled = new Set<string>(['sessionId', ...STRING_EXPECTATION_KEYS])
      if (args['regex'] !== undefined) handled.add('flags')
      let target = session.page
      let todos: readonly string[] = []
      let kind: 'text' | 'value' | 'attribute' | 'url' = 'url'
      if (step.tool !== 'electron_expect_url') {
        const loc = resolveLocator(session.page, args, ctx)
        if (loc === undefined) return skipped('has an invalid target locator')
        target = loc.expr
        todos = loc.todos
        handled.add('selector').add('ref')
        kind = 'value'
        if (step.tool === 'electron_expect_text') {
          handled.add('attribute')
          kind = args['attribute'] !== undefined ? 'attribute' : 'text'
        }
      }
      const rendered = renderStringExpectation(target, kind, args, ctx)
      if (rendered === undefined) return skipped(`has an invalid ${kind} expectation`)
      session.pageUsed = true
      ctx.usesExpect = true
      return finalizeTranslatedStep(step.tool, args, handled, [...todos, ...rendered])
    }

    case 'electron_expect_count': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      if (args['selector'] === undefined) {
        return skipped(
          'uses snapshot role/name matching (case-insensitive with accessibility-tree filters); translate to getByRole() manually',
        )
      }
      const selectorExpr = nonEmptyStringExprOf(args['selector'], ctx)
      if (selectorExpr === undefined) return skipped('has an invalid selector')
      if (args['visible'] !== undefined && typeof args['visible'] !== 'boolean') {
        return skipped('has an invalid visible filter')
      }
      for (const key of ['timeoutMs', 'equals', 'min', 'max'] as const) {
        if (args[key] !== undefined && intExprOf(args[key], ctx) === undefined) {
          return skipped(`has an invalid ${key} value`)
        }
      }
      const equals = intExprOf(args['equals'], ctx)
      const min = intExprOf(args['min'], ctx)
      const max = intExprOf(args['max'], ctx)
      if (equals === undefined && min === undefined && max === undefined) {
        return skipped('has no count predicate')
      }
      const timeout = expectTimeoutOf(args['timeoutMs'], ctx)
      const optArg = timeout !== undefined ? `, { timeout: ${timeout} }` : ''
      const visibleFilter =
        args['visible'] !== undefined ? `.filter({ visible: ${args['visible']} })` : ''
      const locExpr = `${session.page}.locator(${selectorExpr})${visibleFilter}`
      const lines: string[] = []
      if (equals !== undefined) {
        lines.push(`await expect(${locExpr}).toHaveCount(${equals}${optArg})`)
      }
      if (min !== undefined || max !== undefined) {
        const count = `${locExpr}.count()`
        const [probe, matcher] =
          max === undefined
            ? [`() => ${count}`, `toBeGreaterThanOrEqual(${min})`]
            : min === undefined
              ? [`() => ${count}`, `toBeLessThanOrEqual(${max})`]
              : [
                  `async () => { const c = await ${count}; return c >= ${min} && c <= ${max} }`,
                  'toBe(true)',
                ]
        // `expect.poll` aborts the count itself on a tiny timeout, so a single check skips it.
        const limit = intExprOf(args['timeoutMs'], ctx)
        const once = `expect(await (${probe})()).${matcher}`
        const poll = `await expect.poll(${probe}${limit !== undefined ? `, { timeout: ${limit} }` : ''}).${matcher}`
        if (limit === '0') lines.push(once)
        else if (typeof args['timeoutMs'] === 'object') {
          lines.push(`if (${limit} === 0) ${once}`, `else ${poll}`)
        } else lines.push(poll)
      }
      const handled = new Set<string>([
        'sessionId',
        'selector',
        'visible',
        'equals',
        'min',
        'max',
        'timeoutMs',
      ])
      session.pageUsed = true
      ctx.usesExpect = true
      return finalizeTranslatedStep(step.tool, args, handled, lines)
    }

    case 'electron_screenshot': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const handled = new Set<string>(['sessionId', 'path', 'format', 'settleMs'])
      if (args['waitForFrame'] === true) handled.add('waitForFrame')
      const opts: OptionEntry[] = []
      if (args['path'] !== undefined) {
        const pathExpr = stringExprOf(args['path'], ctx)
        if (pathExpr === undefined) return skipped('has an invalid path argument')
        opts.push(['path', pathExpr])
      }
      if (args['format'] !== undefined) {
        if (typeof args['format'] !== 'string' || !VALID_SCREENSHOT_FORMATS.has(args['format'])) {
          return skipped('has an invalid screenshot format')
        }
        opts.push(['type', jsString(args['format'])])
      }
      const settleMs = intExprOf(args['settleMs'], ctx)
      if (args['settleMs'] !== undefined && settleMs === undefined) {
        return skipped('has an invalid settleMs value')
      }
      if (args['quality'] !== undefined && args['format'] === 'jpeg') {
        const quality = intExprOf(args['quality'], ctx)
        if (quality === undefined || Number(quality) > 100)
          return skipped('has an invalid quality value')
        handled.add('quality')
        opts.push(['quality', quality])
      }

      const lines: string[] = []
      let settlePage = session.page
      let target = session.page
      if (args['selector'] !== undefined || args['ref'] !== undefined) {
        const loc = resolveLocator(session.page, args, ctx)
        if (loc === undefined) return skipped('has an invalid target locator')
        handled.add('selector').add('ref')
        lines.push(...loc.todos)
        // Core captures the first match; a bare locator would reject several.
        target = `${loc.expr}.first()`
      } else {
        if (typeof args['fullPage'] === 'boolean') {
          handled.add('fullPage')
          if (args['fullPage']) opts.push(['fullPage', 'true'])
        }
        if (args['clip'] !== undefined) {
          const clip = isPlainRecord(args['clip']) ? args['clip'] : {}
          const [x, y] = [clip['x'], clip['y']].map((value) => numberExprOf(value, ctx))
          const [width, height] = [clip['width'], clip['height']].map((value) =>
            numberExprOf(value, ctx, Number.MIN_VALUE),
          )
          if ([x, y, width, height].includes(undefined)) {
            return skipped('has an invalid clip rectangle')
          }
          handled.add('clip')
          opts.push(['clip', `{ x: ${x}, y: ${y}, width: ${width}, height: ${height} }`])
        }
        // Core precedence: windowId > windowTitle > windowIndex > active window.
        handled.add('windowTitle').add('windowIndex')
        if (args['windowId'] !== undefined) {
          lines.push(...windowIdTodos(step.tool, args, session, handled))
        } else if (args['windowTitle'] !== undefined || args['windowIndex'] !== undefined) {
          const shot = renderWindowLookup(
            session,
            args['windowTitle'],
            args['windowIndex'],
            'shotPage',
            ctx,
          )
          if (shot.kind === 'skipped') return shot
          lines.push(...shot.lines)
          target = shot.page
          settlePage = shot.page
        }
      }

      session.pageUsed = true
      if (settleMs !== undefined && settleMs !== '0') {
        lines.push(`await ${settlePage}.waitForTimeout(${settleMs})`)
      }
      lines.push(`await ${target}.screenshot(${buildOptionsLiteral(opts)})`)
      return finalizeTranslatedStep(step.tool, args, handled, lines)
    }

    default:
      return skipped('has no direct Playwright equivalent')
  }
}

function renderParamBinding(
  name: string,
  def: ReplayParameter | undefined,
  ctx: CodegenContext,
): string[] {
  const envName = resolveParamEnvVar(name, ctx)
  const id = resolveParamIdentifier(name, ctx)
  const rawId = `${id}_raw`
  const envExpr = `process.env[${jsString(envName)}]`
  const isSensitive = def?.sensitive === true || ctx.forcedSensitiveParams.has(name)
  const rawDefault = !isSensitive && def !== undefined && 'default' in def ? def.default : undefined

  if (def?.type === 'number' || def?.type === 'integer') {
    const validDefault =
      typeof rawDefault === 'number' &&
      Number.isFinite(rawDefault) &&
      (def.type === 'number' || Number.isInteger(rawDefault))
        ? rawDefault
        : undefined
    const min = ctx.paramMins.get(name) ?? -Infinity
    const checkExpr =
      (def.type === 'integer' ? `!Number.isInteger(${id})` : `!Number.isFinite(${id})`) +
      (min > -Infinity ? ` || ${id} < ${min}` : '')
    if (validDefault !== undefined) {
      return [
        `const ${rawId} = ${envExpr}`,
        `const ${id} = ${rawId} !== undefined ? (${rawId}.trim() === '' ? Number.NaN : Number(${rawId})) : ${String(validDefault)}`,
        `if (${checkExpr}) throw new Error(${jsString(`Invalid numeric parameter environment variable: ${envName}`)})`,
      ]
    }
    return [
      `const ${rawId} = ${envExpr}`,
      `if (${rawId} === undefined || ${rawId}.trim() === '') throw new Error(${jsString(`Missing required parameter environment variable: ${envName}`)})`,
      `const ${id} = Number(${rawId})`,
      `if (${checkExpr}) throw new Error(${jsString(`Invalid numeric parameter environment variable: ${envName}`)})`,
    ]
  }

  if (def?.type === 'boolean') {
    const validDefault = typeof rawDefault === 'boolean' ? rawDefault : undefined
    if (validDefault !== undefined) {
      return [
        `const ${id} = ${envExpr} !== undefined ? (${envExpr} === 'true' || ${envExpr} === '1') : ${String(validDefault)}`,
      ]
    }
    return [
      `const ${rawId} = ${envExpr}`,
      `if (${rawId} === undefined) throw new Error(${jsString(`Missing required parameter environment variable: ${envName}`)})`,
      `const ${id} = ${rawId} === 'true' || ${rawId} === '1'`,
    ]
  }

  if (typeof rawDefault === 'string') {
    return [`const ${id} = ${envExpr} ?? ${jsString(rawDefault)}`]
  }

  return [
    `const ${id} = ${envExpr}`,
    `if (${id} === undefined) throw new Error(${jsString(`Missing required parameter environment variable: ${envName}`)})`,
  ]
}

/** Copy the mutable bookkeeping so a skipped step leaves no parameter or import behind. */
function forkContext(ctx: CodegenContext): CodegenContext {
  return {
    ...ctx,
    explicitSessions: new Map(ctx.explicitSessions),
    allSessions: [...ctx.allSessions],
    usedParams: new Set(ctx.usedParams),
    paramMins: new Map(ctx.paramMins),
    paramIds: new Map(ctx.paramIds),
    usedIdentifiers: new Set(ctx.usedIdentifiers),
    paramEnvs: new Map(ctx.paramEnvs),
    usedEnvVars: new Set(ctx.usedEnvVars),
    runtimeEnvVars: new Map(ctx.runtimeEnvVars),
    secretEnvVars: new Map(ctx.secretEnvVars),
    secretPlaceholders: [...ctx.secretPlaceholders],
  }
}

interface PendingBodyEntry {
  readonly lines: readonly string[]
  readonly launch?: LaunchTail
}

/** Render a promoted {@link ReplaySpec} into a runnable `@playwright/test` TypeScript file. */
export function renderPlaywrightSpec(
  spec: ReplaySpec,
  options: PlaywrightCodegenOptions = {},
): PlaywrightCodegenResult {
  const testName = options.testName ?? DEFAULT_TEST_NAME
  const importFrom = options.importFrom ?? DEFAULT_IMPORT_FROM
  const includeSkippedComments = options.includeSkippedComments ?? true

  const declaredParams: Readonly<Record<string, ReplayParameter>> =
    spec.version === 2 ? spec.parameters : {}
  let ctx: CodegenContext = {
    spec,
    explicitSessions: new Map(),
    allSessions: [],
    declaredParams,
    usedParams: new Set(),
    paramMins: new Map(),
    forcedSensitiveParams: collectForcedSensitiveParams(spec, declaredParams),
    paramIds: new Map(),
    usedIdentifiers: new Set(),
    paramEnvs: new Map(),
    usedEnvVars: new Set(),
    runtimeEnvVars: new Map(),
    secretEnvVars: new Map(),
    secretPlaceholders: [],
    usesTestingCredentialStore: false,
    lastLaunchedSession: undefined,
    usesExpect: false,
    usesElectron: false,
    nextTempVar: 0,
  }

  // Reserve every valid textFromEnv name before allocating parameter or placeholder env vars.
  for (const step of spec.steps) {
    if (!TYPING_TOOLS.has(step.tool) || !isPlainRecord(step.args)) continue
    const envName = step.args['textFromEnv']
    if (typeof envName === 'string' && isValidSecretEnvVarName(envName)) {
      ctx.usedEnvVars.add(envName)
    }
  }

  // Pre-allocate declared param names in deterministic sorted order so step order cannot swap env vars.
  for (const name of Object.keys(declaredParams).sort()) {
    resolveParamIdentifier(name, ctx)
    resolveParamEnvVar(name, ctx)
  }

  const entries: PendingBodyEntry[] = []
  const unsupportedSet = new Set<string>()
  let translatedSteps = 0
  let partialSteps = 0
  let commentedSteps = 0

  for (const [index, step] of spec.steps.entries()) {
    const draft = forkContext(ctx)
    const result = translateStep(step, draft)
    if (result.kind === 'translated') {
      ctx = draft
      entries.push(result)
      if (result.lines.some((line) => line.startsWith(TODO_PREFIX))) partialSteps += 1
      else translatedSteps += 1
      continue
    }
    commentedSteps += 1
    unsupportedSet.add(step.tool)
    if (includeSkippedComments) {
      entries.push({
        lines: [
          `// [stagewright] step ${index + 1} (${sanitizeComment(step.tool)}) ${sanitizeComment(result.reason)}`,
        ],
      })
    }
  }

  // `firstWindow()` depends on whether any later step used the page, so launches finish here.
  const bodyLines: string[] = []
  for (const { lines, launch } of entries) {
    bodyLines.push(...lines)
    if (launch === undefined) continue
    const { session, firstWindowTimeoutMs, readyLines } = launch
    if (session.pageUsed) {
      const options =
        firstWindowTimeoutMs !== undefined ? `{ timeout: ${firstWindowTimeoutMs} }` : ''
      bodyLines.push(`${session.page} = await ${session.app}.firstWindow(${options})`)
    }
    bodyLines.push(...readyLines)
  }

  const imports: string[] = []
  if (ctx.usesElectron || ctx.allSessions.length > 0) imports.push('_electron as electron')
  if (ctx.usesExpect) imports.push('expect')
  imports.push('test')

  const preambleLines: string[] = []
  for (const name of [...ctx.usedParams].sort()) {
    preambleLines.push(...renderParamBinding(name, declaredParams[name], ctx))
  }
  for (const { id, envVar } of [...ctx.runtimeEnvVars.values()].sort((a, b) =>
    a.envVar.localeCompare(b.envVar),
  )) {
    preambleLines.push(
      `const ${id} = process.env[${jsString(envVar)}]`,
      `if (${id} === undefined) throw new Error(${jsString(`Missing required environment variable: ${envVar}`)})`,
    )
  }
  for (const [envVar, id] of [...ctx.secretEnvVars.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    preambleLines.push(
      `const ${id} = Object.hasOwn(process.env, ${jsString(envVar)}) ? process.env[${jsString(envVar)}] : undefined`,
      `if (typeof ${id} !== "string" || ${id} === "") throw new Error(${jsString(`Missing required environment variable: ${envVar}`)})`,
    )
  }
  for (const { id, envVar } of ctx.secretPlaceholders) {
    preambleLines.push(
      `const ${id} = Object.hasOwn(process.env, ${jsString(envVar)}) ? process.env[${jsString(envVar)}] : undefined`,
      `if (typeof ${id} !== "string" || ${id} === "") throw new Error(${jsString(`Missing required environment variable: ${envVar}`)})`,
    )
  }
  if (ctx.usesTestingCredentialStore) {
    preambleLines.push(
      "const testingStore = process.platform === 'darwin' ? ['--use-mock-keychain'] : process.platform === 'linux' ? ['--password-store=basic'] : []",
    )
  }

  const sessionDecls: string[] = []
  const cleanupLines: string[] = []
  for (const vars of ctx.allSessions) {
    sessionDecls.push(`let ${vars.app}: Awaited<ReturnType<typeof electron.launch>> | undefined`)
    if (vars.pageUsed) {
      sessionDecls.push(
        `let ${vars.page}: Awaited<ReturnType<NonNullable<typeof ${vars.app}>['firstWindow']>>`,
      )
    }
    cleanupLines.push(
      `if (${vars.app} !== undefined) { try { await ${vars.app}.close() } catch { /* ignore */ } }`,
    )
  }

  const out: string[] = [
    `import { ${imports.join(', ')} } from ${jsString(importFrom)}`,
    '',
    `test(${jsString(testName)}, async () => {`,
  ]
  for (const line of preambleLines) out.push(`  ${line}`)
  for (const line of sessionDecls) out.push(`  ${line}`)

  if (cleanupLines.length > 0) {
    out.push('  try {')
    for (const line of bodyLines) out.push(`    ${line}`)
    out.push('  } finally {')
    for (const line of cleanupLines) out.push(`    ${line}`)
    out.push('  }')
  } else {
    for (const line of bodyLines) out.push(`  ${line}`)
  }

  out.push('})')
  out.push('')

  return {
    code: out.join('\n'),
    translatedSteps,
    partialSteps,
    commentedSteps,
    unsupportedTools: [...unsupportedSet].sort(),
  }
}

/**
 * Promote raw {@link TraceCallRecord} calls (or accept an existing {@link ReplaySpec}) and emit a
 * runnable `@playwright/test` Electron spec.
 */
export function emitPlaywrightSpec(
  input: ReplaySpec | readonly TraceCallRecord[],
  options: PlaywrightCodegenOptions & PromoteTraceOptions = {},
): PlaywrightCodegenResult {
  const spec = Array.isArray(input) ? promoteTrace(input, options) : (input as ReplaySpec)
  return renderPlaywrightSpec(spec, options)
}
