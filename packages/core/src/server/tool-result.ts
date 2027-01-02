import { STDIO_DEFAULT_MAX_BUFFER_SIZE, type CallToolResult } from './mcp-sdk.js'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'
import { z } from 'zod'

import { getSessionId, makeError } from '../errors/envelope.js'
import { isKnownErrorCode } from '../errors/registry.js'
import { runWithSessionContext } from '../errors/session-context.js'
import type { ArtifactStore } from '../resources/artifacts.js'
import {
  describeResponseIssues,
  toolResponseJsonSchema,
  toolResponseSchema,
} from '../tools/output-schema.js'
import type { ToolResult } from '../tools/types.js'
import type { Logger } from './logger.js'

const EMPTY_PAYLOAD_SCHEMA = z.object({})
const MAX_STRUCTURED_CONTENT_CHARS = 50_000
// Reserve 128 KiB for the JSON-RPC envelope, optional resource_link, and one stdio read chunk.
const RESULT_RESPONSE_RESERVE_BYTES = 128 * 1024
const MAX_COPIED_SESSION_ID_CHARS = 256

/** Maximum UTF-8 wire bytes permitted for a tool result across `content[0].text` and `structuredContent`. */
export const MAX_TOOL_RESULT_WIRE_BYTES =
  STDIO_DEFAULT_MAX_BUFFER_SIZE - RESULT_RESPONSE_RESERVE_BYTES

function readMetaSessionId(raw: unknown): string | undefined {
  try {
    if (typeof raw !== 'object' || raw === null) return undefined
    const meta = (raw as { _meta?: unknown })._meta
    if (typeof meta !== 'object' || meta === null) return undefined
    const id = (meta as { session_id?: unknown }).session_id
    return typeof id === 'string' && id.length > 0 && id.length <= MAX_COPIED_SESSION_ID_CHARS
      ? id
      : undefined
  } catch {
    return undefined
  }
}

function resolveBoundedSessionId(preferred?: string): string | undefined {
  if (preferred !== undefined) return preferred
  const ambient = getSessionId()
  return ambient !== undefined &&
    ambient.length > 0 &&
    ambient.length <= MAX_COPIED_SESSION_ID_CHARS
    ? ambient
    : undefined
}

function readOriginalErrorCode(raw: unknown): string | undefined {
  try {
    if (typeof raw !== 'object' || raw === null) return undefined
    const record = raw as { ok?: unknown; code?: unknown }
    if (record.ok !== false) return undefined
    const code = record.code
    return typeof code === 'string' && isKnownErrorCode(code) ? code : undefined
  } catch {
    return undefined
  }
}

/** The retained wire text plus the fields MCP encoding reads, captured before observers run. */
interface PreparedWire {
  readonly text: string
  readonly ok: boolean
  readonly artifactUri: string | undefined
}

function preparedWire(result: ToolResult, text: string): PreparedWire {
  const candidate = result.ok ? result['artifact'] : undefined
  const artifactUri =
    typeof candidate === 'object' &&
    candidate !== null &&
    'uri' in candidate &&
    typeof candidate.uri === 'string'
      ? candidate.uri
      : undefined
  return { text, ok: result.ok, artifactUri }
}

/** Validate the actual JSON envelope before recording completion, and reuse its wire snapshot. */
export class ToolResultCodec {
  readonly #texts = new WeakMap<ToolResult, PreparedWire>()
  readonly #validators = new WeakMap<z.ZodObject, ValidateFunction>()
  #ajv: Ajv2020 | undefined
  readonly #logger: Logger
  readonly #now: () => number

  constructor(logger: Logger, now: () => number) {
    this.#logger = logger
    this.#now = now
  }

  prepare(
    tool: string,
    raw: ToolResult,
    schema: z.ZodObject | undefined,
    startedAt: number,
  ): ToolResult {
    let text: string
    try {
      text = JSON.stringify(raw)
    } catch {
      this.#logger.warn('Tool result was not JSON-serialisable', { tool })
      return this.#failure('Tool result was not JSON-serialisable.', startedAt)
    }
    if (typeof text !== 'string') {
      this.#logger.warn('Tool result was not JSON-serialisable', { tool })
      return this.#failure('Tool result was not JSON-serialisable.', startedAt)
    }
    const includeStructured = schema !== undefined || text.length <= MAX_STRUCTURED_CONTENT_CHARS
    if (text.length > MAX_TOOL_RESULT_WIRE_BYTES) {
      this.#logger.warn('Tool result exceeded MCP wire-size limit', {
        tool,
        max_bytes: MAX_TOOL_RESULT_WIRE_BYTES,
      })
      return this.#tooLarge(
        undefined,
        startedAt,
        readMetaSessionId(raw),
        readOriginalErrorCode(raw),
      )
    }
    // Worst-case UTF-8 expansion: <= 6 bytes/UTF-16 unit for JSON.stringify(text) plus <= 3 for raw text.
    const worstCaseBytes = (includeStructured ? 9 : 6) * text.length + 2
    if (worstCaseBytes > MAX_TOOL_RESULT_WIRE_BYTES) {
      const wireBytes =
        Buffer.byteLength(JSON.stringify(text), 'utf8') +
        (includeStructured ? Buffer.byteLength(text, 'utf8') : 0)
      if (wireBytes > MAX_TOOL_RESULT_WIRE_BYTES) {
        this.#logger.warn('Tool result exceeded MCP wire-size limit', {
          tool,
          bytes: wireBytes,
          max_bytes: MAX_TOOL_RESULT_WIRE_BYTES,
        })
        return this.#tooLarge(
          wireBytes,
          startedAt,
          readMetaSessionId(raw),
          readOriginalErrorCode(raw),
        )
      }
    }
    let result: ToolResult
    try {
      result = JSON.parse(text) as ToolResult
    } catch {
      this.#logger.warn('Tool result was not JSON-serialisable', { tool })
      return this.#failure('Tool result was not JSON-serialisable.', startedAt)
    }
    try {
      const parsed = toolResponseSchema(schema ?? EMPTY_PAYLOAD_SCHEMA).safeParse(result)
      if (!parsed.success) {
        const message =
          schema === undefined
            ? 'Tool result did not match the response envelope'
            : 'Tool result did not match its declared output schema'
        this.#logger.warn(message, {
          tool,
          issues: describeResponseIssues(parsed.error, result?.ok === true),
        })
        return this.#failure(`${message}.`, startedAt)
      }
      // The error branch of the advertised schema is the same loose envelope Zod just checked, so
      // only successes need the exact JSON check; a tool's genuine error is never masked by it.
      if (schema !== undefined && result.ok) {
        let validate = this.#validators.get(schema)
        if (validate === undefined) {
          this.#ajv ??= ToolResultCodec.#createAjv()
          validate = this.#ajv.compile(toolResponseJsonSchema(schema))
          this.#validators.set(schema, validate)
        }
        if (!validate(result)) {
          this.#logger.warn('Tool result did not match its advertised JSON output schema', {
            tool,
            issues: (validate.errors ?? []).map(
              (issue) => `${issue.instancePath || '(root)'}: ${issue.message ?? issue.keyword}`,
            ),
          })
          return this.#failure('Tool result did not match its declared output schema.', startedAt)
        }
      }
    } catch {
      this.#logger.warn('Tool output contract could not be validated', { tool })
      return this.#failure('Tool output contract could not be validated.', startedAt)
    }
    // Return the JSON snapshot rather than a handler object with getters or a toJSON hook.
    // Preserve all additive fields, not Zod's parsed/transformed projection.
    this.#texts.set(result, preparedWire(result, text))
    return result
  }

  /**
   * The advertised schema is draft 2020-12. Keep defaults, coercion and removal disabled. Format
   * and pattern constraints have already been checked by Zod on the same JSON snapshot: Zod's
   * JSON Schema drops regex flags, and Ajv compiles patterns in Unicode mode, so re-checking them
   * here would reject values Zod accepts or fail to compile an ordinary non-Unicode regex.
   * `multipleOfPrecision` tolerates float error, so 0.07 stays a multiple of 0.01 as in Zod.
   */
  static #createAjv(): Ajv2020 {
    const ajv = new Ajv2020({ strict: false, validateFormats: false, multipleOfPrecision: 9 })
    ajv.removeKeyword('pattern')
    return ajv
  }

  #boundedError(
    preferredSessionId: string | undefined,
    build: (sessionId: string | undefined) => ToolResult,
  ): ToolResult {
    const resolvedSessionId = resolveBoundedSessionId(preferredSessionId)
    const result =
      resolvedSessionId === undefined
        ? runWithSessionContext(undefined, () => build(undefined))
        : build(resolvedSessionId)
    this.#texts.set(result, preparedWire(result, JSON.stringify(result)))
    return result
  }

  #failure(message: string, startedAt: number): ToolResult {
    return this.#boundedError(undefined, (sessionId) =>
      makeError('INTERNAL_ERROR', {
        message,
        ...(sessionId !== undefined ? { session_id: sessionId } : {}),
        startedAt,
        now: this.#now,
      }),
    )
  }

  #tooLarge(
    bytes: number | undefined,
    startedAt: number,
    sessionId: string | undefined,
    originalCode: string | undefined,
  ): ToolResult {
    const details: Record<string, unknown> = {
      max_bytes: MAX_TOOL_RESULT_WIRE_BYTES,
      ...(bytes !== undefined ? { bytes } : {}),
      ...(originalCode !== undefined ? { original_code: originalCode } : {}),
    }
    return this.#boundedError(sessionId, (resolvedSessionId) =>
      makeError('RESULT_TOO_LARGE', {
        details,
        ...(resolvedSessionId !== undefined ? { session_id: resolvedSessionId } : {}),
        startedAt,
        now: this.#now,
      }),
    )
  }

  /** Keep legacy JSON text first; declared schemas always retain structuredContent. */
  toMcp(
    envelope: ToolResult,
    hasOutputSchema: boolean,
    artifacts?: ArtifactStore,
    supportsResourceLinks = false,
  ): CallToolResult {
    const prepared = this.#texts.get(envelope)
    if (prepared === undefined) throw new Error('Tool result was not prepared before MCP encoding.')
    // Observers receive the completion snapshot. Encode from the retained text so a faulty
    // observer cannot change the response or reintroduce a serialization failure.
    const { text, ok, artifactUri } = prepared
    const descriptor =
      supportsResourceLinks && artifactUri !== undefined
        ? artifacts?.describe(artifactUri)
        : undefined
    return {
      content: [
        { type: 'text', text },
        ...(descriptor === undefined
          ? []
          : [
              {
                type: 'resource_link' as const,
                uri: descriptor.uri,
                name: descriptor.name,
                mimeType: descriptor.mimeType,
                size: descriptor.size,
              },
            ]),
      ],
      // Parse only when the structured copy ships; a huge schema-less payload is not re-parsed.
      ...(hasOutputSchema || text.length <= MAX_STRUCTURED_CONTENT_CHARS
        ? { structuredContent: JSON.parse(text) as Record<string, unknown> }
        : {}),
      isError: !ok,
    }
  }
}
