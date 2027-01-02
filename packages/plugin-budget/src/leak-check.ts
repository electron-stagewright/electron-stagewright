/**
 * Orchestration for `budget_memory_leak_check`: warmup, baseline capture, repeated action loop,
 * post-action capture, streaming diff, cancellation, timeout decoupling, and private temp cleanup.
 *
 * @module
 */

import { chmod, mkdir, mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  StagewrightError,
  type HeapSnapshotResult,
  type HeapSnapshotTarget,
  type TransportSession,
} from '@electron-stagewright/core'
import { reloadWindowAndWait } from '@electron-stagewright/core/plugin-sdk'

import {
  HeapSnapshotParseError,
  diffHeapSnapshots,
  summarizeHeapSnapshot,
  type HeapSnapshotSummary,
} from './heap-snapshot.js'

/** Discriminated action executed during warmup and repetitions. */
export type LeakCheckAction =
  | { readonly kind: 'click'; readonly selector: string }
  | {
      readonly kind: 'click_sequence'
      readonly selectors: readonly string[]
      readonly delayMs: number
    }
  | { readonly kind: 'reload'; readonly ignoreCache?: boolean | undefined }
  | { readonly kind: 'renderer_eval'; readonly code: string }
  | { readonly kind: 'main_eval'; readonly code: string }

/** Which process(es) to snapshot and diff. */
export type LeakCheckTarget = 'renderer' | 'main' | 'both'

/** One constructor candidate formatted for the MCP JSON envelope. */
export interface LeakCheckCandidateRow {
  readonly constructor: string
  readonly before_count: number
  readonly after_count: number
  readonly count_delta: number
  readonly before_size_bytes: number
  readonly after_size_bytes: number
  readonly size_delta_bytes: number
}

/** Per-target diff summary returned in the `budget_memory_leak_check` result. */
export interface LeakCheckTargetReport {
  readonly suspect: boolean
  readonly before_total_nodes: number
  readonly after_total_nodes: number
  readonly before_total_size_bytes: number
  readonly after_total_size_bytes: number
  readonly total_size_delta_bytes: number
  readonly baseline_bytes: number
  readonly after_bytes: number
  readonly capture_duration_ms: number
  readonly candidates: readonly LeakCheckCandidateRow[]
  readonly baseline_path?: string
  readonly after_path?: string
}

/** Structured result returned by {@link runMemoryLeakCheck}. */
export interface MemoryLeakCheckReport {
  readonly session_id: string
  readonly target: LeakCheckTarget
  readonly surface_id?: string
  readonly warmup: number
  readonly repetitions: number
  readonly min_count_delta: number
  readonly suspect: boolean
  readonly targets: {
    readonly renderer?: LeakCheckTargetReport
    readonly main?: LeakCheckTargetReport
  }
  readonly snapshot_dir?: string
  readonly note: string
}

/** Raised when a captured `.heapsnapshot` cannot be parsed. */
export class LeakCheckSnapshotInvalidError extends Error {
  public override readonly name = 'LeakCheckSnapshotInvalidError'
}

/** Options accepted by {@link runMemoryLeakCheck}. */
export interface RunMemoryLeakCheckOptions {
  readonly sessionId: string
  readonly session: TransportSession
  readonly target: LeakCheckTarget
  readonly action: LeakCheckAction
  readonly warmup: number
  readonly repetitions: number
  readonly settleMs: number
  readonly timeoutMs: number
  readonly maxSnapshotMb: number
  readonly snapshotTimeoutMs: number
  readonly minCountDelta: number
  readonly maxCandidates: number
  readonly keepSnapshots: boolean
  readonly snapshotDir?: string
  readonly signal?: AbortSignal
  readonly onCancel?: (cleanup: () => void | Promise<void>) => () => void
  readonly clearSnapshots: () => void
  readonly now?: () => number
  /**
   * Called if a `takeHeapSnapshot` call does not settle before its timeout/abort expires.
   * Ownership of `workDir` cleanup transfers to the callback once the abandoned promise settles.
   */
  readonly onAbandonedCapture: (capture: Promise<unknown>, workDir: string) => void
}

const CLICK_STEP_CAP_MS = 10_000
const RELOAD_STEP_CAP_MS = 15_000
const EVAL_STEP_CAP_MS = 15_000
const RM_RETRY_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const

export const LEAK_CHECK_NOTE =
  'V8 garbage collection is non-deterministic; reported constructors are leak candidates, not confirmed leaks. On Playwright main-process targets, console.log handles may retain logged objects.'

function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted()
    return Promise.resolve()
  }
  if (signal?.aborted === true) return Promise.reject(signal.reason)
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function removeWorkDir(dir: string): Promise<void> {
  await rm(dir, RM_RETRY_OPTS).catch(() => undefined)
}

/**
 * Remove a snapshot temp directory with cross-OS retry options (tolerates Windows EBUSY/EPERM).
 */
export async function cleanupSnapshotDir(dir: string): Promise<void> {
  await removeWorkDir(dir)
}

/**
 * Execute warmup -> settle -> baseline snapshot(s) -> repetitions -> settle -> after snapshot(s)
 * and diff retained constructors across the requested process target(s).
 */
export async function runMemoryLeakCheck(
  opts: RunMemoryLeakCheckOptions,
): Promise<MemoryLeakCheckReport> {
  const now = opts.now ?? Date.now
  const startedAt = now()
  const deadline = startedAt + opts.timeoutMs
  const maxBytes = opts.maxSnapshotMb * 1024 * 1024
  const targets: readonly HeapSnapshotTarget[] =
    opts.target === 'both' ? ['renderer', 'main'] : [opts.target]

  const budgetController = new AbortController()
  const externalSignal = opts.signal
  const onExternalAbort = (): void => {
    budgetController.abort(externalSignal?.reason ?? new StagewrightError('OPERATION_CANCELLED'))
  }
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      onExternalAbort()
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  const budgetTimer = setTimeout(() => {
    budgetController.abort(
      new StagewrightError(
        'OPERATION_TIMEOUT',
        `budget_memory_leak_check exceeded timeoutMs (${opts.timeoutMs}ms).`,
        { timeoutMs: opts.timeoutMs },
      ),
    )
  }, opts.timeoutMs)
  budgetTimer.unref?.()

  const combinedSignal = budgetController.signal
  const remainingMs = (): number => Math.max(0, deadline - now())
  const checkBudget = (): number => {
    combinedSignal.throwIfAborted()
    const left = remainingMs()
    if (left <= 0) {
      throw new StagewrightError(
        'OPERATION_TIMEOUT',
        `budget_memory_leak_check exceeded timeoutMs (${opts.timeoutMs}ms).`,
        { timeoutMs: opts.timeoutMs },
      )
    }
    return left
  }

  let workDir: string | undefined
  let succeeded = false
  let inCapture = false
  let ownershipTransferred = false
  let unregisterCancel: (() => void) | undefined

  try {
    checkBudget()

    // Reload pre-flight: allow top-level window roots (Playwright 'window' and CDP top-level 'other')
    // while rejecting child frames and webviews.
    let reloadWindowId: string | undefined
    if (opts.action.kind === 'reload') {
      const surface = await opts.session.activeSurface()
      const isTopLevelWindow =
        surface.parentId === undefined && surface.kind !== 'frame' && surface.kind !== 'webview'
      if (!isTopLevelWindow) {
        throw new StagewrightError(
          'SURFACE_UNSUPPORTED',
          `reload action requires a top-level window surface; active surface "${surface.id}" is "${surface.kind}".`,
          { surfaceId: surface.id, kind: surface.kind },
        )
      }
      const windows = await opts.session.windowsList()
      reloadWindowId = (windows.find((w) => w.focused) ?? windows[0])?.id
      if (reloadWindowId === undefined) {
        throw new StagewrightError('REF_NOT_FOUND', 'No Electron window available to reload.')
      }
    }

    // Pin renderer surface up front when renderer_eval runs so every eval cycle stays on it.
    let pinnedSurfaceId: string | undefined
    if (opts.action.kind === 'renderer_eval') {
      pinnedSurfaceId = (await opts.session.activeSurface()).id
    }

    // Create a fresh private 0o700 working directory (even inside caller-supplied snapshotDir).
    if (opts.keepSnapshots && opts.snapshotDir !== undefined) {
      await mkdir(opts.snapshotDir, { recursive: true })
      workDir = await mkdtemp(path.join(opts.snapshotDir, 'sw-leak-'))
    } else {
      workDir = await mkdtemp(path.join(tmpdir(), 'sw-leak-'))
    }
    if (process.platform !== 'win32') {
      await chmod(workDir, 0o700)
    }
    const dirForCleanup = workDir
    unregisterCancel = opts.onCancel?.(() => {
      if (!inCapture && !ownershipTransferred) {
        return removeWorkDir(dirForCleanup)
      }
      return undefined
    })

    const runAction = async (): Promise<void> => {
      const left = checkBudget()
      switch (opts.action.kind) {
        case 'click': {
          await opts.session.click(opts.action.selector, {
            timeoutMs: Math.min(CLICK_STEP_CAP_MS, left),
          })
          return
        }
        case 'click_sequence': {
          const selectors = opts.action.selectors
          for (let i = 0; i < selectors.length; i += 1) {
            const selector = selectors[i]
            if (selector === undefined) continue
            const stepLeft = checkBudget()
            await opts.session.click(selector, {
              timeoutMs: Math.min(CLICK_STEP_CAP_MS, stepLeft),
            })
            if (i < selectors.length - 1 && opts.action.delayMs > 0) {
              await sleepAbortable(Math.min(opts.action.delayMs, checkBudget()), combinedSignal)
            }
          }
          return
        }
        case 'reload': {
          if (reloadWindowId === undefined) {
            throw new StagewrightError('REF_NOT_FOUND', 'No Electron window available to reload.')
          }
          const stepBudget = Math.min(RELOAD_STEP_CAP_MS, left)
          const res = await reloadWindowAndWait(opts.session, {
            windowId: reloadWindowId,
            ignoreCache: opts.action.ignoreCache === true,
            readyTimeoutMs: stepBudget,
            signal: combinedSignal,
            now,
            onReloadIssued: opts.clearSnapshots,
          })
          if (!res.rendererReady) {
            throw new StagewrightError(
              'WAIT_TIMEOUT',
              'Reloaded window did not become ready within the remaining budget.',
              { windowId: reloadWindowId, reloaded: res.reloaded },
            )
          }
          return
        }
        case 'renderer_eval': {
          const stepBudget = Math.min(EVAL_STEP_CAP_MS, left)
          await raceStep(
            opts.session.evaluate(
              'renderer',
              opts.action.code,
              undefined,
              pinnedSurfaceId !== undefined ? { expectedSurfaceId: pinnedSurfaceId } : undefined,
            ),
            stepBudget,
            combinedSignal,
            () =>
              new StagewrightError(
                'EVAL_TIMEOUT',
                `Renderer action eval exceeded ${stepBudget}ms.`,
                { timeoutMs: stepBudget },
              ),
          )
          return
        }
        case 'main_eval': {
          const stepBudget = Math.min(EVAL_STEP_CAP_MS, left)
          await raceStep(
            opts.session.evaluate('main', opts.action.code),
            stepBudget,
            combinedSignal,
            () =>
              new StagewrightError('EVAL_TIMEOUT', `Main action eval exceeded ${stepBudget}ms.`, {
                timeoutMs: stepBudget,
              }),
          )
          return
        }
      }
    }

    const captureOne = async (
      target: HeapSnapshotTarget,
      phase: 'baseline' | 'after',
      expectedSurfaceId: string | undefined,
    ): Promise<{ readonly capture: HeapSnapshotResult; readonly summary: HeapSnapshotSummary }> => {
      const left = checkBudget()
      const stepTimeoutMs = Math.min(opts.snapshotTimeoutMs, left)
      const activeWorkDir = workDir
      if (activeWorkDir === undefined || opts.session.takeHeapSnapshot === undefined) {
        throw new StagewrightError(
          'TRANSPORT_UNSUPPORTED',
          'Session does not support heap snapshot capture.',
        )
      }
      const outputPath = path.join(activeWorkDir, `${phase}-${target}.heapsnapshot`)

      const captureController = new AbortController()
      const onBudgetAbort = (): void => captureController.abort(combinedSignal.reason)
      combinedSignal.addEventListener('abort', onBudgetAbort, { once: true })

      let settled = false
      let abandonedUnderlying: Promise<void> | undefined
      // Mark synchronously before invoking takeHeapSnapshot so synchronous onCancel callbacks
      // during abort never race removeWorkDir against an active capture.
      inCapture = true
      const rawCapture = opts.session
        .takeHeapSnapshot(target, {
          outputPath,
          maxBytes,
          timeoutMs: stepTimeoutMs,
          signal: captureController.signal,
          ...(target === 'renderer' && expectedSurfaceId !== undefined
            ? { expectedSurfaceId }
            : {}),
          onAbandoned: (underlying) => {
            abandonedUnderlying = underlying
          },
        })
        .finally(() => {
          settled = true
        })

      let capture: HeapSnapshotResult
      try {
        capture = await raceCapture(rawCapture, stepTimeoutMs, combinedSignal, () => {
          const err =
            remainingMs() <= 0
              ? new StagewrightError(
                  'OPERATION_TIMEOUT',
                  `budget_memory_leak_check exceeded timeoutMs (${opts.timeoutMs}ms) during ${phase} ${target} heap snapshot.`,
                  { target, phase, timeoutMs: opts.timeoutMs },
                )
              : new StagewrightError(
                  'CDP_TIMEOUT',
                  `Heap snapshot (${target}/${phase}) exceeded snapshotTimeoutMs (${stepTimeoutMs}ms).`,
                  { target, phase, timeoutMs: stepTimeoutMs },
                )
          captureController.abort(err)
          return err
        })
      } catch (err) {
        if (abandonedUnderlying !== undefined || !settled) {
          ownershipTransferred = true
          opts.onAbandonedCapture(abandonedUnderlying ?? rawCapture, activeWorkDir)
        }
        throw err
      } finally {
        inCapture = false
        combinedSignal.removeEventListener('abort', onBudgetAbort)
      }

      checkBudget()
      let summary: HeapSnapshotSummary
      try {
        summary = await summarizeHeapSnapshot(capture.path)
      } catch (err) {
        if (err instanceof HeapSnapshotParseError) {
          throw new LeakCheckSnapshotInvalidError(err.message)
        }
        throw err
      }
      // Drop the baseline file early when not keeping snapshots to halve peak disk usage.
      if (!opts.keepSnapshots && phase === 'baseline') {
        await unlink(capture.path).catch(() => undefined)
      }
      return { capture, summary }
    }

    // 1. Warmup cycles (primes V8 ICs and one-time lazy allocations).
    for (let i = 0; i < opts.warmup; i += 1) {
      await runAction()
    }

    // 2. Settle before baseline GC + snapshot so async native teardown finishes.
    if (opts.settleMs > 0) {
      await sleepAbortable(Math.min(opts.settleMs, checkBudget()), combinedSignal)
    }
    checkBudget()

    // 3. Pin renderer surface before baseline capture (re-checked on both snapshots).
    if (targets.includes('renderer') && pinnedSurfaceId === undefined) {
      pinnedSurfaceId = (await opts.session.activeSurface()).id
    }

    // 4. Baseline snapshot(s).
    const baselines = new Map<
      HeapSnapshotTarget,
      { readonly capture: HeapSnapshotResult; readonly summary: HeapSnapshotSummary }
    >()
    for (const target of targets) {
      baselines.set(target, await captureOne(target, 'baseline', pinnedSurfaceId))
    }

    // 5. Measured repetition cycles.
    for (let i = 0; i < opts.repetitions; i += 1) {
      await runAction()
    }

    // 6. Settle before after-snapshot GC + capture.
    if (opts.settleMs > 0) {
      await sleepAbortable(Math.min(opts.settleMs, checkBudget()), combinedSignal)
    }
    checkBudget()

    // 7. After snapshot(s) + diff.
    const reports: {
      renderer?: LeakCheckTargetReport
      main?: LeakCheckTargetReport
    } = {}
    let anySuspect = false

    for (const target of targets) {
      const before = baselines.get(target)
      if (before === undefined) continue
      const after = await captureOne(target, 'after', pinnedSurfaceId)
      const diff = diffHeapSnapshots(before.summary, after.summary, {
        minCountDelta: opts.minCountDelta,
        maxCandidates: opts.maxCandidates,
      })
      const targetSuspect = diff.candidates.length > 0
      if (targetSuspect) anySuspect = true

      reports[target] = {
        suspect: targetSuspect,
        before_total_nodes: diff.beforeTotalNodes,
        after_total_nodes: diff.afterTotalNodes,
        before_total_size_bytes: diff.beforeTotalSizeBytes,
        after_total_size_bytes: diff.afterTotalSizeBytes,
        total_size_delta_bytes: diff.totalSizeDeltaBytes,
        baseline_bytes: before.capture.bytes,
        after_bytes: after.capture.bytes,
        capture_duration_ms: before.capture.durationMs + after.capture.durationMs,
        candidates: diff.candidates.map((c) => ({
          constructor: c.constructor,
          before_count: c.beforeCount,
          after_count: c.afterCount,
          count_delta: c.countDelta,
          before_size_bytes: c.beforeSizeBytes,
          after_size_bytes: c.afterSizeBytes,
          size_delta_bytes: c.sizeDeltaBytes,
        })),
        ...(opts.keepSnapshots
          ? { baseline_path: before.capture.path, after_path: after.capture.path }
          : {}),
      }
    }

    succeeded = true
    return {
      session_id: opts.sessionId,
      target: opts.target,
      ...(pinnedSurfaceId !== undefined ? { surface_id: pinnedSurfaceId } : {}),
      warmup: opts.warmup,
      repetitions: opts.repetitions,
      min_count_delta: opts.minCountDelta,
      suspect: anySuspect,
      targets: reports,
      ...(opts.keepSnapshots && workDir !== undefined ? { snapshot_dir: workDir } : {}),
      note: LEAK_CHECK_NOTE,
    }
  } finally {
    clearTimeout(budgetTimer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
    unregisterCancel?.()
    if (workDir !== undefined && !ownershipTransferred && !(opts.keepSnapshots && succeeded)) {
      await removeWorkDir(workDir)
    }
  }
}

function raceStep<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  makeTimeoutError: () => Error,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => {
      promise.catch(() => undefined)
      finish(() => reject(signal.reason))
    }
    const timer = setTimeout(
      () => {
        promise.catch(() => undefined)
        finish(() => reject(makeTimeoutError()))
      },
      Math.max(1, timeoutMs),
    )
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (err: unknown) => finish(() => reject(err)),
    )
  })
}

function raceCapture(
  promise: Promise<HeapSnapshotResult>,
  timeoutMs: number,
  signal: AbortSignal,
  makeTimeoutError: () => Error,
): Promise<HeapSnapshotResult> {
  return raceStep(promise, timeoutMs, signal, makeTimeoutError)
}
