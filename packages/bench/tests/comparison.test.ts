/**
 * Unit tests for the cross-server comparison. The contrast computation is PURE (synthetic rows in,
 * deltas out) so it runs as a fast gate in `pnpm test` — no Electron, no spawned server. The runner
 * orchestration (`runAdapter` / `runComparison`) is covered by injecting a FAKE MCP client, so the
 * launch → run → stop → memory sequencing and metric threading are exercised without spawning anything;
 * the real spawn path is exercised by `pnpm bench --compare`.
 */

import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import {
  ELECTRON_DRIVER_INTEGRITY,
  electronDriverAdapters,
  ensureElectronDriverEntry,
  resolveComparisonAdapters,
  resolveWorkspaceElectronExecutable,
  stagewrightAdapters,
  verifyElectronDriverInstall,
} from '../src/adapters.js'
import {
  computeContrast,
  runComparison,
  runComparisonSeries,
  summarizeComparisonSeries,
  summarizeDistribution,
} from '../src/comparison.js'
import { runAdapter, type ComparisonResult, type Envelope } from '../src/harness.js'

/** A synthetic comparison row (latency/memory are irrelevant to the pure contrast). */
function row(
  target: string,
  task: string,
  toolCalls: number,
  measuredTokens: number,
  ok = true,
): ComparisonResult {
  return {
    target,
    task,
    toolCalls,
    estimatedTokens: measuredTokens,
    requestTokens: 0,
    measuredTokens,
    requestCharacters: 0,
    responseCharacters: 0,
    failedCalls: 0,
    retries: 0,
    latencyMs: 0,
    memoryRssBytes: null,
    manifest: null,
    ok,
  }
}

describe('computeContrast (pure)', () => {
  it('computes target − baseline deltas per task', () => {
    const results = [
      row('stagewright', 'verify-greeting', 4, 100),
      row('rival', 'verify-greeting', 6, 150),
    ]
    const contrasts = computeContrast(results, 'stagewright')
    expect(contrasts).toHaveLength(1)
    expect(contrasts[0]?.baseline).toBe('stagewright')
    expect(contrasts[0]?.deltas).toEqual([
      {
        target: 'rival',
        toolCallsVsBaseline: 2,
        estimatedTokensVsBaseline: 50,
        requestTokensVsBaseline: 0,
        measuredTokensVsBaseline: 50,
      },
    ])
  })

  it('yields no deltas for a single (baseline-only) target but still reports the row', () => {
    const contrasts = computeContrast(
      [row('stagewright', 'verify-greeting', 4, 100)],
      'stagewright',
    )
    expect(contrasts[0]?.deltas).toEqual([])
    expect(contrasts[0]?.rows).toHaveLength(1)
  })

  it('excludes a failed competitor row from deltas but keeps it in rows', () => {
    const results = [
      row('stagewright', 'verify-greeting', 4, 100),
      row('rival', 'verify-greeting', 0, 0, false),
    ]
    const contrasts = computeContrast(results, 'stagewright')
    expect(contrasts[0]?.deltas).toEqual([])
    expect(contrasts[0]?.rows.map((r) => r.target)).toEqual(['stagewright', 'rival'])
  })

  it('yields no deltas when the baseline target is absent', () => {
    const contrasts = computeContrast([row('rival', 'verify-greeting', 6, 150)], 'stagewright')
    expect(contrasts[0]?.deltas).toEqual([])
  })

  it('groups by task', () => {
    const results = [
      row('stagewright', 'verify-greeting', 4, 100),
      row('rival', 'verify-greeting', 5, 120),
      row('stagewright', 'load-details', 3, 80),
      row('rival', 'load-details', 4, 90),
    ]
    const contrasts = computeContrast(results, 'stagewright')
    expect(contrasts.map((c) => c.task)).toEqual(['verify-greeting', 'load-details'])
    expect(contrasts[1]?.deltas[0]).toMatchObject({ target: 'rival', toolCallsVsBaseline: 1 })
  })

  it('produces a JSON-serialisable contrast (invariant A1)', () => {
    const contrasts = computeContrast(
      [row('stagewright', 'verify-greeting', 4, 100), row('rival', 'verify-greeting', 6, 150)],
      'stagewright',
    )
    expect(JSON.parse(JSON.stringify(contrasts))).toEqual(contrasts)
  })
})

/**
 * A fake MCP client returning canned envelopes per tool name — no process, no I/O. An UNEXPECTED tool
 * name returns ok:false so the test actually checks the adapter's tool vocabulary: a renamed/misspelled
 * tool in an adapter trips `expectOk` and fails the run, rather than passing on a permissive default.
 */
function fakeClient(responses: Record<string, Envelope>): unknown {
  return {
    listTools: async () => ({ tools: [] }),
    callTool: async ({
      name,
      arguments: args,
    }: {
      name: string
      arguments?: Record<string, unknown>
    }) => {
      const response =
        name === 'electron_get_text' || name === 'get_text'
          ? args?.['selector'] === '#late'
            ? { ok: true, text: 'Details loaded' }
            : { ok: true, text: 'Hello, Ada Lovelace!' }
          : (responses[name] ?? {
              ok: false,
              code: 'UNEXPECTED_TOOL',
              error: `unexpected tool: ${name}`,
            })
      return { content: [{ type: 'text', text: JSON.stringify(response) }] }
    },
    close: async () => undefined,
  }
}

/** Exhaustive over the tools our adapters call, so an unlisted tool name surfaces as a failure. */
const CANNED: Record<string, Envelope> = {
  electron_launch: { ok: true, session_id: 's1' },
  electron_type: { ok: true },
  electron_click: { ok: true },
  electron_get_text: { ok: true },
  electron_wait_for_selector: { ok: true },
  electron_eval_main: { ok: true, result: 4096 },
  electron_stop: { ok: true },
  start_app: { ok: true },
  type: { ok: true },
  click: { ok: true },
  get_text: { ok: true },
  wait_for_selector: { ok: true },
  stop_app: { ok: true },
}

describe('runAdapter / runComparison (fake client)', () => {
  it('runs an adapter end to end and records its task-step metrics', async () => {
    const greeting = stagewrightAdapters()[0]
    if (greeting === undefined) throw new Error('no stagewright adapters')
    const result = await runAdapter(greeting, async () => fakeClient(CANNED) as never)
    // type + click + get_text = 3 counted task calls (launch/stop/eval are not counted).
    expect(result).toMatchObject({
      target: 'stagewright',
      task: 'verify-greeting',
      toolCalls: 3,
      ok: true,
      memoryRssBytes: null,
    })
  })

  it('runs the whole adapter set into one row per task', async () => {
    const results = await runComparison(
      stagewrightAdapters(),
      async () => fakeClient(CANNED) as never,
    )
    expect(results.map((r) => r.task)).toEqual(['verify-greeting', 'load-details'])
    expect(results.every((r) => r.ok)).toBe(true)
  })

  it('runs the pinned electron-driver adapters without injecting Stagewright session arguments', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> | undefined }> = []
    const client = fakeClient(CANNED) as {
      callTool(input: { name: string; arguments?: Record<string, unknown> }): Promise<unknown>
    }
    const original = client.callTool.bind(client)
    client.callTool = async (input) => {
      calls.push({ name: input.name, args: input.arguments })
      return original(input)
    }
    const greeting = electronDriverAdapters()[0]
    if (greeting === undefined) throw new Error('no electron-driver adapter')
    const result = await runAdapter(greeting, async () => client as never)
    expect(result).toMatchObject({
      target: 'electron-driver',
      task: 'verify-greeting',
      toolCalls: 3,
      ok: true,
    })
    expect(calls.find((call) => call.name === 'start_app')?.args).not.toHaveProperty(
      'executablePath',
    )
    expect(calls.find((call) => call.name === 'type')?.args).not.toHaveProperty('sessionId')
  })

  it('forwards explicit entryPath and executablePath to electron-driver without polluting task args', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> | undefined }> = []
    const client = fakeClient(CANNED) as {
      callTool(input: { name: string; arguments?: Record<string, unknown> }): Promise<unknown>
    }
    const original = client.callTool.bind(client)
    client.callTool = async (input) => {
      calls.push({ name: input.name, args: input.arguments })
      return original(input)
    }
    const customEntry = path.resolve('isolated', 'electron-driver', 'index.mjs')
    const customElectron = path.resolve('workspace', 'electron')
    const greeting = electronDriverAdapters({
      entryPath: customEntry,
      executablePath: customElectron,
    })[0]
    if (greeting === undefined) throw new Error('no electron-driver adapter')
    expect(greeting.target.args).toEqual([customEntry])

    const result = await runAdapter(greeting, async () => client as never)
    expect(result).toMatchObject({
      target: 'electron-driver',
      task: 'verify-greeting',
      toolCalls: 3,
      ok: true,
    })
    expect(calls.find((call) => call.name === 'start_app')?.args).toMatchObject({
      executablePath: customElectron,
    })
    expect(calls.find((call) => call.name === 'type')?.args).not.toHaveProperty('sessionId')
    expect(calls.find((call) => call.name === 'type')?.args).not.toHaveProperty('executablePath')
  })

  it('records a connect (spawn) failure as an ok:false row instead of throwing', async () => {
    const greeting = stagewrightAdapters()[0]
    if (greeting === undefined) throw new Error('no stagewright adapters')
    const result = await runAdapter(greeting, async () => {
      throw new Error('spawn failed')
    })
    expect(result).toMatchObject({ target: 'stagewright', ok: false })
    expect(result.error).toContain('spawn failed')
  })
})

describe('repeated comparison summaries', () => {
  it('uses exact medians and nearest-rank p95 values', () => {
    expect(summarizeDistribution([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toEqual({
      samples: 10,
      min: 1,
      median: 5.5,
      p95: 10,
      max: 10,
    })
  })

  it('retains warmups separately and excludes failed observations from distributions', async () => {
    let runs = 0
    const greeting = stagewrightAdapters()[0]
    if (greeting === undefined) throw new Error('no stagewright adapter')
    const series = await runComparisonSeries(
      [greeting],
      { warmupRuns: 1, iterations: 2 },
      async () => {
        runs += 1
        const responses =
          runs === 3 ? { ...CANNED, electron_click: { ok: false, code: 'BLOCKED' } } : CANNED
        return fakeClient(responses) as never
      },
    )
    const summary = summarizeComparisonSeries(series)[0]
    expect(series.warmups).toHaveLength(1)
    expect(series.samples).toHaveLength(2)
    expect(summary).toMatchObject({ retainedRuns: 2, successfulRuns: 1, failedRuns: 1 })
    expect(summary?.metrics?.toolCalls.samples).toBe(1)
  })
})

const createdDirs: string[] = []

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'stagewright-bench-driver-'))
  createdDirs.push(dir)
  return dir
}

async function writeFakeElectronDriverInstall(
  installDir: string,
  options: {
    readonly name?: string
    readonly version?: string
    readonly main?: string
    readonly integrity?: string
    readonly lockfile?: string
    readonly crlf?: boolean
    readonly omitEntry?: boolean
    readonly symlinkedPnpmLayout?: boolean
  } = {},
): Promise<string> {
  const pkgName = options.name ?? 'electron-driver'
  const pkgVersion = options.version ?? '0.3.1'
  const pkgMain = options.main ?? './index.mjs'
  const integrity = options.integrity ?? ELECTRON_DRIVER_INTEGRITY
  const eol = options.crlf ? '\r\n' : '\n'
  const lockfile =
    options.lockfile ??
    [
      "lockfileVersion: '9.0'",
      '',
      'packages:',
      '',
      '  electron-driver@0.3.1:',
      `    resolution: {integrity: ${integrity}}`,
      "    engines: {node: '>=18'}",
      '',
      'snapshots:',
      '',
      '  electron-driver@0.3.1: {}',
      '',
    ].join(eol)

  await mkdir(installDir, { recursive: true })
  await writeFile(path.join(installDir, 'pnpm-lock.yaml'), lockfile, 'utf8')

  const linkPath = path.join(installDir, 'node_modules', 'electron-driver')
  let realPkgDir = linkPath
  if (options.symlinkedPnpmLayout) {
    realPkgDir = path.join(
      installDir,
      'node_modules',
      '.pnpm',
      'electron-driver@0.3.1',
      'node_modules',
      'electron-driver',
    )
    await mkdir(realPkgDir, { recursive: true })
    await mkdir(path.dirname(linkPath), { recursive: true })
    await symlink(realPkgDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  } else {
    await mkdir(realPkgDir, { recursive: true })
  }

  await writeFile(
    path.join(realPkgDir, 'package.json'),
    JSON.stringify({ name: pkgName, version: pkgVersion, main: pkgMain }, null, 2),
    'utf8',
  )
  if (!options.omitEntry) {
    const entryFile = path.resolve(realPkgDir, 'index.mjs')
    await writeFile(entryFile, 'export {}\n', 'utf8')
  }
  return path.join(linkPath, 'index.mjs')
}

describe('isolated electron-driver installer and verifier', () => {
  it('accepts a valid isolated install including CRLF lockfiles and pnpm symlink layout', async () => {
    const root = await createTempDir()
    const installDir = path.join(root, 'driver')
    const expectedEntry = await writeFakeElectronDriverInstall(installDir, {
      crlf: true,
      symlinkedPnpmLayout: true,
    })

    await expect(verifyElectronDriverInstall(installDir)).resolves.toBe(expectedEntry)
  })

  it('accepts a multi-line quoted integrity entry inside packages', async () => {
    const root = await createTempDir()
    const installDir = path.join(root, 'driver')
    const lockfile = [
      "lockfileVersion: '9.0'",
      'packages:',
      "  'electron-driver@0.3.1':",
      '    resolution:',
      `      integrity: '${ELECTRON_DRIVER_INTEGRITY}'`,
    ].join('\n')
    const expectedEntry = await writeFakeElectronDriverInstall(installDir, { lockfile })

    await expect(verifyElectronDriverInstall(installDir)).resolves.toBe(expectedEntry)
  })

  it('rejects wrong package name or version', async () => {
    const root = await createTempDir()
    const wrongVersionDir = path.join(root, 'wrong-version')
    await writeFakeElectronDriverInstall(wrongVersionDir, { version: '0.3.2' })
    await expect(verifyElectronDriverInstall(wrongVersionDir)).rejects.toThrow(/0\.3\.1/)

    const wrongNameDir = path.join(root, 'wrong-name')
    await writeFakeElectronDriverInstall(wrongNameDir, { name: 'other-driver' })
    await expect(verifyElectronDriverInstall(wrongNameDir)).rejects.toThrow(/electron-driver/)
  })

  it('rejects missing, decoy-only, or mismatched lockfile integrity', async () => {
    const root = await createTempDir()
    const wrongIntegrityDir = path.join(root, 'wrong-integrity')
    await writeFakeElectronDriverInstall(wrongIntegrityDir, {
      integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    })
    await expect(verifyElectronDriverInstall(wrongIntegrityDir)).rejects.toThrow(/integrity/i)

    const decoyDir = path.join(root, 'decoy-lockfile')
    await writeFakeElectronDriverInstall(decoyDir, {
      lockfile: [
        "lockfileVersion: '9.0'",
        'packages:',
        '  other-pkg@1.0.0:',
        `    resolution: {integrity: ${ELECTRON_DRIVER_INTEGRITY}}`,
        'snapshots:',
        '  electron-driver@0.3.1:',
        `    resolution: {integrity: ${ELECTRON_DRIVER_INTEGRITY}}`,
      ].join('\n'),
    })
    await expect(verifyElectronDriverInstall(decoyDir)).rejects.toThrow(/integrity/i)
  })

  it('rejects a missing main entry or a main path escaping the package directory', async () => {
    const root = await createTempDir()
    const missingEntryDir = path.join(root, 'missing-entry')
    await writeFakeElectronDriverInstall(missingEntryDir, { omitEntry: true })
    await expect(verifyElectronDriverInstall(missingEntryDir)).rejects.toThrow()

    const traversalDir = path.join(root, 'traversal')
    const outsideFile = path.join(root, 'evil.mjs')
    await writeFile(outsideFile, 'export {}\n', 'utf8')
    await writeFakeElectronDriverInstall(traversalDir, { main: '../../../evil.mjs' })
    await expect(verifyElectronDriverInstall(traversalDir)).rejects.toThrow(/escape|within/i)

    const symlinkEscapeDir = path.join(root, 'symlink-escape')
    await writeFakeElectronDriverInstall(symlinkEscapeDir, { omitEntry: true })
    await symlink(
      outsideFile,
      path.join(symlinkEscapeDir, 'node_modules', 'electron-driver', 'index.mjs'),
    )
    await expect(verifyElectronDriverInstall(symlinkEscapeDir)).rejects.toThrow(/escape|within/i)
  })

  it('reuses a verified install without invoking the package manager', async () => {
    const root = await createTempDir()
    const installDir = path.join(root, 'driver')
    const expectedEntry = await writeFakeElectronDriverInstall(installDir)
    const installPackage = vi.fn(async () => undefined)
    const onInstall = vi.fn()

    const entry = await ensureElectronDriverEntry({
      installDir,
      installPackage,
      onInstall,
    })

    expect(entry).toBe(expectedEntry)
    expect(installPackage).not.toHaveBeenCalled()
    expect(onInstall).not.toHaveBeenCalled()
  })

  it('materializes with --ignore-workspace, --ignore-scripts, and --save-exact when absent', async () => {
    const root = await createTempDir()
    const installDir = path.join(root, 'cache', 'electron-driver-0.3.1')
    const expectedStoreDir = path.join(root, 'cache', '.pnpm-store')
    const onInstall = vi.fn()
    const installPackage = vi.fn(
      async (request: { installDir: string; args: readonly string[] }) => {
        await writeFakeElectronDriverInstall(request.installDir)
      },
    )

    const entry = await ensureElectronDriverEntry({
      installDir,
      installPackage,
      onInstall,
    })

    expect(entry).toBe(path.join(installDir, 'node_modules', 'electron-driver', 'index.mjs'))
    expect(onInstall).toHaveBeenCalledWith(installDir)
    expect(installPackage).toHaveBeenCalledWith({
      installDir,
      storeDir: expectedStoreDir,
      args: [
        'add',
        '--ignore-workspace',
        '--ignore-scripts',
        '--save-exact',
        '--store-dir',
        expectedStoreDir,
        'electron-driver@0.3.1',
      ],
    })
  })

  it('removes installDir when installation fails or yields an unverified package', async () => {
    const root = await createTempDir()
    const failingInstallDir = path.join(root, 'failed-install')
    await expect(
      ensureElectronDriverEntry({
        installDir: failingInstallDir,
        installPackage: async () => {
          throw new Error('registry offline')
        },
      }),
    ).rejects.toThrow('registry offline')
    await expect(access(failingInstallDir)).rejects.toThrow()

    const tamperedInstallDir = path.join(root, 'tampered-install')
    await expect(
      ensureElectronDriverEntry({
        installDir: tamperedInstallDir,
        installPackage: async ({ installDir }) => {
          await writeFakeElectronDriverInstall(installDir, {
            integrity: 'sha512-tampered',
          })
        },
      }),
    ).rejects.toThrow(/integrity/i)
    await expect(access(tamperedInstallDir)).rejects.toThrow()
  })

  it('refuses to materialize into a filesystem root', async () => {
    const fsRoot = path.parse(process.cwd()).root
    await expect(
      ensureElectronDriverEntry({
        installDir: fsRoot,
        installPackage: async () => undefined,
      }),
    ).rejects.toThrow(/filesystem root/i)
  })

  it('resolves the workspace Electron binary and wires comparison adapters', async () => {
    const electronPath = resolveWorkspaceElectronExecutable()
    expect(typeof electronPath).toBe('string')
    expect(electronPath.length).toBeGreaterThan(0)
    await expect(access(electronPath)).resolves.toBeUndefined()

    const root = await createTempDir()
    const installDir = path.join(root, 'driver')
    const expectedEntry = await writeFakeElectronDriverInstall(installDir)
    const adapters = await resolveComparisonAdapters({
      installDir,
      executablePath: electronPath,
    })
    const driverAdapter = adapters.find((adapter) => adapter.target.name === 'electron-driver')
    expect(driverAdapter?.target.args).toEqual([expectedEntry])
    expect(adapters.map((adapter) => adapter.target.name)).toEqual([
      'stagewright',
      'stagewright',
      'electron-driver',
      'electron-driver',
    ])
  })
})
