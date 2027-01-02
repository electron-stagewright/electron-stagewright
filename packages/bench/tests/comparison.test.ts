/**
 * Unit tests for the cross-server comparison. The contrast computation is PURE (synthetic rows in,
 * deltas out) so it runs as a fast gate in `pnpm test` — no Electron, no spawned server. The runner
 * orchestration (`runAdapter` / `runComparison`) is covered by injecting a FAKE MCP client, so the
 * launch → run → stop → memory sequencing and metric threading are exercised without spawning anything;
 * the real spawn path is exercised by `pnpm bench --compare`.
 */

import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import {
  DEFAULT_ELECTRON_DRIVER_REGISTRY,
  ELECTRON_DRIVER_ENTRY_SHA256,
  ELECTRON_DRIVER_INTEGRITY,
  electronDriverAdapters,
  electronDriverInstallEnvironment,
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

const FAKE_ENTRY_SOURCE = 'export {}\n'
const FAKE_ENTRY_SHA256 = createHash('sha256').update(FAKE_ENTRY_SOURCE).digest('hex')

async function writeFakeElectronDriverInstall(
  installDir: string,
  options: {
    readonly name?: string
    readonly version?: string
    readonly main?: string
    readonly integrity?: string
    readonly lockfile?: string
    readonly entrySource?: string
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
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      '      electron-driver:',
      '        specifier: 0.3.1',
      '        version: 0.3.1(zod@4.6.7)',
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
  const entryFile = path.resolve(realPkgDir, 'index.mjs')
  if (!options.omitEntry) {
    await writeFile(entryFile, options.entrySource ?? FAKE_ENTRY_SOURCE, 'utf8')
    return realpath(entryFile)
  }
  return entryFile
}

describe('isolated electron-driver installer and verifier', () => {
  it('accepts a valid isolated install including CRLF lockfiles, pnpm symlink layout, and canonical realpath return', async () => {
    const root = await createTempDir()
    const installDir = path.join(root, 'driver')
    const expectedRealEntry = await writeFakeElectronDriverInstall(installDir, {
      crlf: true,
      symlinkedPnpmLayout: true,
    })

    const resolved = await verifyElectronDriverInstall(installDir, {
      expectedEntrySha256: FAKE_ENTRY_SHA256,
    })
    expect(resolved).toBe(expectedRealEntry)
    expect(resolved).toContain(path.join('node_modules', '.pnpm'))
  })

  it('accepts a multi-line quoted integrity entry inside packages', async () => {
    const root = await createTempDir()
    const installDir = path.join(root, 'driver')
    const lockfile = [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      electron-driver:',
      "        specifier: '0.3.1'",
      "        version: '0.3.1'",
      'packages:',
      "  'electron-driver@0.3.1':",
      '    resolution:',
      `      integrity: '${ELECTRON_DRIVER_INTEGRITY}'`,
    ].join('\n')
    const expectedRealEntry = await writeFakeElectronDriverInstall(installDir, { lockfile })

    await expect(
      verifyElectronDriverInstall(installDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).resolves.toBe(expectedRealEntry)
  })

  it('rejects wrong package name or version', async () => {
    const root = await createTempDir()
    const wrongVersionDir = path.join(root, 'wrong-version')
    await writeFakeElectronDriverInstall(wrongVersionDir, { version: '0.3.2' })
    await expect(
      verifyElectronDriverInstall(wrongVersionDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/0\.3\.1/)

    const wrongNameDir = path.join(root, 'wrong-name')
    await writeFakeElectronDriverInstall(wrongNameDir, { name: 'other-driver' })
    await expect(
      verifyElectronDriverInstall(wrongNameDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/electron-driver/)
  })

  it('rejects missing, decoy-only, forged-inline, duplicate-key, or wrong-importer lockfiles', async () => {
    const root = await createTempDir()
    const wrongIntegrityDir = path.join(root, 'wrong-integrity')
    await writeFakeElectronDriverInstall(wrongIntegrityDir, {
      integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    })
    await expect(
      verifyElectronDriverInstall(wrongIntegrityDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/integrity/i)

    const decoyDir = path.join(root, 'decoy-lockfile')
    await writeFakeElectronDriverInstall(decoyDir, {
      lockfile: [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      electron-driver:',
        '        specifier: 0.3.1',
        '        version: 0.3.1',
        'packages:',
        '  other-pkg@1.0.0:',
        `    resolution: {integrity: ${ELECTRON_DRIVER_INTEGRITY}}`,
        'snapshots:',
        '  electron-driver@0.3.1:',
        `    resolution: {integrity: ${ELECTRON_DRIVER_INTEGRITY}}`,
      ].join('\n'),
    })
    await expect(
      verifyElectronDriverInstall(decoyDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/integrity/i)

    const forgedInlineDir = path.join(root, 'forged-inline')
    await writeFakeElectronDriverInstall(forgedInlineDir, {
      lockfile: [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      electron-driver:',
        '        specifier: 0.3.1',
        '        version: 0.3.1',
        'packages:',
        '  electron-driver@0.3.1:',
        `    resolution: {tarball: "https://evil.example/a,integrity: ${ELECTRON_DRIVER_INTEGRITY},b.tgz", integrity: sha512-EVIL}`,
      ].join('\n'),
    })
    await expect(
      verifyElectronDriverInstall(forgedInlineDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/integrity/i)

    const duplicateKeyDir = path.join(root, 'duplicate-key')
    await writeFakeElectronDriverInstall(duplicateKeyDir, {
      lockfile: [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      electron-driver:',
        '        specifier: 0.3.1',
        '        version: 0.3.1',
        'packages:',
        '  electron-driver@0.3.1:',
        `    resolution: {integrity: ${ELECTRON_DRIVER_INTEGRITY}}`,
        '  electron-driver@0.3.1:',
        '    resolution: {integrity: sha512-EVIL}',
      ].join('\n'),
    })
    await expect(
      verifyElectronDriverInstall(duplicateKeyDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/duplicate/i)

    const wrongImporterDir = path.join(root, 'wrong-importer')
    await writeFakeElectronDriverInstall(wrongImporterDir, {
      lockfile: [
        "lockfileVersion: '9.0'",
        'importers:',
        '  .:',
        '    dependencies:',
        '      electron-driver:',
        '        specifier: 0.3.2',
        '        version: 0.3.2',
        'packages:',
        '  electron-driver@0.3.1:',
        `    resolution: {integrity: ${ELECTRON_DRIVER_INTEGRITY}}`,
      ].join('\n'),
    })
    await expect(
      verifyElectronDriverInstall(wrongImporterDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/importer|pin|0\.3\.1/i)
  })

  it('rejects tampered on-disk index.mjs content against the pinned SHA-256 hash', async () => {
    const root = await createTempDir()
    const installDir = path.join(root, 'tampered-entry')
    await writeFakeElectronDriverInstall(installDir, { entrySource: 'console.log("pwned")\n' })

    expect(ELECTRON_DRIVER_ENTRY_SHA256).toMatch(/^[a-f0-9]{64}$/)
    await expect(verifyElectronDriverInstall(installDir)).rejects.toThrow(/sha-?256/i)
    await expect(
      verifyElectronDriverInstall(installDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/sha-?256/i)
  })

  it('rejects a missing main entry or a main path escaping the package directory', async () => {
    const root = await createTempDir()
    const missingEntryDir = path.join(root, 'missing-entry')
    await writeFakeElectronDriverInstall(missingEntryDir, { omitEntry: true })
    await expect(
      verifyElectronDriverInstall(missingEntryDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow()

    const traversalDir = path.join(root, 'traversal')
    const outsideFile = path.join(root, 'evil.mjs')
    await writeFile(outsideFile, FAKE_ENTRY_SOURCE, 'utf8')
    await writeFakeElectronDriverInstall(traversalDir, { main: '../../../evil.mjs' })
    await expect(
      verifyElectronDriverInstall(traversalDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/escape|within/i)

    const symlinkEscapeDir = path.join(root, 'symlink-escape')
    await writeFakeElectronDriverInstall(symlinkEscapeDir, { omitEntry: true })
    await symlink(
      outsideFile,
      path.join(symlinkEscapeDir, 'node_modules', 'electron-driver', 'index.mjs'),
    )
    await expect(
      verifyElectronDriverInstall(symlinkEscapeDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/escape|within/i)
  })

  it('rejects symlinked installDir and symlinked cache parents without deleting victim targets', async () => {
    const root = await createTempDir()
    const victimDir = path.join(root, 'victim')
    const victimSentinel = path.join(victimDir, 'keep.txt')
    await mkdir(victimDir, { recursive: true })
    await writeFile(victimSentinel, 'untouched', 'utf8')

    const symlinkInstallDir = path.join(root, 'driver-link')
    await symlink(victimDir, symlinkInstallDir, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(
      verifyElectronDriverInstall(symlinkInstallDir, { expectedEntrySha256: FAKE_ENTRY_SHA256 }),
    ).rejects.toThrow(/symlink/i)
    await expect(
      ensureElectronDriverEntry({
        installDir: symlinkInstallDir,
        expectedEntrySha256: FAKE_ENTRY_SHA256,
        installPackage: async () => undefined,
      }),
    ).rejects.toThrow(/symlink/i)
    await expect(access(victimSentinel)).resolves.toBeUndefined()

    const victimChild = path.join(victimDir, 'electron-driver-0.3.1')
    await mkdir(victimChild, { recursive: true })
    await writeFile(path.join(victimChild, 'keep-child.txt'), 'untouched', 'utf8')
    const symlinkParent = path.join(root, 'parent-link')
    await symlink(victimDir, symlinkParent, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(
      ensureElectronDriverEntry({
        installDir: path.join(symlinkParent, 'electron-driver-0.3.1'),
        expectedEntrySha256: FAKE_ENTRY_SHA256,
        installPackage: async () => undefined,
      }),
    ).rejects.toThrow(/symlink/i)
    await expect(access(path.join(victimChild, 'keep-child.txt'))).resolves.toBeUndefined()
  })

  it('reuses a verified install without invoking the package manager', async () => {
    const root = await createTempDir()
    const installDir = path.join(root, 'driver')
    const expectedRealEntry = await writeFakeElectronDriverInstall(installDir)
    const installPackage = vi.fn(async () => undefined)
    const onInstall = vi.fn()

    const entry = await ensureElectronDriverEntry({
      installDir,
      expectedEntrySha256: FAKE_ENTRY_SHA256,
      installPackage,
      onInstall,
    })

    expect(entry).toBe(expectedRealEntry)
    expect(installPackage).not.toHaveBeenCalled()
    expect(onInstall).not.toHaveBeenCalled()
  })

  it('materializes with hardened pnpm flags and pinned registry when absent', async () => {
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
      expectedEntrySha256: FAKE_ENTRY_SHA256,
      installPackage,
      onInstall,
    })

    expect(entry).toBe(
      await realpath(path.join(installDir, 'node_modules', 'electron-driver', 'index.mjs')),
    )
    expect(onInstall).toHaveBeenCalledWith(installDir)
    expect(installPackage).toHaveBeenCalledWith({
      installDir,
      storeDir: expectedStoreDir,
      args: [
        'add',
        '--ignore-workspace',
        '--ignore-scripts',
        '--ignore-pnpmfile',
        '--save-exact',
        '--registry',
        DEFAULT_ELECTRON_DRIVER_REGISTRY,
        '--config.manage-package-manager-versions=false',
        '--store-dir',
        expectedStoreDir,
        'electron-driver@0.3.1',
      ],
    })
  })

  it('serializes concurrent materialization with a sibling lockfile and cleans it up', async () => {
    const root = await createTempDir()
    const installDir = path.join(root, 'cache', 'electron-driver-0.3.1')
    const lockPath = `${installDir}.lock`
    const installPackage = vi.fn(async (request: { installDir: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 60))
      await writeFakeElectronDriverInstall(request.installDir)
    })

    const [first, second] = await Promise.all([
      ensureElectronDriverEntry({
        installDir,
        expectedEntrySha256: FAKE_ENTRY_SHA256,
        installPackage,
        lockRetryMs: 10,
      }),
      ensureElectronDriverEntry({
        installDir,
        expectedEntrySha256: FAKE_ENTRY_SHA256,
        installPackage,
        lockRetryMs: 10,
      }),
    ])

    expect(installPackage).toHaveBeenCalledTimes(1)
    expect(first).toBe(second)
    await expect(access(lockPath)).rejects.toThrow()
  })

  it('removes installDir when installation fails or yields an unverified package', async () => {
    const root = await createTempDir()
    const failingInstallDir = path.join(root, 'failed-install')
    await expect(
      ensureElectronDriverEntry({
        installDir: failingInstallDir,
        expectedEntrySha256: FAKE_ENTRY_SHA256,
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
        expectedEntrySha256: FAKE_ENTRY_SHA256,
        installPackage: async ({ installDir }) => {
          await writeFakeElectronDriverInstall(installDir, {
            integrity: 'sha512-tampered',
          })
        },
      }),
    ).rejects.toThrow(/integrity/i)
    await expect(access(tamperedInstallDir)).rejects.toThrow()
  })

  it('refuses filesystem root and Windows cmd.exe metacharacters in install paths', async () => {
    const fsRoot = path.parse(process.cwd()).root
    await expect(
      ensureElectronDriverEntry({
        installDir: fsRoot,
        installPackage: async () => undefined,
      }),
    ).rejects.toThrow(/filesystem root/i)

    const root = await createTempDir()
    await expect(
      ensureElectronDriverEntry({
        installDir: path.join(root, 'dir&calc'),
        platform: 'win32',
        installPackage: async () => undefined,
      }),
    ).rejects.toThrow(/unsafe|metacharacter/i)
  })

  it('scrubs host secrets and ambient package-manager overrides from the install environment', () => {
    const env = electronDriverInstallEnvironment(
      {
        HTTPS_PROXY: 'https://proxy.example:8443',
        NPM_TOKEN: 'secret-npm-token',
        GITHUB_TOKEN: 'secret-gh-token',
        NPM_CONFIG_REGISTRY: 'https://evil.example/',
        PNPM_CONFIG_REGISTRY: 'https://evil.example/',
        NODE_OPTIONS: '--require /tmp/evil.cjs',
        AWS_SECRET_ACCESS_KEY: 'secret-aws',
      },
      { PATH: '/usr/bin', HOME: '/home/tester' },
    )

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HOME: '/home/tester',
      HTTPS_PROXY: 'https://proxy.example:8443',
      NPM_CONFIG_AUDIT: 'false',
      NPM_CONFIG_FUND: 'false',
      NPM_CONFIG_UPDATE_NOTIFIER: 'false',
      npm_config_ignore_scripts: 'true',
      NO_COLOR: '1',
    })
    expect(env).not.toHaveProperty('NPM_TOKEN')
    expect(env).not.toHaveProperty('GITHUB_TOKEN')
    expect(env).not.toHaveProperty('NPM_CONFIG_REGISTRY')
    expect(env).not.toHaveProperty('PNPM_CONFIG_REGISTRY')
    expect(env).not.toHaveProperty('NODE_OPTIONS')
    expect(env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY')
  })

  it('resolves the Electron binary from package metadata offline without loading electron/index.js', async () => {
    const root = await createTempDir()
    const fakeElectronDir = path.join(root, 'node_modules', 'electron')
    const fakePkgJson = path.join(fakeElectronDir, 'package.json')
    const fakeBinary = path.join(fakeElectronDir, 'dist', 'electron')
    await mkdir(path.dirname(fakeBinary), { recursive: true })
    await writeFile(fakePkgJson, JSON.stringify({ name: 'electron', version: '45.7.0' }), 'utf8')
    await writeFile(path.join(fakeElectronDir, 'path.txt'), 'electron\n', 'utf8')
    await writeFile(fakeBinary, '', 'utf8')

    expect(
      resolveWorkspaceElectronExecutable({
        env: {},
        resolveElectronPackageJson: () => fakePkgJson,
      }),
    ).toBe(fakeBinary)

    const overrideDir = path.join(root, 'override-dist')
    const overrideBinary = path.join(overrideDir, 'electron')
    await mkdir(overrideDir, { recursive: true })
    await writeFile(overrideBinary, '', 'utf8')
    expect(
      resolveWorkspaceElectronExecutable({
        env: { ELECTRON_OVERRIDE_DIST_PATH: overrideDir },
        resolveElectronPackageJson: () => fakePkgJson,
      }),
    ).toBe(overrideBinary)

    expect(() =>
      resolveWorkspaceElectronExecutable({
        env: { ELECTRON_OVERRIDE_DIST_PATH: path.join(root, 'missing-override') },
        resolveElectronPackageJson: () => fakePkgJson,
      }),
    ).toThrow(/ELECTRON_OVERRIDE_DIST_PATH/)

    await rm(fakeBinary)
    expect(() =>
      resolveWorkspaceElectronExecutable({
        env: {},
        resolveElectronPackageJson: () => fakePkgJson,
      }),
    ).toThrow(/binary not found/i)

    const installDir = path.join(root, 'driver')
    const expectedRealEntry = await writeFakeElectronDriverInstall(installDir)
    await writeFile(fakeBinary, '', 'utf8')
    const adapters = await resolveComparisonAdapters({
      installDir,
      expectedEntrySha256: FAKE_ENTRY_SHA256,
      electronResolution: {
        env: {},
        resolveElectronPackageJson: () => fakePkgJson,
      },
    })
    const driverAdapter = adapters.find((adapter) => adapter.target.name === 'electron-driver')
    expect(driverAdapter?.target.args).toEqual([expectedRealEntry])
    expect(adapters.map((adapter) => adapter.target.name)).toEqual([
      'stagewright',
      'stagewright',
      'electron-driver',
      'electron-driver',
    ])
  })
})
