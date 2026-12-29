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

// A regression guard, not a sandbox: it trusts version comments and knows only these download forms.
const USES = /\buses['"]?\s*:/
const PINNED = /^\s*(?:- )?uses: [A-Za-z0-9][\w-]*\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/
const DOWNLOAD =
  /\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|gh release download)\b/i
const OUTPUT_FILE = /\s(?:-[a-z]*o|--output|-OutFile)[ =]+["']?([^\s"'-][^\s"']*)/i
const PIPE = /(?<!\|)\|(?!\|)/
const CHECKSUM = 'sha256sum --check --strict'
/** An `||` fallback other than a final failing `exit`. */
const IGNORED_FAILURE = /\|\|(?!\s*exit(?: [1-9])?\s*$)/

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

/** Downloads whose next mention of the saved file is not a checksum that can fail the step. */
function unverifiedDownloads(text: string): readonly string[] {
  return clean(text)
    .replace(/^([ \t]*(?:- )?)name:.*$/gm, '$1')
    .replace(/\\\n\s*/g, ' ')
    .split(/^\s*- /m)
    .flatMap((step) => {
      const commands = step.split(/\n|&&|;/)
      return commands.filter((command, index) => {
        if (!DOWNLOAD.test(command)) return false
        const file = OUTPUT_FILE.exec(command)?.[1]
        if (file === undefined || PIPE.test(command)) return true
        const nextUse = commands.slice(index + 1).find((later) => later.includes(file))
        return nextUse === undefined || !nextUse.includes(CHECKSUM) || IGNORED_FAILURE.test(nextUse)
      })
    })
    .map((command) => command.trim())
}

/** Pins where one version maps to several SHAs, or one SHA is labelled as several versions. */
function conflictingPins(workflow: string): readonly string[] {
  const pins = actionReferences(clean(workflow)).map(({ action, ref, version }) => ({
    label: `${action.split('/', 2).join('/')} ${version}`,
    ref,
  }))
  const conflicts = pins.filter((pin) =>
    pins.some((other) => (other.label === pin.label) !== (other.ref === pin.ref)),
  )
  return [...new Set(conflicts.map(({ label, ref }) => `${label} ${ref}`))]
}

const SHA = '0123456789abcdef0123456789abcdef01234567'
const OTHER_SHA = '89abcdef0123456789abcdef0123456789abcdef'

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

  it('labels each pinned SHA with one version across all workflows', async () => {
    const workflows = await readWorkflows()

    expect(conflictingPins(workflows.map(({ workflow }) => workflow).join('\n'))).toEqual([])
  })

  it.each([
    [
      'one version at two SHAs',
      [`actions/checkout@${SHA} # v6.1.0`, `actions/checkout@${OTHER_SHA} # v6.1.0`],
    ],
    [
      'one SHA for two actions',
      [`actions/checkout@${SHA} # v6.1.0`, `actions/setup-node@${SHA} # v6.5.0`],
    ],
    [
      'one SHA for two versions',
      [`actions/cache@${SHA} # v5.1.0`, `actions/cache/restore@${SHA} # v5.0.0`],
    ],
  ])('rejects %s', (_label, references) => {
    expect(conflictingPins(references.map((ref) => `- uses: ${ref}`).join('\n'))).toHaveLength(2)
  })

  it('accepts repeated pins and several actions from one repository', () => {
    expect(
      conflictingPins(
        [
          `- uses: actions/cache@${SHA} # v5.1.0`,
          `- uses: actions/cache/restore@${SHA} # v5.1.0`,
          `- uses: actions/checkout@${OTHER_SHA} # v6.1.0`,
          `- uses: actions/checkout@${OTHER_SHA} # v6.1.0`,
        ].join('\r\n'),
      ),
    ).toEqual([])
  })

  it('follows each recognized download command with a checksum of the saved file', async () => {
    expect(
      (await readWorkflows()).flatMap(({ file, workflow }) =>
        unverifiedDownloads(workflow).map((line) => `${file}: ${line}`),
      ),
      `save the download with -o and name that file in a \`${CHECKSUM}\` line before using it`,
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
      `- run: |\n    curl -fsSLo a.tgz https://x.test/a\n    # echo "digest  a.tgz" | ${CHECKSUM}`,
    ],
    [
      'a checksum in a different step',
      `    - run: |\n        curl -fsSLo a.tgz https://x.test/a\n    - run: echo "digest  a.tgz" | ${CHECKSUM}`,
    ],
    [
      'a checksum after the file is used',
      `- run: |\n    curl -fsSLo a.tgz https://x.test/a\n    tar -xzf a.tgz\n    echo "digest  a.tgz" | ${CHECKSUM}`,
    ],
    [
      'a use chained to the download',
      `- run: |\n    curl -fsSLo a.tgz https://x.test/a && tar -xzf a.tgz\n    echo "digest  a.tgz" | ${CHECKSUM}`,
    ],
    [
      'a checksum whose failure is ignored',
      `- run: |\n    curl -fsSLo a.tgz https://x.test/a\n    echo "digest  a.tgz" | ${CHECKSUM} || true`,
    ],
    [
      'a checksum whose failure exits with success',
      `- run: |\n    curl -fsSLo a.tgz https://x.test/a\n    echo "digest  a.tgz" | ${CHECKSUM} || exit 0`,
    ],
    [
      'a pipe on the command that saves the file',
      `- run: |\n    curl -fsSLo a.tgz https://x.test/a | sh a.tgz\n    echo "digest  a.tgz" | ${CHECKSUM}`,
    ],
    [
      'a checksum of only the other download',
      `- run: |\n    curl -fsSLo a.tgz https://x.test/a\n    curl -fsSLo b.sh https://x.test/b\n    echo "digest  a.tgz" | ${CHECKSUM}\n    sh b.sh`,
    ],
    [
      'a pipe from standard output',
      `- run: |\n    curl -fsSL -o - https://x.test/i | sh\n    ${CHECKSUM} sums`,
    ],
    ['a PowerShell pipe', '- run: irm https://x.test/i | iex'],
  ])('rejects a download with %s', (_label, workflow) => {
    expect(unverifiedDownloads(workflow)).toHaveLength(1)
  })

  it('accepts a download saved to a file and verified in the same step', () => {
    expect(
      unverifiedDownloads(
        [
          '- name: Download a with curl',
          '  run: |',
          '    curl -fsSL -o a.tgz \\',
          '      https://x.test/a.tgz || exit 1',
          `    echo "digest  a.tgz" | ${CHECKSUM} || exit 1`,
          '    tar -xzf a.tgz',
        ].join('\r\n'),
      ),
    ).toEqual([])
  })
})
