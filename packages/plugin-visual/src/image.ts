/** PNG metadata, hashing, comparator tracking, and bounded pixel comparison. */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import pixelmatch from 'pixelmatch'
import { PNG } from 'pngjs'

import type { AnimationMode, CaretMode, RendererEnvironment } from './capture.js'

export interface VisualEnvironment extends RendererEnvironment {
  readonly platform: string
  readonly arch: string
  readonly fontFingerprint?: string
}

export interface VisualComparator {
  readonly name: string
  readonly version: string
  readonly metric: string
}

export interface VisualMetadataV1 {
  readonly schemaVersion: 1
  readonly name: string
  readonly capturedAt: string
  readonly image: {
    readonly sha256: string
    readonly width: number
    readonly height: number
  }
  readonly environment: VisualEnvironment
  readonly captureProfile: {
    readonly fullPage: boolean
    readonly hash: string
  }
}

export interface VisualMetadataV2 extends Omit<VisualMetadataV1, 'schemaVersion'> {
  readonly schemaVersion: 2
  readonly comparator: VisualComparator
}

export type VisualMetadata = VisualMetadataV1 | VisualMetadataV2

export interface IgnoreRegion {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type ComparatorComparison =
  | { readonly changed: false }
  | { readonly changed: true; readonly warning: string }

export interface CaptureProfileInput {
  readonly fullPage: boolean
  readonly animations: AnimationMode
  readonly caret: CaretMode
  readonly style?: string
  readonly masks: readonly string[]
}

export class VisualImageError extends Error {
  override readonly name: string = 'VisualImageError'
}

export class VisualImageLimitError extends VisualImageError {
  override readonly name = 'VisualImageLimitError'
}

export class VisualUnsupportedSchemaError extends VisualImageError {
  override readonly name = 'VisualUnsupportedSchemaError'
}

export const MAX_PNG_BYTES = 64 * 1024 * 1024
export const MAX_PIXELS = 16_000_000
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function readPixelmatchVersion(): string {
  const require = createRequire(import.meta.url)
  const raw = readFileSync(require.resolve('pixelmatch/package.json'), 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    typeof parsed.version !== 'string' ||
    parsed.version.trim().length === 0
  ) {
    throw new Error('Could not read a valid version from pixelmatch/package.json.')
  }
  return parsed.version.trim()
}

let currentComparator: VisualComparator | undefined

/** Resolved on first use so an unreadable pixelmatch manifest fails a tool call, not the plugin import. */
export function currentVisualComparator(): VisualComparator {
  currentComparator ??= {
    name: 'pixelmatch',
    version: readPixelmatchVersion(),
    metric: 'oklab-hyab',
  }
  return currentComparator
}

function parseSemverMajor(version: string): number | undefined {
  const match = /^(\d+)\./.exec(version)
  return match?.[1] !== undefined ? Number(match[1]) : undefined
}

function formatComparator(comparator: VisualComparator): string {
  return `${comparator.name}@${comparator.version} (${comparator.metric})`
}

/** Detect comparator or major-version changes without blocking comparison as an environment mismatch. */
export function compareComparators(
  baseline: VisualMetadata,
  current: VisualComparator = currentVisualComparator(),
): ComparatorComparison {
  if (baseline.schemaVersion === 1) {
    return {
      changed: true,
      warning: `Baseline was captured with legacy schemaVersion 1 (pixelmatch/yiq), while current comparison uses ${formatComparator(current)}. Review any pixel differences and regenerate the baseline with visual_update_baseline if intended.`,
    }
  }
  const baselineMajor = parseSemverMajor(baseline.comparator.version)
  const currentMajor = parseSemverMajor(current.version)
  if (
    baseline.comparator.name === current.name &&
    baseline.comparator.metric === current.metric &&
    baselineMajor !== undefined &&
    currentMajor !== undefined &&
    baselineMajor === currentMajor
  ) {
    return { changed: false }
  }
  return {
    changed: true,
    warning: `Baseline was captured with ${formatComparator(baseline.comparator)}, while current comparison uses ${formatComparator(current)}. Review any pixel differences and regenerate the baseline with visual_update_baseline if intended.`,
  }
}

/** Rasterize bounded image-pixel rectangles into a pixelmatch ignoreMask without allocating for empty/out-of-bounds inputs. */
export function buildIgnoreMask(
  imageWidth: number,
  imageHeight: number,
  regions: readonly IgnoreRegion[],
): { readonly mask: Uint8Array | undefined; readonly ignoredPixels: number } {
  const clamped: Array<{ startX: number; endX: number; startY: number; endY: number }> = []
  for (const region of regions) {
    const startX = Math.max(0, Math.min(imageWidth, region.x))
    const endX = Math.max(0, Math.min(imageWidth, region.x + region.width))
    const startY = Math.max(0, Math.min(imageHeight, region.y))
    const endY = Math.max(0, Math.min(imageHeight, region.y + region.height))
    if (endX > startX && endY > startY) {
      clamped.push({ startX, endX, startY, endY })
    }
  }
  if (clamped.length === 0) {
    return { mask: undefined, ignoredPixels: 0 }
  }
  const mask = new Uint8Array(imageWidth * imageHeight)
  for (const rect of clamped) {
    for (let y = rect.startY; y < rect.endY; y++) {
      const rowOffset = y * imageWidth
      mask.fill(1, rowOffset + rect.startX, rowOffset + rect.endX)
    }
  }
  let ignoredPixels = 0
  for (const value of mask) ignoredPixels += value
  return { mask, ignoredPixels }
}

/** Return the stable SHA-256 representation stored beside each visual baseline. */
export function sha256(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex')
}

/** Avoid leaking raw capture CSS in metadata while ensuring changed settings cannot produce a false match. */
export function captureProfileHash(input: CaptureProfileInput): string {
  return sha256(
    JSON.stringify({
      fullPage: input.fullPage,
      animations: input.animations,
      caret: input.caret,
      style: input.style ?? '',
      masks: input.masks,
    }),
  )
}

/** Decode a PNG or fail with a plugin-owned error instead of an implementation exception. */
export function decodePng(input: Buffer): PNG {
  assertEncodedPngBounds(input)
  try {
    return PNG.sync.read(input)
  } catch (cause) {
    throw new VisualImageError(
      `The screenshot is not a readable PNG: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}

/**
 * Reject an oversized encoded image or IHDR pixel claim before pngjs allocates
 * the decompressed RGBA buffer.
 */
function assertEncodedPngBounds(input: Buffer): void {
  if (input.byteLength > MAX_PNG_BYTES) {
    throw new VisualImageLimitError(`PNG is larger than the ${MAX_PNG_BYTES}-byte visual limit.`)
  }
  // Let pngjs provide the useful malformed-PNG diagnostic when the signature or
  // IHDR is incomplete. A valid IHDR, however, is sufficient to bound decoder
  // allocation before handing untrusted bytes to the library.
  if (
    input.byteLength < 24 ||
    !input.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE) ||
    input.readUInt32BE(8) !== 13 ||
    input.subarray(12, 16).toString('ascii') !== 'IHDR'
  ) {
    return
  }
  const width = input.readUInt32BE(16)
  const height = input.readUInt32BE(20)
  if (width === 0 || height === 0 || width > MAX_PIXELS / height) {
    throw new VisualImageLimitError(`PNG exceeds the ${MAX_PIXELS}-pixel visual limit.`)
  }
}

/** Bound decoded image memory before a full pixel comparison or artifact write. */
export function assertImageBounds(png: PNG, encodedBytes: number): void {
  if (encodedBytes > MAX_PNG_BYTES) {
    throw new VisualImageLimitError(`PNG is larger than the ${MAX_PNG_BYTES}-byte visual limit.`)
  }
  if (png.width * png.height > MAX_PIXELS) {
    throw new VisualImageLimitError(`PNG exceeds the ${MAX_PIXELS}-pixel visual limit.`)
  }
}

/** Compare same-sized PNGs and return an encoded diff image with measured and ignored pixel counts. */
export function comparePngs(
  expected: PNG,
  actual: PNG,
  threshold: number,
  opts?: { readonly ignoreRegions?: readonly IgnoreRegion[] },
): { readonly diffPixels: number; readonly ignoredPixels: number; readonly diffPng: Buffer } {
  if (expected.width !== actual.width || expected.height !== actual.height) {
    throw new VisualImageError('PNG dimensions differ; compare metadata before pixels.')
  }
  const { mask, ignoredPixels } = buildIgnoreMask(
    expected.width,
    expected.height,
    opts?.ignoreRegions ?? [],
  )
  const diff = new PNG({ width: expected.width, height: expected.height, fill: true })
  const diffPixels = pixelmatch(
    expected.data,
    actual.data,
    diff.data,
    expected.width,
    expected.height,
    {
      threshold,
      ...(mask !== undefined ? { ignoreMask: mask } : {}),
    },
  )
  return { diffPixels, ignoredPixels, diffPng: PNG.sync.write(diff) }
}

/** Enumerate the metadata fields that must agree before a pixel comparison is meaningful. */
export function incompatibleMetadata(
  expected: VisualMetadata,
  actual: VisualMetadata,
): readonly string[] {
  const differences: string[] = []
  if (expected.name !== actual.name) differences.push('name')
  if (expected.image.width !== actual.image.width) differences.push('image.width')
  if (expected.image.height !== actual.image.height) differences.push('image.height')
  if (expected.captureProfile.fullPage !== actual.captureProfile.fullPage)
    differences.push('captureProfile.fullPage')
  if (expected.captureProfile.hash !== actual.captureProfile.hash)
    differences.push('captureProfile.hash')

  const fields: (keyof VisualEnvironment)[] = [
    'platform',
    'arch',
    'electronVersion',
    'userAgent',
    'viewport',
    'devicePixelRatio',
    'colorScheme',
    'locale',
    'fontFingerprint',
  ]
  for (const field of fields) {
    if (JSON.stringify(expected.environment[field]) !== JSON.stringify(actual.environment[field])) {
      differences.push(`environment.${field}`)
    }
  }
  return differences
}
