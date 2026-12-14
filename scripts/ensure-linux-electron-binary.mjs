import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream, createWriteStream, realpathSync } from 'node:fs'
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)
const DOWNLOAD_ATTEMPTS = 3
const REQUIRED_ELECTRON_PACKAGES = [
  'packages/core/package.json',
  'packages/host-supervisor/package.json',
  'packages/origin-migration/package.json',
]

function normalizeVersion(version) {
  return version.trim().replace(/^v/, '')
}

/** Parse Electron's SHASUMS256.txt and return the lowercase 64-hex SHA-256 for `filename`. */
export function parseSha256Sums(content, filename) {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line)
    if (match?.[1] !== undefined && match[2]?.trim() === filename) {
      return match[1].toLowerCase()
    }
  }
  throw new Error(`SHASUMS256.txt did not contain a checksum for ${filename}`)
}

/** Compute a file's SHA-256 hex digest and compare it with `expectedHex`. */
export async function verifyFileSha256(filePath, expectedHex) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(filePath), hash)
  return hash.digest('hex') === expectedHex.toLowerCase()
}

/**
 * Return true iff `electronDir` holds an extracted, executable binary whose `dist/version`
 * matches `expectedVersion` and whose `path.txt` points to a real file (never a directory).
 */
export async function isExtractedBinaryValid(electronDir, expectedVersion) {
  const expected = normalizeVersion(expectedVersion)
  if (expected === '') return false
  try {
    const relPath = (await readFile(path.join(electronDir, 'path.txt'), 'utf8')).trim()
    if (relPath === '' || relPath === '.' || relPath === '..' || path.isAbsolute(relPath)) {
      return false
    }
    const distDir = path.resolve(electronDir, 'dist')
    const binaryPath = path.resolve(distDir, relPath)
    if (binaryPath === distDir || !binaryPath.startsWith(`${distDir}${path.sep}`)) {
      return false
    }
    const binaryStat = await stat(binaryPath)
    if (!binaryStat.isFile()) return false
    await access(binaryPath, constants.X_OK)
    const distVersion = normalizeVersion(await readFile(path.join(distDir, 'version'), 'utf8'))
    return distVersion === expected
  } catch {
    return false
  }
}

/**
 * Verify every workspace package that can resolve `electron/package.json` resolves to the exact
 * same Electron version and physical install directory, and matches `expectedLine` when given.
 */
export async function resolveWorkspaceElectron(rootDir, opts = {}) {
  const candidates = new Set(['package.json', ...REQUIRED_ELECTRON_PACKAGES])
  const packagesDir = path.join(rootDir, 'packages')
  try {
    const entries = await readdir(packagesDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) {
        candidates.add(`packages/${entry.name}/package.json`)
      }
    }
  } catch {
    // Allow synthetic test roots that only create explicit package paths.
  }

  const requiredSet = new Set(REQUIRED_ELECTRON_PACKAGES)
  const resolved = []
  for (const relPkg of candidates) {
    const pkgPath = path.join(rootDir, relPkg)
    try {
      await access(pkgPath)
    } catch {
      if (requiredSet.has(relPkg)) {
        throw new Error(`Missing required workspace package manifest: ${relPkg}`)
      }
      continue
    }
    const req = createRequire(pkgPath)
    let resolvedPkgPath
    try {
      resolvedPkgPath = realpathSync(req.resolve('electron/package.json'))
    } catch (error) {
      if (requiredSet.has(relPkg)) {
        throw new Error(`Required package ${relPkg} could not resolve electron/package.json`, {
          cause: error,
        })
      }
      continue
    }
    const parsed = JSON.parse(await readFile(resolvedPkgPath, 'utf8'))
    const version = typeof parsed.version === 'string' ? normalizeVersion(parsed.version) : ''
    if (version === '') {
      throw new Error(`Invalid empty Electron version in ${resolvedPkgPath}`)
    }
    resolved.push({ package: relPkg, dir: path.dirname(resolvedPkgPath), version })
  }

  if (resolved.length === 0) {
    throw new Error('No workspace package resolved electron/package.json')
  }
  const versions = new Set(resolved.map((entry) => entry.version))
  const dirs = new Set(resolved.map((entry) => entry.dir))
  if (versions.size !== 1 || dirs.size !== 1) {
    throw new Error(`Mismatched workspace Electron installs: ${JSON.stringify(resolved)}`)
  }
  const [version] = versions
  const [dir] = dirs
  if (opts.expectedLine !== undefined && !version.startsWith(`${opts.expectedLine}.`)) {
    throw new Error(`Expected Electron ${opts.expectedLine}.x, got ${version}`)
  }
  return { version, dir, packages: resolved.map((entry) => entry.package) }
}

async function downloadToTemp(url, temporaryPath) {
  let lastError
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    await rm(temporaryPath, { force: true })
    try {
      const response = await fetch(url)
      if (!response.ok || response.body === null) {
        throw new Error(`Download failed (${response.status}) for ${url}`)
      }
      await pipeline(Readable.fromWeb(response.body), createWriteStream(temporaryPath))
      return
    } catch (error) {
      lastError = error
      await rm(temporaryPath, { force: true })
      if (attempt < DOWNLOAD_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 500))
      }
    }
  }
  throw lastError
}

async function ensureLinuxElectronBinary(rootDir, rawVersion) {
  const version = normalizeVersion(rawVersion)
  if (version === '') throw new Error('Missing --version for ensure command')
  const coreReq = createRequire(path.join(rootDir, 'packages/core/package.json'))
  const electronDir = path.dirname(realpathSync(coreReq.resolve('electron/package.json')))

  if (await isExtractedBinaryValid(electronDir, version)) {
    console.error(`Electron binary already present (v${version}).`)
  } else {
    const zipName = `electron-v${version}-linux-x64.zip`
    const releaseBase = `https://github.com/electron/electron/releases/download/v${version}`
    const cacheDir = path.join(homedir(), '.cache', 'electron')
    const cacheZip = path.join(cacheDir, zipName)
    const cacheSums = path.join(cacheDir, `SHASUMS256-v${version}.txt`)
    await mkdir(cacheDir, { recursive: true })

    let sumsContent
    try {
      sumsContent = await readFile(cacheSums, 'utf8')
      parseSha256Sums(sumsContent, zipName)
    } catch {
      const tmpSums = `${cacheSums}.partial-${process.pid}`
      await downloadToTemp(`${releaseBase}/SHASUMS256.txt`, tmpSums)
      sumsContent = await readFile(tmpSums, 'utf8')
      parseSha256Sums(sumsContent, zipName)
      await rename(tmpSums, cacheSums)
    }
    const expectedSha256 = parseSha256Sums(sumsContent, zipName)

    let cacheValid = false
    try {
      const zipStat = await stat(cacheZip)
      if (zipStat.isFile() && zipStat.size > 0) {
        cacheValid = await verifyFileSha256(cacheZip, expectedSha256)
      }
    } catch {
      cacheValid = false
    }

    if (!cacheValid) {
      await rm(cacheZip, { force: true })
      console.error(`Electron binary missing — installing ${zipName} with SHA-256 verification.`)
      const tmpZip = `${cacheZip}.partial-${process.pid}`
      await downloadToTemp(`${releaseBase}/${zipName}`, tmpZip)
      const verified = await verifyFileSha256(tmpZip, expectedSha256)
      if (!verified) {
        await rm(tmpZip, { force: true })
        throw new Error(`SHA-256 verification failed for downloaded ${zipName}`)
      }
      await rename(tmpZip, cacheZip)
    } else {
      console.error(`Verified cached ${zipName} against SHASUMS256.txt.`)
    }

    const distDir = path.join(electronDir, 'dist')
    await rm(distDir, { recursive: true, force: true })
    await rm(path.join(electronDir, 'path.txt'), { force: true })
    await mkdir(distDir, { recursive: true })
    await execFile('unzip', ['-q', cacheZip, '-d', distDir])
    await writeFile(path.join(electronDir, 'path.txt'), 'electron', 'utf8')
    if (!(await isExtractedBinaryValid(electronDir, version))) {
      throw new Error(`Extracted Electron binary failed validation in ${electronDir}`)
    }
  }

  const resolvedBinary = coreReq('electron')
  console.error(`Electron resolved to: ${resolvedBinary}`)
}

async function main() {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'verify-workspace') {
    let expectedLine
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--line' && rest[i + 1] !== undefined) {
        expectedLine = rest[i + 1]
        i += 1
      } else {
        throw new Error(`Unknown argument for verify-workspace: ${rest[i]}`)
      }
    }
    const { version } = await resolveWorkspaceElectron(rootDir, { expectedLine })
    process.stdout.write(version)
    return
  }
  if (command === 'ensure') {
    let version = ''
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--version' && rest[i + 1] !== undefined) {
        version = rest[i + 1]
        i += 1
      } else {
        throw new Error(`Unknown argument for ensure: ${rest[i]}`)
      }
    }
    await ensureLinuxElectronBinary(rootDir, version)
    return
  }
  throw new Error(
    `Usage: ensure-linux-electron-binary.mjs <verify-workspace [--line N] | ensure --version X.Y.Z>`,
  )
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main()
}
