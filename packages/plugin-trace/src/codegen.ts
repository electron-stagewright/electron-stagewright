/**
 * Emit runnable `@playwright/test` Electron specifications from promoted replay specs or raw
 * trace call records.
 *
 * Every recorded string is serialized via JS-safe escaping, sensitive v2 parameters always resolve
 * from `process.env`, and unsupported or diagnostic-only tools are preserved as structured
 * comments rather than silently dropped.
 *
 * @module
 */

import type { TraceCallRecord } from './recorder.js'
import {
  promoteTrace,
  type PromoteTraceOptions,
  type ReplayParameter,
  type ReplaySpec,
  type ReplayStep,
} from './spec.js'

const PARAM_KEY = '$param'
const DEFAULT_TEST_NAME = 'recorded electron workflow'
const DEFAULT_IMPORT_FROM = '@playwright/test'
const VALID_MOUSE_BUTTONS = new Set(['left', 'right', 'middle'])
const VALID_WAIT_STATES = new Set(['attached', 'visible', 'hidden', 'detached'])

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
  /** Number of steps translated into Playwright statements. */
  readonly translatedSteps: number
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
  readonly paramIds: Map<string, string>
  readonly usedIdentifiers: Set<string>
  readonly paramEnvs: Map<string, string>
  readonly usedEnvVars: Set<string>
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

function stringExprOf(value: unknown, ctx: CodegenContext): string | undefined {
  const param = paramNameOf(value)
  if (param !== undefined) {
    ctx.usedParams.add(param)
    return `String(${resolveParamIdentifier(param, ctx)})`
  }
  if (typeof value === 'string') return jsString(value)
  return undefined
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
    if (typeof rawSelector === 'string' && rawSelector.length === 0) return undefined
    const selectorExpr = stringExprOf(rawSelector, ctx)
    if (selectorExpr !== undefined) {
      return { expr: `${pageVar}.locator(${selectorExpr})` }
    }
    return undefined
  }
  const ref = args[refKey]
  if (typeof ref === 'number' && Number.isInteger(ref) && ref > 0) {
    return {
      expr: `${pageVar}.locator(${jsString(`[data-stagewright-ref="${ref}"]`)})`,
      comment: `TODO: replace snapshot ref ${ref} with a stable locator (e.g. getByRole or getByTestId)`,
    }
  }
  return undefined
}

function escapeRegExpSource(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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
        if (typeof rawValue === 'string') {
          return [
            `${head}.toHaveURL(new RegExp(${jsString(escapeRegExpSource(rawValue))})${optArg})`,
          ]
        }
        return [
          `${head}.toHaveURL(new RegExp(${expr}.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'))${optArg})`,
        ]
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
        if (typeof rawValue === 'string') {
          return [
            `${head}.toHaveAttribute(${attrExpr}, new RegExp(${jsString(escapeRegExpSource(rawValue))})${optArg})`,
          ]
        }
        const expr = stringExprOf(rawValue, ctx)
        return expr === undefined
          ? undefined
          : [
              `${head}.toHaveAttribute(${attrExpr}, new RegExp(${expr}.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'))${optArg})`,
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
        if (typeof rawValue === 'string') {
          return [
            `${head}.toHaveValue(new RegExp(${jsString(escapeRegExpSource(rawValue))})${optArg})`,
          ]
        }
        const expr = stringExprOf(rawValue, ctx)
        return expr === undefined
          ? undefined
          : [
              `${head}.toHaveValue(new RegExp(${expr}.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'))${optArg})`,
            ]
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
  'checked',
  'focused',
  'editable',
  'attached',
  'selected',
])

function renderStateExpectations(
  locatorExpr: string,
  stateObj: Record<string, unknown>,
  timeoutMs: number | undefined,
): string[] | undefined {
  const entries = Object.entries(stateObj)
  if (entries.length === 0) return undefined
  const opt = timeoutMs !== undefined ? `{ timeout: ${timeoutMs} }` : ''
  const lines: string[] = []
  for (const [key, val] of entries) {
    if (!SUPPORTED_STATE_KEYS.has(key) || typeof val !== 'boolean') return undefined
    if (key === 'visible') {
      lines.push(`await expect(${locatorExpr}).${val ? 'toBeVisible' : 'toBeHidden'}(${opt})`)
    } else if (key === 'enabled') {
      lines.push(`await expect(${locatorExpr}).${val ? 'toBeEnabled' : 'toBeDisabled'}(${opt})`)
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
  return lines
}

function renderLaunchOptions(
  args: Record<string, unknown>,
  ctx: CodegenContext,
): string | undefined {
  const launchArgs: string[] = []
  if (args['main'] !== undefined) {
    const mainExpr = stringExprOf(args['main'], ctx)
    if (mainExpr === undefined) return undefined
    launchArgs.push(mainExpr)
  }
  if (args['args'] !== undefined) {
    if (!Array.isArray(args['args'])) return undefined
    for (const item of args['args']) {
      const expr = stringExprOf(item, ctx)
      if (expr === undefined) return undefined
      launchArgs.push(expr)
    }
  }
  const fields: Array<readonly [string, string]> = []
  if (launchArgs.length > 0) {
    fields.push(['args', `[${launchArgs.join(', ')}]`])
  }
  if (args['executablePath'] !== undefined) {
    const exeExpr = stringExprOf(args['executablePath'], ctx)
    if (exeExpr === undefined) return undefined
    fields.push(['executablePath', exeExpr])
  }
  if (args['cwd'] !== undefined) {
    const cwdExpr = stringExprOf(args['cwd'], ctx)
    if (cwdExpr === undefined) return undefined
    fields.push(['cwd', cwdExpr])
  }
  return buildOptionsLiteral(fields)
}

interface TranslatedStepResult {
  readonly lines: readonly string[]
  readonly launchSession?: SessionVars
}

function translateStep(step: ReplayStep, ctx: CodegenContext): TranslatedStepResult | undefined {
  // Expected-failure checkpoints cannot be emitted as plain Playwright actions without inverting them.
  if (step.expect.ok === false) return undefined

  const args = isPlainRecord(step.args) ? step.args : {}

  switch (step.tool) {
    case 'electron_launch': {
      const opts = renderLaunchOptions(args, ctx)
      if (opts === undefined) return undefined
      ctx.usesElectron = true
      const session = allocateSession(step.captureSession, ctx)
      const lines: string[] = []
      if (session.launched) {
        ctx.nextTempVar += 1
        const prevVar = `prevApp${ctx.nextTempVar}`
        lines.push(
          `if (${session.app} !== undefined) { const ${prevVar} = ${session.app}; ${session.app} = undefined; await ${prevVar}.close() }`,
        )
      }
      session.launched = true
      ctx.lastLaunchedSession = session
      const launchCall = opts.length > 0 ? `electron.launch(${opts})` : 'electron.launch({})'
      lines.push(`${session.app} = await ${launchCall}`)
      return { lines, launchSession: session }
    }

    case 'electron_stop': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      session.launched = false
      if (ctx.lastLaunchedSession === session) {
        ctx.lastLaunchedSession = undefined
      }
      ctx.nextTempVar += 1
      const prevVar = `closingApp${ctx.nextTempVar}`
      return {
        lines: [
          `if (${session.app} !== undefined) { const ${prevVar} = ${session.app}; ${session.app} = undefined; await ${prevVar}.close() }`,
        ],
      }
    }

    case 'electron_click': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return undefined
      const opts: Array<readonly [string, string]> = []
      if (args['button'] !== undefined) {
        if (typeof args['button'] !== 'string' || !VALID_MOUSE_BUTTONS.has(args['button'])) {
          return undefined
        }
        opts.push(['button', jsString(args['button'])])
      }
      if (args['clickCount'] !== undefined) {
        const count = numberLiteralOf(args['clickCount'])
        if (count === undefined || !Number.isInteger(count) || count < 1) return undefined
        opts.push(['clickCount', String(count)])
      }
      if (args['force'] === true) opts.push(['force', 'true'])
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return undefined
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(`await ${loc.expr}.click(${buildOptionsLiteral(opts)})`)
      return { lines }
    }

    case 'electron_hover': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return undefined
      const opts: Array<readonly [string, string]> = []
      if (args['force'] === true) opts.push(['force', 'true'])
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return undefined
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(`await ${loc.expr}.hover(${buildOptionsLiteral(opts)})`)
      return { lines }
    }

    case 'electron_drag': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const src = resolveLocator(session.page, args, ctx, 'selector', 'ref')
      const dst = resolveLocator(session.page, args, ctx, 'targetSelector', 'targetRef')
      if (src === undefined || dst === undefined) return undefined
      const opts: Array<readonly [string, string]> = []
      if (args['force'] === true) opts.push(['force', 'true'])
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return undefined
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
      return { lines }
    }

    case 'electron_type': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      const textExpr = stringExprOf(args['text'], ctx)
      if (loc === undefined || textExpr === undefined) return undefined
      const opts: Array<readonly [string, string]> = []
      if (args['force'] === true) opts.push(['force', 'true'])
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return undefined
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const optsLiteral = buildOptionsLiteral(opts)
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(
        `await ${loc.expr}.fill(${textExpr}${optsLiteral.length > 0 ? `, ${optsLiteral}` : ''})`,
      )
      return { lines }
    }

    case 'electron_keyboard_type': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const textExpr = stringExprOf(args['text'], ctx)
      if (textExpr === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      session.pageUsed = true
      const lines: string[] = []
      if (loc !== undefined) {
        if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
        lines.push(`await ${loc.expr}.click()`)
      }
      lines.push(`await ${session.page}.keyboard.type(${textExpr})`)
      return { lines }
    }

    case 'electron_type_into_editor': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      const textExpr = stringExprOf(args['text'], ctx)
      if (loc === undefined || textExpr === undefined) return undefined
      session.pageUsed = true
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(`await ${loc.expr}.click()`)
      if (args['replace'] === true) {
        lines.push(
          `await ${session.page}.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')`,
        )
        lines.push(`await ${session.page}.keyboard.press('Backspace')`)
        if (args['text'] === '') {
          return { lines }
        }
      }
      lines.push(`await ${session.page}.keyboard.type(${textExpr})`)
      return { lines }
    }

    case 'electron_key': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      const lines: string[] = []
      if (loc !== undefined) {
        if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
        lines.push(`await ${loc.expr}.focus()`)
      }
      const single = stringExprOf(args['key'], ctx)
      if (single !== undefined) {
        session.pageUsed = true
        lines.push(`await ${session.page}.keyboard.press(${single})`)
        return { lines }
      }
      if (Array.isArray(args['keys']) && args['keys'].length > 0) {
        for (const item of args['keys']) {
          const keyExpr = stringExprOf(item, ctx)
          if (keyExpr === undefined) return undefined
          lines.push(`await ${session.page}.keyboard.press(${keyExpr})`)
        }
        session.pageUsed = true
        return { lines }
      }
      return undefined
    }

    case 'electron_check': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return undefined
      if (args['checked'] !== undefined && typeof args['checked'] !== 'boolean') return undefined
      const checked = args['checked'] ?? true
      const opts: Array<readonly [string, string]> = []
      if (args['force'] === true) opts.push(['force', 'true'])
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return undefined
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const optsLiteral = buildOptionsLiteral(opts)
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(
        `await ${loc.expr}.setChecked(${checked}${optsLiteral.length > 0 ? `, ${optsLiteral}` : ''})`,
      )
      return { lines }
    }

    case 'electron_select_option': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined || !Array.isArray(args['values'])) return undefined
      const valuesExpr = stringArrayExprOf(args['values'], ctx)
      if (valuesExpr === undefined) return undefined
      const opts: Array<readonly [string, string]> = []
      if (args['force'] === true) opts.push(['force', 'true'])
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return undefined
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const optsLiteral = buildOptionsLiteral(opts)
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(
        `await ${loc.expr}.selectOption(${valuesExpr}${optsLiteral.length > 0 ? `, ${optsLiteral}` : ''})`,
      )
      return { lines }
    }

    case 'electron_set_files': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined || !Array.isArray(args['paths'])) return undefined
      const pathsExpr = stringArrayExprOf(args['paths'], ctx)
      if (pathsExpr === undefined) return undefined
      session.pageUsed = true
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(`await ${loc.expr}.setInputFiles(${pathsExpr})`)
      return { lines }
    }

    case 'electron_scroll': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      if (args['deltaX'] !== undefined && numberLiteralOf(args['deltaX']) === undefined) {
        return undefined
      }
      if (args['deltaY'] !== undefined && numberLiteralOf(args['deltaY']) === undefined) {
        return undefined
      }
      const loc = resolveLocator(session.page, args, ctx)
      const deltaX = numberLiteralOf(args['deltaX']) ?? 0
      const deltaY = numberLiteralOf(args['deltaY']) ?? 0
      if (loc === undefined && deltaX === 0 && deltaY === 0) return undefined
      session.pageUsed = true
      const lines: string[] = []
      if (loc !== undefined) {
        if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
        lines.push(`await ${loc.expr}.scrollIntoViewIfNeeded()`)
      }
      if (deltaX !== 0 || deltaY !== 0) {
        if (loc !== undefined) lines.push(`await ${loc.expr}.hover()`)
        lines.push(`await ${session.page}.mouse.wheel(${deltaX}, ${deltaY})`)
      }
      return { lines }
    }

    case 'electron_reload': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      session.pageUsed = true
      return { lines: [`await ${session.page}.reload()`] }
    }

    case 'electron_set_window_size': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const width = numberLiteralOf(args['width'])
      const height = numberLiteralOf(args['height'])
      if (width === undefined || height === undefined || width <= 0 || height <= 0) return undefined
      session.pageUsed = true
      return {
        lines: [
          '// Note: setViewportSize resizes the renderer viewport rather than the native BrowserWindow frame.',
          `await ${session.page}.setViewportSize({ width: ${width}, height: ${height} })`,
        ],
      }
    }

    case 'electron_switch_window': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const index = nonNegativeIntOf(args['index'])
      if (index === undefined) return undefined
      session.pageUsed = true
      ctx.nextTempVar += 1
      const winVar = `targetWindow${ctx.nextTempVar}`
      return {
        lines: [
          `const ${winVar} = ${session.app}?.windows()[${index}]`,
          `if (${winVar} === undefined) throw new Error(${jsString(`Expected Electron window at index ${index}`)})`,
          `${session.page} = ${winVar}`,
        ],
      }
    }

    case 'electron_wait': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const ms = nonNegativeIntOf(args['ms']) ?? nonNegativeIntOf(args['durationMs'])
      if (ms === undefined) return undefined
      session.pageUsed = true
      return { lines: [`await ${session.page}.waitForTimeout(${ms})`] }
    }

    case 'electron_wait_for_selector': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return undefined
      const opts: Array<readonly [string, string]> = []
      if (args['state'] !== undefined) {
        if (typeof args['state'] !== 'string' || !VALID_WAIT_STATES.has(args['state'])) {
          return undefined
        }
        opts.push(['state', jsString(args['state'])])
      }
      if (args['timeoutMs'] !== undefined) {
        const timeout = nonNegativeIntOf(args['timeoutMs'])
        if (timeout === undefined) return undefined
        opts.push(['timeout', String(timeout)])
      }
      session.pageUsed = true
      const lines: string[] = []
      if (loc.comment !== undefined) lines.push(`// ${sanitizeComment(loc.comment)}`)
      lines.push(`await ${loc.expr}.waitFor(${buildOptionsLiteral(opts)})`)
      return { lines }
    }

    case 'electron_wait_for_state':
    case 'electron_expect_state': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      const stateObj = isPlainRecord(args['state']) ? args['state'] : undefined
      if (loc === undefined || stateObj === undefined) return undefined
      if (args['timeoutMs'] !== undefined && nonNegativeIntOf(args['timeoutMs']) === undefined) {
        return undefined
      }
      const stateLines = renderStateExpectations(
        loc.expr,
        stateObj,
        nonNegativeIntOf(args['timeoutMs']),
      )
      if (stateLines === undefined || stateLines.length === 0) return undefined
      session.pageUsed = true
      ctx.usesExpect = true
      return {
        lines: [
          ...(loc.comment !== undefined ? [`// ${sanitizeComment(loc.comment)}`] : []),
          ...stateLines,
        ],
      }
    }

    case 'electron_expect_text': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return undefined
      const kind = args['attribute'] !== undefined ? 'attribute' : 'text'
      const rendered = renderStringExpectation(loc.expr, kind, args, ctx)
      if (rendered === undefined) return undefined
      session.pageUsed = true
      ctx.usesExpect = true
      return {
        lines: [
          ...(loc.comment !== undefined ? [`// ${sanitizeComment(loc.comment)}`] : []),
          ...rendered,
        ],
      }
    }

    case 'electron_expect_value': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const loc = resolveLocator(session.page, args, ctx)
      if (loc === undefined) return undefined
      const rendered = renderStringExpectation(loc.expr, 'value', args, ctx)
      if (rendered === undefined) return undefined
      session.pageUsed = true
      ctx.usesExpect = true
      return {
        lines: [
          ...(loc.comment !== undefined ? [`// ${sanitizeComment(loc.comment)}`] : []),
          ...rendered,
        ],
      }
    }

    case 'electron_expect_url': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const rendered = renderStringExpectation(session.page, 'url', args, ctx)
      if (rendered === undefined) return undefined
      session.pageUsed = true
      ctx.usesExpect = true
      return { lines: rendered }
    }

    case 'electron_expect_count': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const rawSelector = args['selector']
      if (typeof rawSelector === 'string' && rawSelector.length === 0) return undefined
      const selectorExpr = stringExprOf(rawSelector, ctx)
      if (selectorExpr === undefined) return undefined
      if (args['timeoutMs'] !== undefined && nonNegativeIntOf(args['timeoutMs']) === undefined) {
        return undefined
      }
      const timeout = nonNegativeIntOf(args['timeoutMs'])
      const optArg = timeout !== undefined ? `, { timeout: ${timeout} }` : ''
      const locExpr = `${session.page}.locator(${selectorExpr})`
      if (args['equals'] !== undefined) {
        const equals = nonNegativeIntOf(args['equals'])
        if (equals === undefined) return undefined
        session.pageUsed = true
        ctx.usesExpect = true
        return { lines: [`await expect(${locExpr}).toHaveCount(${equals}${optArg})`] }
      }
      if (args['min'] !== undefined && nonNegativeIntOf(args['min']) === undefined) return undefined
      if (args['max'] !== undefined && nonNegativeIntOf(args['max']) === undefined) return undefined
      const min = nonNegativeIntOf(args['min'])
      const max = nonNegativeIntOf(args['max'])
      if (min === undefined && max === undefined) return undefined
      session.pageUsed = true
      ctx.usesExpect = true
      if (min !== undefined && max !== undefined) {
        return {
          lines: [
            `await expect.poll(async () => { const c = await ${locExpr}.count(); return c >= ${min} && c <= ${max} }${optArg}).toBe(true)`,
          ],
        }
      }
      if (min !== undefined) {
        return {
          lines: [
            `await expect.poll(() => ${locExpr}.count()${optArg}).toBeGreaterThanOrEqual(${min})`,
          ],
        }
      }
      return {
        lines: [`await expect.poll(() => ${locExpr}.count()${optArg}).toBeLessThanOrEqual(${max})`],
      }
    }

    case 'electron_screenshot': {
      const session = resolveLaunchedSession(args, ctx)
      if (session === undefined) return undefined
      const opts: Array<readonly [string, string]> = []
      if (args['path'] !== undefined) {
        const pathExpr = stringExprOf(args['path'], ctx)
        if (pathExpr === undefined) return undefined
        opts.push(['path', pathExpr])
      }
      if (args['fullPage'] === true) opts.push(['fullPage', 'true'])
      session.pageUsed = true
      return { lines: [`await ${session.page}.screenshot(${buildOptionsLiteral(opts)})`] }
    }

    default:
      return undefined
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
  const isSensitive = def?.sensitive === true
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
  readonly lines: readonly string[]
  readonly launchSession?: SessionVars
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
    paramIds: new Map(),
    usedIdentifiers: new Set(),
    paramEnvs: new Map(),
    usedEnvVars: new Set(),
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
  let translatedSteps = 0
  let commentedSteps = 0
  const unsupportedSet = new Set<string>()

  for (const [index, step] of spec.steps.entries()) {
    const usedParamsSnapshot = new Set(ctx.usedParams)
    const translated = translateStep(step, ctx)
    if (translated !== undefined) {
      translatedSteps += 1
      entries.push(translated)
    } else {
      // Roll back any param references added while inspecting an ultimately skipped step.
      ctx.usedParams.clear()
      for (const name of usedParamsSnapshot) ctx.usedParams.add(name)
      commentedSteps += 1
      unsupportedSet.add(step.tool)
      if (includeSkippedComments) {
        const reason =
          step.expect.ok === false
            ? 'expected failure checkpoint; assert manually'
            : 'has no direct Playwright equivalent'
        entries.push({
          lines: [`// [stagewright] step ${index + 1} (${sanitizeComment(step.tool)}) ${reason}`],
        })
      }
    }
  }

  // Emit `page = await app.firstWindow()` only for sessions whose page is actually referenced.
  const bodyLines: string[] = []
  for (const entry of entries) {
    bodyLines.push(...entry.lines)
    if (entry.launchSession !== undefined && entry.launchSession.pageUsed) {
      bodyLines.push(`${entry.launchSession.page} = await ${entry.launchSession.app}.firstWindow()`)
    }
  }

  const imports: string[] = []
  if (ctx.usesElectron || ctx.allSessions.length > 0) imports.push('_electron as electron')
  if (ctx.usesExpect) imports.push('expect')
  imports.push('test')

  const paramLines: string[] = []
  for (const name of [...ctx.usedParams].sort()) {
    paramLines.push(...renderParamBinding(name, declaredParams[name], ctx))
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
  for (const line of paramLines) out.push(`  ${line}`)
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
