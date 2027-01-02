import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vite-plus/test'

import {
  ELECTRON_MIN_FOR_PLAYWRIGHT_166,
  PLAYWRIGHT_ELECTRON_32_FLOOR,
  PLAYWRIGHT_ELECTRON_COMPAT_HINT,
  PLAYWRIGHT_ELECTRON_COMPAT_NEXT_ACTIONS,
  PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON,
  checkPlaywrightElectronCompatibility,
  inspectExecutableElectronVersion,
} from '../src/runtime/playwright-electron-compat.js'
import { createServer } from '../src/server/server.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import {
  PlaywrightElectronTransport,
  loadPlaywrightElectron,
} from '../src/transports/playwright-electron.js'
import type { PWElectronApp } from '../src/transports/playwright-electron-api.js'

const FAKE_APP = {
  windows: () => [],
  firstWindow: () => Promise.reject(new Error('not used')),
  on: () => {},
  evaluate: async () => undefined,
  close: async () => {},
} as unknown as PWElectronApp

describe('checkPlaywrightElectronCompatibility', () => {
  it.each([
    ['1.65.0', '31.7.7'],
    ['1.65.9', '31.0.0'],
    ['1.63.0', '28.0.0'],
    ['1.66.0', '32.0.0'],
    ['1.66.0', '32.0.0-alpha.1'],
    ['1.66.0-beta.1', '32.0.0-alpha.1'],
    ['1.67.0', '42.11.10'],
    [undefined, '31.7.7'],
    ['1.66.0', undefined],
    ['not-a-version', '31.7.7'],
    ['1.66.0', 'not-a-version'],
  ])('allows compatible or undetermined pair Playwright=%s Electron=%s', (pw, el) => {
    expect(checkPlaywrightElectronCompatibility(pw, el)).toBeUndefined()
  })

  it.each([
    ['1.66.0', '31.7.7'],
    ['1.66.0-alpha.1', '31.7.7'],
    ['1.66.0-beta.1', '31.7.7'],
    ['v1.66.2', 'v31.0.0'],
    ['1.70.0', '29.4.0'],
  ])('flags incompatible pair Playwright=%s Electron=%s', (pw, el) => {
    const result = checkPlaywrightElectronCompatibility(pw, el)
    expect(result).toMatchObject({
      reason: PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON,
      playwrightVersion: pw.replace(/^v/, ''),
      electronVersion: el.replace(/^v/, ''),
      message: expect.stringContaining('Electron >= 32.0.0'),
      hint: PLAYWRIGHT_ELECTRON_COMPAT_HINT,
    })
  })

  it('freezes the shared next_actions list', () => {
    expect(Object.isFrozen(PLAYWRIGHT_ELECTRON_COMPAT_NEXT_ACTIONS)).toBe(true)
    expect(PLAYWRIGHT_ELECTRON_COMPAT_NEXT_ACTIONS).toEqual([
      PLAYWRIGHT_ELECTRON_COMPAT_HINT,
      'electron_doctor()',
    ])
  })
})

describe('inspectExecutableElectronVersion', () => {
  it('reads Electron version from enclosing electron/package.json across platform dist layouts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sw-el-ver-'))
    try {
      const pkgDir = join(root, 'node_modules', 'electron')
      const macBin = join(pkgDir, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
      const linuxBin = join(pkgDir, 'dist', 'electron')
      await mkdir(join(pkgDir, 'dist', 'Electron.app', 'Contents', 'MacOS'), { recursive: true })
      await writeFile(
        join(pkgDir, 'package.json'),
        JSON.stringify({ name: 'electron', version: '31.7.7' }),
      )
      await writeFile(macBin, '')
      await writeFile(linuxBin, '')

      await expect(inspectExecutableElectronVersion(macBin)).resolves.toBe('31.7.7')
      await expect(inspectExecutableElectronVersion(linuxBin)).resolves.toBe('31.7.7')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('falls back to a dist/version file with Electron runtime markers and ignores non-electron package manifests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sw-el-distver-'))
    try {
      const distDir = join(root, 'dist')
      const bin = join(distDir, 'electron')
      await mkdir(distDir, { recursive: true })
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'not-electron', version: '99.0.0' }),
      )
      await writeFile(join(distDir, 'LICENSES.chromium.html'), '')
      await writeFile(join(distDir, 'version'), 'v31.6.1\n')
      await writeFile(bin, '')

      await expect(inspectExecutableElectronVersion(bin)).resolves.toBe('31.6.1')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('detects unpacked Electron.app distributions outside a dist directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sw-el-unpacked-mac-'))
    try {
      const runtimeDir = join(root, 'electron-31')
      const macBin = join(runtimeDir, 'Electron.app', 'Contents', 'MacOS', 'Electron')
      await mkdir(join(runtimeDir, 'Electron.app', 'Contents', 'MacOS'), { recursive: true })
      await mkdir(join(runtimeDir, 'Electron.app', 'Contents', 'Resources'), { recursive: true })
      await writeFile(
        join(runtimeDir, 'Electron.app', 'Contents', 'Resources', 'default_app.asar'),
        '',
      )
      await writeFile(join(runtimeDir, 'version'), 'v31.5.0\n')
      await writeFile(macBin, '')

      await expect(inspectExecutableElectronVersion(macBin)).resolves.toBe('31.5.0')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('ignores bare app version files in packaged Electron apps and non-Electron directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sw-el-packaged-'))
    try {
      // Packaged app with app.asar and app version file alongside LICENSES.chromium.html.
      const packagedAsar = join(root, 'packaged-asar')
      await mkdir(join(packagedAsar, 'resources'), { recursive: true })
      await writeFile(join(packagedAsar, 'LICENSES.chromium.html'), '')
      await writeFile(join(packagedAsar, 'resources', 'app.asar'), '')
      await writeFile(join(packagedAsar, 'version'), '1.4.2\n')
      await writeFile(join(packagedAsar, 'MyApp'), '')

      // Packaged app with unpacked resources/app directory.
      const packagedDir = join(root, 'packaged-dir')
      await mkdir(join(packagedDir, 'resources', 'app'), { recursive: true })
      await writeFile(join(packagedDir, 'LICENSES.chromium.html'), '')
      await writeFile(join(packagedDir, 'version'), '1.4.2\n')
      await writeFile(join(packagedDir, 'MyApp'), '')

      // Packaged macOS bundle with Contents/Resources/app.asar.
      const packagedMac = join(root, 'packaged-mac')
      const macBin = join(packagedMac, 'Electron.app', 'Contents', 'MacOS', 'Electron')
      await mkdir(join(packagedMac, 'Electron.app', 'Contents', 'MacOS'), { recursive: true })
      await mkdir(join(packagedMac, 'Electron.app', 'Contents', 'Resources'), { recursive: true })
      await writeFile(join(packagedMac, 'LICENSES.chromium.html'), '')
      await writeFile(join(packagedMac, 'Electron.app', 'Contents', 'Resources', 'app.asar'), '')
      await writeFile(join(packagedMac, 'version'), '1.4.2\n')
      await writeFile(macBin, '')

      // Plain non-Electron directory with a sibling version file.
      const plainDir = join(root, 'plain')
      await mkdir(plainDir, { recursive: true })
      await writeFile(join(plainDir, 'version'), '1.4.2\n')
      await writeFile(join(plainDir, 'tool'), '')

      await expect(
        inspectExecutableElectronVersion(join(packagedAsar, 'MyApp')),
      ).resolves.toBeUndefined()
      await expect(
        inspectExecutableElectronVersion(join(packagedDir, 'MyApp')),
      ).resolves.toBeUndefined()
      await expect(inspectExecutableElectronVersion(macBin)).resolves.toBeUndefined()
      await expect(
        inspectExecutableElectronVersion(join(plainDir, 'tool')),
      ).resolves.toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('returns undefined immediately for empty or whitespace executablePath', async () => {
    const realpathSpy = vi.fn(async (p: string) => p)
    const readFileSpy = vi.fn(async () => '31.0.0')

    await expect(
      inspectExecutableElectronVersion('', { realpath: realpathSpy, readFile: readFileSpy }),
    ).resolves.toBeUndefined()
    await expect(
      inspectExecutableElectronVersion('   ', { realpath: realpathSpy, readFile: readFileSpy }),
    ).resolves.toBeUndefined()
    expect(realpathSpy).not.toHaveBeenCalled()
    expect(readFileSpy).not.toHaveBeenCalled()
  })

  it('returns undefined when no Electron version metadata exists', async () => {
    await expect(
      inspectExecutableElectronVersion('/nonexistent/app/binary'),
    ).resolves.toBeUndefined()
  })
})

describe('loadPlaywrightElectron Playwright 1.66 + Electron < 32 preflight', () => {
  it('allows Playwright 1.65 + Electron 31', async () => {
    const launch = vi.fn(async () => FAKE_APP)
    const electron = await loadPlaywrightElectron({
      importPlaywright: async () => ({ _electron: { launch } }),
      inspectElectron: async () => ({ ok: true, version: '31.7.7' }),
      readPlaywrightVersion: async () => '1.65.0',
    })

    await expect(electron.launch({ args: ['/abs/main.js'] })).resolves.toBe(FAKE_APP)
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it('refuses Playwright 1.66 + Electron 31 before launching default Electron', async () => {
    const launch = vi.fn(async () => FAKE_APP)
    const electron = await loadPlaywrightElectron({
      importPlaywright: async () => ({ _electron: { launch } }),
      inspectElectron: async () => ({ ok: true, version: '31.7.7' }),
      readPlaywrightVersion: async () => '1.66.0',
    })

    await expect(electron.launch({ args: ['/abs/main.js'] })).rejects.toMatchObject({
      code: 'LAUNCH_FAILED',
      message: expect.stringContaining('Playwright 1.66.0 requires Electron >= 32.0.0'),
      hint: expect.stringContaining('Upgrade Electron to >= 32.0.0'),
      nextActions: expect.arrayContaining([
        expect.stringContaining('Upgrade Electron to >= 32.0.0'),
        'electron_doctor()',
      ]),
      details: {
        transport: 'playwright-electron',
        reason: PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON,
        playwright_version: '1.66.0',
        electron_version: '31.7.7',
      },
    })
    expect(launch).not.toHaveBeenCalled()
  })

  it('refuses Playwright 1.66 + Electron 31 before launching an explicit executablePath', async () => {
    const launch = vi.fn(async () => FAKE_APP)
    const electron = await loadPlaywrightElectron({
      importPlaywright: async () => ({ _electron: { launch } }),
      inspectElectron: async () => ({ ok: true, version: '42.11.10' }),
      readPlaywrightVersion: async () => '1.66.0',
      inspectExecutableElectronVersion: async () => '31.4.0',
    })

    await expect(
      electron.launch({ executablePath: '/app/node_modules/electron/dist/electron' }),
    ).rejects.toMatchObject({
      code: 'LAUNCH_FAILED',
      details: {
        transport: 'playwright-electron',
        reason: PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON,
        playwright_version: '1.66.0',
        electron_version: '31.4.0',
      },
    })
    expect(launch).not.toHaveBeenCalled()
  })

  it('allows Playwright 1.66 + Electron 32', async () => {
    const launch = vi.fn(async () => FAKE_APP)
    const electron = await loadPlaywrightElectron({
      importPlaywright: async () => ({ _electron: { launch } }),
      inspectElectron: async () => ({ ok: true, version: '32.0.0' }),
      readPlaywrightVersion: async () => '1.66.0',
    })

    await expect(electron.launch({ args: ['/abs/main.js'] })).resolves.toBe(FAKE_APP)
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it.each(['', '   '])(
    'treats empty executablePath (%j) as default Electron runtime',
    async (executablePath) => {
      const launch = vi.fn(async () => FAKE_APP)
      const inspectElectron = vi.fn(async () => ({ ok: true as const, version: '31.7.7' }))
      const inspectExec = vi.fn(async () => '42.0.0')
      const electron = await loadPlaywrightElectron({
        importPlaywright: async () => ({ _electron: { launch } }),
        inspectElectron,
        readPlaywrightVersion: async () => '1.66.0',
        inspectExecutableElectronVersion: inspectExec,
      })

      await expect(
        electron.launch({ executablePath, args: ['/abs/main.js'] }),
      ).rejects.toMatchObject({
        code: 'LAUNCH_FAILED',
        details: { reason: PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON, electron_version: '31.7.7' },
      })
      expect(inspectElectron).toHaveBeenCalledTimes(1)
      expect(inspectExec).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()
    },
  )

  it('skips ambient Playwright version lookup when importPlaywright is injected without readPlaywrightVersion', async () => {
    const launch = vi.fn(async () => FAKE_APP)
    const electron = await loadPlaywrightElectron({
      importPlaywright: async () => ({ _electron: { launch } }),
      inspectElectron: async () => ({ ok: true, version: '31.7.7' }),
    })

    await expect(electron.launch({ args: ['/abs/main.js'] })).resolves.toBe(FAKE_APP)
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it('surfaces reason, hint, and a copied next_actions array through electron_launch dispatch', async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'sw-pw166-dispatch-'))
    let server: Awaited<ReturnType<typeof createServer>> | undefined
    try {
      const main = join(fixture, 'main.js')
      await writeFile(main, '')
      const launch = vi.fn(async () => FAKE_APP)
      const transport = new PlaywrightElectronTransport({
        loadElectron: () =>
          loadPlaywrightElectron({
            importPlaywright: async () => ({ _electron: { launch } }),
            inspectElectron: async () => ({ ok: true, version: '31.7.7' }),
            readPlaywrightVersion: async () => '1.66.0',
          }),
      })
      server = await createServer({
        toolProfile: 'full',
        transports: new TransportRegistry({ transports: [transport] }),
      })

      const result = await server.dispatcher.dispatch('electron_launch', { main })
      expect(result).toMatchObject({
        ok: false,
        code: 'LAUNCH_FAILED',
        hint: PLAYWRIGHT_ELECTRON_COMPAT_HINT,
        next_actions: [...PLAYWRIGHT_ELECTRON_COMPAT_NEXT_ACTIONS],
        details: {
          transport: 'playwright-electron',
          reason: PLAYWRIGHT_REQUIRES_ELECTRON_32_REASON,
          playwright_version: '1.66.0',
          electron_version: '31.7.7',
        },
      })
      if (!result.ok) {
        expect(result.next_actions).not.toBe(PLAYWRIGHT_ELECTRON_COMPAT_NEXT_ACTIONS)
      }
      expect(launch).not.toHaveBeenCalled()
    } finally {
      await server?.close()
      await rm(fixture, { recursive: true, force: true })
    }
  })

  it.each([
    ['empty module', {}],
    ['default export without _electron', { default: {} }],
  ])(
    'recommends current Playwright floor when %s lacks _electron API',
    async (_label, fakeModule) => {
      let caught: unknown
      try {
        await loadPlaywrightElectron({
          importPlaywright: async () => fakeModule,
        })
      } catch (err) {
        caught = err
      }

      expect(caught).toMatchObject({
        code: 'TRANSPORT_UNSUPPORTED',
        details: { transport: 'playwright-electron' },
      })
      const message = (caught as Error).message
      expect(message).toContain(`playwright >= ${PLAYWRIGHT_ELECTRON_32_FLOOR}`)
      expect(message).toContain(`Electron >= ${ELECTRON_MIN_FOR_PLAYWRIGHT_166}`)
      expect(message).not.toContain('1.49')
    },
  )
})
