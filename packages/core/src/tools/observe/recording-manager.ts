/**
 * Per-dispatcher lifecycle manager for optional Electron window video recordings.
 *
 * Owns active recording slots (keyed by `${sessionId}\0${windowId}`), FPS throttling with
 * settled-frame preservation, lazy base64 decoding, duration/size/resize limits, guaranteed
 * finalization on session end and server shutdown, bounded completed-summary retention for
 * post-auto-stop retrieval, and best-effort observer notifications (consumed by `plugin-trace`).
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { StagewrightError } from '../../errors/registry.js'
import type {
  ArtifactPublication,
  ArtifactPublisher,
  ArtifactUnavailable,
} from '../../resources/artifacts.js'
import type { ScreencastFrame, ScreencastHandle, TransportSession } from '../../transports/types.js'
import { MjpegMovWriter, type FrameDimensions } from './mjpeg-mov.js'

export const DEFAULT_RECORD_FPS = 10
export const MIN_RECORD_FPS = 1
export const MAX_RECORD_FPS = 30

export const DEFAULT_RECORD_QUALITY = 75
export const MIN_RECORD_QUALITY = 1
export const MAX_RECORD_QUALITY = 100

export const DEFAULT_RECORD_MAX_DURATION_MS = 30_000
export const MIN_RECORD_MAX_DURATION_MS = 500
export const MAX_RECORD_MAX_DURATION_MS = 300_000

export const DEFAULT_RECORD_MAX_BYTES = 25 * 1024 * 1024
export const MIN_RECORD_MAX_BYTES = 64 * 1024
export const MAX_RECORD_MAX_BYTES = 100 * 1024 * 1024

export const DEFAULT_RECORD_MAX_WIDTH = 1280
export const MIN_RECORD_MAX_WIDTH = 64
export const MAX_RECORD_MAX_WIDTH = 3840

export const DEFAULT_RECORD_MAX_HEIGHT = 720
export const MIN_RECORD_MAX_HEIGHT = 64
export const MAX_RECORD_MAX_HEIGHT = 2160

const MAX_COMPLETED_SUMMARIES = 64
const COMPLETED_SUMMARY_TTL_MS = 10 * 60_000
const MAX_HANDOFF_BUFFER_BYTES = 64 * 1024 * 1024

/** Why a window video recording stopped. */
export type RecordingStopReason =
  | 'manual'
  | 'max_duration'
  | 'max_bytes'
  | 'frame_size_changed'
  | 'window_closed'
  | 'session_ended'

/** Lifecycle event emitted to registered {@link RecordingObserver}s. */
export interface RecordingEvent {
  readonly event: 'start' | 'stop'
  readonly session_id: string
  readonly window_id: string
  readonly path: string | null
  readonly started_at: number
  readonly ended_at?: number
  readonly duration_ms?: number
  readonly bytes?: number
  readonly frames?: number
  readonly format: 'mov'
  readonly stopped_reason?: RecordingStopReason
}

/** Best-effort sink notified when a window video recording starts or stops. */
export type RecordingObserver = (event: RecordingEvent) => void

/** Public payload returned by `electron_record_start`. */
export interface RecordingStartResult {
  readonly session_id: string
  readonly window_id: string
  readonly path: string
  readonly format: 'mov'
  readonly fps: number
  readonly max_duration_ms: number
  readonly max_bytes: number
  readonly started_at: number
}

/** Public payload returned by `electron_record_stop` (before optional artifact publication). */
export interface RecordingStopSummary {
  readonly session_id: string
  readonly window_id: string
  readonly path: string | null
  readonly bytes: number
  readonly duration_ms: number
  readonly frames: number
  readonly dropped_frames: number
  readonly format: 'mov'
  readonly width?: number
  readonly height?: number
  readonly stopped_reason: RecordingStopReason
  readonly started_at: number
  readonly ended_at: number
  readonly content_sha256?: string
  readonly warning?: string
}

/** Request to start recording one resolved window. */
export interface StartRecordingParams {
  readonly sessionId: string
  readonly session: TransportSession
  readonly windowId: string
  readonly windowTitle: string
  readonly windowIndex: number
  readonly finalPath: string
  readonly allowedRoots?: readonly string[]
  readonly explicitTarget: boolean
  readonly fps: number
  readonly quality: number
  readonly maxDurationMs: number
  readonly maxBytes: number
  readonly maxWidth: number
  readonly maxHeight: number
  readonly signal?: AbortSignal
}

/** Selector filters for {@link VideoRecordingManager.stop}. */
export interface StopRecordingFilter {
  readonly sessionId?: string
  readonly windowId?: string
  readonly windowTitle?: string
  readonly windowIndex?: number
}

interface PendingFrame {
  readonly dataBase64: string
  readonly arrivalMs: number
  readonly fallbackSize?: FrameDimensions
}

interface ActiveRecording {
  readonly recordingId: string
  readonly slotKey: string
  readonly sessionId: string
  readonly session: TransportSession
  readonly windowId: string
  readonly windowTitle: string
  readonly windowIndex: number
  readonly startedAt: number
  readonly fps: number
  readonly minFrameIntervalMs: number
  readonly quality: number
  readonly maxDurationMs: number
  readonly maxBytes: number
  state: 'starting' | 'active' | 'finalizing'
  path: string
  writer: MjpegMovWriter | undefined
  handle: ScreencastHandle | undefined
  durationTimer: ReturnType<typeof setTimeout> | undefined
  pendingTimer: ReturnType<typeof setTimeout> | undefined
  pendingFrame: PendingFrame | undefined
  lastAcceptedArrivalMs: number | undefined
  droppedFrames: number
  writeChain: Promise<void>
  pendingAutoStopReason: RecordingStopReason | undefined
  finalizePromise: Promise<FinalizedRecord> | undefined
  startDone: Promise<void> | undefined
  resolveStartDone: (() => void) | undefined
  abortedDuringStart: boolean
  abortReasonDuringStart: RecordingStopReason | undefined
  stopClaimed: boolean
}

interface FinalizedRecord {
  readonly summary: RecordingStopSummary
  artifactBytes?: Buffer | undefined
  artifactUnavailable?: ArtifactUnavailable | undefined
}

interface CompletedEntry {
  readonly recordingId: string
  readonly sessionId: string
  readonly windowId: string
  readonly windowTitle: string
  readonly windowIndex: number
  readonly completedAt: number
  readonly record: FinalizedRecord
}

export interface VideoRecordingManagerOptions {
  readonly now?: () => number
  readonly maxArtifactBytes?: () => number | undefined
  /** Subscribe to pre-disconnect session-ending hooks lazily only while recordings are active. */
  readonly subscribeSessionEnding?: (listener: (sessionId: string) => Promise<void>) => () => void
}

function makeSlotKey(sessionId: string, windowId: string): string {
  return `${sessionId}\0${windowId}`
}

function zeroFrameWarning(reason: RecordingStopReason): string {
  switch (reason) {
    case 'window_closed':
      return 'Window closed before any video frames were captured; no video file was written.'
    case 'max_bytes':
      return 'The first video frame exceeded maxBytes; no video file was written.'
    case 'session_ended':
      return 'Session ended before any video frames were captured; no video file was written.'
    case 'frame_size_changed':
      return 'Frame dimensions changed before any video frames were captured; no video file was written.'
    case 'max_duration':
      return 'Recording reached maxDurationMs with no frames captured; no video file was written.'
    case 'manual':
      return 'No video frames were captured before recording stopped; no video file was written.'
  }
}

function matchesFilter(
  candidate: {
    readonly sessionId: string
    readonly windowId: string
    readonly windowTitle: string
    readonly windowIndex: number
  },
  filter: StopRecordingFilter,
): boolean {
  if (filter.sessionId !== undefined && candidate.sessionId !== filter.sessionId) return false
  if (filter.windowId !== undefined && candidate.windowId !== filter.windowId) return false
  if (filter.windowTitle !== undefined && candidate.windowTitle !== filter.windowTitle) return false
  if (filter.windowIndex !== undefined && candidate.windowIndex !== filter.windowIndex) return false
  return true
}

function fallbackDimensionsOf(frame: ScreencastFrame): FrameDimensions | undefined {
  if (
    typeof frame.deviceWidth === 'number' &&
    typeof frame.deviceHeight === 'number' &&
    Number.isInteger(frame.deviceWidth) &&
    Number.isInteger(frame.deviceHeight) &&
    frame.deviceWidth > 0 &&
    frame.deviceHeight > 0
  ) {
    return { width: frame.deviceWidth, height: frame.deviceHeight }
  }
  return undefined
}

export class VideoRecordingManager {
  readonly #now: () => number
  readonly #maxArtifactBytes: () => number | undefined
  readonly #subscribeSessionEnding:
    | ((listener: (sessionId: string) => Promise<void>) => () => void)
    | undefined
  readonly #active = new Map<string, ActiveRecording>()
  readonly #completed = new Map<string, CompletedEntry>()
  readonly #observers = new Set<RecordingObserver>()
  readonly #inflightFinalizations = new Set<Promise<unknown>>()
  #unsubSessionEnding: (() => void) | undefined
  #bufferedBytes = 0
  #closed = false

  constructor(opts: VideoRecordingManagerOptions = {}) {
    this.#now = opts.now ?? Date.now
    this.#maxArtifactBytes = opts.maxArtifactBytes ?? (() => undefined)
    this.#subscribeSessionEnding = opts.subscribeSessionEnding
  }

  /** Whether any recording is starting, active, or finalizing for `sessionId`. */
  hasActiveForSession(sessionId: string): boolean {
    for (const entry of this.#active.values()) {
      if (entry.sessionId === sessionId) return true
    }
    return false
  }

  /** Register a best-effort observer for recording start/stop events. Returns unsubscribe. */
  addObserver(observer: RecordingObserver): () => void {
    this.#observers.add(observer)
    return () => {
      this.#observers.delete(observer)
    }
  }

  /** Start recording one resolved window. Reserves the slot synchronously to prevent races. */
  async start(params: StartRecordingParams): Promise<RecordingStartResult> {
    if (this.#closed) {
      throw new StagewrightError('NOT_RUNNING', 'Server is shutting down; cannot start recording.')
    }
    const slotKey = makeSlotKey(params.sessionId, params.windowId)
    // If a prior auto-stop is finishing disk finalization on this window, let it settle first
    // so an immediate restart never hits a spurious RECORDING_ALREADY_ACTIVE race.
    while (true) {
      const existing = this.#active.get(slotKey)
      if (existing === undefined) break
      if (existing.state !== 'finalizing' || existing.finalizePromise === undefined) {
        throw new StagewrightError(
          'RECORDING_ALREADY_ACTIVE',
          `A video recording is already active on window "${params.windowId}" in session "${params.sessionId}".`,
          { session_id: params.sessionId, window_id: params.windowId },
        )
      }
      params.signal?.throwIfAborted()
      await existing.finalizePromise.catch(() => undefined)
    }
    if (this.#closed) {
      throw new StagewrightError('NOT_RUNNING', 'Server is shutting down; cannot start recording.')
    }

    if (params.session.startScreencast === undefined) {
      throw new StagewrightError(
        'TRANSPORT_UNSUPPORTED',
        `Transport "${params.session.transport}" does not support video screencast recording.`,
        { transport: params.session.transport, capability: 'canRecordVideo' },
      )
    }

    const startedAt = this.#now()
    let resolveStartDone!: () => void
    const startDone = new Promise<void>((resolve) => {
      resolveStartDone = resolve
    })

    const entry: ActiveRecording = {
      recordingId: randomUUID(),
      slotKey,
      sessionId: params.sessionId,
      session: params.session,
      windowId: params.windowId,
      windowTitle: params.windowTitle,
      windowIndex: params.windowIndex,
      startedAt,
      fps: params.fps,
      minFrameIntervalMs: 1_000 / params.fps,
      quality: params.quality,
      maxDurationMs: params.maxDurationMs,
      maxBytes: params.maxBytes,
      state: 'starting',
      path: params.finalPath,
      writer: undefined,
      handle: undefined,
      durationTimer: undefined,
      pendingTimer: undefined,
      pendingFrame: undefined,
      lastAcceptedArrivalMs: undefined,
      droppedFrames: 0,
      writeChain: Promise.resolve(),
      pendingAutoStopReason: undefined,
      finalizePromise: undefined,
      startDone,
      resolveStartDone,
      abortedDuringStart: false,
      abortReasonDuringStart: undefined,
      stopClaimed: false,
    }
    this.#active.set(slotKey, entry)
    this.#syncSessionEndingSubscription()

    const rollbackStart = async (fireAndForgetStop: boolean): Promise<void> => {
      this.#clearTimers(entry)
      const handle = entry.handle
      entry.handle = undefined
      if (handle !== undefined) {
        if (fireAndForgetStop) void handle.stop().catch(() => undefined)
        else await handle.stop().catch(() => undefined)
      }
      const writer = entry.writer
      entry.writer = undefined
      if (writer !== undefined) await writer.abort()
      if (this.#active.get(slotKey) === entry) {
        this.#active.delete(slotKey)
        this.#syncSessionEndingSubscription()
      }
    }

    try {
      params.signal?.throwIfAborted()
      this.#assertNotAbortedDuringStart(entry)

      const writer = await MjpegMovWriter.create({
        finalPath: params.finalPath,
        startedAtMs: startedAt,
        maxBytes: params.maxBytes,
        ...(params.allowedRoots !== undefined ? { allowedRoots: params.allowedRoots } : {}),
        explicitTarget: params.explicitTarget,
      })
      entry.writer = writer
      entry.path = writer.finalPath

      params.signal?.throwIfAborted()
      this.#assertNotAbortedDuringStart(entry)

      const handle = await params.session.startScreencast(
        { kind: 'id', id: params.windowId },
        {
          quality: params.quality,
          maxWidth: params.maxWidth,
          maxHeight: params.maxHeight,
          everyNthFrame: 1,
        },
        {
          onFrame: (frame) => this.#onFrame(entry, frame),
          onEnded: (reason) => {
            const stopReason: RecordingStopReason =
              reason === 'session_ended' ? 'session_ended' : 'window_closed'
            if (entry.state === 'starting') {
              entry.abortedDuringStart = true
              entry.abortReasonDuringStart = stopReason
              return
            }
            void this.#finalize(entry, stopReason, {
              fastSessionEnd: stopReason === 'session_ended',
              retainCompleted: true,
            }).catch(() => undefined)
          },
        },
      )
      entry.handle = handle

      params.signal?.throwIfAborted()
      this.#assertNotAbortedDuringStart(entry)

      entry.state = 'active'
      entry.durationTimer = setTimeout(() => {
        void this.#finalize(entry, 'max_duration', { retainCompleted: true }).catch(() => undefined)
      }, entry.maxDurationMs)
      entry.durationTimer.unref?.()

      this.#notifyObservers({
        event: 'start',
        session_id: entry.sessionId,
        window_id: entry.windowId,
        path: entry.path,
        started_at: entry.startedAt,
        format: 'mov',
      })

      return {
        session_id: entry.sessionId,
        window_id: entry.windowId,
        path: entry.path,
        format: 'mov',
        fps: entry.fps,
        max_duration_ms: entry.maxDurationMs,
        max_bytes: entry.maxBytes,
        started_at: entry.startedAt,
      }
    } catch (err) {
      await rollbackStart(entry.abortReasonDuringStart === 'session_ended')
      throw err
    } finally {
      entry.resolveStartDone?.()
    }
  }

  /**
   * Stop a matching active recording or retrieve a matching unconsumed auto-stopped summary.
   * Selection is deterministic and runs before session/window lookup so stopped windows and
   * ended sessions remain retrievable.
   */
  async stop(
    filter: StopRecordingFilter,
    artifacts?: ArtifactPublisher,
  ): Promise<RecordingStopSummary & Partial<ArtifactPublication>> {
    this.#expireCompleted()

    const activeMatches = [...this.#active.values()].filter(
      (e) => !e.stopClaimed && matchesFilter(e, filter),
    )
    if (activeMatches.length > 1) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        'Multiple active recordings match; pass sessionId and/or windowId/windowTitle/windowIndex to disambiguate.',
        {
          candidates: activeMatches.map((m) => ({
            session_id: m.sessionId,
            window_id: m.windowId,
            window_title: m.windowTitle,
            window_index: m.windowIndex,
          })),
        },
      )
    }

    const activeTarget = activeMatches[0]
    if (activeMatches.length === 1 && activeTarget !== undefined) {
      const target = activeTarget
      // Claim consumption synchronously so concurrent stop() calls cannot both succeed.
      target.stopClaimed = true
      if (target.state === 'starting' && target.startDone !== undefined) {
        await target.startDone
        // If start failed and rolled back, fall through to RECORDING_NOT_ACTIVE.
        if (
          this.#active.get(target.slotKey) !== target &&
          !this.#completed.has(target.recordingId) &&
          target.finalizePromise === undefined
        ) {
          throw new StagewrightError(
            'RECORDING_NOT_ACTIVE',
            'No matching video recording is active; startup did not complete.',
          )
        }
      }
      const record = await this.#finalize(target, 'manual', { retainCompleted: false })
      // If a background auto-stop raced and stored it in #completed, consume it now.
      this.#deleteCompleted(target.recordingId)
      return this.#publishAndConsume(record, artifacts)
    }

    const completedMatches = [...this.#completed.values()].filter((e) => matchesFilter(e, filter))
    if (completedMatches.length > 1) {
      throw new StagewrightError(
        'BAD_ARGUMENT',
        'Multiple completed recordings await retrieval; pass sessionId and/or windowId/windowTitle/windowIndex to disambiguate.',
        {
          candidates: completedMatches.map((m) => ({
            session_id: m.sessionId,
            window_id: m.windowId,
            window_title: m.windowTitle,
            window_index: m.windowIndex,
          })),
        },
      )
    }
    const completedEntry = completedMatches[0]
    if (completedMatches.length === 1 && completedEntry !== undefined) {
      this.#deleteCompleted(completedEntry.recordingId)
      return this.#publishAndConsume(completedEntry.record, artifacts)
    }

    throw new StagewrightError(
      'RECORDING_NOT_ACTIVE',
      'No matching video recording is active or awaiting retrieval.',
      { ...filter },
    )
  }

  /** Finalize active recordings for a session that is ending (fast disk-only path). */
  async onSessionEnding(sessionId: string): Promise<void> {
    const tasks: Promise<unknown>[] = []
    for (const entry of [...this.#active.values()]) {
      if (entry.sessionId !== sessionId) continue
      if (entry.state === 'starting') {
        entry.abortedDuringStart = true
        entry.abortReasonDuringStart = 'session_ended'
        continue
      }
      tasks.push(
        this.#finalize(entry, 'session_ended', {
          fastSessionEnd: true,
          retainCompleted: !this.#closed,
          skipArtifactBuffer: this.#closed,
        }),
      )
    }
    if (tasks.length > 0) await Promise.allSettled(tasks)
  }

  /** Fallback hook for session removal if `onSessionEnding` did not fire. Does not clear `#completed`. */
  async onSessionEnd(sessionId: string): Promise<void> {
    await this.onSessionEnding(sessionId)
  }

  /** Finalize every remaining recording and await all in-flight disk writes before server exit. */
  async closeAll(): Promise<void> {
    this.#closed = true
    const tasks: Promise<unknown>[] = []
    for (const entry of [...this.#active.values()]) {
      if (entry.state === 'starting') {
        entry.abortedDuringStart = true
        entry.abortReasonDuringStart = 'session_ended'
        if (entry.startDone !== undefined) tasks.push(entry.startDone)
        continue
      }
      tasks.push(
        this.#finalize(entry, 'session_ended', {
          fastSessionEnd: true,
          retainCompleted: false,
          skipArtifactBuffer: true,
        }),
      )
    }
    if (tasks.length > 0) await Promise.allSettled(tasks)
    if (this.#inflightFinalizations.size > 0) {
      await Promise.allSettled([...this.#inflightFinalizations])
    }
    for (const id of [...this.#completed.keys()]) this.#deleteCompleted(id)
    this.#syncSessionEndingSubscription()
  }

  #syncSessionEndingSubscription(): void {
    if (this.#active.size > 0 && !this.#closed) {
      if (this.#unsubSessionEnding === undefined && this.#subscribeSessionEnding !== undefined) {
        this.#unsubSessionEnding = this.#subscribeSessionEnding((sessionId) =>
          this.onSessionEnding(sessionId),
        )
      }
    } else if (this.#unsubSessionEnding !== undefined) {
      this.#unsubSessionEnding()
      this.#unsubSessionEnding = undefined
    }
  }

  #assertNotAbortedDuringStart(entry: ActiveRecording): void {
    if (!entry.abortedDuringStart) return
    throw new StagewrightError(
      entry.abortReasonDuringStart === 'session_ended' ? 'NOT_RUNNING' : 'OPERATION_CANCELLED',
      'Recording startup was aborted because the window or session ended.',
      { session_id: entry.sessionId, window_id: entry.windowId },
    )
  }

  async #onFrame(entry: ActiveRecording, frame: ScreencastFrame): Promise<void> {
    if (entry.state !== 'active') return
    const arrivalMs = this.#now()
    const fallbackSize = fallbackDimensionsOf(frame)

    if (
      entry.lastAcceptedArrivalMs !== undefined &&
      arrivalMs - entry.lastAcceptedArrivalMs < entry.minFrameIntervalMs
    ) {
      // Lazy decode: stash base64 and drop any superseded pending frame without decoding it.
      if (entry.pendingFrame !== undefined) entry.droppedFrames += 1
      entry.pendingFrame = {
        dataBase64: frame.dataBase64,
        arrivalMs,
        ...(fallbackSize !== undefined ? { fallbackSize } : {}),
      }
      if (entry.pendingTimer === undefined) {
        const delayMs = Math.max(
          1,
          Math.ceil(entry.minFrameIntervalMs - (arrivalMs - entry.lastAcceptedArrivalMs)),
        )
        entry.pendingTimer = setTimeout(() => {
          entry.pendingTimer = undefined
          void this.#flushPendingTimer(entry).catch(() => undefined)
        }, delayMs)
        entry.pendingTimer.unref?.()
      }
      return
    }

    // Cancel any stale pending frame superseded by a freshly eligible frame.
    if (entry.pendingFrame !== undefined) {
      entry.droppedFrames += 1
      entry.pendingFrame = undefined
    }
    if (entry.pendingTimer !== undefined) {
      clearTimeout(entry.pendingTimer)
      entry.pendingTimer = undefined
    }

    entry.lastAcceptedArrivalMs = arrivalMs
    const bytes = Buffer.from(frame.dataBase64, 'base64')
    await this.#enqueueFrameWrite(entry, bytes, arrivalMs, fallbackSize)
  }

  async #flushPendingTimer(entry: ActiveRecording): Promise<void> {
    if (entry.state !== 'active') return
    const pending = entry.pendingFrame
    if (pending === undefined) return
    entry.pendingFrame = undefined
    entry.lastAcceptedArrivalMs = this.#now()
    const bytes = Buffer.from(pending.dataBase64, 'base64')
    await this.#enqueueFrameWrite(entry, bytes, pending.arrivalMs, pending.fallbackSize)
  }

  async #enqueueFrameWrite(
    entry: ActiveRecording,
    bytes: Buffer,
    timestampMs: number,
    fallbackSize?: FrameDimensions,
  ): Promise<void> {
    let autoStopReason: RecordingStopReason | undefined
    const step = entry.writeChain.then(async () => {
      if (entry.state !== 'active' || entry.writer === undefined) return
      const res = await entry.writer.appendFrame(bytes, timestampMs, fallbackSize)
      if (!res.accepted) {
        if (res.reason === 'invalid_frame') {
          entry.droppedFrames += 1
          return
        }
        // Stop accepting further frames synchronously; finalize runs outside writeChain.
        entry.state = 'finalizing'
        entry.pendingAutoStopReason = res.reason
        autoStopReason = res.reason
      }
    })
    entry.writeChain = step.catch(() => undefined)
    await step
    if (autoStopReason !== undefined) {
      void this.#finalize(entry, autoStopReason, { retainCompleted: true }).catch(() => undefined)
    }
  }

  #finalize(
    entry: ActiveRecording,
    requestedReason: RecordingStopReason,
    opts: {
      readonly fastSessionEnd?: boolean
      readonly retainCompleted: boolean
      readonly skipArtifactBuffer?: boolean
    },
  ): Promise<FinalizedRecord> {
    if (entry.finalizePromise !== undefined) return entry.finalizePromise

    const reason = entry.pendingAutoStopReason ?? requestedReason
    entry.state = 'finalizing'
    this.#clearTimers(entry)

    const work = this.#runFinalize(entry, reason, opts)
    entry.finalizePromise = work
    this.#inflightFinalizations.add(work)
    const removeInflight = (): void => {
      this.#inflightFinalizations.delete(work)
    }
    work.then(removeInflight, removeInflight)
    return work
  }

  async #runFinalize(
    entry: ActiveRecording,
    reason: RecordingStopReason,
    opts: {
      readonly fastSessionEnd?: boolean
      readonly retainCompleted: boolean
      readonly skipArtifactBuffer?: boolean
    },
  ): Promise<FinalizedRecord> {
    let finalizedOk = false
    try {
      const handle = entry.handle
      entry.handle = undefined
      if (handle !== undefined) {
        if (opts.fastSessionEnd === true) {
          void handle.stop().catch(() => undefined)
        } else {
          await handle.stop().catch(() => undefined)
        }
      }

      await entry.writeChain

      const writer = entry.writer
      const pending = entry.pendingFrame
      entry.pendingFrame = undefined

      // Flush a settled throttled frame unless we already stopped on max_bytes or frame_size_changed.
      if (
        writer !== undefined &&
        pending !== undefined &&
        reason !== 'max_bytes' &&
        reason !== 'frame_size_changed'
      ) {
        const pendingBytes = Buffer.from(pending.dataBase64, 'base64')
        const res = await writer.appendFrame(pendingBytes, pending.arrivalMs, pending.fallbackSize)
        if (!res.accepted) {
          entry.droppedFrames += 1
        }
      }

      // Live-window zero-frame fallback: capture one JPEG frame if the window is still alive.
      if (
        writer !== undefined &&
        writer.frameCount === 0 &&
        opts.fastSessionEnd !== true &&
        (reason === 'manual' || reason === 'max_duration')
      ) {
        try {
          const shot = await entry.session.screenshot(
            { kind: 'id', id: entry.windowId },
            { format: 'jpeg', quality: entry.quality },
          )
          if (shot.length > 0) {
            await writer.appendFrame(shot, this.#now())
          }
        } catch {
          // Window may have closed or screenshot failed; fall through to zero-frame abort.
        }
      }

      const endedAt = this.#now()
      const maxArtifactBytes =
        opts.skipArtifactBuffer === true ? undefined : this.#maxArtifactBytes()
      const finalized =
        writer !== undefined
          ? await writer.finalize(endedAt, {
              ...(maxArtifactBytes !== undefined ? { captureMaxBytes: maxArtifactBytes } : {}),
            })
          : ({ finalized: false, bytes: 0, frames: 0, durationMs: 0 } as const)

      let record: FinalizedRecord
      if (!finalized.finalized) {
        record = {
          summary: {
            session_id: entry.sessionId,
            window_id: entry.windowId,
            path: null,
            bytes: 0,
            duration_ms: 0,
            frames: 0,
            dropped_frames: entry.droppedFrames,
            format: 'mov',
            stopped_reason: reason,
            started_at: entry.startedAt,
            ended_at: endedAt,
            warning: zeroFrameWarning(reason),
          },
        }
      } else {
        const summary: RecordingStopSummary = {
          session_id: entry.sessionId,
          window_id: entry.windowId,
          path: finalized.path,
          bytes: finalized.bytes,
          duration_ms: finalized.durationMs,
          frames: finalized.frames,
          dropped_frames: entry.droppedFrames,
          format: 'mov',
          width: finalized.width,
          height: finalized.height,
          stopped_reason: reason,
          started_at: entry.startedAt,
          ended_at: endedAt,
          content_sha256: finalized.contentSha256,
        }
        record = {
          summary,
          ...(finalized.capturedBytes !== undefined
            ? { artifactBytes: finalized.capturedBytes }
            : maxArtifactBytes !== undefined && finalized.bytes > maxArtifactBytes
              ? { artifactUnavailable: 'too_large' as const }
              : {}),
        }
      }

      finalizedOk = true
      if (this.#active.get(entry.slotKey) === entry) {
        this.#active.delete(entry.slotKey)
        this.#syncSessionEndingSubscription()
      }

      if (opts.retainCompleted && !this.#closed && !entry.stopClaimed) {
        this.#storeCompleted(entry, record)
      }

      this.#notifyObservers({
        event: 'stop',
        session_id: record.summary.session_id,
        window_id: record.summary.window_id,
        path: record.summary.path,
        started_at: record.summary.started_at,
        ended_at: record.summary.ended_at,
        duration_ms: record.summary.duration_ms,
        bytes: record.summary.bytes,
        frames: record.summary.frames,
        format: 'mov',
        stopped_reason: record.summary.stopped_reason,
      })

      return record
    } finally {
      if (!finalizedOk && entry.writer !== undefined) {
        await entry.writer.abort()
      }
      if (this.#active.get(entry.slotKey) === entry) {
        this.#active.delete(entry.slotKey)
        this.#syncSessionEndingSubscription()
      }
      if (entry.finalizePromise !== undefined) {
        this.#inflightFinalizations.delete(entry.finalizePromise)
      }
    }
  }

  #storeCompleted(entry: ActiveRecording, record: FinalizedRecord): void {
    this.#expireCompleted()
    if (record.artifactBytes !== undefined) {
      const size = record.artifactBytes.byteLength
      if (size > MAX_HANDOFF_BUFFER_BYTES) {
        record.artifactBytes = undefined
        record.artifactUnavailable = 'capacity'
      } else {
        while (this.#bufferedBytes + size > MAX_HANDOFF_BUFFER_BYTES) {
          let evicted = false
          for (const existing of this.#completed.values()) {
            if (existing.record.artifactBytes !== undefined) {
              this.#bufferedBytes -= existing.record.artifactBytes.byteLength
              existing.record.artifactBytes = undefined
              existing.record.artifactUnavailable = 'capacity'
              evicted = true
              break
            }
          }
          if (!evicted) break
        }
        this.#bufferedBytes += size
      }
    }

    while (this.#completed.size >= MAX_COMPLETED_SUMMARIES) {
      const oldestKey = this.#completed.keys().next().value
      if (oldestKey === undefined) break
      this.#deleteCompleted(oldestKey)
    }

    this.#completed.set(entry.recordingId, {
      recordingId: entry.recordingId,
      sessionId: entry.sessionId,
      windowId: entry.windowId,
      windowTitle: entry.windowTitle,
      windowIndex: entry.windowIndex,
      completedAt: this.#now(),
      record,
    })
  }

  #deleteCompleted(recordingId: string): void {
    const existing = this.#completed.get(recordingId)
    if (existing === undefined) return
    if (existing.record.artifactBytes !== undefined) {
      this.#bufferedBytes -= existing.record.artifactBytes.byteLength
    }
    this.#completed.delete(recordingId)
  }

  #expireCompleted(): void {
    const cutoff = this.#now() - COMPLETED_SUMMARY_TTL_MS
    for (const [id, entry] of this.#completed) {
      if (entry.completedAt < cutoff) this.#deleteCompleted(id)
    }
  }

  #publishAndConsume(
    record: FinalizedRecord,
    artifacts?: ArtifactPublisher,
  ): RecordingStopSummary & Partial<ArtifactPublication> {
    const bytes = record.artifactBytes
    record.artifactBytes = undefined

    if (artifacts === undefined || record.summary.path === null) {
      return record.summary
    }
    if (bytes !== undefined) {
      return {
        ...record.summary,
        ...artifacts.publish(bytes, 'video/quicktime', path.basename(record.summary.path)),
      }
    }
    if (record.artifactUnavailable !== undefined) {
      return { ...record.summary, artifact_unavailable: record.artifactUnavailable }
    }
    if (record.summary.bytes > artifacts.maxArtifactBytes) {
      return { ...record.summary, artifact_unavailable: 'too_large' }
    }
    return { ...record.summary, artifact_unavailable: 'capacity' }
  }

  #clearTimers(entry: ActiveRecording): void {
    if (entry.durationTimer !== undefined) {
      clearTimeout(entry.durationTimer)
      entry.durationTimer = undefined
    }
    if (entry.pendingTimer !== undefined) {
      clearTimeout(entry.pendingTimer)
      entry.pendingTimer = undefined
    }
  }

  #notifyObservers(event: RecordingEvent): void {
    for (const observer of this.#observers) {
      try {
        observer(event)
      } catch {
        // Recording observers are best-effort and must never fail recording lifecycle.
      }
    }
  }
}
