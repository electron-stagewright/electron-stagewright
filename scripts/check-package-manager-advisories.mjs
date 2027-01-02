import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org'
export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024

const SUPPORTED_PACKAGE_MANAGERS = new Set(['pnpm', 'npm', 'yarn'])
const STABLE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const PRERELEASE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-[0-9A-Za-z.-]+$/
const INTEGRITY_RE = /^(?:sha512\.[0-9a-fA-F]{128}|sha256\.[0-9a-fA-F]{64})$/
const ENGINE_FLOOR_RE = /^>=\s*((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/
const ENGINE_FLOOR_PRERELEASE_RE =
  /^>=\s*(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-[0-9A-Za-z.-]+$/
const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_RETRIES = 1
const DEFAULT_RETRY_DELAY_MS = 1_000

function assertStrictStableSemver(version, label) {
  if (PRERELEASE_SEMVER_RE.test(version)) {
    throw new Error(
      `Unsupported prerelease ${label} "${version}": npm's bulk advisory API cannot reliably evaluate prerelease versions`,
    )
  }
  if (!STABLE_SEMVER_RE.test(version)) {
    throw new Error(
      `Invalid ${label} "${version}": expected strict stable SemVer X.Y.Z without leading zeros`,
    )
  }
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export function parsePackageManager(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('package.json must declare a non-empty "packageManager" string')
  }
  if (raw !== raw.trim()) {
    throw new Error(`Invalid packageManager "${raw}": unexpected leading or trailing whitespace`)
  }

  const atParts = raw.split('@')
  if (atParts.length !== 2) {
    throw new Error(
      `Invalid packageManager "${raw}": expected "<name>@<semver>[+<algo>.<hex>]" format`,
    )
  }

  const [name, versionSpec] = atParts
  if (!SUPPORTED_PACKAGE_MANAGERS.has(name)) {
    throw new Error(
      `Unsupported packageManager "${name}": expected one of ${[...SUPPORTED_PACKAGE_MANAGERS].join(', ')}`,
    )
  }

  const plusParts = versionSpec.split('+')
  if (plusParts.length > 2) {
    throw new Error(`Invalid packageManager "${raw}": malformed integrity suffix`)
  }

  const [version, integrity] = plusParts
  assertStrictStableSemver(version, `packageManager version in "${raw}"`)

  if (integrity !== undefined) {
    if (!INTEGRITY_RE.test(integrity)) {
      throw new Error(
        `Invalid packageManager integrity "${integrity}" in "${raw}": expected sha512.<128 hex> or sha256.<64 hex>`,
      )
    }
    return { name, version, integrity }
  }

  return { name, version }
}

export function parseEngineFloor(range) {
  if (range === undefined) return undefined
  if (typeof range !== 'string') {
    throw new Error('Invalid engines floor: expected a string')
  }

  const trimmed = range.trim()
  if (ENGINE_FLOOR_PRERELEASE_RE.test(trimmed)) {
    throw new Error(
      `Unsupported prerelease engines floor "${range}": npm's bulk advisory API cannot reliably evaluate prerelease versions`,
    )
  }

  const match = ENGINE_FLOOR_RE.exec(trimmed)
  if (match === null) {
    throw new Error(
      `Unsupported engines floor "${range}": expected exact stable ">=X.Y.Z" range without leading zeros or compound clauses`,
    )
  }

  return { version: match[1] }
}

/**
 * Resolve the npm registry base URL for advisory queries.
 * Deliberately ignores ambient NPM_CONFIG_REGISTRY / npm_config_registry env vars so a private
 * mirror that returns `{}` without advisory data cannot silently turn the check into a pass.
 */
export function resolveRegistryUrl(configured) {
  if (configured === undefined) return DEFAULT_REGISTRY_URL
  if (typeof configured !== 'string' || configured.trim().length === 0) {
    throw new Error('Invalid registry URL: expected a non-empty https:// URL')
  }

  const trimmed = configured.trim()
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(`Invalid registry URL "${configured}": query strings and hashes are forbidden`)
  }

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid registry URL "${configured}": unable to parse URL`)
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Invalid registry URL "${configured}": only https:// registries are allowed`)
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`Invalid registry URL "${configured}": query strings and hashes are forbidden`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`Invalid registry URL "${configured}": embedded credentials are forbidden`)
  }

  return parsed.toString().replace(/\/+$/, '')
}

export function parseCliArgs(argv) {
  let manifestPath = 'package.json'
  let registry
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--manifest' || arg === '--registry') {
      const next = argv[i + 1]
      if (next === undefined || next.length === 0 || next.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`)
      }
      if (arg === '--manifest') {
        manifestPath = next
      } else {
        registry = next
      }
      i += 1
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  return registry !== undefined ? { manifestPath, registry, json } : { manifestPath, json }
}

function normalizeAdvisoryEntry(entry, pkgSpec, index) {
  if (!isPlainObject(entry)) {
    throw new Error(`Malformed advisory entry #${index} for ${pkgSpec}: expected a JSON object`)
  }

  if (typeof entry.title !== 'string' || entry.title.trim().length === 0) {
    throw new Error(`Malformed advisory entry #${index} for ${pkgSpec}: missing non-empty title`)
  }
  if (typeof entry.url !== 'string' || entry.url.trim().length === 0) {
    throw new Error(`Malformed advisory entry #${index} for ${pkgSpec}: missing non-empty url`)
  }
  if (typeof entry.severity !== 'string' || entry.severity.trim().length === 0) {
    throw new Error(`Malformed advisory entry #${index} for ${pkgSpec}: missing non-empty severity`)
  }

  let id = 'unknown'
  if (entry.id !== undefined) {
    if (typeof entry.id === 'number' && Number.isFinite(entry.id)) {
      id = entry.id
    } else if (typeof entry.id === 'string' && entry.id.trim().length > 0) {
      id = entry.id.trim()
    } else {
      throw new Error(
        `Malformed advisory entry #${index} for ${pkgSpec}: id must be a finite number or non-empty string`,
      )
    }
  }

  let vulnerableVersions = 'unknown'
  if (entry.vulnerable_versions !== undefined) {
    if (
      typeof entry.vulnerable_versions === 'string' &&
      entry.vulnerable_versions.trim().length > 0
    ) {
      vulnerableVersions = entry.vulnerable_versions.trim()
    } else {
      throw new Error(
        `Malformed advisory entry #${index} for ${pkgSpec}: vulnerable_versions must be a non-empty string`,
      )
    }
  }

  return {
    id,
    severity: entry.severity.trim(),
    title: entry.title.trim(),
    url: entry.url.trim(),
    vulnerableVersions,
  }
}

async function readBoundedResponseText(response, maxBytes, pkgSpec) {
  const contentLengthHeader = response.headers?.get('content-length')
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const trimmedLength = contentLengthHeader.trim()
    if (/^\d+$/.test(trimmedLength) && Number(trimmedLength) > maxBytes) {
      await response.body?.cancel().catch(() => {})
      throw new Error(
        `npm advisory response for ${pkgSpec} exceeded maximum allowed size of ${maxBytes} bytes`,
      )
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
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined) continue
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value)
        totalBytes += chunk.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(
            `npm advisory response for ${pkgSpec} exceeded maximum allowed size of ${maxBytes} bytes`,
          )
        }
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8')
  }

  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(
      `npm advisory response for ${pkgSpec} exceeded maximum allowed size of ${maxBytes} bytes`,
    )
  }
  return text
}

export async function queryPackageAdvisories(name, version, options = {}) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('Package name must be a non-empty string')
  }
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error('Package version must be a non-empty string')
  }
  assertStrictStableSemver(version, 'package version')

  const registry = resolveRegistryUrl(options.registry)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retries = options.retries ?? DEFAULT_RETRIES
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('timeoutMs must be a positive finite number')
  }
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error('retries must be a non-negative integer')
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new Error('retryDelayMs must be a non-negative finite number')
  }
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new Error('maxResponseBytes must be a positive integer')
  }
  const endpoint = `${registry}/-/npm/v1/security/advisories/bulk`
  const pkgSpec = `${name}@${version}`

  let response
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ [name]: [version] }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      if (attempt < retries) {
        if (retryDelayMs > 0) await sleep(retryDelayMs)
        continue
      }
      throw new Error(`Failed to query npm advisories for ${pkgSpec}: ${errorMessage(error)}`, {
        cause: error,
      })
    }

    if (response.redirected || (response.status >= 300 && response.status <= 399)) {
      await response.body?.cancel().catch(() => {})
      throw new Error(
        `Failed to query npm advisories for ${pkgSpec}: unexpected HTTP redirect (${response.status})`,
      )
    }

    if (response.status !== 200) {
      const retryable =
        response.status === 429 || (response.status >= 500 && response.status <= 599)
      await response.body?.cancel().catch(() => {})
      if (retryable && attempt < retries) {
        if (retryDelayMs > 0) await sleep(retryDelayMs)
        continue
      }
      throw new Error(`Failed to query npm advisories for ${pkgSpec}: HTTP ${response.status}`)
    }
    break
  }

  const rawText = await readBoundedResponseText(response, maxResponseBytes, pkgSpec)

  let body
  try {
    body = JSON.parse(rawText)
  } catch (error) {
    throw new Error(
      `Invalid JSON response from npm advisory API for ${pkgSpec}: ${errorMessage(error)}`,
      { cause: error },
    )
  }

  if (!isPlainObject(body)) {
    throw new Error(`Invalid npm advisory response for ${pkgSpec}: expected a JSON object`)
  }

  for (const key of Object.keys(body)) {
    if (key !== name) {
      throw new Error(`Unexpected key "${key}" in npm advisory response for ${pkgSpec}`)
    }
  }

  if (!Object.hasOwn(body, name)) {
    return []
  }

  const rawAdvisories = body[name]
  if (!Array.isArray(rawAdvisories)) {
    throw new Error(
      `Invalid npm advisory response for ${pkgSpec}: expected "${name}" to be an array`,
    )
  }

  return rawAdvisories.map((entry, index) => normalizeAdvisoryEntry(entry, pkgSpec, index))
}

export async function auditPackageManagerManifest(manifest, options = {}) {
  if (!isPlainObject(manifest)) {
    throw new Error('Manifest must be a JSON object')
  }

  const packageManager = parsePackageManager(manifest.packageManager)
  if (manifest.engines !== undefined && !isPlainObject(manifest.engines)) {
    throw new Error('Manifest "engines" field must be a JSON object when present')
  }

  const rawEngineRange =
    manifest.engines !== undefined && Object.hasOwn(manifest.engines, packageManager.name)
      ? manifest.engines[packageManager.name]
      : undefined
  const engineFloor = parseEngineFloor(rawEngineRange)

  const targetSpecs = []
  if (engineFloor !== undefined && engineFloor.version === packageManager.version) {
    targetSpecs.push({
      sources: ['packageManager', 'engines'],
      name: packageManager.name,
      version: packageManager.version,
    })
  } else {
    targetSpecs.push({
      sources: ['packageManager'],
      name: packageManager.name,
      version: packageManager.version,
    })
    if (engineFloor !== undefined) {
      targetSpecs.push({
        sources: ['engines'],
        name: packageManager.name,
        version: engineFloor.version,
      })
    }
  }

  const registry = resolveRegistryUrl(options.registry)
  const targets = []
  let totalAdvisories = 0

  for (const target of targetSpecs) {
    const advisories = await queryPackageAdvisories(target.name, target.version, {
      ...options,
      registry,
    })
    totalAdvisories += advisories.length
    targets.push({
      sources: target.sources,
      name: target.name,
      version: target.version,
      advisories,
    })
  }

  return {
    ok: totalAdvisories === 0,
    registry,
    packageManager,
    targets,
    totalAdvisories,
  }
}

export async function runCli(argv, ioOptions = {}) {
  const stdout = ioOptions.stdout ?? ((text) => process.stdout.write(text))
  const stderr = ioOptions.stderr ?? ((text) => process.stderr.write(text))
  const readFileImpl = ioOptions.readFileImpl ?? readFile
  const cwd = ioOptions.cwd ?? process.cwd()

  try {
    const args = parseCliArgs(argv)
    const registry = resolveRegistryUrl(args.registry ?? ioOptions.registry)
    const manifestPath = path.resolve(cwd, args.manifestPath)

    let rawManifest
    try {
      rawManifest = await readFileImpl(manifestPath, 'utf8')
    } catch (error) {
      throw new Error(`Unable to read manifest "${manifestPath}": ${errorMessage(error)}`, {
        cause: error,
      })
    }

    let manifest
    try {
      manifest = JSON.parse(rawManifest)
    } catch (error) {
      throw new Error(`Invalid JSON in manifest "${manifestPath}": ${errorMessage(error)}`, {
        cause: error,
      })
    }

    const result = await auditPackageManagerManifest(manifest, {
      registry,
      ...(ioOptions.fetchImpl !== undefined ? { fetchImpl: ioOptions.fetchImpl } : {}),
      ...(ioOptions.timeoutMs !== undefined ? { timeoutMs: ioOptions.timeoutMs } : {}),
      ...(ioOptions.retries !== undefined ? { retries: ioOptions.retries } : {}),
      ...(ioOptions.retryDelayMs !== undefined ? { retryDelayMs: ioOptions.retryDelayMs } : {}),
      ...(ioOptions.maxResponseBytes !== undefined
        ? { maxResponseBytes: ioOptions.maxResponseBytes }
        : {}),
    })

    if (args.json) {
      stdout(`${JSON.stringify(result, null, 2)}\n`)
      return result.ok ? 0 : 1
    }

    if (result.ok) {
      const checked = result.targets
        .map((target) => `${target.name}@${target.version} (${target.sources.join(', ')})`)
        .join(', ')
      stdout(
        `Package manager advisory check passed (${result.registry}): ${checked} — 0 advisories\n`,
      )
      return 0
    }

    stderr(
      `Package manager advisory check failed (${result.registry}): found ${result.totalAdvisories} advisory(ies)\n`,
    )
    for (const target of result.targets) {
      if (target.advisories.length === 0) continue
      stderr(
        `  ${target.name}@${target.version} (${target.sources.join(', ')}): ${target.advisories.length} advisory(ies)\n`,
      )
      for (const advisory of target.advisories) {
        stderr(
          `    - [${advisory.severity}] #${advisory.id} (${advisory.vulnerableVersions}): ${advisory.title} — ${advisory.url}\n`,
        )
      }
    }
    return 1
  } catch (error) {
    stderr(`Package manager advisory check error: ${errorMessage(error)}\n`)
    return 1
  }
}

function isDirectEntrypoint(argv1, moduleUrl) {
  if (typeof argv1 !== 'string' || argv1.length === 0) return false
  try {
    return realpathSync(path.resolve(argv1)) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2))
}
