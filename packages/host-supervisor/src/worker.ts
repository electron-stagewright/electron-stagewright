/**
 * `worker_threads` transport. Cheap to start and close to the caller, but the host shares the
 * process: a native crash in it ends the whole app.
 */

import { Worker, type ResourceLimits, type WorkerOptions } from 'node:worker_threads'

import type { ChannelExit, HostChannel, HostTransport } from './contract.js'

/** Default bound on how long `kill()` waits for `worker.terminate()` to settle. */
export const DEFAULT_WORKER_KILL_GRACE_MS = 2_000

const MAX_TIMER_MS = 2_147_483_647

function unref(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  ;(timer as { unref?: () => void }).unref?.()
  return timer
}

function checkKillGraceMs(value: number | undefined): number | undefined {
  if (value === undefined || (Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_MS)) {
    return value
  }
  throw new RangeError(`killGraceMs must be between 0 and ${MAX_TIMER_MS} ms, not ${value}`)
}

function toError(cause: unknown): Error {
  return cause instanceof Error
    ? cause
    : new Error(`The host threw a non-error value: ${String(cause)}`)
}

/** The part of `Worker` the transport relies on. */
export interface WorkerLike {
  postMessage(message: unknown): void
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'error', listener: (error: unknown) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  terminate(): Promise<number>
}

export interface WorkerThreadTransportOptions {
  /** The host entry: a file that calls `serveHost`. */
  readonly entry: string | URL
  /**
   * V8 heap caps; past them Node usually ends only the worker, reported as `out-of-memory`. One
   * allocation far past the cap can still abort the whole process.
   */
  readonly resourceLimits?: ResourceLimits
  readonly env?: WorkerOptions['env']
  readonly execArgv?: readonly string[]
  readonly argv?: readonly unknown[]
  readonly name?: string
  /**
   * Maximum time `kill()` waits for `worker.terminate()` to settle before reporting the channel
   * ended so the supervisor cannot hang on a wedged native worker. Defaults to
   * {@link DEFAULT_WORKER_KILL_GRACE_MS}.
   */
  readonly killGraceMs?: number
  /** Replaces `new Worker`, for tests. */
  readonly createWorker?: (entry: string | URL, options: WorkerOptions) => WorkerLike
}

const createNodeWorker = (entry: string | URL, options: WorkerOptions): WorkerLike =>
  new Worker(entry, options)

export function workerThreadTransport(options: WorkerThreadTransportOptions): HostTransport {
  const create = options.createWorker ?? createNodeWorker
  const defaultKillGraceMs = checkKillGraceMs(options.killGraceMs) ?? DEFAULT_WORKER_KILL_GRACE_MS
  return {
    launch(): HostChannel {
      const worker = create(options.entry, {
        ...(options.resourceLimits ? { resourceLimits: options.resourceLimits } : {}),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.execArgv ? { execArgv: [...options.execArgv] } : {}),
        ...(options.argv ? { argv: [...options.argv] } : {}),
        ...(options.name ? { name: options.name } : {}),
      })
      let error: Error | null = null
      // Node emits its own heap-limit error in the same tick as 'exit'; an uncaught error that
      // merely carries that code (from an inner worker, say) arrives earlier.
      let errorThisTick = false
      let exited = false
      let terminating = false
      let terminateTimer: ReturnType<typeof setTimeout> | null = null
      let lastExit: ChannelExit | null = null
      const exitListeners: Array<(exit: ChannelExit) => void> = []

      function buildExit(code: number): ChannelExit {
        return error
          ? {
              code,
              error,
              outOfMemory:
                errorThisTick && (error as { code?: unknown }).code === 'ERR_WORKER_OUT_OF_MEMORY',
            }
          : { code }
      }

      function deliverExit(exit: ChannelExit): void {
        if (exited) return
        exited = true
        if (terminateTimer !== null) {
          clearTimeout(terminateTimer)
          terminateTimer = null
        }
        lastExit = exit
        for (const listener of exitListeners) listener(exit)
      }

      // A worker can throw any value, falsy ones included.
      worker.on('error', (cause: unknown) => {
        error = toError(cause)
        errorThisTick = true
        queueMicrotask(() => (errorThisTick = false))
      })
      worker.on('exit', (code) => {
        deliverExit(buildExit(code))
      })

      return {
        killGraceMs: defaultKillGraceMs,
        send: (message) => worker.postMessage(message),
        onMessage: (listener) =>
          void worker.on('message', (message) => {
            if (!exited) listener(message)
          }),
        onExit: (listener) => {
          if (lastExit !== null) {
            listener(lastExit)
            return
          }
          exitListeners.push(listener)
        },
        kill: (graceMs?: number) => {
          const effectiveGraceMs = checkKillGraceMs(graceMs) ?? defaultKillGraceMs
          if (exited || terminating) return
          terminating = true
          terminateTimer = unref(
            setTimeout(() => {
              terminateTimer = null
              deliverExit({
                code: null,
                error: new Error(`The worker did not terminate within ${effectiveGraceMs} ms`),
              })
            }, effectiveGraceMs),
          )
          let termination: Promise<number>
          try {
            termination = worker.terminate()
          } catch (cause) {
            deliverExit({ code: null, error: toError(cause) })
            return
          }
          termination.then(
            (code) => {
              // Give a same-tick 'exit' event first priority while preserving recorded error/OOM
              // metadata if terminate() settles without an 'exit' event.
              const snapshot = buildExit(code)
              queueMicrotask(() => {
                const latest = buildExit(code)
                deliverExit(latest.outOfMemory || !snapshot.outOfMemory ? latest : snapshot)
              })
            },
            (cause: unknown) => {
              deliverExit({ code: null, error: toError(cause) })
            },
          )
        },
      }
    },
  }
}
