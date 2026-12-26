/**
 * Stateless IndexedDB response validators and reusable Zod key/range schemas.
 *
 * Extracted from `createStoragePlugin` so schemas and type guards are allocated once at module
 * load instead of per plugin instance.
 *
 * @module
 */

import { z } from 'zod'

import type { IdbRequest, IdbResult } from './indexeddb.js'

/**
 * The raw, untrusted shape of whatever `evaluate('renderer', INDEXEDDB_BODY)` returns. The body
 * is fixed, but `evaluate<T>` is an unchecked process-boundary cast, so the plugin revalidates
 * op-specific success payloads before turning them into wire-visible success envelopes.
 */
export interface RawIdbResult {
  readonly ok?: unknown
  readonly origin?: unknown
  readonly reason?: unknown
  readonly databases?: unknown
  readonly stores?: unknown
  readonly record?: unknown
  readonly records?: unknown
  readonly keys?: unknown
  readonly count?: unknown
  readonly truncated?: unknown
  readonly key?: unknown
  readonly deleted?: unknown
  readonly cleared?: unknown
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function isIdbDatabaseInfo(
  value: unknown,
): value is { readonly name?: string | undefined; readonly version?: number | undefined } {
  if (typeof value !== 'object' || value === null) return false
  const info = value as { readonly name?: unknown; readonly version?: unknown }
  return (
    (info.name === undefined || typeof info.name === 'string') &&
    (info.version === undefined ||
      (typeof info.version === 'number' && Number.isFinite(info.version)))
  )
}

function isIdbKeyPath(value: unknown): value is string | readonly string[] | null {
  return (
    value === null ||
    typeof value === 'string' ||
    (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
  )
}

function isIdbStoreInfo(value: unknown): value is {
  readonly name: string
  readonly keyPath: string | readonly string[] | null
  readonly autoIncrement: boolean
  readonly indexes: readonly string[]
} {
  if (typeof value !== 'object' || value === null) return false
  const store = value as {
    readonly name?: unknown
    readonly keyPath?: unknown
    readonly autoIncrement?: unknown
    readonly indexes?: unknown
  }
  return (
    typeof store.name === 'string' &&
    isIdbKeyPath(store.keyPath) &&
    typeof store.autoIncrement === 'boolean' &&
    Array.isArray(store.indexes) &&
    store.indexes.every((index) => typeof index === 'string')
  )
}

function isIdbRecord(value: unknown): value is { readonly key: unknown; readonly value: unknown } {
  return (
    typeof value === 'object' && value !== null && hasOwn(value, 'key') && hasOwn(value, 'value')
  )
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Validate that a raw IndexedDB renderer response matches the contract for `req.op`. */
export function isUsableIdbSuccess(
  req: IdbRequest,
  result: RawIdbResult,
): result is Extract<IdbResult, { ok: true }> {
  if (result.ok !== true || typeof result.origin !== 'string') return false
  switch (req.op) {
    case 'schema':
      return req.database === undefined
        ? Array.isArray(result.databases) && result.databases.every(isIdbDatabaseInfo)
        : Array.isArray(result.stores) && result.stores.every(isIdbStoreInfo)
    case 'get':
      if (req.key !== undefined && req.key !== null) {
        return result.record === null || isIdbRecord(result.record)
      }
      return (
        Array.isArray(result.records) &&
        result.records.every(isIdbRecord) &&
        typeof result.truncated === 'boolean'
      )
    case 'keys':
      return (
        Array.isArray(result.keys) &&
        isFiniteNumber(result.count) &&
        typeof result.truncated === 'boolean'
      )
    case 'count':
      return isFiniteNumber(result.count)
    case 'set':
      return hasOwn(result, 'key') && result.key !== undefined && result.key !== null
    case 'delete':
      return hasOwn(result, 'deleted') && result.deleted !== undefined
    case 'clear':
      return result.cleared === true
  }
}

/** A JSON key (string / finite number / composite array) the agent can name a record by. */
export const idbKeySchema = z.union([
  z.string(),
  z.number().finite(),
  z.array(z.union([z.string(), z.number().finite()])),
])

/** A key range for the multi-record read / keys / count ops. */
export const idbRangeSchema = z
  .object({
    lower: idbKeySchema.optional(),
    upper: idbKeySchema.optional(),
    lowerOpen: z.boolean().optional(),
    upperOpen: z.boolean().optional(),
  })
  .refine(
    (range) => range.lower !== undefined || range.upper !== undefined,
    'range requires at least one of lower or upper.',
  )
  .refine(
    (range) => range.lowerOpen === undefined || range.lower !== undefined,
    'lowerOpen requires lower.',
  )
  .refine(
    (range) => range.upperOpen === undefined || range.upper !== undefined,
    'upperOpen requires upper.',
  )
