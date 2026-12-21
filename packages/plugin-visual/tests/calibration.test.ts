/**
 * Reproducible pixelmatch v7 (YIQ) vs v8 (OKLab/HyAB) calibration suite.
 * Golden v7 counts were measured against pixelmatch@7.2.0 at threshold 0.1.
 */

import { PNG } from 'pngjs'
import { describe, expect, it } from 'vite-plus/test'

import { comparePngs } from '../src/image.js'

const CALIBRATED_DEFAULT_THRESHOLD = 0.1

type Rgba = readonly [number, number, number, number]

function syntheticPng(width: number, height: number, pixelAt: (x: number, y: number) => Rgba): PNG {
  const image = new PNG({ width, height, fill: true })
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelAt(x, y)
      const offset = (y * width + x) * 4
      image.data[offset] = r
      image.data[offset + 1] = g
      image.data[offset + 2] = b
      image.data[offset + 3] = a
    }
  }
  return image
}

function inCenter16(x: number, y: number): boolean {
  return x >= 8 && x < 24 && y >= 8 && y < 24
}

interface CalibrationPair {
  readonly name: string
  readonly group: 'gating' | 'informative'
  readonly v7At01: number
  readonly expectedV8At01: number
  readonly baseline: PNG
  readonly actual: PNG
}

const CALIBRATION_PAIRS: readonly CalibrationPair[] = [
  {
    name: 'identical',
    group: 'gating',
    v7At01: 0,
    expectedV8At01: 0,
    baseline: syntheticPng(32, 32, () => [120, 120, 120, 255]),
    actual: syntheticPng(32, 32, () => [120, 120, 120, 255]),
  },
  {
    name: 'sub-threshold-luminance-5',
    group: 'gating',
    v7At01: 0,
    expectedV8At01: 0,
    baseline: syntheticPng(32, 32, () => [120, 120, 120, 255]),
    actual: syntheticPng(32, 32, (x, y) =>
      inCenter16(x, y) ? [125, 125, 125, 255] : [120, 120, 120, 255],
    ),
  },
  {
    name: 'sub-threshold-chrominance-5',
    group: 'gating',
    v7At01: 0,
    expectedV8At01: 0,
    baseline: syntheticPng(32, 32, () => [120, 120, 120, 255]),
    actual: syntheticPng(32, 32, (x, y) =>
      inCenter16(x, y) ? [125, 118, 122, 255] : [120, 120, 120, 255],
    ),
  },
  {
    name: 'solid-block-regression',
    group: 'gating',
    v7At01: 64,
    expectedV8At01: 64,
    baseline: syntheticPng(32, 32, (x, y) =>
      x >= 10 && x < 18 && y >= 10 && y < 18 ? [30, 80, 180, 255] : [240, 240, 240, 255],
    ),
    actual: syntheticPng(32, 32, (x, y) =>
      x >= 10 && x < 18 && y >= 10 && y < 18 ? [220, 90, 20, 255] : [240, 240, 240, 255],
    ),
  },
  {
    name: 'diagonal-aa-edge',
    group: 'gating',
    v7At01: 0,
    expectedV8At01: 0,
    baseline: syntheticPng(32, 32, (x, y) => {
      const delta = x - y
      if (delta === 0 || delta === 1) return [20, 20, 20, 255]
      if (delta === -1 || delta === 2) return [135, 135, 135, 255]
      return [245, 245, 245, 255]
    }),
    actual: syntheticPng(32, 32, (x, y) => {
      const delta = x - y
      if (delta === 0 || delta === 1) return [20, 20, 20, 255]
      if (delta === -1 || delta === 2) return [150, 150, 150, 255]
      return [245, 245, 245, 255]
    }),
  },
  {
    name: 'rgb-step-10',
    group: 'informative',
    v7At01: 0,
    expectedV8At01: 0,
    baseline: syntheticPng(32, 32, () => [120, 120, 120, 255]),
    actual: syntheticPng(32, 32, (x, y) =>
      inCenter16(x, y) ? [130, 130, 130, 255] : [120, 120, 120, 255],
    ),
  },
  {
    name: 'rgb-step-20',
    group: 'informative',
    v7At01: 0,
    expectedV8At01: 0,
    baseline: syntheticPng(32, 32, () => [120, 120, 120, 255]),
    actual: syntheticPng(32, 32, (x, y) =>
      inCenter16(x, y) ? [140, 140, 140, 255] : [120, 120, 120, 255],
    ),
  },
  {
    name: 'rgb-step-35',
    group: 'informative',
    v7At01: 256,
    expectedV8At01: 256,
    baseline: syntheticPng(32, 32, () => [120, 120, 120, 255]),
    actual: syntheticPng(32, 32, (x, y) =>
      inCenter16(x, y) ? [155, 155, 155, 255] : [120, 120, 120, 255],
    ),
  },
  {
    name: 'alpha-semitransparent-delta-32',
    group: 'informative',
    v7At01: 0,
    expectedV8At01: 0,
    baseline: syntheticPng(32, 32, (x, y) =>
      inCenter16(x, y) ? [60, 120, 200, 128] : [0, 0, 0, 0],
    ),
    actual: syntheticPng(32, 32, (x, y) => (inCenter16(x, y) ? [60, 120, 200, 160] : [0, 0, 0, 0])),
  },
  {
    name: 'alpha-semitransparent-delta-72',
    group: 'informative',
    v7At01: 0,
    expectedV8At01: 192,
    baseline: syntheticPng(32, 32, (x, y) =>
      inCenter16(x, y) ? [60, 120, 200, 128] : [0, 0, 0, 0],
    ),
    actual: syntheticPng(32, 32, (x, y) => (inCenter16(x, y) ? [60, 120, 200, 200] : [0, 0, 0, 0])),
  },
  {
    name: 'alpha-semitransparent-delta-112',
    group: 'informative',
    v7At01: 129,
    expectedV8At01: 256,
    baseline: syntheticPng(32, 32, (x, y) =>
      inCenter16(x, y) ? [60, 120, 200, 128] : [0, 0, 0, 0],
    ),
    actual: syntheticPng(32, 32, (x, y) => (inCenter16(x, y) ? [60, 120, 200, 240] : [0, 0, 0, 0])),
  },
]

describe('pixelmatch v8 calibration', () => {
  it('preserves v7@0.1 zero vs non-zero classification on all opaque gating pairs', () => {
    const gatingPairs = CALIBRATION_PAIRS.filter((pair) => pair.group === 'gating')
    for (const pair of gatingPairs) {
      const { diffPixels } = comparePngs(pair.baseline, pair.actual, CALIBRATED_DEFAULT_THRESHOLD)
      if (pair.v7At01 === 0) {
        expect(diffPixels, pair.name).toBe(0)
      } else {
        expect(diffPixels, pair.name).toBeGreaterThan(0)
      }
      expect(diffPixels, pair.name).toBe(pair.expectedV8At01)
    }
  })

  it('tracks informative RGB and semitransparent alpha shifts under OKLab/HyAB + checkerboard', () => {
    const informativePairs = CALIBRATION_PAIRS.filter((pair) => pair.group === 'informative')
    for (const pair of informativePairs) {
      const { diffPixels } = comparePngs(pair.baseline, pair.actual, CALIBRATED_DEFAULT_THRESHOLD)
      expect(diffPixels, pair.name).toBe(pair.expectedV8At01)
    }
  })
})
