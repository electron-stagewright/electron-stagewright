import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import { parseCliArgs } from '../src/cli.js'
import {
  formatCallHelp,
  formatExecHelp,
  parseCallArgs,
  parseExecArgs,
  parseExecScript,
  runCallCommand,
  runExecCommand,
  type CliDriverServer,
} from '../src/cli-driver.js'
import { CliUsageError } from '../src/server/configuration.js'
import { makeError, makeSuccess } from '../src/errors/envelope.js'
import { NOOP_LOGGER } from '../src/server/logger.js'
import type { ToolResult } from '../src/tools/types.js'

const okResult = (payload: Record<string, unknown>): ToolResult =>
  makeSuccess(payload, { startedAt: 0, now: () => 1 })

const errResult = (code: 'NOT_RUNNING' | 'SELECTOR_NO_MATCH', message: string): ToolResult =>
  makeError(code, { message, startedAt: 0, now: () => 1 })

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-cli-driver-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('cli-driver argument parsing', () => {
  it('routes call and exec subcommands in parseCliArgs', () => {
    const callParsed = parseCliArgs(['call', 'electron_status', '{}'])
    expect(callParsed.command).toBe('call')
    expect(callParsed.callArgs).toEqual(['electron_status', '{}'])

    const execParsed = parseCliArgs(['exec', 'flow.json', '--continue-on-error'])
    expect(execParsed.command).toBe('exec')
    expect(execParsed.execArgs).toEqual(['flow.json', '--continue-on-error'])
  })

  it('parses call args, server flags, and rejects conflicting args sources', () => {
    const parsed = parseCallArgs([
      'electron_launch',
      '{"main":"/app/main.js"}',
      '--app-root',
      '/app',
      '--tool-profile',
      'testing',
      '--allow-eval=renderer',
    ])
    expect(parsed.help).toBe(false)
    expect(parsed.tool).toBe('electron_launch')
    expect(parsed.argsJson).toBe('{"main":"/app/main.js"}')
    expect(parsed.appRoot).toBe('/app')
    expect(parsed.toolProfile).toBe('testing')
    expect(parsed.allowEval).toEqual({ main: false, renderer: true })

    expect(() => parseCallArgs([])).toThrow(CliUsageError)
    expect(() => parseCallArgs(['electron_status', '{}', '--args-file', 'a.json'])).toThrow(
      CliUsageError,
    )
    expect(() => parseCallArgs(['electron_status', '--args-file=a.json'])).toThrow(CliUsageError)
    expect(parseCallArgs(['--help']).help).toBe(true)
    expect(formatCallHelp()).toContain('electron-stagewright call')
  })

  it('parses exec args including stdin "-" and error handling flags', () => {
    const parsed = parseExecArgs(['-', '--continue-on-error', '--app-root', '/app'])
    expect(parsed.help).toBe(false)
    expect(parsed.scriptPath).toBe('-')
    expect(parsed.continueOnError).toBe(true)
    expect(parsed.appRoot).toBe('/app')

    expect(() => parseExecArgs([])).toThrow(CliUsageError)
    expect(parseExecArgs(['--help']).help).toBe(true)
    expect(formatExecHelp()).toContain('electron-stagewright exec')
  })

  it('validates exec script shapes', () => {
    expect(parseExecScript('[{"tool":"electron_status"}]')).toEqual([{ tool: 'electron_status' }])
    expect(parseExecScript('{"steps":[{"tool":"electron_launch","args":{}}]}')).toEqual([
      { tool: 'electron_launch', args: {} },
    ])
    expect(() => parseExecScript('{}')).toThrow(CliUsageError)
    expect(() => parseExecScript('[]')).toThrow(CliUsageError)
    expect(() => parseExecScript('{"steps":[]}')).toThrow(CliUsageError)
    expect(() => parseExecScript('[{}]')).toThrow(CliUsageError)
    expect(() => parseExecScript('not-json')).toThrow(CliUsageError)
  })

  it('merges repeated --allow-eval flags, rejects prototype plugin names, and supports -- delimiter', () => {
    const merged = parseCallArgs(['electron_status', '--allow-eval=main', '--allow-eval=renderer'])
    expect(merged.allowEval).toEqual({ main: true, renderer: true })

    expect(() => parseCallArgs(['electron_status', '--plugin-config', '__proto__={}'])).toThrow(
      CliUsageError,
    )
    expect(() =>
      parseCallArgs([
        'electron_status',
        '--plugin-config',
        'trace={}',
        '--plugin-config',
        'trace={}',
      ]),
    ).toThrow(CliUsageError)

    const dashFile = parseExecArgs(['--', '-flow.json'])
    expect(dashFile.scriptPath).toBe('-flow.json')

    const fullFlags = parseCallArgs([
      'electron_status',
      '--demo',
      '--screenshot-dir',
      '/tmp/shots',
      '--operation-timeout-ms',
      '5000',
      '--plugin',
      'trace,ipc',
      '--plugin-config',
      'trace={"maxRecords":10}',
      '--allow-eval',
      '--json',
    ])
    expect(fullFlags.demo).toBe(true)
    expect(fullFlags.screenshotDir).toBe('/tmp/shots')
    expect(fullFlags.operationTimeoutMs).toBe(5000)
    expect(fullFlags.pluginSpecs).toEqual(['trace', 'ipc'])
    expect(fullFlags.pluginConfigs['trace']).toEqual({ maxRecords: 10 })
    expect(fullFlags.allowEval).toEqual({ main: true, renderer: true })

    expect(() => parseCallArgs(['electron_status', '--unknown'])).toThrow(CliUsageError)
    expect(() => parseCallArgs(['electron_status', '--tool-profile', 'bogus'])).toThrow(
      CliUsageError,
    )
    expect(() => parseCallArgs(['electron_status', '--operation-timeout-ms', '-1'])).toThrow(
      CliUsageError,
    )
    expect(() => parseCallArgs(['electron_status', '--allow-eval=bogus'])).toThrow(CliUsageError)
    expect(() => parseCallArgs(['electron_status', '--plugin-config', 'bad'])).toThrow(
      CliUsageError,
    )
    expect(() => parseCallArgs(['electron_status', '--plugin-config', 'a={bad}'])).toThrow(
      CliUsageError,
    )
    expect(() => parseExecArgs(['flow.json', '--stop-on-error', '--unknown'])).toThrow(
      CliUsageError,
    )
  })
})

describe('runCallCommand', () => {
  it('dispatches one tool call, reads --args-file, and always closes the server', async () => {
    const dir = await makeTempDir()
    const argsFile = path.join(dir, 'args.json')
    await writeFile(argsFile, '{"selector":"#ok"}', 'utf8')

    const close = vi.fn(async () => {})
    const dispatch = vi.fn(async (): Promise<ToolResult> => okResult({ found: true }))
    const fakeServer: CliDriverServer = { dispatcher: { dispatch }, close }

    const opts = parseCallArgs(['electron_exists', '--args-file', argsFile])
    const res = await runCallCommand(opts, {
      logger: NOOP_LOGGER,
      createServer: async () => fakeServer,
    })

    expect(res.exitCode).toBe(0)
    expect(res.result.ok).toBe(true)
    expect(dispatch).toHaveBeenCalledWith('electron_exists', { selector: '#ok' })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('returns exit code 1 on tool error and still closes the server if dispatch throws', async () => {
    const close = vi.fn(async () => {})
    const fakeServer: CliDriverServer = {
      dispatcher: {
        dispatch: async () => errResult('NOT_RUNNING', 'No session'),
      },
      close,
    }
    const res = await runCallCommand(parseCallArgs(['electron_snapshot']), {
      logger: NOOP_LOGGER,
      createServer: async () => fakeServer,
    })
    expect(res.exitCode).toBe(1)
    expect(close).toHaveBeenCalledTimes(1)

    const closeOnThrow = vi.fn(async () => {})
    await expect(
      runCallCommand(parseCallArgs(['electron_snapshot']), {
        logger: NOOP_LOGGER,
        createServer: async () => ({
          dispatcher: {
            dispatch: async () => {
              throw new Error('boom')
            },
          },
          close: closeOnThrow,
        }),
      }),
    ).rejects.toThrow('boom')
    expect(closeOnThrow).toHaveBeenCalledTimes(1)
  })
})

describe('runExecCommand', () => {
  it('runs multiple steps on one session, substitutes $session and captureSession aliases, and closes once', async () => {
    const close = vi.fn(async () => {})
    const received: Array<{ tool: string; args: unknown }> = []
    const fakeServer: CliDriverServer = {
      dispatcher: {
        dispatch: async (tool, args): Promise<ToolResult> => {
          received.push({ tool, args })
          if (tool === 'electron_launch') {
            return okResult({ session_id: 'sess-42' })
          }
          return okResult({ session_id: 'sess-42' })
        },
      },
      close,
    }

    const script = JSON.stringify({
      steps: [
        { tool: 'electron_launch', args: {}, captureSession: 'main' },
        { tool: 'electron_type', args: { sessionId: '$session', selector: '#name', text: 'main' } },
        { tool: 'electron_stop', args: { sessionId: 'main' } },
      ],
    })

    const res = await runExecCommand(parseExecArgs(['-']), {
      logger: NOOP_LOGGER,
      readStdin: async () => script,
      createServer: async () => fakeServer,
    })

    expect(res.exitCode).toBe(0)
    expect(res.report.ok).toBe(true)
    expect(res.report.passed).toBe(3)
    expect(res.report.failed).toBe(0)
    expect(res.report.skipped).toBe(0)
    expect(received).toEqual([
      { tool: 'electron_launch', args: {} },
      { tool: 'electron_type', args: { sessionId: 'sess-42', selector: '#name', text: 'main' } },
      { tool: 'electron_stop', args: { sessionId: 'sess-42' } },
    ])
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('stops on first error by default and continues when --continue-on-error is passed', async () => {
    const script = JSON.stringify([
      { tool: 'electron_launch', args: {} },
      { tool: 'electron_click', args: { selector: '#missing' } },
      { tool: 'electron_stop', args: {} },
    ])

    const makeServer = (): { server: CliDriverServer; close: ReturnType<typeof vi.fn> } => {
      const close = vi.fn(async () => {})
      return {
        close,
        server: {
          dispatcher: {
            dispatch: async (tool): Promise<ToolResult> => {
              if (tool === 'electron_click') {
                return errResult('SELECTOR_NO_MATCH', 'miss')
              }
              return okResult({ session_id: 's1' })
            },
          },
          close,
        },
      }
    }

    const s1 = makeServer()
    const stopRes = await runExecCommand(parseExecArgs(['-']), {
      logger: NOOP_LOGGER,
      readStdin: async () => script,
      createServer: async () => s1.server,
    })
    expect(stopRes.exitCode).toBe(1)
    expect(stopRes.report.executed).toBe(2)
    expect(stopRes.report.skipped).toBe(1)
    expect(s1.close).toHaveBeenCalledTimes(1)

    const s2 = makeServer()
    const contRes = await runExecCommand(parseExecArgs(['-', '--continue-on-error']), {
      logger: NOOP_LOGGER,
      readStdin: async () => script,
      createServer: async () => s2.server,
    })
    expect(contRes.exitCode).toBe(1)
    expect(contRes.report.executed).toBe(3)
    expect(contRes.report.passed).toBe(2)
    expect(contRes.report.failed).toBe(1)
    expect(contRes.report.skipped).toBe(0)
    expect(s2.close).toHaveBeenCalledTimes(1)
  })

  it('records unexpected dispatch throws in exec report and rejects directory input files', async () => {
    const dir = await makeTempDir()
    const close = vi.fn(async () => {})
    const res = await runExecCommand(parseExecArgs(['-']), {
      logger: NOOP_LOGGER,
      readStdin: async () => JSON.stringify([{ tool: 'electron_status' }]),
      createServer: async () => ({
        dispatcher: {
          dispatch: async () => {
            throw new Error('unexpected crash')
          },
        },
        close,
      }),
    })
    expect(res.exitCode).toBe(1)
    expect(res.report.failed).toBe(1)
    expect(res.report.steps[0]?.ok).toBe(false)
    expect(close).toHaveBeenCalledTimes(1)

    await expect(
      runExecCommand(parseExecArgs([dir]), {
        logger: NOOP_LOGGER,
        createServer: async () => ({
          dispatcher: { dispatch: async () => okResult({}) },
          close: async () => {},
        }),
      }),
    ).rejects.toThrow(CliUsageError)
  })

  it('exits 1 on partial electron_stop(all: true) failure and clears lastSessionId under --continue-on-error when stopped', async () => {
    const received: Array<{ tool: string; args: unknown }> = []
    let launchCount = 0
    const script = JSON.stringify([
      { tool: 'electron_launch', args: {} },
      { tool: 'electron_launch', args: { allowMultiple: true } },
      { tool: 'electron_stop', args: { all: true } },
      { tool: 'electron_status', args: { sessionId: '$session' } },
    ])

    const res = await runExecCommand(parseExecArgs(['-', '--continue-on-error']), {
      logger: NOOP_LOGGER,
      readStdin: async () => script,
      createServer: async () => ({
        dispatcher: {
          dispatch: async (tool, args): Promise<ToolResult> => {
            received.push({ tool, args })
            if (tool === 'electron_launch') {
              launchCount += 1
              return okResult({ session_id: `s${launchCount}` })
            }
            if (tool === 'electron_stop') {
              return makeError('INTERNAL_ERROR', {
                message: 'partial stop failure',
                startedAt: 0,
                now: () => 1,
                details: {
                  all: true,
                  stopped: [{ session_id: 's2', escalated: false }],
                  failed: [{ session_id: 's1', code: 'INTERNAL_ERROR', error: 'boom' }],
                  remaining_sessions: [],
                },
              })
            }
            return okResult({})
          },
        },
        close: async () => {},
      }),
    })

    expect(res.exitCode).toBe(1)
    expect(res.report.ok).toBe(false)
    expect(res.report.failed).toBe(1)
    expect(received[3]).toEqual({ tool: 'electron_status', args: { sessionId: '$session' } })
  })

  it('clears lastSessionId when partial electron_stop(all: true) evicts it, and retains it when still in remaining_sessions', async () => {
    const evictedCalls: Array<{ tool: string; args: unknown }> = []
    let launchCount = 0
    const script = JSON.stringify([
      { tool: 'electron_launch', args: {} },
      { tool: 'electron_launch', args: { allowMultiple: true } },
      { tool: 'electron_stop', args: { all: true } },
      { tool: 'electron_status', args: { sessionId: '$session' } },
    ])

    const evicted = await runExecCommand(parseExecArgs(['-', '--continue-on-error']), {
      logger: NOOP_LOGGER,
      readStdin: async () => script,
      createServer: async () => ({
        dispatcher: {
          dispatch: async (tool, args): Promise<ToolResult> => {
            evictedCalls.push({ tool, args })
            if (tool === 'electron_launch') {
              launchCount += 1
              return okResult({ session_id: `s${launchCount}` })
            }
            if (tool === 'electron_stop') {
              return makeError('INTERNAL_ERROR', {
                message: 'partial stop failure',
                startedAt: 0,
                now: () => 1,
                details: {
                  all: true,
                  stopped: [{ session_id: 's1', escalated: false }],
                  failed: [{ session_id: 's2', code: 'INTERNAL_ERROR', error: 'boom' }],
                  remaining_sessions: [],
                },
              })
            }
            return okResult({})
          },
        },
        close: async () => {},
      }),
    })
    expect(evicted.exitCode).toBe(1)
    expect(evictedCalls[3]).toEqual({ tool: 'electron_status', args: { sessionId: '$session' } })

    const retainedCalls: Array<{ tool: string; args: unknown }> = []
    let detachLaunchCount = 0
    const detachScript = JSON.stringify([
      { tool: 'electron_launch', args: {} },
      { tool: 'electron_launch', args: { allowMultiple: true } },
      { tool: 'electron_detach', args: { all: true } },
      { tool: 'electron_status', args: { sessionId: '$session' } },
    ])
    const retained = await runExecCommand(parseExecArgs(['-', '--continue-on-error']), {
      logger: NOOP_LOGGER,
      readStdin: async () => detachScript,
      createServer: async () => ({
        dispatcher: {
          dispatch: async (tool, args): Promise<ToolResult> => {
            retainedCalls.push({ tool, args })
            if (tool === 'electron_launch') {
              detachLaunchCount += 1
              return okResult({ session_id: `s${detachLaunchCount}` })
            }
            if (tool === 'electron_detach') {
              return makeError('TRANSPORT_UNSUPPORTED', {
                message: 'launch-owned cannot detach',
                startedAt: 0,
                now: () => 1,
                details: {
                  all: true,
                  detached: [{ session_id: 's1', detached: true }],
                  failed: [{ session_id: 's2', code: 'TRANSPORT_UNSUPPORTED', error: 'owned' }],
                  remaining_sessions: ['s2'],
                },
              })
            }
            return okResult({})
          },
        },
        close: async () => {},
      }),
    })
    expect(retained.exitCode).toBe(1)
    expect(retainedCalls[3]).toEqual({ tool: 'electron_status', args: { sessionId: 's2' } })
  })
})
