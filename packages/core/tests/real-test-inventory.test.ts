import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vite-plus/test'

import {
  ensureLinuxElectronBinary,
  isExtractedBinaryValid,
  resolveWorkspaceElectron,
  verifyFileSha256,
} from '../../../scripts/ensure-linux-electron-binary.mjs'
import inventory from '../../../scripts/real-test-inventory.json' with { type: 'json' }
import { assertRealExecution } from '../../../scripts/real-test-report.mjs'
import {
  assertProvisionedElectron,
  COMPAT_SMOKE_PATHS,
  parseRunRealTestsArgs,
  selectRealTestInventory,
} from '../../../scripts/run-real-tests.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

async function testFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    if (['node_modules', 'dist'].includes(entry.name)) continue
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await testFiles(full)))
    else if (entry.name.endsWith('.test.ts')) files.push(full)
  }
  return files
}

describe('reviewed real-runtime inventory', () => {
  it('exactly matches all executable opt-ins, including every scenario', async () => {
    const discovered = []
    for (const file of await testFiles(path.join(root, 'packages'))) {
      const source = await readFile(file, 'utf8')
      // Any read of the opt-in variable, however it is spelled, must be a reviewed real-runtime
      // file; otherwise the unit project would skip it forever and no lane would execute it.
      if (/process\.env(?:\.STAGEWRIGHT_E2E\b|\[\s*['"]STAGEWRIGHT_E2E['"]\s*\])/.test(source)) {
        discovered.push({
          path: path.relative(root, file).split(path.sep).join('/'),
          tests: source.split('it.skipIf(').length - 1,
        })
      }
    }
    expect(discovered.sort((a, b) => a.path.localeCompare(b.path))).toEqual(
      [...inventory].sort((a, b) => a.path.localeCompare(b.path)),
    )
    expect(inventory).toHaveLength(37)
  })

  it('fails if discovery or opt-in silently leaves every test pending', () => {
    const passing = {
      success: true,
      testResults: inventory.map((row) => ({
        name: path.join(root, row.path),
        assertionResults: Array.from({ length: row.tests }, () => ({ status: 'passed' })),
      })),
    }
    expect(() => assertRealExecution(passing, inventory, root)).not.toThrow()
    expect(() => assertRealExecution({ ...passing, testResults: [] }, inventory, root)).toThrow(
      'count',
    )
    const skipped = {
      ...passing,
      testResults: passing.testResults.map((row) => ({
        ...row,
        assertionResults: row.assertionResults.map(() => ({ status: 'pending' })),
      })),
    }
    expect(() => assertRealExecution(skipped, inventory, root)).toThrow('did not execute')
    const missing = {
      ...passing,
      testResults: passing.testResults.map((row) => ({ ...row, assertionResults: [] })),
    }
    expect(() => assertRealExecution(missing, inventory, root)).toThrow('Missing')
    // No platform may skip a scenario, including native-addon recovery on Windows.
    const nativeAddonSkipped = {
      ...passing,
      testResults: passing.testResults.map((row) =>
        row.name.endsWith('native-addon-runtime-smoke.test.ts')
          ? { ...row, assertionResults: [{ status: 'skipped' }] }
          : row,
      ),
    }
    expect(() => assertRealExecution(nativeAddonSkipped, inventory, root)).toThrow(
      'did not execute',
    )
  })

  it('keeps an ordinary cell per OS and requires real commands in each runtime lane', async () => {
    const ci = await readFile(path.join(root, '.github/workflows/ci.yml'), 'utf8')
    expect(ci).toContain('os: [ubuntu-latest, macos-latest, windows-latest]')
    expect(ci).toContain('node-version-file: .nvmrc')
    const runtime = await readFile(path.join(root, '.github/workflows/e2e-electron.yml'), 'utf8')
    expect(
      runtime.match(/run: (?:xvfb-run --auto-servernum )?pnpm test:real(?=\r?\n|$)/g),
    ).toHaveLength(3)
    expect(
      runtime.match(/run: (?:xvfb-run --auto-servernum )?pnpm test:real:compat(?=\r?\n|$)/g),
    ).toHaveLength(2)
    expect(runtime).toContain('electron: [43, 44, 45]')
    expect(runtime).toContain('add -D electron@beta')
    expect(runtime).toContain('continue-on-error: true')
    expect(runtime).toContain('ELECTRON_SKIP_BINARY_DOWNLOAD')
    expect(runtime).toContain('scripts/ensure-linux-electron-binary.mjs')
    expect(runtime.match(/run: (?:xvfb-run --auto-servernum )?pnpm package:smoke/g)).toHaveLength(3)
    expect(runtime.match(/node scripts\/prepare-native-addon-fixture\.mjs/g)).toHaveLength(3)
  })

  it('validates run-real-tests CLI flags, compat subset set-equality, and provisioned versions', async () => {
    expect(parseRunRealTestsArgs([])).toEqual({ compatMode: false })
    expect(parseRunRealTestsArgs(['--compat'])).toEqual({ compatMode: true })
    expect(() => parseRunRealTestsArgs(['--compat=false'])).toThrow('Unknown argument')
    expect(() => parseRunRealTestsArgs(['--unknown'])).toThrow('Unknown argument')

    expect(selectRealTestInventory(inventory, true)).toHaveLength(COMPAT_SMOKE_PATHS.size)
    const [firstCompat, secondCompat, ...restCompat] = [...COMPAT_SMOKE_PATHS]
    expect(firstCompat).toBeDefined()
    expect(secondCompat).toBeDefined()
    if (firstCompat === undefined || secondCompat === undefined) return
    // Duplicate one compat row and drop another: length matches, but set equality must fail.
    const dupAndMissing = [
      ...[secondCompat, ...restCompat].map((p) => ({ path: p, tests: 1 })),
      { path: secondCompat, tests: 1 },
    ]
    expect(() => selectRealTestInventory(dupAndMissing, true)).toThrow(
      new RegExp(`missing: ${firstCompat}.*duplicate: ${secondCompat}`),
    )

    const dir = await mkdtemp(path.join(tmpdir(), 'sw-real-tests-'))
    try {
      const pkgDir = path.join(dir, 'packages', 'core')
      const electronDir = path.join(pkgDir, 'node_modules', 'electron')
      const distDir = path.join(electronDir, 'dist')
      await mkdir(distDir, { recursive: true })
      await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'core' }))
      await writeFile(
        path.join(electronDir, 'package.json'),
        JSON.stringify({ name: 'electron', version: '45.7.0' }),
      )
      await writeFile(path.join(electronDir, 'path.txt'), 'electron')
      await writeFile(path.join(distDir, 'electron'), '#!/bin/sh\n')
      await writeFile(path.join(distDir, 'version'), '45.7.0\n')

      expect(
        await assertProvisionedElectron('packages/core/package.json', {
          rootDir: dir,
          overrideDist: '',
        }),
      ).toBe('45.7.0')

      // Override dist reads version from the override directory, not package.json.
      const overrideDir = path.join(dir, 'override-dist')
      await mkdir(overrideDir, { recursive: true })
      await writeFile(path.join(overrideDir, 'electron'), '#!/bin/sh\n')
      await writeFile(path.join(overrideDir, 'version'), 'v46.0.0-beta.1\n')
      expect(
        await assertProvisionedElectron('packages/core/package.json', {
          rootDir: dir,
          overrideDist: overrideDir,
        }),
      ).toBe('46.0.0-beta.1')

      // Missing version in override dist fails closed.
      await rm(path.join(overrideDir, 'version'))
      await expect(
        assertProvisionedElectron('packages/core/package.json', {
          rootDir: dir,
          overrideDist: overrideDir,
        }),
      ).rejects.toThrow('Missing version file')

      // Mismatched dist/version vs package.json fails closed.
      await writeFile(path.join(distDir, 'version'), '44.0.0\n')
      await expect(
        assertProvisionedElectron('packages/core/package.json', {
          rootDir: dir,
          overrideDist: '',
        }),
      ).rejects.toThrow('disagrees')

      // Missing version in package.json fails closed instead of returning "unknown".
      await writeFile(path.join(electronDir, 'package.json'), JSON.stringify({ name: 'electron' }))
      await expect(
        assertProvisionedElectron('packages/core/package.json', {
          rootDir: dir,
          overrideDist: '',
        }),
      ).rejects.toThrow('Invalid or missing version')

      // Empty path.txt must fail closed rather than matching the dist directory.
      await writeFile(path.join(electronDir, 'path.txt'), '')
      await expect(
        assertProvisionedElectron('packages/core/package.json', {
          rootDir: dir,
          overrideDist: '',
        }),
      ).rejects.toThrow('Missing provisioned Electron binary')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('verifies the Electron zip against the installed package, not a sums file beside it', async () => {
    const zipName = 'electron-v45.7.0-linux-x64.zip'
    const forged = Buffer.from('forged-electron-zip')
    const forgedHash = createHash('sha256').update(forged).digest('hex')
    const officialHash = createHash('sha256').update('official-electron-zip').digest('hex')
    const fetchMock = vi.fn(async (_url: string) => new Response(forged))
    vi.stubGlobal('fetch', fetchMock)
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-electron-sums-'))
    try {
      const electronDir = path.join(dir, 'packages', 'core', 'node_modules', 'electron')
      const cacheDir = path.join(dir, 'cache')
      await mkdir(electronDir, { recursive: true })
      await mkdir(cacheDir)
      await writeFile(path.join(dir, 'packages', 'core', 'package.json'), '{"name":"core"}')
      await writeFile(path.join(electronDir, 'package.json'), '{"name":"electron"}')
      const writeChecksums = (checksums: Record<string, string>) =>
        writeFile(path.join(electronDir, 'checksums.json'), JSON.stringify(checksums))

      // A forged zip and its matching sums file, as a restored cache would supply them.
      await writeFile(path.join(cacheDir, zipName), forged)
      await writeFile(path.join(cacheDir, 'SHASUMS256-v45.7.0.txt'), `${forgedHash} *${zipName}\n`)

      // No usable entry fails closed before any download.
      for (const checksums of [
        {},
        { 'electron-v45.7.0-linux-arm64.zip': forgedHash },
        { [zipName]: 'not-a-digest' },
      ]) {
        await writeChecksums(checksums)
        await expect(ensureLinuxElectronBinary(dir, '45.7.0', { cacheDir })).rejects.toThrow(
          `no SHA-256 for ${zipName}`,
        )
      }
      expect(fetchMock).not.toHaveBeenCalled()

      // The cached zip is rejected, and so is a download that does not match.
      await writeChecksums({ [zipName]: officialHash })
      await expect(ensureLinuxElectronBinary(dir, '45.7.0', { cacheDir })).rejects.toThrow(
        `SHA-256 verification failed for downloaded ${zipName}`,
      )
      expect(fetchMock.mock.calls).toEqual([
        [`https://github.com/electron/electron/releases/download/v45.7.0/${zipName}`],
      ])
      expect(await readdir(cacheDir)).toEqual(['SHASUMS256-v45.7.0.txt'])
      expect(await readdir(electronDir)).not.toContain('dist')
    } finally {
      vi.unstubAllGlobals()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('verifies file SHA-256 digests, extracted binaries, and full-workspace alignment', async () => {
    const payload = Buffer.from('stagewright-electron-zip-fixture')
    const expectedHash = createHash('sha256').update(payload).digest('hex')
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-linux-bin-'))
    try {
      const zipPath = path.join(dir, 'electron-v45.7.0-linux-x64.zip')
      await writeFile(zipPath, payload)
      expect(await verifyFileSha256(zipPath, expectedHash)).toBe(true)
      expect(await verifyFileSha256(zipPath, 'f'.repeat(64))).toBe(false)

      const electronDir = path.join(dir, 'node_modules', 'electron')
      const distDir = path.join(electronDir, 'dist')
      await mkdir(distDir, { recursive: true })
      const binPath = path.join(distDir, 'electron')
      await writeFile(binPath, '#!/bin/sh\n')
      if (process.platform !== 'win32') await chmod(binPath, 0o755)
      await writeFile(path.join(distDir, 'version'), '45.7.0\n')

      // Empty path.txt must never match the dist directory.
      await writeFile(path.join(electronDir, 'path.txt'), '')
      expect(await isExtractedBinaryValid(electronDir, '45.7.0')).toBe(false)

      // Path pointing to a directory must fail.
      await writeFile(path.join(electronDir, 'path.txt'), '.')
      expect(await isExtractedBinaryValid(electronDir, '45.7.0')).toBe(false)

      // Valid binary + matching version passes; mismatched version fails.
      await writeFile(path.join(electronDir, 'path.txt'), 'electron')
      expect(await isExtractedBinaryValid(electronDir, '45.7.0')).toBe(true)
      expect(await isExtractedBinaryValid(electronDir, '44.0.0')).toBe(false)

      // Workspace alignment check passes on the live repo and catches stale packages in a synthetic workspace.
      const live = await resolveWorkspaceElectron(root)
      expect(live.version).toMatch(/^45\./)

      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'root' }))
      await writeFile(
        path.join(electronDir, 'package.json'),
        JSON.stringify({ name: 'electron', version: '44.2.0' }),
      )
      for (const pkg of ['core', 'host-supervisor', 'origin-migration']) {
        await mkdir(path.join(dir, 'packages', pkg), { recursive: true })
        await writeFile(
          path.join(dir, 'packages', pkg, 'package.json'),
          JSON.stringify({ name: pkg }),
        )
      }
      expect((await resolveWorkspaceElectron(dir, { expectedLine: '44' })).version).toBe('44.2.0')
      await expect(resolveWorkspaceElectron(dir, { expectedLine: '45' })).rejects.toThrow(
        'Expected Electron 45.x',
      )

      // Add a fourth package with a stale Electron version — must fail closed.
      const staleElectronDir = path.join(dir, 'packages', 'demo', 'node_modules', 'electron')
      await mkdir(staleElectronDir, { recursive: true })
      await writeFile(
        path.join(dir, 'packages', 'demo', 'package.json'),
        JSON.stringify({ name: 'demo' }),
      )
      await writeFile(
        path.join(staleElectronDir, 'package.json'),
        JSON.stringify({ name: 'electron', version: '45.7.0' }),
      )
      await expect(resolveWorkspaceElectron(dir, { expectedLine: '44' })).rejects.toThrow(
        'Mismatched workspace Electron installs',
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
