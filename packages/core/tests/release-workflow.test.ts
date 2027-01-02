import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml')
const SCRIPT = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'release-publish.mjs')).href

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

  it('hardens OIDC publishing env, verbose provenance args, and post-publish verification', async () => {
    const workflow = (await readFile(WORKFLOW, 'utf8')).replaceAll('\r\n', '\n')
    const activeWorkflow = workflow.replace(/^\s*#.*$/gm, '')

    expect(activeWorkflow).not.toMatch(/^\s*registry-url\s*:/m)
    expect(activeWorkflow).not.toMatch(/^\s*NODE_AUTH_TOKEN\s*:/m)
    expect(activeWorkflow).toContain(
      'scripts/release-publish.mjs --packages "$RELEASE_PACKAGES" --check-oidc-env',
    )

    const release = await import(SCRIPT)

    expect(release.parseReleaseArguments([]).checkOidcEnv).toBe(false)
    expect(release.parseReleaseArguments(['--check-oidc-env']).checkOidcEnv).toBe(true)

    const validOidcEnv = {
      GITHUB_ACTIONS: 'true',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/x',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-jwt',
    }
    expect(() => release.assertCleanOidcPublishEnv(validOidcEnv)).not.toThrow()
    expect(() =>
      release.assertCleanOidcPublishEnv({ ...validOidcEnv, NPM_CONFIG_PROVENANCE: 'true' }),
    ).not.toThrow()
    expect(() => release.assertCleanOidcPublishEnv({})).toThrow(/GITHUB_ACTIONS|OIDC/i)
    expect(() =>
      release.assertCleanOidcPublishEnv({ GITHUB_ACTIONS: 'true', NPM_ID_TOKEN: 'tok' }),
    ).toThrow(/ACTIONS_ID_TOKEN_REQUEST_/)

    for (const [key, value] of [
      ['NODE_AUTH_TOKEN', 'XXXXX-XXXXX-XXXXX-XXXXX'],
      ['NPM_TOKEN', 'npm_secret'],
      ['NPM_CONFIG_USERCONFIG', '/tmp/.npmrc'],
      ['npm_config_userconfig', '/tmp/.npmrc'],
      ['npm_config___registry_npmjs_org___authtoken', 'placeholder'],
      ['NPM_CONFIG___REGISTRY_NPMJS_ORG___AUTHTOKEN', 'placeholder'],
      ['NPM_CONFIG_PROVENANCE', 'false'],
      ['npm_config_provenance', 'FALSE'],
    ] as const) {
      expect(
        () => release.assertCleanOidcPublishEnv({ ...validOidcEnv, [key]: value }),
        `expected ${key}=${value} to be rejected`,
      ).toThrow(new RegExp(key, 'i'))
    }

    expect(
      release.buildPublishArgs('/tmp/a.tgz', { dryRun: true, includePublished: false }),
    ).toEqual(['publish', '/tmp/a.tgz', '--access', 'public', '--dry-run'])
    expect(
      release.buildPublishArgs('/tmp/a.tgz', { dryRun: true, includePublished: true }),
    ).toEqual(['publish', '/tmp/a.tgz', '--access', 'public', '--dry-run', '--force'])
    expect(
      release.buildPublishArgs('/tmp/a.tgz', {
        dryRun: true,
        includePublished: false,
        verbose: true,
      }),
    ).toEqual(['publish', '/tmp/a.tgz', '--access', 'public', '--dry-run', '--loglevel', 'verbose'])
    expect(
      release.buildPublishArgs('/tmp/a.tgz', { dryRun: false, includePublished: false }),
    ).toEqual([
      'publish',
      '/tmp/a.tgz',
      '--access',
      'public',
      '--provenance',
      '--loglevel',
      'verbose',
    ])

    expect(
      release.extractProvenancePredicateType({
        dist: {
          attestations: {
            provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
          },
        },
      }),
    ).toBe('https://slsa.dev/provenance/v1')
    expect(release.extractProvenancePredicateType(undefined)).toBeUndefined()
    expect(release.extractProvenancePredicateType({ dist: {} })).toBeUndefined()
    expect(
      release.extractProvenancePredicateType({
        dist: { attestations: { provenance: { predicateType: '' } } },
      }),
    ).toBeUndefined()

    const pkg = { name: '@electron-stagewright/core', version: '0.13.1' }
    const delays: number[] = []
    const sleep = async (ms: number): Promise<void> => {
      delays.push(ms)
    }

    let attempt = 0
    const resolved = await release.waitForPublishedMetadata(
      async () => {
        attempt += 1
        if (attempt === 1) return undefined
        if (attempt === 2) return { dist: { integrity: 'sha512-abc' } }
        return {
          dist: {
            integrity: 'sha512-abc',
            attestations: {
              provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
            },
          },
        }
      },
      pkg,
      { attempts: 3, delayMs: 100, sleep },
    )
    expect(resolved).toEqual({
      integrity: 'sha512-abc',
      provenance: 'https://slsa.dev/provenance/v1',
    })
    expect(delays).toEqual([100, 200])

    let transientAttempt = 0
    const recovered = await release.waitForPublishedMetadata(
      async () => {
        transientAttempt += 1
        if (transientAttempt === 1) throw new Error('503 Service Unavailable')
        return {
          dist: {
            integrity: 'sha512-xyz',
            attestations: {
              provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
            },
          },
        }
      },
      pkg,
      { attempts: 3, delayMs: 0, sleep },
    )
    expect(recovered).toEqual({
      integrity: 'sha512-xyz',
      provenance: 'https://slsa.dev/provenance/v1',
    })

    await expect(
      release.waitForPublishedMetadata(async () => undefined, pkg, {
        attempts: 2,
        delayMs: 0,
        sleep,
      }),
    ).rejects.toThrow(/integrity/i)

    await expect(
      release.waitForPublishedMetadata(async () => ({ dist: { integrity: 'sha512-only' } }), pkg, {
        attempts: 2,
        delayMs: 0,
        sleep,
      }),
    ).rejects.toThrow(/provenance/i)

    await expect(
      release.waitForPublishedMetadata(
        async () => {
          throw new Error('503 Service Unavailable')
        },
        pkg,
        { attempts: 2, delayMs: 0, sleep },
      ),
    ).rejects.toThrow(/503 Service Unavailable/)
  })

  it('rejects legacy auth/config/registry overrides, invalid OIDC URLs, redirects, and oversized metadata', async () => {
    const release = await import(SCRIPT)

    const validOidcEnv = {
      GITHUB_ACTIONS: 'true',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/x',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-jwt',
    }

    // Default npm registry env is allowed; non-default, scoped, legacy auth, and globalconfig are rejected.
    expect(() =>
      release.assertCleanOidcPublishEnv({
        ...validOidcEnv,
        npm_config_registry: 'https://registry.npmjs.org/',
      }),
    ).not.toThrow()
    expect(() =>
      release.assertCleanOidcPublishEnv({
        ...validOidcEnv,
        NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org',
      }),
    ).not.toThrow()

    for (const [key, value] of [
      ['NPM_CONFIG_GLOBALCONFIG', '/tmp/global-npmrc'],
      ['npm_config_globalconfig', '/tmp/global-npmrc'],
      ['npm_config__auth', 'dXNlcjpwYXNz'],
      ['npm_config_//registry.npmjs.org/:_auth', 'dXNlcjpwYXNz'],
      ['npm_config_//registry.npmjs.org/:_password', 'secret-pass'],
      ['NPM_CONFIG__PASSWORD', 'secret-pass'],
      ['Npm_Config_Registry', 'https://attacker.invalid/'],
      ['NPM_CONFIG_REGISTRY', 'https://registry.npmjs.org/evil'],
      ['npm_config_@electron-stagewright:registry', 'https://attacker.invalid/'],
      ['npm_config_@electron-stagewright:registry', 'https://registry.npmjs.org/'],
    ] as const) {
      expect(
        () => release.assertCleanOidcPublishEnv({ ...validOidcEnv, [key]: value }),
        `expected ${key}=${value} to be rejected`,
      ).toThrow(/conflicting|registry/i)
    }

    // ACTIONS_ID_TOKEN_REQUEST_URL must be a trimmed HTTPS URL without embedded credentials.
    for (const badUrl of [
      'http://attacker.invalid/oidc',
      'not a url',
      ' https://token.actions.githubusercontent.com/x',
      'https://token.actions.githubusercontent.com/x ',
      'https://user:pass@token.actions.githubusercontent.com/x',
      'https://user@token.actions.githubusercontent.com/x',
    ]) {
      expect(
        () =>
          release.assertCleanOidcPublishEnv({
            ...validOidcEnv,
            ACTIONS_ID_TOKEN_REQUEST_URL: badUrl,
          }),
        `expected invalid OIDC URL ${JSON.stringify(badUrl)} to be rejected`,
      ).toThrow(/ACTIONS_ID_TOKEN_REQUEST_URL/)
    }

    // publishedMetadata uses redirect: 'error', cancels 404 bodies, and enforces a streaming byte cap.
    let capturedInit: RequestInit | undefined
    const okMetadata = await release.publishedMetadata(
      'https://registry.npmjs.org',
      '@electron-stagewright/core',
      '0.13.0',
      {
        fetchImpl: async (_url: string, init: RequestInit) => {
          capturedInit = init
          return new Response(JSON.stringify({ dist: { integrity: 'sha512-ok' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      },
    )
    expect(capturedInit?.redirect).toBe('error')
    expect(okMetadata).toEqual({ dist: { integrity: 'sha512-ok' } })

    let cancelled404 = false
    const notFoundStream = new ReadableStream({
      cancel() {
        cancelled404 = true
      },
    })
    const missing = await release.publishedMetadata(
      'https://registry.npmjs.org',
      '@electron-stagewright/core',
      '9.9.9',
      {
        fetchImpl: async () => new Response(notFoundStream, { status: 404 }),
      },
    )
    expect(missing).toBeUndefined()
    expect(cancelled404).toBe(true)

    // Streaming oversized response cancels the reader and rejects without buffering everything.
    let cancelledOversized = false
    let chunksPulled = 0
    const oversizedStream = new ReadableStream(
      {
        pull(controller) {
          chunksPulled += 1
          controller.enqueue(new Uint8Array(64).fill(0x61))
        },
        cancel() {
          cancelledOversized = true
        },
      },
      { highWaterMark: 0 },
    )
    await expect(
      release.publishedMetadata(
        'https://registry.npmjs.org',
        '@electron-stagewright/core',
        '0.13.0',
        {
          maxBytes: 100,
          fetchImpl: async () => new Response(oversizedStream, { status: 200 }),
        },
      ),
    ).rejects.toThrow(/exceeded 100 bytes/)
    expect(cancelledOversized).toBe(true)
    expect(chunksPulled).toBe(2)

    // Fallback for minimal Response mocks without a readable body stream also enforces maxBytes.
    await expect(
      release.publishedMetadata(
        'https://registry.npmjs.org',
        '@electron-stagewright/core',
        '0.13.0',
        {
          maxBytes: 10,
          fetchImpl: async () => ({
            status: 200,
            ok: true,
            arrayBuffer: async () => new Uint8Array(32).buffer,
          }),
        },
      ),
    ).rejects.toThrow(/exceeded 10 bytes/)

    // Redirect rejection propagates when fetch enforces redirect: 'error'.
    await expect(
      release.publishedMetadata(
        'https://registry.npmjs.org',
        '@electron-stagewright/core',
        '0.13.0',
        {
          fetchImpl: async (_url: string, init: RequestInit) => {
            if (init.redirect === 'error') throw new TypeError('Failed to fetch: redirect')
            return new Response('{}', { status: 200 })
          },
        },
      ),
    ).rejects.toThrow(/redirect/i)
  })
})
