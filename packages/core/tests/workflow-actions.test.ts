import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url))
const REPOSITORY_ROOT = path.resolve(TEST_DIRECTORY, '../../..')
const WORKFLOWS_DIRECTORY = path.join(REPOSITORY_ROOT, '.github', 'workflows')

const NODE_24_ACTION_REFS = new Map([
  ['actions/cache', 'v5'],
  ['actions/checkout', 'v6'],
  ['actions/deploy-pages', 'v5'],
  ['actions/setup-node', 'v6'],
  ['actions/upload-artifact', 'v7'],
  ['actions/upload-pages-artifact', 'v5'],
  ['pnpm/action-setup', 'v6'],
])

const ACTION_REFERENCE =
  /uses:\s*["']?([^@"'\s]+)@([^"'#\s]+)["']?(?:[ \t]+#[ \t]*(v\d+\.\d+\.\d+))?/g

function actionReferences(workflow: string): ReadonlyArray<{
  readonly action: string
  readonly ref: string
  readonly version: string | undefined
}> {
  return [...workflow.matchAll(ACTION_REFERENCE)].flatMap((match) => {
    const [, action, ref, version] = match
    return action === undefined || ref === undefined ? [] : [{ action, ref, version }]
  })
}

async function readWorkflows(): Promise<
  ReadonlyArray<{ readonly file: string; readonly workflow: string }>
> {
  const files = (await readdir(WORKFLOWS_DIRECTORY))
    .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
    .sort()
  return Promise.all(
    files.map(async (file) => ({
      file,
      workflow: clean(await readFile(path.join(WORKFLOWS_DIRECTORY, file), 'utf8')),
    })),
  )
}

const USES = /\buses['"]?\s*:/
const PINNED = /^\s*(?:- )?uses: [A-Za-z0-9][\w-]*\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/

/** Normalize line endings and blank out comment lines. */
function clean(text: string): string {
  return text.replaceAll('\r\n', '\n').replace(/^[ \t]*#.*$/gm, '')
}

function unpinnedUses(text: string): readonly string[] {
  return clean(text)
    .split('\n')
    .filter((line) => USES.test(line) && !PINNED.test(line))
    .map((line) => line.trim())
}

const SHA = '0123456789abcdef0123456789abcdef01234567'

describe('GitHub Actions runtime policy', () => {
  it('labels repository-owned JavaScript actions with Node 24-backed majors', async () => {
    const observed = new Set<string>()

    for (const { file, workflow } of await readWorkflows()) {
      for (const { action, ref, version } of actionReferences(workflow)) {
        if (!action.startsWith('actions/') && action !== 'pnpm/action-setup') continue
        expect(
          NODE_24_ACTION_REFS.has(action),
          `${file} must register ${action} in the audited Node runtime allowlist`,
        ).toBe(true)
        observed.add(action)
        expect(ref, `${file} must pin ${action} to a commit SHA`).toMatch(/^[0-9a-f]{40}$/)
        expect(
          version?.split('.')[0],
          `${file} must use ${action} ${NODE_24_ACTION_REFS.get(action)}`,
        ).toBe(NODE_24_ACTION_REFS.get(action))
      }
    }

    expect(observed).toEqual(new Set(NODE_24_ACTION_REFS.keys()))
  })

  it('audits quoted action declarations instead of silently skipping them', () => {
    expect(
      actionReferences(
        ['- uses: "actions/checkout@v4"', "- uses: 'pnpm/action-setup@v3'"].join('\n'),
      ),
    ).toEqual([
      { action: 'actions/checkout', ref: 'v4', version: undefined },
      { action: 'pnpm/action-setup', ref: 'v3', version: undefined },
    ])
  })

  it('captures complete action refs and takes versions only from a same-line comment', () => {
    expect(
      actionReferences(
        [
          '- uses: actions/checkout@v6.0.0',
          '- uses: actions/setup-node@main',
          '- uses: actions/cache@0123456789abcdef',
          '# v5.1.0',
          `- uses: actions/upload-artifact@${SHA} # v7.0.2`,
        ].join('\n'),
      ),
    ).toEqual([
      { action: 'actions/checkout', ref: 'v6.0.0', version: undefined },
      { action: 'actions/setup-node', ref: 'main', version: undefined },
      { action: 'actions/cache', ref: '0123456789abcdef', version: undefined },
      { action: 'actions/upload-artifact', ref: SHA, version: 'v7.0.2' },
    ])
  })

  it('runs the test matrix on the Node line .nvmrc names', async () => {
    const workflow = await readFile(path.join(WORKFLOWS_DIRECTORY, 'ci.yml'), 'utf8')

    expect(workflow).toContain('node-version-file: .nvmrc')
    expect(workflow).toContain('check-latest: true')
  })

  it('runs the freshness warning on main and schedule but deploys Pages only from a main push', async () => {
    const workflow = await readFile(path.join(WORKFLOWS_DIRECTORY, 'docs-site.yml'), 'utf8')

    expect(workflow).toContain('run: pnpm docs:freshness')
    expect(workflow).toContain(
      "if: vars.DOCS_SITE_DEPLOY_ENABLED == 'true' && github.event_name == 'push' && github.ref == 'refs/heads/main'",
    )
  })

  it('keeps published startup measurement manual, cross-platform, and artifact-backed', async () => {
    const workflow = await readFile(path.join(WORKFLOWS_DIRECTORY, 'startup-benchmark.yml'), 'utf8')

    expect(workflow).toContain('workflow_dispatch:')
    expect(workflow).toContain('os: [ubuntu-latest, macos-latest, windows-latest]')
    expect(workflow).toContain('node-version-file: .nvmrc')
    expect(workflow).toContain('pnpm bench:startup')
    expect(workflow).toMatch(/actions\/upload-artifact@[0-9a-f]{40} # v7\./)
    expect(workflow).toContain('path: output/startup-*')
    expect(workflow.match(/type: choice/g)).toHaveLength(3)
    expect(workflow).toContain('COLD_RUNS: ${{ inputs.cold_runs }}')
    expect(workflow).toContain('--cold-runs "$COLD_RUNS"')
    expect(workflow).not.toContain('pull_request:')
    expect(workflow).not.toContain('push:')
  })
})

describe('workflow supply-chain guard', () => {
  it('pins every action and reusable workflow to a commit SHA with a version comment', async () => {
    const workflows = await readWorkflows()

    expect(workflows.some(({ workflow }) => USES.test(workflow))).toBe(true)
    expect(
      workflows.flatMap(({ file, workflow }) =>
        unpinnedUses(workflow).map((line) => `${file}: ${line}`),
      ),
      'use `owner/action@<40-hex SHA> # vX.Y.Z`',
    ).toEqual([])
  })

  it.each([
    ['a tag', '- uses: actions/checkout@v6'],
    ['a reusable workflow tag', '    uses: owner/repo/.github/workflows/reusable.yml@v1'],
    ['a docker image', '- uses: docker://alpine:3.22'],
    ['a SHA without its version', `- uses: actions/checkout@${SHA}`],
  ])('rejects %s', (_label, workflow) => {
    expect(unpinnedUses(workflow)).toHaveLength(1)
  })

  it('accepts pinned references and ignores commented-out ones and unrelated keys', () => {
    expect(
      unpinnedUses(
        [
          `- uses: actions/checkout@${SHA} # v6.1.0`,
          `    uses: owner/repo/.github/workflows/reusable.yml@${SHA} # v1.16.1`,
          '# - uses: actions/checkout@v6',
          'statuses: write',
        ].join('\r\n'),
      ),
    ).toEqual([])
  })

  it('checks the pinned mcp-publisher archive before extracting it', async () => {
    const workflow = clean(
      await readFile(path.join(WORKFLOWS_DIRECTORY, 'mcp-registry.yml'), 'utf8'),
    )

    expect(workflow).toMatch(/MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+\n/)
    expect(workflow).toMatch(/MCP_PUBLISHER_SHA256: [0-9a-f]{64}\n/)
    expect(workflow).toMatch(
      /curl -fsSL [^|]*-o "\$\{archive\}" [^|]*\/\$\{MCP_PUBLISHER_VERSION\}\/[^|]*\n\s*echo "\$\{MCP_PUBLISHER_SHA256\} {2}\$\{archive\}" \| sha256sum --check --strict\n\s*tar -xzf "\$\{archive\}" mcp-publisher\n/,
    )
  })
})
