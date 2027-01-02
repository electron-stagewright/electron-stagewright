/**
 * Pure-TypeScript streaming QuickTime `.mov` (Photo-JPEG `'jpeg'`) writer.
 *
 * Writes JPEG frames sequentially into a 64-bit `mdat` box on disk (O(1) RAM in frame bytes) and
 * appends a compact `moov` box on finalization with variable-frame-rate `stts` (1000 Hz timescale)
 * and a single contiguous `stsc`/`co64` chunk. Uses private `0o600` temp files with `O_NOFOLLOW`
 * and atomic `rename()` so a cancelled or failed recording never leaves a corrupt file at the
 * destination path.
 *
 * @module
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from 'node:fs/promises'
import path from 'node:path'

import { StagewrightError } from '../../errors/registry.js'
import { rethrowNodePermissionDenied } from '../../runtime/node-permission.js'
import { assertRootGranted, resolveWithinRoots } from '../app-root.js'

const TIMESCALE = 1_000
const FTYP_SIZE = 20
const MDAT_HEADER_SIZE = 16
const MDAT_DATA_OFFSET = FTYP_SIZE + MDAT_HEADER_SIZE
const MAX_UINT32 = 0xffff_ffff
const MAX_STTS_DELTA = 0x7fff_ffff
const HASH_CHUNK_BYTES = 64 * 1024

/** Dimensions parsed from a JPEG Start-Of-Frame marker. */
export interface FrameDimensions {
  readonly width: number
  readonly height: number
}

type JpegParseResult =
  | { readonly kind: 'ok'; readonly width: number; readonly height: number }
  | { readonly kind: 'no_sof' }
  | { readonly kind: 'corrupt' }

function parseJpegSizeInternal(buffer: Buffer): JpegParseResult {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return { kind: 'corrupt' }
  }
  let offset = 2
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) return { kind: 'corrupt' }
    // Skip optional 0xFF marker fill bytes.
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1
    if (offset >= buffer.length) return { kind: 'corrupt' }
    const marker = buffer[offset]
    if (marker === undefined) return { kind: 'corrupt' }
    offset += 1

    // Standalone markers without a length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (marker === 0xd9 || marker === 0xda) return { kind: 'no_sof' }

    if (offset + 2 > buffer.length) return { kind: 'corrupt' }
    const segmentLength = buffer.readUInt16BE(offset)
    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      return { kind: 'corrupt' }
    }

    // SOF0..SOF15 except DHT (0xC4), JPG (0xC8), and DAC (0xCC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (segmentLength < 7) return { kind: 'corrupt' }
      const height = buffer.readUInt16BE(offset + 3)
      const width = buffer.readUInt16BE(offset + 5)
      if (width <= 0 || height <= 0) return { kind: 'corrupt' }
      return { kind: 'ok', width, height }
    }

    offset += segmentLength
  }
  return { kind: 'no_sof' }
}

/**
 * Parse width and height from a JPEG buffer's SOF marker.
 * Returns `undefined` for non-JPEG, truncated, zero-dimension, or SOF-less buffers.
 */
export function parseJpegSize(buffer: Buffer): FrameDimensions | undefined {
  const parsed = parseJpegSizeInternal(buffer)
  return parsed.kind === 'ok' ? { width: parsed.width, height: parsed.height } : undefined
}

/**
 * Strict upper bound (in bytes) on the finalized `moov` box for `frameCount` frames.
 * Accounts for 64-bit v1 header variants and un-collapsed `stts` entries so `maxBytes`
 * is never exceeded on disk.
 */
export function estimateMoovBytes(frameCount: number): number {
  const count = Math.max(0, Math.trunc(frameCount))
  return 599 + 12 * count
}

function isEnoent(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { readonly code?: unknown }).code === 'ENOENT'
  )
}

function box(type: string, payload: Buffer): Buffer {
  const size = 8 + payload.length
  if (size > MAX_UINT32) {
    throw new StagewrightError(
      'INTERNAL_ERROR',
      `QuickTime ${type} box exceeded 32-bit size limit.`,
    )
  }
  const header = Buffer.alloc(8)
  header.writeUInt32BE(size, 0)
  header.write(type, 4, 4, 'ascii')
  return Buffer.concat([header, payload])
}

function fullBox(type: string, version: number, flags: number, payload: Buffer): Buffer {
  const vf = Buffer.alloc(4)
  vf.writeUInt32BE(((version & 0xff) << 24) | (flags & 0x00ff_ffff), 0)
  return box(type, Buffer.concat([vf, payload]))
}

function buildFtypBox(): Buffer {
  const payload = Buffer.alloc(12)
  payload.write('qt  ', 0, 4, 'ascii')
  payload.writeUInt32BE(0x0000_0200, 4)
  payload.write('qt  ', 8, 4, 'ascii')
  return box('ftyp', payload)
}

function buildMdatHeader(payloadBytes: number): Buffer {
  const header = Buffer.alloc(MDAT_HEADER_SIZE)
  header.writeUInt32BE(1, 0)
  header.write('mdat', 4, 4, 'ascii')
  header.writeBigUInt64BE(BigInt(MDAT_HEADER_SIZE) + BigInt(payloadBytes), 8)
  return header
}

function writeIdentityMatrix(buf: Buffer, offset: number): void {
  buf.writeUInt32BE(0x0001_0000, offset)
  buf.writeUInt32BE(0x0001_0000, offset + 16)
  buf.writeUInt32BE(0x4000_0000, offset + 32)
}

function buildMvhdBox(duration: number): Buffer {
  const v1 = duration > MAX_UINT32
  if (v1) {
    const p = Buffer.alloc(108)
    p.writeUInt32BE(TIMESCALE, 16)
    p.writeBigUInt64BE(BigInt(duration), 20)
    p.writeUInt32BE(0x0001_0000, 28) // rate 1.0
    p.writeUInt16BE(0x0100, 32) // volume 1.0
    writeIdentityMatrix(p, 44)
    p.writeUInt32BE(2, 104) // next_track_ID
    return fullBox('mvhd', 1, 0, p)
  }
  const p = Buffer.alloc(96)
  p.writeUInt32BE(TIMESCALE, 8)
  p.writeUInt32BE(duration, 12)
  p.writeUInt32BE(0x0001_0000, 16)
  p.writeUInt16BE(0x0100, 20)
  writeIdentityMatrix(p, 32)
  p.writeUInt32BE(2, 92)
  return fullBox('mvhd', 0, 0, p)
}

function buildTkhdBox(duration: number, width: number, height: number): Buffer {
  const v1 = duration > MAX_UINT32
  if (v1) {
    const p = Buffer.alloc(92)
    p.writeUInt32BE(1, 16) // track_ID
    p.writeBigUInt64BE(BigInt(duration), 24)
    writeIdentityMatrix(p, 48)
    p.writeUInt32BE((width << 16) >>> 0, 84)
    p.writeUInt32BE((height << 16) >>> 0, 88)
    return fullBox('tkhd', 1, 0x000003, p)
  }
  const p = Buffer.alloc(80)
  p.writeUInt32BE(1, 8)
  p.writeUInt32BE(duration, 16)
  writeIdentityMatrix(p, 36)
  p.writeUInt32BE((width << 16) >>> 0, 72)
  p.writeUInt32BE((height << 16) >>> 0, 76)
  return fullBox('tkhd', 0, 0x000003, p)
}

function buildMdhdBox(duration: number): Buffer {
  const v1 = duration > MAX_UINT32
  if (v1) {
    const p = Buffer.alloc(32)
    p.writeUInt32BE(TIMESCALE, 16)
    p.writeBigUInt64BE(BigInt(duration), 20)
    p.writeUInt16BE(0x55c4, 28) // 'und'
    return fullBox('mdhd', 1, 0, p)
  }
  const p = Buffer.alloc(20)
  p.writeUInt32BE(TIMESCALE, 8)
  p.writeUInt32BE(duration, 12)
  p.writeUInt16BE(0x55c4, 16)
  return fullBox('mdhd', 0, 0, p)
}

function buildHdlrBox(): Buffer {
  const name = Buffer.from('VideoHandler\0', 'ascii')
  const p = Buffer.alloc(20 + name.length)
  p.write('mhlr', 0, 4, 'ascii')
  p.write('vide', 4, 4, 'ascii')
  name.copy(p, 20)
  return fullBox('hdlr', 0, 0, p)
}

function buildVmhdBox(): Buffer {
  return fullBox('vmhd', 0, 0x000001, Buffer.alloc(8))
}

function buildDinfBox(): Buffer {
  const urlBox = fullBox('url ', 0, 0x000001, Buffer.alloc(0))
  const entryCount = Buffer.alloc(4)
  entryCount.writeUInt32BE(1, 0)
  const dref = fullBox('dref', 0, 0, Buffer.concat([entryCount, urlBox]))
  return box('dinf', dref)
}

function buildStsdBox(width: number, height: number): Buffer {
  const entry = Buffer.alloc(86)
  entry.writeUInt32BE(86, 0)
  entry.write('jpeg', 4, 4, 'ascii')
  entry.writeUInt16BE(1, 14) // data_reference_index
  entry.writeUInt32BE(0x0000_0200, 28) // spatial_quality (normal)
  entry.writeUInt16BE(width, 32)
  entry.writeUInt16BE(height, 34)
  entry.writeUInt32BE(0x0048_0000, 36) // 72 dpi horizontal
  entry.writeUInt32BE(0x0048_0000, 40) // 72 dpi vertical
  entry.writeUInt16BE(1, 48) // frame_count
  const codecName = 'Photo-JPEG'
  entry[50] = codecName.length
  entry.write(codecName, 51, codecName.length, 'ascii')
  entry.writeUInt16BE(0x0018, 82) // 24-bit color
  entry.writeUInt16BE(0xffff, 84) // color_table_id = -1

  const count = Buffer.alloc(4)
  count.writeUInt32BE(1, 0)
  return fullBox('stsd', 0, 0, Buffer.concat([count, entry]))
}

interface SttsRun {
  count: number
  readonly delta: number
}

function clampSampleDelta(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 1) return 1
  return Math.min(MAX_STTS_DELTA, Math.round(ms))
}

function computeSampleDurations(
  frames: readonly { readonly timestampMs: number }[],
  startedAtMs: number,
  endedAtMs: number,
): { readonly runs: readonly SttsRun[]; readonly totalDurationMs: number } {
  const durations: number[] = []
  const firstFrame = frames[0]
  if (firstFrame === undefined) return { runs: [], totalDurationMs: 0 }
  if (frames.length === 1) {
    const start = Math.min(startedAtMs, firstFrame.timestampMs)
    durations.push(clampSampleDelta(endedAtMs - start))
  } else {
    let prev = Math.min(startedAtMs, firstFrame.timestampMs)
    for (let i = 0; i < frames.length - 1; i++) {
      const nextFrame = frames[i + 1]
      if (nextFrame === undefined) continue
      const nextTs = nextFrame.timestampMs
      const delta = clampSampleDelta(nextTs - prev)
      durations.push(delta)
      prev = Math.max(prev + 1, nextTs)
    }
    durations.push(clampSampleDelta(endedAtMs - prev))
  }

  const runs: SttsRun[] = []
  let totalDurationMs = 0
  for (const delta of durations) {
    totalDurationMs += delta
    const last = runs[runs.length - 1]
    if (last !== undefined && last.delta === delta) {
      last.count += 1
    } else {
      runs.push({ count: 1, delta })
    }
  }
  return { runs, totalDurationMs }
}

function buildSttsBox(runs: readonly SttsRun[]): Buffer {
  const p = Buffer.alloc(4 + runs.length * 8)
  p.writeUInt32BE(runs.length, 0)
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]
    if (run === undefined) continue
    p.writeUInt32BE(run.count, 4 + i * 8)
    p.writeUInt32BE(run.delta, 8 + i * 8)
  }
  return fullBox('stts', 0, 0, p)
}

function buildStscBox(sampleCount: number): Buffer {
  const p = Buffer.alloc(16)
  p.writeUInt32BE(1, 0) // entry_count
  p.writeUInt32BE(1, 4) // first_chunk
  p.writeUInt32BE(sampleCount, 8) // samples_per_chunk
  p.writeUInt32BE(1, 12) // sample_description_index
  return fullBox('stsc', 0, 0, p)
}

function buildStszBox(frames: readonly { readonly size: number }[]): Buffer {
  const p = Buffer.alloc(8 + frames.length * 4)
  p.writeUInt32BE(0, 0) // variable sample_size
  p.writeUInt32BE(frames.length, 4)
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]
    if (frame !== undefined) p.writeUInt32BE(frame.size, 8 + i * 4)
  }
  return fullBox('stsz', 0, 0, p)
}

function buildCo64Box(chunkOffset: number): Buffer {
  const p = Buffer.alloc(12)
  p.writeUInt32BE(1, 0) // entry_count
  p.writeBigUInt64BE(BigInt(chunkOffset), 4)
  return fullBox('co64', 0, 0, p)
}

function buildMoovBox(opts: {
  readonly width: number
  readonly height: number
  readonly frames: readonly { readonly size: number; readonly timestampMs: number }[]
  readonly startedAtMs: number
  readonly endedAtMs: number
}): { readonly moov: Buffer; readonly totalDurationMs: number } {
  const { runs, totalDurationMs } = computeSampleDurations(
    opts.frames,
    opts.startedAtMs,
    opts.endedAtMs,
  )
  const stbl = box(
    'stbl',
    Buffer.concat([
      buildStsdBox(opts.width, opts.height),
      buildSttsBox(runs),
      buildStscBox(opts.frames.length),
      buildStszBox(opts.frames),
      buildCo64Box(MDAT_DATA_OFFSET),
    ]),
  )
  const minf = box('minf', Buffer.concat([buildVmhdBox(), buildDinfBox(), stbl]))
  const mdia = box('mdia', Buffer.concat([buildMdhdBox(totalDurationMs), buildHdlrBox(), minf]))
  const trak = box(
    'trak',
    Buffer.concat([buildTkhdBox(totalDurationMs, opts.width, opts.height), mdia]),
  )
  const moov = box('moov', Buffer.concat([buildMvhdBox(totalDurationMs), trak]))
  return { moov, totalDurationMs }
}

async function writeFull(fh: FileHandle, data: Buffer, position: number): Promise<void> {
  let offset = 0
  while (offset < data.length) {
    const { bytesWritten } = await fh.write(data, offset, data.length - offset, position + offset)
    if (bytesWritten <= 0) {
      throw new StagewrightError('INTERNAL_ERROR', 'Short write while writing video recording.')
    }
    offset += bytesWritten
  }
}

async function assertSafeFinalDestination(
  finalPath: string,
  allowedRoots: readonly string[] | undefined,
  explicitTarget: boolean,
): Promise<void> {
  if (explicitTarget && allowedRoots !== undefined) {
    const verified = resolveWithinRoots(allowedRoots, finalPath)
    if (verified === undefined) {
      for (const root of allowedRoots) assertRootGranted(root, finalPath)
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `Video recording destination escaped the configured confinement root: "${finalPath}".`,
        { path: finalPath },
      )
    }
  }
  try {
    const info = await lstat(finalPath)
    if (info.isSymbolicLink()) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `Video recording destination cannot overwrite a symbolic link: "${finalPath}".`,
        { path: finalPath },
      )
    }
    if (info.isDirectory()) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        `Video recording destination cannot be a directory: "${finalPath}".`,
        { path: finalPath },
      )
    }
  } catch (err) {
    if (err instanceof StagewrightError) throw err
    if (!isEnoent(err)) {
      rethrowNodePermissionDenied(err)
      throw err
    }
  }
}

/** Options for {@link MjpegMovWriter.create}. */
export interface MjpegMovWriterOptions {
  readonly finalPath: string
  readonly startedAtMs: number
  readonly maxBytes: number
  readonly allowedRoots?: readonly string[]
  readonly explicitTarget: boolean
}

/** Result of {@link MjpegMovWriter.appendFrame}. */
export type AppendFrameResult =
  | { readonly accepted: true }
  | {
      readonly accepted: false
      readonly reason: 'max_bytes' | 'frame_size_changed' | 'invalid_frame'
    }

/** Result of {@link MjpegMovWriter.finalize}. */
export type FinalizeMovResult =
  | {
      readonly finalized: true
      readonly path: string
      readonly bytes: number
      readonly frames: number
      readonly durationMs: number
      readonly width: number
      readonly height: number
      readonly contentSha256: string
      readonly capturedBytes?: Buffer
    }
  | {
      readonly finalized: false
      readonly bytes: 0
      readonly frames: 0
      readonly durationMs: 0
    }

interface RecordedFrameMeta {
  readonly size: number
  readonly timestampMs: number
}

/** Streaming QuickTime `.mov` (Photo-JPEG) writer backed by an open private temp file. */
export class MjpegMovWriter {
  public readonly finalPath: string
  readonly #tempPath: string
  readonly #startedAtMs: number
  readonly #maxBytes: number
  readonly #allowedRoots: readonly string[] | undefined
  readonly #explicitTarget: boolean
  readonly #frames: RecordedFrameMeta[] = []
  #fh: FileHandle | undefined
  #mdatPayloadBytes = 0
  #width: number | undefined
  #height: number | undefined
  #closed = false

  private constructor(
    fh: FileHandle,
    tempPath: string,
    finalPath: string,
    startedAtMs: number,
    maxBytes: number,
    allowedRoots: readonly string[] | undefined,
    explicitTarget: boolean,
  ) {
    this.#fh = fh
    this.#tempPath = tempPath
    this.finalPath = finalPath
    this.#startedAtMs = startedAtMs
    this.#maxBytes = maxBytes
    this.#allowedRoots = allowedRoots
    this.#explicitTarget = explicitTarget
  }

  /** Number of JPEG frames currently written to `mdat`. */
  get frameCount(): number {
    return this.#frames.length
  }

  /**
   * Create the parent directory (after explicit confinement validation), verify the destination is
   * neither a symlink nor a directory, and open a private (`0o600`, `O_NOFOLLOW`) sibling temp file.
   */
  static async create(opts: MjpegMovWriterOptions): Promise<MjpegMovWriter> {
    let parentDir = path.dirname(opts.finalPath)
    const leaf = path.basename(opts.finalPath)
    if (opts.explicitTarget && opts.allowedRoots !== undefined) {
      const confined = resolveWithinRoots(opts.allowedRoots, opts.finalPath)
      if (confined === undefined) {
        for (const root of opts.allowedRoots) assertRootGranted(root, opts.finalPath)
        throw new StagewrightError(
          'BAD_ARGUMENT',
          `Video recording destination must resolve within the configured confinement root: "${opts.finalPath}".`,
          { path: opts.finalPath },
        )
      }
      if (/[\\/]+$/.test(opts.finalPath) || leaf === '' || leaf === '.' || leaf === '..') {
        throw new StagewrightError(
          'BAD_ARGUMENT',
          `Video recording destination cannot be a directory: "${opts.finalPath}".`,
          { path: opts.finalPath },
        )
      }
      const confinedParent = resolveWithinRoots(opts.allowedRoots, parentDir)
      if (confinedParent === undefined) {
        for (const root of opts.allowedRoots) assertRootGranted(root, opts.finalPath)
        throw new StagewrightError(
          'BAD_ARGUMENT',
          `Video recording destination parent must resolve within the configured confinement root: "${opts.finalPath}".`,
          { path: opts.finalPath },
        )
      }
      parentDir = confinedParent
    }

    let canonicalParent: string
    try {
      await mkdir(parentDir, { recursive: true })
      canonicalParent = await realpath(parentDir)
    } catch (err) {
      rethrowNodePermissionDenied(err)
      throw err
    }

    const resolvedFinalPath = path.join(canonicalParent, leaf)
    await assertSafeFinalDestination(resolvedFinalPath, opts.allowedRoots, opts.explicitTarget)

    const tempPath = path.join(canonicalParent, `.stagewright-video-${randomUUID()}.mov.tmp`)
    const openFlags =
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0)
    let fh: FileHandle
    try {
      fh = await open(tempPath, openFlags, 0o600)
    } catch (err) {
      rethrowNodePermissionDenied(err)
      throw err
    }

    try {
      await writeFull(fh, Buffer.concat([buildFtypBox(), buildMdatHeader(0)]), 0)
    } catch (err) {
      await fh.close().catch(() => undefined)
      await unlink(tempPath).catch(() => undefined)
      rethrowNodePermissionDenied(err)
      throw err
    }

    return new MjpegMovWriter(
      fh,
      tempPath,
      resolvedFinalPath,
      opts.startedAtMs,
      opts.maxBytes,
      opts.allowedRoots,
      opts.explicitTarget,
    )
  }

  /** Append one JPEG frame to `mdat`, enforcing SOF dimension consistency and `maxBytes`. */
  async appendFrame(
    jpegBytes: Buffer,
    timestampMs: number,
    fallbackSize?: FrameDimensions,
  ): Promise<AppendFrameResult> {
    if (this.#closed || this.#fh === undefined) {
      return { accepted: false, reason: 'invalid_frame' }
    }
    if (jpegBytes.length === 0 || jpegBytes.length > MAX_UINT32) {
      return { accepted: false, reason: 'invalid_frame' }
    }

    const parsed = parseJpegSizeInternal(jpegBytes)
    let dims: FrameDimensions | undefined
    if (parsed.kind === 'ok') {
      dims = { width: parsed.width, height: parsed.height }
    } else if (
      parsed.kind === 'no_sof' &&
      fallbackSize !== undefined &&
      Number.isInteger(fallbackSize.width) &&
      Number.isInteger(fallbackSize.height) &&
      fallbackSize.width > 0 &&
      fallbackSize.height > 0 &&
      fallbackSize.width <= 0xffff &&
      fallbackSize.height <= 0xffff
    ) {
      dims = fallbackSize
    } else {
      return { accepted: false, reason: 'invalid_frame' }
    }

    if (this.#width !== undefined && (dims.width !== this.#width || dims.height !== this.#height)) {
      return { accepted: false, reason: 'frame_size_changed' }
    }

    const projectedBytes =
      MDAT_DATA_OFFSET +
      this.#mdatPayloadBytes +
      jpegBytes.length +
      estimateMoovBytes(this.#frames.length + 1)
    if (projectedBytes > this.#maxBytes) {
      return { accepted: false, reason: 'max_bytes' }
    }

    await writeFull(this.#fh, jpegBytes, MDAT_DATA_OFFSET + this.#mdatPayloadBytes)
    if (this.#width === undefined) {
      this.#width = dims.width
      this.#height = dims.height
    }
    this.#mdatPayloadBytes += jpegBytes.length
    this.#frames.push({ size: jpegBytes.length, timestampMs })
    return { accepted: true }
  }

  /**
   * Patch `mdat`, append `moov`, hash from the open fd, close the fd, re-verify the destination,
   * and atomically rename into place. Aborts and deletes the temp file when 0 frames were written.
   */
  async finalize(
    endedAtMs: number,
    opts: { readonly captureMaxBytes?: number } = {},
  ): Promise<FinalizeMovResult> {
    if (
      this.#closed ||
      this.#fh === undefined ||
      this.#frames.length === 0 ||
      this.#width === undefined ||
      this.#height === undefined
    ) {
      await this.abort()
      return { finalized: false, bytes: 0, frames: 0, durationMs: 0 }
    }
    const fh = this.#fh
    const width = this.#width
    const height = this.#height

    try {
      const { moov, totalDurationMs } = buildMoovBox({
        width,
        height,
        frames: this.#frames,
        startedAtMs: this.#startedAtMs,
        endedAtMs,
      })

      const mdatSizeBuf = Buffer.alloc(8)
      mdatSizeBuf.writeBigUInt64BE(BigInt(MDAT_HEADER_SIZE) + BigInt(this.#mdatPayloadBytes), 0)
      await writeFull(fh, mdatSizeBuf, FTYP_SIZE + 8)
      await writeFull(fh, moov, MDAT_DATA_OFFSET + this.#mdatPayloadBytes)

      const totalBytes = MDAT_DATA_OFFSET + this.#mdatPayloadBytes + moov.length
      const captureBytes = opts.captureMaxBytes !== undefined && totalBytes <= opts.captureMaxBytes
      const hash = createHash('sha256')
      const capturedChunks: Buffer[] | undefined = captureBytes ? [] : undefined
      const readBuf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, totalBytes))
      let readOffset = 0
      while (readOffset < totalBytes) {
        const toRead = Math.min(readBuf.length, totalBytes - readOffset)
        const { bytesRead } = await fh.read(readBuf, 0, toRead, readOffset)
        if (bytesRead <= 0) {
          throw new StagewrightError('INTERNAL_ERROR', 'Unexpected EOF while hashing video file.')
        }
        const slice = readBuf.subarray(0, bytesRead)
        hash.update(slice)
        if (capturedChunks !== undefined) capturedChunks.push(Buffer.from(slice))
        readOffset += bytesRead
      }
      const contentSha256 = hash.digest('hex')
      const capturedBytes =
        capturedChunks !== undefined ? Buffer.concat(capturedChunks, totalBytes) : undefined

      // Close fd before rename (required on Windows to avoid EBUSY).
      this.#fh = undefined
      this.#closed = true
      await fh.close()

      await assertSafeFinalDestination(this.finalPath, this.#allowedRoots, this.#explicitTarget)
      await rename(this.#tempPath, this.finalPath)

      return {
        finalized: true,
        path: this.finalPath,
        bytes: totalBytes,
        frames: this.#frames.length,
        durationMs: totalDurationMs,
        width,
        height,
        contentSha256,
        ...(capturedBytes !== undefined ? { capturedBytes } : {}),
      }
    } catch (err) {
      await this.abort()
      if (err instanceof StagewrightError) throw err
      rethrowNodePermissionDenied(err)
      throw err
    }
  }

  /** Close the file handle and unlink the temp file. Idempotent. */
  async abort(): Promise<void> {
    this.#closed = true
    const fh = this.#fh
    this.#fh = undefined
    if (fh !== undefined) await fh.close().catch(() => undefined)
    await unlink(this.#tempPath).catch(() => undefined)
  }
}
