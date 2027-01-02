/**
 * Zero-dependency streaming `.heapsnapshot` parser and constructor-delta diff engine.
 *
 * Streams the V8 heap-snapshot JSON file as UTF-8 chunks, skipping the huge `edges`, `samples`,
 * `locations`, and `trace_*` sections in constant memory and retaining only the strings referenced
 * by aggregated node buckets when `strings` appears after `nodes` (standard V8 layout).
 *
 * @module
 */

import { createReadStream } from 'node:fs'

/** Raised when a `.heapsnapshot` file is truncated, malformed, or missing required sections. */
export class HeapSnapshotParseError extends Error {
  public override readonly name = 'HeapSnapshotParseError'
}

/** Per-constructor aggregate count and V8 self-size in one heap snapshot. */
export interface HeapConstructorSummary {
  readonly count: number
  readonly selfSizeBytes: number
}

/** Summary of one parsed V8 heap snapshot. */
export interface HeapSnapshotSummary {
  readonly totalNodes: number
  readonly totalSelfSizeBytes: number
  readonly constructors: ReadonlyMap<string, HeapConstructorSummary>
}

/** One retained-constructor growth candidate between two heap snapshots. */
export interface HeapLeakCandidate {
  readonly constructor: string
  readonly beforeCount: number
  readonly afterCount: number
  readonly countDelta: number
  readonly beforeSizeBytes: number
  readonly afterSizeBytes: number
  readonly sizeDeltaBytes: number
}

/** Options for {@link diffHeapSnapshots}. */
export interface DiffHeapSnapshotsOptions {
  readonly minCountDelta: number
  readonly maxCandidates?: number
}

/** Diff summary between baseline and post-action heap snapshots. */
export interface HeapDiffSummary {
  readonly beforeTotalNodes: number
  readonly afterTotalNodes: number
  readonly beforeTotalSizeBytes: number
  readonly afterTotalSizeBytes: number
  readonly totalSizeDeltaBytes: number
  readonly candidates: readonly HeapLeakCandidate[]
}

/** Options for {@link summarizeHeapSnapshot}. */
export interface SummarizeHeapSnapshotOptions {
  /** Stream chunk size in bytes (primarily for testing chunk-boundary handling). */
  readonly highWaterMark?: number
  /** Cap on buffered integers when `"nodes"` appears before `"snapshot"` (default 2,000,000). */
  readonly maxBufferedNodes?: number
  /** Cap on retained UTF-8 string bytes when `"strings"` appears before `"nodes"` (default 16 MiB). */
  readonly maxPreNodesStringBytes?: number
}

const INCLUDED_NODE_TYPES = new Set(['object', 'native', 'closure', 'regexp'])
const MAX_SNAPSHOT_HEADER_CHARS = 1_048_576
const MAX_BUFFERED_NODES = 2_000_000
const MAX_PRE_NODES_STRING_BYTES = 16 * 1024 * 1024
const MAX_RETAINED_STRING_CHARS = 1_048_576
/** V8 HeapGraphNode detachedness value `kDetached` (`0` = unknown, `1` = attached, `2` = detached). */
const V8_DETACHED = 2

interface SnapshotMeta {
  readonly fieldCount: number
  readonly typeIndex: number
  readonly nameIndex: number
  readonly selfSizeIndex: number
  readonly detachednessIndex: number
  readonly nodeTypes: readonly string[]
}

interface RawBucket {
  readonly nameIndex: number
  readonly isClosure: boolean
  readonly isDetached: boolean
  count: number
  selfSizeBytes: number
}

type State =
  | 'TOP_BEFORE_OPEN'
  | 'TOP_EXPECT_KEY_OR_END'
  | 'TOP_EXPECT_KEY'
  | 'TOP_KEY'
  | 'TOP_EXPECT_COLON'
  | 'TOP_AFTER_VALUE'
  | 'TOP_DONE'
  | 'CAPTURE_BEFORE_OPEN'
  | 'CAPTURE_OBJECT'
  | 'NODES_BEFORE_OPEN'
  | 'NODES_EXPECT_INT_OR_END'
  | 'NODES_EXPECT_INT'
  | 'NODES_IN_INT'
  | 'NODES_EXPECT_COMMA_OR_END'
  | 'STRINGS_BEFORE_OPEN'
  | 'STRINGS_EXPECT_ITEM_OR_END'
  | 'STRINGS_EXPECT_ITEM'
  | 'STRINGS_IN_STRING'
  | 'STRINGS_EXPECT_COMMA_OR_END'
  | 'SKIP_VALUE_START'
  | 'SKIP_COMPOUND'
  | 'SKIP_STRING'
  | 'SKIP_PRIMITIVE'

function isWs(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09
}

function parseSnapshotMeta(rawJson: string): SnapshotMeta {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    throw new HeapSnapshotParseError(
      `Invalid "snapshot" JSON section: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new HeapSnapshotParseError('"snapshot" section must be a JSON object.')
  }
  const meta = (parsed as { meta?: unknown }).meta
  if (typeof meta !== 'object' || meta === null) {
    throw new HeapSnapshotParseError('"snapshot.meta" is missing or invalid.')
  }
  const nodeFields = (meta as { node_fields?: unknown }).node_fields
  const nodeTypesOuter = (meta as { node_types?: unknown }).node_types
  if (!Array.isArray(nodeFields) || !nodeFields.every((f) => typeof f === 'string')) {
    throw new HeapSnapshotParseError('"snapshot.meta.node_fields" must be an array of strings.')
  }
  if (
    !Array.isArray(nodeTypesOuter) ||
    !Array.isArray(nodeTypesOuter[0]) ||
    !(nodeTypesOuter[0] as unknown[]).every((t) => typeof t === 'string')
  ) {
    throw new HeapSnapshotParseError('"snapshot.meta.node_types[0]" must be an array of strings.')
  }
  const fields = nodeFields as string[]
  const typeIndex = fields.indexOf('type')
  const nameIndex = fields.indexOf('name')
  const selfSizeIndex = fields.indexOf('self_size')
  const detachednessIndex = fields.indexOf('detachedness')
  if (typeIndex < 0 || nameIndex < 0 || selfSizeIndex < 0) {
    throw new HeapSnapshotParseError(
      '"snapshot.meta.node_fields" must include type, name, and self_size.',
    )
  }
  return {
    fieldCount: fields.length,
    typeIndex,
    nameIndex,
    selfSizeIndex,
    detachednessIndex,
    nodeTypes: nodeTypesOuter[0] as string[],
  }
}

function normalizeConstructorName(
  rawName: string,
  isClosure: boolean,
  isDetached: boolean,
): string | undefined {
  let name: string
  if (isClosure && rawName === '') {
    name = '(closure)'
  } else {
    if (rawName === '' || rawName.startsWith('system / ') || rawName.startsWith('(')) {
      return undefined
    }
    name = rawName
  }
  if (isDetached && !name.startsWith('Detached ')) {
    return `Detached ${name}`
  }
  return name
}

/**
 * Stream and summarize a V8 `.heapsnapshot` file into per-constructor counts and self-sizes.
 */
export async function summarizeHeapSnapshot(
  filePath: string,
  opts: SummarizeHeapSnapshotOptions = {},
): Promise<HeapSnapshotSummary> {
  let state: State = 'TOP_BEFORE_OPEN'
  let currentKey = ''
  let keyLiteral = ''
  let keyEscape = false

  let captureChunks: string[] = []
  let captureChars = 0
  let captureDepth = 0
  let captureInString = false
  let captureEscape = false

  let skipDepth = 0
  let skipInString = false
  let skipEscape = false

  const maxBufferedNodes = opts.maxBufferedNodes ?? MAX_BUFFERED_NODES
  const maxPreNodesStringBytes = opts.maxPreNodesStringBytes ?? MAX_PRE_NODES_STRING_BYTES

  let snapshotSeen = false
  let snapshotMeta: SnapshotMeta | undefined
  let nodesSeen = false
  let nodesDone = false
  let stringsSeen = false
  let stringsDone = false

  // Node streaming state.
  let nodeInt = 0
  let fieldPos = 0
  let currentFields: number[] = []
  let bufferedNodes: number[] | undefined
  let totalNodes = 0
  let totalSelfSizeBytes = 0

  const buckets = new Map<string, RawBucket>()
  const neededStringIndices = new Set<number>()

  // String table streaming state.
  let stringIndex = 0
  let keepCurrentString = false
  let retainingAllPreNodes = false
  let preNodesStringBytes = 0
  let stringLiteral = ''
  let stringEscape = false
  const strings = new Map<number, string>()

  const recordNode = (
    meta: SnapshotMeta,
    typeIdx: number,
    nameIdx: number,
    selfSize: number,
    detachedness: number,
  ): void => {
    if (typeIdx < 0 || typeIdx >= meta.nodeTypes.length) {
      throw new HeapSnapshotParseError(`Node type index ${typeIdx} is out of bounds.`)
    }
    totalNodes += 1
    totalSelfSizeBytes += selfSize
    const typeName = meta.nodeTypes[typeIdx]
    if (typeName === undefined || !INCLUDED_NODE_TYPES.has(typeName)) return
    const isClosure = typeName === 'closure'
    const isDetached = detachedness === V8_DETACHED
    const bucketKey = `${nameIdx}:${isClosure ? 1 : 0}:${isDetached ? 1 : 0}`
    let bucket = buckets.get(bucketKey)
    if (bucket === undefined) {
      bucket = { nameIndex: nameIdx, isClosure, isDetached, count: 0, selfSizeBytes: 0 }
      buckets.set(bucketKey, bucket)
      neededStringIndices.add(nameIdx)
    }
    bucket.count += 1
    bucket.selfSizeBytes += selfSize
  }

  const flushBufferedNodes = (meta: SnapshotMeta): void => {
    if (bufferedNodes === undefined) return
    if (bufferedNodes.length % meta.fieldCount !== 0) {
      throw new HeapSnapshotParseError(
        `"nodes" length (${bufferedNodes.length}) is not a multiple of node_fields (${meta.fieldCount}).`,
      )
    }
    for (let offset = 0; offset < bufferedNodes.length; offset += meta.fieldCount) {
      recordNode(
        meta,
        bufferedNodes[offset + meta.typeIndex] ?? 0,
        bufferedNodes[offset + meta.nameIndex] ?? 0,
        bufferedNodes[offset + meta.selfSizeIndex] ?? 0,
        meta.detachednessIndex >= 0 ? (bufferedNodes[offset + meta.detachednessIndex] ?? 0) : 0,
      )
    }
    bufferedNodes = undefined
  }

  const emitNodeInt = (value: number): void => {
    if (snapshotMeta === undefined) {
      bufferedNodes ??= []
      if (bufferedNodes.length >= maxBufferedNodes) {
        throw new HeapSnapshotParseError(
          `"nodes" appeared before "snapshot" and exceeded maxBufferedNodes (${maxBufferedNodes}).`,
        )
      }
      bufferedNodes.push(value)
      return
    }
    currentFields[fieldPos] = value
    fieldPos += 1
    if (fieldPos === snapshotMeta.fieldCount) {
      recordNode(
        snapshotMeta,
        currentFields[snapshotMeta.typeIndex] ?? 0,
        currentFields[snapshotMeta.nameIndex] ?? 0,
        currentFields[snapshotMeta.selfSizeIndex] ?? 0,
        snapshotMeta.detachednessIndex >= 0
          ? (currentFields[snapshotMeta.detachednessIndex] ?? 0)
          : 0,
      )
      fieldPos = 0
    }
  }

  const finishNodesArray = (): void => {
    if (snapshotMeta !== undefined && fieldPos !== 0) {
      throw new HeapSnapshotParseError('"nodes" array ended with an incomplete node record.')
    }
    nodesDone = true
    state = 'TOP_AFTER_VALUE'
  }

  const startValueForKey = (key: string): State => {
    if (key === 'snapshot') {
      if (snapshotSeen) {
        throw new HeapSnapshotParseError('Duplicate "snapshot" section in heap snapshot.')
      }
      snapshotSeen = true
      captureChunks = []
      captureChars = 0
      captureDepth = 0
      captureInString = false
      captureEscape = false
      return 'CAPTURE_BEFORE_OPEN'
    }
    if (key === 'nodes') {
      if (nodesSeen) {
        throw new HeapSnapshotParseError('Duplicate "nodes" section in heap snapshot.')
      }
      nodesSeen = true
      nodesDone = false
      fieldPos = 0
      return 'NODES_BEFORE_OPEN'
    }
    if (key === 'strings') {
      if (stringsSeen) {
        throw new HeapSnapshotParseError('Duplicate "strings" section in heap snapshot.')
      }
      stringsSeen = true
      stringsDone = false
      stringIndex = 0
      return 'STRINGS_BEFORE_OPEN'
    }
    return 'SKIP_VALUE_START'
  }

  const stream = createReadStream(filePath, {
    encoding: 'utf8',
    ...(opts.highWaterMark !== undefined ? { highWaterMark: opts.highWaterMark } : {}),
  })

  for await (const chunk of stream) {
    const text = chunk as string
    const len = text.length
    let i = 0
    while (i < len) {
      const code = text.charCodeAt(i)
      switch (state) {
        case 'TOP_BEFORE_OPEN': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code !== 0x7b) {
            throw new HeapSnapshotParseError('Heap snapshot must start with a JSON object "{".')
          }
          state = 'TOP_EXPECT_KEY_OR_END'
          i += 1
          break
        }
        case 'TOP_EXPECT_KEY_OR_END': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code === 0x7d) {
            state = 'TOP_DONE'
            i += 1
            break
          }
          if (code !== 0x22) {
            throw new HeapSnapshotParseError('Expected top-level property name string.')
          }
          keyLiteral = '"'
          keyEscape = false
          state = 'TOP_KEY'
          i += 1
          break
        }
        case 'TOP_EXPECT_KEY': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code !== 0x22) {
            throw new HeapSnapshotParseError('Expected top-level property name after comma.')
          }
          keyLiteral = '"'
          keyEscape = false
          state = 'TOP_KEY'
          i += 1
          break
        }
        case 'TOP_KEY': {
          const ch = text.charAt(i)
          keyLiteral += ch
          i += 1
          if (keyEscape) {
            keyEscape = false
          } else if (code === 0x5c) {
            keyEscape = true
          } else if (code === 0x22) {
            try {
              currentKey = JSON.parse(keyLiteral) as string
            } catch {
              throw new HeapSnapshotParseError('Invalid top-level property name string.')
            }
            state = 'TOP_EXPECT_COLON'
          }
          break
        }
        case 'TOP_EXPECT_COLON': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code !== 0x3a) {
            throw new HeapSnapshotParseError(`Expected ":" after top-level key "${currentKey}".`)
          }
          state = startValueForKey(currentKey)
          i += 1
          break
        }
        case 'TOP_AFTER_VALUE': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code === 0x2c) {
            state = 'TOP_EXPECT_KEY'
            i += 1
            break
          }
          if (code === 0x7d) {
            state = 'TOP_DONE'
            i += 1
            break
          }
          throw new HeapSnapshotParseError('Expected "," or "}" after top-level section.')
        }
        case 'TOP_DONE': {
          if (isWs(code)) {
            i += 1
            continue
          }
          throw new HeapSnapshotParseError('Unexpected trailing content after heap snapshot JSON.')
        }
        case 'CAPTURE_BEFORE_OPEN': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code !== 0x7b) {
            throw new HeapSnapshotParseError('"snapshot" value must be a JSON object.')
          }
          captureChunks = ['{']
          captureChars = 1
          captureDepth = 1
          captureInString = false
          captureEscape = false
          state = 'CAPTURE_OBJECT'
          i += 1
          break
        }
        case 'CAPTURE_OBJECT': {
          const start = i
          while (i < len && captureDepth > 0) {
            const c = text.charCodeAt(i)
            i += 1
            if (captureInString) {
              if (captureEscape) {
                captureEscape = false
              } else if (c === 0x5c) {
                captureEscape = true
              } else if (c === 0x22) {
                captureInString = false
              }
            } else if (c === 0x22) {
              captureInString = true
            } else if (c === 0x7b || c === 0x5b) {
              captureDepth += 1
            } else if (c === 0x7d || c === 0x5d) {
              captureDepth -= 1
            }
          }
          const slice = text.slice(start, i)
          captureChars += slice.length
          if (captureChars > MAX_SNAPSHOT_HEADER_CHARS) {
            throw new HeapSnapshotParseError('"snapshot" metadata section exceeds size limit.')
          }
          captureChunks.push(slice)
          if (captureDepth === 0) {
            snapshotMeta = parseSnapshotMeta(captureChunks.join(''))
            currentFields = new Array<number>(snapshotMeta.fieldCount)
            captureChunks = []
            if (nodesDone) {
              flushBufferedNodes(snapshotMeta)
            }
            state = 'TOP_AFTER_VALUE'
          }
          break
        }
        case 'NODES_BEFORE_OPEN': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code !== 0x5b) {
            throw new HeapSnapshotParseError('"nodes" value must be a JSON array.')
          }
          state = 'NODES_EXPECT_INT_OR_END'
          i += 1
          break
        }
        case 'NODES_EXPECT_INT_OR_END': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code === 0x5d) {
            finishNodesArray()
            i += 1
            break
          }
          if (code >= 0x30 && code <= 0x39) {
            nodeInt = code - 0x30
            state = 'NODES_IN_INT'
            i += 1
            break
          }
          throw new HeapSnapshotParseError('Expected non-negative integer in "nodes" array.')
        }
        case 'NODES_EXPECT_INT': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code >= 0x30 && code <= 0x39) {
            nodeInt = code - 0x30
            state = 'NODES_IN_INT'
            i += 1
            break
          }
          throw new HeapSnapshotParseError(
            'Expected non-negative integer after comma in "nodes" array.',
          )
        }
        case 'NODES_IN_INT': {
          while (i < len) {
            const c = text.charCodeAt(i)
            if (c >= 0x30 && c <= 0x39) {
              nodeInt = nodeInt * 10 + (c - 0x30)
              if (!Number.isSafeInteger(nodeInt)) {
                throw new HeapSnapshotParseError('Node field integer exceeds safe integer range.')
              }
              i += 1
            } else {
              break
            }
          }
          if (i >= len) break
          const nextCode = text.charCodeAt(i)
          emitNodeInt(nodeInt)
          if (nextCode === 0x2c) {
            state = 'NODES_EXPECT_INT'
            i += 1
          } else if (nextCode === 0x5d) {
            finishNodesArray()
            i += 1
          } else if (isWs(nextCode)) {
            state = 'NODES_EXPECT_COMMA_OR_END'
            i += 1
          } else {
            throw new HeapSnapshotParseError('Unexpected token in "nodes" array.')
          }
          break
        }
        case 'NODES_EXPECT_COMMA_OR_END': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code === 0x2c) {
            state = 'NODES_EXPECT_INT'
            i += 1
            break
          }
          if (code === 0x5d) {
            finishNodesArray()
            i += 1
            break
          }
          throw new HeapSnapshotParseError('Expected "," or "]" in "nodes" array.')
        }
        case 'STRINGS_BEFORE_OPEN': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code !== 0x5b) {
            throw new HeapSnapshotParseError('"strings" value must be a JSON array.')
          }
          state = 'STRINGS_EXPECT_ITEM_OR_END'
          i += 1
          break
        }
        case 'STRINGS_EXPECT_ITEM_OR_END': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code === 0x5d) {
            stringsDone = true
            state = 'TOP_AFTER_VALUE'
            i += 1
            break
          }
          if (code !== 0x22) {
            throw new HeapSnapshotParseError('Expected string in "strings" array.')
          }
          retainingAllPreNodes = !nodesDone || snapshotMeta === undefined
          keepCurrentString = retainingAllPreNodes || neededStringIndices.has(stringIndex)
          stringLiteral = keepCurrentString ? '"' : ''
          stringEscape = false
          state = 'STRINGS_IN_STRING'
          i += 1
          break
        }
        case 'STRINGS_EXPECT_ITEM': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code !== 0x22) {
            throw new HeapSnapshotParseError('Expected string after comma in "strings" array.')
          }
          retainingAllPreNodes = !nodesDone || snapshotMeta === undefined
          keepCurrentString = retainingAllPreNodes || neededStringIndices.has(stringIndex)
          stringLiteral = keepCurrentString ? '"' : ''
          stringEscape = false
          state = 'STRINGS_IN_STRING'
          i += 1
          break
        }
        case 'STRINGS_IN_STRING': {
          const start = i
          let finished = false
          while (i < len) {
            const c = text.charCodeAt(i)
            i += 1
            if (stringEscape) {
              stringEscape = false
            } else if (c === 0x5c) {
              stringEscape = true
            } else if (c === 0x22) {
              finished = true
              break
            }
          }
          if (keepCurrentString) {
            stringLiteral += text.slice(start, i)
            if (stringLiteral.length > MAX_RETAINED_STRING_CHARS) {
              throw new HeapSnapshotParseError(
                `String literal at strings[${stringIndex}] exceeded size limit.`,
              )
            }
          }
          if (finished) {
            if (keepCurrentString) {
              let decoded: string
              try {
                decoded = JSON.parse(stringLiteral) as string
              } catch {
                throw new HeapSnapshotParseError(
                  `Invalid string literal at strings[${stringIndex}].`,
                )
              }
              if (retainingAllPreNodes) {
                preNodesStringBytes += Buffer.byteLength(decoded, 'utf8')
                if (preNodesStringBytes > maxPreNodesStringBytes) {
                  throw new HeapSnapshotParseError(
                    `"strings" appeared before "nodes" and exceeded maxPreNodesStringBytes (${maxPreNodesStringBytes}).`,
                  )
                }
              }
              strings.set(stringIndex, decoded)
              stringLiteral = ''
            }
            stringIndex += 1
            state = 'STRINGS_EXPECT_COMMA_OR_END'
          }
          break
        }
        case 'STRINGS_EXPECT_COMMA_OR_END': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code === 0x2c) {
            state = 'STRINGS_EXPECT_ITEM'
            i += 1
            break
          }
          if (code === 0x5d) {
            stringsDone = true
            state = 'TOP_AFTER_VALUE'
            i += 1
            break
          }
          throw new HeapSnapshotParseError('Expected "," or "]" in "strings" array.')
        }
        case 'SKIP_VALUE_START': {
          if (isWs(code)) {
            i += 1
            continue
          }
          if (code === 0x7b || code === 0x5b) {
            skipDepth = 1
            skipInString = false
            skipEscape = false
            state = 'SKIP_COMPOUND'
            i += 1
            break
          }
          if (code === 0x22) {
            skipEscape = false
            state = 'SKIP_STRING'
            i += 1
            break
          }
          if (
            code === 0x2d ||
            (code >= 0x30 && code <= 0x39) ||
            code === 0x74 ||
            code === 0x66 ||
            code === 0x6e
          ) {
            state = 'SKIP_PRIMITIVE'
            i += 1
            break
          }
          throw new HeapSnapshotParseError(`Unexpected value start for key "${currentKey}".`)
        }
        case 'SKIP_COMPOUND': {
          while (i < len && skipDepth > 0) {
            const c = text.charCodeAt(i)
            i += 1
            if (skipInString) {
              if (skipEscape) {
                skipEscape = false
              } else if (c === 0x5c) {
                skipEscape = true
              } else if (c === 0x22) {
                skipInString = false
              }
            } else if (c === 0x22) {
              skipInString = true
            } else if (c === 0x7b || c === 0x5b) {
              skipDepth += 1
            } else if (c === 0x7d || c === 0x5d) {
              skipDepth -= 1
            }
          }
          if (skipDepth === 0) {
            state = 'TOP_AFTER_VALUE'
          }
          break
        }
        case 'SKIP_STRING': {
          while (i < len) {
            const c = text.charCodeAt(i)
            i += 1
            if (skipEscape) {
              skipEscape = false
            } else if (c === 0x5c) {
              skipEscape = true
            } else if (c === 0x22) {
              state = 'TOP_AFTER_VALUE'
              break
            }
          }
          break
        }
        case 'SKIP_PRIMITIVE': {
          while (i < len) {
            const c = text.charCodeAt(i)
            if (isWs(c) || c === 0x2c || c === 0x7d) {
              state = 'TOP_AFTER_VALUE'
              break
            }
            i += 1
          }
          break
        }
      }
    }
  }

  if (state !== 'TOP_DONE') {
    throw new HeapSnapshotParseError('Unexpected end of heap snapshot JSON.')
  }
  if (snapshotMeta === undefined || !nodesSeen || !nodesDone || !stringsSeen || !stringsDone) {
    throw new HeapSnapshotParseError(
      'Heap snapshot is missing required "snapshot", "nodes", or "strings" sections.',
    )
  }
  if (bufferedNodes !== undefined) {
    flushBufferedNodes(snapshotMeta)
  } else if (fieldPos !== 0) {
    throw new HeapSnapshotParseError('"nodes" array ended with an incomplete node record.')
  }

  const constructors = new Map<string, { count: number; selfSizeBytes: number }>()
  for (const bucket of buckets.values()) {
    const rawName = strings.get(bucket.nameIndex)
    if (rawName === undefined) {
      throw new HeapSnapshotParseError(
        `Node string index ${bucket.nameIndex} is out of bounds (strings length: ${stringIndex}).`,
      )
    }
    const name = normalizeConstructorName(rawName, bucket.isClosure, bucket.isDetached)
    if (name === undefined) continue
    const existing = constructors.get(name)
    if (existing === undefined) {
      constructors.set(name, { count: bucket.count, selfSizeBytes: bucket.selfSizeBytes })
    } else {
      existing.count += bucket.count
      existing.selfSizeBytes += bucket.selfSizeBytes
    }
  }

  return {
    totalNodes,
    totalSelfSizeBytes,
    constructors,
  }
}

/**
 * Diff two summarized heap snapshots and return retained-constructor leak candidates.
 */
export function diffHeapSnapshots(
  before: HeapSnapshotSummary,
  after: HeapSnapshotSummary,
  opts: DiffHeapSnapshotsOptions,
): HeapDiffSummary {
  const maxCandidates = opts.maxCandidates ?? 15
  const candidates: HeapLeakCandidate[] = []

  for (const [ctor, afterEntry] of after.constructors) {
    const beforeEntry = before.constructors.get(ctor)
    const beforeCount = beforeEntry?.count ?? 0
    const beforeSizeBytes = beforeEntry?.selfSizeBytes ?? 0
    const countDelta = afterEntry.count - beforeCount
    const sizeDeltaBytes = afterEntry.selfSizeBytes - beforeSizeBytes
    // Allow sizeDeltaBytes === 0 for Blink native nodes whose C++ memory lives off V8 heap.
    if (countDelta < opts.minCountDelta || sizeDeltaBytes < 0) continue
    candidates.push({
      constructor: ctor,
      beforeCount,
      afterCount: afterEntry.count,
      countDelta,
      beforeSizeBytes,
      afterSizeBytes: afterEntry.selfSizeBytes,
      sizeDeltaBytes,
    })
  }

  candidates.sort((a, b) => {
    if (b.sizeDeltaBytes !== a.sizeDeltaBytes) return b.sizeDeltaBytes - a.sizeDeltaBytes
    if (b.countDelta !== a.countDelta) return b.countDelta - a.countDelta
    return a.constructor.localeCompare(b.constructor)
  })

  return {
    beforeTotalNodes: before.totalNodes,
    afterTotalNodes: after.totalNodes,
    beforeTotalSizeBytes: before.totalSelfSizeBytes,
    afterTotalSizeBytes: after.totalSelfSizeBytes,
    totalSizeDeltaBytes: after.totalSelfSizeBytes - before.totalSelfSizeBytes,
    candidates: candidates.slice(0, maxCandidates),
  }
}
