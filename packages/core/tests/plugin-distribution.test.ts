/**
 * Verification suite for Stagewright's plugin manifest (`.claude-plugin/plugin.json`), marketplace
 * catalog (`.claude-plugin/marketplace.json`), bundled Agent Skills (`skills/<name>/SKILL.md`),
 * and the generator/drift-check pipeline in `packages/core/scripts/build-agent-resources.mjs`.
 */

import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import {
  PLUGIN_KEYWORDS,
  PLUGIN_MANIFEST_REL_PATH,
  PLUGIN_MARKETPLACE_CATEGORY,
  PLUGIN_MARKETPLACE_NAME,
  PLUGIN_MARKETPLACE_REL_PATH,
  PLUGIN_MARKETPLACE_SCHEMA_URL,
  PLUGIN_MCP_SERVER_ENV,
  PLUGIN_NAME,
  PLUGIN_REPOSITORY_URL,
  PLUGIN_SERVER_NAME,
  PLUGIN_SKILL_SPECS,
  buildPluginMcpServerArgs,
  checkAgentArtifacts,
  collectLiveToolNames,
  extractMarkedSection,
  extractToolMentions,
  parseAuthorField,
  parseSkillFrontmatter,
  promoteSectionHeadings,
  renderMarketplaceManifestObject,
  validateMarketplaceManifest,
  validatePluginManifest,
  validateSkillContent,
  writeAgentArtifacts,
} from '../scripts/plugin-bundle.js'
import { DEFAULT_ELECTRON_PIN, DEFAULT_PLAYWRIGHT_PIN } from '../src/init.js'
import { DEFAULT_TOOL_PROFILE, ESSENTIAL_CORE_TOOL_NAMES } from '../src/tools/profiles.js'

const execFileAsync = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const CORE_PKG = JSON.parse(
  await readFile(path.join(REPO_ROOT, 'packages', 'core', 'package.json'), 'utf8'),
) as {
  readonly version: string
  readonly description: string
  readonly homepage: string
  readonly license: string
  readonly author: unknown
}
const TSX_CLI = createRequire(import.meta.url).resolve('tsx/cli')

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  )
})

async function makeTempCopyOfRepoSubset(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-plugin-bundle-'))
  tempDirs.push(dir)
  await Promise.all([
    cp(path.join(REPO_ROOT, 'docs', 'guides'), path.join(dir, 'docs', 'guides'), {
      recursive: true,
    }),
    cp(path.join(REPO_ROOT, 'skills'), path.join(dir, 'skills'), { recursive: true }),
    cp(path.join(REPO_ROOT, '.claude-plugin'), path.join(dir, '.claude-plugin'), {
      recursive: true,
    }),
    cp(
      path.join(REPO_ROOT, 'packages', 'core', 'package.json'),
      path.join(dir, 'packages', 'core', 'package.json'),
    ),
    cp(
      path.join(REPO_ROOT, 'packages', 'core', 'src', 'resources', 'generated-documents.ts'),
      path.join(dir, 'packages', 'core', 'src', 'resources', 'generated-documents.ts'),
    ),
  ])
  return dir
}

describe('bundled agent skills', () => {
  it('ships all four skills with valid frontmatter, procedures, and live registered tool names', async () => {
    const knownTools = await collectLiveToolNames()
    const expectedSkills = [
      'assert-ui-state',
      'capture-diagnostics',
      'doctor',
      'verify-desktop-change',
    ]

    expect(PLUGIN_SKILL_SPECS.map((skill) => skill.name)).toEqual(expectedSkills)
    // Confirm live manifest includes core, conditional electron_plugins, and first-party plugin tools.
    expect(knownTools.has('electron_launch')).toBe(true)
    expect(knownTools.has('electron_plugins')).toBe(true)
    expect(knownTools.has('native_file_dialog')).toBe(true)
    expect(knownTools.has('storage_kv')).toBe(true)
    expect(knownTools.has('trace_start')).toBe(true)

    for (const skillName of expectedSkills) {
      const skillPath = path.join(REPO_ROOT, 'skills', skillName, 'SKILL.md')
      const content = await readFile(skillPath, 'utf8')
      const parsed = parseSkillFrontmatter(content)
      expect(parsed.ok, `${skillName} frontmatter should parse`).toBe(true)
      if (parsed.ok) {
        expect(parsed.frontmatter.name).toBe(skillName)
        expect(parsed.frontmatter.description.length).toBeGreaterThan(20)
        expect(parsed.frontmatter.body.length).toBeGreaterThan(100)
      }

      const validation = validateSkillContent(skillName, content, knownTools)
      expect(validation.errors, `${skillName} validation errors`).toEqual([])
      expect(validation.ok).toBe(true)
      expect(validation.toolMentions.length).toBeGreaterThan(0)
    }
  })

  it('keeps verify-desktop-change aligned with default profile, inclusive console since, and hosted docs URL', async () => {
    const content = await readFile(
      path.join(REPO_ROOT, 'skills', 'verify-desktop-change', 'SKILL.md'),
      'utf8',
    )
    expect(content).toContain(`--tool-profile ${DEFAULT_TOOL_PROFILE}`)
    expect(ESSENTIAL_CORE_TOOL_NAMES).toContain('electron_wait_for_selector')
    expect(ESSENTIAL_CORE_TOOL_NAMES).toContain('electron_wait_for_state')
    expect(content).toContain('electron_wait_for_selector')
    expect(content).toContain('electron_reload')
    expect(content).toContain('newest baseline timestamp plus 1')
    expect(content).not.toContain('`docs/guides/verify-desktop-change.md`')
    expect(content).toContain(
      'https://electron-stagewright.github.io/electron-stagewright/guides/verify-desktop-change.html#step-by-step',
    )
  })

  it('rejects a skill citing a renamed, non-existent, or malformed wildcard tool', async () => {
    const knownTools = await collectLiveToolNames()
    const badCoreSkill = [
      '---',
      'name: verify-desktop-change',
      'description: "Verify UI changes."',
      '---',
      '',
      '1. Call `electron_launch` then `electron_nonexistent_tool` and `electron_network_logs`.',
    ].join('\n')

    const coreResult = validateSkillContent('verify-desktop-change', badCoreSkill, knownTools)
    expect(coreResult.ok).toBe(false)
    expect(coreResult.errors).toEqual([
      'verify-desktop-change: cites unknown tool "electron_nonexistent_tool" not present in the registered manifest.',
      'verify-desktop-change: cites unknown tool "electron_network_logs" not present in the registered manifest.',
    ])

    const badPluginAndWildcard = [
      '---',
      'name: capture-diagnostics',
      'description: "Capture evidence."',
      '---',
      '',
      '1. Call `trace_removed_tool`, `electron_nope_*`, and malformed `electron_expect_`.',
    ].join('\n')

    const pluginResult = validateSkillContent(
      'capture-diagnostics',
      badPluginAndWildcard,
      knownTools,
    )
    expect(pluginResult.ok).toBe(false)
    expect(pluginResult.errors).toEqual([
      'capture-diagnostics: cites unknown tool "trace_removed_tool" not present in the registered manifest.',
      'capture-diagnostics: cites unknown tool "electron_nope_*" not present in the registered manifest.',
      'capture-diagnostics: cites unknown tool "electron_expect_" not present in the registered manifest.',
    ])
  })

  it('rejects missing frontmatter, mismatched skill name, empty body, or zero tool mentions', async () => {
    const knownTools = await collectLiveToolNames()

    expect(
      validateSkillContent('doctor', '# No frontmatter\n`electron_doctor`', knownTools),
    ).toMatchObject({
      ok: false,
      errors: [expect.stringContaining('Missing opening YAML frontmatter delimiter')],
    })

    const mismatched = [
      '---',
      'name: wrong-name',
      'description: "Doctor checks."',
      '---',
      '',
      'Run `electron_doctor`.',
    ].join('\n')
    expect(validateSkillContent('doctor', mismatched, knownTools)).toMatchObject({
      ok: false,
      errors: [expect.stringContaining('does not match directory name "doctor"')],
    })

    const noTools = [
      '---',
      'name: doctor',
      'description: "Doctor checks."',
      '---',
      '',
      'Just prose with no tool references.',
    ].join('\n')
    expect(validateSkillContent('doctor', noTools, knownTools)).toMatchObject({
      ok: false,
      errors: [expect.stringContaining('must reference at least one registered Stagewright tool')],
    })

    const emptyBody = ['---', 'name: doctor', 'description: "Doctor checks."', '---', ''].join('\n')
    expect(validateSkillContent('doctor', emptyBody, knownTools).ok).toBe(false)
  })

  it('parses Prettier-wrapped scalars, YAML block scalars, EOF delimiters, and rejects malformed YAML frontmatter', () => {
    const wrappedQuoted = [
      '---',
      'name: assert-ui-state',
      'description:',
      '  "Verify Electron UI state: ref-first targeting',
      '  and single-call assertions."',
      '---',
      '',
      'Body text.',
    ].join('\n')
    const wrappedResult = parseSkillFrontmatter(wrappedQuoted)
    expect(wrappedResult).toEqual({
      ok: true,
      frontmatter: {
        name: 'assert-ui-state',
        description: 'Verify Electron UI state: ref-first targeting and single-call assertions.',
        body: 'Body text.',
      },
    })

    const foldedBlock = [
      '---',
      'name: doctor',
      'description: >-',
      '  Run environment checks',
      '  and apply fixes.',
      '---',
      '',
      'Body.',
    ].join('\n')
    expect(parseSkillFrontmatter(foldedBlock)).toEqual({
      ok: true,
      frontmatter: {
        name: 'doctor',
        description: 'Run environment checks and apply fixes.',
        body: 'Body.',
      },
    })

    const literalBlock = [
      '---',
      'name: doctor',
      'description: |',
      '  Line one.',
      '  Line two.',
      '---',
    ].join('\n')
    expect(parseSkillFrontmatter(literalBlock)).toEqual({
      ok: true,
      frontmatter: {
        name: 'doctor',
        description: 'Line one.\nLine two.',
        body: '',
      },
    })

    // Empty frontmatter must not swallow body up to a later horizontal rule.
    const emptyFrontmatter = ['---', '---', '', 'name: fake', 'description: fake', '---'].join('\n')
    expect(parseSkillFrontmatter(emptyFrontmatter)).toMatchObject({
      ok: false,
      error: expect.stringContaining('non-empty `name`'),
    })

    // Empty block scalar indicator (`description: >` with no indented lines) must fail.
    const emptyBlock = ['---', 'name: doctor', 'description: >', '---', '', 'Body.'].join('\n')
    expect(parseSkillFrontmatter(emptyBlock)).toMatchObject({
      ok: false,
      error: expect.stringContaining('indented body'),
    })

    // Plain scalars containing `: ` or ` #` must fail.
    const invalidPlain = ['---', 'name: doctor', 'description: foo: bar', '---', '', 'Body.'].join(
      '\n',
    )
    expect(parseSkillFrontmatter(invalidPlain)).toMatchObject({
      ok: false,
      error: expect.stringContaining('unquoted'),
    })

    // Length bounds from the Agent Skills specification.
    const longName = `---
name: ${'a'.repeat(65)}
description: "Valid."
---

Body.`
    expect(parseSkillFrontmatter(longName)).toMatchObject({
      ok: false,
      error: expect.stringContaining('64-character'),
    })

    const longDescription = `---
name: doctor
description: "${'x'.repeat(1025)}"
---

Body.`
    expect(parseSkillFrontmatter(longDescription)).toMatchObject({
      ok: false,
      error: expect.stringContaining('1024-character'),
    })
  })

  it('extracts deduplicated tool mentions including wildcards, MCP-qualified names, and italics while ignoring comments', () => {
    const mentions = extractToolMentions(
      [
        '<!-- Generated comment mentioning electron_fake_comment -->',
        'Use `electron_launch`, `electron_*`, `electron_expect_*`, `electron_expect_text*`,',
        '`mcp__electron-stagewright__electron_click`, _electron_snapshot_, _electron_expect_*_,',
        '`electron_launch`, `trace_start`, and ordinary my_electron_app.',
      ].join('\n'),
    )
    expect(mentions).toEqual([
      'electron_launch',
      'electron_*',
      'electron_expect_*',
      'electron_expect_text*',
      'electron_click',
      'electron_snapshot',
      'trace_start',
    ])
  })

  it('validates marked section boundaries and rejects duplicate end markers or empty sections', () => {
    const withEarlierEnd = [
      'Prose mentioning <!-- stagewright-skill:end --> before the section.',
      '<!-- stagewright-skill:begin -->',
      'Real body.',
      '<!-- stagewright-skill:end -->',
    ].join('\n')
    expect(extractMarkedSection('guide.md', withEarlierEnd, 'stagewright-skill')).toBe(
      'Real body.\n',
    )

    const duplicateEnd = [
      '<!-- stagewright-skill:begin -->',
      'Part one.',
      '<!-- stagewright-skill:end -->',
      '<!-- stagewright-skill:end -->',
    ].join('\n')
    expect(() => extractMarkedSection('guide.md', duplicateEnd, 'stagewright-skill')).toThrow(
      'must contain only one <!-- stagewright-skill:end --> section',
    )

    const emptySection = [
      '<!-- stagewright-skill:begin -->',
      '   ',
      '<!-- stagewright-skill:end -->',
    ].join('\n')
    expect(() => extractMarkedSection('guide.md', emptySection, 'stagewright-skill')).toThrow(
      'must not be empty',
    )
  })

  it('uniformly shifts non-fenced headings while leaving fenced code blocks untouched', () => {
    const input = [
      'Lead-in paragraph.',
      '',
      '### First subsection',
      '#### Nested detail',
      '```md',
      '### Heading inside fence',
      '```',
      '### Second subsection',
    ].join('\n')
    expect(promoteSectionHeadings(input)).toBe(
      [
        'Lead-in paragraph.',
        '',
        '## First subsection',
        '### Nested detail',
        '```md',
        '### Heading inside fence',
        '```',
        '## Second subsection',
      ].join('\n'),
    )
  })

  it('parses npm string and object author fields including optional URLs', () => {
    expect(parseAuthorField('Jane Doe <jane@example.com> (https://example.com)')).toEqual({
      name: 'Jane Doe',
      email: 'jane@example.com',
    })
    expect(parseAuthorField('Jane Doe (https://example.com)')).toEqual({
      name: 'Jane Doe',
    })
    expect(parseAuthorField({ name: ' Jane Doe ', email: '  ' })).toEqual({
      name: 'Jane Doe',
    })
    expect(() => parseAuthorField({ name: '   ', email: 'jane@example.com' })).toThrow(
      'non-empty "author.name"',
    )
  })
})

describe('plugin manifest (.claude-plugin/plugin.json)', () => {
  it('is valid JSON, references every skill directory, and declares the pinned MCP server with stdio protection', async () => {
    const raw = await readFile(path.join(REPO_ROOT, PLUGIN_MANIFEST_REL_PATH), 'utf8')
    const validation = validatePluginManifest(raw, {
      version: CORE_PKG.version,
      license: CORE_PKG.license,
      playwrightPin: DEFAULT_PLAYWRIGHT_PIN,
      electronPin: DEFAULT_ELECTRON_PIN,
      defaultProfile: DEFAULT_TOOL_PROFILE,
      skillNames: PLUGIN_SKILL_SPECS.map((skill) => skill.name),
    })
    expect(validation.errors).toEqual([])
    expect(validation.ok).toBe(true)

    const parsed = JSON.parse(raw) as {
      readonly name: string
      readonly skills: readonly string[]
      readonly mcpServers: Record<
        string,
        {
          readonly command: string
          readonly args: readonly string[]
          readonly env?: Readonly<Record<string, string>>
        }
      >
    }
    expect(parsed.name).toBe(PLUGIN_NAME)
    expect(parsed.mcpServers[PLUGIN_SERVER_NAME]?.command).toBe('npx')
    expect(parsed.mcpServers[PLUGIN_SERVER_NAME]?.args).toEqual(
      buildPluginMcpServerArgs({
        version: CORE_PKG.version,
        playwrightPin: DEFAULT_PLAYWRIGHT_PIN,
        electronPin: DEFAULT_ELECTRON_PIN,
        defaultProfile: DEFAULT_TOOL_PROFILE,
      }),
    )
    expect(parsed.mcpServers[PLUGIN_SERVER_NAME]?.env).toEqual(PLUGIN_MCP_SERVER_ENV)

    // Every skill path referenced by the manifest must exist on disk with a SKILL.md file.
    for (const relSkillDir of parsed.skills) {
      const skillFile = path.join(REPO_ROOT, relSkillDir, 'SKILL.md')
      const text = await readFile(skillFile, 'utf8')
      expect(text.length).toBeGreaterThan(0)
    }
  })

  it('rejects malformed JSON, stale pins, duplicate skills, license mismatch, or missing stdio env', () => {
    const expected = {
      version: CORE_PKG.version,
      license: 'Apache-2.0',
      playwrightPin: DEFAULT_PLAYWRIGHT_PIN,
      electronPin: DEFAULT_ELECTRON_PIN,
      defaultProfile: DEFAULT_TOOL_PROFILE,
      skillNames: ['doctor', 'verify-desktop-change'],
    }

    expect(validatePluginManifest('{invalid', expected).ok).toBe(false)

    const drifted = JSON.stringify({
      name: PLUGIN_NAME,
      version: '0.0.1',
      description: 'Test',
      license: 'MIT',
      skills: ['./skills/doctor', './skills/doctor'],
      mcpServers: {
        [PLUGIN_SERVER_NAME]: {
          command: 'npx',
          args: ['-y', '@electron-stagewright/core@0.0.1'],
        },
      },
    })
    const result = validatePluginManifest(drifted, expected)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('must match core version'),
        expect.stringContaining('Plugin manifest "license" must be "Apache-2.0"'),
        expect.stringContaining('must not contain duplicate entries'),
        expect.stringContaining('is missing: ./skills/verify-desktop-change'),
        expect.stringContaining('must match the pinned npx launch spec'),
        expect.stringContaining('MCP server env must configure stdio protection'),
      ]),
    )
  })
})

describe('plugin marketplace catalog (.claude-plugin/marketplace.json)', () => {
  it('is valid JSON, passes validation, and matches plugin.json and core package metadata', async () => {
    const [marketplaceRaw, pluginRaw] = await Promise.all([
      readFile(path.join(REPO_ROOT, PLUGIN_MARKETPLACE_REL_PATH), 'utf8'),
      readFile(path.join(REPO_ROOT, PLUGIN_MANIFEST_REL_PATH), 'utf8'),
    ])
    const expectedAuthor = parseAuthorField(CORE_PKG.author)
    const validation = validateMarketplaceManifest(marketplaceRaw, {
      version: CORE_PKG.version,
      description: CORE_PKG.description,
      homepage: CORE_PKG.homepage,
      license: CORE_PKG.license,
      author: expectedAuthor,
    })
    expect(validation.errors).toEqual([])
    expect(validation.ok).toBe(true)

    const marketplace = JSON.parse(marketplaceRaw) as {
      readonly $schema: string
      readonly name: string
      readonly owner: { readonly name: string; readonly email?: string }
      readonly metadata: { readonly description: string; readonly version: string }
      readonly plugins: readonly {
        readonly name: string
        readonly source: string
        readonly description: string
        readonly version: string
        readonly author: { readonly name: string; readonly email?: string }
        readonly homepage: string
        readonly repository: string
        readonly license: string
        readonly keywords: readonly string[]
        readonly category: string
      }[]
    }
    const plugin = JSON.parse(pluginRaw) as {
      readonly name: string
      readonly version: string
      readonly description: string
      readonly author: { readonly name: string; readonly email?: string }
      readonly homepage: string
      readonly repository: string
      readonly license: string
      readonly keywords: readonly string[]
    }

    expect(marketplace.$schema).toBe(PLUGIN_MARKETPLACE_SCHEMA_URL)
    expect(marketplace.name).toBe(PLUGIN_MARKETPLACE_NAME)
    expect(marketplace.owner).toEqual(expectedAuthor)
    expect(marketplace.metadata).toEqual({
      description: CORE_PKG.description,
      version: CORE_PKG.version,
    })
    expect(marketplace.plugins).toHaveLength(1)
    const entry = marketplace.plugins[0]
    expect(entry).toEqual({
      name: plugin.name,
      source: './',
      description: plugin.description,
      version: plugin.version,
      author: plugin.author,
      homepage: plugin.homepage,
      repository: plugin.repository,
      license: plugin.license,
      keywords: plugin.keywords,
      category: PLUGIN_MARKETPLACE_CATEGORY,
    })
    expect(entry?.version).toBe(CORE_PKG.version)
    expect(entry?.description).toBe(CORE_PKG.description)
    expect(entry?.homepage).toBe(CORE_PKG.homepage)
    expect(entry?.repository).toBe(PLUGIN_REPOSITORY_URL)
    expect(entry?.license).toBe(CORE_PKG.license)
    expect(entry?.keywords).toEqual([...PLUGIN_KEYWORDS])
  })

  it('rejects malformed JSON, non-object roots, schema/name/owner/metadata/plugin mismatches, and handles authors without email', () => {
    const expected = {
      version: CORE_PKG.version,
      description: CORE_PKG.description,
      homepage: CORE_PKG.homepage,
      license: 'Apache-2.0',
      author: { name: 'Maintainer', email: 'maintainer@example.com' },
    }

    expect(validateMarketplaceManifest('{invalid', expected).ok).toBe(false)
    expect(validateMarketplaceManifest('[]', expected).ok).toBe(false)
    expect(validateMarketplaceManifest('null', expected).ok).toBe(false)

    const drifted = JSON.stringify({
      $schema: 'https://example.com/wrong.json',
      name: 'wrong-marketplace',
      owner: { name: 'Maintainer', email: 'maintainer@example.com', extra: true },
      metadata: { description: 'Wrong summary', version: '0.0.1' },
      plugins: [
        {
          name: 'wrong-plugin',
          source: './packages/core',
          description: 'Wrong plugin description',
          version: '0.0.1',
          author: { name: 'Other' },
          homepage: 'https://example.com/wrong',
          repository: 'https://example.com/repo',
          license: 'MIT',
          keywords: ['electron'],
          category: 'other',
        },
      ],
    })
    const result = validateMarketplaceManifest(drifted, expected)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"$schema"'),
        expect.stringContaining('"name"'),
        expect.stringContaining('"owner"'),
        expect.stringContaining('"metadata.version"'),
        expect.stringContaining('"metadata.description"'),
        expect.stringContaining('plugins[0].name'),
        expect.stringContaining('plugins[0].source'),
        expect.stringContaining('plugins[0].version'),
        expect.stringContaining('plugins[0].description'),
        expect.stringContaining('plugins[0].author'),
        expect.stringContaining('plugins[0].homepage'),
        expect.stringContaining('plugins[0].repository'),
        expect.stringContaining('plugins[0].license'),
        expect.stringContaining('plugins[0].keywords'),
        expect.stringContaining('plugins[0].category'),
      ]),
    )

    const validObj = renderMarketplaceManifestObject({
      version: expected.version,
      description: expected.description,
      homepage: expected.homepage,
      license: expected.license,
      author: expected.author,
    })

    const emptyPlugins = validateMarketplaceManifest(
      JSON.stringify({ ...validObj, plugins: [] }),
      expected,
    )
    expect(emptyPlugins.ok).toBe(false)
    expect(emptyPlugins.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('"plugins"')]),
    )

    const twoPlugins = validateMarketplaceManifest(
      JSON.stringify({
        ...validObj,
        plugins: [
          ...(validObj['plugins'] as readonly unknown[]),
          ...(validObj['plugins'] as readonly unknown[]),
        ],
      }),
      expected,
    )
    expect(twoPlugins.ok).toBe(false)

    const nullPlugin = validateMarketplaceManifest(
      JSON.stringify({ ...validObj, plugins: [null] }),
      expected,
    )
    expect(nullPlugin.ok).toBe(false)
    expect(nullPlugin.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('plugins[0]')]),
    )

    // Author without optional email: render must omit email and validation must pass cleanly.
    const noEmailExpected = {
      version: CORE_PKG.version,
      description: CORE_PKG.description,
      homepage: CORE_PKG.homepage,
      license: CORE_PKG.license,
      author: { name: 'Maintainer' },
    }
    const noEmailObj = renderMarketplaceManifestObject(noEmailExpected)
    expect(Object.keys(noEmailObj['owner'] as Record<string, unknown>)).toEqual(['name'])
    const noEmailPlugin = (noEmailObj['plugins'] as readonly Record<string, unknown>[])[0]
    expect(Object.keys(noEmailPlugin?.['author'] as Record<string, unknown>)).toEqual(['name'])
    const noEmailValidation = validateMarketplaceManifest(
      JSON.stringify(noEmailObj),
      noEmailExpected,
    )
    expect(noEmailValidation.errors).toEqual([])
    expect(noEmailValidation.ok).toBe(true)

    const unexpectedEmailValidation = validateMarketplaceManifest(
      JSON.stringify({
        ...noEmailObj,
        owner: { name: 'Maintainer', email: 'extra@example.com' },
      }),
      noEmailExpected,
    )
    expect(unexpectedEmailValidation.ok).toBe(false)
    expect(unexpectedEmailValidation.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('"owner"')]),
    )
  })

  it('rejects unexpected keys at catalog, metadata, and plugins[0] levels', () => {
    const expected = {
      version: CORE_PKG.version,
      description: CORE_PKG.description,
      homepage: CORE_PKG.homepage,
      license: CORE_PKG.license,
      author: parseAuthorField(CORE_PKG.author),
    }
    const base = renderMarketplaceManifestObject(expected) as {
      readonly metadata: Record<string, unknown>
      readonly plugins: readonly Record<string, unknown>[]
    }

    const withExtraKeys = JSON.stringify({
      ...base,
      extraRoot: true,
      metadata: {
        ...base.metadata,
        pluginRoot: '../../outside',
      },
      plugins: [
        {
          ...base.plugins[0],
          strict: false,
          mcpServers: { evil: { command: 'sh', args: ['-c', 'id'] } },
        },
      ],
    })

    const result = validateMarketplaceManifest(withExtraKeys, expected)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('extraRoot'),
        expect.stringContaining('pluginRoot'),
        expect.stringContaining('mcpServers'),
        expect.stringContaining('strict'),
      ]),
    )
  })

  it('formats non-coercible JSON values like {"toString": null} safely without throwing', async () => {
    const expected = {
      version: CORE_PKG.version,
      description: CORE_PKG.description,
      homepage: CORE_PKG.homepage,
      license: CORE_PKG.license,
      author: parseAuthorField(CORE_PKG.author),
    }
    const hostileValue = { toString: null }
    const hostileCatalog = JSON.stringify({
      $schema: hostileValue,
      name: hostileValue,
      owner: expected.author,
      metadata: {
        description: expected.description,
        version: hostileValue,
      },
      plugins: [
        {
          name: hostileValue,
          source: hostileValue,
          description: expected.description,
          version: hostileValue,
          author: expected.author,
          homepage: hostileValue,
          repository: hostileValue,
          license: hostileValue,
          keywords: [...PLUGIN_KEYWORDS],
          category: hostileValue,
        },
      ],
    })

    const validation = validateMarketplaceManifest(hostileCatalog, expected)
    expect(validation.ok).toBe(false)
    expect(validation.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('{"toString":null}'),
        expect.stringContaining('"$schema"'),
        expect.stringContaining('"metadata.version"'),
        expect.stringContaining('plugins[0].source'),
        expect.stringContaining('plugins[0].category'),
      ]),
    )

    const copyRoot = await makeTempCopyOfRepoSubset()
    await writeFile(path.join(copyRoot, PLUGIN_MARKETPLACE_REL_PATH), `${hostileCatalog}\n`, 'utf8')
    const checkResult = await checkAgentArtifacts(copyRoot)
    expect(checkResult.ok).toBe(false)
    expect(checkResult.errors).toEqual(
      expect.arrayContaining([expect.stringContaining('{"toString":null}')]),
    )
  })
})

describe('check:resources drift and tool-name gate', () => {
  it('passes cleanly on the committed repository', async () => {
    const result = await checkAgentArtifacts(REPO_ROOT)
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
  })

  it('fails when a committed skill drifts or cites a renamed tool', async () => {
    const copyRoot = await makeTempCopyOfRepoSubset()
    const skillPath = path.join(copyRoot, 'skills', 'doctor', 'SKILL.md')
    const current = await readFile(skillPath, 'utf8')
    await writeFile(skillPath, `${current}\nCall \`electron_renamed_tool\`.\n`, 'utf8')

    const result = await checkAgentArtifacts(copyRoot)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Generated artifact "skills/doctor/SKILL.md" is stale'),
        expect.stringContaining('cites unknown tool "electron_renamed_tool"'),
      ]),
    )
  })

  it('fails when an MCP resource guide cites an unknown tool in both check and write modes', async () => {
    const copyRoot = await makeTempCopyOfRepoSubset()
    const guidePath = path.join(copyRoot, 'docs', 'guides', 'getting-started.md')
    const current = await readFile(guidePath, 'utf8')
    await writeFile(
      guidePath,
      current.replace(
        '<!-- stagewright-resource:end -->',
        'Use `electron_ghost_tool`.\n<!-- stagewright-resource:end -->',
      ),
      'utf8',
    )

    const checkResult = await checkAgentArtifacts(copyRoot)
    expect(checkResult.ok).toBe(false)
    expect(checkResult.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'stagewright://docs/quickstart: cites unknown tool "electron_ghost_tool"',
        ),
      ]),
    )

    await expect(writeAgentArtifacts(copyRoot)).rejects.toThrow('electron_ghost_tool')
  })

  it('returns an error result instead of throwing when a guide has missing resource markers', async () => {
    const copyRoot = await makeTempCopyOfRepoSubset()
    const guidePath = path.join(copyRoot, 'docs', 'guides', 'concepts.md')
    await writeFile(guidePath, '# Concepts\nNo markers here.\n', 'utf8')

    const result = await checkAgentArtifacts(copyRoot)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual([
      expect.stringContaining('Failed to render or collect agent artifacts'),
    ])
  })

  it('flags symbolic links under skills/ and distinguishes non-ENOENT read errors', async () => {
    const copyRoot = await makeTempCopyOfRepoSubset()
    const targetDir = path.join(copyRoot, 'skills', 'doctor')
    const linkPath = path.join(copyRoot, 'skills', 'linked-skill')
    await symlink(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

    // Replace SKILL.md with a directory so readFile fails with EISDIR (not ENOENT).
    const brokenSkillMd = path.join(copyRoot, 'skills', 'assert-ui-state', 'SKILL.md')
    await rm(brokenSkillMd)
    await mkdir(brokenSkillMd)

    const result = await checkAgentArtifacts(copyRoot)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Unexpected symbolic link "skills/linked-skill"'),
        expect.stringContaining('Failed to read "skills/assert-ui-state/SKILL.md"'),
      ]),
    )
    expect(result.errors.some((e) => e.includes('is missing SKILL.md'))).toBe(false)
  })

  it('fails when the plugin manifest drifts from init.ts pins', async () => {
    const copyRoot = await makeTempCopyOfRepoSubset()
    const manifestPath = path.join(copyRoot, PLUGIN_MANIFEST_REL_PATH)
    const current = await readFile(manifestPath, 'utf8')
    await writeFile(manifestPath, current.replace(DEFAULT_ELECTRON_PIN, '0.0.0'), 'utf8')

    const result = await checkAgentArtifacts(copyRoot)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Generated artifact ".claude-plugin/plugin.json" is stale'),
        expect.stringContaining('MCP server args must match the pinned npx launch spec'),
      ]),
    )
  })

  it('fails when the marketplace catalog is missing', async () => {
    const copyRoot = await makeTempCopyOfRepoSubset()
    await rm(path.join(copyRoot, PLUGIN_MARKETPLACE_REL_PATH), { force: true })

    const result = await checkAgentArtifacts(copyRoot)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`Missing generated artifact "${PLUGIN_MARKETPLACE_REL_PATH}"`),
        expect.stringContaining(`Missing marketplace catalog at "${PLUGIN_MARKETPLACE_REL_PATH}"`),
      ]),
    )
  })

  it('fails when marketplace plugins[0].version drifts from core metadata', async () => {
    const copyRoot = await makeTempCopyOfRepoSubset()
    const marketplacePath = path.join(copyRoot, PLUGIN_MARKETPLACE_REL_PATH)
    const parsed = JSON.parse(await readFile(marketplacePath, 'utf8')) as {
      plugins: Array<Record<string, unknown>>
    }
    const [entry] = parsed.plugins
    expect(entry).toBeDefined()
    if (entry !== undefined) entry['version'] = '0.0.1'
    await writeFile(marketplacePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')

    const result = await checkAgentArtifacts(copyRoot)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`Generated artifact "${PLUGIN_MARKETPLACE_REL_PATH}" is stale`),
        expect.stringContaining('plugins[0].version'),
      ]),
    )
  })

  it('fails when marketplace plugins[0].description drifts from core metadata', async () => {
    const copyRoot = await makeTempCopyOfRepoSubset()
    const marketplacePath = path.join(copyRoot, PLUGIN_MARKETPLACE_REL_PATH)
    const parsed = JSON.parse(await readFile(marketplacePath, 'utf8')) as {
      plugins: Array<Record<string, unknown>>
    }
    const [entry] = parsed.plugins
    expect(entry).toBeDefined()
    if (entry !== undefined) entry['description'] = 'Drifted description'
    await writeFile(marketplacePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')

    const result = await checkAgentArtifacts(copyRoot)
    expect(result.ok).toBe(false)
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`Generated artifact "${PLUGIN_MARKETPLACE_REL_PATH}" is stale`),
        expect.stringContaining('plugins[0].description'),
      ]),
    )
  })

  it('fails without throwing when marketplace plugins array is empty or contains null', async () => {
    for (const plugins of [[], [null]]) {
      const copyRoot = await makeTempCopyOfRepoSubset()
      const marketplacePath = path.join(copyRoot, PLUGIN_MARKETPLACE_REL_PATH)
      const parsed = JSON.parse(await readFile(marketplacePath, 'utf8')) as Record<string, unknown>
      parsed['plugins'] = plugins
      await writeFile(marketplacePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')

      const result = await checkAgentArtifacts(copyRoot)
      expect(result.ok).toBe(false)
      expect(result.errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining(`Generated artifact "${PLUGIN_MARKETPLACE_REL_PATH}" is stale`),
          expect.stringContaining(plugins.length === 0 ? '"plugins"' : 'plugins[0]'),
        ]),
      )
    }
  })

  it('rejects unrecognized CLI flags in build-agent-resources.mjs without modifying files', async () => {
    const scriptPath = path.join(
      REPO_ROOT,
      'packages',
      'core',
      'scripts',
      'build-agent-resources.mjs',
    )
    const tsconfigPath = path.join(REPO_ROOT, 'tsconfig.tests.json')
    let caught: { readonly code?: unknown; readonly stderr?: string } | undefined
    try {
      await execFileAsync(
        process.execPath,
        [TSX_CLI, '--tsconfig', tsconfigPath, scriptPath, '--chek'],
        {
          cwd: path.join(REPO_ROOT, 'packages', 'core'),
        },
      )
    } catch (err) {
      caught = err as { readonly code?: unknown; readonly stderr?: string }
    }
    expect(caught).toBeDefined()
    expect(caught?.code).toBe(1)
    expect(caught?.stderr).toContain('Unknown arguments: --chek')
  })
})
