/**
 * Tests for the tool-reference generator:
 *
 * 1. Unit — `renderToolReference` over a synthetic manifest: grouping by operation type, the ToC
 *    (incl. underscore-preserving anchors), parameter tables (required flag, enum + pipe escaping),
 *    the "no parameters" case, the eval-gate mark, and determinism.
 * 2. Sync — the committed `TOOL-REFERENCE.md` equals what the live manifest renders RIGHT NOW, so a
 *    tool added/changed without running `pnpm docs:tools` fails CI (the bench `--check` analog).
 */

import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { afterAll, describe, expect, it } from 'vite-plus/test'

import {
  discoverWorkspacePlugins,
  generateToolReferences,
  isDirectExecution,
  parseCliArgs,
  runCli,
} from '../src/manifest/gen-tool-reference.js'
import {
  renderPluginToolReference,
  renderToolReference,
  type PluginToolCatalogEntry,
} from '../src/manifest/tool-reference.js'
import type { ToolManifestEntry } from '../src/server/dispatcher.js'
import type { ToolProfile } from '../src/tools/profiles.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const REFERENCE_PATH = path.join(REPO_ROOT, 'TOOL-REFERENCE.md')
const PLUGIN_REFERENCE_PATH = path.join(REPO_ROOT, 'docs', 'reference', 'plugin-tool-reference.md')

const MANIFEST: readonly ToolManifestEntry[] = [
  {
    name: 'demo_click',
    title: 'Click it',
    description: 'Click the target.',
    annotations: {},
    operationType: 'command',
    inputJsonSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector.' },
        ref: { type: 'number', description: 'Snapshot ref.' },
        button: { enum: ['left', 'right'], description: 'Which button: left | right.' },
      },
      required: ['selector'],
    },
  },
  {
    name: 'demo_status',
    description: 'Report status.',
    annotations: {},
    operationType: 'query',
    inputJsonSchema: { type: 'object', properties: {} },
  },
  {
    name: 'demo_eval',
    description: 'Run code.',
    annotations: {},
    operationType: 'eval',
    requiresEvalFlag: true,
    evalTarget: 'renderer',
    inputJsonSchema: {
      type: 'object',
      properties: { code: { type: 'string', description: 'JS to run.' } },
      required: ['code'],
    },
  },
]

describe('renderToolReference', () => {
  const md = renderToolReference(MANIFEST)

  it('opens with the generated-do-not-edit header and a tool count', () => {
    expect(md.startsWith('# Tool reference')).toBe(true)
    expect(md).toContain('do not edit by hand')
    expect(md).toContain('The server exposes 3 tools across 3 operation types')
  })

  it('groups tools under per-operation-type headings, sorted', () => {
    const order = ['## Command tools', '## Eval tools', '## Query tools'].map((h) => md.indexOf(h))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b)) // appear in sorted order
  })

  it('builds a contents list with GitHub-style anchors', () => {
    expect(md).toContain('- [Command tools](#command-tools) (1)')
    expect(md).toContain('- [Eval tools](#eval-tools) (1)')
  })

  it('preserves underscores in anchors so multi-word operation types link correctly', () => {
    const withUnderscore = renderToolReference([
      {
        name: 'demo_info',
        description: 'x',
        annotations: {},
        operationType: 'window_info',
        inputJsonSchema: {},
      },
    ])
    expect(withUnderscore).toContain('(#window_info-tools)')
    expect(withUnderscore).toContain('## Window_info tools')
  })

  it('renders a parameter table with the required flag and escaped enum pipes', () => {
    expect(md).toContain('| `selector` | string | yes |')
    expect(md).toContain('| `ref` | number | no |')
    // enum renders as a pipe-joined union, escaped so it cannot break the table column.
    expect(md).toContain('left \\| right')
    // a pipe inside a description is escaped too.
    expect(md).toContain('Which button: left \\| right.')
  })

  it('marks eval-gated tools and notes the flag in the summary', () => {
    expect(md).toContain('Tools marked with a "Requires `--allow-eval…`" label')
    expect(md).toContain('Operation: `eval` · Requires `--allow-eval=renderer`')
  })

  it('shows a no-parameters note for a tool with an empty schema', () => {
    expect(md).toContain('_No parameters._')
  })

  it('is deterministic (same manifest renders identically)', () => {
    expect(renderToolReference(MANIFEST)).toBe(md)
    // input order must not matter — a reversed manifest renders the same.
    expect(renderToolReference([...MANIFEST].reverse())).toBe(md)
  })

  it('renders --tool-profile badges and plugin-reference link when options are supplied', () => {
    const profilesByTool = new Map<string, readonly ToolProfile[]>([
      ['demo_click', ['minimal', 'essential', 'testing', 'debug', 'full']],
      ['demo_status', ['debug', 'full']],
      ['demo_eval', ['minimal', 'essential', 'testing', 'debug', 'full']],
    ])
    const enriched = renderToolReference(MANIFEST, {
      profilesByTool,
      pluginReferencePath: 'docs/reference/plugin-tool-reference.md',
    })
    expect(enriched).toContain('`--tool-profile`')
    expect(enriched).toContain('[Plugin tool reference](docs/reference/plugin-tool-reference.md)')
    expect(enriched).toContain(
      '- Operation: `command` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`',
    )
    expect(enriched).toContain('- Operation: `query` · Profiles: `debug`, `full`')
    expect(enriched).toContain(
      '- Operation: `eval` · Requires `--allow-eval=renderer` · Profiles: `minimal`, `essential`, `testing`, `debug`, `full`',
    )
  })
})

const SYNTHETIC_PLUGINS: readonly PluginToolCatalogEntry[] = [
  {
    dirName: 'plugin-zeta',
    packageName: '@electron-stagewright/plugin-zeta',
    namespace: 'zeta',
    description: 'Zeta diagnostic plugin.',
    cliAliases: ['zeta', 'z-alias'],
    readmePath: '../../packages/plugin-zeta/README.md',
    requirements: {
      evalTargets: ['main'],
      transportCapabilities: ['supportsMainEval'],
    },
    errorCodes: ['zeta.UNSUPPORTED', 'zeta.FAILED'],
    tools: [
      {
        name: 'zeta_probe',
        title: 'Run zeta probe',
        description: 'Inspect main state.',
        annotations: {},
        operationType: 'eval',
        requiresEvalFlag: true,
        evalTarget: 'main',
        inputJsonSchema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Probe target | mode.' },
          },
          required: ['target'],
        },
      },
    ],
  },
  {
    dirName: 'plugin-alpha',
    packageName: '@electron-stagewright/plugin-alpha',
    namespace: 'alpha',
    cliAliases: ['alpha'],
    tools: [
      {
        name: 'alpha_ping',
        description: 'Ping alpha.',
        annotations: {},
        operationType: 'query',
        inputJsonSchema: { type: 'object', properties: {} },
      },
    ],
  },
]

const INTROSPECTION_ENTRY: ToolManifestEntry = {
  name: 'electron_plugins',
  title: 'List loaded plugins',
  description: 'List loaded plugins.',
  annotations: {},
  operationType: 'query',
  inputJsonSchema: { type: 'object', properties: {} },
}

describe('renderPluginToolReference', () => {
  const md = renderPluginToolReference(SYNTHETIC_PLUGINS, {
    introspectionTool: INTROSPECTION_ENTRY,
  })

  it('renders header, summary counts, cross-links, and clean contents anchors', () => {
    expect(md.startsWith('# Plugin tool reference')).toBe(true)
    expect(md).toContain('do not edit by hand')
    expect(md).toContain('2 namespaced tools across 2 first-party plugins')
    expect(md).toContain('[Tool reference](../../TOOL-REFERENCE.md)')
    expect(md).toContain('[Load, configure, and diagnose plugins](../guides/plugins.md)')
    expect(md).toContain(
      '- [plugin-alpha](#plugin-alpha) — `@electron-stagewright/plugin-alpha` (1 tool)',
    )
    expect(md).toContain(
      '- [plugin-zeta](#plugin-zeta) — `@electron-stagewright/plugin-zeta` (1 tool)',
    )
    expect(md).toContain('- [Plugin introspection](#plugin-introspection) (`electron_plugins`)')
  })

  it('renders per-plugin metadata, requirements, error codes, and tool schemas cleanly', () => {
    expect(md).toContain('## plugin-zeta')
    expect(md).toContain('Zeta diagnostic plugin.')
    expect(md).toContain(
      '- Package: `@electron-stagewright/plugin-zeta` ([README](../../packages/plugin-zeta/README.md))',
    )
    expect(md).toContain(
      '- Enable: `--plugin z-alias`, `--plugin zeta` (or `--plugin @electron-stagewright/plugin-zeta`)',
    )
    expect(md).toContain('- Namespace: `zeta` (`zeta_*`)')
    expect(md).toContain(
      '- Requirements: eval targets `main`; transport capabilities `supportsMainEval`',
    )
    expect(md).toContain('- Error codes: `zeta.FAILED`, `zeta.UNSUPPORTED`')
    expect(md).toContain('### `zeta_probe`')
    expect(md).toContain('- Operation: `eval` · Requires `--allow-eval=main`')
    expect(md).toContain('| `target` | string | yes | Probe target \\| mode. |')

    // Optional fields omitted cleanly for plugin-alpha.
    const alphaSection = md.slice(md.indexOf('## plugin-alpha'), md.indexOf('## plugin-zeta'))
    expect(alphaSection).not.toContain('- Requirements:')
    expect(alphaSection).not.toContain('- Error codes:')
    expect(alphaSection).toContain('_No parameters._')

    // Introspection section included at the end.
    expect(md).toContain('## Plugin introspection')
    expect(md).toContain('### `electron_plugins`')
  })

  it('is deterministic regardless of input plugin, alias, error-code, or tool order', () => {
    const reversed = renderPluginToolReference([...SYNTHETIC_PLUGINS].reverse(), {
      introspectionTool: INTROSPECTION_ENTRY,
    })
    expect(reversed).toBe(md)
  })

  it('escapes raw angle-bracket placeholders outside inline code spans in prose', () => {
    const withPlaceholder = renderPluginToolReference([
      {
        dirName: 'plugin-budget',
        packageName: '@electron-stagewright/plugin-budget',
        namespace: 'budget',
        description: 'Inspect <app> budgets via `--plugin <name|path>`.',
        tools: [
          {
            name: 'budget_measure',
            description: 'Returns unavailable?: { <metric>: reason } with `--flag <arg>`.',
            annotations: {},
            operationType: 'query',
            inputJsonSchema: {
              type: 'object',
              properties: {
                key: { type: 'string', description: 'Map <key> outside `<code>`.' },
              },
            },
          },
        ],
      },
    ])
    expect(withPlaceholder).toContain('Inspect &lt;app&gt; budgets via `--plugin <name|path>`.')
    expect(withPlaceholder).toContain(
      'Returns unavailable?: { &lt;metric&gt;: reason } with `--flag <arg>`.',
    )
    expect(withPlaceholder).toContain('| `key` | string | no | Map &lt;key&gt; outside `<code>`. |')
    expect(withPlaceholder).not.toContain('{ <metric>:')
  })
})

describe('gen-tool-reference CLI and workspace discovery', () => {
  const tempDirs: string[] = []
  afterAll(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  it('parses valid CLI options and fails closed on unknown flags or malformed arguments', () => {
    expect(parseCliArgs([])).toMatchObject({ check: false, writePluginDoc: true })
    expect(parseCliArgs(['--check'])).toMatchObject({ check: true, writePluginDoc: true })
    expect(
      parseCliArgs(['--check', '--out', 'a.md', '--plugin-out=b.md', '--repo-root', '/repo']),
    ).toMatchObject({
      check: true,
      writePluginDoc: true,
    })
    expect(parseCliArgs(['custom.md'])).toMatchObject({ check: false, writePluginDoc: false })

    expect(() => parseCliArgs(['--bogus'])).toThrow(/Unknown option/i)
    expect(() => parseCliArgs(['--out'])).toThrow(/Missing value/i)
    expect(() => parseCliArgs(['--out', 'a.md', 'extra.md'])).toThrow(/Unexpected argument/i)
    expect(() => parseCliArgs(['--check', 'b.md', '--out', 'a.md'])).toThrow(/combine|--out/i)
    expect(() => parseCliArgs(['b.md', '--out=a.md'])).toThrow(/combine|--out/i)
    expect(() => parseCliArgs(['first.md', 'second.md'])).toThrow(/Unexpected argument/i)
  })

  it('recognizes direct execution through symlinked entrypoints and directories', async () => {
    const baseDir = await makeTempDir('sw-direct-exec-')
    const realDir = path.join(baseDir, 'real')
    await mkdir(realDir, { recursive: true })
    const realScript = path.join(realDir, 'gen.ts')
    await writeFile(realScript, '// entry\n', 'utf8')
    const linkDir = path.join(baseDir, 'linked-dir')
    await symlink(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    const linkFile = path.join(baseDir, 'linked-gen.ts')
    await symlink(realScript, linkFile)

    const metaUrl = pathToFileURL(realScript).href
    expect(isDirectExecution(metaUrl, path.join(linkDir, 'gen.ts'))).toBe(true)
    expect(isDirectExecution(metaUrl, linkFile)).toBe(true)
    expect(isDirectExecution(metaUrl, path.join(baseDir, 'missing.ts'))).toBe(false)
    expect(isDirectExecution(metaUrl, undefined)).toBe(false)
  })

  it('rejects a symlinked packages directory escaping repoRoot', async () => {
    const outsideRoot = await makeTempDir('sw-outside-pkgs-')
    const outsidePlugin = path.join(outsideRoot, 'plugin-escape')
    await mkdir(path.join(outsidePlugin, 'dist'), { recursive: true })
    await writeFile(
      path.join(outsidePlugin, 'package.json'),
      JSON.stringify({ name: '@electron-stagewright/plugin-escape' }),
      'utf8',
    )
    await writeFile(
      path.join(outsidePlugin, 'dist', 'index.js'),
      'export default { name: "escape", version: "0.0.1", tools: [] }\n',
      'utf8',
    )

    const repoRoot = await makeTempDir('sw-symlink-packages-root-')
    await symlink(
      outsideRoot,
      path.join(repoRoot, 'packages'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    await expect(discoverWorkspacePlugins(repoRoot)).rejects.toThrow(
      /symlink|real directory|escapes/i,
    )
  })

  it('rejects non-object package.json and mismatched or injected plugin package names', async () => {
    const nullJsonRoot = await makeTempDir('sw-null-pkgjson-')
    const nullPlugin = path.join(nullJsonRoot, 'packages', 'plugin-null')
    await mkdir(nullPlugin, { recursive: true })
    await writeFile(path.join(nullPlugin, 'package.json'), 'null', 'utf8')
    await expect(discoverWorkspacePlugins(nullJsonRoot)).rejects.toThrow(/Invalid package\.json/i)

    const arrayJsonRoot = await makeTempDir('sw-array-pkgjson-')
    const arrayPlugin = path.join(arrayJsonRoot, 'packages', 'plugin-arr')
    await mkdir(arrayPlugin, { recursive: true })
    await writeFile(path.join(arrayPlugin, 'package.json'), '[]', 'utf8')
    await expect(discoverWorkspacePlugins(arrayJsonRoot)).rejects.toThrow(/Invalid package\.json/i)

    const injectedRoot = await makeTempDir('sw-injected-name-')
    const injectedPlugin = path.join(injectedRoot, 'packages', 'plugin-evil')
    await mkdir(path.join(injectedPlugin, 'dist'), { recursive: true })
    await writeFile(
      path.join(injectedPlugin, 'package.json'),
      JSON.stringify({ name: '@electron-stagewright/plugin-evil`\n## injected' }),
      'utf8',
    )
    await writeFile(
      path.join(injectedPlugin, 'dist', 'index.js'),
      'export default { name: "evil", version: "0.0.1", tools: [] }\n',
      'utf8',
    )
    await expect(discoverWorkspacePlugins(injectedRoot)).rejects.toThrow(/Invalid package name/i)
  })

  it('surfaces src/index.ts runtime errors instead of falling back to stale dist/index.js', async () => {
    const brokenRoot = await makeTempDir('sw-broken-src-')
    const brokenPlugin = path.join(brokenRoot, 'packages', 'plugin-broken')
    await mkdir(path.join(brokenPlugin, 'src'), { recursive: true })
    await mkdir(path.join(brokenPlugin, 'dist'), { recursive: true })
    await writeFile(
      path.join(brokenPlugin, 'package.json'),
      JSON.stringify({ name: '@electron-stagewright/plugin-broken' }),
      'utf8',
    )
    await writeFile(
      path.join(brokenPlugin, 'src', 'index.ts'),
      'throw new Error("broken src runtime error")\n',
      'utf8',
    )
    await writeFile(
      path.join(brokenPlugin, 'dist', 'index.js'),
      'export default { name: "broken", version: "0.0.1", tools: [] }\n',
      'utf8',
    )
    await expect(discoverWorkspacePlugins(brokenRoot)).rejects.toThrow(/broken src runtime error/)
  })

  it('fails closed when workspace has zero plugins or symlinked plugin directories', async () => {
    const emptyRoot = await makeTempDir('sw-empty-workspace-')
    await mkdir(path.join(emptyRoot, 'packages'), { recursive: true })
    await expect(discoverWorkspacePlugins(emptyRoot)).rejects.toThrow(/No first-party/)

    // Private plugin packages are ignored; symlinked plugin directories are never followed.
    const privatePkg = path.join(emptyRoot, 'packages', 'plugin-private')
    await mkdir(privatePkg, { recursive: true })
    await writeFile(
      path.join(privatePkg, 'package.json'),
      JSON.stringify({ name: '@electron-stagewright/plugin-private', private: true }),
      'utf8',
    )
    const outsideTarget = await makeTempDir('sw-outside-plugin-')
    await writeFile(
      path.join(outsideTarget, 'package.json'),
      JSON.stringify({ name: '@electron-stagewright/plugin-symlinked' }),
      'utf8',
    )
    await symlink(
      outsideTarget,
      path.join(emptyRoot, 'packages', 'plugin-symlinked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    await expect(discoverWorkspacePlugins(emptyRoot)).rejects.toThrow(/No first-party/)
  })

  it('supports --check pass (including CRLF), drift detection, missing file, unknown flag, and empty workspace', async () => {
    const outDir = await makeTempDir('sw-gen-cli-')
    const coreOut = path.join(outDir, 'TOOL-REFERENCE.md')
    const pluginOut = path.join(outDir, 'plugin-tool-reference.md')

    // Unknown flag exits non-zero.
    const bogusErrors: string[] = []
    expect(await runCli(['--bogus'], { writeErr: (line) => bogusErrors.push(line) })).toBe(1)
    expect(bogusErrors.join('')).toMatch(/Unknown option/i)

    // Empty workspace fails closed and never writes an empty artifact.
    const emptyRoot = await makeTempDir('sw-empty-cli-')
    await mkdir(path.join(emptyRoot, 'packages'), { recursive: true })
    const emptyPluginOut = path.join(outDir, 'never-written.md')
    expect(
      await runCli(['--repo-root', emptyRoot, '--out', coreOut, '--plugin-out', emptyPluginOut], {
        writeErr: () => undefined,
      }),
    ).toBe(1)
    await expect(readFile(emptyPluginOut, 'utf8')).rejects.toThrow()

    // Missing files fail --check without creating them.
    expect(
      await runCli(
        ['--check', '--repo-root', REPO_ROOT, '--out', coreOut, '--plugin-out', pluginOut],
        { writeErr: () => undefined },
      ),
    ).toBe(1)

    // Write both files cleanly.
    expect(
      await runCli(['--repo-root', REPO_ROOT, '--out', coreOut, '--plugin-out', pluginOut], {
        writeErr: () => undefined,
      }),
    ).toBe(0)

    // --check passes when files match.
    expect(
      await runCli(
        ['--check', '--repo-root', REPO_ROOT, '--out', coreOut, '--plugin-out', pluginOut],
        { writeErr: () => undefined },
      ),
    ).toBe(0)

    // --check passes when on-disk files use Windows CRLF line endings.
    const coreContent = await readFile(coreOut, 'utf8')
    const pluginContent = await readFile(pluginOut, 'utf8')
    await writeFile(coreOut, coreContent.replace(/\n/g, '\r\n'), 'utf8')
    await writeFile(pluginOut, pluginContent.replace(/\n/g, '\r\n'), 'utf8')
    expect(
      await runCli(
        ['--check', '--repo-root', REPO_ROOT, '--out', coreOut, '--plugin-out', pluginOut],
        { writeErr: () => undefined },
      ),
    ).toBe(0)

    // Drift in plugin doc fails --check without overwriting the file.
    const driftedPlugin = `${pluginContent}\n<!-- drifted -->\n`
    await writeFile(pluginOut, driftedPlugin, 'utf8')
    const driftErrors: string[] = []
    expect(
      await runCli(
        ['--check', '--repo-root', REPO_ROOT, '--out', coreOut, '--plugin-out', pluginOut],
        { writeErr: (line) => driftErrors.push(line) },
      ),
    ).toBe(1)
    expect(driftErrors.join('')).toContain(pluginOut)
    expect(await readFile(pluginOut, 'utf8')).toBe(driftedPlugin)

    // Drift in core doc fails --check without overwriting the file.
    await writeFile(pluginOut, pluginContent, 'utf8')
    const driftedCore = `${coreContent}\n<!-- drifted -->\n`
    await writeFile(coreOut, driftedCore, 'utf8')
    expect(
      await runCli(
        ['--check', '--repo-root', REPO_ROOT, '--out', coreOut, '--plugin-out', pluginOut],
        { writeErr: () => undefined },
      ),
    ).toBe(1)
    expect(await readFile(coreOut, 'utf8')).toBe(driftedCore)
  }, 15_000)
})

describe('TOOL-REFERENCE.md and docs/reference/plugin-tool-reference.md are in sync', () => {
  it('both committed references match the live workspace manifests (run pnpm docs:tools if this fails)', async () => {
    const generated = await generateToolReferences(REPO_ROOT)
    // Normalise CRLF -> LF: git may check committed files out with CRLF on Windows
    // (core.autocrlf=true), but line-ending representation is not content drift.
    const coreOnDisk = (await readFile(REFERENCE_PATH, 'utf8')).replace(/\r\n/g, '\n')
    const pluginOnDisk = (await readFile(PLUGIN_REFERENCE_PATH, 'utf8')).replace(/\r\n/g, '\n')
    expect(coreOnDisk).toBe(generated.coreMarkdown)
    expect(pluginOnDisk).toBe(generated.pluginMarkdown)
    expect(pluginOnDisk).not.toContain('<metric>')
    expect(pluginOnDisk).toContain('&lt;metric&gt;')
  })
})
