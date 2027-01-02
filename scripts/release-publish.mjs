import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { execPackageCommand } from './package-command.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES_DIR = path.join(ROOT, 'packages')
const DEFAULT_REGISTRY = 'https://registry.npmjs.org/'
const MINIMUM_NPM_VERSION = [11, 5, 1]
export const MAX_REGISTRY_METADATA_BYTES = 1024 * 1024

/** Parse the small, explicit CLI surface used by the release workflow. */
export function parseReleaseArguments(argv) {
  const options = {
    packages: 'all',
    publish: false,
    includePublished: false,
    checkOidcEnv: false,
    output: 'output/release',
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--publish') {
      options.publish = true
    } else if (arg === '--include-published') {
      options.includePublished = true
    } else if (arg === '--check-oidc-env') {
      options.checkOidcEnv = true
    } else if (arg === '--dry-run') {
      options.publish = false
    } else if (arg === '--packages' || arg === '--output') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${arg} requires a value`)
      }
      if (arg === '--packages') options.packages = value
      else options.output = value
      index += 1
    } else {
      throw new Error(`Unknown release option: ${arg}`)
    }
  }

  if (options.includePublished && options.publish) {
    throw new Error('--include-published is dry-run only and cannot be combined with --publish')
  }
  return options
}

/** Return true when a semver triple meets npm's OIDC minimum CLI version. */
export function isSupportedNpmVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (match === null) return false
  const actual = match.slice(1).map(Number)
  return (
    actual.some((part, index) =>
      actual
        .slice(0, index)
        .every((previous, previousIndex) => previous === MINIMUM_NPM_VERSION[previousIndex])
        ? part > MINIMUM_NPM_VERSION[index]
        : false,
    ) || actual.every((part, index) => part === MINIMUM_NPM_VERSION[index])
  )
}

/** Sort selected packages so in-workspace runtime dependencies publish first. */
export function orderPackages(packages) {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]))
  const ordered = []
  const visiting = new Set()
  const visited = new Set()

  function visit(name) {
    if (visited.has(name)) return
    if (visiting.has(name)) throw new Error(`Circular first-party publish dependency at ${name}`)
    const pkg = byName.get(name)
    if (pkg === undefined) throw new Error(`Selected package not found: ${name}`)
    visiting.add(name)
    for (const dep of pkg.firstPartyDependencies) {
      if (byName.has(dep)) visit(dep)
    }
    visiting.delete(name)
    visited.add(name)
    ordered.push(pkg)
  }

  for (const pkg of [...packages].sort((a, b) => a.name.localeCompare(b.name))) visit(pkg.name)
  return ordered
}

function selectedNames(selection, publishable) {
  if (selection.trim() === 'all') return new Set(publishable.map((pkg) => pkg.name))
  const names = selection
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
  if (names.length === 0)
    throw new Error('--packages must be "all" or a comma-separated package list')
  const known = new Set(publishable.map((pkg) => pkg.name))
  for (const name of names) {
    if (!known.has(name))
      throw new Error(`Unknown or private package requested for release: ${name}`)
  }
  return new Set(names)
}

async function loadPublishablePackages() {
  const entries = await readdir(PACKAGES_DIR, { withFileTypes: true })
  const packages = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const directory = path.join(PACKAGES_DIR, entry.name)
        const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'))
        if (manifest.private === true) return undefined
        if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') {
          throw new Error(`${directory} must define a package name and version`)
        }
        const dependencies = manifest.dependencies ?? {}
        const firstPartyDependencies = Object.keys(dependencies)
          .filter((name) => name.startsWith('@electron-stagewright/'))
          .sort()
        return { directory, name: manifest.name, version: manifest.version, firstPartyDependencies }
      }),
  )
  return packages.filter((pkg) => pkg !== undefined).sort((a, b) => a.name.localeCompare(b.name))
}

function registryUrl() {
  const configured =
    process.env['NPM_CONFIG_REGISTRY'] ?? process.env['npm_config_registry'] ?? DEFAULT_REGISTRY
  const parsed = new URL(configured)
  if (parsed.protocol !== 'https:')
    throw new Error(`Release registry must use HTTPS (got ${configured})`)
  return parsed.toString().replace(/\/$/, '')
}

/** Verify the runner has GitHub Actions OIDC active and no legacy auth or provenance overrides. */
export function assertCleanOidcPublishEnv(env = process.env) {
  if (env['GITHUB_ACTIONS'] !== 'true') {
    throw new Error(
      'Trusted publishing requires GitHub Actions OIDC (GITHUB_ACTIONS must be "true")',
    )
  }
  const requestUrl = env['ACTIONS_ID_TOKEN_REQUEST_URL']
  const requestToken = env['ACTIONS_ID_TOKEN_REQUEST_TOKEN']
  if (
    typeof requestUrl !== 'string' ||
    requestUrl === '' ||
    typeof requestToken !== 'string' ||
    requestToken.trim() === ''
  ) {
    throw new Error(
      'Trusted publishing requires GitHub Actions OIDC variables (ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN)',
    )
  }
  if (requestUrl !== requestUrl.trim()) {
    throw new Error('ACTIONS_ID_TOKEN_REQUEST_URL must not contain leading or trailing whitespace')
  }
  let parsedRequestUrl
  try {
    parsedRequestUrl = new URL(requestUrl)
  } catch {
    throw new Error('ACTIONS_ID_TOKEN_REQUEST_URL must be a valid HTTPS URL')
  }
  if (
    parsedRequestUrl.protocol !== 'https:' ||
    parsedRequestUrl.username !== '' ||
    parsedRequestUrl.password !== ''
  ) {
    throw new Error(
      'ACTIONS_ID_TOKEN_REQUEST_URL must be an HTTPS URL without embedded credentials',
    )
  }

  for (const [key, rawValue] of Object.entries(env)) {
    if (typeof rawValue !== 'string' || rawValue.trim() === '') continue
    const upper = key.toUpperCase()
    if (
      upper === 'NODE_AUTH_TOKEN' ||
      upper === 'NPM_TOKEN' ||
      upper === 'NPM_CONFIG_USERCONFIG' ||
      upper === 'NPM_CONFIG_GLOBALCONFIG' ||
      /^NPM_CONFIG_.*_(?:AUTHTOKEN|AUTH|PASSWORD)$/.test(upper)
    ) {
      throw new Error(
        `Refusing OIDC publish with conflicting environment variable ${key}; remove legacy token or config overrides`,
      )
    }
    if (/^NPM_CONFIG_.*REGISTRY$/.test(upper)) {
      if (
        upper !== 'NPM_CONFIG_REGISTRY' ||
        (rawValue !== 'https://registry.npmjs.org' && rawValue !== 'https://registry.npmjs.org/')
      ) {
        throw new Error(
          `Refusing OIDC publish with conflicting registry override ${key}; trusted publishing targets the default npm registry`,
        )
      }
    }
    if (upper === 'NPM_CONFIG_PROVENANCE') {
      const normalized = rawValue.trim().toLowerCase()
      if (normalized === 'false' || normalized === '0') {
        throw new Error(
          `Refusing OIDC publish with ${key}=${rawValue}; provenance attestation cannot be disabled`,
        )
      }
    }
  }
}

/** Build npm publish CLI arguments for dry-run validation or OIDC provenance publishing. */
export function buildPublishArgs(tarball, { dryRun, includePublished, verbose = false }) {
  if (dryRun) {
    const args = ['publish', tarball, '--access', 'public', '--dry-run']
    // npm still rejects an existing immutable version during --dry-run. Local release:validate
    // deliberately revalidates already-published tarballs, so force only that non-publishing path.
    if (includePublished) args.push('--force')
    if (verbose) args.push('--loglevel', 'verbose')
    return args
  }
  return ['publish', tarball, '--access', 'public', '--provenance', '--loglevel', 'verbose']
}

/** Extract the SLSA provenance predicate type from npm version metadata when present. */
export function extractProvenancePredicateType(metadata) {
  const predicateType = metadata?.dist?.attestations?.provenance?.predicateType
  return typeof predicateType === 'string' && predicateType.trim() !== ''
    ? predicateType
    : undefined
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Poll npm version metadata until both integrity and SLSA provenance attestations are visible. */
export async function waitForPublishedMetadata(
  fetchMetadata,
  pkg,
  { attempts = 5, delayMs = 1500, sleep = defaultSleep } = {},
) {
  const maxAttempts = Math.max(1, attempts)
  let lastError
  let lastMissing = 'integrity and provenance attestation'

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const metadata = await fetchMetadata()
      lastError = undefined
      const integrity = metadata?.dist?.integrity
      const hasIntegrity = typeof integrity === 'string' && integrity.trim() !== ''
      const provenance = extractProvenancePredicateType(metadata)
      if (hasIntegrity && provenance !== undefined) {
        return { integrity, provenance }
      }
      if (!hasIntegrity && provenance === undefined) {
        lastMissing = 'integrity and provenance attestation'
      } else if (!hasIntegrity) {
        lastMissing = 'integrity'
      } else {
        lastMissing = 'provenance attestation'
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }

    if (attempt < maxAttempts) {
      await sleep(delayMs * 2 ** (attempt - 1))
    }
  }

  if (lastError !== undefined) {
    throw new Error(
      `${pkg.name}@${pkg.version} could not be verified in npm after ${maxAttempts} attempts (last fetch error: ${lastError})`,
    )
  }
  throw new Error(
    `${pkg.name}@${pkg.version} is missing ${lastMissing} in npm metadata after ${maxAttempts} attempts`,
  )
}

async function readBoundedResponseJson(response, maxBytes, label) {
  const contentLengthHeader = response.headers?.get?.('content-length')
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel?.()
      throw new Error(`Registry metadata for ${label} exceeded ${maxBytes} bytes`)
    }
  }

  if (
    response.body !== null &&
    response.body !== undefined &&
    typeof response.body.getReader === 'function'
  ) {
    const reader = response.body.getReader()
    const chunks = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined) continue
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel()
          throw new Error(`Registry metadata for ${label} exceeded ${maxBytes} bytes`)
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return JSON.parse(new TextDecoder().decode(merged))
  }

  if (typeof response.arrayBuffer === 'function') {
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > maxBytes) {
      throw new Error(`Registry metadata for ${label} exceeded ${maxBytes} bytes`)
    }
    return JSON.parse(new TextDecoder().decode(buffer))
  }

  if (typeof response.text === 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Registry metadata for ${label} exceeded ${maxBytes} bytes`)
    }
    return JSON.parse(text)
  }

  return response.json()
}

export async function publishedMetadata(
  registry,
  name,
  version,
  { fetchImpl = fetch, maxBytes = MAX_REGISTRY_METADATA_BYTES } = {},
) {
  const url = `${registry}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json', 'cache-control': 'no-cache' },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status === 404) {
    await response.body?.cancel?.()
    return undefined
  }
  if (!response.ok) {
    await response.body?.cancel?.()
    throw new Error(`Could not query ${name}@${version}: ${response.status} ${response.statusText}`)
  }
  return readBoundedResponseJson(response, maxBytes, `${name}@${version}`)
}

async function run(command, args, options = {}) {
  const result = await execPackageCommand(command, args, {
    cwd: ROOT,
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  })
  if (result.stdout !== '') process.stdout.write(result.stdout)
  if (result.stderr !== '') process.stderr.write(result.stderr)
  return result
}

async function assertTrustedPublishingNpm() {
  const { stdout } = await execPackageCommand('npm', ['--version'], { cwd: ROOT })
  const version = stdout.trim()
  if (!isSupportedNpmVersion(version)) {
    throw new Error(
      `npm ${MINIMUM_NPM_VERSION.join('.')} or newer is required for trusted publishing (found ${version})`,
    )
  }
  return version
}

async function packPackage(pkg, packDirectory) {
  const packagePackDirectory = path.join(packDirectory, pkg.name.replace(/[^A-Za-z0-9_-]/g, '_'))
  await mkdir(packagePackDirectory, { recursive: true })
  await run('pnpm', ['--filter', pkg.name, 'pack', '--pack-destination', packagePackDirectory])
  const candidates = (await readdir(packagePackDirectory))
    .filter((name) => name.endsWith('.tgz'))
    .map((name) => path.join(packagePackDirectory, name))
  if (candidates.length !== 1) {
    throw new Error(`${pkg.name}: expected one tarball from pnpm pack, found ${candidates.length}`)
  }
  return candidates[0]
}

async function assertExternalDependencies(packages, selected, registry) {
  const allByName = new Map(packages.map((pkg) => [pkg.name, pkg]))
  for (const pkg of selected) {
    for (const dependencyName of pkg.firstPartyDependencies) {
      if (selected.some((candidate) => candidate.name === dependencyName)) continue
      const dependency = allByName.get(dependencyName)
      if (dependency === undefined) continue
      const metadata = await publishedMetadata(registry, dependency.name, dependency.version)
      if (metadata === undefined) {
        throw new Error(
          `${pkg.name} depends on ${dependency.name}@${dependency.version}, which is neither selected nor published`,
        )
      }
    }
  }
}

async function main() {
  const options = parseReleaseArguments(process.argv.slice(2))
  const registry = registryUrl()
  if (options.publish || options.checkOidcEnv) {
    assertCleanOidcPublishEnv()
  }
  const npmVersion = await assertTrustedPublishingNpm()
  const publishable = await loadPublishablePackages()
  const requested = publishable.filter((pkg) =>
    selectedNames(options.packages, publishable).has(pkg.name),
  )
  const outputDirectory = path.resolve(ROOT, options.output)
  const packDirectory = path.join(outputDirectory, 'tarballs')
  const summaryPath = path.join(outputDirectory, 'release-summary.json')
  const summary = {
    schemaVersion: 1,
    mode: options.publish ? 'publish' : 'dry-run',
    registry,
    npmVersion,
    requested: requested.map((pkg) => `${pkg.name}@${pkg.version}`),
    startedAt: new Date().toISOString(),
    packages: [],
  }
  const writeSummary = () => writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)

  await rm(outputDirectory, { recursive: true, force: true })
  await mkdir(packDirectory, { recursive: true })
  await writeSummary()

  try {
    const unpublished = []
    for (const pkg of requested) {
      const metadata = options.includePublished
        ? undefined
        : await publishedMetadata(registry, pkg.name, pkg.version)
      if (metadata !== undefined) {
        const provenance = extractProvenancePredicateType(metadata) ?? null
        if (provenance === null) {
          process.stderr.write(
            `Warning: ${pkg.name}@${pkg.version} is already published without provenance attestation\n`,
          )
        }
        summary.packages.push({
          name: pkg.name,
          version: pkg.version,
          status: 'already_published',
          provenance,
        })
      } else {
        unpublished.push(pkg)
      }
    }

    const ordered = orderPackages(unpublished)
    await assertExternalDependencies(publishable, ordered, registry)
    for (const pkg of ordered) {
      const record = { name: pkg.name, version: pkg.version, status: 'packing' }
      summary.packages.push(record)
      await writeSummary()
      try {
        const tarball = await packPackage(pkg, packDirectory)
        const dryRunArguments = buildPublishArgs(tarball, {
          dryRun: true,
          includePublished: options.includePublished,
          verbose: options.checkOidcEnv,
        })
        await run('npm', dryRunArguments)
        if (options.publish) {
          await run('npm', buildPublishArgs(tarball, { dryRun: false, includePublished: false }))
          const { integrity, provenance } = await waitForPublishedMetadata(
            () => publishedMetadata(registry, pkg.name, pkg.version),
            pkg,
          )
          Object.assign(record, { status: 'published', integrity, provenance })
        } else {
          Object.assign(record, { status: 'dry_run' })
        }
      } catch (error) {
        Object.assign(record, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        })
        await writeSummary()
        throw error
      }
      await writeSummary()
    }
    summary.finishedAt = new Date().toISOString()
    await writeSummary()
  } catch (error) {
    summary.finishedAt = new Date().toISOString()
    await writeSummary()
    throw error
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
