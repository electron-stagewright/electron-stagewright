/**
 * Unit tests for the streaming `.heapsnapshot` parser and diff engine.
 */

import { createWriteStream } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import v8 from 'node:v8'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import {
  HeapSnapshotParseError,
  diffHeapSnapshots,
  summarizeHeapSnapshot,
} from '../src/heap-snapshot.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function writeSnapshot(
  content: string | Buffer,
  name = 'snap.heapsnapshot',
): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-heap-parse-'))
  dirs.push(dir)
  const file = path.join(dir, name)
  await writeFile(file, content)
  return file
}

const NODE_TYPES_V8 = [
  'hidden',
  'array',
  'string',
  'object',
  'code',
  'closure',
  'regexp',
  'number',
  'native',
  'synthetic',
  'concatenated string',
  'sliced string',
  'symbol',
  'bigint',
  'object shape',
]

describe('summarizeHeapSnapshot', () => {
  it('parses 6-field V8 snapshots (Node 26 / V8 14) and filters noise types and pseudo-names', async () => {
    const snap = {
      snapshot: {
        meta: {
          node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
          node_types: [NODE_TYPES_V8],
        },
        node_count: 10,
        edge_count: 2,
      },
      // type indices: 0=hidden, 1=array, 2=string, 3=object, 5=closure, 6=regexp, 8=native
      nodes: [
        3,
        1,
        1,
        128,
        1,
        0, // object: MyWidget
        3,
        1,
        2,
        256,
        0,
        0, // object: MyWidget
        8,
        2,
        3,
        0,
        0,
        2, // native: HTMLDivElement, detachedness=2 -> Detached HTMLDivElement
        8,
        3,
        4,
        0,
        0,
        2, // native: already prefixed Detached HTMLSpanElement
        5,
        0,
        5,
        64,
        0,
        0, // closure with "" -> (closure)
        5,
        4,
        6,
        48,
        0,
        0, // named closure: onTick
        6,
        5,
        7,
        32,
        0,
        0, // regexp: /abc/
        3,
        6,
        8,
        999,
        0,
        0, // object: system / Context -> skipped
        3,
        7,
        9,
        888,
        0,
        0, // object: (compiled code) -> skipped
        1,
        8,
        10,
        512,
        0,
        0, // array -> skipped
        2,
        9,
        11,
        256,
        0,
        0, // string -> skipped
        0,
        10,
        12,
        100,
        0,
        0, // hidden -> skipped
      ],
      edges: [0, 0, 6, 1, 1, 12],
      trace_function_infos: [],
      trace_tree: [],
      samples: [],
      locations: [],
      strings: [
        '',
        'MyWidget',
        'HTMLDivElement',
        'Detached HTMLSpanElement',
        'onTick',
        '/abc/',
        'system / Context',
        '(compiled code)',
        'Array',
        'some text',
        'HiddenThing',
      ],
    }

    const file = await writeSnapshot(JSON.stringify(snap))
    const summary = await summarizeHeapSnapshot(file)

    expect(summary.totalNodes).toBe(12)
    expect(summary.constructors.get('MyWidget')).toEqual({ count: 2, selfSizeBytes: 384 })
    expect(summary.constructors.get('Detached HTMLDivElement')).toEqual({
      count: 1,
      selfSizeBytes: 0,
    })
    expect(summary.constructors.get('Detached HTMLSpanElement')).toEqual({
      count: 1,
      selfSizeBytes: 0,
    })
    expect(summary.constructors.get('(closure)')).toEqual({ count: 1, selfSizeBytes: 64 })
    expect(summary.constructors.get('onTick')).toEqual({ count: 1, selfSizeBytes: 48 })
    expect(summary.constructors.get('/abc/')).toEqual({ count: 1, selfSizeBytes: 32 })
    expect(summary.constructors.has('system / Context')).toBe(false)
    expect(summary.constructors.has('(compiled code)')).toBe(false)
    expect(summary.constructors.has('Array')).toBe(false)
    expect(summary.constructors.has('some text')).toBe(false)
    expect(summary.constructors.has('HiddenThing')).toBe(false)
  })

  it('parses 7-field older V8 snapshots (with trace_node_id)', async () => {
    const snap = {
      snapshot: {
        meta: {
          node_fields: [
            'type',
            'name',
            'id',
            'self_size',
            'edge_count',
            'trace_node_id',
            'detachedness',
          ],
          node_types: [NODE_TYPES_V8],
        },
        node_count: 1,
        edge_count: 0,
      },
      nodes: [3, 1, 10, 512, 0, 0, 2],
      edges: [],
      strings: ['', 'BrowserWindow'],
    }
    const file = await writeSnapshot(JSON.stringify(snap))
    const summary = await summarizeHeapSnapshot(file)
    expect(summary.constructors.get('Detached BrowserWindow')).toEqual({
      count: 1,
      selfSizeBytes: 512,
    })
  })

  it('handles non-standard section order where "nodes" appears before "snapshot"', async () => {
    const raw = `{"nodes":[3,1,1,120,0,0,3,1,2,80,0,0],"strings":["","EarlyClass"],"snapshot":{"meta":{"node_fields":["type","name","id","self_size","edge_count","detachedness"],"node_types":[${JSON.stringify(NODE_TYPES_V8)}]},"node_count":2,"edge_count":0},"edges":[]}`
    const file = await writeSnapshot(raw)
    const summary = await summarizeHeapSnapshot(file)
    expect(summary.constructors.get('EarlyClass')).toEqual({ count: 2, selfSizeBytes: 200 })
  })

  it('handles multi-byte UTF-8 characters and JSON escapes across tiny stream chunks', async () => {
    const ctorName = 'Ctor_"quote"_\\slash_🚀_日本語'
    const snap = {
      snapshot: {
        meta: {
          node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
          node_types: [NODE_TYPES_V8],
        },
      },
      nodes: [3, 1, 1, 64, 0, 0],
      edges: [],
      strings: ['', ctorName],
    }
    const file = await writeSnapshot(JSON.stringify(snap))
    // Force 7-byte read chunks so multi-byte UTF-8 and escape sequences split across boundaries.
    const summary = await summarizeHeapSnapshot(file, { highWaterMark: 7 })
    expect(summary.constructors.get(ctorName)).toEqual({ count: 1, selfSizeBytes: 64 })
  })

  it('round-trips a real v8.getHeapSnapshot() stream and detects retained class instances', async () => {
    class StagewrightTestLeakSentinel {
      readonly payload: string
      constructor(i: number) {
        this.payload = `sentinel-${i}`
      }
    }
    const retained: StagewrightTestLeakSentinel[] = []
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-v8-roundtrip-'))
    dirs.push(dir)
    const beforeFile = path.join(dir, 'before.heapsnapshot')
    const afterFile = path.join(dir, 'after.heapsnapshot')

    await pipeline(v8.getHeapSnapshot(), createWriteStream(beforeFile))
    for (let i = 0; i < 12; i += 1) {
      retained.push(new StagewrightTestLeakSentinel(i))
    }
    await pipeline(v8.getHeapSnapshot(), createWriteStream(afterFile))

    const before = await summarizeHeapSnapshot(beforeFile)
    const after = await summarizeHeapSnapshot(afterFile)
    const diff = diffHeapSnapshots(before, after, { minCountDelta: 8 })

    const hit = diff.candidates.find((c) => c.constructor === 'StagewrightTestLeakSentinel')
    expect(hit).toBeDefined()
    expect(hit?.countDelta).toBe(12)
    expect(hit?.sizeDeltaBytes).toBeGreaterThan(0)
    // Keep `retained` alive until after the second snapshot.
    expect(retained).toHaveLength(12)
  })

  it('throws HeapSnapshotParseError on malformed or truncated JSON', async () => {
    const truncated = await writeSnapshot(
      '{"snapshot":{"meta":{"node_fields":["type"]}},"nodes":[1,2',
    )
    await expect(summarizeHeapSnapshot(truncated)).rejects.toThrow(HeapSnapshotParseError)

    const badToken = await writeSnapshot('{"snapshot":{},"nodes":["not-a-number"],"strings":[]}')
    await expect(summarizeHeapSnapshot(badToken)).rejects.toThrow(HeapSnapshotParseError)

    const missingSections = await writeSnapshot(
      '{"snapshot":{"meta":{"node_fields":["type","name","id","self_size"],"node_types":[["object"]]}}}',
    )
    await expect(summarizeHeapSnapshot(missingSections)).rejects.toThrow(HeapSnapshotParseError)
  })

  it('rejects negative ints, unsafe integer overflow, OOB typeIdx/nameIdx, incomplete node records, duplicate sections, and out-of-order buffer overflow', async () => {
    const metaJson = JSON.stringify({
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'detachedness'],
        node_types: [NODE_TYPES_V8],
      },
    })

    // Negative integer in nodes.
    const negFile = await writeSnapshot(
      `{"snapshot":${metaJson},"nodes":[3,-1,1,64,0,0],"strings":[""]}`,
    )
    await expect(summarizeHeapSnapshot(negFile)).rejects.toThrow(HeapSnapshotParseError)

    // Overflow to non-safe integer / Infinity.
    const overflowFile = await writeSnapshot(
      `{"snapshot":${metaJson},"nodes":[3,0,1,${'9'.repeat(30)},0,0],"strings":[""]}`,
    )
    await expect(summarizeHeapSnapshot(overflowFile)).rejects.toThrow(HeapSnapshotParseError)

    // Out-of-bounds typeIdx.
    const oobTypeFile = await writeSnapshot(
      `{"snapshot":${metaJson},"nodes":[999,0,1,64,0,0],"strings":[""]}`,
    )
    await expect(summarizeHeapSnapshot(oobTypeFile)).rejects.toThrow(HeapSnapshotParseError)

    // Out-of-bounds nameIdx on closure must NOT fabricate "(closure)".
    const oobNameFile = await writeSnapshot(
      `{"snapshot":${metaJson},"nodes":[5,99,1,64,0,0],"strings":[""]}`,
    )
    await expect(summarizeHeapSnapshot(oobNameFile)).rejects.toThrow(HeapSnapshotParseError)

    // Incomplete node record when nodes closes with ].
    const incompleteFile = await writeSnapshot(
      `{"snapshot":${metaJson},"nodes":[3,0,1],"strings":[""]}`,
    )
    await expect(summarizeHeapSnapshot(incompleteFile)).rejects.toThrow(HeapSnapshotParseError)

    // Duplicate required sections ("nodes", "snapshot", "strings").
    const dupNodes = await writeSnapshot(
      `{"snapshot":${metaJson},"nodes":[3,1,1,64,0,0],"nodes":[3,1,2,64,0,0],"strings":["","A"]}`,
    )
    await expect(summarizeHeapSnapshot(dupNodes)).rejects.toThrow(HeapSnapshotParseError)

    const dupSnapshot = await writeSnapshot(
      `{"snapshot":${metaJson},"snapshot":${metaJson},"nodes":[],"strings":[""]}`,
    )
    await expect(summarizeHeapSnapshot(dupSnapshot)).rejects.toThrow(HeapSnapshotParseError)

    const dupStrings = await writeSnapshot(
      `{"snapshot":${metaJson},"nodes":[],"strings":[""],"strings":[""]}`,
    )
    await expect(summarizeHeapSnapshot(dupStrings)).rejects.toThrow(HeapSnapshotParseError)

    // Out-of-order caps: nodes before snapshot exceeding maxBufferedNodes, and strings before nodes exceeding maxPreNodesStringBytes.
    const oooNodes = await writeSnapshot(
      `{"nodes":[3,1,1,64,0,0,3,1,2,64,0,0],"snapshot":${metaJson},"strings":["","A"]}`,
    )
    await expect(summarizeHeapSnapshot(oooNodes, { maxBufferedNodes: 6 })).rejects.toThrow(
      HeapSnapshotParseError,
    )

    const oooStrings = await writeSnapshot(
      `{"strings":["","${'x'.repeat(200)}"],"snapshot":${metaJson},"nodes":[3,1,1,64,0,0]}`,
    )
    await expect(
      summarizeHeapSnapshot(oooStrings, { maxPreNodesStringBytes: 100 }),
    ).rejects.toThrow(HeapSnapshotParseError)
  })
})

describe('diffHeapSnapshots', () => {
  it('ranks by sizeDeltaBytes then countDelta, allows native 0-byte growth, and enforces maxCandidates', () => {
    const before = {
      totalNodes: 100,
      totalSelfSizeBytes: 10_000,
      constructors: new Map([
        ['BigLeak', { count: 2, selfSizeBytes: 200 }],
        ['SmallLeak', { count: 1, selfSizeBytes: 50 }],
        ['NativeZero', { count: 0, selfSizeBytes: 0 }],
        ['Noise', { count: 5, selfSizeBytes: 500 }],
        ['ShrinkingBytes', { count: 1, selfSizeBytes: 500 }],
      ]),
    }
    const after = {
      totalNodes: 140,
      totalSelfSizeBytes: 15_000,
      constructors: new Map([
        ['BigLeak', { count: 10, selfSizeBytes: 4_200 }],
        ['SmallLeak', { count: 20, selfSizeBytes: 250 }],
        ['NativeZero', { count: 10, selfSizeBytes: 0 }],
        ['Noise', { count: 7, selfSizeBytes: 700 }], // delta 2 < minCountDelta 6
        ['ShrinkingBytes', { count: 12, selfSizeBytes: 400 }], // negative sizeDelta -> skipped
      ]),
    }

    const diff = diffHeapSnapshots(before, after, { minCountDelta: 6, maxCandidates: 2 })
    expect(diff.totalSizeDeltaBytes).toBe(5_000)
    expect(diff.candidates).toEqual([
      {
        constructor: 'BigLeak',
        beforeCount: 2,
        afterCount: 10,
        countDelta: 8,
        beforeSizeBytes: 200,
        afterSizeBytes: 4_200,
        sizeDeltaBytes: 4_000,
      },
      {
        constructor: 'SmallLeak',
        beforeCount: 1,
        afterCount: 20,
        countDelta: 19,
        beforeSizeBytes: 50,
        afterSizeBytes: 250,
        sizeDeltaBytes: 200,
      },
    ])

    const all = diffHeapSnapshots(before, after, { minCountDelta: 6, maxCandidates: 15 })
    expect(all.candidates.map((c) => c.constructor)).toEqual(['BigLeak', 'SmallLeak', 'NativeZero'])
  })
})
