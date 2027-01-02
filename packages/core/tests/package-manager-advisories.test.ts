import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it, vi } from 'vite-plus/test'

import {
  DEFAULT_REGISTRY_URL,
  auditPackageManagerManifest,
  parseCliArgs,
  parseEngineFloor,
  parsePackageManager,
  queryPackageAdvisories,
  resolveRegistryUrl,
  runCli,
} from '../../../scripts/check-package-manager-advisories.mjs'

const execFileAsync = promisify(execFile)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'check-package-manager-advisories.mjs')
const VALID_SHA512 = 'a'.repeat(128)
const VALID_SHA256 = 'b'.repeat(64)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('parsePackageManager', () => {
  it('parses supported package managers with strict stable SemVer and optional integrity hashes', () => {
    expect(parsePackageManager(`pnpm@11.29.2+sha512.${VALID_SHA512}`)).toEqual({
      name: 'pnpm',
      version: '11.29.2',
      integrity: `sha512.${VALID_SHA512}`,
    })
    expect(parsePackageManager(`pnpm@11.29.2+sha256.${VALID_SHA256}`)).toEqual({
      name: 'pnpm',
      version: '11.29.2',
      integrity: `sha256.${VALID_SHA256}`,
    })
    expect(parsePackageManager('pnpm@11.29.2')).toEqual({
      name: 'pnpm',
      version: '11.29.2',
    })
    expect(parsePackageManager('pnpm@0.0.0')).toEqual({
      name: 'pnpm',
      version: '0.0.0',
    })
    expect(parsePackageManager('npm@11.5.1')).toEqual({
      name: 'npm',
      version: '11.5.1',
    })
    expect(parsePackageManager('yarn@4.5.0')).toEqual({
      name: 'yarn',
      version: '4.5.0',
    })
  })

  it('rejects missing, malformed, leading-zero, prerelease, unsupported, or whitespace-padded packageManager values', () => {
    const invalidInputs: readonly unknown[] = [
      undefined,
      null,
      123,
      '',
      '   ',
      'foo@1.0.0',
      'pnpm',
      'pnpm@',
      'pnpm@11.29',
      'pnpm@latest',
      'pnpm@011.3.0',
      'pnpm@11.03.0',
      'pnpm@11.3.00',
      'pnpm@11.29.2+sha512.abcd',
      `pnpm@11.29.2+sha512.${'g'.repeat(128)}`,
      `pnpm@11.29.2+md5.${'a'.repeat(32)}`,
      ' pnpm@11.29.2',
      'pnpm@11.29.2 ',
      'pnpm@11.29.2 extra',
    ]

    for (const value of invalidInputs) {
      expect(() => parsePackageManager(value as string)).toThrow()
    }

    for (const prerelease of ['pnpm@13.0.0-alpha.1', 'pnpm@11.3.0-0', 'pnpm@11.0.0-alpha.0']) {
      expect(() => parsePackageManager(prerelease)).toThrow(/prerelease/i)
    }
  })
})

describe('parseEngineFloor', () => {
  it('returns undefined when engines floor is omitted and parses exact stable >=X.Y.Z floors', () => {
    expect(parseEngineFloor(undefined)).toBeUndefined()
    expect(parseEngineFloor('>=11.11.0')).toEqual({ version: '11.11.0' })
    expect(parseEngineFloor('>= 11.11.0')).toEqual({ version: '11.11.0' })
    expect(parseEngineFloor(' >=0.1.0 ')).toEqual({ version: '0.1.0' })
  })

  it('rejects leading zeros, prereleases, compound ranges, wildcards, caret/tilde ranges, and non-string values', () => {
    const invalidInputs: readonly unknown[] = [
      null,
      11,
      {},
      '',
      '>=011.11.0',
      '>=11.011.0',
      '>=11.11.00',
      '>=11.11.0 || >=10.0.0',
      '>=11.11.0 <12',
      '>=11.11.0 <12.0.0',
      '^11.11.0',
      '~11.11.0',
      '11.x',
      '11.11.0',
    ]

    for (const value of invalidInputs) {
      expect(() => parseEngineFloor(value as string)).toThrow()
    }

    for (const prerelease of ['>=11.11.0-alpha.1', '>=11.3.0-0']) {
      expect(() => parseEngineFloor(prerelease)).toThrow(/prerelease/i)
    }
  })
})

describe('resolveRegistryUrl', () => {
  it('defaults strictly to https://registry.npmjs.org even when ambient npm registry env vars are set', () => {
    const priorUpper = process.env['NPM_CONFIG_REGISTRY']
    const priorLower = process.env['npm_config_registry']
    process.env['NPM_CONFIG_REGISTRY'] = 'https://mirror.invalid'
    process.env['npm_config_registry'] = 'https://mirror-lower.invalid'
    try {
      expect(resolveRegistryUrl()).toBe(DEFAULT_REGISTRY_URL)
      expect(resolveRegistryUrl(undefined)).toBe('https://registry.npmjs.org')
    } finally {
      if (priorUpper === undefined) delete process.env['NPM_CONFIG_REGISTRY']
      else process.env['NPM_CONFIG_REGISTRY'] = priorUpper
      if (priorLower === undefined) delete process.env['npm_config_registry']
      else process.env['npm_config_registry'] = priorLower
    }
  })

  it('normalizes trailing slashes and rejects non-https, query, hash, or credentialed URLs', () => {
    expect(resolveRegistryUrl('https://registry.npmjs.org/')).toBe('https://registry.npmjs.org')
    expect(resolveRegistryUrl('https://registry.example.com/npm///')).toBe(
      'https://registry.example.com/npm',
    )

    const invalidUrls = [
      '',
      'not-a-url',
      'http://registry.npmjs.org',
      'https://registry.npmjs.org/?a=1',
      'https://registry.npmjs.org/?',
      'https://registry.npmjs.org/#frag',
      'https://registry.npmjs.org/#',
      'https://user:pass@registry.npmjs.org',
      'https://user@registry.npmjs.org',
    ]
    for (const url of invalidUrls) {
      expect(() => resolveRegistryUrl(url)).toThrow()
    }
  })
})

describe('queryPackageAdvisories', () => {
  it('returns an empty list on {} or { [name]: [] } and sends the expected bulk request', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ pnpm: [] }))

    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', { fetchImpl: fetchMock, retries: 0 }),
    ).resolves.toEqual([])
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', { fetchImpl: fetchMock, retries: 0 }),
    ).resolves.toEqual([])

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe('https://registry.npmjs.org/-/npm/v1/security/advisories/bulk')
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('manual')
    expect(init?.body).toBe(JSON.stringify({ pnpm: ['11.29.2'] }))
  })

  it('validates strict stable SemVer in queryPackageAdvisories before sending a request', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    for (const badVersion of ['011.3.0', '11.03.0', '11.3.00', '11.3', 'latest']) {
      await expect(
        queryPackageAdvisories('pnpm', badVersion, { fetchImpl: fetchMock, retries: 0 }),
      ).rejects.toThrow(/SemVer/i)
    }
    for (const prerelease of ['11.3.0-alpha.1', '11.3.0-0', '11.0.0-alpha.0']) {
      await expect(
        queryPackageAdvisories('pnpm', prerelease, { fetchImpl: fetchMock, retries: 0 }),
      ).rejects.toThrow(/prerelease/i)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails closed on HTTP redirects and unexpected 2xx statuses and cancels response bodies on error', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const cancel = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
      const redirectResponse = {
        ok: false,
        status,
        redirected: false,
        headers: new Headers({ location: 'http://downgrade.invalid/empty' }),
        body: { cancel },
      } as unknown as Response
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(redirectResponse)
      await expect(
        queryPackageAdvisories('pnpm', '11.29.2', {
          fetchImpl: fetchMock,
          retries: 1,
          retryDelayMs: 0,
        }),
      ).rejects.toThrow(/redirect/i)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(cancel).toHaveBeenCalledTimes(1)
    }

    const redirectedCancel = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const redirected200 = {
      ok: true,
      status: 200,
      redirected: true,
      headers: new Headers(),
      body: { cancel: redirectedCancel },
    } as unknown as Response
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValueOnce(redirected200),
        retries: 0,
      }),
    ).rejects.toThrow(/redirect/i)
    expect(redirectedCancel).toHaveBeenCalledTimes(1)

    const status204Cancel = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const status204 = {
      ok: true,
      status: 204,
      redirected: false,
      headers: new Headers(),
      body: { cancel: status204Cancel },
    } as unknown as Response
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValueOnce(status204),
        retries: 0,
      }),
    ).rejects.toThrow(/HTTP 204/)
    expect(status204Cancel).toHaveBeenCalledTimes(1)

    const terminal404Cancel = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const terminal404 = {
      ok: false,
      status: 404,
      redirected: false,
      headers: new Headers(),
      body: { cancel: terminal404Cancel },
    } as unknown as Response
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValueOnce(terminal404),
        retries: 0,
      }),
    ).rejects.toThrow(/HTTP 404/)
    expect(terminal404Cancel).toHaveBeenCalledTimes(1)
  })

  it('fails closed and cancels the stream when response body exceeds maxResponseBytes', async () => {
    let pulls = 0
    const cancelSpy = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls > 100) {
          controller.close()
          return
        }
        controller.enqueue(new Uint8Array(64).fill(0x61))
      },
      cancel() {
        cancelSpy()
      },
    })
    const oversizedResponse = new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValueOnce(oversizedResponse),
        retries: 0,
        maxResponseBytes: 100,
      }),
    ).rejects.toThrow(/maximum allowed size/i)
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(pulls).toBeLessThanOrEqual(3)

    const headerCancel = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const oversizedHeaderResponse = {
      ok: true,
      status: 200,
      redirected: false,
      headers: new Headers({ 'content-length': '2048' }),
      body: { cancel: headerCancel },
    } as unknown as Response
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValueOnce(oversizedHeaderResponse),
        retries: 0,
        maxResponseBytes: 100,
      }),
    ).rejects.toThrow(/maximum allowed size/i)
    expect(headerCancel).toHaveBeenCalledTimes(1)

    const textOnlyOversized = {
      ok: true,
      status: 200,
      redirected: false,
      headers: new Headers(),
      body: null,
      text: async () => JSON.stringify({ pnpm: 'x'.repeat(200) }),
    } as unknown as Response
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValueOnce(textOnlyOversized),
        retries: 0,
        maxResponseBytes: 100,
      }),
    ).rejects.toThrow(/maximum allowed size/i)
  })

  it('normalizes numeric/string ids and defaults missing optional id and vulnerable_versions to unknown', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        pnpm: [
          {
            id: 1158509,
            severity: 'high',
            title: 'Bundled tar path traversal',
            url: 'https://github.com/advisories/GHSA-1111-2222-3333',
            vulnerable_versions: '<11.11.0',
          },
          {
            id: 'GHSA-aaaa-bbbb-cccc',
            severity: 'moderate',
            title: 'Advisory with string id',
            url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
            vulnerable_versions: '<=11.3.0',
          },
          {
            severity: 'low',
            title: 'Advisory missing optional metadata',
            url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff',
          },
        ],
      }),
    )

    const advisories = await queryPackageAdvisories('pnpm', '11.3.0', {
      fetchImpl: fetchMock,
      retries: 0,
    })
    expect(advisories).toEqual([
      {
        id: 1158509,
        severity: 'high',
        title: 'Bundled tar path traversal',
        url: 'https://github.com/advisories/GHSA-1111-2222-3333',
        vulnerableVersions: '<11.11.0',
      },
      {
        id: 'GHSA-aaaa-bbbb-cccc',
        severity: 'moderate',
        title: 'Advisory with string id',
        url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
        vulnerableVersions: '<=11.3.0',
      },
      {
        id: 'unknown',
        severity: 'low',
        title: 'Advisory missing optional metadata',
        url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff',
        vulnerableVersions: 'unknown',
      },
    ])
  })

  it('fails closed on HTTP errors, invalid JSON, unexpected keys, and malformed advisories', async () => {
    const cases: readonly (() => Response)[] = [
      () => new Response('server error', { status: 500 }),
      () => new Response('not found', { status: 404 }),
      () => new Response('not-json', { status: 200 }),
      () => jsonResponse(null),
      () => jsonResponse([]),
      () => jsonResponse('ok'),
      () => jsonResponse({ error: 'rate limited' }),
      () => jsonResponse({ pnpm: [], extra: [] }),
      () => jsonResponse({ pnpm: {} }),
      () => jsonResponse({ pnpm: [null] }),
      () => jsonResponse({ pnpm: ['invalid'] }),
      () => jsonResponse({ pnpm: [{ severity: 'high', url: 'https://example.com' }] }),
      () => jsonResponse({ pnpm: [{ title: 't', url: 'https://example.com' }] }),
      () => jsonResponse({ pnpm: [{ title: 't', severity: 'high', url: '' }] }),
      () =>
        jsonResponse({
          pnpm: [{ id: null, title: 't', severity: 'high', url: 'https://example.com' }],
        }),
      () =>
        jsonResponse({
          pnpm: [{ id: {}, title: 't', severity: 'high', url: 'https://example.com' }],
        }),
      () =>
        jsonResponse({
          pnpm: [{ id: '', title: 't', severity: 'high', url: 'https://example.com' }],
        }),
      () =>
        jsonResponse({
          pnpm: [
            {
              title: 't',
              severity: 'high',
              url: 'https://example.com',
              vulnerable_versions: '',
            },
          ],
        }),
    ]

    for (const makeResponse of cases) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(makeResponse())
      await expect(
        queryPackageAdvisories('pnpm', '11.29.2', { fetchImpl: fetchMock, retries: 0 }),
      ).rejects.toThrow()
    }
  })

  it('retries once on transient 503/429/network errors, wraps network errors, and does not retry 400', async () => {
    const fetch503 = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({}))
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: fetch503,
        retries: 1,
        retryDelayMs: 0,
      }),
    ).resolves.toEqual([])
    expect(fetch503).toHaveBeenCalledTimes(2)

    const fetch429 = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('too many requests', { status: 429 }))
      .mockResolvedValueOnce(jsonResponse({}))
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: fetch429,
        retries: 1,
        retryDelayMs: 0,
      }),
    ).resolves.toEqual([])
    expect(fetch429).toHaveBeenCalledTimes(2)

    const fetchNetwork = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockRejectedValueOnce(new TypeError('network still down'))
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: fetchNetwork,
        retries: 1,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(/pnpm@11\.29\.2.*network still down/)
    expect(fetchNetwork).toHaveBeenCalledTimes(2)

    const fetch400 = vi.fn<typeof fetch>().mockResolvedValue(new Response('bad', { status: 400 }))
    await expect(
      queryPackageAdvisories('pnpm', '11.29.2', {
        fetchImpl: fetch400,
        retries: 1,
        retryDelayMs: 0,
      }),
    ).rejects.toThrow(/HTTP 400/)
    expect(fetch400).toHaveBeenCalledTimes(1)
  })
})

describe('auditPackageManagerManifest', () => {
  it('rejects non-object manifests and non-object engines fields', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    await expect(
      auditPackageManagerManifest(null, { fetchImpl: fetchMock, retries: 0 }),
    ).rejects.toThrow()
    await expect(
      auditPackageManagerManifest([], { fetchImpl: fetchMock, retries: 0 }),
    ).rejects.toThrow()
    await expect(
      auditPackageManagerManifest(
        { packageManager: 'pnpm@11.29.2', engines: null },
        { fetchImpl: fetchMock, retries: 0 },
      ),
    ).rejects.toThrow()
    await expect(
      auditPackageManagerManifest(
        { packageManager: 'pnpm@11.29.2', engines: [] },
        { fetchImpl: fetchMock, retries: 0 },
      ),
    ).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('checks packageManager and engines floor independently and fails when either has advisories', async () => {
    const cleanFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}))
    const clean = await auditPackageManagerManifest(
      { packageManager: 'pnpm@11.29.2', engines: { pnpm: '>=11.11.0' } },
      { fetchImpl: cleanFetch, retries: 0 },
    )
    expect(clean.ok).toBe(true)
    expect(clean.totalAdvisories).toBe(0)
    expect(clean.targets).toHaveLength(2)
    expect(cleanFetch).toHaveBeenCalledTimes(2)

    const advisory = {
      id: 42,
      severity: 'high',
      title: 'Vulnerable pnpm',
      url: 'https://github.com/advisories/GHSA-0000-0000-0001',
      vulnerable_versions: '<11.11.0',
    }

    const pmVulnFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ pnpm: [advisory] }))
      .mockResolvedValueOnce(jsonResponse({}))
    const pmVuln = await auditPackageManagerManifest(
      { packageManager: 'pnpm@11.3.0', engines: { pnpm: '>=11.11.0' } },
      { fetchImpl: pmVulnFetch, retries: 0 },
    )
    expect(pmVuln.ok).toBe(false)
    expect(pmVuln.totalAdvisories).toBe(1)
    expect(pmVuln.targets[0]?.sources).toEqual(['packageManager'])
    expect(pmVuln.targets[0]?.advisories).toHaveLength(1)

    const floorVulnFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ pnpm: [advisory] }))
    const floorVuln = await auditPackageManagerManifest(
      { packageManager: 'pnpm@11.29.2', engines: { pnpm: '>=11.3.0' } },
      { fetchImpl: floorVulnFetch, retries: 0 },
    )
    expect(floorVuln.ok).toBe(false)
    expect(floorVuln.totalAdvisories).toBe(1)
    expect(floorVuln.targets[1]?.sources).toEqual(['engines'])
    expect(floorVuln.targets[1]?.advisories).toHaveLength(1)
  })

  it('deduplicates into a single query when packageManager version equals engines floor', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse({}))
    const result = await auditPackageManagerManifest(
      { packageManager: 'pnpm@11.29.2', engines: { pnpm: '>=11.29.2' } },
      { fetchImpl: fetchMock, retries: 0 },
    )

    expect(result.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.targets).toEqual([
      {
        sources: ['packageManager', 'engines'],
        name: 'pnpm',
        version: '11.29.2',
        advisories: [],
      },
    ])
  })
})

describe('parseCliArgs and runCli', () => {
  it('parses known flags and rejects unknown flags or missing flag values', () => {
    expect(parseCliArgs([])).toEqual({ manifestPath: 'package.json', json: false })
    expect(
      parseCliArgs([
        '--manifest',
        'custom/package.json',
        '--registry',
        'https://registry.npmjs.org',
        '--json',
      ]),
    ).toEqual({
      manifestPath: 'custom/package.json',
      registry: 'https://registry.npmjs.org',
      json: true,
    })

    expect(() => parseCliArgs(['--unknown'])).toThrow()
    expect(() => parseCliArgs(['positional'])).toThrow()
    expect(() => parseCliArgs(['--manifest'])).toThrow()
    expect(() => parseCliArgs(['--registry'])).toThrow()
    expect(() => parseCliArgs(['--manifest', '--json'])).toThrow()
  })

  it('returns 0 on a clean manifest and prints the queried registry URL or JSON', async () => {
    const manifestJson = JSON.stringify({
      packageManager: 'pnpm@11.29.2',
      engines: { pnpm: '>=11.11.0' },
    })

    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runCli([], {
      readFileImpl: vi.fn().mockResolvedValue(manifestJson),
      fetchImpl: vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({})),
      stdout: (chunk) => stdout.push(chunk),
      stderr: (chunk) => stderr.push(chunk),
      retries: 0,
    })
    expect(code).toBe(0)
    expect(stdout.join('')).toContain('https://registry.npmjs.org')
    expect(stderr).toEqual([])

    const jsonOut: string[] = []
    const jsonCode = await runCli(['--json'], {
      readFileImpl: vi.fn().mockResolvedValue(manifestJson),
      fetchImpl: vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({})),
      stdout: (chunk) => jsonOut.push(chunk),
      stderr: () => {},
      retries: 0,
    })
    expect(jsonCode).toBe(0)
    const parsed = JSON.parse(jsonOut.join('')) as { ok: boolean; registry: string }
    expect(parsed.ok).toBe(true)
    expect(parsed.registry).toBe('https://registry.npmjs.org')
  })

  it('returns 1 and prints actionable advisory details when advisories are found', async () => {
    const manifestJson = JSON.stringify({
      packageManager: 'pnpm@11.3.0',
      engines: { pnpm: '>=11.11.0' },
    })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          pnpm: [
            {
              id: 1158509,
              severity: 'high',
              title: 'Bundled tar vulnerability',
              url: 'https://github.com/advisories/GHSA-1111-2222-3333',
              vulnerable_versions: '<11.11.0',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({}))

    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runCli([], {
      readFileImpl: vi.fn().mockResolvedValue(manifestJson),
      fetchImpl: fetchMock,
      stdout: (chunk) => stdout.push(chunk),
      stderr: (chunk) => stderr.push(chunk),
      retries: 0,
    })
    expect(code).toBe(1)
    const errText = stderr.join('')
    expect(errText).toContain('packageManager')
    expect(errText).toContain('1158509')
    expect(errText).toContain('high')
    expect(errText).toContain('<11.11.0')
    expect(errText).toContain('Bundled tar vulnerability')
    expect(errText).toContain('https://github.com/advisories/GHSA-1111-2222-3333')

    const jsonOut: string[] = []
    const jsonCode = await runCli(['--json'], {
      readFileImpl: vi.fn().mockResolvedValue(manifestJson),
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({
            pnpm: [
              {
                id: 1158509,
                severity: 'high',
                title: 'Bundled tar vulnerability',
                url: 'https://github.com/advisories/GHSA-1111-2222-3333',
                vulnerable_versions: '<11.11.0',
              },
            ],
          }),
        )
        .mockResolvedValueOnce(jsonResponse({})),
      stdout: (chunk) => jsonOut.push(chunk),
      stderr: () => {},
      retries: 0,
    })
    expect(jsonCode).toBe(1)
    const parsedFail = JSON.parse(jsonOut.join('')) as { ok: boolean; totalAdvisories: number }
    expect(parsedFail.ok).toBe(false)
    expect(parsedFail.totalAdvisories).toBe(1)
  })

  it('returns 1 on unreadable manifest, invalid JSON, non-object JSON root, bad registry, or fetch error', async () => {
    const readError = await runCli([], {
      readFileImpl: vi.fn().mockRejectedValue(new Error('ENOENT')),
      stdout: () => {},
      stderr: () => {},
      retries: 0,
    })
    expect(readError).toBe(1)

    const invalidJson = await runCli([], {
      readFileImpl: vi.fn().mockResolvedValue('{bad json'),
      stdout: () => {},
      stderr: () => {},
      retries: 0,
    })
    expect(invalidJson).toBe(1)

    const nonObjectRoot = await runCli([], {
      readFileImpl: vi.fn().mockResolvedValue('[]'),
      stdout: () => {},
      stderr: () => {},
      retries: 0,
    })
    expect(nonObjectRoot).toBe(1)

    const badRegistry = await runCli(['--registry', 'http://registry.npmjs.org'], {
      readFileImpl: vi.fn().mockResolvedValue(JSON.stringify({ packageManager: 'pnpm@11.29.2' })),
      stdout: () => {},
      stderr: () => {},
      retries: 0,
    })
    expect(badRegistry).toBe(1)

    const fetchError = await runCli([], {
      readFileImpl: vi.fn().mockResolvedValue(JSON.stringify({ packageManager: 'pnpm@11.29.2' })),
      fetchImpl: vi.fn<typeof fetch>().mockRejectedValue(new Error('boom')),
      stdout: () => {},
      stderr: () => {},
      retries: 0,
    })
    expect(fetchError).toBe(1)
  })

  it('respects programmatic RunCliOptions.registry and preserves --registry CLI precedence', async () => {
    const manifestJson = JSON.stringify({ packageManager: 'pnpm@11.29.2' })

    const fetchFromOption = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({}))
    const optionOut: string[] = []
    const optionCode = await runCli([], {
      registry: 'https://option-registry.example/',
      readFileImpl: vi.fn().mockResolvedValue(manifestJson),
      fetchImpl: fetchFromOption,
      stdout: (chunk) => optionOut.push(chunk),
      stderr: () => {},
      retries: 0,
    })
    expect(optionCode).toBe(0)
    expect(fetchFromOption.mock.calls[0]?.[0]).toBe(
      'https://option-registry.example/-/npm/v1/security/advisories/bulk',
    )
    expect(optionOut.join('')).toContain('https://option-registry.example')

    const fetchFromCli = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({}))
    const cliCode = await runCli(['--registry', 'https://cli-registry.example'], {
      registry: 'https://option-registry.example',
      readFileImpl: vi.fn().mockResolvedValue(manifestJson),
      fetchImpl: fetchFromCli,
      stdout: () => {},
      stderr: () => {},
      retries: 0,
    })
    expect(cliCode).toBe(0)
    expect(fetchFromCli.mock.calls[0]?.[0]).toBe(
      'https://cli-registry.example/-/npm/v1/security/advisories/bulk',
    )
  })

  it('executes as a standalone CLI entrypoint (including via symlink) and exits 1 on invalid registry offline', async () => {
    let exitCode: number | undefined
    let stderr = ''
    try {
      await execFileAsync(process.execPath, [
        SCRIPT_PATH,
        '--registry',
        'http://registry.npmjs.org',
      ])
    } catch (error) {
      const err = error as { code?: number; stderr?: string }
      exitCode = err.code
      stderr = err.stderr ?? ''
    }
    expect(exitCode).toBe(1)
    expect(stderr.trim().length).toBeGreaterThan(0)

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pm-adv-symlink-'))
    const linkPath = path.join(tmpDir, 'check-link.mjs')
    try {
      await symlink(SCRIPT_PATH, linkPath, 'file')
      let linkExitCode: number | undefined
      let linkStderr = ''
      try {
        await execFileAsync(process.execPath, [linkPath, '--registry', 'http://registry.npmjs.org'])
      } catch (error) {
        const err = error as { code?: number; stderr?: string }
        linkExitCode = err.code
        linkStderr = err.stderr ?? ''
      }
      expect(linkExitCode).toBe(1)
      expect(linkStderr.trim().length).toBeGreaterThan(0)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('repository packageManager advisory guards', () => {
  it('root package.json pins packageManager with a valid sha512 integrity hash and audit script', async () => {
    const manifest = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      packageManager?: string
      scripts?: Record<string, string>
    }
    const parsed = parsePackageManager(manifest.packageManager ?? '')
    expect(parsed.name).toBe('pnpm')
    expect(parsed.integrity).toMatch(/^sha512\.[0-9a-f]{128}$/)
    expect(manifest.scripts?.['audit:package-manager']).toBe(
      'node scripts/check-package-manager-advisories.mjs',
    )
  })

  it('scheduled workflow checks packageManager advisories on schedule, dispatch, and manifest PRs', async () => {
    const workflow = (
      await readFile(
        path.join(REPO_ROOT, '.github', 'workflows', 'package-manager-advisories.yml'),
        'utf8',
      )
    ).replaceAll('\r\n', '\n')

    expect(workflow).toContain('schedule:')
    expect(workflow).toContain('workflow_dispatch:')
    expect(workflow).toContain('pull_request:')
    expect(workflow).toContain('package.json')
    expect(workflow).toContain('node-version-file: .nvmrc')
    expect(workflow).toContain('check-latest: true')
    expect(workflow).toContain('package-manager-cache: false')
    expect(workflow).toContain('node scripts/check-package-manager-advisories.mjs')
  })

  it('release.yml runs the advisory check after setup-node and before pnpm/action-setup and pnpm install', async () => {
    const workflow = (
      await readFile(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
    ).replaceAll('\r\n', '\n')

    const setupNodeIndex = workflow.indexOf('uses: actions/setup-node@v6')
    const advisoryCheckIndex = workflow.indexOf('node scripts/check-package-manager-advisories.mjs')
    const pnpmSetupIndex = workflow.indexOf('uses: pnpm/action-setup@v6')
    const pnpmInstallIndex = workflow.indexOf('pnpm install --frozen-lockfile')

    expect(setupNodeIndex).toBeGreaterThanOrEqual(0)
    expect(advisoryCheckIndex).toBeGreaterThanOrEqual(0)
    expect(pnpmSetupIndex).toBeGreaterThanOrEqual(0)
    expect(pnpmInstallIndex).toBeGreaterThanOrEqual(0)
    expect(setupNodeIndex).toBeLessThan(advisoryCheckIndex)
    expect(advisoryCheckIndex).toBeLessThan(pnpmSetupIndex)
    expect(pnpmSetupIndex).toBeLessThan(pnpmInstallIndex)
  })

  it('.github/RELEASING.md runs the advisory check before pnpm install in the manual release flow', async () => {
    const releasing = (
      await readFile(path.join(REPO_ROOT, '.github', 'RELEASING.md'), 'utf8')
    ).replaceAll('\r\n', '\n')

    expect(releasing).toContain('node scripts/check-package-manager-advisories.mjs && pnpm install')
  })
})
