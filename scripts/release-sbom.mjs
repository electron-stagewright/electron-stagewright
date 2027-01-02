import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { execPackageCommand } from './package-command.mjs'
import { loadPublishablePackages, selectedNames } from './release-publish.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_OUTPUT = 'output/sbom'
const CYCLONEDX_SPEC_VERSION = '1.6'
const SPDX_VERSION = 'SPDX-2.3'
const MAX_CONCURRENCY = 4
export const PNPM_SBOM_TIMEOUT_MS = 60_000
const RESERVED_FILENAMES = new Set(['sbom.cdx.json', 'sbom.spdx.json', 'SHA256SUMS.txt'])
const UNSAFE_SHELL_META_PATTERN = /[%&|^<>()!"]/
const VALID_NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

function hasUnsafeShellPathChar(value) {
  if (UNSAFE_SHELL_META_PATTERN.test(value)) return true
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function assertSafeShellPath(value, label) {
  if (value.includes('%')) {
    throw new Error(`${label} must not contain "%": ${value}`)
  }
  if (hasUnsafeShellPathChar(value)) {
    throw new Error(`${label} contains unsafe shell or control characters: ${value}`)
  }
}

function isSafeBareFilename(filename) {
  if (typeof filename !== 'string' || filename === '' || filename.includes('..')) return false
  if (filename.includes('/') || filename.includes('\\') || path.basename(filename) !== filename) {
    return false
  }
  if (/\s/.test(filename)) return false
  for (let index = 0; index < filename.length; index += 1) {
    const code = filename.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

/** Parse the explicit CLI surface used by `pnpm release:sbom` and the release workflow. */
export function parseSbomArguments(argv) {
  const options = {
    packages: 'all',
    output: DEFAULT_OUTPUT,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--packages' || arg === '--output') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${arg} requires a value`)
      }
      if (arg === '--packages') {
        if (value.trim() === '') {
          throw new Error('--packages must be "all" or a comma-separated package list')
        }
        options.packages = value
      } else {
        if (value.trim() === '') {
          throw new Error('--output must not be empty')
        }
        options.output = value
      }
      index += 1
    } else {
      throw new Error(`Unknown SBOM option: ${arg}`)
    }
  }

  return options
}

function isInsideOrEqual(base, target, pathImpl) {
  const rel = pathImpl.relative(base, target)
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel))
  )
}

function isStrictlyInside(base, target, pathImpl) {
  const rel = pathImpl.relative(base, target)
  return (
    rel !== '' && rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel)
  )
}

/**
 * Resolve and validate the SBOM output directory.
 *
 * Accepts either a path strictly inside `<repoRoot>/output/` (managed output that may be wiped
 * before generation) or an external directory that is not a filesystem root, `os.tmpdir()`, the
 * repository root, or an ancestor of the repository root. Rejects `%` anywhere in the resolved
 * path so neither `pnpm sbom --out` nor Windows `cmd.exe` can expand template or env tokens.
 */
export function resolveSafeOutputDirectory(
  rawOutput,
  { root = ROOT, tmpDir = os.tmpdir(), pathImpl = path } = {},
) {
  if (typeof rawOutput !== 'string' || rawOutput.trim() === '') {
    throw new Error('SBOM output directory must be a non-empty path')
  }
  assertSafeShellPath(rawOutput, 'SBOM output path')

  const resolvedRoot = pathImpl.resolve(root)
  const resolvedTmpDir = pathImpl.resolve(tmpDir)
  const resolved = pathImpl.resolve(resolvedRoot, rawOutput)

  assertSafeShellPath(resolved, 'Resolved SBOM output path')
  if (pathImpl.parse(resolved).root === resolved) {
    throw new Error(`Refusing to use filesystem root as SBOM output directory: ${resolved}`)
  }
  if (pathImpl.relative(resolvedTmpDir, resolved) === '') {
    throw new Error(`Refusing to use system temp root as SBOM output directory: ${resolved}`)
  }
  if (isInsideOrEqual(resolved, resolvedRoot, pathImpl)) {
    throw new Error(
      `Refusing to use repository root or ancestor as SBOM output directory: ${resolved}`,
    )
  }

  const repoOutputBase = pathImpl.join(resolvedRoot, 'output')
  const insideRepo = isInsideOrEqual(resolvedRoot, resolved, pathImpl)
  const isRepoOutput = isStrictlyInside(repoOutputBase, resolved, pathImpl)

  if (insideRepo && !isRepoOutput) {
    throw new Error(
      `Repository-internal SBOM output must live strictly under ${repoOutputBase} (got ${resolved})`,
    )
  }

  return { outputDirectory: resolved, isRepoOutput }
}

/** Build a flat, deterministic per-package CycloneDX filename safe for GitHub Release assets. */
export function sanitizePackageFilename(name, version) {
  if (typeof name !== 'string' || typeof version !== 'string') {
    throw new Error('Package name and version must be strings')
  }
  const safeName = name.replace(/^@/, '').replaceAll('/', '-')
  if (
    !/^[A-Za-z0-9._-]+$/.test(safeName) ||
    !/^[A-Za-z0-9._+-]+$/.test(version) ||
    safeName.includes('..') ||
    version.includes('..')
  ) {
    throw new Error(`Unsafe package identifier for SBOM filename: ${name}@${version}`)
  }
  const filename = `${safeName}-${version}.cdx.json`
  if (RESERVED_FILENAMES.has(filename)) {
    throw new Error(`Package SBOM filename collides with reserved output name: ${filename}`)
  }
  return filename
}

/** Build concrete `pnpm sbom` arguments, rejecting unsafe filters and shell/control chars in `--out`. */
export function buildPnpmSbomArgs({ format, filterPackages, outPath }) {
  if (format !== 'cyclonedx' && format !== 'spdx') {
    throw new Error(`Unsupported SBOM format: ${String(format)}`)
  }
  if (!Array.isArray(filterPackages) || filterPackages.length === 0) {
    throw new Error('At least one package filter is required for pnpm sbom')
  }
  for (const pkgName of filterPackages) {
    if (
      typeof pkgName !== 'string' ||
      pkgName.includes('..') ||
      !VALID_NPM_PACKAGE_NAME_PATTERN.test(pkgName)
    ) {
      throw new Error(`Invalid package filter for pnpm sbom: ${String(pkgName)}`)
    }
  }
  if (typeof outPath !== 'string' || outPath.trim() === '') {
    throw new Error('SBOM --out path must be a non-empty string')
  }
  assertSafeShellPath(outPath, 'SBOM --out path')

  const args = ['sbom', '--prod', '--exclude-peers', '--fail-if-no-match', '--sbom-format', format]
  if (format === 'cyclonedx') {
    args.push('--sbom-spec-version', CYCLONEDX_SPEC_VERSION)
  }
  for (const pkgName of filterPackages) {
    args.push('--filter', pkgName)
  }
  args.push('--out', outPath)
  return args
}

/** Build bounded child-process execution options for `pnpm sbom`. */
export function buildPnpmSbomExecOptions({ timeoutMs = PNPM_SBOM_TIMEOUT_MS } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`SBOM timeout must be a positive number (got ${String(timeoutMs)})`)
  }
  return {
    cwd: ROOT,
    maxBuffer: 8 * 1024 * 1024,
    timeout: timeoutMs,
  }
}

/** Format bare-basename SHA-256 checksums compatible with `shasum -a 256 -c` / `sha256sum -c`. */
export function formatSha256Sums(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('SHA256SUMS entries must be a non-empty array')
  }
  const seenFilenames = new Set()
  const sorted = [...entries].sort((a, b) =>
    a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0,
  )
  const lines = sorted.map(({ filename, digest }) => {
    if (!isSafeBareFilename(filename)) {
      throw new Error(
        `SHA256SUMS entry must use a safe bare basename (got ${JSON.stringify(filename)})`,
      )
    }
    if (seenFilenames.has(filename)) {
      throw new Error(`Duplicate SHA256SUMS entry: ${filename}`)
    }
    seenFilenames.add(filename)
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error(`Invalid SHA-256 digest for ${filename}`)
    }
    return `${digest}  ${filename}`
  })
  return `${lines.join('\n')}\n`
}

async function lstatOrNull(targetPath) {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

async function prepareOutputDirectory({ outputDirectory, isRepoOutput }) {
  const existing = await lstatOrNull(outputDirectory)
  if (existing !== null && existing.isSymbolicLink()) {
    throw new Error(`Refusing to write SBOMs to symlinked output directory: ${outputDirectory}`)
  }

  if (isRepoOutput) {
    // Reject symlinked ancestors between <repoRoot>/output and outputDirectory before wiping.
    const realRoot = await realpath(ROOT)
    const relativeSegments = path.relative(ROOT, outputDirectory).split(path.sep)
    let cursor = ROOT
    for (const segment of relativeSegments) {
      cursor = path.join(cursor, segment)
      const stat = await lstatOrNull(cursor)
      if (stat === null) break
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symlinked output ancestor: ${cursor}`)
      }
      if (!stat.isDirectory()) {
        throw new Error(`SBOM output path component is not a directory: ${cursor}`)
      }
      const realCursor = await realpath(cursor)
      if (!isStrictlyInside(realRoot, realCursor, path)) {
        throw new Error(`SBOM output ancestor escapes repository root: ${cursor}`)
      }
    }

    await rm(outputDirectory, { recursive: true, force: true })
    await mkdir(outputDirectory, { recursive: true })
    return
  }

  if (existing !== null) {
    if (!existing.isDirectory()) {
      throw new Error(`External SBOM output path is not a directory: ${outputDirectory}`)
    }
    const entries = await readdir(outputDirectory)
    if (entries.length > 0) {
      throw new Error(
        `External SBOM output directory must be empty before generation: ${outputDirectory}`,
      )
    }
  }

  // Canonicalize the nearest existing ancestor so symlinked parents cannot redirect into the repo.
  let ancestor = outputDirectory
  while ((await lstatOrNull(ancestor)) === null) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  const realAncestor = await realpath(ancestor)
  const canonicalTarget = path.join(realAncestor, path.relative(ancestor, outputDirectory))
  assertSafeShellPath(canonicalTarget, 'Canonical SBOM output path')

  const realRoot = await realpath(ROOT)
  const realTmpDir = await realpath(os.tmpdir()).catch(() => path.resolve(os.tmpdir()))
  if (
    path.parse(canonicalTarget).root === canonicalTarget ||
    path.relative(realTmpDir, canonicalTarget) === '' ||
    isInsideOrEqual(canonicalTarget, realRoot, path)
  ) {
    throw new Error(
      `Canonical SBOM output directory resolves to an unsafe location: ${canonicalTarget}`,
    )
  }
  if (isInsideOrEqual(realRoot, canonicalTarget, path)) {
    throw new Error(
      `External SBOM output path must not resolve inside repository: ${canonicalTarget}`,
    )
  }

  await mkdir(outputDirectory, { recursive: true })
}

async function validateEmittedSbom(filePath, format) {
  const raw = await readFile(filePath, 'utf8')
  if (raw.trim() === '') {
    throw new Error(`Generated SBOM file is empty: ${filePath}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `Generated SBOM file is not valid JSON (${filePath}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`Generated SBOM JSON must be an object: ${filePath}`)
  }
  if (format === 'cyclonedx') {
    if (parsed.bomFormat !== 'CycloneDX' || parsed.specVersion !== CYCLONEDX_SPEC_VERSION) {
      throw new Error(
        `Expected CycloneDX ${CYCLONEDX_SPEC_VERSION} in ${filePath} (got ${String(parsed.bomFormat)} ${String(parsed.specVersion)})`,
      )
    }
    if (parsed.metadata === undefined || parsed.metadata?.component === undefined) {
      throw new Error(`Missing metadata.component in CycloneDX SBOM: ${filePath}`)
    }
  } else if (format === 'spdx') {
    if (parsed.spdxVersion !== SPDX_VERSION) {
      throw new Error(`Expected ${SPDX_VERSION} in ${filePath} (got ${String(parsed.spdxVersion)})`)
    }
  }
}

async function runPnpmSbom({ format, filterPackages, outPath, timeoutMs = PNPM_SBOM_TIMEOUT_MS }) {
  const args = buildPnpmSbomArgs({ format, filterPackages, outPath })
  await execPackageCommand('pnpm', args, buildPnpmSbomExecOptions({ timeoutMs }))
  await validateEmittedSbom(outPath, format)
}

async function runBounded(items, concurrency, worker) {
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor]
      cursor += 1
      await worker(item)
    }
  })
  await Promise.all(workers)
}

/** Generate combined CycloneDX/SPDX SBOMs, per-package CycloneDX SBOMs, and `SHA256SUMS.txt`. */
export async function generateReleaseSboms({ packages = 'all', output = DEFAULT_OUTPUT } = {}) {
  const resolved = resolveSafeOutputDirectory(output)
  const publishable = await loadPublishablePackages()
  const chosenNames = selectedNames(packages, publishable)
  const requested = publishable.filter((pkg) => chosenNames.has(pkg.name))
  if (requested.length === 0) {
    throw new Error('No publishable packages matched the SBOM selection')
  }

  const perPackageTargets = []
  const seenFilenames = new Set(RESERVED_FILENAMES)
  for (const pkg of requested) {
    const filename = sanitizePackageFilename(pkg.name, pkg.version)
    if (seenFilenames.has(filename)) {
      throw new Error(`Duplicate SBOM output filename: ${filename}`)
    }
    seenFilenames.add(filename)
    const outPath = path.join(resolved.outputDirectory, filename)
    if (outPath.includes('%')) {
      throw new Error(`Resolved SBOM output file path must not contain "%": ${outPath}`)
    }
    perPackageTargets.push({ pkg, filename, outPath })
  }

  await prepareOutputDirectory(resolved)

  const selectedFilterNames = requested.map((pkg) => pkg.name)
  const combinedCdxPath = path.join(resolved.outputDirectory, 'sbom.cdx.json')
  const combinedSpdxPath = path.join(resolved.outputDirectory, 'sbom.spdx.json')

  await runPnpmSbom({
    format: 'cyclonedx',
    filterPackages: selectedFilterNames,
    outPath: combinedCdxPath,
  })
  await runPnpmSbom({
    format: 'spdx',
    filterPackages: selectedFilterNames,
    outPath: combinedSpdxPath,
  })

  await runBounded(perPackageTargets, MAX_CONCURRENCY, async ({ pkg, outPath }) => {
    await runPnpmSbom({
      format: 'cyclonedx',
      filterPackages: [pkg.name],
      outPath,
    })
  })

  const emittedFilenames = [
    'sbom.cdx.json',
    'sbom.spdx.json',
    ...perPackageTargets.map((target) => target.filename),
  ]
  const checksumEntries = await Promise.all(
    emittedFilenames.map(async (filename) => {
      const content = await readFile(path.join(resolved.outputDirectory, filename))
      const digest = createHash('sha256').update(content).digest('hex')
      return { filename, digest }
    }),
  )
  const sha256SumsPath = path.join(resolved.outputDirectory, 'SHA256SUMS.txt')
  await writeFile(sha256SumsPath, formatSha256Sums(checksumEntries), 'utf8')

  return {
    outputDirectory: resolved.outputDirectory,
    files: emittedFilenames.sort(),
    checksumFile: sha256SumsPath,
  }
}

async function main() {
  const options = parseSbomArguments(process.argv.slice(2))
  const result = await generateReleaseSboms(options)
  process.stdout.write(
    `Generated ${result.files.length} SBOM files and SHA256SUMS.txt in ${result.outputDirectory}\n`,
  )
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
