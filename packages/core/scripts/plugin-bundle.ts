/**
 * Generator and drift/tool-name validator for Stagewright's MCP resources, plugin manifest
 * (`.claude-plugin/plugin.json`), marketplace catalog (`.claude-plugin/marketplace.json`), and
 * bundled Agent Skills (`skills/<name>/SKILL.md`).
 *
 * Tracked public guides under `docs/guides/`, `packages/core/package.json`, `init.ts` pins, and
 * the live dispatcher manifest are the single source of truth — nothing here duplicates tool names
 * or package versions by hand.
 *
 * @module
 */

import type { Dirent } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { format } from 'vite-plus/fmt'

import { fmtOptions } from '../../../vite.config.js'
import { DEFAULT_ELECTRON_PIN, DEFAULT_PLAYWRIGHT_PIN } from '../src/init.js'
import { NOOP_LOGGER } from '../src/server/logger.js'
import { createServer } from '../src/server/server.js'
import { DEFAULT_TOOL_PROFILE, type ToolProfile } from '../src/tools/profiles.js'
import a11yPlugin from '../../plugin-a11y/src/index.js'
import budgetPlugin from '../../plugin-budget/src/index.js'
import clockPlugin from '../../plugin-clock/src/index.js'
import ipcPlugin from '../../plugin-ipc/src/index.js'
import nativeUiPlugin from '../../plugin-native-ui/src/index.js'
import networkPlugin from '../../plugin-network/src/index.js'
import productionPlugin from '../../plugin-production/src/index.js'
import storagePlugin from '../../plugin-storage/src/index.js'
import tracePlugin from '../../plugin-trace/src/index.js'
import visualPlugin from '../../plugin-visual/src/index.js'
import webmcpPlugin from '../../plugin-webmcp/src/index.js'

const FIRST_PARTY_PLUGINS = [
  a11yPlugin,
  budgetPlugin,
  clockPlugin,
  ipcPlugin,
  nativeUiPlugin,
  networkPlugin,
  productionPlugin,
  storagePlugin,
  tracePlugin,
  visualPlugin,
  webmcpPlugin,
] as const

/** Canonical MCP in-band resource documents compiled into `packages/core/dist/`. */
export const AGENT_RESOURCE_DOCUMENTS = [
  {
    uri: 'stagewright://docs/quickstart',
    name: 'quickstart',
    title: 'Electron Stagewright quickstart',
    description: 'Start an Electron app session and drive its UI safely.',
    source: 'docs/guides/getting-started.md',
  },
  {
    uri: 'stagewright://docs/concepts',
    name: 'concepts',
    title: 'Electron Stagewright concepts',
    description: 'Agent-native concepts: sessions, snapshots, refs, errors, and plugins.',
    source: 'docs/guides/concepts.md',
  },
  {
    uri: 'stagewright://docs/verify-desktop-change',
    name: 'verify-desktop-change',
    title: 'Verify a desktop change',
    description: 'The call sequence that checks a UI change: launch, act, assert, capture, stop.',
    source: 'docs/guides/verify-desktop-change.md',
  },
  {
    uri: 'stagewright://docs/security',
    name: 'security',
    title: 'Electron Stagewright security model',
    description: 'Trust boundaries, eval opt-in, and safe operating guidance.',
    source: 'docs/guides/security-model.md',
  },
] as const

export interface PluginSkillSpec {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly source: string
  readonly marker: 'stagewright-resource' | 'stagewright-skill'
  readonly preamble?: string
}

/** Bundled Agent Skills generated from the tracked guides into `skills/<name>/SKILL.md`. */
export const PLUGIN_SKILL_SPECS: readonly PluginSkillSpec[] = [
  {
    name: 'assert-ui-state',
    title: 'Assert UI state in Electron',
    description:
      'Verify Electron UI state with ref-first targeting, single-call electron_expect_* assertions, snapshot diffs, and structured error recovery. Use when checking rendered text, form values, visibility, counts, or URLs after UI actions.',
    source: 'docs/guides/assert-ui-state.md',
    marker: 'stagewright-skill',
  },
  {
    name: 'capture-diagnostics',
    title: 'Capture Electron diagnostics',
    description:
      'Gather bounded debugging evidence from an Electron session: fresh screenshots, filtered console logs, native dialog records, and optional network, trace, or packaged-build validation. Use when investigating failures or attaching evidence to a report.',
    source: 'docs/guides/capture-diagnostics.md',
    marker: 'stagewright-skill',
  },
  {
    name: 'doctor',
    title: 'Diagnose Electron Stagewright setup',
    description:
      'Run standalone and in-session Stagewright environment preflight checks (Node, Playwright, Electron binary, Linux display, app-root runtime alignment) and apply deterministic fixes. Use when the MCP server fails to start, launch fails, or runtime checks warn.',
    source: 'docs/guides/connect-your-mcp-client.md',
    marker: 'stagewright-skill',
  },
  {
    name: 'verify-desktop-change',
    title: 'Verify a desktop change',
    description:
      'Run the recommended end-to-end Electron UI verification flow: launch a clean session, clear first-run screens, act, inspect snapshot diffs, assert with electron_expect_*, check console errors, capture screenshot evidence, and stop cleanly. Use after modifying desktop UI.',
    source: 'docs/guides/verify-desktop-change.md',
    marker: 'stagewright-resource',
    preamble: [
      `Default \`--tool-profile ${DEFAULT_TOOL_PROFILE}\` covers launch, snapshot, find, waits (\`electron_wait_for_selector\` / \`electron_wait_for_state\`), click, type, assertions, console logs, dialog handler, screenshot, and stop.`,
      'For page reload (`electron_reload`), settings seeding (`storage_kv`), window resize, keyboard typing, file dialogs, or native menus, start the server with `--tool-profile testing --plugin storage --plugin native-ui` (and optional `--plugin trace` for `trace_start` / `trace_stop` / `trace_view`).',
    ].join(' '),
  },
] as const

export const GENERATED_DOCUMENTS_REL_PATH = 'packages/core/src/resources/generated-documents.ts'
export const PLUGIN_MANIFEST_REL_PATH = '.claude-plugin/plugin.json'
export const PLUGIN_MARKETPLACE_REL_PATH = '.claude-plugin/marketplace.json'
export const PLUGIN_NAME = 'electron-stagewright'
export const PLUGIN_MARKETPLACE_NAME = PLUGIN_NAME
export const PLUGIN_MARKETPLACE_SCHEMA_URL =
  'https://anthropic.com/claude-code/marketplace.schema.json'
export const PLUGIN_MARKETPLACE_CATEGORY = 'testing'
export const PLUGIN_SERVER_NAME = 'electron-stagewright'
export const PLUGIN_REPOSITORY_URL = 'https://github.com/electron-stagewright/electron-stagewright'
export const PLUGIN_KEYWORDS = [
  'electron',
  'mcp',
  'playwright',
  'testing',
  'automation',
  'desktop-testing',
  'stagewright',
] as const

/** Environment overrides that keep npm/npx output off the MCP JSON-RPC stdout stream. */
export const PLUGIN_MCP_SERVER_ENV: Readonly<Record<string, string>> = {
  npm_config_loglevel: 'silent',
  npm_config_foreground_scripts: 'false',
}

const MAX_SKILL_NAME_LENGTH = 64
const MAX_SKILL_DESCRIPTION_LENGTH = 1024
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const HTML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

const TOOL_NAMESPACES = ['electron', ...FIRST_PARTY_PLUGINS.map((plugin) => plugin.name)] as const
const TOOL_NAMESPACE_ALT = TOOL_NAMESPACES.map(escapeRegExp).join('|')

/**
 * Namespaced Stagewright tool mentions derived from core (`electron`) plus every first-party
 * plugin. Supports exact names, explicit `*` wildcard prefixes (`electron_*`, `electron_expect_*`,
 * `electron_expect_text*`), MCP-qualified names (`mcp__electron-stagewright__electron_click`), and
 * markdown emphasis (`_electron_click_`) without swallowing closing italic underscores.
 */
const TOOL_MENTION_PATTERN = new RegExp(
  `(?:(?<=(?:^|[\\s([{"'\`])_)(?<italic>(?:${TOOL_NAMESPACE_ALT})_(?:[a-z][a-z0-9_]*\\*|[a-z][a-z0-9_]*[a-z0-9]|[a-z]|\\*))(?=_))|(?:(?<![a-z0-9_])|(?<=__))(?<plain>(?:${TOOL_NAMESPACE_ALT})_(?:[a-z][a-z0-9_]*\\*?|\\*))`,
  'g',
)

export interface SkillFrontmatter {
  readonly name: string
  readonly description: string
  readonly body: string
}

export interface SkillValidationResult {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly toolMentions: readonly string[]
}

export interface PluginManifestInput {
  readonly version: string
  readonly description: string
  readonly homepage: string
  readonly license: string
  readonly author: { readonly name: string; readonly email?: string }
  readonly playwrightPin: string
  readonly electronPin: string
  readonly defaultProfile: ToolProfile
  readonly skillNames: readonly string[]
}

export interface PluginManifestValidationResult {
  readonly ok: boolean
  readonly errors: readonly string[]
}

export interface MarketplaceManifestInput {
  readonly version: string
  readonly description: string
  readonly homepage: string
  readonly license: string
  readonly author: { readonly name: string; readonly email?: string }
}

export interface MarketplaceManifestValidationResult {
  readonly ok: boolean
  readonly errors: readonly string[]
}

export interface RenderedArtifact {
  readonly relPath: string
  readonly content: string
}

export interface AgentArtifactsCheckResult {
  readonly ok: boolean
  readonly errors: readonly string[]
}

function normaliseNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function errorCode(err: unknown): string | undefined {
  if (err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code
  }
  return undefined
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Extract the single non-empty marked section (`<!-- <marker>:begin --> ... <!-- <marker>:end -->`). */
export function extractMarkedSection(
  source: string,
  text: string,
  marker: 'stagewright-resource' | 'stagewright-skill',
): string {
  const startMarker = `<!-- ${marker}:begin -->`
  const endMarker = `<!-- ${marker}:end -->`
  const start = text.indexOf(startMarker)
  if (start === -1) {
    throw new Error(`${source} must contain one ${startMarker} … ${endMarker} section.`)
  }
  if (text.indexOf(startMarker, start + startMarker.length) !== -1) {
    throw new Error(`${source} must contain only one ${startMarker} section.`)
  }
  const end = text.indexOf(endMarker, start + startMarker.length)
  if (end === -1) {
    throw new Error(`${source} must contain one ${startMarker} … ${endMarker} section.`)
  }
  if (text.indexOf(endMarker, end + endMarker.length) !== -1) {
    throw new Error(`${source} must contain only one ${endMarker} section.`)
  }
  const body = text.slice(start + startMarker.length, end).trim()
  if (body.length === 0) {
    throw new Error(`${source} marked section ${startMarker} … ${endMarker} must not be empty.`)
  }
  return `${body}\n`
}

/** Response-envelope fields that share a plugin namespace prefix but are not tool names. */
const NON_TOOL_MENTIONS = new Set(['webmcp_available'])

/** Extract every Stagewright tool mention (or `*` wildcard prefix) in order of first appearance. */
export function extractToolMentions(markdown: string): readonly string[] {
  const stripped = normaliseNewlines(markdown).replace(HTML_COMMENT_PATTERN, '')
  const mentions = new Set<string>()
  for (const match of stripped.matchAll(TOOL_MENTION_PATTERN)) {
    const value = match.groups?.['italic'] ?? match.groups?.['plain']
    if (value !== undefined && !NON_TOOL_MENTIONS.has(value)) mentions.add(value)
  }
  return [...mentions]
}

function parseQuotedYamlScalar(
  raw: string,
  key: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      return { ok: false, error: `Unterminated double-quoted YAML scalar for "${key}".` }
    }
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'string') return { ok: true, value: parsed }
    } catch {
      return { ok: false, error: `Invalid double-quoted YAML scalar for "${key}".` }
    }
  }
  if (trimmed.startsWith("'")) {
    if (trimmed.length < 2 || !trimmed.endsWith("'")) {
      return { ok: false, error: `Unterminated single-quoted YAML scalar for "${key}".` }
    }
    const inner = trimmed.slice(1, -1)
    if (/(?:^|[^'])'(?:[^']|$)/.test(inner.replace(/''/g, ''))) {
      return { ok: false, error: `Unescaped single quote in YAML scalar for "${key}".` }
    }
    return { ok: true, value: inner.replace(/''/g, "'") }
  }
  return { ok: false, error: `Expected quoted YAML scalar for "${key}".` }
}

function parsePlainYamlScalar(
  raw: string,
  key: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim()
  if (
    /^[[{&*!%@`>|]/.test(trimmed) ||
    trimmed.startsWith('- ') ||
    trimmed.startsWith('? ') ||
    trimmed === '-' ||
    trimmed === '?'
  ) {
    return { ok: false, error: `YAML frontmatter field "${key}" must be a plain or quoted string.` }
  }
  if (/:(?:\s|$)/.test(trimmed) || /\s#/.test(trimmed)) {
    return {
      ok: false,
      error: `YAML frontmatter plain scalar for "${key}" contains unquoted ": " or " #"; quote the value.`,
    }
  }
  return { ok: true, value: trimmed }
}

function parseBlockYamlScalar(
  indicator: string,
  continuations: readonly string[],
  key: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const style = indicator[0]
  const chomp = indicator[1]
  const nonEmptyLines = continuations.filter((line) => line.trim() !== '')
  if (nonEmptyLines.length === 0) {
    return {
      ok: false,
      error: `YAML frontmatter block scalar for "${key}" must have an indented body.`,
    }
  }
  let minIndent = Number.POSITIVE_INFINITY
  for (const line of nonEmptyLines) {
    const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0
    if (indent < minIndent) minIndent = indent
  }
  if (minIndent === 0 || !Number.isFinite(minIndent)) {
    return {
      ok: false,
      error: `YAML frontmatter block scalar for "${key}" must have an indented body.`,
    }
  }

  const dedented = continuations.map((line) =>
    line.trim() === '' ? '' : line.slice(Math.min(minIndent, line.length)),
  )
  while (dedented.length > 0 && dedented[dedented.length - 1] === '' && chomp !== '+') {
    dedented.pop()
  }

  let value: string
  if (style === '|') {
    value = dedented.join('\n')
  } else {
    // Folded scalar (`>`): join single line breaks with spaces, preserve blank-line paragraphs.
    const paragraphs: string[] = []
    let current: string[] = []
    for (const line of dedented) {
      if (line === '') {
        if (current.length > 0) {
          paragraphs.push(current.join(' '))
          current = []
        } else {
          paragraphs.push('')
        }
      } else {
        current.push(line)
      }
    }
    if (current.length > 0) paragraphs.push(current.join(' '))
    value = paragraphs.join('\n\n')
  }

  return { ok: true, value: value.trim() }
}

function findFrontmatterClose(normalised: string): number {
  let searchFrom = 3
  while (searchFrom < normalised.length) {
    const idx = normalised.indexOf('\n---', searchFrom)
    if (idx === -1) return -1
    const after = idx + 4
    if (after === normalised.length || normalised[after] === '\n') {
      return idx
    }
    searchFrom = after
  }
  return -1
}

/** Parse YAML frontmatter (`name`, `description`) and body from a `SKILL.md` file. */
export function parseSkillFrontmatter(
  markdown: string,
):
  | { readonly ok: true; readonly frontmatter: SkillFrontmatter }
  | { readonly ok: false; readonly error: string } {
  const normalised = normaliseNewlines(markdown)
  if (!normalised.startsWith('---\n')) {
    return { ok: false, error: 'Missing opening YAML frontmatter delimiter (`---`).' }
  }
  const endIdx = findFrontmatterClose(normalised)
  if (endIdx === -1) {
    return { ok: false, error: 'Missing closing YAML frontmatter delimiter (`---`).' }
  }
  const header = endIdx === 3 ? '' : normalised.slice(4, endIdx)
  const body = normalised
    .slice(endIdx + 4)
    .replace(/^\n/, '')
    .trim()
  const fields = new Map<string, string>()

  const headerLines = header === '' ? [] : header.split('\n')
  for (let i = 0; i < headerLines.length; i += 1) {
    const rawLine = headerLines[i] ?? ''
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (/^[ \t]/.test(rawLine)) {
      return { ok: false, error: `Invalid YAML frontmatter line: ${rawLine}` }
    }
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:(?:\s*(.*))?$/.exec(rawLine)
    if (keyMatch?.[1] === undefined) {
      return { ok: false, error: `Invalid YAML frontmatter line: ${rawLine}` }
    }
    const key = keyMatch[1]
    const rest = (keyMatch[2] ?? '').trim()

    const continuations: string[] = []
    while (i + 1 < headerLines.length) {
      const nextLine = headerLines[i + 1] ?? ''
      if (nextLine.trim() === '' || /^[ \t]+/.test(nextLine)) {
        continuations.push(nextLine)
        i += 1
      } else {
        break
      }
    }

    if (/^[>|][-+]?$/.test(rest)) {
      const block = parseBlockYamlScalar(rest, continuations, key)
      if (!block.ok) return block
      fields.set(key, block.value)
      continue
    }

    const activeContinuations = continuations
      .map((line) => line.trim())
      .filter((line) => line !== '')
    const combined =
      rest === ''
        ? activeContinuations.join(' ')
        : activeContinuations.length > 0
          ? `${rest} ${activeContinuations.join(' ')}`
          : rest

    if (combined === '') {
      fields.set(key, '')
      continue
    }

    if (
      rest === '' &&
      activeContinuations.length > 0 &&
      (activeContinuations[0]?.startsWith('- ') === true ||
        /^[A-Za-z0-9_-]+\s*:/.test(activeContinuations[0] ?? ''))
    ) {
      return { ok: false, error: `YAML frontmatter field "${key}" must be a string scalar.` }
    }

    const parsedScalar =
      combined.startsWith('"') || combined.startsWith("'")
        ? parseQuotedYamlScalar(combined, key)
        : parsePlainYamlScalar(combined, key)
    if (!parsedScalar.ok) return parsedScalar
    fields.set(key, parsedScalar.value)
  }

  const name = fields.get('name') ?? ''
  const description = fields.get('description') ?? ''
  if (name === '') return { ok: false, error: 'YAML frontmatter must declare a non-empty `name`.' }
  if (name.length > MAX_SKILL_NAME_LENGTH) {
    return {
      ok: false,
      error: `Skill name "${name}" exceeds the ${MAX_SKILL_NAME_LENGTH}-character limit.`,
    }
  }
  if (!SKILL_NAME_PATTERN.test(name)) {
    return { ok: false, error: `Skill name "${name}" must be lowercase kebab-case.` }
  }
  if (description === '') {
    return { ok: false, error: 'YAML frontmatter must declare a non-empty `description`.' }
  }
  if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    return {
      ok: false,
      error: `Skill description exceeds the ${MAX_SKILL_DESCRIPTION_LENGTH}-character limit.`,
    }
  }
  return { ok: true, frontmatter: { name, description, body } }
}

/** Validate every cited Stagewright tool name (or `*` wildcard prefix) in a markdown document. */
export function validateToolMentions(
  label: string,
  markdown: string,
  knownToolNames: ReadonlySet<string>,
  opts: { readonly requireAtLeastOne?: boolean } = {},
): { readonly errors: readonly string[]; readonly toolMentions: readonly string[] } {
  const errors: string[] = []
  const toolMentions = extractToolMentions(markdown)
  if (opts.requireAtLeastOne === true && toolMentions.length === 0) {
    errors.push(`${label}: skill must reference at least one registered Stagewright tool.`)
  }
  for (const mention of toolMentions) {
    const isWildcardPrefix = mention.endsWith('*')
    const prefix = isWildcardPrefix ? mention.slice(0, -1) : mention
    const resolves = isWildcardPrefix
      ? [...knownToolNames].some((name) => name.startsWith(prefix))
      : knownToolNames.has(mention)
    if (!resolves) {
      errors.push(
        `${label}: cites unknown tool "${mention}" not present in the registered manifest.`,
      )
    }
  }
  return { errors, toolMentions }
}

/**
 * Validate one `SKILL.md` document's frontmatter, body, and every cited Stagewright tool name
 * against the live registered tool set.
 */
export function validateSkillContent(
  expectedSkillName: string,
  markdown: string,
  knownToolNames: ReadonlySet<string>,
): SkillValidationResult {
  const errors: string[] = []
  const parsed = parseSkillFrontmatter(markdown)
  if (!parsed.ok) {
    errors.push(`${expectedSkillName}: ${parsed.error}`)
  } else {
    if (parsed.frontmatter.name !== expectedSkillName) {
      errors.push(
        `${expectedSkillName}: frontmatter name "${parsed.frontmatter.name}" does not match directory name "${expectedSkillName}".`,
      )
    }
    if (parsed.frontmatter.body.length === 0) {
      errors.push(`${expectedSkillName}: skill body must not be empty.`)
    }
  }

  const mentionsResult = validateToolMentions(expectedSkillName, markdown, knownToolNames, {
    requireAtLeastOne: true,
  })
  errors.push(...mentionsResult.errors)

  return { ok: errors.length === 0, errors, toolMentions: mentionsResult.toolMentions }
}

/**
 * Collect every registered core tool (including eval-gated and `electron_plugins`) and every
 * first-party plugin tool directly from a single live server manifest.
 */
export async function collectLiveToolNames(): Promise<ReadonlySet<string>> {
  const known = new Set<string>()
  const server = await createServer({
    toolProfile: 'full',
    allowEval: true,
    logger: NOOP_LOGGER,
    plugins: [...FIRST_PARTY_PLUGINS],
  })
  try {
    for (const entry of server.dispatcher.listManifest()) known.add(entry.name)
  } finally {
    await server.close().catch(() => undefined)
  }
  return known
}

/** Parse npm's string (`Name <email> (url)`) or object (`{ name, email? }`) author field. */
export function parseAuthorField(raw: unknown): { readonly name: string; readonly email?: string } {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    const match = /^(.+?)\s*<([^>]+)>(?:\s*\([^)]+\))?$/.exec(trimmed)
    if (match?.[1] !== undefined && match[2] !== undefined) {
      const name = match[1].trim()
      const email = match[2].trim()
      if (name !== '' && email !== '') return { name, email }
    }
    const nameOnly = trimmed.replace(/\s*\([^)]+\)$/, '').trim()
    if (nameOnly !== '') return { name: nameOnly }
  }
  if (
    raw !== null &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    'name' in raw &&
    typeof raw.name === 'string'
  ) {
    const name = raw.name.trim()
    if (name === '') {
      throw new Error('packages/core/package.json must declare a non-empty "author.name".')
    }
    const rawEmail = 'email' in raw && typeof raw.email === 'string' ? raw.email.trim() : undefined
    if (rawEmail !== undefined && rawEmail !== '') return { name, email: rawEmail }
    return { name }
  }
  throw new Error('packages/core/package.json must declare a valid "author".')
}

/** Build the canonical pinned `npx` launch arguments shared by the manifest renderer and validator. */
export function buildPluginMcpServerArgs(expected: {
  readonly version: string
  readonly playwrightPin: string
  readonly electronPin: string
  readonly defaultProfile: ToolProfile
}): readonly string[] {
  return [
    '-y',
    '--prefix',
    '~/',
    '--package',
    `@electron-stagewright/core@${expected.version}`,
    '--package',
    `playwright@${expected.playwrightPin}`,
    '--package',
    `electron@${expected.electronPin}`,
    '--',
    'electron-stagewright',
    '--tool-profile',
    expected.defaultProfile,
    '--app-root',
    '.',
  ]
}

function toManifestAuthor(author: { readonly name: string; readonly email?: string }): {
  readonly name: string
  readonly email?: string
} {
  return author.email !== undefined
    ? { name: author.name, email: author.email }
    : { name: author.name }
}

function matchesAuthorObject(
  actual: unknown,
  expected: { readonly name: string; readonly email?: string },
): boolean {
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false
  const record = actual as Record<string, unknown>
  const expectedKeyCount = expected.email !== undefined ? 2 : 1
  if (Object.keys(record).length !== expectedKeyCount) return false
  if (record['name'] !== expected.name) return false
  if (expected.email !== undefined && record['email'] !== expected.email) return false
  return true
}

/** Build the deterministic `.claude-plugin/plugin.json` manifest object. */
export function renderPluginManifestObject(
  input: PluginManifestInput,
): Readonly<Record<string, unknown>> {
  const sortedSkills = [...input.skillNames].sort(compareCodeUnits)
  return {
    name: PLUGIN_NAME,
    version: input.version,
    description: input.description,
    author: toManifestAuthor(input.author),
    homepage: input.homepage,
    repository: PLUGIN_REPOSITORY_URL,
    license: input.license,
    keywords: [...PLUGIN_KEYWORDS],
    skills: sortedSkills.map((name) => `./skills/${name}`),
    mcpServers: {
      [PLUGIN_SERVER_NAME]: {
        command: 'npx',
        args: [...buildPluginMcpServerArgs(input)],
        env: { ...PLUGIN_MCP_SERVER_ENV },
      },
    },
  }
}

/** Build the deterministic `.claude-plugin/marketplace.json` catalog object. */
export function renderMarketplaceManifestObject(
  input: MarketplaceManifestInput,
): Readonly<Record<string, unknown>> {
  const author = toManifestAuthor(input.author)
  return {
    $schema: PLUGIN_MARKETPLACE_SCHEMA_URL,
    name: PLUGIN_MARKETPLACE_NAME,
    owner: { ...author },
    metadata: {
      description: input.description,
      version: input.version,
    },
    plugins: [
      {
        name: PLUGIN_NAME,
        source: './',
        description: input.description,
        version: input.version,
        author: { ...author },
        homepage: input.homepage,
        repository: PLUGIN_REPOSITORY_URL,
        license: input.license,
        keywords: [...PLUGIN_KEYWORDS],
        category: PLUGIN_MARKETPLACE_CATEGORY,
      },
    ],
  }
}

const MARKETPLACE_CATALOG_KEYS: ReadonlySet<string> = new Set([
  '$schema',
  'name',
  'owner',
  'metadata',
  'plugins',
])

const MARKETPLACE_METADATA_KEYS: ReadonlySet<string> = new Set(['description', 'version'])

const MARKETPLACE_PLUGIN_KEYS: ReadonlySet<string> = new Set([
  'name',
  'source',
  'description',
  'version',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'category',
])

function findUnexpectedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): readonly string[] {
  return Object.keys(record)
    .filter((key) => !allowed.has(key))
    .sort(compareCodeUnits)
}

function formatUnexpectedValue(value: unknown): string {
  return JSON.stringify(value) ?? 'undefined'
}

/** Validate a serialized `.claude-plugin/marketplace.json` catalog against expected metadata. */
export function validateMarketplaceManifest(
  rawJson: string,
  expected: {
    readonly version: string
    readonly description: string
    readonly homepage: string
    readonly license?: string
    readonly author: { readonly name: string; readonly email?: string }
  },
): MarketplaceManifestValidationResult {
  const errors: string[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid marketplace catalog JSON: ${errorMessage(err)}`],
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['Marketplace catalog root must be a JSON object.'] }
  }
  const catalog = parsed as Record<string, unknown>
  const expectedLicense = expected.license ?? 'MIT'

  const unexpectedCatalogKeys = findUnexpectedKeys(catalog, MARKETPLACE_CATALOG_KEYS)
  if (unexpectedCatalogKeys.length > 0) {
    errors.push(
      `Marketplace catalog contains unexpected keys: ${unexpectedCatalogKeys.join(', ')}.`,
    )
  }
  if (catalog['$schema'] !== PLUGIN_MARKETPLACE_SCHEMA_URL) {
    errors.push(
      `Marketplace catalog "$schema" must be "${PLUGIN_MARKETPLACE_SCHEMA_URL}" (got ${formatUnexpectedValue(catalog['$schema'])}).`,
    )
  }
  if (catalog['name'] !== PLUGIN_MARKETPLACE_NAME) {
    errors.push(
      `Marketplace catalog "name" must be "${PLUGIN_MARKETPLACE_NAME}" (got ${formatUnexpectedValue(catalog['name'])}).`,
    )
  }
  if (!matchesAuthorObject(catalog['owner'], expected.author)) {
    errors.push(
      `Marketplace catalog "owner" must match core author (${JSON.stringify(toManifestAuthor(expected.author))}).`,
    )
  }

  const metadata = catalog['metadata']
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    errors.push('Marketplace catalog must declare a "metadata" object.')
  } else {
    const metadataRecord = metadata as Record<string, unknown>
    const unexpectedMetadataKeys = findUnexpectedKeys(metadataRecord, MARKETPLACE_METADATA_KEYS)
    if (unexpectedMetadataKeys.length > 0) {
      errors.push(
        `Marketplace catalog "metadata" contains unexpected keys: ${unexpectedMetadataKeys.join(', ')}.`,
      )
    }
    if (metadataRecord['version'] !== expected.version) {
      errors.push(
        `Marketplace catalog "metadata.version" must match core version "${expected.version}" (got ${formatUnexpectedValue(metadataRecord['version'])}).`,
      )
    }
    if (metadataRecord['description'] !== expected.description) {
      errors.push(
        `Marketplace catalog "metadata.description" must match core description "${expected.description}".`,
      )
    }
  }

  const plugins = catalog['plugins']
  if (!Array.isArray(plugins) || plugins.length !== 1) {
    errors.push('Marketplace catalog "plugins" must be an array with exactly one entry.')
  } else {
    const first = plugins[0]
    if (first === null || typeof first !== 'object' || Array.isArray(first)) {
      errors.push('Marketplace catalog plugins[0] must be a JSON object.')
    } else {
      const entry = first as Record<string, unknown>
      const unexpectedPluginKeys = findUnexpectedKeys(entry, MARKETPLACE_PLUGIN_KEYS)
      if (unexpectedPluginKeys.length > 0) {
        errors.push(
          `Marketplace catalog plugins[0] contains unexpected keys: ${unexpectedPluginKeys.join(', ')}.`,
        )
      }
      if (entry['name'] !== PLUGIN_NAME) {
        errors.push(
          `Marketplace catalog plugins[0].name must be "${PLUGIN_NAME}" (got ${formatUnexpectedValue(entry['name'])}).`,
        )
      }
      if (entry['source'] !== './') {
        errors.push(
          `Marketplace catalog plugins[0].source must be "./" (got ${formatUnexpectedValue(entry['source'])}).`,
        )
      }
      if (entry['version'] !== expected.version) {
        errors.push(
          `Marketplace catalog plugins[0].version must match core version "${expected.version}" (got ${formatUnexpectedValue(entry['version'])}).`,
        )
      }
      if (entry['description'] !== expected.description) {
        errors.push(
          `Marketplace catalog plugins[0].description must match core description "${expected.description}".`,
        )
      }
      if (!matchesAuthorObject(entry['author'], expected.author)) {
        errors.push(
          `Marketplace catalog plugins[0].author must match core author (${JSON.stringify(toManifestAuthor(expected.author))}).`,
        )
      }
      if (entry['homepage'] !== expected.homepage) {
        errors.push(
          `Marketplace catalog plugins[0].homepage must be "${expected.homepage}" (got ${formatUnexpectedValue(entry['homepage'])}).`,
        )
      }
      if (entry['repository'] !== PLUGIN_REPOSITORY_URL) {
        errors.push(
          `Marketplace catalog plugins[0].repository must be "${PLUGIN_REPOSITORY_URL}" (got ${formatUnexpectedValue(entry['repository'])}).`,
        )
      }
      if (entry['license'] !== expectedLicense) {
        errors.push(
          `Marketplace catalog plugins[0].license must be "${expectedLicense}" (got ${formatUnexpectedValue(entry['license'])}).`,
        )
      }
      const keywords = entry['keywords']
      if (
        !Array.isArray(keywords) ||
        keywords.length !== PLUGIN_KEYWORDS.length ||
        keywords.some((value, index) => value !== PLUGIN_KEYWORDS[index])
      ) {
        errors.push(
          `Marketplace catalog plugins[0].keywords must match ${JSON.stringify(PLUGIN_KEYWORDS)}.`,
        )
      }
      if (entry['category'] !== PLUGIN_MARKETPLACE_CATEGORY) {
        errors.push(
          `Marketplace catalog plugins[0].category must be "${PLUGIN_MARKETPLACE_CATEGORY}" (got ${formatUnexpectedValue(entry['category'])}).`,
        )
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

/** Validate a serialized `.claude-plugin/plugin.json` manifest against expected metadata and pins. */
export function validatePluginManifest(
  rawJson: string,
  expected: {
    readonly version: string
    readonly license?: string
    readonly playwrightPin: string
    readonly electronPin: string
    readonly defaultProfile: ToolProfile
    readonly skillNames: readonly string[]
  },
): PluginManifestValidationResult {
  const errors: string[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid plugin manifest JSON: ${errorMessage(err)}`],
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['Plugin manifest root must be a JSON object.'] }
  }
  const manifest = parsed as Record<string, unknown>
  const expectedLicense = expected.license ?? 'MIT'

  if (manifest['name'] !== PLUGIN_NAME) {
    errors.push(
      `Plugin manifest "name" must be "${PLUGIN_NAME}" (got ${String(manifest['name'])}).`,
    )
  }
  if (manifest['version'] !== expected.version) {
    errors.push(
      `Plugin manifest "version" must match core version "${expected.version}" (got ${String(manifest['version'])}).`,
    )
  }
  if (typeof manifest['description'] !== 'string' || manifest['description'].trim() === '') {
    errors.push('Plugin manifest "description" must be a non-empty string.')
  }
  if (manifest['license'] !== expectedLicense) {
    errors.push(
      `Plugin manifest "license" must be "${expectedLicense}" (got ${String(manifest['license'])}).`,
    )
  }

  const expectedSkillPaths = [...expected.skillNames]
    .sort(compareCodeUnits)
    .map((name) => `./skills/${name}`)
  const skills = manifest['skills']
  if (!Array.isArray(skills) || !skills.every((item) => typeof item === 'string')) {
    errors.push('Plugin manifest "skills" must be an array of skill directory paths.')
  } else {
    if (new Set(skills).size !== skills.length) {
      errors.push('Plugin manifest "skills" must not contain duplicate entries.')
    }
    const missing = expectedSkillPaths.filter((entry) => !skills.includes(entry))
    const extra = skills.filter((entry) => !expectedSkillPaths.includes(entry))
    if (missing.length > 0) {
      errors.push(`Plugin manifest "skills" is missing: ${missing.join(', ')}.`)
    }
    if (extra.length > 0) {
      errors.push(`Plugin manifest "skills" lists unexpected entries: ${extra.join(', ')}.`)
    }
  }

  const mcpServers = manifest['mcpServers']
  if (mcpServers === null || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) {
    errors.push('Plugin manifest must declare an "mcpServers" object.')
  } else {
    const serverEntry = (mcpServers as Record<string, unknown>)[PLUGIN_SERVER_NAME]
    if (serverEntry === null || typeof serverEntry !== 'object' || Array.isArray(serverEntry)) {
      errors.push(`Plugin manifest "mcpServers" must declare "${PLUGIN_SERVER_NAME}".`)
    } else {
      const server = serverEntry as Record<string, unknown>
      if (server['command'] !== 'npx') {
        errors.push(`MCP server command must be "npx" (got ${String(server['command'])}).`)
      }
      const args = server['args']
      const expectedArgs = buildPluginMcpServerArgs(expected)
      if (
        !Array.isArray(args) ||
        args.length !== expectedArgs.length ||
        args.some((value, index) => value !== expectedArgs[index])
      ) {
        errors.push(
          `MCP server args must match the pinned npx launch spec (${JSON.stringify(expectedArgs)}).`,
        )
      }
      const env = server['env']
      const expectedEnvEntries = Object.entries(PLUGIN_MCP_SERVER_ENV)
      if (env === null || typeof env !== 'object' || Array.isArray(env)) {
        errors.push(
          `MCP server env must configure stdio protection (${JSON.stringify(PLUGIN_MCP_SERVER_ENV)}).`,
        )
      } else {
        const envRecord = env as Record<string, unknown>
        const envKeys = Object.keys(envRecord)
        if (
          envKeys.length !== expectedEnvEntries.length ||
          expectedEnvEntries.some(([k, v]) => envRecord[k] !== v)
        ) {
          errors.push(
            `MCP server env must configure stdio protection (${JSON.stringify(PLUGIN_MCP_SERVER_ENV)}).`,
          )
        }
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

async function formatGeneratedArtifact(absPath: string, content: string): Promise<string> {
  const result = await format(absPath, content, fmtOptions)
  if (result.errors.length > 0) {
    throw new Error(
      `Failed to format ${absPath}: ${result.errors.map((error) => error.message).join('; ')}`,
    )
  }
  return result.code
}

/**
 * Uniformly shift all non-fenced ATX headings in a guide excerpt so the highest-level heading
 * starts at H2 (`## `) under the skill's H1 title while preserving sibling and nested hierarchy.
 */
export function promoteSectionHeadings(section: string): string {
  const lines = normaliseNewlines(section.trim()).split('\n')
  let activeFence: string | undefined
  let minHeadingLevel: number | undefined

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fenceMatch?.[1] !== undefined) {
      const marker = fenceMatch[1]
      if (activeFence === undefined) {
        activeFence = marker
      } else if (marker[0] === activeFence[0] && marker.length >= activeFence.length) {
        activeFence = undefined
      }
      continue
    }
    if (activeFence !== undefined) continue
    const headingMatch = /^(#{1,6})\s+/.exec(line)
    if (headingMatch?.[1] !== undefined) {
      const level = headingMatch[1].length
      if (minHeadingLevel === undefined || level < minHeadingLevel) {
        minHeadingLevel = level
      }
    }
  }

  if (minHeadingLevel === undefined || minHeadingLevel === 2) {
    return lines.join('\n')
  }

  const delta = 2 - minHeadingLevel
  activeFence = undefined
  return lines
    .map((line) => {
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
      if (fenceMatch?.[1] !== undefined) {
        const marker = fenceMatch[1]
        if (activeFence === undefined) {
          activeFence = marker
        } else if (marker[0] === activeFence[0] && marker.length >= activeFence.length) {
          activeFence = undefined
        }
        return line
      }
      if (activeFence !== undefined) return line
      const headingMatch = /^(#{1,6})(\s+.*)$/.exec(line)
      if (headingMatch?.[1] === undefined || headingMatch[2] === undefined) return line
      const nextLevel = Math.min(6, Math.max(2, headingMatch[1].length + delta))
      return `${'#'.repeat(nextLevel)}${headingMatch[2]}`
    })
    .join('\n')
}

function renderSkillMarkdown(spec: PluginSkillSpec, section: string): string {
  const normalizedSection = promoteSectionHeadings(section)
  const lines = [
    '---',
    `name: ${spec.name}`,
    `description: ${JSON.stringify(spec.description)}`,
    '---',
    '',
    `<!-- Generated from ${spec.source} by packages/core/scripts/build-agent-resources.mjs. Do not edit manually. -->`,
    '',
    `# ${spec.title}`,
    '',
  ]
  if (spec.preamble !== undefined) {
    lines.push(spec.preamble, '')
  }
  lines.push(normalizedSection, '')
  return lines.join('\n')
}

interface CorePackageMetadata {
  readonly version: string
  readonly description: string
  readonly homepage: string
  readonly license: string
  readonly author: { readonly name: string; readonly email?: string }
}

async function readCorePackageMetadata(repoRoot: string): Promise<CorePackageMetadata> {
  const pkgPath = path.join(repoRoot, 'packages', 'core', 'package.json')
  const raw: unknown = JSON.parse(await readFile(pkgPath, 'utf8'))
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('packages/core/package.json root must be a JSON object.')
  }
  const parsed = raw as Record<string, unknown>
  const version = typeof parsed['version'] === 'string' ? parsed['version'].trim() : ''
  const description = typeof parsed['description'] === 'string' ? parsed['description'].trim() : ''
  const homepage = typeof parsed['homepage'] === 'string' ? parsed['homepage'].trim() : ''
  const license = typeof parsed['license'] === 'string' ? parsed['license'].trim() : ''
  if (version === '' || description === '' || homepage === '' || license === '') {
    throw new Error(
      'packages/core/package.json is missing required non-empty string metadata fields.',
    )
  }
  return {
    version,
    description,
    homepage,
    license,
    author: parseAuthorField(parsed['author']),
  }
}

interface RenderedResourceDoc {
  readonly uri: string
  readonly name: string
  readonly title: string
  readonly description: string
  readonly source: string
  readonly text: string
}

async function renderResourceDocuments(repoRoot: string): Promise<readonly RenderedResourceDoc[]> {
  return Promise.all(
    AGENT_RESOURCE_DOCUMENTS.map(async (document) => ({
      ...document,
      text: extractMarkedSection(
        document.source,
        normaliseNewlines(await readFile(path.join(repoRoot, document.source), 'utf8')),
        'stagewright-resource',
      ),
    })),
  )
}

/** Render all generated agent resources, skills, plugin manifest, and marketplace catalog in memory. */
export async function renderAgentArtifacts(repoRoot: string): Promise<readonly RenderedArtifact[]> {
  const documents = await renderResourceDocuments(repoRoot)

  const generatedDocsAbs = path.join(repoRoot, GENERATED_DOCUMENTS_REL_PATH)
  const generatedDocsUnformatted = [
    '/**',
    ' * Generated from tracked public guides by scripts/build-agent-resources.mjs.',
    ' * Do not edit manually; run pnpm build:resources from packages/core after changing a source guide.',
    ' */',
    '',
    `export const GENERATED_AGENT_RESOURCE_DOCUMENTS = ${JSON.stringify(documents, null, 2)} as const`,
    '',
  ].join('\n')

  const artifacts: RenderedArtifact[] = [
    {
      relPath: GENERATED_DOCUMENTS_REL_PATH,
      content: await formatGeneratedArtifact(generatedDocsAbs, generatedDocsUnformatted),
    },
  ]

  for (const spec of PLUGIN_SKILL_SPECS) {
    const guideText = normaliseNewlines(await readFile(path.join(repoRoot, spec.source), 'utf8'))
    const section = extractMarkedSection(spec.source, guideText, spec.marker)
    const relPath = `skills/${spec.name}/SKILL.md`
    const absPath = path.join(repoRoot, relPath)
    const formatted = await formatGeneratedArtifact(absPath, renderSkillMarkdown(spec, section))
    artifacts.push({ relPath, content: formatted })
  }

  const coreMeta = await readCorePackageMetadata(repoRoot)
  const manifestObj = renderPluginManifestObject({
    ...coreMeta,
    playwrightPin: DEFAULT_PLAYWRIGHT_PIN,
    electronPin: DEFAULT_ELECTRON_PIN,
    defaultProfile: DEFAULT_TOOL_PROFILE,
    skillNames: PLUGIN_SKILL_SPECS.map((skill) => skill.name),
  })
  const manifestAbs = path.join(repoRoot, PLUGIN_MANIFEST_REL_PATH)
  artifacts.push({
    relPath: PLUGIN_MANIFEST_REL_PATH,
    content: await formatGeneratedArtifact(
      manifestAbs,
      `${JSON.stringify(manifestObj, null, 2)}\n`,
    ),
  })

  const marketplaceObj = renderMarketplaceManifestObject(coreMeta)
  const marketplaceAbs = path.join(repoRoot, PLUGIN_MARKETPLACE_REL_PATH)
  artifacts.push({
    relPath: PLUGIN_MARKETPLACE_REL_PATH,
    content: await formatGeneratedArtifact(
      marketplaceAbs,
      `${JSON.stringify(marketplaceObj, null, 2)}\n`,
    ),
  })

  return artifacts
}

/** Validate generated resources, skills, plugin manifest, and marketplace catalog, then write all generated files. */
export async function writeAgentArtifacts(
  repoRoot: string,
  knownToolNames?: ReadonlySet<string>,
): Promise<readonly RenderedArtifact[]> {
  const documents = await renderResourceDocuments(repoRoot)
  const artifacts = await renderAgentArtifacts(repoRoot)
  const coreMeta = await readCorePackageMetadata(repoRoot)
  const known = knownToolNames ?? (await collectLiveToolNames())

  const errors: string[] = []
  for (const document of documents) {
    const resourceValidation = validateToolMentions(document.uri, document.text, known)
    errors.push(...resourceValidation.errors)
  }
  for (const spec of PLUGIN_SKILL_SPECS) {
    const relPath = `skills/${spec.name}/SKILL.md`
    const artifact = artifacts.find((entry) => entry.relPath === relPath)
    if (artifact === undefined) {
      errors.push(`Missing rendered skill artifact for ${spec.name}.`)
      continue
    }
    const validation = validateSkillContent(spec.name, artifact.content, known)
    if (!validation.ok) errors.push(...validation.errors)
  }
  const manifestArtifact = artifacts.find((entry) => entry.relPath === PLUGIN_MANIFEST_REL_PATH)
  if (manifestArtifact === undefined) {
    errors.push(`Missing rendered plugin manifest artifact "${PLUGIN_MANIFEST_REL_PATH}".`)
  } else {
    const manifestValidation = validatePluginManifest(manifestArtifact.content, {
      version: coreMeta.version,
      license: coreMeta.license,
      playwrightPin: DEFAULT_PLAYWRIGHT_PIN,
      electronPin: DEFAULT_ELECTRON_PIN,
      defaultProfile: DEFAULT_TOOL_PROFILE,
      skillNames: PLUGIN_SKILL_SPECS.map((skill) => skill.name),
    })
    if (!manifestValidation.ok) errors.push(...manifestValidation.errors)
  }
  const marketplaceArtifact = artifacts.find(
    (entry) => entry.relPath === PLUGIN_MARKETPLACE_REL_PATH,
  )
  if (marketplaceArtifact === undefined) {
    errors.push(`Missing rendered marketplace catalog artifact "${PLUGIN_MARKETPLACE_REL_PATH}".`)
  } else {
    const marketplaceValidation = validateMarketplaceManifest(marketplaceArtifact.content, coreMeta)
    if (!marketplaceValidation.ok) errors.push(...marketplaceValidation.errors)
  }
  if (errors.length > 0) {
    throw new Error(`Generated agent artifacts failed validation:\n${errors.join('\n')}`)
  }

  for (const artifact of artifacts) {
    const absPath = path.join(repoRoot, artifact.relPath)
    await mkdir(path.dirname(absPath), { recursive: true })
    await writeFile(absPath, artifact.content, 'utf8')
  }
  return artifacts
}

/**
 * Verify that committed agent resources, skills, `.claude-plugin/plugin.json`, and
 * `.claude-plugin/marketplace.json` are in sync with the generator, structurally valid, and cite
 * only tools registered in the live manifest.
 */
export async function checkAgentArtifacts(
  repoRoot: string,
  knownToolNames?: ReadonlySet<string>,
): Promise<AgentArtifactsCheckResult> {
  const errors: string[] = []

  let documents: readonly RenderedResourceDoc[] | undefined
  let expectedArtifacts: readonly RenderedArtifact[] | undefined
  let coreMeta: CorePackageMetadata | undefined
  let known: ReadonlySet<string> | undefined

  try {
    documents = await renderResourceDocuments(repoRoot)
    expectedArtifacts = await renderAgentArtifacts(repoRoot)
    coreMeta = await readCorePackageMetadata(repoRoot)
    known = knownToolNames ?? (await collectLiveToolNames())
  } catch (err) {
    errors.push(`Failed to render or collect agent artifacts: ${errorMessage(err)}`)
    return { ok: false, errors }
  }

  for (const document of documents) {
    const resourceValidation = validateToolMentions(document.uri, document.text, known)
    errors.push(...resourceValidation.errors)
  }

  for (const artifact of expectedArtifacts) {
    const absPath = path.join(repoRoot, artifact.relPath)
    let onDisk: string | undefined
    try {
      onDisk = normaliseNewlines(await readFile(absPath, 'utf8'))
    } catch (err) {
      if (errorCode(err) === 'ENOENT') {
        errors.push(
          `Missing generated artifact "${artifact.relPath}". Run pnpm --filter @electron-stagewright/core build:resources.`,
        )
      } else {
        errors.push(`Failed to read generated artifact "${artifact.relPath}": ${errorMessage(err)}`)
      }
      continue
    }
    if (onDisk !== normaliseNewlines(artifact.content)) {
      errors.push(
        `Generated artifact "${artifact.relPath}" is stale. Run pnpm --filter @electron-stagewright/core build:resources.`,
      )
    }
  }

  // Validate actual on-disk skills and flag any unexpected extra skill directories or symlinks.
  const skillsDir = path.join(repoRoot, 'skills')
  const expectedSkillNames = new Set(PLUGIN_SKILL_SPECS.map((skill) => skill.name))
  let entries: readonly Dirent[] | undefined
  try {
    entries = await readdir(skillsDir, { withFileTypes: true })
  } catch (err) {
    if (errorCode(err) === 'ENOENT') {
      errors.push('Missing skills/ directory at repository root.')
    } else {
      errors.push(`Failed to read skills/ directory: ${errorMessage(err)}`)
    }
  }

  if (entries !== undefined) {
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        errors.push(
          `Unexpected symbolic link "skills/${entry.name}"; bundled skills must be regular directories.`,
        )
        continue
      }
      if (!entry.isDirectory()) continue
      if (!expectedSkillNames.has(entry.name)) {
        errors.push(
          `Unexpected skill directory "skills/${entry.name}" not declared in PLUGIN_SKILL_SPECS.`,
        )
      }
      const skillFile = path.join(skillsDir, entry.name, 'SKILL.md')
      let content: string | undefined
      try {
        content = await readFile(skillFile, 'utf8')
      } catch (err) {
        if (errorCode(err) === 'ENOENT') {
          errors.push(`Skill directory "skills/${entry.name}" is missing SKILL.md.`)
        } else {
          errors.push(`Failed to read "skills/${entry.name}/SKILL.md": ${errorMessage(err)}`)
        }
        continue
      }
      const validation = validateSkillContent(entry.name, content, known)
      if (!validation.ok) errors.push(...validation.errors)
    }
  }

  const manifestAbs = path.join(repoRoot, PLUGIN_MANIFEST_REL_PATH)
  let manifestRaw: string | undefined
  try {
    manifestRaw = await readFile(manifestAbs, 'utf8')
  } catch (err) {
    if (errorCode(err) === 'ENOENT') {
      errors.push(`Missing plugin manifest at "${PLUGIN_MANIFEST_REL_PATH}".`)
    } else {
      errors.push(
        `Failed to read plugin manifest at "${PLUGIN_MANIFEST_REL_PATH}": ${errorMessage(err)}`,
      )
    }
  }
  if (manifestRaw !== undefined) {
    const manifestValidation = validatePluginManifest(manifestRaw, {
      version: coreMeta.version,
      license: coreMeta.license,
      playwrightPin: DEFAULT_PLAYWRIGHT_PIN,
      electronPin: DEFAULT_ELECTRON_PIN,
      defaultProfile: DEFAULT_TOOL_PROFILE,
      skillNames: PLUGIN_SKILL_SPECS.map((skill) => skill.name),
    })
    if (!manifestValidation.ok) errors.push(...manifestValidation.errors)
  }

  const marketplaceAbs = path.join(repoRoot, PLUGIN_MARKETPLACE_REL_PATH)
  let marketplaceRaw: string | undefined
  try {
    marketplaceRaw = await readFile(marketplaceAbs, 'utf8')
  } catch (err) {
    if (errorCode(err) === 'ENOENT') {
      errors.push(`Missing marketplace catalog at "${PLUGIN_MARKETPLACE_REL_PATH}".`)
    } else {
      errors.push(
        `Failed to read marketplace catalog at "${PLUGIN_MARKETPLACE_REL_PATH}": ${errorMessage(err)}`,
      )
    }
  }
  if (marketplaceRaw !== undefined) {
    const marketplaceValidation = validateMarketplaceManifest(marketplaceRaw, coreMeta)
    if (!marketplaceValidation.ok) errors.push(...marketplaceValidation.errors)
  }

  return { ok: errors.length === 0, errors }
}
