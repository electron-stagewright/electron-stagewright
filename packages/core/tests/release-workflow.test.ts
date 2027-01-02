import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml')
const SCRIPT = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'release-publish.mjs')).href
const SBOM_SCRIPT = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'release-sbom.mjs')).href

function extractWorkflowStep(workflow: string, stepName: string): string {
  const marker = `- name: ${stepName}`
  const start = workflow.indexOf(marker)
  if (start === -1) return ''
  const nextStep = workflow.indexOf('\n      - name:', start + marker.length)
  return nextStep === -1 ? workflow.slice(start) : workflow.slice(start, nextStep)
}

describe('trusted npm publishing release guard', () => {
  it('uses a protected OIDC workflow without a long-lived publish credential', async () => {
    const workflow = (await readFile(WORKFLOW, 'utf8')).replaceAll('\r\n', '\n')

    // Publishing is manual (see .github/RELEASING.md); the workflow is dispatch-only so cutting a
    // GitHub release never fires a publish that would fail without configured trusted publishers.
    expect(workflow).not.toContain('release:\n    types: [published]')
    expect(workflow).toContain('workflow_dispatch:')
    expect(workflow).toContain('id-token: write')
    expect(workflow).toContain('environment: npm-publish')
    expect(workflow).toContain('npm install --global npm@11.5.1')
    expect(workflow).toContain('pnpm verify')
    expect(workflow).toContain('xvfb-run --auto-servernum pnpm package:smoke')
    expect(workflow).toContain('scripts/release-publish.mjs --packages "$RELEASE_PACKAGES"')
    const workflowsDirectory = path.join(REPO_ROOT, '.github', 'workflows')
    const workflows = await Promise.all(
      (await readdir(workflowsDirectory))
        .filter((entry) => entry.endsWith('.yml') || entry.endsWith('.yaml'))
        .map((entry) => readFile(path.join(workflowsDirectory, entry), 'utf8')),
    )
    expect(workflows.join('\n')).not.toMatch(/(?:NPM|npm)_TOKEN/)
  })

  it('generates and preserves release SBOMs before packing or publishing', async () => {
    const workflow = (await readFile(WORKFLOW, 'utf8')).replaceAll('\r\n', '\n')
    const sbomCommand = 'scripts/release-sbom.mjs --packages "$RELEASE_PACKAGES"'
    const publishCommand = 'scripts/release-publish.mjs --packages "$RELEASE_PACKAGES"'

    const sbomIndex = workflow.indexOf(sbomCommand)
    const publishIndex = workflow.indexOf(publishCommand)
    expect(sbomIndex).toBeGreaterThan(-1)
    expect(publishIndex).toBeGreaterThan(sbomIndex)

    const preserveStep = extractWorkflowStep(workflow, 'Preserve release SBOMs')
    expect(preserveStep).toContain('actions/upload-artifact@v7')
    expect(preserveStep).toContain('path: output/sbom')
    expect(preserveStep).toContain('if-no-files-found: error')
    expect(preserveStep).not.toContain('if: always()')
  })

  it('orders first-party runtime dependencies and rejects unsafe release arguments', async () => {
    const release = await import(SCRIPT)
    const ordered = release.orderPackages([
      {
        name: '@electron-stagewright/plugin-example',
        firstPartyDependencies: ['@electron-stagewright/core'],
      },
      { name: '@electron-stagewright/core', firstPartyDependencies: [] },
    ])

    expect(ordered.map((pkg: { name: string }) => pkg.name)).toEqual([
      '@electron-stagewright/core',
      '@electron-stagewright/plugin-example',
    ])
    expect(() => release.parseReleaseArguments(['--publish', '--include-published'])).toThrow(
      '--include-published is dry-run only and cannot be combined with --publish',
    )
    expect(release.isSupportedNpmVersion('11.5.1')).toBe(true)
    expect(release.isSupportedNpmVersion('11.5.0')).toBe(false)
  })
})

describe('release SBOM generator', () => {
  it('validates CLI arguments, safe output directories, and pnpm sbom arguments', async () => {
    const sbom = await import(SBOM_SCRIPT)

    expect(sbom.parseSbomArguments([])).toEqual({
      packages: 'all',
      output: 'output/sbom',
    })
    expect(() => sbom.parseSbomArguments(['--unknown'])).toThrow('Unknown SBOM option')
    expect(() => sbom.parseSbomArguments(['--packages'])).toThrow('--packages requires a value')
    expect(() => sbom.parseSbomArguments(['--output', '--packages'])).toThrow(
      '--output requires a value',
    )
    expect(() => sbom.parseSbomArguments(['--packages', ''])).toThrow('--packages')

    expect(sbom.resolveSafeOutputDirectory('output/sbom', { root: REPO_ROOT })).toEqual({
      outputDirectory: path.join(REPO_ROOT, 'output', 'sbom'),
      isRepoOutput: true,
    })

    const externalTmp = path.join(os.tmpdir(), 'stagewright-sbom-unit-check')
    expect(sbom.resolveSafeOutputDirectory(externalTmp, { root: REPO_ROOT })).toEqual({
      outputDirectory: path.resolve(externalTmp),
      isRepoOutput: false,
    })

    expect(
      sbom.resolveSafeOutputDirectory('D:\\temp\\sbom', {
        root: 'C:\\repo',
        tmpDir: 'C:\\Users\\runner\\AppData\\Local\\Temp',
        pathImpl: path.win32,
      }),
    ).toEqual({
      outputDirectory: 'D:\\temp\\sbom',
      isRepoOutput: false,
    })

    for (const unsafePath of ['.', '..', 'packages', 'output', '/']) {
      expect(() => sbom.resolveSafeOutputDirectory(unsafePath, { root: REPO_ROOT })).toThrow()
    }
    expect(() => sbom.resolveSafeOutputDirectory(os.tmpdir(), { root: REPO_ROOT })).toThrow()
    expect(() =>
      sbom.resolveSafeOutputDirectory('D:\\', {
        root: 'C:\\repo',
        tmpDir: 'C:\\Users\\runner\\AppData\\Local\\Temp',
        pathImpl: path.win32,
      }),
    ).toThrow()
    expect(() => sbom.resolveSafeOutputDirectory('output/sbom-%s', { root: REPO_ROOT })).toThrow(
      '%',
    )
    for (const shellUnsafe of [
      'D:\\temp\\a&calc',
      'D:\\temp\\a|calc',
      'D:\\temp\\a^b',
      'D:\\temp\\a<b',
      'D:\\temp\\a>b',
      'D:\\temp\\a(b)',
      'D:\\temp\\a!b',
      'D:\\temp\\a"b',
      'D:\\temp\\a\nb',
      'D:\\temp\\a\rb',
      'D:\\temp\\a\0b',
    ]) {
      expect(
        () =>
          sbom.resolveSafeOutputDirectory(shellUnsafe, {
            root: 'C:\\repo',
            tmpDir: 'C:\\Users\\runner\\AppData\\Local\\Temp',
            pathImpl: path.win32,
          }),
        `expected unsafe shell/control path to be rejected: ${JSON.stringify(shellUnsafe)}`,
      ).toThrow()
    }

    expect(
      sbom.buildPnpmSbomArgs({
        format: 'cyclonedx',
        filterPackages: ['@electron-stagewright/core'],
        outPath: '/tmp/stagewright-sbom/sbom.cdx.json',
      }),
    ).toEqual([
      'sbom',
      '--prod',
      '--exclude-peers',
      '--fail-if-no-match',
      '--sbom-format',
      'cyclonedx',
      '--sbom-spec-version',
      '1.6',
      '--filter',
      '@electron-stagewright/core',
      '--out',
      '/tmp/stagewright-sbom/sbom.cdx.json',
    ])

    expect(() =>
      sbom.buildPnpmSbomArgs({
        format: 'cyclonedx',
        filterPackages: ['@electron-stagewright/core'],
        outPath: '/tmp/dir%20with-percent/sbom.cdx.json',
      }),
    ).toThrow('%')

    for (const unsafeOutPath of [
      'D:\\temp\\a&calc\\sbom.cdx.json',
      '/tmp/sbom\n.cdx.json',
      '/tmp/sbom\0.cdx.json',
      '/tmp/sbom|cat.cdx.json',
    ]) {
      expect(() =>
        sbom.buildPnpmSbomArgs({
          format: 'cyclonedx',
          filterPackages: ['@electron-stagewright/core'],
          outPath: unsafeOutPath,
        }),
      ).toThrow()
    }

    for (const unsafeFilter of ['--evil', '{.}...', '@scope/pkg;rm', 'foo..bar', '']) {
      expect(
        () =>
          sbom.buildPnpmSbomArgs({
            format: 'cyclonedx',
            filterPackages: [unsafeFilter],
            outPath: '/tmp/stagewright-sbom/sbom.cdx.json',
          }),
        `expected unsafe filter to be rejected: ${JSON.stringify(unsafeFilter)}`,
      ).toThrow()
    }

    const execOptions = sbom.buildPnpmSbomExecOptions()
    expect(execOptions.timeout).toBeGreaterThan(0)
    expect(execOptions.maxBuffer).toBeGreaterThanOrEqual(8 * 1024 * 1024)

    const validDigest = 'a'.repeat(64)
    expect(() => sbom.formatSha256Sums([])).toThrow()
    expect(() =>
      sbom.formatSha256Sums([
        { filename: 'sbom.cdx.json', digest: validDigest },
        { filename: 'sbom.cdx.json', digest: validDigest },
      ]),
    ).toThrow(/duplicate/i)
    for (const badName of [
      'sbom.cdx.json\n0000  injected',
      'sbom\r.cdx.json',
      'sbom\0.cdx.json',
      'sbom file.cdx.json',
      'sbom\t.cdx.json',
    ]) {
      expect(
        () => sbom.formatSha256Sums([{ filename: badName, digest: validDigest }]),
        `expected invalid checksum filename to be rejected: ${JSON.stringify(badName)}`,
      ).toThrow()
    }
  })

  it('rejects empty, unknown, private packages, percent paths, symlinks, symlinked external ancestors, and non-empty external directories without writing', async () => {
    const sbom = await import(SBOM_SCRIPT)
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'stagewright-sbom-guard-'))
    try {
      const emptyDir = path.join(scratch, 'empty')
      await expect(sbom.generateReleaseSboms({ packages: '', output: emptyDir })).rejects.toThrow()
      await expect(
        sbom.generateReleaseSboms({
          packages: '@electron-stagewright/does-not-exist',
          output: emptyDir,
        }),
      ).rejects.toThrow()
      await expect(
        sbom.generateReleaseSboms({ packages: '@electron-stagewright/bench', output: emptyDir }),
      ).rejects.toThrow()
      await expect(
        sbom.generateReleaseSboms({
          packages: '@electron-stagewright/core',
          output: path.join(scratch, 'dir-%s'),
        }),
      ).rejects.toThrow('%')

      const nonEmptyDir = path.join(scratch, 'non-empty')
      const sentinel = path.join(nonEmptyDir, 'keep.txt')
      await mkdir(nonEmptyDir, { recursive: true })
      await writeFile(sentinel, 'preserve me\n')
      await expect(
        sbom.generateReleaseSboms({
          packages: '@electron-stagewright/core',
          output: nonEmptyDir,
        }),
      ).rejects.toThrow(/empty/i)
      expect(await readFile(sentinel, 'utf8')).toBe('preserve me\n')

      const symlinkDir = path.join(scratch, 'link-out')
      await symlink(nonEmptyDir, symlinkDir)
      await expect(
        sbom.generateReleaseSboms({
          packages: '@electron-stagewright/core',
          output: symlinkDir,
        }),
      ).rejects.toThrow(/symlink/i)

      const repoEscapeLink = path.join(scratch, 'link-to-packages')
      await symlink(path.join(REPO_ROOT, 'packages'), repoEscapeLink)
      await expect(
        sbom.generateReleaseSboms({
          packages: '@electron-stagewright/core',
          output: path.join(repoEscapeLink, 'sbom-escape-test'),
        }),
      ).rejects.toThrow(/repository/i)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  })

  it(
    'emits flat CycloneDX 1.6, SPDX 2.3, per-package SBOMs, and verifiable bare-basename SHA256SUMS.txt',
    { timeout: 60_000 },
    async () => {
      const sbom = await import(SBOM_SCRIPT)
      const coreManifest = JSON.parse(
        await readFile(path.join(REPO_ROOT, 'packages', 'core', 'package.json'), 'utf8'),
      ) as { version: string }
      const a11yManifest = JSON.parse(
        await readFile(path.join(REPO_ROOT, 'packages', 'plugin-a11y', 'package.json'), 'utf8'),
      ) as { version: string }

      const outDir = await mkdtemp(path.join(os.tmpdir(), 'stagewright-sbom-e2e-'))
      try {
        await sbom.generateReleaseSboms({
          packages: '@electron-stagewright/core,@electron-stagewright/plugin-a11y',
          output: outDir,
        })

        const files = (await readdir(outDir)).sort()
        const coreFile = `electron-stagewright-core-${coreManifest.version}.cdx.json`
        const a11yFile = `electron-stagewright-plugin-a11y-${a11yManifest.version}.cdx.json`
        expect(files).toEqual(
          ['SHA256SUMS.txt', coreFile, a11yFile, 'sbom.cdx.json', 'sbom.spdx.json'].sort(),
        )

        const combinedCdx = JSON.parse(
          await readFile(path.join(outDir, 'sbom.cdx.json'), 'utf8'),
        ) as {
          bomFormat: string
          specVersion: string
          metadata?: { component?: Record<string, unknown> }
          components?: Array<{
            group?: string
            name: string
            externalReferences?: Array<{ type?: string; hashes?: Array<{ alg?: string }> }>
          }>
          dependencies?: unknown[]
        }
        expect(combinedCdx.bomFormat).toBe('CycloneDX')
        expect(combinedCdx.specVersion).toBe('1.6')
        expect(combinedCdx.metadata?.component).toBeDefined()
        expect(combinedCdx.dependencies?.length ?? 0).toBeGreaterThan(0)

        const componentNames = new Set(
          (combinedCdx.components ?? []).map((component) =>
            component.group ? `${component.group}/${component.name}` : component.name,
          ),
        )
        for (const expectedDep of ['@modelcontextprotocol/server', 'ajv', 'acorn', 'axe-core']) {
          expect(componentNames.has(expectedDep), `expected ${expectedDep} in sbom.cdx.json`).toBe(
            true,
          )
        }
        for (const excludedDep of ['electron', 'playwright', 'gpt-tokenizer']) {
          expect(
            componentNames.has(excludedDep),
            `did not expect ${excludedDep} in sbom.cdx.json`,
          ).toBe(false)
        }

        const hasSha512 = (combinedCdx.components ?? []).some((component) =>
          (component.externalReferences ?? []).some(
            (ref) =>
              ref.type === 'distribution' &&
              (ref.hashes ?? []).some((hash) => hash.alg === 'SHA-512'),
          ),
        )
        expect(hasSha512).toBe(true)

        const combinedSpdx = JSON.parse(
          await readFile(path.join(outDir, 'sbom.spdx.json'), 'utf8'),
        ) as { spdxVersion: string }
        expect(combinedSpdx.spdxVersion).toBe('SPDX-2.3')

        const coreCdx = JSON.parse(await readFile(path.join(outDir, coreFile), 'utf8')) as {
          bomFormat: string
          specVersion: string
          metadata?: {
            component?: { group?: string; name?: string; version?: string; purl?: string }
          }
        }
        expect(coreCdx.bomFormat).toBe('CycloneDX')
        expect(coreCdx.specVersion).toBe('1.6')
        expect(coreCdx.metadata?.component).toMatchObject({
          group: '@electron-stagewright',
          name: 'core',
          version: coreManifest.version,
          purl: `pkg:npm/%40electron-stagewright/core@${coreManifest.version}`,
        })

        const a11yCdx = JSON.parse(await readFile(path.join(outDir, a11yFile), 'utf8')) as {
          metadata?: {
            component?: { group?: string; name?: string; version?: string; purl?: string }
          }
        }
        expect(a11yCdx.metadata?.component).toMatchObject({
          group: '@electron-stagewright',
          name: 'plugin-a11y',
          version: a11yManifest.version,
          purl: `pkg:npm/%40electron-stagewright/plugin-a11y@${a11yManifest.version}`,
        })

        const sumsText = await readFile(path.join(outDir, 'SHA256SUMS.txt'), 'utf8')
        const lines = sumsText.trimEnd().split('\n')
        expect(lines).toHaveLength(4)
        const expectedFiles = [a11yFile, coreFile, 'sbom.cdx.json', 'sbom.spdx.json'].sort()
        const seenFiles: string[] = []
        for (const line of lines) {
          const match = /^([0-9a-f]{64}) {2}([^/\\]+)$/.exec(line)
          expect(match, `invalid SHA256SUMS line: ${line}`).not.toBeNull()
          const expectedHash = match?.[1]
          const filename = match?.[2]
          if (expectedHash === undefined || filename === undefined) {
            throw new Error(`invalid SHA256SUMS line: ${line}`)
          }
          seenFiles.push(filename)
          const actualHash = createHash('sha256')
            .update(await readFile(path.join(outDir, filename)))
            .digest('hex')
          expect(actualHash).toBe(expectedHash)
        }
        expect(seenFiles).toEqual(expectedFiles)
      } finally {
        await rm(outDir, { recursive: true, force: true })
      }
    },
  )
})
