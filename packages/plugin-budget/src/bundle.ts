/**
 * Bundle-size measurement: bytes on disk for the files a budget names. Needs no Electron.
 *
 * @module
 */

import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'

import type { BundleEntryBudget } from './budget.js'
import type { BundleEntryMeasurement } from './run.js'

const STAT_CONCURRENCY = 32

async function gzipByteLength(file: string): Promise<number> {
  let bytes = 0
  const counter = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength
      callback()
    },
  })
  await pipeline(createReadStream(file), createGzip(), counter)
  return bytes
}

async function sumFileSizes(files: readonly string[]): Promise<number> {
  let total = 0
  for (let i = 0; i < files.length; i += STAT_CONCURRENCY) {
    const batch = files.slice(i, i + STAT_CONCURRENCY)
    const sizes = await Promise.all(batch.map(async (file) => (await stat(file)).size))
    for (const size of sizes) total += size
  }
  return total
}

async function listFiles(target: string): Promise<string[]> {
  const info = await stat(target)
  if (info.isFile()) return [target]
  if (!info.isDirectory()) return []
  const entries = await readdir(target, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
}

/**
 * Measure each entry under `root`. A missing path, or one with no matching file, is reported as
 * `unavailable` instead of zero bytes: an empty measurement must never read as "within budget".
 */
export async function measureBundle(
  root: string,
  entries: readonly BundleEntryBudget[],
): Promise<{ entries: BundleEntryMeasurement[] }> {
  const measured: BundleEntryMeasurement[] = []
  for (const entry of entries) {
    const target = path.resolve(root, entry.path)
    const gzip = entry.gzip === true
    const base = { id: entry.name ?? entry.path, path: target, gzip }
    let files: string[]
    try {
      files = await listFiles(target)
    } catch (error) {
      const unavailable =
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? `${target} does not exist`
          : `cannot read ${target}: ${error instanceof Error ? error.message : String(error)}`
      measured.push({ ...base, files: 0, bytes: 0, unavailable })
      continue
    }
    const extensions = entry.extensions
    const matching =
      extensions === undefined
        ? files
        : files.filter((file) => extensions.includes(path.extname(file)))
    if (matching.length === 0) {
      measured.push({ ...base, files: 0, bytes: 0, unavailable: `no file matched under ${target}` })
      continue
    }
    let bytes = 0
    if (gzip) {
      // Stream each file through libuv gzip instead of blocking the event loop with gzipSync.
      for (const file of matching) bytes += await gzipByteLength(file)
    } else {
      bytes = await sumFileSizes(matching)
    }
    measured.push({ ...base, files: matching.length, bytes })
  }
  return { entries: measured }
}
