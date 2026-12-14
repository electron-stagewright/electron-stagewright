/**
 * Generator and drift/tool-name validator for Stagewright's MCP resources, plugin manifest
 * (`.claude-plugin/plugin.json`), and bundled Agent Skills (`skills/<name>/SKILL.md`).
 *
 * Tracked public guides under `docs/guides/`, `packages/core/package.json`, `init.ts` pins, and
 * the live dispatcher manifest are the single source of truth — nothing here duplicates tool names
 * or package versions by hand.
 *
 * @module
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { format, resolveConfig } from 'prettier'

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
      'Default `--tool-profile essential` covers launch, snapshot, find, click, type, assertions, console logs, dialog handler, screenshot, and stop.',
      'For settings seeding, window resize, keyboard typing, file dialogs, or native menus, start the server with `--tool-profile testing --plugin storage --plugin native-ui` (and optional `--plugin trace` for `trace_start` / `trace_stop` / `trace_view`).',
    ].join(' '),
  },
] as const

export const GENERATED_DOCUMENTS_REL_PATH = 'packages/core/src/resources/generated-documents.ts'
export const PLUGIN_MANIFEST_REL_PATH = '.claude-plugin/plugin.json'
export const PLUGIN_NAME = 'electron-stagewright'
export const PLUGIN_SERVER_NAME = 'electron-stagewright'
export const PLUGIN_REPOSITORY_URL = 'https://github.com/electron-stagewright/electron-stagewright'

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * Namespaced Stagewright tool mentions; trailing underscores (from wildcard families such as
 * `electron_expect_*`) are preserved and validated as prefixes against the live manifest.
 */
const TOOL_MENTION_PATTERN =
  /\b(?:electron|a11y|budget|visual|trace|ipc|network|production|clock|storage|native)_[a-z][a-z0-9_]*/g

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

/** Extract the single marked section (`<!-- <marker>:begin --> ... <!-- <marker>:end -->`). */
export function extractMarkedSection(
  source: string,
  text: string,
  marker: 'stagewright-resource' | 'stagewright-skill',
): string {
  const startMarker = `<!-- ${marker}:begin -->`
  const endMarker = `<!-- ${marker}:end -->`
  const start = text.indexOf(startMarker)
  const end = text.indexOf(endMarker)
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`${source} must contain one ${startMarker} … ${endMarker} section.`)
  }
  if (text.indexOf(startMarker, start + startMarker.length) !== -1) {
    throw new Error(`${source} must contain only one ${startMarker} section.`)
  }
  return `${text.slice(start + startMarker.length, end).trim()}\n`
}

/** Extract every Stagewright tool mention (or wildcard prefix) in order of first appearance. */
export function extractToolMentions(markdown: string): readonly string[] {
  const matches = normaliseNewlines(markdown).match(TOOL_MENTION_PATTERN) ?? []
  return [...new Set(matches)]
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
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
  const endIdx = normalised.indexOf('\n---\n', 4)
  if (endIdx === -1) {
    return { ok: false, error: 'Missing closing YAML frontmatter delimiter (`---`).' }
  }
  const header = normalised.slice(4, endIdx)
  const body = normalised.slice(endIdx + 5).trim()
  const fields = new Map<string, string>()

  for (const rawLine of header.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const sep = line.indexOf(':')
    if (sep <= 0) {
      return { ok: false, error: `Invalid YAML frontmatter line: ${rawLine}` }
    }
    const key = line.slice(0, sep).trim()
    const value = unquoteYamlScalar(line.slice(sep + 1))
    fields.set(key, value)
  }

  const name = fields.get('name') ?? ''
  const description = fields.get('description') ?? ''
  if (name === '') return { ok: false, error: 'YAML frontmatter must declare a non-empty `name`.' }
  if (!SKILL_NAME_PATTERN.test(name)) {
    return { ok: false, error: `Skill name "${name}" must be lowercase kebab-case.` }
  }
  if (description === '') {
    return { ok: false, error: 'YAML frontmatter must declare a non-empty `description`.' }
  }
  return { ok: true, frontmatter: { name, description, body } }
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

  const toolMentions = extractToolMentions(markdown)
  if (toolMentions.length === 0) {
    errors.push(
      `${expectedSkillName}: skill must reference at least one registered Stagewright tool.`,
    )
  }
  for (const mention of toolMentions) {
    const isWildcardPrefix = mention.endsWith('_')
    const resolves = isWildcardPrefix
      ? [...knownToolNames].some((name) => name.startsWith(mention))
      : knownToolNames.has(mention)
    if (!resolves) {
      errors.push(
        `${expectedSkillName}: cites unknown tool "${isWildcardPrefix ? `${mention}*` : mention}" not present in the registered manifest.`,
      )
    }
  }

  return { ok: errors.length === 0, errors, toolMentions }
}

/** Collect every registered core tool (including eval-gated and `electron_plugins`) and first-party plugin tool. */
export async function collectLiveToolNames(): Promise<ReadonlySet<string>> {
  const known = new Set<string>()
  const coreServer = await createServer({
    toolProfile: 'full',
    allowEval: true,
    logger: NOOP_LOGGER,
  })
  try {
    for (const entry of coreServer.dispatcher.listManifest()) known.add(entry.name)
  } finally {
    await coreServer.close().catch(() => undefined)
  }
  // Include conditional plugin-introspection (`electron_plugins`) via a real loaded plugin.
  const pluginServer = await createServer({
    toolProfile: 'full',
    allowEval: true,
    logger: NOOP_LOGGER,
    plugins: [tracePlugin],
  })
  try {
    for (const entry of pluginServer.dispatcher.listManifest()) known.add(entry.name)
  } finally {
    await pluginServer.close().catch(() => undefined)
  }
  for (const plugin of FIRST_PARTY_PLUGINS) {
    for (const tool of plugin.tools ?? []) known.add(`${plugin.name}_${tool.name}`)
  }
  return known
}

function parseAuthorField(raw: unknown): { readonly name: string; readonly email?: string } {
  if (typeof raw === 'string') {
    const match = /^(.+?)\s*<([^>]+)>$/.exec(raw.trim())
    if (match?.[1] !== undefined && match[2] !== undefined) {
      return { name: match[1].trim(), email: match[2].trim() }
    }
    if (raw.trim() !== '') return { name: raw.trim() }
  }
  if (raw !== null && typeof raw === 'object' && 'name' in raw && typeof raw.name === 'string') {
    const email = 'email' in raw && typeof raw.email === 'string' ? raw.email : undefined
    return email !== undefined ? { name: raw.name, email } : { name: raw.name }
  }
  throw new Error('packages/core/package.json must declare a valid "author".')
}

/** Build the deterministic `.claude-plugin/plugin.json` manifest object. */
export function renderPluginManifestObject(
  input: PluginManifestInput,
): Readonly<Record<string, unknown>> {
  const sortedSkills = [...input.skillNames].sort((a, b) => a.localeCompare(b))
  return {
    name: PLUGIN_NAME,
    version: input.version,
    description: input.description,
    author: input.author,
    homepage: input.homepage,
    repository: PLUGIN_REPOSITORY_URL,
    license: input.license,
    keywords: [
      'electron',
      'mcp',
      'playwright',
      'testing',
      'automation',
      'desktop-testing',
      'stagewright',
    ],
    skills: sortedSkills.map((name) => `./skills/${name}`),
    mcpServers: {
      [PLUGIN_SERVER_NAME]: {
        command: 'npx',
        args: [
          '-y',
          '--prefix',
          '~/',
          '--package',
          `@electron-stagewright/core@${input.version}`,
          '--package',
          `playwright@${input.playwrightPin}`,
          '--package',
          `electron@${input.electronPin}`,
          'electron-stagewright',
          '--tool-profile',
          input.defaultProfile,
          '--app-root',
          '.',
        ],
      },
    },
  }
}

/** Validate a serialized `.claude-plugin/plugin.json` manifest against expected metadata and pins. */
export function validatePluginManifest(
  rawJson: string,
  expected: {
    readonly version: string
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
      errors: [`Invalid plugin manifest JSON: ${err instanceof Error ? err.message : String(err)}`],
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, errors: ['Plugin manifest root must be a JSON object.'] }
  }
  const manifest = parsed as Record<string, unknown>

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
  if (manifest['license'] !== 'MIT') {
    errors.push(`Plugin manifest "license" must be "MIT" (got ${String(manifest['license'])}).`)
  }

  const expectedSkillPaths = [...expected.skillNames]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => `./skills/${name}`)
  const skills = manifest['skills']
  if (!Array.isArray(skills) || !skills.every((item) => typeof item === 'string')) {
    errors.push('Plugin manifest "skills" must be an array of skill directory paths.')
  } else {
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
      const expectedArgs = [
        '-y',
        '--prefix',
        '~/',
        '--package',
        `@electron-stagewright/core@${expected.version}`,
        '--package',
        `playwright@${expected.playwrightPin}`,
        '--package',
        `electron@${expected.electronPin}`,
        'electron-stagewright',
        '--tool-profile',
        expected.defaultProfile,
        '--app-root',
        '.',
      ]
      if (
        !Array.isArray(args) ||
        args.length !== expectedArgs.length ||
        args.some((value, index) => value !== expectedArgs[index])
      ) {
        errors.push(
          `MCP server args must match the pinned npx launch spec (${JSON.stringify(expectedArgs)}).`,
        )
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

async function formatWithPrettier(absPath: string, content: string): Promise<string> {
  const prettierConfig = await resolveConfig(absPath)
  return format(content, { ...prettierConfig, filepath: absPath })
}

function renderSkillMarkdown(spec: PluginSkillSpec, section: string): string {
  // Promote a leading H3 subsection (from a nested guide heading) to H2 under the skill's H1.
  const normalizedSection = section.trim().replace(/^### /, '## ')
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

async function readCorePackageMetadata(repoRoot: string): Promise<{
  readonly version: string
  readonly description: string
  readonly homepage: string
  readonly license: string
  readonly author: { readonly name: string; readonly email?: string }
}> {
  const pkgPath = path.join(repoRoot, 'packages', 'core', 'package.json')
  const parsed = JSON.parse(await readFile(pkgPath, 'utf8')) as Record<string, unknown>
  const version = parsed['version']
  const description = parsed['description']
  const homepage = parsed['homepage']
  const license = parsed['license']
  if (
    typeof version !== 'string' ||
    typeof description !== 'string' ||
    typeof homepage !== 'string' ||
    typeof license !== 'string'
  ) {
    throw new Error('packages/core/package.json is missing required string metadata fields.')
  }
  return {
    version,
    description,
    homepage,
    license,
    author: parseAuthorField(parsed['author']),
  }
}

/** Render all generated agent resources, skills, and plugin manifest in memory. */
export async function renderAgentArtifacts(repoRoot: string): Promise<readonly RenderedArtifact[]> {
  const documents = await Promise.all(
    AGENT_RESOURCE_DOCUMENTS.map(async (document) => ({
      ...document,
      text: extractMarkedSection(
        document.source,
        normaliseNewlines(await readFile(path.join(repoRoot, document.source), 'utf8')),
        'stagewright-resource',
      ),
    })),
  )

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
      content: await formatWithPrettier(generatedDocsAbs, generatedDocsUnformatted),
    },
  ]

  for (const spec of PLUGIN_SKILL_SPECS) {
    const guideText = normaliseNewlines(await readFile(path.join(repoRoot, spec.source), 'utf8'))
    const section = extractMarkedSection(spec.source, guideText, spec.marker)
    const relPath = `skills/${spec.name}/SKILL.md`
    const absPath = path.join(repoRoot, relPath)
    const formatted = await formatWithPrettier(absPath, renderSkillMarkdown(spec, section))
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
    content: await formatWithPrettier(manifestAbs, `${JSON.stringify(manifestObj, null, 2)}\n`),
  })

  return artifacts
}

/** Validate generated skills and write all generated resources, skills, and plugin manifest. */
export async function writeAgentArtifacts(
  repoRoot: string,
  knownToolNames?: ReadonlySet<string>,
): Promise<readonly RenderedArtifact[]> {
  const artifacts = await renderAgentArtifacts(repoRoot)
  const known = knownToolNames ?? (await collectLiveToolNames())

  const errors: string[] = []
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
  if (errors.length > 0) {
    throw new Error(`Generated skills failed validation:\n${errors.join('\n')}`)
  }

  for (const artifact of artifacts) {
    const absPath = path.join(repoRoot, artifact.relPath)
    await mkdir(path.dirname(absPath), { recursive: true })
    await writeFile(absPath, artifact.content, 'utf8')
  }
  return artifacts
}

/**
 * Verify that committed agent resources, skills, and `.claude-plugin/plugin.json` are in sync with
 * the generator, structurally valid, and cite only tools registered in the live manifest.
 */
export async function checkAgentArtifacts(
  repoRoot: string,
  knownToolNames?: ReadonlySet<string>,
): Promise<AgentArtifactsCheckResult> {
  const errors: string[] = []
  const expectedArtifacts = await renderAgentArtifacts(repoRoot)
  const known = knownToolNames ?? (await collectLiveToolNames())
  const coreMeta = await readCorePackageMetadata(repoRoot)

  for (const artifact of expectedArtifacts) {
    const absPath = path.join(repoRoot, artifact.relPath)
    let onDisk: string | undefined
    try {
      onDisk = normaliseNewlines(await readFile(absPath, 'utf8'))
    } catch {
      errors.push(
        `Missing generated artifact "${artifact.relPath}". Run pnpm --filter @electron-stagewright/core build:resources.`,
      )
      continue
    }
    if (onDisk !== normaliseNewlines(artifact.content)) {
      errors.push(
        `Generated artifact "${artifact.relPath}" is stale. Run pnpm --filter @electron-stagewright/core build:resources.`,
      )
    }
  }

  // Validate actual on-disk skills and flag any unexpected extra skill directories.
  const skillsDir = path.join(repoRoot, 'skills')
  const expectedSkillNames = new Set(PLUGIN_SKILL_SPECS.map((skill) => skill.name))
  try {
    const entries = await readdir(skillsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!expectedSkillNames.has(entry.name)) {
        errors.push(
          `Unexpected skill directory "skills/${entry.name}" not declared in PLUGIN_SKILL_SPECS.`,
        )
      }
      const skillFile = path.join(skillsDir, entry.name, 'SKILL.md')
      try {
        const content = await readFile(skillFile, 'utf8')
        const validation = validateSkillContent(entry.name, content, known)
        if (!validation.ok) errors.push(...validation.errors)
      } catch {
        errors.push(`Skill directory "skills/${entry.name}" is missing SKILL.md.`)
      }
    }
  } catch {
    errors.push('Missing skills/ directory at repository root.')
  }

  const manifestAbs = path.join(repoRoot, PLUGIN_MANIFEST_REL_PATH)
  try {
    const manifestRaw = await readFile(manifestAbs, 'utf8')
    const manifestValidation = validatePluginManifest(manifestRaw, {
      version: coreMeta.version,
      playwrightPin: DEFAULT_PLAYWRIGHT_PIN,
      electronPin: DEFAULT_ELECTRON_PIN,
      defaultProfile: DEFAULT_TOOL_PROFILE,
      skillNames: PLUGIN_SKILL_SPECS.map((skill) => skill.name),
    })
    if (!manifestValidation.ok) errors.push(...manifestValidation.errors)
  } catch {
    errors.push(`Missing plugin manifest at "${PLUGIN_MANIFEST_REL_PATH}".`)
  }

  return { ok: errors.length === 0, errors }
}
