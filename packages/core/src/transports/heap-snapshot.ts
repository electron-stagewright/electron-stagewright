/**
 * Shared V8 heap-snapshot capture seam for CDP, Injector, and Playwright transports.
 *
 * @module
 */

import { constants } from 'node:fs'
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises'

import { StagewrightError } from '../errors/registry.js'
import type { CdpConnection } from './cdp-connection.js'
import type { PWCdpSession } from './playwright-electron-api.js'
import type { HeapSnapshotOptions, HeapSnapshotResult } from './types-observe.js'

/** Fixed cleanup budget for `HeapProfiler.disable` in `finally` (never `remainingMs()`). */
const DISABLE_TIMEOUT_MS = 1_000
/** Upper bound on best-effort `Runtime.discardConsoleEntries`. */
const DISCARD_CONSOLE_TIMEOUT_MS = 2_000
/** Maximum time to wait for a pooled CDP connection to drain after a timed-out capture. */
const ABANDONED_DRAIN_CAP_MS = 30_000

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)

/** Per-connection lock preventing overlapping captures on a pooled CDP connection. */
const activeCdpCaptures = new WeakMap<object, Promise<void>>()

/** Structural CDP adapter shared by `CdpConnection` and `PWCdpSession`. */
export interface HeapCdpAdapter {
  /** Optional identity token for pooled connections so abandoned captures block overlaps until drained. */
  readonly connectionKey?: object
  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>
  subscribe(event: string, listener: (params: unknown) => void): () => void
  onDisconnect?(listener: () => void): () => void
}

/** Options accepted by {@link captureCdpHeapSnapshot}. */
export interface CaptureCdpHeapSnapshotOptions extends HeapSnapshotOptions {
  readonly transport: string
}

function asAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  const message = typeof reason === 'string' && reason.length > 0 ? reason : 'Operation aborted'
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(asAbortError(signal.reason))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(asAbortError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/**
 * Verify that `filePath` is a regular file (never a symlink) within `maxBytes`, returning its
 * byte size. Unlinks the file if it exceeds `maxBytes`.
 */
export async function verifySnapshotFile(
  filePath: string,
  maxBytes: number,
  transport: string,
): Promise<number> {
  const stat = await lstat(filePath)
  if (!stat.isFile()) {
    throw new StagewrightError(
      'INTERNAL_ERROR',
      'Heap snapshot output path is not a regular file.',
      { transport },
    )
  }
  if (stat.size > maxBytes) {
    await unlink(filePath).catch(() => undefined)
    throw new StagewrightError(
      'HEAP_SNAPSHOT_TOO_LARGE',
      `Heap snapshot size (${stat.size} bytes) exceeded maxBytes (${maxBytes} bytes).`,
      { transport, maxBytes, bytes: stat.size },
    )
  }
  return stat.size
}

/** Wrap a pooled {@link CdpConnection} as a {@link HeapCdpAdapter}. */
export function cdpConnectionHeapAdapter(conn: CdpConnection): HeapCdpAdapter {
  return {
    connectionKey: conn,
    send<T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      timeoutMs?: number,
    ): Promise<T> {
      return conn.send<T>(method, params, timeoutMs !== undefined ? { timeoutMs } : {})
    },
    subscribe(event: string, listener: (params: unknown) => void): () => void {
      return conn.on(event, listener)
    },
    onDisconnect(listener: () => void): () => void {
      return conn.onClose(listener)
    },
  }
}

/**
 * Wrap a Playwright {@link PWCdpSession} as a {@link HeapCdpAdapter} with timeout/abort racing.
 * Detaches the CDP session if a call hangs past its timeout or the signal aborts.
 */
export function pwCdpHeapAdapter(
  cdp: PWCdpSession,
  transport: string,
  signal?: AbortSignal,
): { readonly adapter: HeapCdpAdapter; readonly detach: () => Promise<void> } {
  let detached = false
  const detachOnce = async (): Promise<void> => {
    if (detached) return
    detached = true
    await cdp.detach().catch(() => undefined)
  }

  const adapter: HeapCdpAdapter = {
    send<T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      timeoutMs?: number,
    ): Promise<T> {
      if (detached) {
        return Promise.reject(
          new StagewrightError('CDP_DISCONNECTED', `CDP session detached before ${method}.`, {
            transport,
            method,
          }),
        )
      }
      const raw = cdp.send<T>(method, params)
      if (timeoutMs === undefined && signal === undefined) return raw
      return new Promise<T>((resolve, reject) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (fn: () => void): void => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          fn()
        }
        const onAbort = (): void => {
          finish(() => {
            void detachOnce()
            reject(asAbortError(signal?.reason))
          })
        }
        if (signal !== undefined) {
          if (signal.aborted) {
            raw.catch(() => undefined)
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }
        if (timeoutMs !== undefined) {
          timer = setTimeout(
            () => {
              finish(() => {
                void detachOnce()
                reject(
                  new StagewrightError(
                    'CDP_TIMEOUT',
                    `CDP ${method} did not respond in ${timeoutMs}ms.`,
                    { transport, method, timeoutMs },
                  ),
                )
              })
            },
            Math.max(1, timeoutMs),
          )
          timer.unref?.()
        }
        raw.then(
          (value) => finish(() => resolve(value)),
          (err: unknown) => finish(() => reject(err)),
        )
      })
    },
    subscribe(event: string, listener: (params: unknown) => void): () => void {
      if (cdp.on === undefined) {
        throw new StagewrightError(
          'TRANSPORT_UNSUPPORTED',
          'This Playwright CDP session does not support event listeners for heap snapshots.',
          { transport, capability: 'supportsRendererHeapSnapshot' },
        )
      }
      cdp.on(event, listener)
      return () => {
        cdp.off?.(event, listener)
      }
    },
  }

  return { adapter, detach: detachOnce }
}

/**
 * Capture a V8 heap snapshot over a {@link HeapCdpAdapter} into `opts.outputPath`.
 * Enforces console discard, forced GC, pre-flight heap-size check, streaming size/time bounds,
 * sequential flushing, `lstat` verification, and fixed-timeout `HeapProfiler.disable` cleanup.
 */
export async function captureCdpHeapSnapshot(
  adapter: HeapCdpAdapter,
  opts: CaptureCdpHeapSnapshotOptions,
): Promise<HeapSnapshotResult> {
  opts.signal?.throwIfAborted()
  const connKey = adapter.connectionKey
  if (connKey !== undefined && activeCdpCaptures.has(connKey)) {
    throw new StagewrightError(
      'RENDERER_BUSY',
      'A previous heap snapshot capture on this CDP connection is still finishing.',
      { transport: opts.transport, reason: 'HEAP_CAPTURE_IN_PROGRESS' },
    )
  }

  const startedAt = Date.now()
  const deadline = startedAt + opts.timeoutMs

  const checkRemaining = (method: string): number => {
    opts.signal?.throwIfAborted()
    const left = deadline - Date.now()
    if (left <= 0) {
      throw new StagewrightError('CDP_TIMEOUT', `Heap snapshot timed out before ${method}.`, {
        transport: opts.transport,
        method,
        timeoutMs: opts.timeoutMs,
      })
    }
    return left
  }

  let profilerEnabled = false
  let handle: FileHandle | undefined
  let fileCreated = false
  let succeeded = false
  let abandoned = false
  let disconnected = false
  let writeChain: Promise<void> = Promise.resolve()
  let streamError: Error | undefined
  let closed = false
  let unsubscribeChunks: (() => void) | undefined
  let unsubscribeDisconnect: (() => void) | undefined

  try {
    // 1. Discard console handles so DevTools console references do not masquerade as leaks.
    try {
      await raceWithAbort(
        adapter.send(
          'Runtime.discardConsoleEntries',
          undefined,
          Math.min(DISCARD_CONSOLE_TIMEOUT_MS, checkRemaining('Runtime.discardConsoleEntries')),
        ),
        opts.signal,
      )
    } catch {
      opts.signal?.throwIfAborted()
    }

    // 2. Enable HeapProfiler directly (never via cached conn.enable, since we disable in finally).
    await raceWithAbort(
      adapter.send('HeapProfiler.enable', undefined, checkRemaining('HeapProfiler.enable')),
      opts.signal,
    )
    profilerEnabled = true

    // 3. Force GC BEFORE measuring live heap so uncollected garbage neither inflates diffs nor
    // falsely trips maxBytes.
    await raceWithAbort(
      adapter.send(
        'HeapProfiler.collectGarbage',
        undefined,
        checkRemaining('HeapProfiler.collectGarbage'),
      ),
      opts.signal,
    )

    // 4. Pre-flight live heap-size check — fail fast before triggering stop-the-world snapshot.
    try {
      const usage = await raceWithAbort(
        adapter.send<{ usedSize?: number; totalSize?: number }>(
          'Runtime.getHeapUsage',
          undefined,
          checkRemaining('Runtime.getHeapUsage'),
        ),
        opts.signal,
      )
      if (typeof usage?.usedSize === 'number' && usage.usedSize > opts.maxBytes) {
        throw new StagewrightError(
          'HEAP_SNAPSHOT_TOO_LARGE',
          `Live V8 heap (${usage.usedSize} bytes) already exceeds maxBytes (${opts.maxBytes} bytes).`,
          { transport: opts.transport, maxBytes: opts.maxBytes, bytes: usage.usedSize },
        )
      }
    } catch (err) {
      if (
        err instanceof StagewrightError &&
        err.code === 'INTERNAL_ERROR' &&
        err.details?.['cdpCode'] !== undefined
      ) {
        // Target does not implement Runtime.getHeapUsage; rely on streaming byte cap below.
      } else {
        throw err
      }
    }

    // 5. Open exclusively with O_NOFOLLOW (when supported) and 0o600 permissions.
    handle = await open(opts.outputPath, EXCLUSIVE_WRITE_FLAGS, 0o600)
    fileCreated = true

    // 6. Stream chunks sequentially; stop writing immediately on size/time/abort breach.
    let bytesWritten = 0
    unsubscribeChunks = adapter.subscribe('HeapProfiler.addHeapSnapshotChunk', (params) => {
      if (streamError !== undefined || closed) return
      if (opts.signal?.aborted === true) {
        streamError = asAbortError(opts.signal.reason)
        return
      }
      if (Date.now() > deadline) {
        streamError = new StagewrightError(
          'CDP_TIMEOUT',
          `Heap snapshot streaming exceeded ${opts.timeoutMs}ms.`,
          { transport: opts.transport, timeoutMs: opts.timeoutMs },
        )
        return
      }
      const chunk = (params as { chunk?: unknown } | undefined)?.chunk
      if (typeof chunk !== 'string') return
      const buf = Buffer.from(chunk, 'utf8')
      bytesWritten += buf.byteLength
      if (bytesWritten > opts.maxBytes) {
        streamError = new StagewrightError(
          'HEAP_SNAPSHOT_TOO_LARGE',
          `Heap snapshot exceeded maxBytes (${opts.maxBytes} bytes).`,
          { transport: opts.transport, maxBytes: opts.maxBytes, bytes: bytesWritten },
        )
        return
      }
      writeChain = writeChain.then(async () => {
        if (streamError !== undefined || closed || handle === undefined) return
        try {
          await handle.write(buf)
        } catch (err) {
          streamError ??= err instanceof Error ? err : new Error(String(err))
        }
      })
    })
    unsubscribeDisconnect = adapter.onDisconnect?.(() => {
      disconnected = true
      streamError ??= new StagewrightError(
        'CDP_DISCONNECTED',
        'CDP connection closed during heap snapshot capture.',
        { transport: opts.transport },
      )
    })

    // 7. Trigger snapshot capture.
    const takeRaw = adapter.send(
      'HeapProfiler.takeHeapSnapshot',
      {
        reportProgress: false,
        treatGlobalObjectsAsRoots: true,
        captureNumericValue: false,
      },
      checkRemaining('HeapProfiler.takeHeapSnapshot'),
    )
    let takeResolved = false
    const takeTracked = takeRaw.then(
      () => {
        takeResolved = true
      },
      () => {
        takeResolved = true
      },
    )
    try {
      await raceWithAbort(takeRaw, opts.signal)
    } catch (err) {
      if (
        connKey !== undefined &&
        !disconnected &&
        (opts.signal?.aborted === true ||
          (err instanceof StagewrightError && err.code === 'CDP_TIMEOUT') ||
          !takeResolved)
      ) {
        abandoned = true
        const drainTimeoutMs = Math.max(
          DISABLE_TIMEOUT_MS,
          Math.min(opts.timeoutMs, ABANDONED_DRAIN_CAP_MS),
        )
        const drainDone = new Promise<void>((resolve) => {
          let done = false
          const finish = (): void => {
            if (done) return
            done = true
            unsubDrainDisconnect?.()
            resolve()
          }
          const unsubDrainDisconnect = adapter.onDisconnect?.(finish)
          void takeTracked
            .then(() =>
              adapter
                .send('HeapProfiler.disable', undefined, drainTimeoutMs)
                .catch(() => undefined),
            )
            .finally(finish)
        })
        const drained = drainDone.finally(async () => {
          await unlink(opts.outputPath).catch(() => undefined)
          if (activeCdpCaptures.get(connKey) === drained) {
            activeCdpCaptures.delete(connKey)
          }
        })
        activeCdpCaptures.set(connKey, drained)
        opts.onAbandoned?.(drained)
      }
      if (
        streamError instanceof StagewrightError &&
        streamError.code === 'HEAP_SNAPSHOT_TOO_LARGE'
      ) {
        throw streamError
      }
      throw err
    }

    // Flush any queued trailing chunk writes before closing the file descriptor.
    await writeChain
    closed = true
    await handle.close()
    handle = undefined

    if (streamError !== undefined) {
      throw streamError
    }

    const finalBytes = await verifySnapshotFile(opts.outputPath, opts.maxBytes, opts.transport)
    succeeded = true
    return {
      path: opts.outputPath,
      bytes: finalBytes,
      durationMs: Date.now() - startedAt,
    }
  } finally {
    unsubscribeChunks?.()
    unsubscribeDisconnect?.()
    await writeChain.catch(() => undefined)
    closed = true
    if (handle !== undefined) {
      await handle.close().catch(() => undefined)
      handle = undefined
    }
    if (!succeeded && fileCreated && !abandoned) {
      await unlink(opts.outputPath).catch(() => undefined)
    }
    if (profilerEnabled && !abandoned) {
      await adapter
        .send('HeapProfiler.disable', undefined, DISABLE_TIMEOUT_MS)
        .catch(() => undefined)
    }
  }
}

/** Shape returned from main-process {@link MAIN_HEAP_SNAPSHOT_BODY}. */
export interface MainHeapSnapshotEvalResult {
  readonly ok: boolean
  readonly code?: 'HEAP_SNAPSHOT_TOO_LARGE' | 'CDP_TIMEOUT' | 'INTERNAL_ERROR'
  readonly bytes?: number
  readonly reason?: string
}

/**
 * Main-process function body evaluated inside Electron's main process by `PlaywrightSession`.
 *
 * Uses `node:inspector` directly so the snapshot streams straight to the server-owned `outputPath`
 * without buffering over Playwright's IPC bridge. Never calls `session.disconnect()` inside the
 * `HeapProfiler.addHeapSnapshotChunk` callback (which deadlocks Node's `inspector.Session`).
 */
export const MAIN_HEAP_SNAPSHOT_BODY = `
const loadBuiltin = async (m) => {
  if (typeof process.getBuiltinModule === 'function') {
    const mod = process.getBuiltinModule(m);
    if (mod) return mod;
  }
  if (typeof require === 'function') return require(m);
  return import('node:' + m);
};
const inspector = await loadBuiltin('inspector');
const fs = await loadBuiltin('fs');
const session = new inspector.Session();
session.connect();
const post = (method, params) =>
  new Promise((resolve, reject) => {
    session.post(method, params, (err, res) => (err ? reject(err) : resolve(res)));
  });

let fd = null;
let fileCreated = false;
let succeeded = false;
let bytes = 0;
let abortedCode = null;
let writeErr = null;
let profilerEnabled = false;

const closeFdOnce = () => {
  if (fd !== null) {
    try { fs.closeSync(fd); } catch {}
    fd = null;
  }
};

const disableWithTimeout = () =>
  new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 1000);
    timer.unref?.();
    post('HeapProfiler.disable').then(finish, finish);
  });

try {
  try { await post('Runtime.discardConsoleEntries'); } catch {}
  await post('HeapProfiler.enable');
  profilerEnabled = true;
  await post('HeapProfiler.collectGarbage');

  const heapUsed = process.memoryUsage().heapUsed;
  if (heapUsed > arg.maxBytes) {
    return {
      ok: false,
      code: 'HEAP_SNAPSHOT_TOO_LARGE',
      bytes: heapUsed,
      reason: 'Live main-process V8 heap (' + heapUsed + ' bytes) exceeded maxBytes (' + arg.maxBytes + ' bytes).',
    };
  }

  const flags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW ?? 0);
  fd = fs.openSync(arg.outputPath, flags, 0o600);
  fileCreated = true;

  const deadline = Date.now() + arg.timeoutMs;
  session.on('HeapProfiler.addHeapSnapshotChunk', (msg) => {
    if (abortedCode !== null || writeErr !== null) return;
    if (Date.now() > deadline) {
      abortedCode = 'CDP_TIMEOUT';
      closeFdOnce();
      return;
    }
    const chunk = msg && msg.params && msg.params.chunk;
    if (typeof chunk !== 'string') return;
    const buf = Buffer.from(chunk, 'utf8');
    bytes += buf.byteLength;
    if (bytes > arg.maxBytes) {
      abortedCode = 'HEAP_SNAPSHOT_TOO_LARGE';
      closeFdOnce();
      return;
    }
    try {
      fs.writeSync(fd, buf);
    } catch (err) {
      writeErr = err instanceof Error ? err.message : String(err);
      closeFdOnce();
    }
  });

  await post('HeapProfiler.takeHeapSnapshot', {
    reportProgress: false,
    treatGlobalObjectsAsRoots: true,
    captureNumericValue: false,
  });
  closeFdOnce();

  if (abortedCode !== null) {
    return { ok: false, code: abortedCode, bytes };
  }
  if (writeErr !== null) {
    return { ok: false, code: 'INTERNAL_ERROR', bytes, reason: writeErr };
  }
  succeeded = true;
  return { ok: true, bytes };
} finally {
  closeFdOnce();
  if (profilerEnabled) {
    try { await disableWithTimeout(); } catch {}
  }
  try { session.disconnect(); } catch {}
  if (fileCreated && !succeeded) {
    try { fs.unlinkSync(arg.outputPath); } catch {}
  }
}
`
