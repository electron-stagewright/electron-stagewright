import { spawn } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { utilityProcess } from 'electron'
import { describe, expect, it } from 'vite-plus/test'

import { minimalEnvironment } from '../src/env.js'
import { createHost, type ChannelExit } from '../src/index.js'
import {
  createForceKill,
  utilityProcessTransport,
  type UtilityForkOptions,
  type UtilityProcessLike,
} from '../src/utility.js'
import { rejection, settle } from './fake-transport.js'

function fakeChild(pid = 42) {
  const listeners = new Map<string, Array<(...args: never[]) => void>>()
  const child: UtilityProcessLike & {
    emit(event: string, ...args: unknown[]): void
    posted: unknown[]
    killed: boolean
    spawned: boolean
  } = {
    pid,
    posted: [],
    killed: false,
    spawned: true,
    postMessage: (message) => void child.posted.push(message),
    on: (event: string, listener: (...args: never[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return child
    },
    kill: () => {
      if (!child.spawned) return false
      child.killed = true
      return true
    },
    emit: (event, ...args) => {
      for (const listener of listeners.get(event) ?? []) {
        ;(listener as (...values: unknown[]) => void)(...args)
      }
    },
  }
  return child
}

describe('utilityProcessTransport', () => {
  it('forks with a minimal environment by default and forwards messages and kill', () => {
    const child = fakeChild()
    let forked: { entry: string; args: string[]; options: UtilityForkOptions } | null = null
    const channel = utilityProcessTransport({
      entry: '/app/host.js',
      args: ['--flag'],
      serviceName: 'Host',
      fork: (entry, args, options) => {
        forked = { entry, args, options }
        return child
      },
    }).launch()
    expect(forked).toMatchObject({
      entry: '/app/host.js',
      args: ['--flag'],
      options: { serviceName: 'Host' },
    })
    const env = (forked as { options: UtilityForkOptions } | null)?.options.env ?? {}
    expect(Object.keys(env).every((name) => name !== 'HOME' && name !== 'NODE_OPTIONS')).toBe(true)

    const received: unknown[] = []
    channel.onMessage((message) => received.push(message))
    channel.send({ type: 'stop' })
    child.emit('message', { type: 'stopped' })
    expect(child.posted).toEqual([{ type: 'stop' }])
    expect(received).toEqual([{ type: 'stopped' }])
    channel.kill()
    expect(child.killed).toBe(true)
  })

  it('kills a child that has not spawned yet once it spawns', () => {
    const child = fakeChild()
    child.spawned = false
    const channel = utilityProcessTransport({ entry: '/app/host.js', fork: () => child }).launch()
    channel.kill()
    expect(child.killed).toBe(false)
    child.spawned = true
    child.emit('spawn')
    expect(child.killed).toBe(true)
  })

  it('never passes an empty env, which Electron reads as the whole parent environment', () => {
    let env: Record<string, string> | undefined
    utilityProcessTransport({
      entry: '/app/host.js',
      env: {},
      fork: (_entry, _args, options) => {
        env = options.env
        return fakeChild()
      },
    }).launch()
    expect(env).toEqual({ HOST_SUPERVISOR_EMPTY_ENV: '1' })
  })

  it('turns a fatal error event into the exit cause', () => {
    const child = fakeChild()
    const channel = utilityProcessTransport({ entry: 'x', fork: () => child }).launch()
    const exits: ChannelExit[] = []
    channel.onExit((exit) => exits.push(exit))
    child.emit('error', 'FatalError', 'v8::Isolate', 'report')
    child.emit('exit', 133)
    expect(exits[0]?.code).toBe(133)
    expect(exits[0]?.error?.message).toContain('FatalError at v8::Isolate')
  })

  it('escalates to forceKill after killGraceMs when the child ignores SIGTERM', async () => {
    const child = fakeChild()
    const forceKilled: number[] = []
    const channel = utilityProcessTransport({
      entry: '/app/host.js',
      killGraceMs: 30,
      fork: () => child,
      forceKill: (pid) => {
        forceKilled.push(pid)
        child.emit('exit', 137)
      },
    }).launch()
    const exits: ChannelExit[] = []
    channel.onExit((exit) => exits.push(exit))

    channel.kill()
    expect(child.killed).toBe(true)
    expect(forceKilled).toEqual([])
    await settle(60)
    expect(forceKilled).toEqual([42])
    expect(exits).toHaveLength(1)
    expect(exits[0]?.code).toBe(137)
  })

  it('does not escalate when the child exits before killGraceMs', async () => {
    const child = fakeChild()
    const forceKilled: number[] = []
    const channel = utilityProcessTransport({
      entry: '/app/host.js',
      killGraceMs: 40,
      fork: () => child,
      forceKill: (pid) => void forceKilled.push(pid),
    }).launch()

    channel.kill()
    expect(child.killed).toBe(true)
    child.emit('exit', 0)
    await settle(70)
    expect(forceKilled).toEqual([])
  })

  it('escalates after spawn when kill() is called before the child spawns', async () => {
    const child = fakeChild()
    child.spawned = false
    const forceKilled: number[] = []
    const channel = utilityProcessTransport({
      entry: '/app/host.js',
      killGraceMs: 30,
      fork: () => child,
      forceKill: (pid) => void forceKilled.push(pid),
    }).launch()

    channel.kill()
    await settle(50)
    expect(child.killed).toBe(false)
    expect(forceKilled).toEqual([])

    child.spawned = true
    child.emit('spawn')
    expect(child.killed).toBe(true)
    expect(forceKilled).toEqual([])

    await settle(60)
    expect(forceKilled).toEqual([42])
  })

  it('escalates after killGraceMs when child.kill() returns false after spawn', async () => {
    const child = fakeChild()
    const forceKilled: number[] = []
    const channel = utilityProcessTransport({
      entry: '/app/host.js',
      killGraceMs: 25,
      fork: () => child,
      forceKill: (pid) => {
        forceKilled.push(pid)
        child.emit('exit', 137)
      },
    }).launch()

    child.emit('spawn')
    child.kill = () => false

    channel.kill()
    expect(forceKilled).toEqual([])
    await settle(60)
    expect(forceKilled).toEqual([42])
  })

  it('swallows ESRCH or errors from forceKill cleanly', async () => {
    const child = fakeChild()
    const channel = utilityProcessTransport({
      entry: '/app/host.js',
      killGraceMs: 15,
      fork: () => child,
      forceKill: () => {
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
    }).launch()

    channel.kill()
    await settle(40)
    expect(child.killed).toBe(true)
  })

  it('waits past killGraceMs in retire() even when retireWaitMs is shorter', async () => {
    const children: Array<ReturnType<typeof fakeChild>> = []
    const forceKilled: number[] = []
    let nextPid = 100
    const transport = utilityProcessTransport({
      entry: '/app/host.js',
      killGraceMs: 80,
      fork: () => {
        const child = fakeChild(nextPid++)
        const origPost = child.postMessage
        child.postMessage = (message) => {
          origPost(message)
          if ((message as { type?: string }).type === 'start') {
            queueMicrotask(() => child.emit('message', { type: 'started' }))
          }
        }
        children.push(child)
        return child
      },
      forceKill: (pid) => {
        forceKilled.push(pid)
        const target = children.find((candidate) => candidate.pid === pid)
        target?.emit('exit', 137)
      },
    })

    const host = createHost<{ ping(): Promise<string> }>({
      operations: ['ping'],
      transport,
      stop: { graceMs: 20, retireWaitMs: 15 },
    })

    await host.start()
    const startedAt = Date.now()
    const err = await rejection(host.stop())
    const elapsed = Date.now() - startedAt
    expect(err.code).toBe('HOST_STOP_TIMEOUT')
    // Must have waited through graceMs + killGraceMs so forceKill ran before retiring.
    expect(forceKilled).toEqual([100])
    expect(elapsed).toBeGreaterThanOrEqual(80)

    await host.start()
    expect(children).toHaveLength(2)
    await host.kill()
  })

  it.skipIf(process.platform === 'win32')(
    'force-kills a real OS child process that ignores SIGTERM after stop()',
    async () => {
      let childPid: number | undefined
      const transport = utilityProcessTransport({
        entry: 'inline',
        killGraceMs: 80,
        fork: () => {
          const proc = spawn(
            process.execPath,
            [
              '-e',
              "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('READY');",
            ],
            { stdio: ['ignore', 'pipe', 'ignore'] },
          )
          childPid = proc.pid
          const listeners = new Map<string, Array<(...args: never[]) => void>>()
          const emit = (event: string, ...args: unknown[]) => {
            for (const listener of listeners.get(event) ?? []) {
              ;(listener as (...values: unknown[]) => void)(...args)
            }
          }
          proc.stdout.on('data', (chunk: Buffer) => {
            if (chunk.toString().includes('READY')) emit('message', { type: 'started' })
          })
          proc.on('exit', (code) => emit('exit', code ?? 137))
          const adapter: UtilityProcessLike = {
            get pid() {
              return proc.pid
            },
            postMessage: () => undefined,
            on: (event: string, listener: (...args: never[]) => void) => {
              listeners.set(event, [...(listeners.get(event) ?? []), listener])
              return adapter
            },
            // Mirrors Electron 46: child.kill() sends SIGTERM only without escalating.
            kill: () => proc.kill('SIGTERM'),
          }
          return adapter
        },
      })

      const host = createHost<{ ping(): Promise<string> }>({
        operations: ['ping'],
        transport,
        stop: { graceMs: 30, retireWaitMs: 20 },
      })

      await host.start()
      expect(childPid).toBeTypeOf('number')
      const pid = childPid ?? -1
      expect(pid).toBeGreaterThan(0)
      const err = await rejection(host.stop())
      expect(err.code).toBe('HOST_STOP_TIMEOUT')
      expect(() => process.kill(pid, 0)).toThrow()
    },
    10_000,
  )

  it('rejects invalid killGraceMs values', () => {
    expect(() => utilityProcessTransport({ entry: 'x', killGraceMs: -1 })).toThrow(RangeError)
    expect(() =>
      utilityProcessTransport({ entry: 'x', killGraceMs: Number.POSITIVE_INFINITY }),
    ).toThrow(RangeError)
  })
})

describe('createForceKill', () => {
  it('sends SIGKILL on POSIX, ignores invalid pids, and swallows ESRCH', () => {
    const signals: Array<[number, NodeJS.Signals]> = []
    const posix = createForceKill({
      platform: 'linux',
      kill: (pid, signal) => {
        signals.push([pid, signal])
        if (pid === 999) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
    })
    for (const invalid of [0, -5, 1.5, Number.NaN]) posix(invalid)
    expect(signals).toEqual([])

    posix(42)
    posix(999)
    expect(signals).toEqual([
      [42, 'SIGKILL'],
      [999, 'SIGKILL'],
    ])
  })

  it('runs taskkill /F /T /PID on Windows and falls back to SIGKILL when taskkill fails', () => {
    const calls: Array<{ exe: string; args: readonly string[] }> = []
    const fallbacks: Array<[number, NodeJS.Signals]> = []
    let exitCode: number | null = 0
    const win = createForceKill({
      platform: 'win32',
      spawnTaskkill: (exe, args, onDone) => {
        calls.push({ exe, args: [...args] })
        onDone(exitCode)
      },
      kill: (pid, signal) => void fallbacks.push([pid, signal]),
    })

    win(4242)
    expect(calls[0]?.exe).toMatch(/taskkill\.exe$/i)
    expect(calls[0]?.args).toEqual(['/F', '/T', '/PID', '4242'])
    expect(fallbacks).toEqual([])

    exitCode = 128
    win(4242)
    expect(fallbacks).toEqual([[4242, 'SIGKILL']])

    exitCode = null
    win(4243)
    expect(fallbacks).toEqual([
      [4242, 'SIGKILL'],
      [4243, 'SIGKILL'],
    ])
  })

  it('falls back to C:\\Windows when SystemRoot is empty or relative on Windows', () => {
    const prev = process.env['SystemRoot']
    const calls: string[] = []
    const win = createForceKill({
      platform: 'win32',
      spawnTaskkill: (exe, _args, onDone) => {
        calls.push(exe)
        onDone(0)
      },
      kill: () => undefined,
    })
    try {
      process.env['SystemRoot'] = ''
      win(4242)
      process.env['SystemRoot'] = 'relative\\dir'
      win(4243)
      process.env['SystemRoot'] = 'D:\\Win'
      win(4244)
    } finally {
      if (prev === undefined) delete process.env['SystemRoot']
      else process.env['SystemRoot'] = prev
    }
    expect(calls).toEqual([
      'C:\\Windows\\System32\\taskkill.exe',
      'C:\\Windows\\System32\\taskkill.exe',
      'D:\\Win\\System32\\taskkill.exe',
    ])
  })
})

describe('minimalEnvironment', () => {
  it('passes only what a runtime needs and can move HOME', () => {
    const env = minimalEnvironment(
      { PATH: '/bin', SECRET_TOKEN: 's', HOME: '/Users/me', LANG: 'en', EXTRA: 'e' },
      { home: '/data/home', passThrough: ['EXTRA'] },
    )
    expect(env).toEqual({
      PATH: '/bin',
      LANG: 'en',
      EXTRA: 'e',
      HOME: '/data/home',
      USERPROFILE: '/data/home',
    })
  })
})

// Compile-time only: the README's `fork: utilityProcess.fork` must type-check.
export function acceptsElectronFork(fork: typeof utilityProcess.fork) {
  return utilityProcessTransport({ entry: 'host.js', fork })
}

describe('subpaths', () => {
  it('keeps Electron out of every module but the utility transport', async () => {
    const source = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
    const entries = await readdir(source, { recursive: true, withFileTypes: true })
    for (const file of entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(source, path.join(entry.parentPath, entry.name)))) {
      const text = await readFile(path.join(source, file), 'utf8')
      const mentions = /from 'electron'|require\(['"]electron['"]\)|\('electron'\)/.test(text)
      expect({ file, mentions }).toEqual({ file, mentions: file === 'utility.ts' })
    }
  })
})
