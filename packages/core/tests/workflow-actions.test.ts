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

// A regression guard, not a sandbox: a node or python one-liner that downloads would evade it.
const USES = /\buses['"]?\s*:/
const PINNED = /^\s*(?:- )?uses: [A-Za-z0-9][\w-]*\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/
const DOWNLOAD = /\b(?:curl|wget|iwr|Invoke-WebRequest|gh release download)\b/i
const PIPED = /(?:^|[^|])\|(?!\|)|<\(|\$\(|`/
const CHECKSUM = 'sha256sum --check --strict'

/** Normalize line endings and blank out comment lines, keeping line numbers. */
function clean(text: string): string {
  return text.replaceAll('\r\n', '\n').replace(/^[ \t]*#.*$/gm, '')
}

function unpinnedUses(text: string): readonly string[] {
  return clean(text)
    .split('\n')
    .flatMap((line, index) =>
      USES.test(line) && !PINNED.test(line) ? [`${index + 1}: ${line.trim()}`] : [],
    )
}

function unverifiedDownloads(text: string): readonly string[] {
  return clean(text)
    .replace(/\\\n\s*/g, ' ')
    .split(/^\s*- /m)
    .flatMap((step) => {
      const downloads = step.split('\n').filter((line) => DOWNLOAD.test(line))
      return step.includes(CHECKSUM) ? downloads.filter((line) => PIPED.test(line)) : downloads
    })
    .map((line) => line.trim())
}

const SHA = '0123456789abcdef0123456789abcdef01234567'

describe('GitHub Actions runtime policy', () => {
  it('pins repository-owned JavaScript actions to Node 24-backed majors', async () => {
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
  it('pins every action and reusable workflow to a commit SHA with its version', async () => {
    const workflows = await readWorkflows()
    const uses = workflows.flatMap(({ workflow }) =>
      workflow.split('\n').filter((line) => USES.test(line)),
    )

    expect(workflows.length).toBeGreaterThan(0)
    expect(uses.length).toBeGreaterThan(0)
    expect(
      workflows.flatMap(({ file, workflow }) =>
        unpinnedUses(workflow).map((line) => `${file}:${line}`),
      ),
      'use `owner/action@<40-hex SHA> # vX.Y.Z`; extend this scan before adding a local action',
    ).toEqual([])
  })

  it('verifies every workflow download against a checksum before using it', async () => {
    expect(
      (await readWorkflows()).flatMap(({ file, workflow }) =>
        unverifiedDownloads(workflow).map((line) => `${file}: ${line}`),
      ),
      `save the download to a file and run \`${CHECKSUM}\` in the same step`,
    ).toEqual([])
  })

  it.each([
    ['a tag', '- uses: actions/checkout@v6'],
    ['a quoted value', `- uses: "actions/checkout@${SHA}" # v6.1.0`],
    ['a quoted key', `- "uses": actions/checkout@${SHA} # v6.1.0`],
    ['flow style', `- { uses: actions/checkout@${SHA} } # v6.1.0`],
    ['a docker image', '- uses: docker://alpine:3.22'],
    ['a local action', '- uses: ./local'],
    ['a reusable workflow tag', '    uses: owner/repo/.github/workflows/reusable.yml@v1'],
    ['a short SHA', '- uses: actions/checkout@0123456 # v6.1.0'],
    ['a SHA without its version', `- uses: actions/checkout@${SHA}`],
    ['a value on the next line', `- uses:\n    actions/checkout@${SHA} # v6.1.0`],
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

  it.each([
    ['a pipe into a shell', '- run: curl -fsSL https://x.test/i | sh'],
    [
      'a pipe with a checksum elsewhere in the step',
      `- run: |\n    curl -fsSL https://x.test/a | tar xz\n    ${CHECKSUM} sums`,
    ],
    [
      'a pipe after a continuation',
      `- run: |\n    curl -fsSL \\\n      https://x.test/a | tar xz\n    ${CHECKSUM} sums`,
    ],
    [
      'a pipe into the next line',
      `- run: |\n    curl -fsSL https://x.test/i |\n      sh\n    ${CHECKSUM} sums`,
    ],
    [
      'process substitution',
      `- run: |\n    bash <(curl -fsSL https://x.test/i)\n    ${CHECKSUM} sums`,
    ],
    [
      'a checksum only in a comment',
      `- run: |\n    # ${CHECKSUM} sums\n    curl -fsSLo a https://x.test/a`,
    ],
    [
      'a checksum in a different step',
      `    - run: |\n        curl -fsSLo a https://x.test/a\n    - run: ${CHECKSUM} sums`,
    ],
  ])('rejects a download with %s', (_label, workflow) => {
    expect(unverifiedDownloads(workflow)).toHaveLength(1)
  })

  it('accepts a download saved to a file and verified in the same step', () => {
    expect(
      unverifiedDownloads(
        [
          '- run: |',
          '    curl -fsSL -o a.tgz \\',
          '      https://x.test/a.tgz || exit 1',
          `    echo "digest  a.tgz" | ${CHECKSUM}`,
          '    tar -xzf a.tgz',
        ].join('\r\n'),
      ),
    ).toEqual([])
  })
})
