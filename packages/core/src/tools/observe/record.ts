/**
 * `electron_record_start` and `electron_record_stop` — optional QuickTime `.mov` (Photo-JPEG)
 * video recording of an Electron renderer window via CDP screencast. Video bytes are streamed to
 * disk (never returned inline in the JSON envelope); `electron_record_stop` may attach a portable
 * MCP `video/quicktime` artifact resource when within server size limits.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { z } from 'zod'

import { makeError, makeSuccess } from '../../errors/envelope.js'
import type { WindowDescriptor } from '../../transports/index.js'
import { assertRootGranted, resolveWithinRoots } from '../app-root.js'
import { videoArtifactOutputFields } from '../output-schema.js'
import { sessionIdField } from '../schema.js'
import { type AnyToolDefinition, defineTool } from '../types.js'
import {
  DEFAULT_RECORD_FPS,
  DEFAULT_RECORD_MAX_BYTES,
  DEFAULT_RECORD_MAX_DURATION_MS,
  DEFAULT_RECORD_MAX_HEIGHT,
  DEFAULT_RECORD_MAX_WIDTH,
  DEFAULT_RECORD_QUALITY,
  MAX_RECORD_FPS,
  MAX_RECORD_MAX_BYTES,
  MAX_RECORD_MAX_DURATION_MS,
  MAX_RECORD_MAX_HEIGHT,
  MAX_RECORD_MAX_WIDTH,
  MAX_RECORD_QUALITY,
  MIN_RECORD_FPS,
  MIN_RECORD_MAX_BYTES,
  MIN_RECORD_MAX_DURATION_MS,
  MIN_RECORD_MAX_HEIGHT,
  MIN_RECORD_MAX_WIDTH,
  MIN_RECORD_QUALITY,
} from './recording-manager.js'

const RECORD_START_DESCRIPTION = [
  'Start recording an Electron renderer window to a QuickTime .mov (Photo-JPEG) file on disk; returns path and metadata, never inline video bytes.',
  'Captures only the renderer page (native dialogs, OS menus, and other windows do not appear) and may record sensitive on-screen content (passwords, tokens).',
  'Window targeting: windowId > windowTitle > windowIndex (default active). Output: absolute path, absolute dir, server --screenshot-dir, or OS temp dir.',
  'Returns: { ok, session_id, window_id, path, format, fps, max_duration_ms, max_bytes, started_at }.',
  'Errors: RECORDING_ALREADY_ACTIVE, ABSOLUTE_PATH_REQUIRED, BAD_ARGUMENT, REF_NOT_FOUND, NOT_RUNNING, TRANSPORT_UNSUPPORTED, HOST_PERMISSION_DENIED.',
].join(' ')

const RECORD_STOP_DESCRIPTION = [
  'Stop an active window video recording (or retrieve an auto-stopped summary) and finalize its QuickTime .mov file.',
  'Returns path and metadata, never inline video bytes; may attach a portable video/quicktime artifact + MCP resource_link when within size limits.',
  'Returns: { ok, session_id, window_id, path, bytes, duration_ms, frames, dropped_frames, format, width?, height?, stopped_reason, started_at, ended_at, content_sha256?, warning?, artifact?, artifact_unavailable? }.',
  'Errors: RECORDING_NOT_ACTIVE, BAD_ARGUMENT, HOST_PERMISSION_DENIED.',
].join(' ')

function resolveTargetWindow(
  windows: readonly WindowDescriptor[],
  args: {
    readonly windowId?: string | undefined
    readonly windowTitle?: string | undefined
    readonly windowIndex?: number | undefined
  },
): WindowDescriptor | undefined {
  if (args.windowId !== undefined) return windows.find((w) => w.id === args.windowId)
  if (args.windowTitle !== undefined) return windows.find((w) => w.title === args.windowTitle)
  if (args.windowIndex !== undefined) return windows.find((w) => w.index === args.windowIndex)
  return windows.find((w) => w.focused) ?? windows[0]
}

export const recordStartTool: AnyToolDefinition = defineTool({
  name: 'electron_record_start',
  title: 'Start window video recording',
  description: RECORD_START_DESCRIPTION,
  inputSchema: z.object({
    windowId: z.string().optional().describe('Target window transport id (highest precedence).'),
    windowTitle: z.string().optional().describe('Target window by exact title.'),
    windowIndex: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Target window by 0-based index.'),
    path: z
      .string()
      .optional()
      .describe('Absolute output .mov file path. Takes precedence over dir / server default.'),
    dir: z
      .string()
      .optional()
      .describe(
        'Absolute output directory; generates stagewright-video-<uuid>.mov. Mutually exclusive with path.',
      ),
    fps: z
      .number()
      .int()
      .min(MIN_RECORD_FPS)
      .max(MAX_RECORD_FPS)
      .default(DEFAULT_RECORD_FPS)
      .describe('Maximum frame rate (1–30). Default 10.'),
    quality: z
      .number()
      .int()
      .min(MIN_RECORD_QUALITY)
      .max(MAX_RECORD_QUALITY)
      .default(DEFAULT_RECORD_QUALITY)
      .describe('JPEG frame quality (1–100). Default 75.'),
    maxDurationMs: z
      .number()
      .int()
      .min(MIN_RECORD_MAX_DURATION_MS)
      .max(MAX_RECORD_MAX_DURATION_MS)
      .default(DEFAULT_RECORD_MAX_DURATION_MS)
      .describe('Auto-stop duration ceiling in ms (500–300000). Default 30000.'),
    maxBytes: z
      .number()
      .int()
      .min(MIN_RECORD_MAX_BYTES)
      .max(MAX_RECORD_MAX_BYTES)
      .default(DEFAULT_RECORD_MAX_BYTES)
      .describe('Auto-stop output file byte cap (65536–104857600). Default 25 MiB.'),
    maxWidth: z
      .number()
      .int()
      .min(MIN_RECORD_MAX_WIDTH)
      .max(MAX_RECORD_MAX_WIDTH)
      .default(DEFAULT_RECORD_MAX_WIDTH)
      .describe('Maximum screencast frame width in px (64–3840). Default 1280.'),
    maxHeight: z
      .number()
      .int()
      .min(MIN_RECORD_MAX_HEIGHT)
      .max(MAX_RECORD_MAX_HEIGHT)
      .default(DEFAULT_RECORD_MAX_HEIGHT)
      .describe('Maximum screencast frame height in px (64–2160). Default 720.'),
    sessionId: sessionIdField,
  }),
  operationType: 'screenshot',
  annotations: { readOnlyHint: false, idempotentHint: false },
  handler: async (args, ctx) => {
    const managed = ctx.sessions.resolve(args.sessionId)
    const meta = { startedAt: ctx.startedAt, now: ctx.now, session_id: managed.id }

    if (args.path !== undefined && !path.isAbsolute(args.path)) {
      return makeError('ABSOLUTE_PATH_REQUIRED', {
        ...meta,
        message: `Video recording path must be absolute: ${args.path}`,
        details: { path: args.path },
      })
    }
    if (args.dir !== undefined && !path.isAbsolute(args.dir)) {
      return makeError('ABSOLUTE_PATH_REQUIRED', {
        ...meta,
        message: `Video recording dir must be absolute: ${args.dir}`,
        details: { dir: args.dir },
      })
    }
    if (args.path !== undefined && args.dir !== undefined) {
      return makeError('BAD_ARGUMENT', {
        ...meta,
        message: 'Provide at most one of path (full file) or dir (directory).',
        details: { path: args.path, dir: args.dir },
      })
    }

    const explicitTarget = args.path !== undefined || args.dir !== undefined
    const allowedRoots =
      ctx.appRoot !== undefined
        ? ctx.screenshotDir !== undefined
          ? [ctx.appRoot, ctx.screenshotDir]
          : [ctx.appRoot]
        : undefined
    let confinedExplicitTarget: string | undefined
    const targetPath = args.path ?? args.dir
    if (allowedRoots !== undefined && targetPath !== undefined) {
      confinedExplicitTarget = resolveWithinRoots(allowedRoots, targetPath)
      if (confinedExplicitTarget === undefined) {
        for (const root of allowedRoots) assertRootGranted(root, targetPath)
        const label = args.path !== undefined ? 'path' : 'dir'
        return makeError('BAD_ARGUMENT', {
          ...meta,
          message: `Video recording ${label} must resolve within the configured --app-root (${ctx.appRoot})${
            ctx.screenshotDir !== undefined ? ` or --screenshot-dir (${ctx.screenshotDir})` : ''
          }; "${targetPath}" is outside it.`,
          details: {
            app_root: ctx.appRoot,
            ...(ctx.screenshotDir !== undefined ? { screenshot_dir: ctx.screenshotDir } : {}),
            [label]: targetPath,
          },
        })
      }
    }

    if (managed.transport.capabilities.canRecordVideo !== true) {
      return makeError('TRANSPORT_UNSUPPORTED', {
        ...meta,
        message: `Transport "${managed.transport.id}" does not support window video recording.`,
        details: { transport: managed.transport.id, capability: 'canRecordVideo' },
      })
    }

    const manager = ctx.recordings
    if (manager === undefined) {
      return makeError('INTERNAL_ERROR', {
        ...meta,
        message: 'Video recording manager is not available on this dispatcher context.',
      })
    }

    const windows = await managed.session.windowsList()
    const targetWindow = resolveTargetWindow(windows, args)
    if (targetWindow === undefined) {
      return makeError('REF_NOT_FOUND', {
        ...meta,
        message: 'No matching Electron window is available for video recording.',
      })
    }

    let finalPath: string
    if (args.path !== undefined) {
      if (allowedRoots !== undefined) {
        const leaf = path.basename(args.path)
        if (/[\\/]+$/.test(args.path) || leaf === '' || leaf === '.' || leaf === '..') {
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message: `Video recording path must point to a file, not a directory: "${args.path}".`,
            details: { path: args.path },
          })
        }
        const confinedParent = resolveWithinRoots(allowedRoots, path.dirname(args.path))
        if (confinedParent === undefined) {
          for (const root of allowedRoots) assertRootGranted(root, args.path)
          return makeError('BAD_ARGUMENT', {
            ...meta,
            message: `Video recording path parent must resolve within the configured --app-root (${ctx.appRoot})${
              ctx.screenshotDir !== undefined ? ` or --screenshot-dir (${ctx.screenshotDir})` : ''
            }; "${args.path}" is outside it.`,
            details: {
              app_root: ctx.appRoot,
              ...(ctx.screenshotDir !== undefined ? { screenshot_dir: ctx.screenshotDir } : {}),
              path: args.path,
            },
          })
        }
        // Keep the leaf un-dereferenced so MjpegMovWriter's lstat still refuses intra-root symlinks,
        // while the canonical parent prevents mkdir() from creating outside directories via `..`.
        finalPath = path.join(confinedParent, leaf)
      } else {
        finalPath = args.path
      }
    } else {
      const baseDir =
        args.dir !== undefined
          ? (confinedExplicitTarget ?? args.dir)
          : (ctx.screenshotDir ?? tmpdir())
      finalPath = path.join(baseDir, `stagewright-video-${randomUUID()}.mov`)
    }

    const started = await manager.start({
      sessionId: managed.id,
      session: managed.session,
      windowId: targetWindow.id,
      windowTitle: targetWindow.title,
      windowIndex: targetWindow.index,
      finalPath,
      ...(allowedRoots !== undefined ? { allowedRoots } : {}),
      explicitTarget,
      fps: args.fps,
      quality: args.quality,
      maxDurationMs: args.maxDurationMs,
      maxBytes: args.maxBytes,
      maxWidth: args.maxWidth,
      maxHeight: args.maxHeight,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    })

    return makeSuccess({ ...started }, meta)
  },
})

export const recordStopTool: AnyToolDefinition = defineTool({
  name: 'electron_record_stop',
  title: 'Stop window video recording',
  description: RECORD_STOP_DESCRIPTION,
  inputSchema: z.object({
    windowId: z.string().optional().describe('Target window transport id.'),
    windowTitle: z.string().optional().describe('Target window by exact title.'),
    windowIndex: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Target window by 0-based index.'),
    sessionId: sessionIdField,
  }),
  outputSchema: z.object({
    session_id: z.string(),
    window_id: z.string(),
    path: z.string().nullable(),
    bytes: z.number().int().nonnegative(),
    duration_ms: z.number().int().nonnegative(),
    frames: z.number().int().nonnegative(),
    dropped_frames: z.number().int().nonnegative(),
    format: z.literal('mov'),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    stopped_reason: z.enum([
      'manual',
      'max_duration',
      'max_bytes',
      'frame_size_changed',
      'window_closed',
      'session_ended',
    ]),
    started_at: z.number(),
    ended_at: z.number(),
    content_sha256: z.string().optional(),
    warning: z.string().optional(),
    ...videoArtifactOutputFields,
  }),
  operationType: 'screenshot',
  annotations: { readOnlyHint: false, idempotentHint: false },
  handler: async (args, ctx) => {
    const baseMeta = {
      startedAt: ctx.startedAt,
      now: ctx.now,
      ...(args.sessionId !== undefined ? { session_id: args.sessionId } : {}),
    }
    const manager = ctx.recordings
    if (manager === undefined) {
      return makeError('INTERNAL_ERROR', {
        ...baseMeta,
        message: 'Video recording manager is not available on this dispatcher context.',
      })
    }

    const result = await manager.stop(
      {
        ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : {}),
        ...(args.windowId !== undefined ? { windowId: args.windowId } : {}),
        ...(args.windowTitle !== undefined ? { windowTitle: args.windowTitle } : {}),
        ...(args.windowIndex !== undefined ? { windowIndex: args.windowIndex } : {}),
      },
      ctx.artifacts,
    )

    return makeSuccess(
      { ...result },
      { startedAt: ctx.startedAt, now: ctx.now, session_id: result.session_id },
    )
  },
})
