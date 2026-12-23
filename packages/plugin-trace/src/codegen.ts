/**
 * Emit runnable `@playwright/test` Electron specifications from promoted replay specs or raw
 * trace call records.
 *
 * Every recorded string is serialized via JS-safe escaping, sensitive v2 parameters and sensitive
 * launch environment variables always resolve from `process.env`, unhandled options emit explicit
 * TODO comments counted under `partialSteps`, and unsupported or diagnostic-only tools are
 * preserved as structured comments rather than silently dropped.
 *
 * @module
 */

import { sanitizeProjectRelativePath } from './path-safety.js'
import { SECURE_DEFAULT_REDACT, type TraceCallRecord } from './recorder.js'
import {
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
const SENSITIVE_ENV_SUBSTRING_RE =
  /(?:password|passwd|passphrase|token|secret|apikey|privatekey|accesskey|auth|authorization|cookie|credential|dsn|jwt)/
const CREDENTIALED_URL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s?#]*@/i
const NORMALIZED_SECURE_KEYS = new Set(SECURE_DEFAULT_REDACT.map(normalizeEnvKey))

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

interface CodegenContext {
  readonly spec: ReplaySpec
  readonly explicitSessions: Map<string, SessionVars>
  readonly allSessions: SessionVars[]
  readonly declaredParams: Readonly<Record<string, ReplayParameter>>
  readonly usedParams: Set<string>
  readonly forcedSensitiveParams: Set<string>
  readonly paramIds: Map<string, string>
  readonly usedIdentifiers: Set<string>
  readonly paramEnvs: Map<string, string>
  readonly usedEnvVars: Set<string>
  readonly sensitiveEnvVars: Map<string, string>
  usesEnvHelper: boolean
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
    NORMALIZED_SECURE_KEYS.has(normalized) ||
    SENSITIVE_ENV_SUBSTRING_RE.test(normalized) ||
    normalized.endsWith('key')
  )
}

function isSensitiveEnvValue(raw: unknown): boolean {
  return typeof raw === 'string' && (raw === REDACTED || CREDENTIALED_URL_RE.test(raw))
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

function formatCommentValue(value: unknown): string {
  if (typeof value === 'string') return sanitizeComment(jsString(value))
  return sanitizeComment(JSON.stringify(value) ?? 'unknown')
}

/** Strip every JS line terminator (`\r`, `\n`, U+2028, U+2029) so comments cannot inject code. */
function sanitizeComment(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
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

function resolveParamEnvVar(name: string, ctx: CodegenContext): string {
  const existing = ctx.paramEnvs.get(name)
  if (existing !== undefined) return existing
  const sanitized = name
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
  const envVar = allocateUniqueName(`STAGEWRIGHT_PARAM_${sanitized || 'VALUE'}`, ctx.usedEnvVars)
  ctx.paramEnvs.set(name, envVar)
  return envVar
}

function resolveSensitiveEnvIdentifier(envKey: string, ctx: CodegenContext): string {
  const existing = ctx.sensitiveEnvVars.get(envKey)
  if (existing !== undefined) return existing
  const sanitized = envKey.replace(/[^A-Za-z0-9_]/g, '_')
  const id = allocateUniqueName(`env_${sanitized || 'secret'}`, ctx.usedIdentifiers)
  ctx.sensitiveEnvVars.set(envKey, id)
  return id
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

function numberLiteralOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeIntOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function positiveIntOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function collectUnhandledArgs(
  args: Record<string, unknown>,
  handled: ReadonlySet<string>,
): string[] {
  return Object.keys(args)
    .filter((key) => args[key] !== undefined && !handled.has(key))
    .sort()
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
  readonly comment?: string
  readonly isRef?: boolean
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
      return { expr: `${pageVar}.locator(${selectorExpr})` }
    }
    return undefined
  }
  const ref = args[refKey]
  if (typeof ref === 'number' && Number.isInteger(ref) && ref > 0) {
    return {
      expr: `${pageVar}.locator(${jsString(`[data-sw-ref="${ref}"]`)})`,
      comment: `TODO: replace snapshot ref ${ref} with a stable locator (e.g. getByRole or getByTestId)`,
      isRef: true,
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
  if (args['timeoutMs'] !== undefined && nonNegativeIntOf(args['timeoutMs']) === undefined) {
    return undefined
  }
  const timeout = nonNegativeIntOf(args['timeoutMs'])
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
  timeoutMs: number | undefined,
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

type TranslateStepResult =
  | {
      readonly kind: 'translated'
      readonly lines: readonly string[]
      readonly partial?: boolean
      readonly launchSession?: SessionVars
      readonly firstWindowTimeoutMs?: number
      readonly postLaunchLines?: readonly string[]
    }
  | {
      readonly kind: 'skipped'
      readonly reason: string
    }

function skipped(reason: string): TranslateStepResult {
  return { kind: 'skipped', reason }
}

function finalizeTranslatedStep(
  tool: string,
  args: Record<string, unknown>,
  handled: ReadonlySet<string>,
  lines: readonly string[],
  opts: {
    readonly partial?: boolean
    readonly skipRedactedKeys?: ReadonlySet<string>
    readonly launchSession?: SessionVars
    readonly firstWindowTimeoutMs?: number
    readonly postLaunchLines?: readonly string[]
  } = {},
): TranslateStepResult {
  const prefixTodos: string[] = []
  let partial = opts.partial === true

  for (const key of collectUnhandledArgs(args, handled)) {
    prefixTodos.push(
      `// TODO: ${sanitizeComment(tool)} option ${sanitizeComment(jsString(key))} was not translated; review manually`,
    )
    partial = true
  }

  for (const key of Object.keys(args).sort()) {
    if (opts.skipRedactedKeys?.has(key)) continue
    if (hasRedactedLeaf(args[key])) {
      prefixTodos.push(
        `// TODO: ${sanitizeComment(tool)} argument ${sanitizeComment(jsString(key))} contains a redacted placeholder ("${REDACTED}"); replace with a runtime value or parameter`,
      )
      partial = true
    }
  }

  return {
    kind: 'translated',
    lines: [...prefixTodos, ...lines],
    ...(partial ? { partial: true } : {}),
    ...(opts.launchSession !== undefined ? { launchSession: opts.launchSession } : {}),
    ...(opts.firstWindowTimeoutMs !== undefined
      ? { firstWindowTimeoutMs: opts.firstWindowTimeoutMs }
      : {}),
    ...(opts.postLaunchLines !== undefined && opts.postLaunchLines.length > 0
      ? { postLaunchLines: opts.postLaunchLines }
      : {}),
  }
}

function translateLaunchStep(
  step: ReplayStep,
  args: Record<string, unknown>,
  ctx: CodegenContext,
): TranslateStepResult {
  // Validate skip-eligible fields before mutating env helper or sensitive binding state.
  const launchArgs: string[] = []
  let hasExplicitMain = false
  if (args['main'] !== undefined) {
    const mainExpr = stringExprOf(args['main'], ctx)
    if (mainExpr === undefined) return skipped('has an invalid main argument')
    launchArgs.push(mainExpr)
    hasExplicitMain = true
  }
  const extraLaunchArgs: string[] = []
  if (args['args'] !== undefined) {
    if (!Array.isArray(args['args'])) return skipped('has an invalid args array')
    for (const item of args['args']) {
      const expr = stringExprOf(item, ctx)
      if (expr === undefined) return skipped('has an invalid args element')
      extraLaunchArgs.push(expr)
    }
  }
  let exeExpr: string | undefined
  if (args['executablePath'] !== undefined) {
    exeExpr = stringExprOf(args['executablePath'], ctx)
    if (exeExpr === undefined) return skipped('has an invalid executablePath argument')
  }
  let cwdExpr: string | undefined
  if (args['cwd'] !== undefined) {
    cwdExpr = stringExprOf(args['cwd'], ctx)
    if (cwdExpr === undefined) return skipped('has an invalid cwd argument')
  }
  let timeoutMs: number | undefined
  if (args['timeoutMs'] !== undefined) {
    timeoutMs = positiveIntOf(args['timeoutMs'])
    if (timeoutMs === undefined) return skipped('has an invalid timeoutMs value')
  }
  let readyTimeoutMs: number | undefined
  if (args['readyTimeoutMs'] !== undefined) {
    readyTimeoutMs = nonNegativeIntOf(args['readyTimeoutMs'])
    if (readyTimeoutMs === undefined) return skipped('has an invalid readyTimeoutMs value')
  }
  let waitForUrlExpr: string | undefined
  if (args['waitForUrl'] !== undefined) {
    waitForUrlExpr = nonEmptyStringExprOf(args['waitForUrl'], ctx)
    if (waitForUrlExpr === undefined) return skipped('has an invalid waitForUrl argument')
  }
  let waitForSelectorExpr: string | undefined
  if (args['waitForSelector'] !== undefined) {
    waitForSelectorExpr = nonEmptyStringExprOf(args['waitForSelector'], ctx)
    if (waitForSelectorExpr === undefined) return skipped('has an invalid waitForSelector argument')
  }

  const handled = new Set<string>([
    'main',
    'args',
    'executablePath',
    'cwd',
    'timeoutMs',
    'readyTimeoutMs',
    'waitForUrl',
    'waitForSelector',
    'env',
  ])
  const todos: string[] = []
  let partial = false

  if (!hasExplicitMain && exeExpr === undefined) {
    const detectedMain = sanitizeProjectRelativePath(ctx.spec.app?.main)
    if (detectedMain !== undefined) {
      launchArgs.push(jsString(detectedMain))
      if (cwdExpr !== undefined) {
        todos.push(
          '// TODO: electron_launch uses a project-root-relative entry path with an explicit cwd; verify the entry path resolves from cwd',
        )
        partial = true
      } else {
        todos.push('// Run from the project root so the relative entry path resolves.')
      }
    } else {
      todos.push(
        '// TODO: electron_launch had no recorded main or executablePath; pass the app entry (e.g. args: ["./dist/main.js"]) or executablePath',
      )
      partial = true
    }
  }
  launchArgs.push(...extraLaunchArgs)

  if (typeof args['allowMultiple'] === 'boolean') {
    handled.add('allowMultiple')
  }
  if (args['credentialStore'] === 'system') {
    handled.add('credentialStore')
  } else if (args['credentialStore'] === 'testing') {
    handled.add('credentialStore')
    todos.push(
      '// TODO: electron_launch credentialStore "testing" (mock keychain flags) was not translated; pass OS-specific Chromium flags if needed',
    )
    partial = true
  }
  if (args['instrumentNative'] === false) {
    handled.add('instrumentNative')
  } else if (args['instrumentNative'] === true) {
    handled.add('instrumentNative')
    todos.push(
      '// TODO: electron_launch option "instrumentNative" has no Playwright equivalent; review manually',
    )
    partial = true
  }

  const fields: Array<readonly [string, string]> = []
  if (launchArgs.length > 0) {
    fields.push(['args', `[${launchArgs.join(', ')}]`])
  }
  if (exeExpr !== undefined) {
    fields.push(['executablePath', exeExpr])
  }
  if (cwdExpr !== undefined) {
    fields.push(['cwd', cwdExpr])
  }

  if (args['env'] !== undefined) {
    if (!isPlainRecord(args['env'])) {
      todos.push(
        `// TODO: electron_launch env was ${args['env'] === REDACTED ? 'redacted' : 'not a string map'}; provide required environment variables at runtime`,
      )
      partial = true
    } else {
      const envEntries: string[] = []
      for (const [key, rawValue] of Object.entries(args['env'])) {
        const sensitiveKey = isSensitiveEnvKey(key)
        const paramName = paramNameOf(rawValue)
        if (paramName !== undefined) {
          ctx.usedParams.add(paramName)
          const paramExpr = `String(${resolveParamIdentifier(paramName, ctx)})`
          const def = ctx.declaredParams[paramName]
          if (sensitiveKey) {
            if (def?.sensitive !== true) {
              ctx.forcedSensitiveParams.add(paramName)
              todos.push(
                `// TODO: electron_launch env key ${sanitizeComment(jsString(key))} uses non-sensitive parameter ${sanitizeComment(jsString(paramName))}; default omitted — supply via process.env at runtime`,
              )
              partial = true
            }
          } else if (def !== undefined && 'default' in def && isSensitiveEnvValue(def.default)) {
            ctx.forcedSensitiveParams.add(paramName)
            todos.push(
              `// TODO: electron_launch env key ${sanitizeComment(jsString(key))} parameter ${sanitizeComment(jsString(paramName))} has a credentialed or redacted default; default omitted — supply via process.env at runtime`,
            )
            partial = true
          }
          envEntries.push(`${formatEnvPropertyKey(key)}: ${paramExpr}`)
        } else if (typeof rawValue === 'string') {
          if (sensitiveKey || isSensitiveEnvValue(rawValue)) {
            const envId = resolveSensitiveEnvIdentifier(key, ctx)
            todos.push(
              `// TODO: provide sensitive environment variable ${sanitizeComment(jsString(key))} at runtime (not written to spec)`,
            )
            partial = true
            envEntries.push(`${formatEnvPropertyKey(key)}: ${envId}`)
          } else {
            envEntries.push(`${formatEnvPropertyKey(key)}: ${jsString(rawValue)}`)
          }
        } else {
          todos.push(
            `// TODO: electron_launch env key ${sanitizeComment(jsString(key))} had a non-string value and was omitted; review manually`,
          )
          partial = true
        }
      }
      if (envEntries.length > 0) {
        ctx.usesEnvHelper = true
        fields.push(['env', `{ ...baseEnv, ${envEntries.join(', ')} }`])
      }
    }
  }

  if (timeoutMs !== undefined) {
    fields.push(['timeout', String(timeoutMs)])
  }

  ctx.usesElectron = true
  const session = allocateSession(step.captureSession, ctx)
  const lines: string[] = [...todos]
  if (session.launched) {
    ctx.nextTempVar += 1
    const prevVar = `prevApp${ctx.nextTempVar}`
    lines.push(
      `if (${session.app} !== undefined) { const ${prevVar} = ${session.app}; ${session.app} = undefined; await ${prevVar}.close() }`,
    )
  }
  session.launched = true
  ctx.lastLaunchedSession = session
  const optsLiteral = buildOptionsLiteral(fields)
  const launchCall =
    optsLiteral.length > 0 ? `electron.launch(${optsLiteral})` : 'electron.launch({})'
  lines.push(`${session.app} = await ${launchCall}`)

  const hasReadyWait = waitForUrlExpr !== undefined || waitForSelectorExpr !== undefined
  let positiveReadyTimeout: number | undefined
  if (readyTimeoutMs !== undefined) {
    if (readyTimeoutMs > 0 && hasReadyWait) {
      positiveReadyTimeout = readyTimeoutMs
    } else {
      lines.splice(
        todos.length,
        0,
        '// TODO: electron_launch readyTimeoutMs has no direct Playwright equivalent without waitForUrl/waitForSelector',
      )
      partial = true
    }
  }

  const postLaunchLines: string[] = []
  if (waitForUrlExpr !== undefined) {
    session.pageUsed = true
    ctx.usesExpect = true
    const urlRe = renderContainsRegExpExpr(args['waitForUrl'], waitForUrlExpr)
    const readyOptArg =
      positiveReadyTimeout !== undefined ? `, { timeout: ${positiveReadyTimeout} }` : ''
    postLaunchLines.push(`await expect(${session.page}).toHaveURL(${urlRe}${readyOptArg})`)
  }
  if (waitForSelectorExpr !== undefined) {
    session.pageUsed = true
    const waitOpts: Array<readonly [string, string]> = [['state', '"visible"']]
    if (positiveReadyTimeout !== undefined) {
      waitOpts.push(['timeout', String(positiveReadyTimeout)])
    }
    postLaunchLines.push(
      `await ${session.page}.locator(${waitForSelectorExpr}).waitFor(${buildOptionsLiteral(waitOpts)})`,
    )
  }

  return finalizeTranslatedStep(step.tool, args, handled, lines, {
    partial,
    skipRedactedKeys: new Set(['env']),
    launchSession: session,
    ...(timeoutMs !== undefined ? { firstWindowTimeoutMs: timeoutMs } : {}),
    postLaunchLines,
  })
}

function translateStep(step: ReplayStep, ctx: CodegenContext): TranslateStepResult {
  // Expected-failure checkpoints cannot be emitted as plain Playwright actions without inverting them.
  if (step.expect.ok === false) return skipped('expected failure checkpoint; assert manually')

  const args = isPlainRecord(step.args) ? step.args : {}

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
      const lines: string[] = []
      let partial = false
      if (args['force'] === false) {
        handled.add('force')
      } else if (args['force'] === true) {
        handled.add('force')
        lines.push(
          '// TODO: electron_stop option "force" (immediate SIGKILL) has no Playwright app.close() equivalent',
        )
        partial = true
      }
      ctx.nextTempVar += 1
      const prevVar = `closingApp${ctx.nextTempVar}`
      lines.push(
        `if (${session.app} !== undefined) { const ${prevVar} = ${session.app}; ${session.app} = undefined; await ${prevVar}.close() }`,
      )
      return finalizeTranslatedStep(step.tool, args, handled, lines, { partial })
    }

    case 'electron_click': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return skipped('has an invalid target locator')
      const opts: Array<readonly [string, string]> = []
      if (args['button'] !== undefined) {
        if (typeof args['button'] !== 'string' || !VALID_MOUSE_BUTTONS.has(args['button'])) {
          return skipped('has an invalid mouse button')
        }
        opts.push(['button', jsString(args['button'])])
      }
      if (args['clickCount'] !== undefined) {
        const count = positiveIntOf(args['clickCount'])
        if (count === undefined) return skipped('has an invalid clickCount')
        opts.push(['clickCount', String(count)])
      }
      const handled = new Set<string>([
        'sessionId',
        'selector',
        'ref',
        'button',
        'clickCount',
        'timeoutMs',
      ])
      if (typeof args['force'] === 'boolean') {
        handled.add('force')
        if (args['force']) opts.push(['force', 'true'])
      }
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(`await ${loc.expr}.click(${buildOptionsLiteral(opts)})`)
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc.isRef === true,
      })
    }

    case 'electron_hover': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return skipped('has an invalid target locator')
      const opts: Array<readonly [string, string]> = []
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'timeoutMs'])
      if (typeof args['force'] === 'boolean') {
        handled.add('force')
        if (args['force']) opts.push(['force', 'true'])
      }
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(`await ${loc.expr}.hover(${buildOptionsLiteral(opts)})`)
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc.isRef === true,
      })
    }

    case 'electron_drag': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const src = resolveLocator(session.page, args, ctx, 'selector', 'ref')
      const dst = resolveLocator(session.page, args, ctx, 'targetSelector', 'targetRef')
      if (src === undefined || dst === undefined)
        return skipped('has an invalid drag source or target')
      const opts: Array<readonly [string, string]> = []
      const handled = new Set<string>([
        'sessionId',
        'selector',
        'ref',
        'targetSelector',
        'targetRef',
        'timeoutMs',
      ])
      if (typeof args['force'] === 'boolean') {
        handled.add('force')
        if (args['force']) opts.push(['force', 'true'])
      }
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const optsLiteral = buildOptionsLiteral(opts)
      const lines: string[] = []
      if (src.comment !== undefined) lines.push(`// ${sanitizeComment(src.comment)}`)
      if (dst.comment !== undefined) lines.push(`// ${sanitizeComment(dst.comment)}`)
      lines.push(
        `await ${src.expr}.dragTo(${dst.expr}${optsLiteral.length > 0 ? `, ${optsLiteral}` : ''})`,
      )
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: src.isRef === true || dst.isRef === true,
      })
    }

    case 'electron_type': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      const textExpr = stringExprOf(args['text'], ctx)
      if (loc === undefined || textExpr === undefined) {
        return skipped('has an invalid target locator or text argument')
      }
      const opts: Array<readonly [string, string]> = []
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'text', 'timeoutMs'])
      if (typeof args['force'] === 'boolean') {
        handled.add('force')
        if (args['force']) opts.push(['force', 'true'])
      }
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const optsLiteral = buildOptionsLiteral(opts)
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(
        `await ${loc.expr}.fill(${textExpr}${optsLiteral.length > 0 ? `, ${optsLiteral}` : ''})`,
      )
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc.isRef === true,
      })
    }

    case 'electron_keyboard_type': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const textExpr = stringExprOf(args['text'], ctx)
      if (textExpr === undefined) return skipped('has an invalid text argument')
      const hasTargetArg = args['selector'] !== undefined || args['ref'] !== undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (hasTargetArg && loc === undefined) return skipped('has an invalid target locator')
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'text'])
      const clickOpts: Array<readonly [string, string]> = []
      if (loc !== undefined) {
        if (typeof args['force'] === 'boolean') {
          handled.add('force')
          if (args['force']) clickOpts.push(['force', 'true'])
        }
        if (args['timeoutMs'] !== undefined) {
          const timeout = nonNegativeIntOf(args['timeoutMs'])
          if (timeout === undefined) return skipped('has an invalid timeoutMs')
          handled.add('timeoutMs')
          clickOpts.push(['timeout', String(timeout)])
        }
      } else if (args['force'] === false) {
        handled.add('force')
      }
      session.pageUsed = true
      const lines: string[] = []
      if (loc !== undefined) {
        if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
        lines.push(`await ${loc.expr}.click(${buildOptionsLiteral(clickOpts)})`)
      }
      lines.push(`await ${session.page}.keyboard.type(${textExpr})`)
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc?.isRef === true,
      })
    }

    case 'electron_type_into_editor': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      const textExpr = stringExprOf(args['text'], ctx)
      if (loc === undefined || textExpr === undefined) {
        return skipped('has an invalid target locator or text argument')
      }
      const clickOpts: Array<readonly [string, string]> = []
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        clickOpts.push(['timeout', String(timeout)])
      }
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'text', 'timeoutMs'])
      if (typeof args['replace'] === 'boolean') handled.add('replace')
      session.pageUsed = true
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(`await ${loc.expr}.click(${buildOptionsLiteral(clickOpts)})`)
      if (args['replace'] === true) {
        lines.push(
          `await ${session.page}.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')`,
        )
        lines.push(`await ${session.page}.keyboard.press('Backspace')`)
        if (args['text'] !== '') {
          lines.push(`await ${session.page}.keyboard.type(${textExpr})`)
        }
      } else {
        lines.push(`await ${session.page}.keyboard.type(${textExpr})`)
      }
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc.isRef === true,
      })
    }

    case 'electron_key': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const hasTargetArg = args['selector'] !== undefined || args['ref'] !== undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (hasTargetArg && loc === undefined) return skipped('has an invalid target locator')
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'key', 'keys'])
      if (args['force'] === false) handled.add('force')
      const focusOpts: Array<readonly [string, string]> = []
      if (loc !== undefined && args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        handled.add('timeoutMs')
        focusOpts.push(['timeout', String(timeout)])
      }
      const lines: string[] = []
      if (loc !== undefined) {
        if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
        lines.push(`await ${loc.expr}.focus(${buildOptionsLiteral(focusOpts)})`)
      }
      const single = stringExprOf(args['key'], ctx)
      if (single !== undefined) {
        session.pageUsed = true
        lines.push(`await ${session.page}.keyboard.press(${single})`)
        return finalizeTranslatedStep(step.tool, args, handled, lines, {
          partial: loc?.isRef === true,
        })
      }
      if (Array.isArray(args['keys']) && args['keys'].length > 0) {
        for (const item of args['keys']) {
          const keyExpr = stringExprOf(item, ctx)
          if (keyExpr === undefined) return skipped('has an invalid keys element')
          lines.push(`await ${session.page}.keyboard.press(${keyExpr})`)
        }
        session.pageUsed = true
        return finalizeTranslatedStep(step.tool, args, handled, lines, {
          partial: loc?.isRef === true,
        })
      }
      return skipped('has no valid key or keys argument')
    }

    case 'electron_check': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return skipped('has an invalid target locator')
      if (args['checked'] !== undefined && typeof args['checked'] !== 'boolean') {
        return skipped('has an invalid checked argument')
      }
      const checked = args['checked'] ?? true
      const opts: Array<readonly [string, string]> = []
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'checked', 'timeoutMs'])
      if (typeof args['force'] === 'boolean') {
        handled.add('force')
        if (args['force']) opts.push(['force', 'true'])
      }
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const optsLiteral = buildOptionsLiteral(opts)
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(
        `await ${loc.expr}.setChecked(${checked}${optsLiteral.length > 0 ? `, ${optsLiteral}` : ''})`,
      )
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc.isRef === true,
      })
    }

    case 'electron_select_option': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined || !Array.isArray(args['values'])) {
        return skipped('has an invalid target locator or values array')
      }
      const valuesExpr = stringArrayExprOf(args['values'], ctx)
      if (valuesExpr === undefined) return skipped('has an invalid values element')
      const opts: Array<readonly [string, string]> = []
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'values', 'timeoutMs'])
      if (typeof args['force'] === 'boolean') {
        handled.add('force')
        if (args['force']) opts.push(['force', 'true'])
      }
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const optsLiteral = buildOptionsLiteral(opts)
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(
        `await ${loc.expr}.selectOption(${valuesExpr}${optsLiteral.length > 0 ? `, ${optsLiteral}` : ''})`,
      )
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc.isRef === true,
      })
    }

    case 'electron_set_files': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined || !Array.isArray(args['paths'])) {
        return skipped('has an invalid target locator or paths array')
      }
      const pathsExpr = stringArrayExprOf(args['paths'], ctx)
      if (pathsExpr === undefined) return skipped('has an invalid paths element')
      const opts: Array<readonly [string, string]> = []
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        opts.push(['timeout', String(timeout)])
      }
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'paths', 'timeoutMs'])
      session.pageUsed = true
      const optsLiteral = buildOptionsLiteral(opts)
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(
        `await ${loc.expr}.setInputFiles(${pathsExpr}${optsLiteral.length > 0 ? `, ${optsLiteral}` : ''})`,
      )
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc.isRef === true,
      })
    }

    case 'electron_scroll': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      for (const deltaKey of ['dx', 'dy', 'deltaX', 'deltaY'] as const) {
        if (args[deltaKey] !== undefined && numberLiteralOf(args[deltaKey]) === undefined) {
          return skipped(`has an invalid ${deltaKey} value`)
        }
      }
      const hasTargetArg = args['selector'] !== undefined || args['ref'] !== undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (hasTargetArg && loc === undefined) return skipped('has an invalid target locator')
      const rawDx = args['dx'] !== undefined ? args['dx'] : args['deltaX']
      const rawDy = args['dy'] !== undefined ? args['dy'] : args['deltaY']
      const hasDelta = rawDx !== undefined || rawDy !== undefined
      const deltaX = numberLiteralOf(rawDx) ?? 0
      const deltaY = numberLiteralOf(rawDy) ?? 0
      if (loc === undefined && !hasDelta)
        return skipped('has neither target locator nor wheel delta')
      const handled = new Set<string>([
        'sessionId',
        'selector',
        'ref',
        'dx',
        'dy',
        'deltaX',
        'deltaY',
      ])
      const scrollOpts: Array<readonly [string, string]> = []
      if (loc !== undefined && args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        handled.add('timeoutMs')
        scrollOpts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const lines: string[] = []
      if (loc !== undefined) {
        if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
        lines.push(`await ${loc.expr}.scrollIntoViewIfNeeded(${buildOptionsLiteral(scrollOpts)})`)
      }
      if (deltaX !== 0 || deltaY !== 0 || (loc === undefined && hasDelta)) {
        if (loc !== undefined) lines.push(`await ${loc.expr}.hover()`)
        lines.push(`await ${session.page}.mouse.wheel(${deltaX}, ${deltaY})`)
      }
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc?.isRef === true,
      })
    }

    case 'electron_reload': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      let waitSelExpr: string | undefined
      if (args['waitForSelector'] !== undefined) {
        waitSelExpr = nonEmptyStringExprOf(args['waitForSelector'], ctx)
        if (waitSelExpr === undefined) return skipped('has an invalid waitForSelector argument')
      }
      let readyTimeoutMs: number | undefined
      if (args['readyTimeoutMs'] !== undefined) {
        readyTimeoutMs = nonNegativeIntOf(args['readyTimeoutMs'])
        if (readyTimeoutMs === undefined) return skipped('has an invalid readyTimeoutMs value')
      }
      const handled = new Set<string>(['sessionId', 'waitForSelector', 'readyTimeoutMs'])
      const lines: string[] = []
      let partial = false
      if (args['windowId'] !== undefined) {
        handled.add('windowId')
        lines.push(
          `// TODO: electron_reload targeted windowId ${formatCommentValue(args['windowId'])}; select the target window from ${session.app}.windows() first`,
        )
        partial = true
      }
      if (args['ignoreCache'] === false) {
        handled.add('ignoreCache')
      } else if (args['ignoreCache'] === true) {
        handled.add('ignoreCache')
        lines.push(
          '// TODO: electron_reload option "ignoreCache" has no direct Playwright page.reload() equivalent',
        )
        partial = true
      }
      let positiveReadyTimeout: number | undefined
      if (readyTimeoutMs !== undefined) {
        if (readyTimeoutMs > 0 && waitSelExpr !== undefined) {
          positiveReadyTimeout = readyTimeoutMs
        } else {
          lines.push(
            '// TODO: electron_reload readyTimeoutMs has no direct Playwright equivalent without waitForSelector',
          )
          partial = true
        }
      }
      session.pageUsed = true
      lines.push(`await ${session.page}.reload()`)
      if (waitSelExpr !== undefined) {
        const waitOpts: Array<readonly [string, string]> = [['state', '"visible"']]
        if (positiveReadyTimeout !== undefined) {
          waitOpts.push(['timeout', String(positiveReadyTimeout)])
        }
        lines.push(
          `await ${session.page}.locator(${waitSelExpr}).waitFor(${buildOptionsLiteral(waitOpts)})`,
        )
      }
      return finalizeTranslatedStep(step.tool, args, handled, lines, { partial })
    }

    case 'electron_set_window_size': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const width = numberLiteralOf(args['width'])
      const height = numberLiteralOf(args['height'])
      if (width === undefined || height === undefined || width <= 0 || height <= 0) {
        return skipped('has invalid window dimensions')
      }
      const handled = new Set<string>(['sessionId', 'width', 'height'])
      const lines: string[] = []
      let partial = false
      if (args['windowId'] !== undefined) {
        handled.add('windowId')
        lines.push(
          `// TODO: electron_set_window_size targeted windowId ${formatCommentValue(args['windowId'])}; select the target window from ${session.app}.windows() first`,
        )
        partial = true
      }
      if (args['area'] === 'content') {
        handled.add('area')
      } else if (args['area'] === 'window') {
        handled.add('area')
        lines.push(
          '// TODO: electron_set_window_size area "window" resizes the native BrowserWindow frame; Playwright setViewportSize resizes only the renderer viewport',
        )
        partial = true
      } else if (args['area'] === undefined) {
        lines.push(
          '// Note: setViewportSize resizes the renderer viewport rather than the native BrowserWindow frame.',
        )
      }
      session.pageUsed = true
      lines.push(`await ${session.page}.setViewportSize({ width: ${width}, height: ${height} })`)
      return finalizeTranslatedStep(step.tool, args, handled, lines, { partial })
    }

    case 'electron_switch_window': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const handled = new Set<string>([
        'sessionId',
        'windowId',
        'windowTitle',
        'windowIndex',
        'index',
      ])
      // Core precedence: windowId > windowTitle > windowIndex (with legacy index alias) > default.
      if (args['windowId'] !== undefined) {
        return skipped(
          'targets windowId (runtime transport id); select by windowIndex or windowTitle instead — subsequent steps may target the wrong window',
        )
      }
      if (args['windowTitle'] !== undefined) {
        const titleExpr = stringExprOf(args['windowTitle'], ctx)
        if (titleExpr === undefined) return skipped('has an invalid windowTitle argument')
        session.pageUsed = true
        ctx.nextTempVar += 1
        const n = ctx.nextTempVar
        const winVar = `targetWindow${n}`
        const loopVar = `win${n}`
        return finalizeTranslatedStep(step.tool, args, handled, [
          `let ${winVar}: typeof ${session.page} | undefined`,
          `for (const ${loopVar} of ${session.app}?.windows() ?? []) {`,
          `  if ((await ${loopVar}.title()) === ${titleExpr}) { ${winVar} = ${loopVar}; break }`,
          `}`,
          `if (${winVar} === undefined) throw new Error(${jsString('Expected Electron window with title: ')} + ${titleExpr})`,
          `${session.page} = ${winVar}`,
        ])
      }
      const rawIndex = args['windowIndex'] !== undefined ? args['windowIndex'] : args['index']
      if (rawIndex !== undefined) {
        const index = nonNegativeIntOf(rawIndex)
        if (index === undefined) return skipped('has an invalid windowIndex argument')
        session.pageUsed = true
        ctx.nextTempVar += 1
        const winVar = `targetWindow${ctx.nextTempVar}`
        return finalizeTranslatedStep(step.tool, args, handled, [
          `const ${winVar} = ${session.app}?.windows()[${index}]`,
          `if (${winVar} === undefined) throw new Error(${jsString(`Expected Electron window at index ${index}`)})`,
          `${session.page} = ${winVar}`,
        ])
      }
      session.pageUsed = true
      ctx.nextTempVar += 1
      const winVar = `targetWindow${ctx.nextTempVar}`
      return finalizeTranslatedStep(
        step.tool,
        args,
        handled,
        [
          '// TODO: electron_switch_window({}) prefers the focused window in Stagewright; verify window index',
          `const ${winVar} = ${session.app}?.windows()[0]`,
          `if (${winVar} === undefined) throw new Error("Expected at least one Electron window")`,
          `${session.page} = ${winVar}`,
        ],
        { partial: true },
      )
    }

    case 'electron_wait': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const ms = nonNegativeIntOf(args['ms']) ?? nonNegativeIntOf(args['durationMs'])
      if (ms === undefined) return skipped('has an invalid wait duration')
      const handled = new Set<string>(['sessionId', 'ms', 'durationMs'])
      session.pageUsed = true
      return finalizeTranslatedStep(step.tool, args, handled, [
        `await ${session.page}.waitForTimeout(${ms})`,
      ])
    }

    case 'electron_wait_for_selector': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return skipped('has an invalid target locator')
      const opts: Array<readonly [string, string]> = []
      if (args['state'] !== undefined) {
        if (typeof args['state'] !== 'string' || !VALID_WAIT_STATES.has(args['state'])) {
          return skipped('has an invalid wait state')
        }
        opts.push(['state', jsString(args['state'])])
      }
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return skipped('has an invalid timeoutMs')
        opts.push(['timeout', String(timeout)])
      }
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'state', 'timeoutMs'])
      session.pageUsed = true
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(`await ${loc.expr}.waitFor(${buildOptionsLiteral(opts)})`)
      return finalizeTranslatedStep(step.tool, args, handled, lines, {
        partial: loc.isRef === true,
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
      if (args['timeoutMs'] !== undefined && nonNegativeIntOf(args['timeoutMs']) === undefined) {
        return skipped('has an invalid timeoutMs')
      }
      const renderedState = renderStateExpectations(
        loc.expr,
        stateObj,
        nonNegativeIntOf(args['timeoutMs']),
      )
      if (renderedState === undefined) return skipped('has invalid state flags')
      if (renderedState.lines.length === 0) {
        return skipped(
          renderedState.unsupportedFlags.length > 0
            ? `checks unsupported state flags (${renderedState.unsupportedFlags.join(', ')}); assert attributes manually`
            : 'has no state flags',
        )
      }
      const handled = new Set<string>(['sessionId', 'selector', 'ref', 'state', 'timeoutMs'])
      session.pageUsed = true
      ctx.usesExpect = true
      const lines: string[] = []
      let partial = loc.isRef === true
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      for (const flag of renderedState.unsupportedFlags) {
        lines.push(
          `// TODO: ${sanitizeComment(step.tool)} state flag ${sanitizeComment(jsString(flag))} was not translated; assert manually`,
        )
        partial = true
      }
      lines.push(...renderedState.lines)
      return finalizeTranslatedStep(step.tool, args, handled, lines, { partial })
    }

    case 'electron_expect_text': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return skipped('has an invalid target locator')
      const kind = args['attribute'] !== undefined ? 'attribute' : 'text'
      const rendered = renderStringExpectation(loc.expr, kind, args, ctx)
      if (rendered === undefined) return skipped('has an invalid text expectation')
      const handled = new Set<string>([
        'sessionId',
        'selector',
        'ref',
        'attribute',
        'equals',
        'contains',
        'regex',
        'not_equals',
        'not_contains',
        'timeoutMs',
      ])
      if (args['regex'] !== undefined) handled.add('flags')
      session.pageUsed = true
      ctx.usesExpect = true
      return finalizeTranslatedStep(
        step.tool,
        args,
        handled,
        [...(loc.comment !== undefined ? [`// ${sanitizeComment(loc.comment)}`] : []), ...rendered],
        { partial: loc.isRef === true },
      )
    }

    case 'electron_expect_value': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return skipped('has an invalid target locator')
      const rendered = renderStringExpectation(loc.expr, 'value', args, ctx)
      if (rendered === undefined) return skipped('has an invalid value expectation')
      const handled = new Set<string>([
        'sessionId',
        'selector',
        'ref',
        'equals',
        'contains',
        'regex',
        'not_equals',
        'not_contains',
        'timeoutMs',
      ])
      if (args['regex'] !== undefined) handled.add('flags')
      session.pageUsed = true
      ctx.usesExpect = true
      return finalizeTranslatedStep(
        step.tool,
        args,
        handled,
        [...(loc.comment !== undefined ? [`// ${sanitizeComment(loc.comment)}`] : []), ...rendered],
        { partial: loc.isRef === true },
      )
    }

    case 'electron_expect_url': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const rendered = renderStringExpectation(session.page, 'url', args, ctx)
      if (rendered === undefined) return skipped('has an invalid URL expectation')
      const handled = new Set<string>([
        'sessionId',
        'equals',
        'contains',
        'regex',
        'not_equals',
        'not_contains',
        'timeoutMs',
      ])
      if (args['regex'] !== undefined) handled.add('flags')
      session.pageUsed = true
      ctx.usesExpect = true
      return finalizeTranslatedStep(step.tool, args, handled, rendered)
    }

    case 'electron_expect_count': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return skipped('has no active launched session')
      const rawSelector = args['selector']
      if (rawSelector === undefined) {
        return skipped(
          'uses snapshot role/name matching (case-insensitive with accessibility-tree filters); translate to getByRole() manually',
        )
      }
      const selectorExpr = nonEmptyStringExprOf(rawSelector, ctx)
      if (selectorExpr === undefined) return skipped('has an invalid selector')
      if (args['visible'] !== undefined && typeof args['visible'] !== 'boolean') {
        return skipped('has an invalid visible filter')
      }
      if (args['timeoutMs'] !== undefined && nonNegativeIntOf(args['timeoutMs']) === undefined) {
        return skipped('has an invalid timeoutMs')
      }
      if (args['equals'] !== undefined && nonNegativeIntOf(args['equals']) === undefined) {
        return skipped('has an invalid equals count')
      }
      if (args['min'] !== undefined && nonNegativeIntOf(args['min']) === undefined) {
        return skipped('has an invalid min count')
      }
      if (args['max'] !== undefined && nonNegativeIntOf(args['max']) === undefined) {
        return skipped('has an invalid max count')
      }
      const equals = nonNegativeIntOf(args['equals'])
      const min = nonNegativeIntOf(args['min'])
      const max = nonNegativeIntOf(args['max'])
      if (equals === undefined && min === undefined && max === undefined) {
        return skipped('has no count predicate')
      }
      const timeout = nonNegativeIntOf(args['timeoutMs'])
      const optArg = timeout !== undefined ? `, { timeout: ${timeout} }` : ''
      const baseLocExpr = `${session.page}.locator(${selectorExpr})`
      const locExpr =
        typeof args['visible'] === 'boolean'
          ? `${baseLocExpr}.filter({ visible: ${args['visible']} })`
          : baseLocExpr
      const lines: string[] = []
      if (equals !== undefined) {
        lines.push(`await expect(${locExpr}).toHaveCount(${equals}${optArg})`)
      }
      if (min !== undefined && max !== undefined) {
        lines.push(
          `await expect.poll(async () => { const c = await ${locExpr}.count(); return c >= ${min} && c <= ${max} }${optArg}).toBe(true)`,
        )
      } else if (min !== undefined) {
        lines.push(
          `await expect.poll(() => ${locExpr}.count()${optArg}).toBeGreaterThanOrEqual(${min})`,
        )
      } else if (max !== undefined) {
        lines.push(
          `await expect.poll(() => ${locExpr}.count()${optArg}).toBeLessThanOrEqual(${max})`,
        )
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
      const opts: Array<readonly [string, string]> = []
      if (args['path'] !== undefined) {
        const pathExpr = stringExprOf(args['path'], ctx)
        if (pathExpr === undefined) return skipped('has an invalid path argument')
        opts.push(['path', pathExpr])
      }
      let format: string | undefined
      if (args['format'] !== undefined) {
        if (typeof args['format'] !== 'string' || !VALID_SCREENSHOT_FORMATS.has(args['format'])) {
          return skipped('has an invalid screenshot format')
        }
        format = args['format']
        opts.push(['type', jsString(format)])
      }
      let settleMs: number | undefined
      if (args['settleMs'] !== undefined) {
        settleMs = nonNegativeIntOf(args['settleMs'])
        if (settleMs === undefined) return skipped('has an invalid settleMs value')
      }

      const handled = new Set<string>(['sessionId', 'path', 'format', 'settleMs'])
      if (args['waitForFrame'] === true) handled.add('waitForFrame')
      if (args['quality'] !== undefined && format === 'jpeg') {
        const quality = nonNegativeIntOf(args['quality'])
        if (quality === undefined || quality > 100) return skipped('has an invalid quality value')
        handled.add('quality')
        opts.push(['quality', String(quality)])
      }

      const elementTargeted = args['selector'] !== undefined || args['ref'] !== undefined
      if (elementTargeted) {
        const loc = resolveLocator(session.page, args, ctx)
        if (loc === undefined) return skipped('has an invalid target locator')
        handled.add('selector')
        handled.add('ref')
        session.pageUsed = true
        const lines: string[] = []
        if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
        if (settleMs !== undefined && settleMs > 0) {
          lines.push(`await ${session.page}.waitForTimeout(${settleMs})`)
        }
        lines.push(`await ${loc.expr}.screenshot(${buildOptionsLiteral(opts)})`)
        return finalizeTranslatedStep(step.tool, args, handled, lines, {
          partial: loc.isRef === true,
        })
      }

      if (typeof args['fullPage'] === 'boolean') {
        handled.add('fullPage')
        if (args['fullPage']) opts.push(['fullPage', 'true'])
      }
      if (args['clip'] !== undefined) {
        if (!isPlainRecord(args['clip'])) return skipped('has an invalid clip rectangle')
        const x = numberLiteralOf(args['clip']['x'])
        const y = numberLiteralOf(args['clip']['y'])
        const width = numberLiteralOf(args['clip']['width'])
        const height = numberLiteralOf(args['clip']['height'])
        if (
          x === undefined ||
          y === undefined ||
          width === undefined ||
          height === undefined ||
          width <= 0 ||
          height <= 0
        ) {
          return skipped('has an invalid clip rectangle')
        }
        handled.add('clip')
        opts.push(['clip', `{ x: ${x}, y: ${y}, width: ${width}, height: ${height} }`])
      }

      const lines: string[] = []
      let partial = false
      let targetPage = session.page
      if (args['windowId'] !== undefined) {
        handled.add('windowId')
        handled.add('windowTitle')
        handled.add('windowIndex')
        lines.push(
          `// TODO: electron_screenshot targeted windowId ${formatCommentValue(args['windowId'])}; select the target window from ${session.app}.windows() first`,
        )
        partial = true
      } else if (args['windowTitle'] !== undefined) {
        const titleExpr = stringExprOf(args['windowTitle'], ctx)
        if (titleExpr === undefined) return skipped('has an invalid windowTitle argument')
        handled.add('windowTitle')
        handled.add('windowIndex')
        ctx.nextTempVar += 1
        const n = ctx.nextTempVar
        const shotVar = `shotPage${n}`
        const loopVar = `win${n}`
        lines.push(
          `let ${shotVar}: typeof ${session.page} | undefined`,
          `for (const ${loopVar} of ${session.app}?.windows() ?? []) {`,
          `  if ((await ${loopVar}.title()) === ${titleExpr}) { ${shotVar} = ${loopVar}; break }`,
          `}`,
          `if (${shotVar} === undefined) throw new Error(${jsString('Expected Electron window with title: ')} + ${titleExpr})`,
        )
        targetPage = shotVar
      } else if (args['windowIndex'] !== undefined) {
        const index = nonNegativeIntOf(args['windowIndex'])
        if (index === undefined) return skipped('has an invalid windowIndex argument')
        handled.add('windowIndex')
        ctx.nextTempVar += 1
        const shotVar = `shotPage${ctx.nextTempVar}`
        lines.push(
          `const ${shotVar} = ${session.app}?.windows()[${index}]`,
          `if (${shotVar} === undefined) throw new Error(${jsString(`Expected Electron window at index ${index}`)})`,
        )
        targetPage = shotVar
      }

      session.pageUsed = true
      if (settleMs !== undefined && settleMs > 0) {
        lines.push(`await ${targetPage}.waitForTimeout(${settleMs})`)
      }
      lines.push(`await ${targetPage}.screenshot(${buildOptionsLiteral(opts)})`)
      return finalizeTranslatedStep(step.tool, args, handled, lines, { partial })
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
    const checkExpr =
      def.type === 'integer' ? `!Number.isInteger(${id})` : `!Number.isFinite(${id})`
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

interface PendingBodyEntry {
  readonly status: 'translated' | 'partial' | 'commented'
  readonly lines: readonly string[]
  readonly launchSession?: SessionVars
  readonly firstWindowTimeoutMs?: number
  readonly postLaunchLines?: readonly string[]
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
  const ctx: CodegenContext = {
    spec,
    explicitSessions: new Map(),
    allSessions: [],
    declaredParams,
    usedParams: new Set(),
    forcedSensitiveParams: new Set(),
    paramIds: new Map(),
    usedIdentifiers: new Set(['baseEnv']),
    paramEnvs: new Map(),
    usedEnvVars: new Set(),
    sensitiveEnvVars: new Map(),
    usesEnvHelper: false,
    lastLaunchedSession: undefined,
    usesExpect: false,
    usesElectron: false,
    nextTempVar: 0,
  }

  // Pre-allocate declared param names in deterministic sorted order so step order cannot swap env vars.
  for (const name of Object.keys(declaredParams).sort()) {
    resolveParamIdentifier(name, ctx)
    resolveParamEnvVar(name, ctx)
  }

  const entries: PendingBodyEntry[] = []
  const unsupportedSet = new Set<string>()

  for (const [index, step] of spec.steps.entries()) {
    const usedParamsSnapshot = new Set(ctx.usedParams)
    const forcedSensitiveSnapshot = new Set(ctx.forcedSensitiveParams)
    const paramIdsSnapshot = new Map(ctx.paramIds)
    const paramEnvsSnapshot = new Map(ctx.paramEnvs)
    const usedIdentifiersSnapshot = new Set(ctx.usedIdentifiers)
    const usedEnvVarsSnapshot = new Set(ctx.usedEnvVars)
    const sensitiveEnvVarsSnapshot = new Map(ctx.sensitiveEnvVars)
    const usesEnvHelperSnapshot = ctx.usesEnvHelper
    const usesExpectSnapshot = ctx.usesExpect
    const usesElectronSnapshot = ctx.usesElectron
    const nextTempVarSnapshot = ctx.nextTempVar

    const translated = translateStep(step, ctx)
    if (translated.kind === 'translated') {
      entries.push({
        status: translated.partial === true ? 'partial' : 'translated',
        lines: translated.lines,
        ...(translated.launchSession !== undefined
          ? { launchSession: translated.launchSession }
          : {}),
        ...(translated.firstWindowTimeoutMs !== undefined
          ? { firstWindowTimeoutMs: translated.firstWindowTimeoutMs }
          : {}),
        ...(translated.postLaunchLines !== undefined
          ? { postLaunchLines: translated.postLaunchLines }
          : {}),
      })
    } else {
      // Roll back every mutable context side effect from an ultimately skipped step.
      ctx.usedParams.clear()
      for (const name of usedParamsSnapshot) ctx.usedParams.add(name)
      ctx.forcedSensitiveParams.clear()
      for (const name of forcedSensitiveSnapshot) ctx.forcedSensitiveParams.add(name)
      ctx.paramIds.clear()
      for (const [k, v] of paramIdsSnapshot) ctx.paramIds.set(k, v)
      ctx.paramEnvs.clear()
      for (const [k, v] of paramEnvsSnapshot) ctx.paramEnvs.set(k, v)
      ctx.usedIdentifiers.clear()
      for (const name of usedIdentifiersSnapshot) ctx.usedIdentifiers.add(name)
      ctx.usedEnvVars.clear()
      for (const name of usedEnvVarsSnapshot) ctx.usedEnvVars.add(name)
      ctx.sensitiveEnvVars.clear()
      for (const [k, v] of sensitiveEnvVarsSnapshot) ctx.sensitiveEnvVars.set(k, v)
      ctx.usesEnvHelper = usesEnvHelperSnapshot
      ctx.usesExpect = usesExpectSnapshot
      ctx.usesElectron = usesElectronSnapshot
      ctx.nextTempVar = nextTempVarSnapshot

      unsupportedSet.add(step.tool)
      entries.push({
        status: 'commented',
        lines: includeSkippedComments
          ? [
              `// [stagewright] step ${index + 1} (${sanitizeComment(step.tool)}) ${sanitizeComment(translated.reason)}`,
            ]
          : [],
      })
    }
  }

  // Finalize `firstWindow(...)`, post-launch readiness waits, and mutually exclusive counts once
  // every step has settled `session.pageUsed`.
  const bodyLines: string[] = []
  let translatedSteps = 0
  let partialSteps = 0
  let commentedSteps = 0
  for (const entry of entries) {
    if (entry.status === 'translated') translatedSteps += 1
    else if (entry.status === 'partial') partialSteps += 1
    else commentedSteps += 1

    bodyLines.push(...entry.lines)
    if (entry.launchSession !== undefined && entry.launchSession.pageUsed) {
      const firstWindowArg =
        entry.firstWindowTimeoutMs !== undefined ? `{ timeout: ${entry.firstWindowTimeoutMs} }` : ''
      bodyLines.push(
        `${entry.launchSession.page} = await ${entry.launchSession.app}.firstWindow(${firstWindowArg})`,
      )
    }
    if (entry.postLaunchLines !== undefined) {
      bodyLines.push(...entry.postLaunchLines)
    }
  }

  const imports: string[] = []
  if (ctx.usesElectron || ctx.allSessions.length > 0) imports.push('_electron as electron')
  if (ctx.usesExpect) imports.push('expect')
  imports.push('test')

  const preambleLines: string[] = []
  if (ctx.usesEnvHelper) {
    preambleLines.push(
      'const baseEnv: Record<string, string> = Object.fromEntries(',
      '  Object.entries(process.env).filter(',
      '    (entry): entry is [string, string] => entry[1] !== undefined,',
      '  ),',
      ')',
    )
  }
  for (const name of [...ctx.usedParams].sort()) {
    preambleLines.push(...renderParamBinding(name, declaredParams[name], ctx))
  }
  for (const [envKey, id] of [...ctx.sensitiveEnvVars.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    preambleLines.push(`const ${id} = process.env[${jsString(envKey)}]`)
    preambleLines.push(
      `if (${id} === undefined) throw new Error(${jsString(`Missing required sensitive environment variable: ${envKey}`)})`,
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
