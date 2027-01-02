/**
 * MCP Registry gate for the root `server.json`. The registry rejects a publish whose metadata
 * breaks its schema limits or disagrees with the npm package, and that only surfaces after npm
 * has already shipped, so these checks run in `pnpm test` instead.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Ajv } from 'ajv'
import { describe, expect, it } from 'vite-plus/test'

import { DEFAULT_ELECTRON_PIN, DEFAULT_PLAYWRIGHT_PIN } from '../src/init.js'
import { DEFAULT_TOOL_PROFILE, TOOL_PROFILES } from '../src/tools/profiles.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')

// Enforced by the registry's validator for body.description.
const MAX_DESCRIPTION_LENGTH = 100

// 2025-12-11 is the MCP Registry's latest published server.schema.json version,
// independent from the MCP protocol version (2026-07-28).
const CURRENT_REGISTRY_SCHEMA_URL =
  'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'

// Vendored verbatim from https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json
// (modelcontextprotocol/registry v1.8.70, licensed Apache-2.0 / MIT).
const VENDORED_SCHEMA_PATH = path.join(HERE, 'fixtures', 'mcp-server-2025-12-11.schema.json')

async function readJson(relPath: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(REPO_ROOT, relPath), 'utf8')) as Record<
    string,
    unknown
  >
}

function isStrictUri(value: string): boolean {
  if (/\s/.test(value)) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return URL.canParse(value)
}

async function createServerSchemaValidator() {
  const schema = JSON.parse(await readFile(VENDORED_SCHEMA_PATH, 'utf8')) as Record<string, unknown>
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    formats: {
      uri: isStrictUri,
    },
  })
  return { schema, validate: ajv.compile(schema) }
}

describe('server.json', () => {
  it('pins the current MCP Registry schema URL and validates against the vendored Draft-07 schema', async () => {
    const server = await readJson('server.json')
    const { schema, validate } = await createServerSchemaValidator()

    expect(schema['$id']).toBe(CURRENT_REGISTRY_SCHEMA_URL)
    expect(server['$schema']).toBe(CURRENT_REGISTRY_SCHEMA_URL)

    const valid = validate(server)
    expect(valid, JSON.stringify(validate.errors, null, 2)).toBe(true)
  })

  it('rejects malformed server metadata against the vendored Draft-07 schema', async () => {
    const server = await readJson('server.json')
    const { validate } = await createServerSchemaValidator()

    const invalidSchemaUri = structuredClone(server)
    invalidSchemaUri['$schema'] = 'not a uri'
    expect(validate(invalidSchemaUri)).toBe(false)

    const whitespaceUri = structuredClone(server)
    whitespaceUri['websiteUrl'] = 'https://example.com/has space\n'
    expect(validate(whitespaceUri)).toBe(false)

    const controlCharUri = structuredClone(server)
    controlCharUri['$schema'] = 'https://example.com/schema\t.json'
    expect(validate(controlCharUri)).toBe(false)

    const missingName = structuredClone(server)
    delete missingName['name']
    expect(validate(missingName)).toBe(false)

    const invalidPackageArgument = structuredClone(server)
    const packages = invalidPackageArgument['packages'] as Array<Record<string, unknown>>
    packages[0] = {
      ...packages[0],
      packageArguments: [{ type: 'named' }],
    }
    expect(validate(invalidPackageArgument)).toBe(false)
  })

  it('keeps the description within the registry limit', async () => {
    const server = await readJson('server.json')
    expect(typeof server['description']).toBe('string')
    expect((server['description'] as string).length).toBeLessThanOrEqual(MAX_DESCRIPTION_LENGTH)
  })

  it('matches the core package name, mcpName and version', async () => {
    const server = await readJson('server.json')
    const core = await readJson('packages/core/package.json')
    const packages = server['packages'] as readonly Record<string, unknown>[]

    expect(server['name']).toBe(core['mcpName'])
    expect(server['version']).toBe(core['version'])
    expect(packages).toEqual([
      expect.objectContaining({
        registryType: 'npm',
        identifier: core['name'],
        version: core['version'],
      }),
    ])
  })

  it('keeps packageArguments and init npx pins aligned with core profiles and devDependencies', async () => {
    const server = await readJson('server.json')
    const core = await readJson('packages/core/package.json')
    const packages = server['packages'] as ReadonlyArray<{
      readonly packageArguments?: ReadonlyArray<{
        readonly name?: string
        readonly default?: string
        readonly choices?: readonly string[]
      }>
    }>
    const profileArg = packages[0]?.packageArguments?.find((a) => a.name === '--tool-profile')
    expect(profileArg?.default).toBe(DEFAULT_TOOL_PROFILE)
    expect(profileArg?.choices).toEqual([...TOOL_PROFILES])

    const devDeps = core['devDependencies'] as Record<string, string>
    expect(devDeps['playwright']?.replace(/^[^0-9]*/, '')).toBe(DEFAULT_PLAYWRIGHT_PIN)
    expect(devDeps['electron']?.replace(/^[^0-9]*/, '')).toBe(DEFAULT_ELECTRON_PIN)
  })
})
