import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_CORE_MANIFEST_PATH = path.resolve(
  HERE,
  '..',
  '..',
  '..',
  'packages',
  'core',
  'package.json',
)
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const OUTPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/
const CONTROL_CHAR_RE = /[\r\n\0]/

function assertNoControlChars(name, value) {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid ${name}: must not contain CR, LF, or NUL control characters.`)
  }
}

function parseSemverTriple(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (match === null) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function isAtLeast(current, floor) {
  if (current[0] !== floor[0]) return current[0] > floor[0]
  if (current[1] !== floor[1]) return current[1] > floor[1]
  return current[2] >= floor[2]
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

function isPathInside(childPath, parentPath) {
  const rel = path.relative(parentPath, childPath)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function isPathInsideOrEqual(childPath, parentPath) {
  const rel = path.relative(parentPath, childPath)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function resolveContainmentBoundary(workingDirectory, env, explicitBoundaryDir) {
  const resolvedRaw = path.resolve(workingDirectory)
  const realWorkingDir = safeRealpath(workingDirectory)
  if (
    explicitBoundaryDir !== undefined &&
    explicitBoundaryDir !== null &&
    explicitBoundaryDir !== ''
  ) {
    const realBoundary = safeRealpath(explicitBoundaryDir)
    if (!isPathInsideOrEqual(realWorkingDir, realBoundary)) {
      throw new Error(
        `Working directory "${workingDirectory}" resolves outside containment boundary ("${realBoundary}").`,
      )
    }
    return realBoundary
  }
  const ghWorkspace = env?.['GITHUB_WORKSPACE']?.trim()
  if (ghWorkspace) {
    const realWorkspace = safeRealpath(ghWorkspace)
    if (isPathInsideOrEqual(realWorkingDir, realWorkspace)) {
      return realWorkspace
    }
    // Allow explicit RUNNER_TEMP working directories (e.g. smoke fixtures) bounded to RUNNER_TEMP,
    // while still failing closed if a symlink inside GITHUB_WORKSPACE escapes into RUNNER_TEMP.
    const runnerTemp = env?.['RUNNER_TEMP']?.trim()
    if (runnerTemp) {
      const rawRunnerTemp = path.resolve(runnerTemp)
      const realRunnerTemp = safeRealpath(rawRunnerTemp)
      const lexicallyInRunnerTemp =
        isPathInsideOrEqual(resolvedRaw, rawRunnerTemp) ||
        isPathInsideOrEqual(resolvedRaw, realRunnerTemp)
      if (lexicallyInRunnerTemp && isPathInsideOrEqual(realWorkingDir, realRunnerTemp)) {
        return realRunnerTemp
      }
    }
    throw new Error(
      `Working directory "${workingDirectory}" resolves outside GITHUB_WORKSPACE containment boundary ("${realWorkspace}").`,
    )
  }
  return null
}

function walkAncestors(startDir, boundaryDir) {
  const dirs = []
  let current = safeRealpath(startDir)
  const stopAt = boundaryDir ? safeRealpath(boundaryDir) : null
  while (true) {
    dirs.push(current)
    if (stopAt !== null && current === stopAt) break
    const parent = path.dirname(current)
    if (parent === current) break
    if (stopAt !== null && !isPathInsideOrEqual(parent, stopAt)) break
    current = parent
  }
  return dirs
}

function isSymlinkContainedInAncestors(realTarget, ancestorDir, allAncestors, boundaryDir) {
  if (boundaryDir !== null && !isPathInside(realTarget, boundaryDir)) {
    return false
  }
  if (isPathInside(realTarget, ancestorDir)) {
    return true
  }
  // Allow pnpm monorepo symlinks that target an ancestor's node_modules store within the boundary.
  for (const dir of allAncestors) {
    const nmDir = path.join(dir, 'node_modules')
    if (isPathInside(realTarget, nmDir)) {
      return true
    }
  }
  return false
}

/**
 * Read bundled default versions and Node floor directly from packages/core/package.json.
 */
export function readBundledDefaults(manifestPath = DEFAULT_CORE_MANIFEST_PATH) {
  let raw
  try {
    raw = readFileSync(manifestPath, 'utf8')
  } catch (err) {
    throw new Error(
      `Unable to read bundled defaults from ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch (err) {
    throw new Error(
      `Unable to read bundled defaults from ${manifestPath}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
    )
  }
  const coreVersion = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
  const playwrightRaw =
    typeof manifest?.devDependencies?.playwright === 'string'
      ? manifest.devDependencies.playwright.trim().replace(/^\^/, '')
      : ''
  const electronRaw =
    typeof manifest?.devDependencies?.electron === 'string'
      ? manifest.devDependencies.electron.trim().replace(/^\^/, '')
      : ''
  const nodeFloorRaw =
    typeof manifest?.engines?.node === 'string'
      ? manifest.engines.node.trim().replace(/^>=\s*/, '')
      : ''

  if (
    !EXACT_SEMVER_RE.test(coreVersion) ||
    !EXACT_SEMVER_RE.test(playwrightRaw) ||
    !EXACT_SEMVER_RE.test(electronRaw) ||
    parseSemverTriple(nodeFloorRaw) === null
  ) {
    throw new Error(
      `Unable to read bundled defaults from ${manifestPath}: missing or malformed version fields.`,
    )
  }

  return {
    coreVersion,
    playwrightVersion: playwrightRaw,
    electronVersion: electronRaw,
    nodeFloor: nodeFloorRaw,
  }
}

export function validateVersionPin(name, raw) {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${name}: expected string.`)
  }
  assertNoControlChars(name, raw)
  const value = raw.trim()
  if (value === 'auto') return 'auto'
  if (!EXACT_SEMVER_RE.test(value)) {
    throw new Error(
      `Invalid ${name} "${value}": expected "auto" or an exact semver version (e.g. 0.13.0).`,
    )
  }
  return value
}

export function validateBooleanInput(name, raw) {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${name}: expected "true" or "false".`)
  }
  assertNoControlChars(name, raw)
  const value = raw.trim()
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`Invalid ${name} "${value}": expected "true" or "false".`)
}

export function parseActionInputs(env = process.env, cwd = process.cwd()) {
  const version = validateVersionPin('version', env['INPUT_VERSION'] ?? 'auto')
  const electronVersion = validateVersionPin(
    'electron-version',
    env['INPUT_ELECTRON_VERSION'] ?? 'auto',
  )
  const playwrightVersion = validateVersionPin(
    'playwright-version',
    env['INPUT_PLAYWRIGHT_VERSION'] ?? 'auto',
  )
  const rawWorkingDir = env['INPUT_WORKING_DIRECTORY'] ?? '.'
  assertNoControlChars('working-directory', rawWorkingDir)
  const workingDirTrimmed = rawWorkingDir.trim() || '.'
  const workingDirectory = path.resolve(cwd, workingDirTrimmed)
  const cache = validateBooleanInput('cache', env['INPUT_CACHE'] ?? 'true')
  const setupXvfb = validateBooleanInput('setup-xvfb', env['INPUT_SETUP_XVFB'] ?? 'true')
  const runDoctor = validateBooleanInput('run-doctor', env['INPUT_RUN_DOCTOR'] ?? 'true')
  const failOnDoctor = validateBooleanInput('fail-on-doctor', env['INPUT_FAIL_ON_DOCTOR'] ?? 'true')

  return {
    version,
    electronVersion,
    playwrightVersion,
    workingDirectory,
    cache,
    setupXvfb,
    runDoctor,
    failOnDoctor,
  }
}

export function checkNodeFloor(currentVersion, floorVersion) {
  const current = parseSemverTriple(currentVersion)
  const floor = parseSemverTriple(floorVersion)
  if (current === null || floor === null) {
    return {
      ok: false,
      warning: `Unable to compare Node.js version "${currentVersion}" against required floor ${floorVersion}. Configure actions/setup-node@v6 with node-version: 26 and check-latest: true.`,
    }
  }
  if (isAtLeast(current, floor)) {
    return { ok: true }
  }
  return {
    ok: false,
    warning: `Node.js ${currentVersion} is below the supported Electron Stagewright floor (>=${floorVersion}). Add actions/setup-node@v6 with node-version: 26 and check-latest: true before this step.`,
  }
}

export function resolveElectronCachePath(
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  workingDirectory = process.cwd(),
) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  const resolveMaybeRelative = (name, rawValue) => {
    assertNoControlChars(name, rawValue)
    const trimmed = rawValue.trim()
    if (pathImpl.isAbsolute(trimmed)) return trimmed
    assertNoControlChars('working-directory', workingDirectory)
    return pathImpl.resolve(workingDirectory, trimmed)
  }

  const primary = env['electron_config_cache']
  if (typeof primary === 'string' && primary.trim() !== '') {
    return resolveMaybeRelative('electron_config_cache', primary)
  }
  const secondary = env['ELECTRON_CACHE']
  if (typeof secondary === 'string' && secondary.trim() !== '') {
    return resolveMaybeRelative('ELECTRON_CACHE', secondary)
  }
  assertNoControlChars('homeDir', homeDir)

  let resolved
  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA']?.trim()
    if (localAppData) assertNoControlChars('LOCALAPPDATA', localAppData)
    const base = localAppData || path.win32.join(homeDir, 'AppData', 'Local')
    resolved = path.win32.join(base, 'electron', 'Cache')
  } else if (platform === 'darwin') {
    resolved = path.posix.join(homeDir, 'Library', 'Caches', 'electron')
  } else {
    const xdgCache = env['XDG_CACHE_HOME']?.trim()
    if (xdgCache) assertNoControlChars('XDG_CACHE_HOME', xdgCache)
    const base = xdgCache || path.posix.join(homeDir, '.cache')
    resolved = path.posix.join(base, 'electron')
  }
  assertNoControlChars('cache-path', resolved)
  return resolved
}

function readPackageJsonVersion(pkgJsonPath) {
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    const version = typeof parsed?.version === 'string' ? parsed.version.trim() : ''
    return EXACT_SEMVER_RE.test(version) ? version : null
  } catch {
    return null
  }
}

function readLockfilePackageVersion(dir, pkgName) {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  const pnpmLock = path.join(dir, 'pnpm-lock.yaml')
  if (existsSync(pnpmLock)) {
    try {
      const text = readFileSync(pnpmLock, 'utf8')
      const pkgEntryRe = new RegExp(
        `(?:^|\\s)['"]?/?${escaped}@(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)(?:\\([^)]*\\))?['"]?:`,
        'm',
      )
      const match = pkgEntryRe.exec(text)
      if (match?.[1] && EXACT_SEMVER_RE.test(match[1])) return match[1]
    } catch {
      // Ignore unreadable lockfile and continue precedence search.
    }
  }

  const npmLock = path.join(dir, 'package-lock.json')
  if (existsSync(npmLock)) {
    try {
      const parsed = JSON.parse(readFileSync(npmLock, 'utf8'))
      const v2 = parsed?.packages?.[`node_modules/${pkgName}`]?.version
      if (typeof v2 === 'string' && EXACT_SEMVER_RE.test(v2)) return v2
      const v1 = parsed?.dependencies?.[pkgName]?.version
      if (typeof v1 === 'string' && EXACT_SEMVER_RE.test(v1)) return v1
    } catch {
      // Ignore malformed package-lock.json.
    }
  }

  const yarnLock = path.join(dir, 'yarn.lock')
  if (existsSync(yarnLock)) {
    try {
      const text = readFileSync(yarnLock, 'utf8')
      const yarnRe = new RegExp(
        `^['"]?${escaped}@[^\\n]+:\\r?\\n\\s+version:?\\s+['"]?(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)['"]?`,
        'm',
      )
      const match = yarnRe.exec(text)
      if (match?.[1] && EXACT_SEMVER_RE.test(match[1])) return match[1]
    } catch {
      // Ignore unreadable yarn.lock.
    }
  }

  return null
}

function extractManifestVersion(pkgJsonPath, pkgName) {
  if (!existsSync(pkgJsonPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    const raw =
      parsed?.dependencies?.[pkgName] ??
      parsed?.devDependencies?.[pkgName] ??
      parsed?.optionalDependencies?.[pkgName]
    if (typeof raw !== 'string') return null
    const spec = raw.trim()
    if (EXACT_SEMVER_RE.test(spec)) return spec
    if (
      spec === '*' ||
      spec === 'latest' ||
      spec.startsWith('workspace:') ||
      spec.startsWith('file:') ||
      spec.startsWith('link:') ||
      spec.startsWith('git') ||
      spec.startsWith('http')
    ) {
      return null
    }
    const rangeMatch = /^(?:\^|~|>=|=)?\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(spec)
    return rangeMatch?.[1] ?? null
  } catch {
    return null
  }
}

function detectPackageVersion(
  pkgName,
  workingDirectory,
  explicitInput,
  bundledFallback,
  boundaryDir,
) {
  const validated = validateVersionPin(`${pkgName}-version`, explicitInput)
  if (validated !== 'auto') return validated

  const realWorkingDir = safeRealpath(workingDirectory)
  const boundary = resolveContainmentBoundary(workingDirectory, process.env, boundaryDir)
  const ancestors = walkAncestors(realWorkingDir, boundary)

  // 1. Installed node_modules/<pkg>/package.json walking upward.
  for (const dir of ancestors) {
    const candidate = path.join(dir, 'node_modules', pkgName, 'package.json')
    if (!existsSync(candidate)) continue
    const realCandidate = safeRealpath(candidate)
    if (!isSymlinkContainedInAncestors(realCandidate, dir, ancestors, boundary)) continue
    const installed = readPackageJsonVersion(realCandidate)
    if (installed !== null) return installed
  }

  // 2. Lockfile exact version walking upward.
  for (const dir of ancestors) {
    const locked = readLockfilePackageVersion(dir, pkgName)
    if (locked !== null) return locked
  }

  // 3. Exact or stripped range version in workingDirectory/package.json.
  const declared = extractManifestVersion(path.join(realWorkingDir, 'package.json'), pkgName)
  if (declared !== null) return declared

  // 4. Bundled default fallback.
  return bundledFallback
}

export function detectElectronVersion(
  workingDirectory,
  explicitInput,
  bundledFallback,
  boundaryDir,
) {
  return detectPackageVersion(
    'electron',
    workingDirectory,
    explicitInput,
    bundledFallback,
    boundaryDir,
  )
}

export function detectPlaywrightVersion(
  workingDirectory,
  explicitInput,
  bundledFallback,
  boundaryDir,
) {
  return detectPackageVersion(
    'playwright',
    workingDirectory,
    explicitInput,
    bundledFallback,
    boundaryDir,
  )
}

function resolveCoreCliPath(realCoreDir, manifest) {
  const rawBin =
    typeof manifest?.bin === 'string'
      ? manifest.bin
      : typeof manifest?.bin?.['electron-stagewright'] === 'string'
        ? manifest.bin['electron-stagewright']
        : './dist/cli.js'
  assertNoControlChars('core bin', rawBin)
  if (path.isAbsolute(rawBin)) {
    return { ok: false, reason: 'Local @electron-stagewright/core bin path must be relative.' }
  }
  const resolvedCli = path.resolve(realCoreDir, rawBin)
  if (!isPathInside(resolvedCli, realCoreDir)) {
    return {
      ok: false,
      reason: 'Local @electron-stagewright/core bin path escapes package directory.',
    }
  }
  if (!existsSync(resolvedCli)) {
    return {
      ok: false,
      reason: `Local @electron-stagewright/core CLI file missing at ${resolvedCli}.`,
    }
  }
  const realCli = safeRealpath(resolvedCli)
  if (!isPathInside(realCli, realCoreDir)) {
    return {
      ok: false,
      reason: 'Local @electron-stagewright/core bin symlink escapes package directory.',
    }
  }
  return { ok: true, cliPath: realCli }
}

function resolvePeerPackageJson(realCoreDir, pkgName, boundary) {
  const peerAncestors = walkAncestors(realCoreDir, boundary)
  for (const dir of peerAncestors) {
    if (path.basename(dir) === 'node_modules') continue
    const candidate = path.join(dir, 'node_modules', pkgName, 'package.json')
    if (!existsSync(candidate)) continue
    const realCandidate = safeRealpath(candidate)
    if (!isSymlinkContainedInAncestors(realCandidate, dir, peerAncestors, boundary)) {
      continue
    }
    return realCandidate
  }
  return null
}

function hasStagewrightBinShim(binDir, platform = process.platform) {
  if (platform === 'win32') {
    return (
      existsSync(path.join(binDir, 'electron-stagewright.cmd')) ||
      existsSync(path.join(binDir, 'electron-stagewright'))
    )
  }
  return existsSync(path.join(binDir, 'electron-stagewright'))
}

function resolveContainedBinDir(candidateBinDir, ancestorDir, ancestors, boundary) {
  if (!existsSync(candidateBinDir)) return null
  try {
    if (!statSync(candidateBinDir).isDirectory()) return null
    const realBinDir = realpathSync(candidateBinDir)
    if (!isSymlinkContainedInAncestors(realBinDir, ancestorDir, ancestors, boundary)) {
      return null
    }
    return realBinDir
  } catch {
    return null
  }
}

export function resolveLocalCore(workingDirectory, env = process.env, explicitBoundaryDir) {
  const realWorkingDir = safeRealpath(workingDirectory)
  const boundary = resolveContainmentBoundary(workingDirectory, env, explicitBoundaryDir)
  const ancestors = walkAncestors(realWorkingDir, boundary)
  const hasElectronOverride =
    typeof env['ELECTRON_OVERRIDE_DIST_PATH'] === 'string' &&
    env['ELECTRON_OVERRIDE_DIST_PATH'].trim() !== ''

  for (const dir of ancestors) {
    const candidatePkgJson = path.join(
      dir,
      'node_modules',
      '@electron-stagewright',
      'core',
      'package.json',
    )
    if (!existsSync(candidatePkgJson)) continue

    const realCorePkgJson = safeRealpath(candidatePkgJson)
    if (!isSymlinkContainedInAncestors(realCorePkgJson, dir, ancestors, boundary)) {
      return {
        found: false,
        reason:
          'Local @electron-stagewright/core symlink escapes workspace or node_modules containment boundary.',
      }
    }

    let manifest
    try {
      manifest = JSON.parse(readFileSync(realCorePkgJson, 'utf8'))
    } catch {
      return { found: false, reason: `Unreadable manifest at ${realCorePkgJson}.` }
    }
    if (manifest?.name !== '@electron-stagewright/core' || typeof manifest?.version !== 'string') {
      return { found: false, reason: `Unexpected package manifest at ${realCorePkgJson}.` }
    }
    const version = manifest.version.trim()
    if (!EXACT_SEMVER_RE.test(version)) {
      return { found: false, reason: `Invalid version "${version}" in ${realCorePkgJson}.` }
    }

    const realCoreDir = path.dirname(realCorePkgJson)
    const cliResult = resolveCoreCliPath(realCoreDir, manifest)
    if (!cliResult.ok) {
      return { found: false, reason: cliResult.reason }
    }

    const resolvedPwPkg = resolvePeerPackageJson(realCoreDir, 'playwright', boundary)
    if (resolvedPwPkg === null) {
      return {
        found: false,
        reason:
          'Local @electron-stagewright/core cannot resolve peer dependency "playwright"; falling back to isolated prefix.',
      }
    }

    const resolvedElectronPkg = resolvePeerPackageJson(realCoreDir, 'electron', boundary)
    let electronDir = null
    let electronVersion = null
    if (resolvedElectronPkg !== null) {
      electronDir = path.dirname(resolvedElectronPkg)
      electronVersion = readPackageJsonVersion(resolvedElectronPkg)
    } else if (!hasElectronOverride) {
      return {
        found: false,
        reason:
          'Local @electron-stagewright/core cannot resolve peer dependency "electron"; falling back to isolated prefix.',
      }
    }

    const localBinCandidate = path.join(realWorkingDir, 'node_modules', '.bin')
    const hoistedBinCandidate = path.resolve(path.dirname(candidatePkgJson), '..', '..', '.bin')
    const safeLocalBin = resolveContainedBinDir(
      localBinCandidate,
      realWorkingDir,
      ancestors,
      boundary,
    )
    const safeHoistedBin = resolveContainedBinDir(hoistedBinCandidate, dir, ancestors, boundary)
    let binDir = ''
    if (safeLocalBin !== null && hasStagewrightBinShim(safeLocalBin)) {
      binDir = safeLocalBin
    } else if (safeHoistedBin !== null && hasStagewrightBinShim(safeHoistedBin)) {
      binDir = safeHoistedBin
    } else if (safeHoistedBin !== null) {
      binDir = safeHoistedBin
    } else if (safeLocalBin !== null) {
      binDir = safeLocalBin
    }

    return {
      found: true,
      version,
      coreDir: realCoreDir,
      cliPath: cliResult.cliPath,
      binDir,
      electronDir,
      electronVersion,
    }
  }

  return {
    found: false,
    reason: 'No local @electron-stagewright/core installation found.',
  }
}

export function resolveElectronPackageDir(
  workingDirectory,
  env = process.env,
  explicitBoundaryDir,
) {
  const realWorkingDir = safeRealpath(workingDirectory)
  const boundary = resolveContainmentBoundary(workingDirectory, env, explicitBoundaryDir)
  const ancestors = walkAncestors(realWorkingDir, boundary)

  for (const dir of ancestors) {
    const candidate = path.join(dir, 'node_modules', 'electron', 'package.json')
    if (!existsSync(candidate)) continue
    const realCandidate = safeRealpath(candidate)
    if (!isSymlinkContainedInAncestors(realCandidate, dir, ancestors, boundary)) continue
    return path.dirname(realCandidate)
  }
  return null
}

function readSafePathTxt(electronDir) {
  const pathTxtFile = path.join(electronDir, 'path.txt')
  if (!existsSync(pathTxtFile)) return null
  try {
    const rel = readFileSync(pathTxtFile, 'utf8').trim()
    if (rel === '' || rel === '.' || rel === '..' || CONTROL_CHAR_RE.test(rel)) return null
    if (rel.split(/[\\/]/).includes('..')) return null
    if (path.isAbsolute(rel) || path.win32.isAbsolute(rel)) return null
    const probeBase = path.resolve(electronDir, 'dist')
    const probeTarget = path.resolve(probeBase, rel)
    if (!isPathInside(probeTarget, probeBase)) return null
    return rel
  } catch {
    return null
  }
}

function platformDefaultElectronExecutable(platform = process.platform) {
  if (platform === 'win32') return 'electron.exe'
  if (platform === 'darwin') return 'Electron.app/Contents/MacOS/Electron'
  return 'electron'
}

export function isElectronBinaryReady(electronDir) {
  try {
    const pkgVersion = readPackageJsonVersion(path.join(electronDir, 'package.json'))
    if (pkgVersion === null) return false

    const distDir = path.resolve(electronDir, 'dist')
    const distVersionRaw = readFileSync(path.join(distDir, 'version'), 'utf8')
      .trim()
      .replace(/^v/, '')
    if (distVersionRaw !== pkgVersion) return false

    const rel = readSafePathTxt(electronDir)
    if (rel === null) return false

    const binaryPath = path.resolve(distDir, rel)
    if (!isPathInside(binaryPath, distDir)) return false

    const st = statSync(binaryPath)
    if (!st.isFile()) return false
    if (process.platform !== 'win32') {
      accessSync(binaryPath, constants.X_OK)
    }

    const realElectronDir = realpathSync(electronDir)
    const realDistDir = realpathSync(distDir)
    if (!isPathInside(realDistDir, realElectronDir)) return false
    const realBinaryPath = realpathSync(binaryPath)
    return isPathInside(realBinaryPath, realDistDir)
  } catch {
    return false
  }
}

function readVerifiedDistBinary(electronDir) {
  if (!electronDir) return ''
  const rel = readSafePathTxt(electronDir)
  if (rel === null) return ''
  const distDir = path.resolve(electronDir, 'dist')
  const binaryPath = path.resolve(distDir, rel)
  if (!isPathInside(binaryPath, distDir)) return ''
  if (!existsSync(binaryPath)) return ''
  try {
    const realElectronDir = realpathSync(electronDir)
    const realDistDir = realpathSync(distDir)
    if (!isPathInside(realDistDir, realElectronDir)) return ''
    const realBinaryPath = realpathSync(binaryPath)
    if (!isPathInside(realBinaryPath, realDistDir)) return ''
    return binaryPath
  } catch {
    return ''
  }
}

export function resolveElectronBinaryPath({
  projectWorkingDirectory,
  isolatedElectronDir,
  env = process.env,
  platform = process.platform,
  boundaryDir,
}) {
  const hasIsolated = typeof isolatedElectronDir === 'string' && isolatedElectronDir.trim() !== ''
  const projectElectronDir =
    !hasIsolated && projectWorkingDirectory
      ? resolveElectronPackageDir(projectWorkingDirectory, env, boundaryDir)
      : null

  const override = env['ELECTRON_OVERRIDE_DIST_PATH']?.trim()
  if (override) {
    assertNoControlChars('ELECTRON_OVERRIDE_DIST_PATH', override)
    const recorded =
      (hasIsolated ? readSafePathTxt(isolatedElectronDir) : null) ??
      (projectElectronDir ? readSafePathTxt(projectElectronDir) : null) ??
      platformDefaultElectronExecutable(platform)
    const resolvedOverride = path.resolve(override)
    const resolvedTarget = path.resolve(resolvedOverride, recorded)
    if (!isPathInside(resolvedTarget, resolvedOverride)) return ''
    const joined = path.join(override, recorded)
    assertNoControlChars('binary-path', joined)
    return joined
  }

  if (hasIsolated) {
    return readVerifiedDistBinary(isolatedElectronDir)
  }

  return readVerifiedDistBinary(projectElectronDir)
}

export function needsHeadlessXvfb(
  platform = process.platform,
  env = process.env,
  setupXvfb = true,
) {
  if (platform !== 'linux' || !setupXvfb) return false
  const hasDisplay = typeof env['DISPLAY'] === 'string' && env['DISPLAY'].trim() !== ''
  const hasWayland =
    typeof env['WAYLAND_DISPLAY'] === 'string' && env['WAYLAND_DISPLAY'].trim() !== ''
  return !hasDisplay && !hasWayland
}

export function resolveNpmInvocation(
  execPath = process.execPath,
  platform = process.platform,
  existsFn = existsSync,
) {
  if (platform === 'win32') {
    const winCli = path.win32.join(
      path.win32.dirname(execPath),
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    )
    if (existsFn(winCli)) {
      return { command: execPath, prefixArgs: [winCli] }
    }
    const winLibCli = path.win32.join(
      path.win32.dirname(execPath),
      '..',
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    )
    if (existsFn(winLibCli)) {
      return { command: execPath, prefixArgs: [winLibCli] }
    }
    throw new Error(
      `Unable to locate npm-cli.js for Windows Node executable "${execPath}"; refusing to fall back to cmd.exe.`,
    )
  }

  const posixLibCli = path.posix.join(
    path.posix.dirname(execPath),
    '..',
    'lib',
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  )
  if (existsFn(posixLibCli)) {
    return { command: execPath, prefixArgs: [posixLibCli] }
  }
  const posixSiblingCli = path.posix.join(
    path.posix.dirname(execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  )
  if (existsFn(posixSiblingCli)) {
    return { command: execPath, prefixArgs: [posixSiblingCli] }
  }
  return { command: 'npm', prefixArgs: [] }
}

export function formatGithubOutputLine(key, value) {
  if (!OUTPUT_KEY_RE.test(key)) {
    throw new Error(`Invalid GitHub output key "${key}".`)
  }
  const str = String(value)
  assertNoControlChars(`output "${key}"`, str)
  return `${key}=${str}\n`
}

export function appendGithubOutputs(filePath, outputs) {
  if (!filePath) return
  let payload = ''
  for (const [key, value] of Object.entries(outputs)) {
    payload += formatGithubOutputLine(key, value)
  }
  appendFileSync(filePath, payload, 'utf8')
}

export function appendGithubPath(filePath, dirPath) {
  if (!filePath || !dirPath) return
  assertNoControlChars('GITHUB_PATH entry', dirPath)
  appendFileSync(filePath, `${dirPath}\n`, 'utf8')
}

export function parseDoctorJsonOutput(stdout, exitCode) {
  if (exitCode !== 0) return 'fail'
  const trimmed = stdout.trim()
  if (trimmed === '') return 'fail'
  try {
    const parsed = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === 'object' && parsed.ok === true ? 'pass' : 'fail'
  } catch {
    return 'fail'
  }
}

export function runDoctorPreflight({
  runDoctor,
  failOnDoctor,
  cliPath,
  workingDirectory,
  needsXvfb,
  githubOutputPath,
  env = process.env,
}) {
  if (!runDoctor) {
    appendGithubOutputs(githubOutputPath, { 'doctor-status': 'skipped' })
    return { status: 'skipped', exitCode: 0 }
  }

  const command = needsXvfb ? 'xvfb-run' : process.execPath
  const args = needsXvfb
    ? ['--auto-servernum', process.execPath, cliPath, 'doctor', '--json']
    : [cliPath, 'doctor', '--json']

  const result = spawnSync(command, args, {
    cwd: workingDirectory,
    env,
    encoding: 'utf8',
    shell: false,
  })

  if (result.stdout) process.stderr.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error) {
    process.stderr.write(`doctor invocation error: ${result.error.message}\n`)
  }

  const status = result.error ? 'fail' : parseDoctorJsonOutput(result.stdout ?? '', result.status)

  appendGithubOutputs(githubOutputPath, { 'doctor-status': status })
  const exitCode = status === 'fail' && failOnDoctor ? 1 : 0
  return { status, exitCode }
}

function ensureElectronBinary(electronDir, cachePath, env) {
  if (env['ELECTRON_OVERRIDE_DIST_PATH']?.trim()) {
    return
  }
  if (!electronDir) {
    throw new Error(
      'Cannot provision Electron binary: electron package directory was not resolved.',
    )
  }
  if (isElectronBinaryReady(electronDir)) {
    return
  }
  const installScript = path.join(electronDir, 'install.js')
  if (!existsSync(installScript)) {
    throw new Error(`Electron install script not found at ${installScript}.`)
  }
  const realElectronDir = realpathSync(electronDir)
  const realInstallScript = realpathSync(installScript)
  if (!isPathInside(realInstallScript, realElectronDir)) {
    throw new Error(
      `Refusing to execute electron install.js: symlink "${installScript}" escapes "${realElectronDir}".`,
    )
  }
  mkdirSync(cachePath, { recursive: true })
  const result = spawnSync(process.execPath, [realInstallScript], {
    cwd: realElectronDir,
    env: {
      ...env,
      electron_config_cache: cachePath,
      ELECTRON_CACHE: cachePath,
    },
    encoding: 'utf8',
    shell: false,
  })
  if (result.stdout) process.stderr.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error) {
    throw new Error(`Failed to execute electron install.js: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`electron install.js exited with status ${String(result.status)}.`)
  }
  if (!isElectronBinaryReady(electronDir)) {
    throw new Error(
      `Electron binary is not ready after running install.js in ${electronDir} (install.js exited 0 without provisioning a valid dist binary and path.txt).`,
    )
  }
}

const ALLOWED_NPM_ENV_KEYS_LOWER = new Set([
  'path',
  'pathext',
  'home',
  'userprofile',
  'homedrive',
  'homepath',
  'appdata',
  'localappdata',
  'temp',
  'tmp',
  'tmpdir',
  'systemroot',
  'windir',
  'lang',
  'lc_all',
  'lc_ctype',
  'term',
  'tz',
  'ssl_cert_file',
  'ssl_cert_dir',
  'node_extra_ca_certs',
  'xdg_cache_home',
  'xdg_config_home',
  'xdg_data_home',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
])

function probeLstat(targetPath) {
  try {
    return lstatSync(targetPath)
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null
    }
    throw err
  }
}

export function buildIsolatedNpmEnv(env = process.env, cachePath) {
  assertNoControlChars('cache-path', cachePath)
  const scrubbed = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (lower === 'npm_config_ignore_scripts') continue
    if (ALLOWED_NPM_ENV_KEYS_LOWER.has(lower) || lower.startsWith('npm_config_')) {
      scrubbed[key] = value
    }
  }
  scrubbed['electron_config_cache'] = cachePath
  scrubbed['ELECTRON_CACHE'] = cachePath
  return scrubbed
}

export function buildIsolatedNpmArgs(
  toolDir,
  coreVersion,
  playwrightVersion,
  electronVersion,
  prefixArgs = [],
) {
  const safeCore = validateVersionPin('version', coreVersion)
  const safePlaywright = validateVersionPin('playwright-version', playwrightVersion)
  const safeElectron = validateVersionPin('electron-version', electronVersion)
  if (safeCore === 'auto' || safePlaywright === 'auto' || safeElectron === 'auto') {
    throw new Error('Isolated tool prefix requires resolved exact versions.')
  }
  assertNoControlChars('toolDir', toolDir)
  return [
    ...prefixArgs,
    'install',
    '--prefix',
    toolDir,
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--save-exact',
    `@electron-stagewright/core@${safeCore}`,
    `playwright@${safePlaywright}`,
    `electron@${safeElectron}`,
  ]
}

export function prepareIsolatedToolDir(
  coreVersion,
  playwrightVersion,
  electronVersion,
  env = process.env,
) {
  const safeCore = validateVersionPin('version', coreVersion)
  const safePlaywright = validateVersionPin('playwright-version', playwrightVersion)
  const safeElectron = validateVersionPin('electron-version', electronVersion)
  if (safeCore === 'auto' || safePlaywright === 'auto' || safeElectron === 'auto') {
    throw new Error('Isolated tool prefix requires resolved exact versions.')
  }

  const keyHash = createHash('sha256')
    .update(`${safeCore}:${safePlaywright}:${safeElectron}`)
    .digest('hex')
    .slice(0, 12)

  const rawRunnerTemp = env['RUNNER_TEMP']
  let toolDir
  if (typeof rawRunnerTemp === 'string' && rawRunnerTemp.trim() !== '') {
    assertNoControlChars('RUNNER_TEMP', rawRunnerTemp)
    const baseDir = safeRealpath(rawRunnerTemp.trim())
    assertNoControlChars('RUNNER_TEMP', baseDir)
    toolDir = path.join(baseDir, `stagewright-setup-${keyHash}`)
    assertNoControlChars('toolDir', toolDir)
    const dirStat = probeLstat(toolDir)
    if (dirStat !== null) {
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error(`Refusing to use symlinked or non-directory isolated toolDir "${toolDir}".`)
      }
    } else {
      mkdirSync(toolDir, { recursive: true, mode: 0o700 })
      const createdStat = lstatSync(toolDir)
      if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
        throw new Error(`Refusing to use symlinked isolated toolDir "${toolDir}".`)
      }
    }
  } else {
    const tmpBase = safeRealpath(os.tmpdir())
    assertNoControlChars('tmpdir', tmpBase)
    toolDir = mkdtempSync(path.join(tmpBase, `stagewright-setup-${keyHash}-`))
  }

  const toolPkgPath = path.join(toolDir, 'package.json')
  const pkgStat = probeLstat(toolPkgPath)
  if (pkgStat !== null) {
    if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) {
      throw new Error(`Refusing to write symlinked or non-regular manifest "${toolPkgPath}".`)
    }
  } else {
    writeFileSync(
      toolPkgPath,
      `${JSON.stringify({ name: 'stagewright-setup-prefix', private: true }, null, 2)}\n`,
      { encoding: 'utf8', flag: 'wx' },
    )
  }

  return toolDir
}

function installIsolatedToolPrefix({
  coreVersion,
  playwrightVersion,
  electronVersion,
  cachePath,
  env,
}) {
  const toolDir = prepareIsolatedToolDir(coreVersion, playwrightVersion, electronVersion, env)
  mkdirSync(cachePath, { recursive: true })
  const npm = resolveNpmInvocation(process.execPath, process.platform)
  const npmArgs = buildIsolatedNpmArgs(
    toolDir,
    coreVersion,
    playwrightVersion,
    electronVersion,
    npm.prefixArgs,
  )
  const installRes = spawnSync(npm.command, npmArgs, {
    cwd: toolDir,
    env: buildIsolatedNpmEnv(env, cachePath),
    encoding: 'utf8',
    shell: false,
  })
  if (installRes.stdout) process.stderr.write(installRes.stdout)
  if (installRes.stderr) process.stderr.write(installRes.stderr)
  if (installRes.error) {
    throw new Error(`Failed to invoke npm install: ${installRes.error.message}`)
  }
  if (installRes.status !== 0) {
    throw new Error(`Isolated npm install exited with status ${String(installRes.status)}.`)
  }

  const local = resolveLocalCore(toolDir, env, toolDir)
  if (!local.found) {
    throw new Error(`Isolated installation verification failed: ${local.reason}`)
  }
  ensureElectronBinary(local.electronDir, cachePath, env)
  return local
}

function cmdResolve() {
  const defaults = readBundledDefaults()
  const inputs = parseActionInputs(process.env, process.cwd())
  resolveContainmentBoundary(inputs.workingDirectory, process.env)

  const nodeCheck = checkNodeFloor(process.version, defaults.nodeFloor)
  if (!nodeCheck.ok && nodeCheck.warning) {
    process.stderr.write(`::warning::${nodeCheck.warning}\n`)
  }

  const electronVersion = detectElectronVersion(
    inputs.workingDirectory,
    inputs.electronVersion,
    defaults.electronVersion,
  )
  const playwrightVersion = detectPlaywrightVersion(
    inputs.workingDirectory,
    inputs.playwrightVersion,
    defaults.playwrightVersion,
  )
  const cachePath = resolveElectronCachePath(
    process.platform,
    process.env,
    os.homedir(),
    inputs.workingDirectory,
  )
  const needsXvfb = needsHeadlessXvfb(process.platform, process.env, inputs.setupXvfb)
  const xvfbPrefix = needsXvfb ? 'xvfb-run --auto-servernum' : ''

  appendGithubOutputs(process.env['GITHUB_OUTPUT'], {
    'version-request': inputs.version,
    'electron-version': electronVersion,
    'playwright-version': playwrightVersion,
    'working-directory': inputs.workingDirectory,
    cache: inputs.cache ? 'true' : 'false',
    'cache-path': cachePath,
    'needs-xvfb': needsXvfb ? 'true' : 'false',
    'xvfb-prefix': xvfbPrefix,
    'run-doctor': inputs.runDoctor ? 'true' : 'false',
    'fail-on-doctor': inputs.failOnDoctor ? 'true' : 'false',
  })
}

function cmdInstall() {
  const defaults = readBundledDefaults()
  const versionReq = validateVersionPin('version', process.env['STAGEWRIGHT_VERSION'] ?? 'auto')
  const electronVersion = validateVersionPin(
    'electron-version',
    process.env['STAGEWRIGHT_ELECTRON_VERSION'] ?? defaults.electronVersion,
  )
  const playwrightVersion = validateVersionPin(
    'playwright-version',
    process.env['STAGEWRIGHT_PLAYWRIGHT_VERSION'] ?? defaults.playwrightVersion,
  )
  const workingDirectory = process.env['STAGEWRIGHT_WORKING_DIRECTORY'] ?? process.cwd()
  assertNoControlChars('working-directory', workingDirectory)
  resolveContainmentBoundary(workingDirectory, process.env)
  const rawCachePath = process.env['STAGEWRIGHT_CACHE_PATH']?.trim()
  const cachePath = rawCachePath
    ? resolveElectronCachePath(
        process.platform,
        { electron_config_cache: rawCachePath },
        os.homedir(),
        workingDirectory,
      )
    : resolveElectronCachePath(process.platform, process.env, os.homedir(), workingDirectory)
  assertNoControlChars('cache-path', cachePath)

  let resolved = null
  let isolatedElectronDir = null

  if (versionReq === 'auto') {
    const local = resolveLocalCore(workingDirectory, process.env)
    if (local.found) {
      process.stderr.write(
        `Reusing project-local @electron-stagewright/core@${local.version} from ${local.coreDir}\n`,
      )
      ensureElectronBinary(local.electronDir, cachePath, process.env)
      resolved = local
    } else {
      process.stderr.write(`${local.reason} Installing isolated prefix.\n`)
    }
  }

  if (resolved === null) {
    const coreToInstall = versionReq === 'auto' ? defaults.coreVersion : versionReq
    const pwToInstall =
      playwrightVersion === 'auto' ? defaults.playwrightVersion : playwrightVersion
    const electronToInstall =
      electronVersion === 'auto' ? defaults.electronVersion : electronVersion
    resolved = installIsolatedToolPrefix({
      coreVersion: coreToInstall,
      playwrightVersion: pwToInstall,
      electronVersion: electronToInstall,
      cachePath,
      env: process.env,
    })
    isolatedElectronDir = resolved.electronDir
  }

  if (resolved.binDir) {
    appendGithubPath(process.env['GITHUB_PATH'], resolved.binDir)
  }

  const binaryPath =
    isolatedElectronDir !== null
      ? resolveElectronBinaryPath({
          isolatedElectronDir,
          env: process.env,
          platform: process.platform,
        })
      : resolveElectronBinaryPath({
          projectWorkingDirectory: workingDirectory,
          env: process.env,
          platform: process.platform,
        })
  const finalElectronVersion = resolved.electronVersion ?? electronVersion

  appendGithubOutputs(process.env['GITHUB_OUTPUT'], {
    version: resolved.version,
    'cli-path': resolved.cliPath,
    'binary-path': binaryPath,
    'electron-version': finalElectronVersion,
  })
}

function cmdDoctor() {
  const runDoctor = validateBooleanInput(
    'run-doctor',
    process.env['STAGEWRIGHT_RUN_DOCTOR'] ?? 'true',
  )
  const failOnDoctor = validateBooleanInput(
    'fail-on-doctor',
    process.env['STAGEWRIGHT_FAIL_ON_DOCTOR'] ?? 'true',
  )
  const needsXvfb = validateBooleanInput(
    'needs-xvfb',
    process.env['STAGEWRIGHT_NEEDS_XVFB'] ?? 'false',
  )
  const cliPath = process.env['STAGEWRIGHT_CLI_PATH'] ?? ''
  const workingDirectory = process.env['STAGEWRIGHT_WORKING_DIRECTORY'] ?? process.cwd()
  assertNoControlChars('cli-path', cliPath)
  assertNoControlChars('working-directory', workingDirectory)

  const outcome = runDoctorPreflight({
    runDoctor,
    failOnDoctor,
    cliPath,
    workingDirectory,
    needsXvfb,
    githubOutputPath: process.env['GITHUB_OUTPUT'],
    env: process.env,
  })
  process.exitCode = outcome.exitCode
}

const isMain =
  process.argv[1] !== undefined &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url))

if (isMain) {
  const subcommand = process.argv[2]
  try {
    if (subcommand === 'resolve') {
      cmdResolve()
    } else if (subcommand === 'install') {
      cmdInstall()
    } else if (subcommand === 'doctor') {
      cmdDoctor()
    } else {
      throw new Error(
        `Unknown subcommand "${String(subcommand)}". Expected resolve, install, or doctor.`,
      )
    }
  } catch (err) {
    process.stderr.write(
      `setup-stagewright error: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    process.exitCode = 1
  }
}
