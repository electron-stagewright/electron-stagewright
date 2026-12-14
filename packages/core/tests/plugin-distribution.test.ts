/**
 * Verification suite for Stagewright's plugin manifest (`.claude-plugin/plugin.json`), bundled
 * Agent Skills (`skills/<name>/SKILL.md`), and the generator/drift-check pipeline in
 * `packages/core/scripts/build-agent-resources.mjs`.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import {
  PLUGIN_MANIFEST_REL_PATH,
  PLUGIN_NAME,
  PLUGIN_SERVER_NAME,
  PLUGIN_SKILL_SPECS,
  checkAgentArtifacts,
  collectLiveToolNames,
  extractToolMentions,
  parseSkillFrontmatter,
  validatePluginManifest,
  validateSkillContent,
} from '../scripts/plugin-bundle.js'
import { DEFAULT_ELECTRON_PIN, DEFAULT_PLAYWRIGHT_PIN } from '../src/init.js'
import { DEFAULT_TOOL_PROFILE } from '../src/tools/profiles.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const CORE_PKG = JSON.parse(
  await readFile(path.join(REPO_ROOT, 'packages', 'core', 'package.json'), 'utf8'),
) as { readonly version: string }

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
    cp(path.join(REPO_ROOT, '.prettierrc'), path.join(dir, '.prettierrc')),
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

  it('rejects a skill citing a renamed or non-existent tool', async () => {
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
      '1. Call `trace_removed_tool` and `electron_nope_*`.',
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

  it('extracts deduplicated tool mentions including wildcard prefixes', () => {
    const mentions = extractToolMentions(
      'Use `electron_launch`, `electron_expect_*`, `electron_launch`, and `trace_start`.',
    )
    expect(mentions).toEqual(['electron_launch', 'electron_expect_', 'trace_start'])
  })
})

describe('plugin manifest (.claude-plugin/plugin.json)', () => {
  it('is valid JSON, references every skill directory, and declares the pinned MCP server', async () => {
    const raw = await readFile(path.join(REPO_ROOT, PLUGIN_MANIFEST_REL_PATH), 'utf8')
    const validation = validatePluginManifest(raw, {
      version: CORE_PKG.version,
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
        { readonly command: string; readonly args: readonly string[] }
      >
    }
    expect(parsed.name).toBe(PLUGIN_NAME)
    expect(parsed.mcpServers[PLUGIN_SERVER_NAME]?.command).toBe('npx')
    expect(parsed.mcpServers[PLUGIN_SERVER_NAME]?.args).toContain('--app-root')
    expect(parsed.mcpServers[PLUGIN_SERVER_NAME]?.args).toContain('.')

    // Every skill path referenced by the manifest must exist on disk with a SKILL.md file.
    for (const relSkillDir of parsed.skills) {
      const skillFile = path.join(REPO_ROOT, relSkillDir, 'SKILL.md')
      const text = await readFile(skillFile, 'utf8')
      expect(text.length).toBeGreaterThan(0)
    }
  })

  it('rejects malformed JSON, stale pins, missing skills, or missing MCP server config', () => {
    const expected = {
      version: CORE_PKG.version,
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
      skills: ['./skills/doctor'],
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
        expect.stringContaining('is missing: ./skills/verify-desktop-change'),
        expect.stringContaining('must match the pinned npx launch spec'),
      ]),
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
})
