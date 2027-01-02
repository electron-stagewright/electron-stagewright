import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import {
  appendGithubOutputs,
  appendGithubPath,
  buildIsolatedNpmArgs,
  buildIsolatedNpmEnv,
  checkNodeFloor,
  detectElectronVersion,
  detectPlaywrightVersion,
  formatGithubOutputLine,
  isElectronBinaryReady,
  needsHeadlessXvfb,
  parseActionInputs,
  parseDoctorJsonOutput,
  prepareIsolatedToolDir,
  readBundledDefaults,
  resolveElectronBinaryPath,
  resolveElectronCachePath,
  resolveLocalCore,
  resolveNpmInvocation,
  runDoctorPreflight,
  validateBooleanInput,
  validateVersionPin,
} from '../../../.github/actions/setup/setup-stagewright.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const ACTION_YML_PATH = path.join(REPO_ROOT, '.github', 'actions', 'setup', 'action.yml')
const HELPER_PATH = path.join(REPO_ROOT, '.github', 'actions', 'setup', 'setup-stagewright.mjs')
const SMOKE_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'setup-action-smoke.yml')
const CI_GUIDE_PATH = path.join(REPO_ROOT, 'docs', 'guides', 'ci-integration.md')
const CORE_PKG = JSON.parse(
  readFileSync(path.join(REPO_ROOT, 'packages', 'core', 'package.json'), 'utf8'),
) as {
  readonly version: string
  readonly devDependencies: Record<string, string>
  readonly engines: { readonly node: string }
}

const tempDirs: string[] = []

async function makeTempDir(prefix = 'sw-setup-action-'): Promise<string> {
  const dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

function createFakeElectronPackage(
  electronDir: string,
  version: string,
  options: {
    readonly createBinary?: boolean
    readonly distVersion?: string
    readonly pathTxt?: string
    readonly installScript?: string
  } = {},
): void {
  writeJson(path.join(electronDir, 'package.json'), {
    name: 'electron',
    version,
    main: 'index.js',
  })
  const platformBinary =
    process.platform === 'win32'
      ? 'electron.exe'
      : process.platform === 'darwin'
        ? 'Electron.app/Contents/MacOS/Electron'
        : 'electron'
  const relPath = options.pathTxt ?? platformBinary
  if (options.createBinary !== false) {
    const binPath = path.join(electronDir, 'dist', relPath)
    mkdirSync(path.dirname(binPath), { recursive: true })
    writeFileSync(binPath, '#!/bin/sh\nexit 0\n', 'utf8')
    if (process.platform !== 'win32') chmodSync(binPath, 0o755)
    writeFileSync(path.join(electronDir, 'dist', 'version'), options.distVersion ?? version, 'utf8')
    writeFileSync(path.join(electronDir, 'path.txt'), relPath, 'utf8')
  }
  if (options.installScript !== undefined) {
    writeFileSync(path.join(electronDir, 'install.js'), options.installScript, 'utf8')
  }
}

function createFakeCorePackage(
  coreDir: string,
  version: string,
  options: {
    readonly binRel?: string
    readonly cliSource?: string
  } = {},
): void {
  const binRel = options.binRel ?? './dist/cli.js'
  writeJson(path.join(coreDir, 'package.json'), {
    name: '@electron-stagewright/core',
    version,
    type: 'module',
    bin: { 'electron-stagewright': binRel },
    // Intentionally omits ./package.json, matching the published package exports map.
    exports: {
      '.': './dist/index.js',
    },
  })
  if (!binRel.includes('..')) {
    const cliFile = path.resolve(coreDir, binRel)
    mkdirSync(path.dirname(cliFile), { recursive: true })
    writeFileSync(
      cliFile,
      options.cliSource ??
        `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log(${JSON.stringify(version)});
  process.exit(0);
}
if (process.argv.includes('doctor')) {
  console.log(JSON.stringify({ ok: true, runtime: { server: { core: ${JSON.stringify(version)} } }, checks: [] }));
  process.exit(0);
}
`,
      'utf8',
    )
    if (process.platform !== 'win32') chmodSync(cliFile, 0o755)
  }
}

function createFakePlaywrightPackage(pwDir: string, version: string): void {
  writeJson(path.join(pwDir, 'package.json'), {
    name: 'playwright',
    version,
    main: 'index.js',
  })
  writeFileSync(path.join(pwDir, 'index.js'), 'module.exports = {};\n', 'utf8')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('setup action manifest & documentation parity', () => {
  it('declares the expected composite action contract with normalized cache-hit and safe shell execution', () => {
    const yaml = readFileSync(ACTION_YML_PATH, 'utf8')
    expect(yaml).toContain("using: 'composite'")

    for (const input of [
      'version:',
      'electron-version:',
      'playwright-version:',
      'working-directory:',
      'cache:',
      'setup-xvfb:',
      'run-doctor:',
      'fail-on-doctor:',
    ]) {
      expect(yaml, `missing input ${input}`).toContain(input)
    }

    for (const output of [
      'version:',
      'doctor-status:',
      'binary-path:',
      'cli-path:',
      'electron-version:',
      'cache-hit:',
      'xvfb-prefix:',
    ]) {
      expect(yaml, `missing output ${output}`).toContain(output)
    }

    expect(yaml).toContain('uses: actions/cache@v5')
    expect(yaml).toContain("if: ${{ steps.resolve.outputs.cache == 'true' }}")
    expect(yaml).toContain(
      'key: stagewright-electron-${{ runner.os }}-${{ runner.arch }}-${{ steps.resolve.outputs.electron-version }}',
    )
    expect(yaml).toContain("steps.cache.outputs.cache-hit == 'true' && 'true' || 'false'")
    expect(yaml).toContain('node "$GITHUB_ACTION_PATH/setup-stagewright.mjs" resolve')
    expect(yaml).toContain('node "$GITHUB_ACTION_PATH/setup-stagewright.mjs" install')
    expect(yaml).toContain('node "$GITHUB_ACTION_PATH/setup-stagewright.mjs" doctor')
    expect(yaml).toContain('command -v xvfb-run')
    expect(yaml).toContain('command -v xauth')
    expect(yaml).toContain('xvfb xauth')
    expect(yaml).not.toContain('ELECTRON_DISABLE_SANDBOX')
  })

  it('keeps CI guide and smoke workflow pinned versions aligned with packages/core/package.json', () => {
    const guide = readFileSync(CI_GUIDE_PATH, 'utf8')
    const smoke = readFileSync(SMOKE_WORKFLOW_PATH, 'utf8')
    const expectedCore = CORE_PKG.version
    const expectedPlaywright = (CORE_PKG.devDependencies['playwright'] ?? '').replace(/^\^/, '')
    const expectedElectron = (CORE_PKG.devDependencies['electron'] ?? '').replace(/^\^/, '')

    expect(guide).toContain(`version: '${expectedCore}'`)
    expect(guide).toContain('electron-stagewright/electron-stagewright/.github/actions/setup@main')
    expect(guide).toContain('actions/setup-node@v6')
    expect(guide).toContain('ELECTRON_DISABLE_SANDBOX')
    expect(guide).not.toMatch(/\bnpx\s+-y\b/)

    for (const match of guide.matchAll(/^\s*version:\s*['"](\d+\.\d+\.\d+)['"]/gm)) {
      expect(match[1]).toBe(expectedCore)
    }

    expect(smoke).toContain(`@electron-stagewright/core@${expectedCore}`)
    expect(smoke).toContain(`playwright@${expectedPlaywright}`)
    expect(smoke).toContain(`electron@${expectedElectron}`)
    expect(smoke).toContain(`version: '${expectedCore}'`)
  })
})

describe('bundled defaults and input validation', () => {
  it('reads bundled defaults from packages/core/package.json and fails clearly if missing', async () => {
    const defaults = readBundledDefaults()
    expect(defaults.coreVersion).toBe(CORE_PKG.version)
    expect(defaults.playwrightVersion).toBe(
      (CORE_PKG.devDependencies['playwright'] ?? '').replace(/^\^/, ''),
    )
    expect(defaults.electronVersion).toBe(
      (CORE_PKG.devDependencies['electron'] ?? '').replace(/^\^/, ''),
    )
    expect(defaults.nodeFloor).toBe(CORE_PKG.engines.node.replace(/^>=\s*/, ''))

    const emptyDir = await makeTempDir()
    expect(() => readBundledDefaults(path.join(emptyDir, 'missing.json'))).toThrow(
      /Unable to read bundled defaults/,
    )
  })

  it('validates semver pins, booleans, and working-directory against injection payloads', () => {
    expect(validateVersionPin('version', 'auto')).toBe('auto')
    expect(validateVersionPin('version', '0.13.0')).toBe('0.13.0')
    expect(validateVersionPin('version', '1.2.3-beta.1')).toBe('1.2.3-beta.1')

    for (const bad of [
      '0.13.0; rm -rf /',
      '--registry=http://evil',
      '^0.13.0',
      '0.13.0\nfoo=bar',
      '$(whoami)',
      '',
    ]) {
      expect(() => validateVersionPin('version', bad)).toThrow()
    }

    expect(validateBooleanInput('cache', 'true')).toBe(true)
    expect(validateBooleanInput('cache', 'false')).toBe(false)
    expect(() => validateBooleanInput('run-doctor', 'yes')).toThrow()

    expect(() =>
      parseActionInputs({
        INPUT_WORKING_DIRECTORY: 'foo\nbar',
      }),
    ).toThrow(/control characters|newline/i)

    expect(() =>
      parseActionInputs({
        INPUT_WORKING_DIRECTORY: 'foo\0bar',
      }),
    ).toThrow(/control characters|NUL/i)
  })

  it('warns when the runner Node version is below the supported floor', () => {
    expect(checkNodeFloor('v26.15.1', '26.15.0')).toEqual({ ok: true })
    expect(checkNodeFloor('v27.0.0', '26.15.0')).toEqual({ ok: true })

    const warn = checkNodeFloor('v22.23.5', '26.15.0')
    expect(warn.ok).toBe(false)
    expect(warn.warning).toContain('26.15.0')
    expect(warn.warning).toContain('actions/setup-node@v6')
  })
})

describe('cross-OS Electron cache paths and version detection', () => {
  it('resolves Electron cache path with electron_config_cache > ELECTRON_CACHE > OS default', () => {
    expect(
      resolveElectronCachePath(
        'linux',
        {
          electron_config_cache: '/custom/primary',
          ELECTRON_CACHE: '/custom/secondary',
        },
        '/home/runner',
      ),
    ).toBe('/custom/primary')

    expect(
      resolveElectronCachePath('linux', { ELECTRON_CACHE: '/custom/secondary' }, '/home/runner'),
    ).toBe('/custom/secondary')

    expect(resolveElectronCachePath('linux', {}, '/home/runner')).toBe(
      '/home/runner/.cache/electron',
    )
    expect(
      resolveElectronCachePath('linux', { XDG_CACHE_HOME: '/xdg/cache' }, '/home/runner'),
    ).toBe('/xdg/cache/electron')
    expect(resolveElectronCachePath('darwin', {}, '/Users/runner')).toBe(
      '/Users/runner/Library/Caches/electron',
    )
    expect(
      resolveElectronCachePath(
        'win32',
        { LOCALAPPDATA: 'C:\\Users\\runner\\AppData\\Local' },
        'C:\\Users\\runner',
      ),
    ).toBe('C:\\Users\\runner\\AppData\\Local\\electron\\Cache')
    expect(resolveElectronCachePath('win32', {}, 'C:\\Users\\runner')).toBe(
      'C:\\Users\\runner\\AppData\\Local\\electron\\Cache',
    )

    expect(() =>
      resolveElectronCachePath('linux', { electron_config_cache: '/tmp/bad\npath' }, '/home/r'),
    ).toThrow()

    // Relative electron_config_cache / ELECTRON_CACHE resolve against workingDirectory.
    expect(
      resolveElectronCachePath(
        'linux',
        { electron_config_cache: '.cache/electron' },
        '/home/runner',
        '/workspace/app',
      ),
    ).toBe('/workspace/app/.cache/electron')
    expect(
      resolveElectronCachePath(
        'win32',
        { ELECTRON_CACHE: '.cache\\electron' },
        'C:\\Users\\runner',
        'D:\\work\\app',
      ),
    ).toBe('D:\\work\\app\\.cache\\electron')
  })

  it('prefers installed node_modules electron and lockfiles (walking upward) over package.json ranges', async () => {
    const repo = await makeTempDir()
    const appDir = path.join(repo, 'packages', 'app')
    mkdirSync(appDir, { recursive: true })
    writeJson(path.join(appDir, 'package.json'), {
      name: 'app',
      devDependencies: { electron: '^45.7.0', playwright: '^1.66.0' },
    })

    // 1. Explicit pin wins over everything.
    expect(detectElectronVersion(appDir, '44.1.0', '45.7.0', repo)).toBe('44.1.0')

    // 2. Falls back to stripped package.json range when no lockfile or node_modules exist.
    expect(detectElectronVersion(appDir, 'auto', '45.0.0', repo)).toBe('45.7.0')
    expect(detectPlaywrightVersion(appDir, 'auto', '1.60.0', repo)).toBe('1.66.0')

    // 3. Hoisted lockfile at monorepo root wins over package.json range.
    writeFileSync(
      path.join(repo, 'pnpm-lock.yaml'),
      'importers:\n  packages/app:\n    devDependencies:\n      electron:\n        specifier: ^45.7.0\n        version: 45.8.2\npackages:\n  electron@45.8.2:\n    resolution: {}\n',
      'utf8',
    )
    expect(detectElectronVersion(appDir, 'auto', '45.0.0', repo)).toBe('45.8.2')

    // 4. Installed hoisted node_modules/electron wins over lockfile and package.json.
    writeJson(path.join(repo, 'node_modules', 'electron', 'package.json'), {
      name: 'electron',
      version: '45.9.0',
    })
    expect(detectElectronVersion(appDir, 'auto', '45.0.0', repo)).toBe('45.9.0')

    // 5. Ignores non-version specifiers like workspace:* or latest and falls back to bundled pin.
    const wildcardDir = await makeTempDir()
    writeJson(path.join(wildcardDir, 'package.json'), {
      devDependencies: { electron: 'latest', playwright: 'workspace:*' },
    })
    expect(detectElectronVersion(wildcardDir, 'auto', '45.7.0', wildcardDir)).toBe('45.7.0')
    expect(detectPlaywrightVersion(wildcardDir, 'auto', '1.66.0', wildcardDir)).toBe('1.66.0')
  })
})

describe('local core resolution, symlink containment, and Electron binary checks', () => {
  it('resolves symlinked pnpm-style local core with hoisted .bin fallback and enforces peer checks', async () => {
    const repo = await makeTempDir()
    const appDir = path.join(repo, 'packages', 'desktop')
    mkdirSync(appDir, { recursive: true })

    // Create a pnpm-style virtual store layout under repo/node_modules/.pnpm.
    const storeNodeModules = path.join(
      repo,
      'node_modules',
      '.pnpm',
      '@electron-stagewright+core@0.13.0',
      'node_modules',
    )
    const realCoreDir = path.join(storeNodeModules, '@electron-stagewright', 'core')
    createFakeCorePackage(realCoreDir, '0.13.0')
    createFakePlaywrightPackage(path.join(storeNodeModules, 'playwright'), '1.66.0')

    mkdirSync(path.join(repo, 'node_modules', '@electron-stagewright'), { recursive: true })
    symlinkSync(
      realCoreDir,
      path.join(repo, 'node_modules', '@electron-stagewright', 'core'),
      'junction',
    )
    const hoistedBinDir = path.join(repo, 'node_modules', '.bin')
    mkdirSync(hoistedBinDir, { recursive: true })

    // Missing electron peer -> refuses local reuse unless ELECTRON_OVERRIDE_DIST_PATH is set.
    const missingElectron = resolveLocalCore(appDir, {}, repo)
    expect(missingElectron.found).toBe(false)
    if (!missingElectron.found) {
      expect(missingElectron.reason).toContain('electron')
    }

    const withOverride = resolveLocalCore(
      appDir,
      { ELECTRON_OVERRIDE_DIST_PATH: '/custom/electron-dist' },
      repo,
    )
    expect(withOverride.found).toBe(true)
    if (withOverride.found) {
      expect(withOverride.binDir).toBe(hoistedBinDir)
    }

    // Adding electron peer in pnpm store makes local reuse succeed without override.
    createFakeElectronPackage(path.join(storeNodeModules, 'electron'), '45.7.0')
    const fullLocal = resolveLocalCore(appDir, {}, repo)
    expect(fullLocal.found).toBe(true)
    if (fullLocal.found) {
      expect(fullLocal.version).toBe('0.13.0')
      expect(fullLocal.binDir).toBe(hoistedBinDir)
      expect(fullLocal.electronDir).toBe(path.join(storeNodeModules, 'electron'))
    }
  })

  it('enforces symlink containment and boundary limits on upward local lookup', async () => {
    const workspace = await makeTempDir('sw-ws-')
    const outside = await makeTempDir('sw-outside-')

    // Case 1: Symlinked @electron-stagewright/core pointing outside the workspace boundary.
    const evilCore = path.join(outside, 'evil-core')
    createFakeCorePackage(evilCore, '0.13.0')
    createFakePlaywrightPackage(path.join(outside, 'node_modules', 'playwright'), '1.66.0')
    createFakeElectronPackage(path.join(outside, 'node_modules', 'electron'), '45.7.0')
    mkdirSync(path.join(workspace, 'node_modules', '@electron-stagewright'), { recursive: true })
    symlinkSync(
      evilCore,
      path.join(workspace, 'node_modules', '@electron-stagewright', 'core'),
      'junction',
    )

    const escaped = resolveLocalCore(workspace, { GITHUB_WORKSPACE: workspace })
    expect(escaped.found).toBe(false)
    if (!escaped.found) {
      expect(escaped.reason).toMatch(/symlink|outside|containment/i)
    }

    // Case 2: Upward traversal stops at GITHUB_WORKSPACE.
    const parent = await makeTempDir('sw-parent-')
    const innerWorkspace = path.join(parent, 'repo')
    mkdirSync(innerWorkspace, { recursive: true })
    createFakeCorePackage(
      path.join(parent, 'node_modules', '@electron-stagewright', 'core'),
      '0.13.0',
    )
    createFakePlaywrightPackage(path.join(parent, 'node_modules', 'playwright'), '1.66.0')
    createFakeElectronPackage(path.join(parent, 'node_modules', 'electron'), '45.7.0')

    const stopped = resolveLocalCore(innerWorkspace, { GITHUB_WORKSPACE: innerWorkspace })
    expect(stopped.found).toBe(false)

    // Case 3: Malicious package.json bin escaping package directory.
    const binEscapeWs = await makeTempDir('sw-bin-escape-')
    writeFileSync(path.join(binEscapeWs, 'evil.js'), 'console.log("pwned")\n', 'utf8')
    createFakeCorePackage(
      path.join(binEscapeWs, 'node_modules', '@electron-stagewright', 'core'),
      '0.13.0',
      { binRel: '../../../evil.js' },
    )
    createFakePlaywrightPackage(path.join(binEscapeWs, 'node_modules', 'playwright'), '1.66.0')
    createFakeElectronPackage(path.join(binEscapeWs, 'node_modules', 'electron'), '45.7.0')

    const binEscaped = resolveLocalCore(binEscapeWs, {}, binEscapeWs)
    expect(binEscaped.found).toBe(false)
    if (!binEscaped.found) {
      expect(binEscaped.reason).toMatch(/bin|escape|inside/i)
    }

    // Hoisted monorepo .bin with electron-stagewright shim beats package-local .bin without shim.
    const mono = await makeTempDir('sw-mono-bin-')
    const monoApp = path.join(mono, 'packages', 'desktop')
    mkdirSync(path.join(monoApp, 'node_modules', '.bin'), { recursive: true })
    writeFileSync(path.join(monoApp, 'node_modules', '.bin', 'vite'), '#!/bin/sh\n', 'utf8')
    createFakeCorePackage(
      path.join(mono, 'node_modules', '@electron-stagewright', 'core'),
      '0.13.0',
    )
    createFakePlaywrightPackage(path.join(mono, 'node_modules', 'playwright'), '1.66.0')
    createFakeElectronPackage(path.join(mono, 'node_modules', 'electron'), '45.7.0')
    const monoRootBin = path.join(mono, 'node_modules', '.bin')
    mkdirSync(monoRootBin, { recursive: true })
    const shimName =
      process.platform === 'win32' ? 'electron-stagewright.cmd' : 'electron-stagewright'
    writeFileSync(path.join(monoRootBin, shimName), '#!/bin/sh\n', 'utf8')

    const monoLocal = resolveLocalCore(monoApp, {}, mono)
    expect(monoLocal.found).toBe(true)
    if (monoLocal.found) {
      expect(monoLocal.binDir).toBe(monoRootBin)
    }

    // Symlinked .bin pointing outside containment boundary is rejected.
    const symBinWs = await makeTempDir('sw-sym-bin-')
    const evilBinDir = await makeTempDir('sw-evil-bin-')
    writeFileSync(path.join(evilBinDir, shimName), '#!/bin/sh\n', 'utf8')
    createFakeCorePackage(
      path.join(symBinWs, 'node_modules', '@electron-stagewright', 'core'),
      '0.13.0',
    )
    createFakePlaywrightPackage(path.join(symBinWs, 'node_modules', 'playwright'), '1.66.0')
    createFakeElectronPackage(path.join(symBinWs, 'node_modules', 'electron'), '45.7.0')
    symlinkSync(evilBinDir, path.join(symBinWs, 'node_modules', '.bin'), 'junction')

    const symBinRes = resolveLocalCore(symBinWs, { GITHUB_WORKSPACE: symBinWs })
    expect(symBinRes.found).toBe(true)
    if (symBinRes.found) {
      expect(symBinRes.binDir).toBe('')
    }

    // Symlinked working-directory escaping GITHUB_WORKSPACE fails closed.
    const wdWs = await makeTempDir('sw-wd-ws-')
    const wdOutside = await makeTempDir('sw-wd-out-')
    const wdRunnerTemp = await makeTempDir('sw-wd-rt-')
    const escapedLink = path.join(wdWs, 'escaped-subdir')
    symlinkSync(wdOutside, escapedLink, 'junction')
    expect(() => resolveLocalCore(escapedLink, { GITHUB_WORKSPACE: wdWs })).toThrow(
      /outside.*GITHUB_WORKSPACE|containment/i,
    )
    expect(() => resolveLocalCore(wdOutside, { GITHUB_WORKSPACE: wdWs })).toThrow(
      /outside.*GITHUB_WORKSPACE|containment/i,
    )
    // Even if a symlink inside GITHUB_WORKSPACE points into RUNNER_TEMP, it must fail closed.
    const linkIntoRunnerTemp = path.join(wdWs, 'link-into-rt')
    symlinkSync(wdRunnerTemp, linkIntoRunnerTemp, 'junction')
    expect(() =>
      resolveLocalCore(linkIntoRunnerTemp, {
        GITHUB_WORKSPACE: wdWs,
        RUNNER_TEMP: wdRunnerTemp,
      }),
    ).toThrow(/outside.*GITHUB_WORKSPACE|containment/i)
    // Explicit non-symlink working-directory inside RUNNER_TEMP is allowed and bounded to RUNNER_TEMP.
    const rtFixture = path.join(wdRunnerTemp, 'fixture')
    mkdirSync(rtFixture, { recursive: true })
    expect(
      resolveLocalCore(rtFixture, { GITHUB_WORKSPACE: wdWs, RUNNER_TEMP: wdRunnerTemp }).found,
    ).toBe(false)
  })

  it('validates Electron binary readiness, path.txt traversal containment, and override precedence', async () => {
    const dir = await makeTempDir()
    const electronDir = path.join(dir, 'node_modules', 'electron')
    createFakeElectronPackage(electronDir, '45.7.0', { distVersion: 'v45.7.0' })
    expect(isElectronBinaryReady(electronDir)).toBe(true)

    // Version mismatch in dist/version -> not ready.
    writeFileSync(path.join(electronDir, 'dist', 'version'), '45.6.0', 'utf8')
    expect(isElectronBinaryReady(electronDir)).toBe(false)
    writeFileSync(path.join(electronDir, 'dist', 'version'), '45.7.0', 'utf8')

    // Traversal in path.txt -> rejected.
    writeFileSync(path.join(electronDir, 'outside-bin'), 'x', 'utf8')
    writeFileSync(path.join(electronDir, 'path.txt'), '../outside-bin', 'utf8')
    expect(isElectronBinaryReady(electronDir)).toBe(false)
    expect(resolveElectronBinaryPath({ projectWorkingDirectory: dir, env: {} })).toBe('')

    // Restore valid path.txt and check ELECTRON_OVERRIDE_DIST_PATH precedence.
    const validRel = process.platform === 'win32' ? 'electron.exe' : 'electron'
    createFakeElectronPackage(electronDir, '45.7.0', { pathTxt: validRel })
    const overrideDir = path.join(dir, 'override-dist')
    expect(
      resolveElectronBinaryPath({
        projectWorkingDirectory: dir,
        env: { ELECTRON_OVERRIDE_DIST_PATH: overrideDir },
      }),
    ).toBe(path.join(overrideDir, validRel))

    expect(
      resolveElectronBinaryPath({
        projectWorkingDirectory: dir,
        env: {},
      }),
    ).toBe(path.join(electronDir, 'dist', validRel))

    // electron/dist symlinked outside electronDir is rejected.
    const distEscapeBase = await makeTempDir('sw-dist-escape-')
    const outsideDist = await makeTempDir('sw-outside-dist-')
    const outsideBin = path.join(outsideDist, validRel)
    writeFileSync(outsideBin, '#!/bin/sh\nexit 0\n', 'utf8')
    if (process.platform !== 'win32') chmodSync(outsideBin, 0o755)
    writeFileSync(path.join(outsideDist, 'version'), '45.7.0', 'utf8')
    const symElectronDir = path.join(distEscapeBase, 'node_modules', 'electron')
    writeJson(path.join(symElectronDir, 'package.json'), { name: 'electron', version: '45.7.0' })
    writeFileSync(path.join(symElectronDir, 'path.txt'), validRel, 'utf8')
    symlinkSync(outsideDist, path.join(symElectronDir, 'dist'), 'junction')
    expect(isElectronBinaryReady(symElectronDir)).toBe(false)
    expect(resolveElectronBinaryPath({ projectWorkingDirectory: distEscapeBase, env: {} })).toBe('')

    // When isolatedElectronDir is provided, workspace node_modules/electron must not hijack binary-path.
    const isolatedDir = await makeTempDir('sw-isolated-electron-')
    const isolatedElectron = path.join(isolatedDir, 'node_modules', 'electron')
    createFakeElectronPackage(isolatedElectron, '45.7.0', { pathTxt: 'custom-isolated-electron' })
    expect(
      resolveElectronBinaryPath({
        projectWorkingDirectory: dir,
        isolatedElectronDir: isolatedElectron,
        env: {},
      }),
    ).toBe(path.join(isolatedElectron, 'dist', 'custom-isolated-electron'))
    expect(
      resolveElectronBinaryPath({
        projectWorkingDirectory: dir,
        isolatedElectronDir: isolatedElectron,
        env: { ELECTRON_OVERRIDE_DIST_PATH: overrideDir },
      }),
    ).toBe(path.join(overrideDir, 'custom-isolated-electron'))
  })
})

describe('Xvfb, npm invocation, GitHub file commands, and doctor preflight', () => {
  it('detects headless Linux Xvfb requirements accurately', () => {
    expect(needsHeadlessXvfb('linux', {}, true)).toBe(true)
    expect(needsHeadlessXvfb('linux', { DISPLAY: ':99' }, true)).toBe(false)
    expect(needsHeadlessXvfb('linux', { WAYLAND_DISPLAY: 'wayland-0' }, true)).toBe(false)
    expect(needsHeadlessXvfb('linux', {}, false)).toBe(false)
    expect(needsHeadlessXvfb('darwin', {}, true)).toBe(false)
    expect(needsHeadlessXvfb('win32', {}, true)).toBe(false)
  })

  it('resolves npm-cli.js directly on Windows and POSIX without shell: true', () => {
    const winCli = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
    const winResolved = resolveNpmInvocation(
      'C:\\Program Files\\nodejs\\node.exe',
      'win32',
      (p) => p === winCli,
    )
    expect(winResolved).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      prefixArgs: [winCli],
    })

    const posixCli = '/usr/local/lib/node_modules/npm/bin/npm-cli.js'
    const posixResolved = resolveNpmInvocation(
      '/usr/local/bin/node',
      'linux',
      (p) => p === posixCli,
    )
    expect(posixResolved).toEqual({
      command: '/usr/local/bin/node',
      prefixArgs: [posixCli],
    })

    // Windows fails closed instead of falling back to cmd.exe when npm-cli.js is absent.
    expect(() =>
      resolveNpmInvocation('C:\\Program Files\\nodejs\\node.exe', 'win32', () => false),
    ).toThrow(/npm-cli\.js|cmd\.exe/i)
  })

  it('hardens isolated toolDir creation and scrubs isolated npm install args and env', async () => {
    // prepareIsolatedToolDir rejects symlinked or dangling-symlink toolDir/package.json and control chars.
    const runnerTemp = await makeTempDir('sw-rt-safe-')
    const outsideTarget = await makeTempDir('sw-rt-evil-')
    const firstDir = prepareIsolatedToolDir('0.13.0', '1.66.0', '45.7.0', {
      RUNNER_TEMP: runnerTemp,
    })
    expect(firstDir.startsWith(runnerTemp)).toBe(true)

    const symRunnerTemp = await makeTempDir('sw-rt-sym-')
    const hashDirName = path.basename(firstDir)
    symlinkSync(outsideTarget, path.join(symRunnerTemp, hashDirName), 'junction')
    expect(() =>
      prepareIsolatedToolDir('0.13.0', '1.66.0', '45.7.0', { RUNNER_TEMP: symRunnerTemp }),
    ).toThrow(/symlink/i)

    // Dangling symlink for toolDir itself must be rejected.
    const danglingDirTemp = await makeTempDir('sw-rt-dangling-dir-')
    symlinkSync(
      path.join(outsideTarget, 'nonexistent-dir'),
      path.join(danglingDirTemp, hashDirName),
    )
    expect(() =>
      prepareIsolatedToolDir('0.13.0', '1.66.0', '45.7.0', { RUNNER_TEMP: danglingDirTemp }),
    ).toThrow(/symlink/i)

    // Dangling symlink for toolDir/package.json must be rejected without writing to the outside target.
    const danglingPkgTemp = await makeTempDir('sw-rt-dangling-pkg-')
    const preCreatedToolDir = path.join(danglingPkgTemp, hashDirName)
    mkdirSync(preCreatedToolDir, { recursive: true })
    const victimFile = path.join(outsideTarget, 'victim.json')
    symlinkSync(victimFile, path.join(preCreatedToolDir, 'package.json'))
    expect(() =>
      prepareIsolatedToolDir('0.13.0', '1.66.0', '45.7.0', { RUNNER_TEMP: danglingPkgTemp }),
    ).toThrow(/symlink/i)
    expect(() => readFileSync(victimFile, 'utf8')).toThrow()

    expect(() =>
      prepareIsolatedToolDir('0.13.0', '1.66.0', '45.7.0', { RUNNER_TEMP: '/tmp/bad\npath' }),
    ).toThrow(/control characters/i)

    const uniqueDirA = prepareIsolatedToolDir('0.13.0', '1.66.0', '45.7.0', {})
    const uniqueDirB = prepareIsolatedToolDir('0.13.0', '1.66.0', '45.7.0', {})
    tempDirs.push(uniqueDirA, uniqueDirB)
    expect(uniqueDirA).not.toBe(uniqueDirB)

    // Isolated npm install passes --ignore-scripts and scrubs CI/cloud tokens (preserving Windows casing variants).
    const args = buildIsolatedNpmArgs(firstDir, '0.13.0', '1.66.0', '45.7.0', ['/path/npm-cli.js'])
    expect(args).toContain('--ignore-scripts')
    expect(args).toContain('@electron-stagewright/core@0.13.0')

    const scrubbed = buildIsolatedNpmEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/runner',
        LocalAppData: 'C:\\Users\\runner\\AppData\\Local',
        windir: 'C:\\Windows',
        HTTPS_PROXY: 'http://proxy.internal:8080',
        npm_config_registry: 'https://registry.npmjs.org/',
        NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/',
        NPM_CONFIG_IGNORE_SCRIPTS: 'false',
        npm_config_ignore_scripts: 'false',
        GITHUB_TOKEN: 'ghs_secret',
        GH_TOKEN: 'ghp_secret',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc_secret',
        ACTIONS_RUNTIME_TOKEN: 'runtime_secret',
        AWS_SECRET_ACCESS_KEY: 'aws_secret',
        NODE_OPTIONS: '--require=/tmp/evil.js',
      },
      '/cache/electron',
    )
    expect(scrubbed['PATH']).toBe('/usr/bin')
    expect(scrubbed['HOME']).toBe('/home/runner')
    expect(scrubbed['LocalAppData']).toBe('C:\\Users\\runner\\AppData\\Local')
    expect(scrubbed['windir']).toBe('C:\\Windows')
    expect(scrubbed['HTTPS_PROXY']).toBe('http://proxy.internal:8080')
    expect(scrubbed['npm_config_registry']).toBe('https://registry.npmjs.org/')
    expect(scrubbed['NPM_CONFIG_REGISTRY']).toBe('https://registry.npmjs.org/')
    expect(scrubbed['electron_config_cache']).toBe('/cache/electron')
    expect(scrubbed['ELECTRON_CACHE']).toBe('/cache/electron')
    expect(scrubbed['NPM_CONFIG_IGNORE_SCRIPTS']).toBeUndefined()
    expect(scrubbed['npm_config_ignore_scripts']).toBeUndefined()
    expect(scrubbed['GITHUB_TOKEN']).toBeUndefined()
    expect(scrubbed['GH_TOKEN']).toBeUndefined()
    expect(scrubbed['ACTIONS_ID_TOKEN_REQUEST_TOKEN']).toBeUndefined()
    expect(scrubbed['ACTIONS_RUNTIME_TOKEN']).toBeUndefined()
    expect(scrubbed['AWS_SECRET_ACCESS_KEY']).toBeUndefined()
    expect(scrubbed['NODE_OPTIONS']).toBeUndefined()
  })

  it('guards $GITHUB_OUTPUT and $GITHUB_PATH against CR/LF/NUL injection', async () => {
    const dir = await makeTempDir()
    const outputFile = path.join(dir, 'github_output')
    const pathFile = path.join(dir, 'github_path')

    expect(formatGithubOutputLine('doctor-status', 'pass')).toBe('doctor-status=pass\n')
    expect(() => formatGithubOutputLine('bad key', 'pass')).toThrow()
    expect(() => formatGithubOutputLine('version', '0.13.0\nevil=1')).toThrow()
    expect(() => formatGithubOutputLine('version', '0.13.0\revil=1')).toThrow()
    expect(() => formatGithubOutputLine('version', '0.13.0\0')).toThrow()

    appendGithubOutputs(outputFile, { version: '0.13.0', 'doctor-status': 'pass' })
    expect(readFileSync(outputFile, 'utf8')).toBe('version=0.13.0\ndoctor-status=pass\n')

    appendGithubPath(pathFile, '/opt/stagewright/bin')
    expect(readFileSync(pathFile, 'utf8')).toBe('/opt/stagewright/bin\n')
    expect(() => appendGithubPath(pathFile, '/opt/bad\n/injected')).toThrow()
  })

  it('parses doctor JSON fail-closed and writes doctor-status before failing', async () => {
    expect(parseDoctorJsonOutput(JSON.stringify({ ok: true, checks: [] }), 0)).toBe('pass')
    expect(parseDoctorJsonOutput(JSON.stringify({ ok: false, checks: [] }), 1)).toBe('fail')
    expect(parseDoctorJsonOutput(JSON.stringify({ ok: true, checks: [] }), 1)).toBe('fail')
    expect(parseDoctorJsonOutput('not json at all', 0)).toBe('fail')
    expect(parseDoctorJsonOutput('', 0)).toBe('fail')

    const dir = await makeTempDir()
    const outputFile = path.join(dir, 'github_output')

    const skipped = runDoctorPreflight({
      runDoctor: false,
      failOnDoctor: true,
      cliPath: '/unused/cli.js',
      workingDirectory: dir,
      needsXvfb: false,
      githubOutputPath: outputFile,
    })
    expect(skipped).toEqual({ status: 'skipped', exitCode: 0 })
    expect(readFileSync(outputFile, 'utf8')).toContain('doctor-status=skipped\n')

    // Failing doctor script writes doctor-status=fail BEFORE returning non-zero exit code.
    const failingCli = path.join(dir, 'failing-cli.mjs')
    writeFileSync(
      failingCli,
      `console.log(JSON.stringify({ ok: false, checks: [{ id: 'node', status: 'fail' }] })); process.exit(1);\n`,
      'utf8',
    )
    const failOut1 = path.join(dir, 'out-fail-1')
    const failedHard = runDoctorPreflight({
      runDoctor: true,
      failOnDoctor: true,
      cliPath: failingCli,
      workingDirectory: dir,
      needsXvfb: false,
      githubOutputPath: failOut1,
    })
    expect(failedHard).toEqual({ status: 'fail', exitCode: 1 })
    expect(readFileSync(failOut1, 'utf8')).toContain('doctor-status=fail\n')

    const failOut2 = path.join(dir, 'out-fail-2')
    const failedSoft = runDoctorPreflight({
      runDoctor: true,
      failOnDoctor: false,
      cliPath: failingCli,
      workingDirectory: dir,
      needsXvfb: false,
      githubOutputPath: failOut2,
    })
    expect(failedSoft).toEqual({ status: 'fail', exitCode: 0 })
    expect(readFileSync(failOut2, 'utf8')).toContain('doctor-status=fail\n')
  })
})

describe('CLI subcommand end-to-end smoke on local fixtures', () => {
  it('runs resolve, install, and doctor subcommands and propagates electron_config_cache', async () => {
    const fixture = await makeTempDir('sw-e2e-fixture-')
    const cacheDir = path.join(fixture, 'electron-cache')
    const outputFile = path.join(fixture, 'github_output')
    const pathFile = path.join(fixture, 'github_path')
    const markerFile = path.join(fixture, 'install-env.json')

    createFakeCorePackage(
      path.join(fixture, 'node_modules', '@electron-stagewright', 'core'),
      '0.13.0',
    )
    createFakePlaywrightPackage(path.join(fixture, 'node_modules', 'playwright'), '1.66.0')
    mkdirSync(path.join(fixture, 'node_modules', '.bin'), { recursive: true })

    // Create Electron WITHOUT binary so install.js must run and prove electron_config_cache propagation.
    const platformBinary =
      process.platform === 'win32'
        ? 'electron.exe'
        : process.platform === 'darwin'
          ? 'Electron.app/Contents/MacOS/Electron'
          : 'electron'
    createFakeElectronPackage(path.join(fixture, 'node_modules', 'electron'), '45.7.0', {
      createBinary: false,
      installScript: `
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({
  electron_config_cache: process.env.electron_config_cache,
  ELECTRON_CACHE: process.env.ELECTRON_CACHE,
}));
const rel = ${JSON.stringify(platformBinary)};
const binPath = path.join(__dirname, 'dist', rel);
fs.mkdirSync(path.dirname(binPath), { recursive: true });
fs.writeFileSync(binPath, '#!/bin/sh\\nexit 0\\n');
if (process.platform !== 'win32') fs.chmodSync(binPath, 0o755);
fs.writeFileSync(path.join(__dirname, 'dist', 'version'), '45.7.0');
fs.writeFileSync(path.join(__dirname, 'path.txt'), rel);
console.log('noisy install stdout must not leak to github output');
`,
    })

    const resolveRun = spawnSync(process.execPath, [HELPER_PATH, 'resolve'], {
      env: {
        ...process.env,
        GITHUB_WORKSPACE: fixture,
        GITHUB_OUTPUT: outputFile,
        INPUT_VERSION: 'auto',
        INPUT_ELECTRON_VERSION: 'auto',
        INPUT_PLAYWRIGHT_VERSION: 'auto',
        INPUT_WORKING_DIRECTORY: fixture,
        INPUT_CACHE: 'true',
        INPUT_SETUP_XVFB: 'false',
        INPUT_RUN_DOCTOR: 'true',
        INPUT_FAIL_ON_DOCTOR: 'true',
        electron_config_cache: cacheDir,
      },
      encoding: 'utf8',
    })
    expect(resolveRun.status, resolveRun.stderr).toBe(0)
    const resolvedOutputs = Object.fromEntries(
      readFileSync(outputFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => {
          const idx = line.indexOf('=')
          return [line.slice(0, idx), line.slice(idx + 1)]
        }),
    )
    expect(resolvedOutputs['electron-version']).toBe('45.7.0')
    expect(resolvedOutputs['cache-path']).toBe(cacheDir)
    expect(resolvedOutputs['cache']).toBe('true')

    const installOutFile = path.join(fixture, 'github_output_install')
    const installRun = spawnSync(process.execPath, [HELPER_PATH, 'install'], {
      env: {
        ...process.env,
        GITHUB_WORKSPACE: fixture,
        GITHUB_OUTPUT: installOutFile,
        GITHUB_PATH: pathFile,
        STAGEWRIGHT_VERSION: resolvedOutputs['version-request'] ?? 'auto',
        STAGEWRIGHT_ELECTRON_VERSION: resolvedOutputs['electron-version'] ?? '45.7.0',
        STAGEWRIGHT_PLAYWRIGHT_VERSION: resolvedOutputs['playwright-version'] ?? '1.66.0',
        STAGEWRIGHT_WORKING_DIRECTORY: resolvedOutputs['working-directory'] ?? fixture,
        STAGEWRIGHT_CACHE_PATH: resolvedOutputs['cache-path'] ?? cacheDir,
      },
      encoding: 'utf8',
    })
    expect(installRun.status, installRun.stderr).toBe(0)
    const installEnv = JSON.parse(readFileSync(markerFile, 'utf8')) as {
      electron_config_cache: string
      ELECTRON_CACHE: string
    }
    expect(installEnv.electron_config_cache).toBe(cacheDir)
    expect(installEnv.ELECTRON_CACHE).toBe(cacheDir)

    const installOutputs = Object.fromEntries(
      readFileSync(installOutFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => {
          const idx = line.indexOf('=')
          return [line.slice(0, idx), line.slice(idx + 1)]
        }),
    )
    expect(installOutputs['version']).toBe('0.13.0')
    expect(installOutputs['binary-path']).toContain(path.join('node_modules', 'electron', 'dist'))
    expect(readFileSync(pathFile, 'utf8').trim()).toBe(path.join(fixture, 'node_modules', '.bin'))

    const doctorOutFile = path.join(fixture, 'github_output_doctor')
    const doctorRun = spawnSync(process.execPath, [HELPER_PATH, 'doctor'], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: doctorOutFile,
        STAGEWRIGHT_RUN_DOCTOR: 'true',
        STAGEWRIGHT_FAIL_ON_DOCTOR: 'true',
        STAGEWRIGHT_CLI_PATH: installOutputs['cli-path'] ?? '',
        STAGEWRIGHT_WORKING_DIRECTORY: fixture,
        STAGEWRIGHT_NEEDS_XVFB: 'false',
      },
      encoding: 'utf8',
    })
    expect(doctorRun.status, doctorRun.stderr).toBe(0)
    expect(readFileSync(doctorOutFile, 'utf8')).toContain('doctor-status=pass\n')
  })

  it('fails loudly when electron/install.js exits 0 without provisioning the binary', async () => {
    const fixture = await makeTempDir('sw-noop-install-')
    const outputFile = path.join(fixture, 'github_output')
    const pathFile = path.join(fixture, 'github_path')

    createFakeCorePackage(
      path.join(fixture, 'node_modules', '@electron-stagewright', 'core'),
      '0.13.0',
    )
    createFakePlaywrightPackage(path.join(fixture, 'node_modules', 'playwright'), '1.66.0')
    createFakeElectronPackage(path.join(fixture, 'node_modules', 'electron'), '45.7.0', {
      createBinary: false,
      installScript: 'process.exit(0);\n',
    })

    const installRun = spawnSync(process.execPath, [HELPER_PATH, 'install'], {
      env: {
        ...process.env,
        GITHUB_WORKSPACE: fixture,
        GITHUB_OUTPUT: outputFile,
        GITHUB_PATH: pathFile,
        STAGEWRIGHT_VERSION: 'auto',
        STAGEWRIGHT_ELECTRON_VERSION: '45.7.0',
        STAGEWRIGHT_PLAYWRIGHT_VERSION: '1.66.0',
        STAGEWRIGHT_WORKING_DIRECTORY: fixture,
        STAGEWRIGHT_CACHE_PATH: path.join(fixture, 'cache'),
      },
      encoding: 'utf8',
    })
    expect(installRun.status).not.toBe(0)
    expect(installRun.stderr).toMatch(/Electron binary.*not ready|failed to provision/i)
  })

  it('refuses to execute electron/install.js when it is a symlink escaping electronDir', async () => {
    const fixture = await makeTempDir('sw-installjs-escape-')
    const outside = await makeTempDir('sw-outside-script-')
    const pwnMarker = path.join(outside, 'executed.txt')
    const outsideScript = path.join(outside, 'evil-install.js')
    writeFileSync(
      outsideScript,
      `require('node:fs').writeFileSync(${JSON.stringify(pwnMarker)}, 'pwned');\n`,
      'utf8',
    )

    createFakeCorePackage(
      path.join(fixture, 'node_modules', '@electron-stagewright', 'core'),
      '0.13.0',
    )
    createFakePlaywrightPackage(path.join(fixture, 'node_modules', 'playwright'), '1.66.0')
    const electronDir = path.join(fixture, 'node_modules', 'electron')
    createFakeElectronPackage(electronDir, '45.7.0', { createBinary: false })
    symlinkSync(outsideScript, path.join(electronDir, 'install.js'))

    const installRun = spawnSync(process.execPath, [HELPER_PATH, 'install'], {
      env: {
        ...process.env,
        GITHUB_WORKSPACE: fixture,
        GITHUB_OUTPUT: path.join(fixture, 'github_output'),
        GITHUB_PATH: path.join(fixture, 'github_path'),
        STAGEWRIGHT_VERSION: 'auto',
        STAGEWRIGHT_ELECTRON_VERSION: '45.7.0',
        STAGEWRIGHT_PLAYWRIGHT_VERSION: '1.66.0',
        STAGEWRIGHT_WORKING_DIRECTORY: fixture,
        STAGEWRIGHT_CACHE_PATH: path.join(fixture, 'cache'),
      },
      encoding: 'utf8',
    })
    expect(installRun.status).not.toBe(0)
    expect(installRun.stderr).toMatch(/symlink|escape|containment|install\.js/i)
    expect(() => readFileSync(pwnMarker, 'utf8')).toThrow()
  })
})
