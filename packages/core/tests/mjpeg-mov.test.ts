/**
 * Unit tests for the pure-TypeScript QuickTime `.mov` Photo-JPEG writer (`mjpeg-mov.ts`).
 */

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import { MjpegMovWriter, estimateMoovBytes, parseJpegSize } from '../src/tools/observe/mjpeg-mov.js'

const createdDirs: string[] = []

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-mjpeg-mov-'))
  createdDirs.push(dir)
  return dir
}

/** Build a minimal valid JPEG byte sequence carrying an SOF0 frame header of width x height. */
function makeMinimalJpeg(width: number, height: number, extraPayloadBytes = 0): Buffer {
  const header = Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0, // SOF0
    0x00,
    0x0b, // length = 11
    0x08, // precision = 8
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01, // 1 component
    0x01,
    0x11,
    0x00,
    0xff,
    0xda, // SOS
    0x00,
    0x08, // SOS length
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00,
  ])
  const body = extraPayloadBytes > 0 ? Buffer.alloc(extraPayloadBytes, 0x42) : Buffer.alloc(0)
  const eoi = Buffer.from([0xff, 0xd9])
  return Buffer.concat([header, body, eoi])
}

interface BoxView {
  readonly type: string
  readonly start: number
  readonly headerSize: number
  readonly size: number
  readonly payload: Buffer
}

function parseBoxes(buf: Buffer, start = 0, end = buf.length): BoxView[] {
  const boxes: BoxView[] = []
  let offset = start
  while (offset + 8 <= end) {
    const size32 = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    let size = size32
    let headerSize = 8
    if (size32 === 1) {
      size = Number(buf.readBigUInt64BE(offset + 8))
      headerSize = 16
    } else if (size32 === 0) {
      size = end - offset
    }
    boxes.push({
      type,
      start: offset,
      headerSize,
      size,
      payload: buf.subarray(offset + headerSize, offset + size),
    })
    offset += size
  }
  return boxes
}

function findBox(buf: Buffer, targetType: string): BoxView | undefined {
  for (const box of parseBoxes(buf)) {
    if (box.type === targetType) return box
    if (['moov', 'trak', 'mdia', 'minf', 'dinf', 'stbl'].includes(box.type)) {
      const nested = findBox(box.payload, targetType)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

function requireBox(buf: Buffer, targetType: string): BoxView {
  const found = findBox(buf, targetType)
  if (found === undefined) throw new Error(`Expected QuickTime box "${targetType}"`)
  return found
}

describe('parseJpegSize', () => {
  it('reads width and height from a valid SOF0 JPEG', () => {
    expect(parseJpegSize(makeMinimalJpeg(640, 360))).toEqual({ width: 640, height: 360 })
  })

  it('returns undefined for corrupt, truncated, or zero-dimension SOF buffers', () => {
    expect(parseJpegSize(Buffer.alloc(0))).toBeUndefined()
    expect(parseJpegSize(Buffer.from('not-a-jpeg'))).toBeUndefined()
    // Truncated segment length (< 2)
    expect(parseJpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0x00]))).toBeUndefined()
    // SOF0 with 0 width
    expect(parseJpegSize(makeMinimalJpeg(0, 100))).toBeUndefined()
    // SOF0 with 0 height
    expect(parseJpegSize(makeMinimalJpeg(100, 0))).toBeUndefined()
    // Truncated SOF0
    expect(parseJpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08]))).toBeUndefined()
  })
})

describe('MjpegMovWriter', () => {
  it('writes valid QuickTime boxes (ftyp/mdat/moov/stsd/stts/stsc/stsz/co64) with exact VFR timing and 0o600 permissions', async () => {
    const dir = await makeTempDir()
    const outPath = path.join(dir, 'vfr.mov')
    const writer = await MjpegMovWriter.create({
      finalPath: outPath,
      startedAtMs: 1_000,
      maxBytes: 1024 * 1024,
      explicitTarget: false,
    })

    const f1 = makeMinimalJpeg(320, 240, 16)
    const f2 = makeMinimalJpeg(320, 240, 24)
    const f3 = makeMinimalJpeg(320, 240, 32)
    expect(await writer.appendFrame(f1, 1_000)).toEqual({ accepted: true })
    expect(await writer.appendFrame(f2, 1_120)).toEqual({ accepted: true })
    expect(await writer.appendFrame(f3, 1_450)).toEqual({ accepted: true })

    const res = await writer.finalize(2_000, { captureMaxBytes: 1024 * 1024 })
    expect(res.finalized).toBe(true)
    if (!res.finalized) throw new Error('expected finalized')

    const bytes = await readFile(res.path)
    expect(bytes.length).toBe(res.bytes)
    expect(res.capturedBytes).toEqual(bytes)
    expect(res.frames).toBe(3)
    expect(res.width).toBe(320)
    expect(res.height).toBe(240)
    expect(res.durationMs).toBe(1_000)
    expect(res.contentSha256).toBe(createHash('sha256').update(bytes).digest('hex'))

    if (process.platform !== 'win32') {
      const info = await stat(res.path)
      expect(info.mode & 0o777).toBe(0o600)
    }

    const topBoxes = parseBoxes(bytes)
    expect(topBoxes.map((b) => b.type)).toEqual(['ftyp', 'mdat', 'moov'])
    const [ftypBox, mdatBox, moovBox] = topBoxes
    if (ftypBox === undefined || mdatBox === undefined || moovBox === undefined) {
      throw new Error('Expected ftyp, mdat, and moov boxes')
    }
    expect(ftypBox.payload.subarray(0, 4).toString('ascii')).toBe('qt  ')
    expect(mdatBox.headerSize).toBe(16)
    expect(mdatBox.payload.length).toBe(f1.length + f2.length + f3.length)
    expect(moovBox.size).toBeLessThanOrEqual(estimateMoovBytes(3))

    // Verify mvhd / tkhd / mdhd durations strictly equal sum(stts) = 1000
    const mvhd = requireBox(bytes, 'mvhd')
    const tkhd = requireBox(bytes, 'tkhd')
    const mdhd = requireBox(bytes, 'mdhd')
    const stsd = requireBox(bytes, 'stsd')
    const stts = requireBox(bytes, 'stts')
    const stsc = requireBox(bytes, 'stsc')
    const stsz = requireBox(bytes, 'stsz')
    const co64 = requireBox(bytes, 'co64')

    expect(mvhd.payload.readUInt32BE(12)).toBe(1_000) // timescale
    expect(mvhd.payload.readUInt32BE(16)).toBe(1_000) // duration
    expect(tkhd.payload.readUInt32BE(20)).toBe(1_000) // duration
    expect(mdhd.payload.readUInt32BE(12)).toBe(1_000) // timescale
    expect(mdhd.payload.readUInt32BE(16)).toBe(1_000) // duration

    // stsd contains Photo-JPEG 'jpeg' entry with 320x240
    expect(stsd.payload.subarray(12, 16).toString('ascii')).toBe('jpeg')
    expect(stsd.payload.readUInt16BE(8 + 32)).toBe(320)
    expect(stsd.payload.readUInt16BE(8 + 34)).toBe(240)

    // stts sum === 1000
    const sttsCount = stts.payload.readUInt32BE(4)
    let sttsSum = 0
    for (let i = 0; i < sttsCount; i++) {
      const sampleCount = stts.payload.readUInt32BE(8 + i * 8)
      const sampleDelta = stts.payload.readUInt32BE(12 + i * 8)
      expect(sampleDelta).toBeGreaterThanOrEqual(1)
      sttsSum += sampleCount * sampleDelta
    }
    expect(sttsSum).toBe(1_000)

    // Single contiguous chunk in stsc + co64 pointing right at mdat payload start
    expect(stsc.payload.readUInt32BE(4)).toBe(1)
    expect(stsc.payload.readUInt32BE(8)).toBe(1)
    expect(stsc.payload.readUInt32BE(12)).toBe(3)
    expect(stsc.payload.readUInt32BE(16)).toBe(1)
    expect(co64.payload.readUInt32BE(4)).toBe(1)
    expect(co64.payload.readBigUInt64BE(8)).toBe(BigInt(mdatBox.start + 16))

    // stsz matches exact frame byte lengths
    expect(stsz.payload.readUInt32BE(8)).toBe(3)
    expect(stsz.payload.readUInt32BE(12)).toBe(f1.length)
    expect(stsz.payload.readUInt32BE(16)).toBe(f2.length)
    expect(stsz.payload.readUInt32BE(20)).toBe(f3.length)
  })

  it('preserves full wall-clock duration for a single static frame', async () => {
    const dir = await makeTempDir()
    const writer = await MjpegMovWriter.create({
      finalPath: path.join(dir, 'static.mov'),
      startedAtMs: 5_000,
      maxBytes: 1024 * 1024,
      explicitTarget: false,
    })
    expect(await writer.appendFrame(makeMinimalJpeg(400, 300), 5_040)).toEqual({ accepted: true })
    const res = await writer.finalize(8_500)
    expect(res.finalized).toBe(true)
    if (!res.finalized) throw new Error('expected finalized')
    expect(res.durationMs).toBe(3_500)
    expect(res.frames).toBe(1)
  })

  it('detects mid-recording resize and rejects the mismatched frame cleanly', async () => {
    const dir = await makeTempDir()
    const writer = await MjpegMovWriter.create({
      finalPath: path.join(dir, 'resize.mov'),
      startedAtMs: 1_000,
      maxBytes: 1024 * 1024,
      explicitTarget: false,
    })
    expect(await writer.appendFrame(makeMinimalJpeg(320, 240), 1_000)).toEqual({ accepted: true })
    expect(await writer.appendFrame(makeMinimalJpeg(640, 480), 1_200)).toEqual({
      accepted: false,
      reason: 'frame_size_changed',
    })
    const res = await writer.finalize(1_300)
    expect(res.finalized).toBe(true)
    if (!res.finalized) throw new Error('expected finalized')
    expect(res.frames).toBe(1)
    expect(res.width).toBe(320)
    expect(res.height).toBe(240)
  })

  it('enforces maxBytes before overflow and computes content_sha256 even when exceeding captureMaxBytes', async () => {
    const dir = await makeTempDir()
    const f = makeMinimalJpeg(200, 150, 200)
    const maxBytes = 36 + f.length * 2 + estimateMoovBytes(2)
    const writer = await MjpegMovWriter.create({
      finalPath: path.join(dir, 'capped.mov'),
      startedAtMs: 0,
      maxBytes,
      explicitTarget: false,
    })
    expect(await writer.appendFrame(f, 0)).toEqual({ accepted: true })
    expect(await writer.appendFrame(f, 100)).toEqual({ accepted: true })
    expect(await writer.appendFrame(f, 200)).toEqual({ accepted: false, reason: 'max_bytes' })

    const res = await writer.finalize(300, { captureMaxBytes: 64 })
    expect(res.finalized).toBe(true)
    if (!res.finalized) throw new Error('expected finalized')
    expect(res.bytes).toBeLessThanOrEqual(maxBytes)
    expect(res.capturedBytes).toBeUndefined()
    const diskBytes = await readFile(res.path)
    expect(res.contentSha256).toBe(createHash('sha256').update(diskBytes).digest('hex'))
  })

  it('aborts and unlinks temp file on zero-frame finalize and rejects corrupt frames', async () => {
    const dir = await makeTempDir()
    const outPath = path.join(dir, 'empty.mov')
    const writer = await MjpegMovWriter.create({
      finalPath: outPath,
      startedAtMs: 1_000,
      maxBytes: 1024 * 1024,
      explicitTarget: false,
    })
    expect(await writer.appendFrame(Buffer.from('corrupt-bytes'), 1_050)).toEqual({
      accepted: false,
      reason: 'invalid_frame',
    })
    const res = await writer.finalize(1_100)
    expect(res.finalized).toBe(false)
    await expect(stat(outPath)).rejects.toThrow()
  })

  it('refuses symlinked final destinations', async () => {
    if (process.platform === 'win32') return
    const dir = await makeTempDir()
    const realTarget = path.join(dir, 'real.mov')
    const linkTarget = path.join(dir, 'link.mov')
    await symlink(realTarget, linkTarget)
    await expect(
      MjpegMovWriter.create({
        finalPath: linkTarget,
        startedAtMs: 1_000,
        maxBytes: 1024 * 1024,
        explicitTarget: false,
      }),
    ).rejects.toMatchObject({ code: 'BAD_ARGUMENT' })
  })

  it('switches mvhd/tkhd/mdhd to 64-bit v1 headers when duration exceeds 32-bit uint max', async () => {
    const dir = await makeTempDir()
    const writer = await MjpegMovWriter.create({
      finalPath: path.join(dir, 'long-duration.mov'),
      startedAtMs: 0,
      maxBytes: 1024 * 1024,
      explicitTarget: false,
    })
    const f = makeMinimalJpeg(160, 120, 8)
    // 3 samples spaced by 2,000,000,000 ms each -> total duration 6,000,000,000 ms (> 0xffffffff)
    expect(await writer.appendFrame(f, 0)).toEqual({ accepted: true })
    expect(await writer.appendFrame(f, 2_000_000_000)).toEqual({ accepted: true })
    expect(await writer.appendFrame(f, 4_000_000_000)).toEqual({ accepted: true })
    const res = await writer.finalize(6_000_000_000)
    expect(res.finalized).toBe(true)
    if (!res.finalized) throw new Error('expected finalized')
    expect(res.durationMs).toBe(6_000_000_000)
    const bytes = await readFile(res.path)
    const mvhd = requireBox(bytes, 'mvhd')
    const tkhd = requireBox(bytes, 'tkhd')
    const mdhd = requireBox(bytes, 'mdhd')
    expect(mvhd.payload[0]).toBe(1) // version 1
    expect(tkhd.payload[0]).toBe(1)
    expect(mdhd.payload[0]).toBe(1)
    expect(mvhd.payload.readBigUInt64BE(24)).toBe(6_000_000_000n)
    expect(tkhd.payload.readBigUInt64BE(28)).toBe(6_000_000_000n)
    expect(mdhd.payload.readBigUInt64BE(24)).toBe(6_000_000_000n)
    expect(requireBox(bytes, 'moov').size).toBeLessThanOrEqual(estimateMoovBytes(3))
  })
})
