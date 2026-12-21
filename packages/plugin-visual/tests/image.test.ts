/** Unit tests for comparator tracking and ignoreMask rasterization in image.ts. */

import type * as fs from 'node:fs'

import { describe, expect, it, vi } from 'vite-plus/test'

import {
  buildIgnoreMask,
  compareComparators,
  currentVisualComparator,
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
