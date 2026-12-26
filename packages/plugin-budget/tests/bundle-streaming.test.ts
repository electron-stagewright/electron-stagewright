import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import { measureBundle } from '../src/bundle.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('measureBundle streaming gzip and batched stat', () => {
  it('matches gzipSync byte length and sums >32 files across batches', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sw-bundle-stream-'))
    tempDirs.push(root)
    const dir = path.join(root, 'assets')
    await mkdir(dir, { recursive: true })

    let expectedRaw = 0
    let expectedGzip = 0
    for (let i = 0; i < 40; i += 1) {
      const payload = Buffer.from(`chunk-${i}-${'stagewright'.repeat(20 + i)}`)
      await writeFile(path.join(dir, `f-${String(i).padStart(2, '0')}.js`), payload)
      expectedRaw += payload.byteLength
      expectedGzip += gzipSync(payload).byteLength
    }

    const res = await measureBundle(root, [
      { name: 'raw', path: 'assets', maxKb: 1024 },
      { name: 'gz', path: 'assets', gzip: true, maxKb: 1024 },
    ])
    expect(res.entries[0]?.files).toBe(40)
    expect(res.entries[0]?.bytes).toBe(expectedRaw)
    expect(res.entries[1]?.files).toBe(40)
    expect(res.entries[1]?.bytes).toBe(expectedGzip)
  })
})
