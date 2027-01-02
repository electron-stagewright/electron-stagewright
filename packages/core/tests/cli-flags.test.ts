/**
 * CLI flag parsing edge cases (security review follow-ups):
 * - a security/confinement flag present with a MISSING value fails closed (throws) instead of
 *   silently disabling the control, e.g. `--app-root --allow-eval` must not parse as "no app-root".
 * - the happy paths still parse.
 */

import { describe, expect, it } from 'vite-plus/test'

import {
  CliUsageError,
  formatCliFailure,
  formatCliHelp,
  parseCliArgs,
  runProductionCommand,
} from '../src/cli.js'
import { StagewrightError } from '../src/errors/registry.js'

describe('parseCliArgs — value-bearing flags fail closed on a missing value', () => {
  it('throws when --app-root is followed by another flag (would silently disable confinement)', () => {
    expect(() => parseCliArgs(['--app-root', '--allow-eval'])).toThrow(/--app-root expects a value/)
  })

  it('throws when --app-root is the final token', () => {
    expect(() => parseCliArgs(['--app-root'])).toThrow(/--app-root expects a value/)
  })

  it('throws when --screenshot-dir has no value', () => {
    expect(() => parseCliArgs(['--screenshot-dir', '--plugin', 'x'])).toThrow(
      /--screenshot-dir expects a value/,
    )
  })

  it('throws when --plugin has no value', () => {
    expect(() => parseCliArgs(['--plugin', '--app-root', '/root'])).toThrow(
      /--plugin expects a value/,
    )
  })

  it('parses valid confinement + plugin flags', () => {
    const opts = parseCliArgs([
      '--app-root',
      '/root',
      '--screenshot-dir',
      '/shots',
      '--plugin',
      'a',
    ])
    expect(opts.appRoot).toBe('/root')
    expect(opts.screenshotDir).toBe('/shots')
    expect(opts.pluginSpecs).toEqual(['a'])
  })

  it('defaults to essential and strictly parses the core tool profile', () => {
    expect(parseCliArgs([]).toolProfile).toBe('essential')
    expect(parseCliArgs(['--tool-profile', 'minimal']).toolProfile).toBe('minimal')
    expect(parseCliArgs(['--tool-profile', 'essential']).toolProfile).toBe('essential')
    expect(parseCliArgs(['--tool-profile', 'testing']).toolProfile).toBe('testing')
    expect(parseCliArgs(['--tool-profile', 'debug']).toolProfile).toBe('debug')
    expect(parseCliArgs(['--tool-profile', 'full']).toolProfile).toBe('full')
    expect(() => parseCliArgs(['--tool-profile'])).toThrow(/expects a value/)
    expect(() => parseCliArgs(['--tool-profile', 'tiny'])).toThrow(
      /must be minimal, essential, testing, debug, or full/,
    )
    expect(() => parseCliArgs(['--tool-profile', 'essential', '--tool-profile', 'full'])).toThrow(
      /may be specified only once/,
    )
  })

  it('parses the opt-in demo flag once in serve and doctor modes', () => {
    expect(parseCliArgs(['--demo']).demo).toBe(true)
    expect(parseCliArgs(['doctor', '--demo']).demo).toBe(true)
    expect(parseCliArgs([]).demo).toBe(false)
    expect(() => parseCliArgs(['--demo', '--demo'])).toThrow('--demo may be specified only once')
  })

  it('rejects unknown flags and positional arguments instead of silently ignoring them', () => {
    expect(() => parseCliArgs(['--plugn', 'trace'])).toThrow('Unknown option: --plugn')
    expect(() => parseCliArgs(['doctor', 'unexpected'])).toThrow('Unexpected argument: unexpected')
  })

  it('rejects an ambiguous repeated singleton flag', () => {
    expect(() => parseCliArgs(['--app-root', '/one', '--app-root', '/two'])).toThrow(
      '--app-root may be specified only once',
    )
  })

  it('recognises help, version, and doctor JSON modes without starting the MCP server', () => {
    expect(parseCliArgs(['--help']).command).toBe('help')
    expect(parseCliArgs(['--version']).command).toBe('version')
    const doctor = parseCliArgs(['doctor', '--json', '--allow-eval=renderer'])
    expect(doctor.command).toBe('doctor')
    expect(doctor.doctorJson).toBe(true)
    expect(doctor.allowEval).toEqual({ main: false, renderer: true })
  })

  it('delegates production arguments without parsing them as MCP server flags', () => {
    expect(
      parseCliArgs([
        'production',
        'validate',
        '--app',
        '/tmp/Demo.app',
        '--checks',
        'bundle-structure',
        '--json',
      ]),
    ).toMatchObject({
      command: 'production',
      productionArgs: [
        'validate',
        '--app',
        '/tmp/Demo.app',
        '--checks',
        'bundle-structure',
        '--json',
      ],
    })
  })

  it('parses the same server configuration flags in doctor mode', () => {
    const doctor = parseCliArgs([
      'doctor',
      '--plugin',
      'production,trace',
      '--plugin-config',
      'trace={"maxRecords":100}',
      '--operation-timeout-ms',
      '5000',
      '--tool-profile',
      'essential',
    ])

    expect(doctor).toMatchObject({
      command: 'doctor',
      pluginSpecs: ['production', 'trace'],
      pluginConfigs: { trace: { maxRecords: 100 } },
      operationTimeoutMs: 5000,
      toolProfile: 'essential',
    })
  })

  it('documents the profile and demo flags in standalone help', () => {
    expect(formatCliHelp()).toContain('--tool-profile <profile>')
    expect(formatCliHelp()).toContain('--demo')
    expect(formatCliHelp()).toContain('production validate --app <path>')
  })
})

describe('runProductionCommand', () => {
  it('loads the optional production CLI subpath and forwards all arguments', async () => {
    const forwarded: string[][] = []
    const exitCode = await runProductionCommand(
      ['validate', '--app', '/tmp/Demo.app', '--json'],
      () => undefined,
      async (target) => {
        expect(target).toBe('@electron-stagewright/plugin-production/cli')
        return {
          runProductionCliCommand: async (argv) => {
            forwarded.push([...argv])
            return 1
          },
        }
      },
    )

    expect(exitCode).toBe(1)
    expect(forwarded).toEqual([['validate', '--app', '/tmp/Demo.app', '--json']])
  })

  it('returns usage failure with an install action when the optional package is absent', async () => {
    const stderr: string[] = []
    const exitCode = await runProductionCommand(
      ['validate'],
      (text) => stderr.push(text),
      async () => {
        throw new Error('module not found')
      },
    )

    expect(exitCode).toBe(2)
    expect(stderr.join('')).toContain('@electron-stagewright/plugin-production')
    expect(stderr.join('')).toContain('installed beside @electron-stagewright/core')
  })
})

describe('CLI failure classification', () => {
  it.each([
    ['--not-a-real-option'],
    ['--app-root'],
    ['--plugin-config', 'invalid'],
    ['--plugin-config', 'plugin={'],
    ['--tool-profile', 'unknown'],
    ['--operation-timeout-ms', '-1'],
    ['--operation-timeout-ms', ''],
    ['--operation-timeout-ms', ' '],
    ['--operation-timeout-ms', '0x10'],
    ['--operation-timeout-ms', '1e3'],
    ['--operation-timeout-ms', '2147483648'],
    ['--allow-eval=unknown'],
    ['--demo', '--demo'],
    ['unexpected'],
    ['doctor', '--help'],
    ['--version', '--demo'],
  ])('classifies rejected arguments %j as usage failures', (...args) => {
    expect(() => parseCliArgs(args)).toThrow(CliUsageError)
  })

  it.each([
    [['--screenshot-dir=/tmp/shots'], '--screenshot-dir takes its value as a separate argument'],
    [['--plugin=a11y'], '--plugin takes its value as a separate argument'],
    [['--json'], '--json is only valid with doctor'],
  ])('explains %j instead of calling it an unknown option', (args, message) => {
    expect(() => parseCliArgs(args)).toThrow(message)
  })

  it('keeps a near-miss flag without = as an unknown option', () => {
    expect(() => parseCliArgs(['--app-roots'])).toThrow('Unknown option: --app-roots')
  })

  it('names a misplaced --help instead of calling it an unknown option', () => {
    expect(() => parseCliArgs(['doctor', '--help'])).toThrow('--help must be used on its own')
  })

  it('retains internal failure stacks and non-Error diagnostics', () => {
    const internal = new Error('Unexpected startup failure')
    expect(formatCliFailure(internal)).toBe(`fatal: ${internal.stack}\n`)
    expect(formatCliFailure('startup unavailable')).toBe('fatal: startup unavailable\n')
  })

  it('prints typed startup failures without a stack', () => {
    const failure = new StagewrightError('PLUGIN_LOAD_FAILED', 'Could not import plugin "typo".')
    expect(formatCliFailure(failure)).toBe(
      'fatal: PLUGIN_LOAD_FAILED: Could not import plugin "typo".\n',
    )
  })
})

describe('--allow-secret-env CLI flag', () => {
  it('omits allowSecretEnv when unset and parses repeatable comma-separated specs', () => {
    const unset = parseCliArgs([])
    expect('allowSecretEnv' in unset).toBe(false)

    const parsed = parseCliArgs([
      '--allow-secret-env',
      'TEST_PASSWORD,E2E_*',
      '--allow-secret-env',
      'QA_*',
    ])
    expect(parsed.allowSecretEnv).toEqual(['TEST_PASSWORD', 'E2E_*', 'QA_*'])
    expect(formatCliHelp()).toContain('--allow-secret-env')
  })

  it.each([
    [['--allow-secret-env']],
    [['--allow-secret-env', '--demo']],
    [['--allow-secret-env=TEST_PASSWORD']],
    [['--allow-secret-env', '*']],
    [['--allow-secret-env', '_*']],
    [['--allow-secret-env', 'A*']],
    [['--allow-secret-env', 'A_*']],
    [['--allow-secret-env', '__proto__']],
  ])('rejects invalid --allow-secret-env usage %j as CliUsageError', (args) => {
    expect(() => parseCliArgs(args)).toThrow(CliUsageError)
  })
})
