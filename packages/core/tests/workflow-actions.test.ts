import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url))
const REPOSITORY_ROOT = path.resolve(TEST_DIRECTORY, '../../..')
const WORKFLOWS_DIRECTORY = path.join(REPOSITORY_ROOT, '.github', 'workflows')
const ACTIONS_DIRECTORY = path.join(REPOSITORY_ROOT, '.github', 'actions')

const NODE_24_ACTION_REFS = new Map([
  ['actions/cache', 'v5'],
  ['actions/checkout', 'v6'],
  ['actions/deploy-pages', 'v5'],
  ['actions/setup-node', 'v6'],
  ['actions/upload-artifact', 'v7'],
  ['actions/upload-pages-artifact', 'v5'],
  ['pnpm/action-setup', 'v6'],
])

function actionReferences(workflow: string): ReadonlyArray<{
  readonly action: string
  readonly ref: string
}> {
  return [...workflow.matchAll(/uses:\s*["']?([^@"'\s]+)@([^"'#\s]+)["']?/g)].flatMap((match) => {
    const action = match[1]
    const ref = match[2]
    return action === undefined || ref === undefined ? [] : [{ action, ref }]
  })
}

async function findActionManifests(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const manifests: string[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      manifests.push(...(await findActionManifests(full)))
    } else if (entry.isFile() && /^action\.ya?ml$/.test(entry.name)) {
      manifests.push(full)
    }
  }
  return manifests
}

/** Extract the body of every `run:` scalar (inline, plain multi-line, or block) from a workflow or action YAML. */
function extractRunBlocks(yaml: string): string[] {
  const lines = yaml.replace(/\r\n/g, '\n').split('\n')
  const blocks: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const match = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line)
    if (match === null) continue
    const baseIndent = (match[1] ?? '').length + (line.trimStart().startsWith('- ') ? 2 : 0)
    const rest = (match[2] ?? '').trim()
    const isBlockScalar = /^[|>](?:[+-]?\d*|\d+[+-]?)(?:\s+#.*)?$/.test(rest)
    const bodyLines: string[] = isBlockScalar || rest === '' || rest.startsWith('#') ? [] : [rest]
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextLine = lines[j] ?? ''
      if (nextLine.trim() === '') {
        bodyLines.push('')
        continue
      }
      const nextIndent = nextLine.length - nextLine.trimStart().length
      if (nextIndent <= baseIndent) break
      bodyLines.push(nextLine)
      i = j
    }
    blocks.push(bodyLines.join('\n'))
  }
  return blocks
}

describe('GitHub Actions runtime policy', () => {
  it('pins repository-owned JavaScript actions to Node 24-backed majors', async () => {
    const workflowFiles = (await readdir(WORKFLOWS_DIRECTORY))
      .filter((file) => file.endsWith('.yml') || file.endsWith('.yaml'))
      .sort()
    const actionManifests = await findActionManifests(ACTIONS_DIRECTORY)
    expect(actionManifests.length).toBeGreaterThan(0)
    const observed = new Set<string>()

    const filesToAudit = [
      ...workflowFiles.map((file) => ({
        label: file,
        filePath: path.join(WORKFLOWS_DIRECTORY, file),
      })),
      ...actionManifests.map((filePath) => ({
        label: path.relative(REPOSITORY_ROOT, filePath),
        filePath,
      })),
    ]

    for (const { label, filePath } of filesToAudit) {
      const workflow = await readFile(filePath, 'utf8')
      for (const { action, ref } of actionReferences(workflow)) {
        if (!action.startsWith('actions/') && action !== 'pnpm/action-setup') continue
        expect(
          NODE_24_ACTION_REFS.has(action),
          `${label} must register ${action} in the audited Node runtime allowlist`,
        ).toBe(true)
        observed.add(action)
        expect(ref, `${label} must use ${action}@${NODE_24_ACTION_REFS.get(action)}`).toBe(
          NODE_24_ACTION_REFS.get(action),
        )
      }
    }

    expect(observed).toEqual(new Set(NODE_24_ACTION_REFS.keys()))
  })

  it('forbids ${{ ... }} expression interpolation inside run blocks of composite actions', async () => {
    const actionManifests = await findActionManifests(ACTIONS_DIRECTORY)
    expect(actionManifests.length).toBeGreaterThan(0)
    for (const filePath of actionManifests) {
      const yaml = await readFile(filePath, 'utf8')
      const runBlocks = extractRunBlocks(yaml)
      expect(runBlocks.length, filePath).toBeGreaterThan(0)
      for (const block of runBlocks) {
        expect(block, `${path.relative(REPOSITORY_ROOT, filePath)} run block`).not.toContain('${{')
      }
    }
  })

  it('extracts block scalars with trailing comments and plain multi-line run scalars', () => {
    const commentedBlock = [
      'steps:',
      '  - name: Commented block',
      '    run: | # inline yaml comment',
      '      echo "${{ inputs.version }}"',
      '    shell: bash',
    ].join('\n')
    expect(extractRunBlocks(commentedBlock).join('\n')).toContain('${{ inputs.version }}')

    const plainMultiline = [
      'steps:',
      '  - name: Plain multiline',
      '    run:',
      '      echo "${{ inputs.version }}"',
      '    shell: bash',
    ].join('\n')
    expect(extractRunBlocks(plainMultiline).join('\n')).toContain('${{ inputs.version }}')

    const plainContinued = [
      'steps:',
      '  - name: Plain continued',
      '    run: echo ok',
      '      && echo "${{ inputs.version }}"',
      '    shell: bash',
    ].join('\n')
    expect(extractRunBlocks(plainContinued).join('\n')).toContain('${{ inputs.version }}')

    const indentBeforeChomp = [
      'steps:',
      '  - name: Indent before chomp',
      '    run: |2- # indent indicator before chomp',
      '      echo "${{ inputs.version }}"',
      '    shell: bash',
      '  - name: Folded indent before chomp',
      '    run: >2+',
      '      echo "${{ inputs.version }}"',
      '    shell: bash',
    ].join('\n')
    const indentBlocks = extractRunBlocks(indentBeforeChomp)
    expect(indentBlocks).toHaveLength(2)
    expect(indentBlocks[0]).not.toContain('|2-')
    expect(indentBlocks[0]).toContain('${{ inputs.version }}')
    expect(indentBlocks[1]).not.toContain('>2+')
    expect(indentBlocks[1]).toContain('${{ inputs.version }}')
  })

  it('audits quoted action declarations instead of silently skipping them', () => {
    expect(
      actionReferences(
        ['- uses: "actions/checkout@v4"', "- uses: 'pnpm/action-setup@v3'"].join('\n'),
      ),
    ).toEqual([
      { action: 'actions/checkout', ref: 'v4' },
      { action: 'pnpm/action-setup', ref: 'v3' },
    ])
  })

  it('captures complete action refs so semver, branches, and SHAs cannot masquerade as majors', () => {
    expect(
      actionReferences(
        [
          '- uses: actions/checkout@v6.0.0',
          '- uses: actions/setup-node@main',
          '- uses: actions/cache@0123456789abcdef',
        ].join('\n'),
      ),
    ).toEqual([
      { action: 'actions/checkout', ref: 'v6.0.0' },
      { action: 'actions/setup-node', ref: 'main' },
      { action: 'actions/cache', ref: '0123456789abcdef' },
    ])
  })

  it('runs the test matrix on the Node line .nvmrc names', async () => {
    const workflow = await readFile(path.join(WORKFLOWS_DIRECTORY, 'ci.yml'), 'utf8')

    expect(workflow).toContain('node-version-file: .nvmrc')
    expect(workflow).toContain('check-latest: true')
    expect(workflow).toContain('timeout-minutes:')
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
    expect(workflow).toContain('actions/upload-artifact@v7')
    expect(workflow).toContain('path: output/startup-*')
    expect(workflow.match(/type: choice/g)).toHaveLength(3)
    expect(workflow).toContain('COLD_RUNS: ${{ inputs.cold_runs }}')
    expect(workflow).toContain('--cold-runs "$COLD_RUNS"')
    expect(workflow).not.toContain('pull_request:')
    expect(workflow).not.toContain('push:')
  })
})
