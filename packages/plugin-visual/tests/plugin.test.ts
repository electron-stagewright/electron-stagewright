/** In-process contract coverage for safe visual baseline operations. */

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'

import type { StagewrightServer, TransportCapabilities } from '@electron-stagewright/core'
import {
  FakeSession,
  fullCapabilities,
  TestLifecycle,
  type FakeSessionOptions,
} from '@electron-stagewright/testkit'
import { PNG } from 'pngjs'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'

import packageJson from '../package.json' with { type: 'json' }
import { PREPARE_CAPTURE_BODY, type CapturePreparationResult } from '../src/capture.js'
import { currentVisualComparator, MAX_PIXELS } from '../src/image.js'
import visualPlugin from '../src/index.js'

const lifecycle = new TestLifecycle()
const directories = new Set<string>()
afterEach(async () => {
  await lifecycle.cleanup()
  await Promise.all(
    [...directories].map((directory) => rm(directory, { recursive: true, force: true })),
  )
  directories.clear()
})

interface VisualRoots {
  readonly baselineDir: string
  readonly artifactsDir: string
}

async function roots(): Promise<VisualRoots> {
  const root = await mkdtemp(path.join(tmpdir(), 'stagewright-visual-'))
  directories.add(root)
  return { baselineDir: path.join(root, 'baselines'), artifactsDir: path.join(root, 'artifacts') }
}

function png(red: number, width = 2, height = 1): Buffer {
  const image = new PNG({ width, height, fill: true })
  for (let index = 0; index < image.data.length; index += 4) {
    image.data[index] = red
    image.data[index + 1] = 20
    image.data[index + 2] = 30
    image.data[index + 3] = 255
  }
  return PNG.sync.write(image)
}

function pngWithRects(
  width: number,
  height: number,
  base: readonly [number, number, number, number],
  rects: readonly {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly rgba: readonly [number, number, number, number]
  }[],
): Buffer {
  const image = new PNG({ width, height, fill: true })
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let color = base
      for (const rect of rects) {
        if (x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height) {
          color = rect.rgba
        }
      }
      const offset = (y * width + x) * 4
      image.data[offset] = color[0]
      image.data[offset + 1] = color[1]
      image.data[offset + 2] = color[2]
      image.data[offset + 3] = color[3]
    }
  }
  return PNG.sync.write(image)
}

function oversizedPngHeader(): Buffer {
  const header = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header)
  header.writeUInt32BE(13, 8)
  header.write('IHDR', 12, 'ascii')
  header.writeUInt32BE(4_001, 16)
  header.writeUInt32BE(4_000, 20)
  return header
}

function session(
  screenshot: Buffer,
  opts: {
    readonly colorScheme?: 'dark' | 'light' | 'no-preference'
    readonly electronVersion?: string
    readonly userAgent?: string
    readonly masksTruncated?: boolean
    readonly preparation?: unknown
    readonly surfaces?: FakeSessionOptions['surfaces']
  } = {},
): FakeSession {
  const electronVersion = opts.electronVersion ?? '42.3.0'
  return new FakeSession({
    screenshotResult: screenshot,
    windows: [{ id: 'window-1', index: 0, title: 'Visual fixture', visible: true, focused: true }],
    ...(opts.surfaces !== undefined ? { surfaces: opts.surfaces } : {}),
    evaluate: async (_target, body) => {
      if (body.includes('const input = arg')) {
        return (
          opts.preparation ?? {
            kind: 'prepared',
            masksTruncated: opts.masksTruncated ?? false,
            environment: {
              electronVersion,
              userAgent: opts.userAgent ?? `VisualFixture Electron/${electronVersion}`,
              viewport: { width: 800, height: 600 },
              devicePixelRatio: 1,
              colorScheme: opts.colorScheme ?? 'light',
              locale: 'en-US',
            },
          }
        )
      }
      return { cleaned: true }
    },
  })
}

async function open(
  roots: VisualRoots,
  current: FakeSession,
  opts: { readonly capabilities?: TransportCapabilities; readonly fontFingerprint?: string } = {},
): Promise<StagewrightServer> {
  const { server } = await lifecycle.createPluginTestServer(visualPlugin, {
    session: current,
    capabilities: opts.capabilities ?? fullCapabilities(),
    pluginConfigs: {
      visual: {
        ...roots,
        ...(opts.fontFingerprint !== undefined ? { fontFingerprint: opts.fontFingerprint } : {}),
      },
    },
  })
  return server
}

async function launch(server: StagewrightServer): Promise<string> {
  return lifecycle.launch(server)
}

describe('visual plugin (in-process)', () => {
  it('advertises its explicit roots, BrowserWindow contract, and non-eval-gated tools', async () => {
    const configured = await roots()
    const server = await open(configured, session(png(10)), { fontFingerprint: 'fonts-v1' })
    expect(await server.dispatcher.dispatch('electron_plugins', {})).toMatchObject({
      ok: true,
      plugins: [
        {
          name: 'visual',
          version: packageJson.version,
          tools: [
            { name: 'visual_capture', state: 'enabled' },
            { name: 'visual_expect', state: 'enabled' },
            { name: 'visual_update_baseline', state: 'enabled' },
          ],
          requirements: {
            transportCapabilities: ['supportsRendererEval', 'supportsSurfaceTargeting'],
          },
          effectiveConfig: {
            baselineDir: configured.baselineDir,
            artifactsDir: configured.artifactsDir,
            fontFingerprint: 'fonts-v1',
          },
        },
      ],
    })
    for (const name of ['visual_capture', 'visual_expect', 'visual_update_baseline']) {
      const manifest = server.dispatcher.listManifest().find((entry) => entry.name === name)
      expect(manifest?.requiresEvalFlag).toBeUndefined()
    }
  })

  it('keeps capture, explicit baseline update, and matching expectation separate', async () => {
    const configured = await roots()
    const current = session(png(10), { masksTruncated: true })
    const server = await open(configured, current, { fontFingerprint: 'fonts-v1' })
    const sessionId = await launch(server)
    const evaluate = vi.spyOn(current, 'evaluate')

    const capture = await server.dispatcher.dispatch('visual_capture', {
      sessionId,
      name: 'checkout',
      masks: ['.clock'],
    })
    // The preparation waits for frames, which a frozen page clock would never deliver.
    expect(evaluate.mock.calls[0]?.[3]).toEqual({ realTimers: true })
    expect(capture).toMatchObject({
      ok: true,
      surface_id: '__default__',
      masks_truncated: true,
      artifact: { path: expect.stringContaining('.capture.png') },
      metadata: {
        schemaVersion: 2,
        comparator: currentVisualComparator(),
      },
    })
    await expect(readdir(configured.baselineDir)).rejects.toMatchObject({ code: 'ENOENT' })

    expect(
      await server.dispatcher.dispatch('visual_expect', { sessionId, name: 'checkout' }),
    ).toMatchObject({ ok: false, code: 'visual.BASELINE_NOT_FOUND' })

    const updated = await server.dispatcher.dispatch('visual_update_baseline', {
      sessionId,
      name: 'checkout',
      confirm: true,
      masks: ['.clock'],
    })
    expect(updated).toMatchObject({
      ok: true,
      baseline: { replaced: true },
      metadata: {
        schemaVersion: 2,
        comparator: currentVisualComparator(),
      },
    })

    expect(
      await server.dispatcher.dispatch('visual_expect', {
        sessionId,
        name: 'checkout',
        masks: ['.clock'],
      }),
    ).toMatchObject({
      ok: true,
      matched: true,
      image: { width: 2, height: 1 },
      diff_pixels: 0,
      diff_ratio: 0,
      ignored_pixels: 0,
      ignored_ratio: 0,
      comparator_changed: false,
    })
    expect(current.screenshotCalls).toHaveLength(3)
    expect(current.screenshotCalls[0]).toMatchObject({ target: { kind: 'id', id: 'window-1' } })
  })

  it('requires the literal confirmation field before replacing a baseline', async () => {
    const configured = await roots()
    const server = await open(configured, session(png(10)))
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('visual_update_baseline', {
        sessionId,
        name: 'checkout',
        confirm: false,
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('writes unique actual and diff artifacts for mismatches without changing the baseline', async () => {
    const configured = await roots()
    const baselineServer = await open(configured, session(png(10)))
    const baselineSessionId = await launch(baselineServer)
    await expect(
      baselineServer.dispatcher.dispatch('visual_update_baseline', {
        sessionId: baselineSessionId,
        name: 'checkout',
        confirm: true,
      }),
    ).resolves.toMatchObject({ ok: true })
    const baselineBefore = await readFile(path.join(configured.baselineDir, 'checkout.png'))

    const comparisonServer = await open(configured, session(png(240)))
    const comparisonSessionId = await launch(comparisonServer)
    const results = await Promise.all(
      [1, 2].map(() =>
        comparisonServer.dispatcher.dispatch('visual_expect', {
          sessionId: comparisonSessionId,
          name: 'checkout',
        }),
      ),
    )
    for (const result of results) {
      expect(result).toMatchObject({
        ok: false,
        code: 'visual.MISMATCH',
        details: {
          diff_pixels: expect.any(Number),
          actual_path: expect.stringMatching(/\.mismatch[\\/]actual\.png$/),
          diff_path: expect.stringMatching(/\.mismatch[\\/]diff\.png$/),
        },
      })
    }
    const artifacts = await readdir(configured.artifactsDir)
    expect(artifacts.filter((entry) => entry.endsWith('.mismatch'))).toHaveLength(2)
    await expect(
      Promise.all(
        artifacts.map(async (entry) =>
          readdir(path.join(configured.artifactsDir, entry)).then((files) => files.sort()),
        ),
      ),
    ).resolves.toEqual([
      ['actual.png', 'diff.png'],
      ['actual.png', 'diff.png'],
    ])
    await expect(readFile(path.join(configured.baselineDir, 'checkout.png'))).resolves.toEqual(
      baselineBefore,
    )
  })

  it('rejects environment or capture-profile differences before computing a diff', async () => {
    const configured = await roots()
    const baselineServer = await open(configured, session(png(10), { colorScheme: 'light' }))
    const baselineSessionId = await launch(baselineServer)
    await baselineServer.dispatcher.dispatch('visual_update_baseline', {
      sessionId: baselineSessionId,
      name: 'checkout',
      confirm: true,
    })

    const comparisonServer = await open(configured, session(png(10), { colorScheme: 'dark' }))
    const comparisonSessionId = await launch(comparisonServer)
    const mismatch = await comparisonServer.dispatcher.dispatch('visual_expect', {
      sessionId: comparisonSessionId,
      name: 'checkout',
    })
    expect(mismatch).toMatchObject({
      ok: false,
      code: 'visual.ENV_MISMATCH',
      error: expect.stringContaining('environment.colorScheme'),
      details: {
        fields: expect.arrayContaining(['environment.colorScheme']),
        differences: [{ field: 'environment.colorScheme', expected: 'light', actual: 'dark' }],
      },
    })
    if (!mismatch.ok) {
      expect(mismatch.error).toContain('light')
      expect(mismatch.error).toContain('dark')
    }
    await expect(readdir(configured.artifactsDir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps baselines valid across app version bumps on v2 and legacy v1 sidecars', async () => {
    const configured = await roots()
    const uaV1 =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) my-app/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36'
    const uaV2 =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) my-app/1.0.1 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36'

    const baselineServer = await open(
      configured,
      session(png(10), { electronVersion: '45.7.0', userAgent: uaV1 }),
    )
    const baselineSessionId = await launch(baselineServer)
    await baselineServer.dispatcher.dispatch('visual_update_baseline', {
      sessionId: baselineSessionId,
      name: 'checkout',
      confirm: true,
    })
    const sidecarPath = path.join(configured.baselineDir, 'checkout.meta.json')
    const rawV2Sidecar = await readFile(sidecarPath, 'utf8')

    const bumpedServer = await open(
      configured,
      session(png(10), { electronVersion: '45.7.0', userAgent: uaV2 }),
    )
    const bumpedSessionId = await launch(bumpedServer)
    const v2Result = await bumpedServer.dispatcher.dispatch('visual_expect', {
      sessionId: bumpedSessionId,
      name: 'checkout',
    })
    expect(v2Result).toMatchObject({
      ok: true,
      matched: true,
      diff_pixels: 0,
      comparator_changed: false,
    })
    if (v2Result.ok) {
      expect(v2Result).not.toHaveProperty('environment_warning')
    }
    await expect(readFile(sidecarPath, 'utf8')).resolves.toBe(rawV2Sidecar)

    // Legacy schemaVersion 1 baseline with older app version also matches without sidecar edits.
    const parsed = JSON.parse(rawV2Sidecar) as Record<string, unknown>
    delete parsed['comparator']
    parsed['schemaVersion'] = 1
    const rawV1Sidecar = `${JSON.stringify(parsed, null, 2)}\n`
    await writeFile(sidecarPath, rawV1Sidecar)

    const v1Result = await bumpedServer.dispatcher.dispatch('visual_expect', {
      sessionId: bumpedSessionId,
      name: 'checkout',
    })
    expect(v1Result).toMatchObject({
      ok: true,
      matched: true,
      comparator_changed: true,
      comparator_warning: expect.stringContaining('schemaVersion 1'),
    })
    if (v1Result.ok) {
      expect(v1Result).not.toHaveProperty('environment_warning')
    }
    await expect(readFile(sidecarPath, 'utf8')).resolves.toBe(rawV1Sidecar)
  })

  it('rejects Chromium major and one-sided Chrome/ mismatches with expected and current values', async () => {
    const configured = await roots()
    const baseUa = 'my-app/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36'
    const baselineServer = await open(
      configured,
      session(png(10), { electronVersion: '45.7.0', userAgent: baseUa }),
    )
    const baselineSessionId = await launch(baselineServer)
    await baselineServer.dispatcher.dispatch('visual_update_baseline', {
      sessionId: baselineSessionId,
      name: 'checkout',
      confirm: true,
    })

    const nextChromeServer = await open(
      configured,
      session(png(10), {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/143.0.7499.10 Electron/45.7.0 Safari/537.36',
      }),
    )
    const nextChromeSessionId = await launch(nextChromeServer)
    const majorMismatch = await nextChromeServer.dispatcher.dispatch('visual_expect', {
      sessionId: nextChromeSessionId,
      name: 'checkout',
    })
    expect(majorMismatch).toMatchObject({
      ok: false,
      code: 'visual.ENV_MISMATCH',
      error: expect.stringContaining('environment.chromiumVersion'),
      details: {
        fields: ['environment.chromiumVersion'],
        differences: [
          {
            field: 'environment.chromiumVersion',
            expected: '142.0.7444.52',
            actual: '143.0.7499.10',
          },
        ],
      },
    })
    if (!majorMismatch.ok) {
      expect(majorMismatch.error).toContain('142.0.7444.52')
      expect(majorMismatch.error).toContain('143.0.7499.10')
    }

    const noChromeServer = await open(
      configured,
      session(png(10), {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Electron/45.7.0 Safari/537.36',
      }),
    )
    const noChromeSessionId = await launch(noChromeServer)
    const missingChrome = await noChromeServer.dispatcher.dispatch('visual_expect', {
      sessionId: noChromeSessionId,
      name: 'checkout',
    })
    expect(missingChrome).toMatchObject({
      ok: false,
      code: 'visual.ENV_MISMATCH',
      details: {
        fields: ['environment.chromiumVersion'],
        differences: [
          { field: 'environment.chromiumVersion', expected: '142.0.7444.52', actual: null },
        ],
      },
    })
    if (!missingChrome.ok) {
      expect(missingChrome.error).toContain('unset')
    }
  })

  it('warns on stable Electron and same-major Chromium patch updates on both match and mismatch', async () => {
    const configured = await roots()
    const baselineServer = await open(
      configured,
      session(png(10), {
        electronVersion: '45.7.0',
        userAgent: 'my-app/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
      }),
    )
    const baselineSessionId = await launch(baselineServer)
    await baselineServer.dispatcher.dispatch('visual_update_baseline', {
      sessionId: baselineSessionId,
      name: 'checkout',
      confirm: true,
    })

    const patchedOpts = {
      electronVersion: '45.7.1',
      userAgent: 'my-app/1.0.0 Chrome/142.0.7444.175 Electron/45.7.1 Safari/537.36',
    } as const

    const matchServer = await open(configured, session(png(10), patchedOpts))
    const matchSessionId = await launch(matchServer)
    const matchResult = await matchServer.dispatcher.dispatch('visual_expect', {
      sessionId: matchSessionId,
      name: 'checkout',
    })
    expect(matchResult).toMatchObject({
      ok: true,
      matched: true,
      environment_warning: expect.stringContaining('45.7.1'),
    })
    if (matchResult.ok) {
      expect(matchResult['environment_warning']).toContain('45.7.0')
      expect(matchResult['environment_warning']).toContain('142.0.7444.52')
      expect(matchResult['environment_warning']).toContain('142.0.7444.175')
    }

    const mismatchServer = await open(configured, session(png(240), patchedOpts))
    const mismatchSessionId = await launch(mismatchServer)
    const mismatchResult = await mismatchServer.dispatcher.dispatch('visual_expect', {
      sessionId: mismatchSessionId,
      name: 'checkout',
    })
    expect(mismatchResult).toMatchObject({
      ok: false,
      code: 'visual.MISMATCH',
      details: {
        environment_warning: expect.stringContaining('45.7.1'),
      },
      next_actions: expect.arrayContaining([expect.stringContaining('45.7.1')]),
    })
  })

  it('rejects Electron minor and prerelease mismatches with both versions in error and details', async () => {
    const configured = await roots()
    const cases: readonly [string, string][] = [
      ['45.7.0', '45.8.0'],
      ['46.0.0-beta.8', '46.0.0-beta.9'],
    ]
    for (const [index, [expectedVersion, actualVersion]] of cases.entries()) {
      const name = `electron-ver-${index}`
      const baselineServer = await open(
        configured,
        session(png(10), {
          electronVersion: expectedVersion,
          userAgent: `my-app/1.0.0 Chrome/142.0.7444.52 Electron/${expectedVersion} Safari/537.36`,
        }),
      )
      const baselineSessionId = await launch(baselineServer)
      await baselineServer.dispatcher.dispatch('visual_update_baseline', {
        sessionId: baselineSessionId,
        name,
        confirm: true,
      })

      const comparisonServer = await open(
        configured,
        session(png(10), {
          electronVersion: actualVersion,
          userAgent: `my-app/1.0.0 Chrome/142.0.7444.52 Electron/${actualVersion} Safari/537.36`,
        }),
      )
      const comparisonSessionId = await launch(comparisonServer)
      const result = await comparisonServer.dispatcher.dispatch('visual_expect', {
        sessionId: comparisonSessionId,
        name,
      })
      expect(result).toMatchObject({
        ok: false,
        code: 'visual.ENV_MISMATCH',
        error: expect.stringContaining('environment.electronVersion'),
        details: {
          fields: ['environment.electronVersion'],
          differences: [
            {
              field: 'environment.electronVersion',
              expected: expectedVersion,
              actual: actualVersion,
            },
          ],
        },
      })
      if (!result.ok) {
        expect(result.error).toContain(expectedVersion)
        expect(result.error).toContain(actualVersion)
      }
    }
  })

  it('extracts the trailing standalone Electron token in renderer capture preparation', async () => {
    async function runPrepare(userAgent: string): Promise<CapturePreparationResult> {
      const appended: unknown[] = []
      const sandbox = {
        arg: {
          token: 'tok-1',
          animations: 'disabled',
          caret: 'hide',
          masks: [],
          settleMs: 0,
        },
        requestAnimationFrame: (cb: () => void) => {
          cb()
        },
        setTimeout,
        window: {
          innerWidth: 800,
          innerHeight: 600,
          devicePixelRatio: 1,
          scrollX: 0,
          scrollY: 0,
          matchMedia: (query: string) => ({ matches: query.includes('light') }),
        },
        document: {
          documentElement: { scrollWidth: 800, scrollHeight: 600, append: () => {} },
          head: { append: (el: unknown) => appended.push(el) },
          body: { append: (el: unknown) => appended.push(el) },
          createElement: () => ({
            textContent: '',
            style: {},
            setAttribute: () => {},
            remove: () => {},
          }),
          querySelectorAll: () => [],
        },
        navigator: { userAgent, language: 'en-US' },
      }
      const script = `(async () => {\n${PREPARE_CAPTURE_BODY}\n})()`
      return (await vm.runInNewContext(script, sandbox)) as CapturePreparationResult
    }

    const withHyphenApp = await runPrepare(
      'Mozilla/5.0 AppleWebKit/537.36 my-Electron/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
    )
    expect(withHyphenApp).toMatchObject({
      kind: 'prepared',
      environment: { electronVersion: '45.7.0' },
    })

    const withCollisionApp = await runPrepare(
      'Mozilla/5.0 AppleWebKit/537.36 Electron/1.0.0 Chrome/142.0.7444.52 Electron/45.7.0 Safari/537.36',
    )
    expect(withCollisionApp).toMatchObject({
      kind: 'prepared',
      environment: { electronVersion: '45.7.0' },
    })

    const withoutStandaloneToken = await runPrepare('Mozilla/5.0 my-Electron/1.0.0 Safari/537.36')
    expect(withoutStandaloneToken).toMatchObject({
      kind: 'prepared',
      environment: { electronVersion: 'unknown' },
    })
  })

  it('rejects an externally substituted symlink or mismatched metadata sidecar', async () => {
    const configured = await roots()
    const server = await open(configured, session(png(10)))
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('visual_update_baseline', {
      sessionId,
      name: 'checkout',
      confirm: true,
    })
    const outside = path.join(path.dirname(configured.baselineDir), 'outside.png')
    await writeFile(outside, png(240))
    await rm(path.join(configured.baselineDir, 'checkout.png'))
    await symlink(outside, path.join(configured.baselineDir, 'checkout.png'))
    expect(
      await server.dispatcher.dispatch('visual_expect', { sessionId, name: 'checkout' }),
    ).toMatchObject({ ok: false, code: 'visual.PATH_INVALID' })

    await rm(path.join(configured.baselineDir, 'checkout.png'))
    await writeFile(path.join(configured.baselineDir, 'checkout.png'), png(10))
    await writeFile(path.join(configured.baselineDir, 'checkout.meta.json'), '{"bad":true}\n')
    expect(
      await server.dispatcher.dispatch('visual_expect', { sessionId, name: 'checkout' }),
    ).toMatchObject({ ok: false, code: 'visual.BASELINE_INVALID' })
  })

  it('rejects an unreadable verified baseline before checking its environment', async () => {
    const configured = await roots()
    const baselineServer = await open(configured, session(png(10), { colorScheme: 'light' }))
    const baselineSessionId = await launch(baselineServer)
    await baselineServer.dispatcher.dispatch('visual_update_baseline', {
      sessionId: baselineSessionId,
      name: 'checkout',
      confirm: true,
    })
    const corrupt = Buffer.from('not a png')
    const sidecarPath = path.join(configured.baselineDir, 'checkout.meta.json')
    const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as { image: { sha256: string } }
    sidecar.image.sha256 = createHash('sha256').update(corrupt).digest('hex')
    await writeFile(path.join(configured.baselineDir, 'checkout.png'), corrupt)
    await writeFile(sidecarPath, `${JSON.stringify(sidecar)}\n`)

    const comparisonServer = await open(configured, session(png(10), { colorScheme: 'dark' }))
    const comparisonSessionId = await launch(comparisonServer)
    expect(
      await comparisonServer.dispatcher.dispatch('visual_expect', {
        sessionId: comparisonSessionId,
        name: 'checkout',
      }),
    ).toMatchObject({ ok: false, code: 'visual.BASELINE_INVALID' })
  })

  it('preserves core session errors and rejects an unconfigured root before capture', async () => {
    const configured = await roots()
    const missingSession = await open(configured, session(png(10)))
    expect(
      await missingSession.dispatcher.dispatch('visual_capture', {
        sessionId: 'stopped-session',
        name: 'checkout',
      }),
    ).toMatchObject({ ok: false, code: 'NOT_RUNNING' })

    const current = session(png(10))
    const { server } = await lifecycle.createPluginTestServer(visualPlugin, {
      session: current,
      capabilities: fullCapabilities(),
    })
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('visual_capture', { sessionId, name: 'checkout' }),
    ).toMatchObject({ ok: false, code: 'visual.PATH_INVALID' })
    expect(current.screenshotCalls).toHaveLength(0)
  })

  it('rejects an oversized PNG header before image decoding allocates its pixel buffer', async () => {
    const configured = await roots()
    const server = await open(configured, session(oversizedPngHeader()))
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('visual_capture', { sessionId, name: 'checkout' }),
    ).toMatchObject({ ok: false, code: 'visual.IMAGE_TOO_LARGE' })
  })

  it('rejects capture CSS that could load an external resource', async () => {
    const configured = await roots()
    const server = await open(configured, session(png(10)))
    const sessionId = await launch(server)
    expect(
      await server.dispatcher.dispatch('visual_capture', {
        sessionId,
        name: 'checkout',
        style: "body { background: url('https://example.test/track'); }",
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
  })

  it('fails clearly for unsupported capabilities, non-window surfaces, invalid selectors, and unstable preparation', async () => {
    const configured = await roots()
    const unsupported = await open(configured, session(png(10)), {
      capabilities: fullCapabilities({ supportsRendererEval: false }),
    })
    const unsupportedId = await launch(unsupported)
    expect(
      await unsupported.dispatcher.dispatch('visual_capture', {
        sessionId: unsupportedId,
        name: 'checkout',
      }),
    ).toMatchObject({ ok: false, code: 'visual.UNSUPPORTED' })

    const frame = await open(
      configured,
      session(png(10), {
        surfaces: [
          {
            id: 'frame-1',
            kind: 'frame',
            active: true,
            capabilities: { snapshot: true, interaction: true, rendererEval: true },
          },
        ],
      }),
    )
    const frameId = await launch(frame)
    expect(
      await frame.dispatcher.dispatch('visual_capture', { sessionId: frameId, name: 'checkout' }),
    ).toMatchObject({ ok: false, code: 'visual.SURFACE_UNSUPPORTED' })

    const invalid = await open(
      configured,
      session(png(10), {
        preparation: { kind: 'invalid_selector', selector: '[', message: 'bad selector' },
      }),
    )
    const invalidId = await launch(invalid)
    expect(
      await invalid.dispatcher.dispatch('visual_capture', {
        sessionId: invalidId,
        name: 'checkout',
        masks: ['['],
      }),
    ).toMatchObject({ ok: false, code: 'visual.INVALID_SELECTOR' })

    const unstable = await open(configured, session(png(10), { preparation: { kind: 'unstable' } }))
    const unstableId = await launch(unstable)
    expect(
      await unstable.dispatcher.dispatch('visual_capture', {
        sessionId: unstableId,
        name: 'checkout',
      }),
    ).toMatchObject({ ok: false, code: 'visual.UNSTABLE' })
  })

  it('reads legacy schemaVersion 1 baselines with non-blocking comparator warnings on match and mismatch', async () => {
    const configured = await roots()
    const baselineServer = await open(configured, session(png(10)))
    const baselineSessionId = await launch(baselineServer)
    await baselineServer.dispatcher.dispatch('visual_update_baseline', {
      sessionId: baselineSessionId,
      name: 'legacy',
      confirm: true,
    })

    const sidecarPath = path.join(configured.baselineDir, 'legacy.meta.json')
    const legacySidecar = JSON.parse(await readFile(sidecarPath, 'utf8')) as Record<string, unknown>
    delete legacySidecar['comparator']
    legacySidecar['schemaVersion'] = 1
    await writeFile(sidecarPath, `${JSON.stringify(legacySidecar, null, 2)}\n`)

    const matchResult = await baselineServer.dispatcher.dispatch('visual_expect', {
      sessionId: baselineSessionId,
      name: 'legacy',
    })
    expect(matchResult).toMatchObject({
      ok: true,
      matched: true,
      comparator_changed: true,
      comparator_warning: expect.stringContaining('schemaVersion 1'),
    })
    if (matchResult.ok) {
      expect(matchResult['comparator_warning']).toContain(
        `${currentVisualComparator().name}@${currentVisualComparator().version}`,
      )
    }

    const mismatchServer = await open(configured, session(png(240)))
    const mismatchSessionId = await launch(mismatchServer)
    const mismatchResult = await mismatchServer.dispatcher.dispatch('visual_expect', {
      sessionId: mismatchSessionId,
      name: 'legacy',
    })
    expect(mismatchResult).toMatchObject({
      ok: false,
      code: 'visual.MISMATCH',
      details: {
        comparator_changed: true,
        comparator_warning: expect.stringContaining('schemaVersion 1'),
      },
      next_actions: expect.arrayContaining([expect.stringContaining('visual_update_baseline')]),
    })
  })

  it('warns on future or non-semver v2 comparators without rejecting them, ignores minor bumps, and flags schemaVersion > 2', async () => {
    const configured = await roots()
    const server = await open(configured, session(png(10)))
    const sessionId = await launch(server)
    await server.dispatcher.dispatch('visual_update_baseline', {
      sessionId,
      name: 'compat',
      confirm: true,
    })
    const sidecarPath = path.join(configured.baselineDir, 'compat.meta.json')
    const base = JSON.parse(await readFile(sidecarPath, 'utf8')) as Record<string, unknown>

    // Same major + metric with higher minor => no warning.
    await writeFile(
      sidecarPath,
      `${JSON.stringify({ ...base, comparator: { name: 'pixelmatch', version: '8.1.0', metric: 'oklab-hyab' } })}\n`,
    )
    const minorResult = await server.dispatcher.dispatch('visual_expect', {
      sessionId,
      name: 'compat',
    })
    expect(minorResult).toMatchObject({ ok: true, comparator_changed: false })
    if (minorResult.ok) {
      expect(minorResult).not.toHaveProperty('comparator_warning')
    }

    // Future metric or non-semver version => accepted with comparator warning.
    for (const comparator of [
      { name: 'pixelmatch', version: '8.0.0', metric: 'future-metric' },
      { name: 'pixelmatch', version: 'next', metric: 'oklab-hyab' },
    ]) {
      await writeFile(sidecarPath, `${JSON.stringify({ ...base, comparator })}\n`)
      expect(
        await server.dispatcher.dispatch('visual_expect', { sessionId, name: 'compat' }),
      ).toMatchObject({
        ok: true,
        matched: true,
        comparator_changed: true,
        comparator_warning: expect.stringContaining(
          `${comparator.name}@${comparator.version} (${comparator.metric})`,
        ),
      })
    }

    // Newer schemaVersion > 2 => clear upgrade diagnostic instead of generic schema mismatch.
    await writeFile(sidecarPath, `${JSON.stringify({ ...base, schemaVersion: 3 })}\n`)
    expect(
      await server.dispatcher.dispatch('visual_expect', { sessionId, name: 'compat' }),
    ).toMatchObject({
      ok: false,
      code: 'visual.BASELINE_INVALID',
      error: expect.stringContaining('schemaVersion 3'),
      hint: expect.stringContaining('schemaVersion'),
      next_actions: [expect.stringContaining('Upgrade @electron-stagewright/plugin-visual')],
    })
  })

  it('masks physical-pixel ignoreRegions without mutating the DOM, detects outside changes, clamps edges, and validates bounds', async () => {
    const configured = await roots()
    const baseImage = pngWithRects(
      16,
      16,
      [240, 240, 240, 255],
      [{ x: 1, y: 1, width: 4, height: 4, rgba: [40, 90, 180, 255] }],
    )
    const baselineServer = await open(configured, session(baseImage))
    const baselineSessionId = await launch(baselineServer)
    await baselineServer.dispatcher.dispatch('visual_update_baseline', {
      sessionId: baselineSessionId,
      name: 'regions',
      confirm: true,
    })

    // Dynamic region (1..5, 1..5) changed, fully covered by ignoreRegions => match.
    const changedDynamicOnly = pngWithRects(
      16,
      16,
      [240, 240, 240, 255],
      [{ x: 1, y: 1, width: 4, height: 4, rgba: [220, 60, 20, 255] }],
    )
    const dynamicServer = await open(configured, session(changedDynamicOnly))
    const dynamicSessionId = await launch(dynamicServer)
    expect(
      await dynamicServer.dispatcher.dispatch('visual_expect', {
        sessionId: dynamicSessionId,
        name: 'regions',
        ignoreRegions: [{ x: 1, y: 1, width: 4, height: 4 }],
      }),
    ).toMatchObject({
      ok: true,
      matched: true,
      image: { width: 16, height: 16 },
      diff_pixels: 0,
      diff_ratio: 0,
      ignored_pixels: 16,
      ignored_ratio: 16 / 256,
    })

    // Partially overflowing region clamps cleanly without pixelmatch throwing.
    expect(
      await dynamicServer.dispatcher.dispatch('visual_expect', {
        sessionId: dynamicSessionId,
        name: 'regions',
        ignoreRegions: [
          { x: 1, y: 1, width: 4, height: 4 },
          { x: 14, y: 14, width: 10, height: 10 },
        ],
      }),
    ).toMatchObject({
      ok: true,
      matched: true,
      ignored_pixels: 20,
      ignored_ratio: 20 / 256,
    })

    // Real change placed >= 2px outside ignoreRegions still triggers visual.MISMATCH.
    const changedOutside = pngWithRects(
      16,
      16,
      [240, 240, 240, 255],
      [
        { x: 1, y: 1, width: 4, height: 4, rgba: [220, 60, 20, 255] },
        { x: 9, y: 9, width: 4, height: 4, rgba: [20, 160, 60, 255] },
      ],
    )
    const outsideServer = await open(configured, session(changedOutside))
    const outsideSessionId = await launch(outsideServer)
    expect(
      await outsideServer.dispatcher.dispatch('visual_expect', {
        sessionId: outsideSessionId,
        name: 'regions',
        ignoreRegions: [{ x: 1, y: 1, width: 4, height: 4 }],
      }),
    ).toMatchObject({
      ok: false,
      code: 'visual.MISMATCH',
      details: {
        image: { width: 16, height: 16 },
        diff_pixels: 16,
        ignored_pixels: 16,
        ignored_ratio: 16 / 256,
      },
    })

    // Regions that cover every pixel compare nothing, so they must not report a match.
    expect(
      await outsideServer.dispatcher.dispatch('visual_expect', {
        sessionId: outsideSessionId,
        name: 'regions',
        ignoreRegions: [
          { x: 0, y: 0, width: 16, height: 8 },
          { x: 0, y: 8, width: 16_000_000, height: 16_000_000 },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })

    // Invalid ignoreRegions arguments are rejected with BAD_ARGUMENT.
    const invalidInputs = [
      [{ x: 0, y: 0, width: 0, height: 4 }],
      [{ x: -1, y: 0, width: 4, height: 4 }],
      [{ x: MAX_PIXELS + 1, y: 0, width: 4, height: 4 }],
      Array.from({ length: 51 }, () => ({ x: 0, y: 0, width: 1, height: 1 })),
    ]
    for (const ignoreRegions of invalidInputs) {
      expect(
        await dynamicServer.dispatcher.dispatch('visual_expect', {
          sessionId: dynamicSessionId,
          name: 'regions',
          ignoreRegions,
        }),
      ).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    }
  })
})
