/** Unit tests for comparator tracking and ignoreMask rasterization in image.ts. */

import type * as fs from 'node:fs'

import { describe, expect, it, vi } from 'vite-plus/test'

import {
  buildIgnoreMask,
  compareComparators,
  compareMetadata,
  currentVisualComparator,
  extractChromiumVersion,
  formatMetadataDifferences,
  incompatibleMetadata,
  type VisualMetadata,
} from '../src/image.js'

const BASE_METADATA_FIELDS = {
  name: 'checkout',
  capturedAt: '2026-12-21T00:00:00.000Z',
  image: { sha256: 'a'.repeat(64), width: 16, height: 16 },
  environment: {
    platform: 'darwin',
    arch: 'arm64',
    electronVersion: '42.3.0',
    userAgent: 'VisualFixture Electron/42.3.0',
    viewport: { width: 800, height: 600 },
    devicePixelRatio: 1,
    colorScheme: 'light' as const,
    locale: 'en-US',
  },
  captureProfile: { fullPage: false, hash: 'b'.repeat(64) },
}

describe('currentVisualComparator', () => {
  it('resolves installed pixelmatch 8.x metadata from package.json', () => {
    expect(currentVisualComparator().name).toBe('pixelmatch')
    expect(currentVisualComparator().metric).toBe('oklab-hyab')
    expect(currentVisualComparator().version).toMatch(/^8\.\d+\.\d+/)
  })

  it('keeps the module importable when the pixelmatch manifest cannot be read', async () => {
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => ({
      ...(await importOriginal<typeof fs>()),
      readFileSync: () => {
        throw new Error('manifest unavailable')
      },
    }))
    try {
      const image = await import('../src/image.js')
      expect(() => image.currentVisualComparator()).toThrow('manifest unavailable')
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })
})

describe('compareComparators', () => {
  it('warns on legacy schemaVersion 1 baselines with both comparator identities', () => {
    const legacy: VisualMetadata = {
      schemaVersion: 1,
      ...BASE_METADATA_FIELDS,
    }
    const result = compareComparators(legacy, {
      name: 'pixelmatch',
      version: '8.0.0',
      metric: 'oklab-hyab',
    })
    expect(result.changed).toBe(true)
    if (result.changed) {
      expect(result.warning).toContain('schemaVersion 1')
      expect(result.warning).toContain('pixelmatch@8.0.0 (oklab-hyab)')
      expect(result.warning).toContain('visual_update_baseline')
    }
  })

  it('treats same name, metric, and semver major as unchanged across minor/patch releases', () => {
    const baseline: VisualMetadata = {
      schemaVersion: 2,
      ...BASE_METADATA_FIELDS,
      comparator: { name: 'pixelmatch', version: '8.1.4', metric: 'oklab-hyab' },
    }
    expect(
      compareComparators(baseline, {
        name: 'pixelmatch',
        version: '8.0.0',
        metric: 'oklab-hyab',
      }),
    ).toEqual({ changed: false })
  })

  it('warns when major version, metric, comparator name, or semver format differs', () => {
    const cases = [
      { name: 'pixelmatch', version: '7.2.0', metric: 'yiq' },
      { name: 'pixelmatch', version: '8.0.0', metric: 'future-metric' },
      { name: 'other-diff', version: '8.0.0', metric: 'oklab-hyab' },
      { name: 'pixelmatch', version: 'next', metric: 'oklab-hyab' },
    ] as const
    for (const comparator of cases) {
      const baseline: VisualMetadata = {
        schemaVersion: 2,
        ...BASE_METADATA_FIELDS,
        comparator,
      }
      const result = compareComparators(baseline, {
        name: 'pixelmatch',
        version: '8.0.0',
        metric: 'oklab-hyab',
      })
      expect(result.changed).toBe(true)
      if (result.changed) {
        expect(result.warning).toContain(
          `${comparator.name}@${comparator.version} (${comparator.metric})`,
        )
        expect(result.warning).toContain('pixelmatch@8.0.0 (oklab-hyab)')
      }
    }
  })
})

describe('buildIgnoreMask', () => {
  it('returns undefined without allocating when regions are empty or completely out of bounds', () => {
    expect(buildIgnoreMask(16, 16, [])).toEqual({ mask: undefined, ignoredPixels: 0 })
    expect(buildIgnoreMask(16, 16, [{ x: 16, y: 0, width: 4, height: 4 }])).toEqual({
      mask: undefined,
      ignoredPixels: 0,
    })
    expect(buildIgnoreMask(16, 16, [{ x: 20, y: 20, width: 10, height: 10 }])).toEqual({
      mask: undefined,
      ignoredPixels: 0,
    })
  })

  it('clamps partially overflowing regions to image bounds and counts exact ignored pixels', () => {
    const result = buildIgnoreMask(10, 10, [{ x: 8, y: 7, width: 5, height: 6 }])
    expect(result.mask).toBeInstanceOf(Uint8Array)
    expect(result.mask?.length).toBe(100)
    expect(result.ignoredPixels).toBe(6)
    expect(result.mask?.[7 * 10 + 8]).toBe(1)
    expect(result.mask?.[9 * 10 + 9]).toBe(1)
    expect(result.mask?.[6 * 10 + 8]).toBe(0)
  })

  it('deduplicates overlapping regions in ignoredPixels', () => {
    const result = buildIgnoreMask(10, 10, [
      { x: 0, y: 0, width: 4, height: 4 },
      { x: 2, y: 2, width: 4, height: 4 },
    ])
    expect(result.mask).toBeInstanceOf(Uint8Array)
    // Two 4x4 squares (16 + 16) overlapping on a 2x2 square (4) => 28 unique pixels.
    expect(result.ignoredPixels).toBe(28)
  })
})

function metadata(overrides?: {
  readonly name?: string
  readonly image?: Partial<VisualMetadata['image']>
  readonly environment?: Partial<VisualMetadata['environment']>
  readonly captureProfile?: Partial<VisualMetadata['captureProfile']>
}): VisualMetadata {
  return {
    schemaVersion: 2,
    ...BASE_METADATA_FIELDS,
    ...(overrides?.name !== undefined ? { name: overrides.name } : {}),
    image: { ...BASE_METADATA_FIELDS.image, ...overrides?.image },
    environment: { ...BASE_METADATA_FIELDS.environment, ...overrides?.environment },
    captureProfile: { ...BASE_METADATA_FIELDS.captureProfile, ...overrides?.captureProfile },
    comparator: { name: 'pixelmatch', version: '8.0.0', metric: 'oklab-hyab' },
  }
}

describe('extractChromiumVersion', () => {
  it('extracts Chromium version from real Electron user agents and ignores app-name collisions', () => {
    expect(
      extractChromiumVersion(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) my-app/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
      ),
    ).toBe('142.0.7444.52')
    expect(
      extractChromiumVersion('my-Chrome/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36'),
    ).toBe('142.0.7444.52')
    expect(
      extractChromiumVersion('Chrome/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36'),
    ).toBe('142.0.7444.52')
    expect(extractChromiumVersion('my-Chrome/1.0.0 Electron/45.7.0')).toBeUndefined()
    expect(extractChromiumVersion('VisualFixture Electron/42.3.0')).toBeUndefined()
  })

  it('handles adversarial 64 KiB user-agent strings in linear time', () => {
    const start = performance.now()
    expect(extractChromiumVersion(' '.repeat(65_536))).toBeUndefined()
    expect(extractChromiumVersion('Chrome/ '.repeat(8_192))).toBeUndefined()
    expect(extractChromiumVersion('a'.repeat(65_536))).toBeUndefined()
    expect(
      extractChromiumVersion(`${' Chrome/1.0'.repeat(5_500)} Chrome/142.0.7444.52 Electron/45.7.0`),
    ).toBe('142.0.7444.52')
    expect(performance.now() - start).toBeLessThan(1_000)
  })
})

describe('compareMetadata', () => {
  it('allows app version bumps and app renames when the rendering environment matches', () => {
    const base = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent:
          'Mozilla/5.0 AppleWebKit/537.36 my-app/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
      },
    })
    const bumped = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent:
          'Mozilla/5.0 AppleWebKit/537.36 my-app/1.0.1 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
      },
    })
    const renamed = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent:
          'Mozilla/5.0 AppleWebKit/537.36 other-app/2.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
      },
    })
    expect(compareMetadata(base, bumped)).toEqual({ differences: [] })
    expect(compareMetadata(base, renamed)).toEqual({ differences: [] })
    expect(incompatibleMetadata(base, bumped)).toEqual([])
  })

  it('allows synthetic user agents when Chrome/ is absent on both sides', () => {
    const base = metadata()
    const current = metadata({
      environment: { userAgent: 'DifferentFixture Electron/42.3.0' },
    })
    expect(compareMetadata(base, current)).toEqual({ differences: [] })
  })

  it('rejects Chromium major changes, one-sided Chrome/ tokens, and unparseable differing Chrome versions', () => {
    const base = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
      },
    })
    const nextMajor = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/143.0.7499.10 Electron/45.7.0 Safari/537.36',
      },
    })
    expect(compareMetadata(base, nextMajor)).toEqual({
      differences: [
        {
          field: 'environment.chromiumVersion',
          expected: '142.0.7444.52',
          actual: '143.0.7499.10',
        },
      ],
    })

    const missingChrome = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Electron/45.7.0 Safari/537.36',
      },
    })
    expect(compareMetadata(base, missingChrome)).toEqual({
      differences: [
        { field: 'environment.chromiumVersion', expected: '142.0.7444.52', actual: null },
      ],
    })
    expect(compareMetadata(missingChrome, base)).toEqual({
      differences: [
        { field: 'environment.chromiumVersion', expected: null, actual: '142.0.7444.52' },
      ],
    })

    const devChrome = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/dev Electron/45.7.0',
      },
    })
    const nextChrome = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/next Electron/45.7.0',
      },
    })
    expect(compareMetadata(devChrome, nextChrome)).toEqual({
      differences: [{ field: 'environment.chromiumVersion', expected: 'dev', actual: 'next' }],
    })

    const canaryChrome = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/142.0.7444.52-canary Electron/45.7.0',
      },
    })
    expect(compareMetadata(base, canaryChrome)).toEqual({
      differences: [
        {
          field: 'environment.chromiumVersion',
          expected: '142.0.7444.52',
          actual: '142.0.7444.52-canary',
        },
      ],
    })
  })

  it('emits a non-blocking warning for stable Electron patch and same-major Chromium patch updates', () => {
    const base = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
      },
    })
    const patchedBoth = metadata({
      environment: {
        electronVersion: '45.7.1',
        userAgent: 'my-app/1.0.0 Chrome/142.0.7444.175 Electron/45.7.1 Safari/537.36',
      },
    })
    const bothResult = compareMetadata(base, patchedBoth)
    expect(bothResult.differences).toEqual([])
    expect(bothResult.warning).toContain('45.7.0')
    expect(bothResult.warning).toContain('45.7.1')
    expect(bothResult.warning).toContain('142.0.7444.52')
    expect(bothResult.warning).toContain('142.0.7444.175')
    expect(bothResult.warning).toContain('visual_update_baseline')

    const patchedElectronOnly = metadata({
      environment: {
        electronVersion: '45.7.1',
        userAgent: 'my-app/1.0.0 Chrome/142.0.7444.52 Electron/45.7.1 Safari/537.36',
      },
    })
    const electronOnlyResult = compareMetadata(base, patchedElectronOnly)
    expect(electronOnlyResult.differences).toEqual([])
    expect(electronOnlyResult.warning).toContain('45.7.0')
    expect(electronOnlyResult.warning).toContain('45.7.1')

    const patchedChromeOnly = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/142.0.7444.175 Electron/45.7.0 Safari/537.36',
      },
    })
    const chromeOnlyResult = compareMetadata(base, patchedChromeOnly)
    expect(chromeOnlyResult.differences).toEqual([])
    expect(chromeOnlyResult.warning).toContain('142.0.7444.52')
    expect(chromeOnlyResult.warning).toContain('142.0.7444.175')
  })

  it('rejects Electron minor, major, prerelease, and unknown version differences', () => {
    const cases: readonly [string, string][] = [
      ['45.7.0', '45.8.0'],
      ['45.7.0', '46.0.0'],
      ['46.0.0-beta.8', '46.0.0-beta.9'],
      ['46.0.0-beta.9', '46.0.0'],
      ['unknown', '45.7.0'],
    ]
    for (const [expectedVersion, actualVersion] of cases) {
      const base = metadata({ environment: { electronVersion: expectedVersion } })
      const current = metadata({ environment: { electronVersion: actualVersion } })
      expect(compareMetadata(base, current)).toEqual({
        differences: [
          {
            field: 'environment.electronVersion',
            expected: expectedVersion,
            actual: actualVersion,
          },
        ],
      })
    }
  })

  it('still blocks on Chromium major changes even when Electron only bumped its patch version', () => {
    const base = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/142.0.0.0 Electron/45.7.0 Safari/537.36',
      },
    })
    const current = metadata({
      environment: {
        electronVersion: '45.7.1',
        userAgent: 'my-app/1.0.0 Chrome/143.0.0.0 Electron/45.7.1 Safari/537.36',
      },
    })
    expect(compareMetadata(base, current)).toEqual({
      differences: [
        {
          field: 'environment.chromiumVersion',
          expected: '142.0.0.0',
          actual: '143.0.0.0',
        },
      ],
    })
  })

  it('reports expected and actual values for non-UA metadata differences', () => {
    const base = metadata({
      environment: { fontFingerprint: 'fonts-v1' },
    })
    const current = metadata({
      name: 'other',
      image: { width: 32, height: 24 },
      captureProfile: { fullPage: true, hash: 'c'.repeat(64) },
      environment: {
        viewport: { width: 1024, height: 768 },
        colorScheme: 'dark',
      },
    })
    expect(compareMetadata(base, current)).toEqual({
      differences: [
        { field: 'name', expected: 'checkout', actual: 'other' },
        { field: 'image.width', expected: 16, actual: 32 },
        { field: 'image.height', expected: 16, actual: 24 },
        { field: 'captureProfile.fullPage', expected: false, actual: true },
        { field: 'captureProfile.hash', expected: 'b'.repeat(64), actual: 'c'.repeat(64) },
        {
          field: 'environment.viewport',
          expected: { width: 800, height: 600 },
          actual: { width: 1024, height: 768 },
        },
        { field: 'environment.colorScheme', expected: 'light', actual: 'dark' },
        { field: 'environment.fontFingerprint', expected: 'fonts-v1', actual: null },
      ],
    })
  })

  it('bounds oversized string values in differences and patch-drift warnings', () => {
    const base = metadata({
      environment: {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
      },
    })

    const hugeNonNumericChrome = 'x'.repeat(300)
    const oversizedMismatch = compareMetadata(
      base,
      metadata({
        environment: {
          electronVersion: '45.7.0',
          userAgent: `my-app/1.0.0 Chrome/${hugeNonNumericChrome} Electron/45.7.0 Safari/537.36`,
        },
      }),
    )
    expect(oversizedMismatch.differences).toHaveLength(1)
    const actualDiff = oversizedMismatch.differences[0]?.actual
    expect(typeof actualDiff).toBe('string')
    if (typeof actualDiff === 'string') {
      expect(actualDiff.length).toBe(128)
      expect(actualDiff.endsWith('...')).toBe(true)
    }

    const hugePatchChrome = `142.${'1'.repeat(300)}`
    const hugePatchElectron = `45.7.${'9'.repeat(300)}`
    const oversizedDrift = compareMetadata(
      base,
      metadata({
        environment: {
          electronVersion: hugePatchElectron,
          userAgent: `my-app/1.0.0 Chrome/${hugePatchChrome} Electron/${hugePatchElectron} Safari/537.36`,
        },
      }),
    )
    expect(oversizedDrift.differences).toEqual([])
    expect(oversizedDrift.warning).toBeDefined()
    expect(oversizedDrift.warning).not.toContain(hugePatchChrome)
    expect(oversizedDrift.warning).not.toContain(hugePatchElectron)
    expect(oversizedDrift.warning).toContain(`${hugePatchChrome.slice(0, 125)}...`)
    expect(oversizedDrift.warning).toContain(`${hugePatchElectron.slice(0, 125)}...`)
  })
})

describe('formatMetadataDifferences', () => {
  it('formats primitives, objects, unset values, multiple fields, and truncates long values', () => {
    const formatted = formatMetadataDifferences([
      { field: 'environment.colorScheme', expected: 'light', actual: 'dark' },
      { field: 'image.width', expected: 16, actual: 32 },
      {
        field: 'environment.viewport',
        expected: { width: 800, height: 600 },
        actual: { width: 1024, height: 768 },
      },
      { field: 'environment.fontFingerprint', expected: 'fonts-v1', actual: null },
    ])
    expect(formatted).toBe(
      'environment.colorScheme: expected "light", current "dark"; image.width: expected 16, current 32; environment.viewport: expected {"width":800,"height":600}, current {"width":1024,"height":768}; environment.fontFingerprint: expected "fonts-v1", current unset',
    )

    const longValue = 'x'.repeat(200)
    const truncated = formatMetadataDifferences([
      { field: 'environment.locale', expected: longValue, actual: 'en-US' },
    ])
    const expectedPart = truncated.slice(
      'environment.locale: expected '.length,
      truncated.indexOf(', current '),
    )
    expect(expectedPart.length).toBeLessThanOrEqual(128)
    expect(expectedPart.endsWith('...')).toBe(true)
  })
})
