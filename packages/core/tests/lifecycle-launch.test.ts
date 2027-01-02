/**
 * Unit tests for `electron_launch` (driven through the dispatcher against a fake
 * transport) and the `diagnoseLaunchError` helper. Covers preflight, the
 * single-instance guard, error diagnosis, the returned window list, session
 * registration, and wire-serialisability.
 */

import path from 'node:path'

import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vite-plus/test'

import { type ErrorResponse, type SuccessResponse } from '../src/errors/envelope.js'
import { StagewrightError } from '../src/errors/registry.js'
import type { ProjectElectronResolution } from '../src/runtime/project-electron.js'
import type { ElectronLaunchFuseInspection } from '../src/runtime/electron-fuses.js'
import { DEFAULT_OPERATION_TIMEOUT_MS, Dispatcher } from '../src/server/dispatcher.js'
import { SessionManager } from '../src/server/session-manager.js'
import { TransportRegistry } from '../src/server/transport-registry.js'
import { diagnoseLaunchError } from '../src/tools/lifecycle/diagnose.js'
import { makeLaunchTool, MAX_LAUNCH_TIMEOUT_MS } from '../src/tools/lifecycle/launch.js'
import { MAX_READY_TIMEOUT_MS } from '../src/tools/lifecycle/ready.js'
import type { LaunchOptions, WindowDescriptor } from '../src/transports/index.js'
import { fullCapabilities } from '../../testkit/src/capabilities.js'
import { FakeSession, FakeTransport } from './helpers/fake-transport.js'

const WIN: WindowDescriptor = {
  id: 'w0',
  index: 0,
  title: 'Main',
  url: 'app://index',
  visible: true,
  focused: true,
}

function setup(
  opts: {
    fileExists?: boolean
    transport?: FakeTransport
    packagedTransport?: FakeTransport
    appRoot?: string
    launchDefaultMain?: string
    resolveProjectElectron?: (
      appRoot: string,
      fromFile?: string,
    ) => Promise<ProjectElectronResolution>
    inspectElectronFuses?: (
      executablePath: string,
    ) => Promise<ElectronLaunchFuseInspection | undefined>
    platform?: NodeJS.Platform
  } = {},
) {
  const sessions = new SessionManager()
  const transport =
    opts.transport ??
    new FakeTransport({ session: new FakeSession({ id: 'launched', windows: [WIN] }) })
  const packagedTransport =
    opts.packagedTransport ??
    new FakeTransport({
      id: 'cdp',
      session: new FakeSession({ id: 'packaged', transport: 'cdp', windows: [WIN] }),
    })
  const dispatcher = new Dispatcher({
    sessions,
    transports: new TransportRegistry({ transports: [transport, packagedTransport] }),
    ...(opts.appRoot !== undefined ? { appRoot: opts.appRoot } : {}),
    ...(opts.launchDefaultMain !== undefined ? { launchDefaultMain: opts.launchDefaultMain } : {}),
  })
  dispatcher.register(
    makeLaunchTool({
      fileExists: () => opts.fileExists ?? true,
      ...(opts.resolveProjectElectron !== undefined
        ? { resolveProjectElectron: opts.resolveProjectElectron }
        : {}),
      ...(opts.inspectElectronFuses !== undefined
        ? { inspectElectronFuses: opts.inspectElectronFuses }
        : {}),
      ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
    }),
  )
  return { sessions, transport, packagedTransport, dispatcher }
}

class CapturingTransport extends FakeTransport {
  lastLaunchOptions: LaunchOptions | undefined

  override async launch(opts?: LaunchOptions) {
    this.lastLaunchOptions = opts
    return super.launch(opts)
  }
}

/** Execute the renderer-ready body in a browser-like document after JSDOM completes parse. */
async function runRendererReadyProbe(body: string, html: string, arg: unknown): Promise<unknown> {
  const dom = new JSDOM(`<!doctype html>${html}`, { runScripts: 'outside-only' })
  await new Promise<void>((resolve) => dom.window.setTimeout(resolve, 0))
  const probe = dom.window.eval(`(async function(arg) { ${body} })`) as (
    payload: unknown,
  ) => Promise<unknown>
  return probe(arg)
}

describe('electron_launch', () => {
  it('launches, registers the session, and returns the window list', async () => {
    const { sessions, transport, dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_launch', { main: '/abs/main.js' })
    expect(res).toMatchObject({
      ok: true,
      session_id: 'launched',
      transport: 'playwright-electron',
      windows: [WIN],
    })
    expect(transport.launchCount).toBe(1)
    expect(sessions.size).toBe(1)
    expect((res as SuccessResponse)._meta.session_id).toBe('launched')
  })

  it('uses a server-configured default entry when the call omits main and executablePath', async () => {
    const { dispatcher, transport } = setup({ launchDefaultMain: '/demo/main.js' })
    await expect(dispatcher.dispatch('electron_launch', {})).resolves.toMatchObject({ ok: true })
    expect(transport.launchCount).toBe(1)
  })

  it('does not add the configured default entry to an explicit executable-only launch', async () => {
    const { dispatcher, transport } = setup({ launchDefaultMain: '/demo/main.js' })
    const res = (await dispatcher.dispatch('electron_launch', {
      executablePath: '/abs/App.app/Contents/MacOS/App',
      instrumentNative: true,
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('instrumentNative requires main')
    expect(transport.launchCount).toBe(0)
  })

  it('requires an operator-configured app root before selecting the project runtime', async () => {
    const { dispatcher, transport } = setup()
    const res = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      runtime: 'project',
    })) as ErrorResponse

    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('--app-root')
    expect(transport.launchCount).toBe(0)
  })

  describe('default runtime under --app-root', () => {
    const root = path.resolve('sw-project-default-fixture')
    const projectBinary = path.join(root, 'node_modules', 'electron', 'dist', 'electron')
    const found = async (): Promise<ProjectElectronResolution> => ({
      ok: true,
      electron: {
        executablePath: projectBinary,
        packageJsonPath: path.join(root, 'node_modules', 'electron', 'package.json'),
        version: '44.9.1',
      },
    })

    it('uses the project Electron when runtime is omitted', async () => {
      const transport = new CapturingTransport({
        session: new FakeSession({ id: 'implicit-project', windows: [WIN] }),
      })
      const { dispatcher } = setup({ appRoot: root, transport, resolveProjectElectron: found })

      const res = await dispatcher.dispatch('electron_launch', {
        main: path.join(root, 'main.js'),
      })

      expect(res).toMatchObject({ ok: true, runtime_source: 'project' })
      expect(res).not.toHaveProperty('runtime_fallback')
      expect(transport.lastLaunchOptions).toMatchObject({ executablePath: projectBinary })
    })

    it('falls back to the server Electron and says why when the project has none', async () => {
      const transport = new CapturingTransport({
        session: new FakeSession({ id: 'implicit-fallback', windows: [WIN] }),
      })
      const missing = async (): Promise<ProjectElectronResolution> => ({
        ok: false,
        message: 'No electron package is installed under the app root.',
      })
      const { dispatcher } = setup({ appRoot: root, transport, resolveProjectElectron: missing })

      const res = await dispatcher.dispatch('electron_launch', {
        main: path.join(root, 'main.js'),
      })

      expect(res).toMatchObject({
        ok: true,
        runtime_source: 'default',
        runtime_fallback: 'No electron package is installed under the app root.',
      })
      expect(transport.lastLaunchOptions?.executablePath).toBeUndefined()
    })

    it('falls back to the server Electron when the project binary blocks Playwright', async () => {
      const transport = new CapturingTransport({
        session: new FakeSession({ id: 'implicit-fuses', windows: [WIN] }),
      })
      const { dispatcher } = setup({
        appRoot: root,
        transport,
        resolveProjectElectron: found,
        inspectElectronFuses: async () =>
          ({ blocks_playwright_launch: true }) as unknown as ElectronLaunchFuseInspection,
      })

      const res = await dispatcher.dispatch('electron_launch', {
        main: path.join(root, 'main.js'),
      })

      expect(res).toMatchObject({
        ok: true,
        runtime_source: 'default',
        runtime_fallback: expect.stringContaining('EnableNodeCliInspectArguments'),
      })
      expect(transport.lastLaunchOptions?.executablePath).toBeUndefined()
    })

    it('leaves an explicit executablePath and a packaged launch alone', async () => {
      let resolved = 0
      const resolveProjectElectron = async () => {
        resolved += 1
        return found()
      }
      const binary = path.join(root, 'bin', 'electron')
      const explicit = await setup({ appRoot: root, resolveProjectElectron }).dispatcher.dispatch(
        'electron_launch',
        { main: path.join(root, 'main.js'), executablePath: binary },
      )
      expect(explicit).toMatchObject({ ok: true, runtime_source: 'explicit' })
      const packaged = await setup({ appRoot: root, resolveProjectElectron }).dispatcher.dispatch(
        'electron_launch',
        { executablePath: binary },
      )
      expect(packaged).toMatchObject({ ok: true, launch_mode: 'packaged' })
      expect(resolved).toBe(0)
    })

    it('resolves from the launched main so a workspace package wins', async () => {
      let from: string | undefined
      const { dispatcher } = setup({
        appRoot: root,
        resolveProjectElectron: async (_appRoot, fromFile) => {
          from = fromFile
          return found()
        },
      })
      const main = path.join(root, 'packages', 'desktop', 'main.js')

      await dispatcher.dispatch('electron_launch', { main })

      expect(from).toBe(main)
    })

    it('keeps the server Electron for runtime "server"', async () => {
      const transport = new CapturingTransport({
        session: new FakeSession({ id: 'explicit-server', windows: [WIN] }),
      })
      let resolved = false
      const { dispatcher } = setup({
        appRoot: root,
        transport,
        resolveProjectElectron: async () => {
          resolved = true
          return found()
        },
      })

      const res = await dispatcher.dispatch('electron_launch', {
        main: path.join(root, 'main.js'),
        runtime: 'server',
      })

      expect(res).toMatchObject({ ok: true, runtime_source: 'default' })
      expect(resolved).toBe(false)
      expect(transport.lastLaunchOptions?.executablePath).toBeUndefined()
    })
  })

  it('resolves and forwards the app-root Electron runtime', async () => {
    const root = path.resolve('sw-project-runtime-fixture')
    const transport = new CapturingTransport({
      session: new FakeSession({ id: 'project-runtime', windows: [WIN] }),
    })
    const resolveProjectElectron = async (appRoot: string): Promise<ProjectElectronResolution> => {
      expect(appRoot).toBe(root)
      return {
        ok: true,
        electron: {
          executablePath: path.join(root, 'node_modules', 'electron', 'dist', 'electron'),
          packageJsonPath: path.join(root, 'node_modules', 'electron', 'package.json'),
          version: '42.3.0',
        },
      }
    }
    const { dispatcher } = setup({ appRoot: root, transport, resolveProjectElectron })

    const res = await dispatcher.dispatch('electron_launch', {
      main: path.join(root, 'app', 'main.js'),
      runtime: 'project',
    })

    expect(res).toMatchObject({ ok: true, runtime_source: 'project' })
    expect(transport.lastLaunchOptions).toMatchObject({
      appPath: path.join(root, 'app', 'main.js'),
      executablePath: path.join(root, 'node_modules', 'electron', 'dist', 'electron'),
    })
  })

  it('accepts the canonical project binary when the configured root uses a filesystem alias', async () => {
    const configuredRoot = path.resolve('sw-project-runtime-alias')
    const canonicalRoot = path.resolve('sw-project-runtime-canonical')
    const transport = new CapturingTransport({
      session: new FakeSession({ id: 'project-alias', windows: [WIN] }),
    })
    const { dispatcher } = setup({
      appRoot: configuredRoot,
      transport,
      resolveProjectElectron: async () => ({
        ok: true,
        rootPath: canonicalRoot,
        electron: {
          executablePath: path.join(canonicalRoot, 'node_modules', 'electron', 'dist', 'electron'),
          packageJsonPath: path.join(canonicalRoot, 'node_modules', 'electron', 'package.json'),
        },
      }),
    })

    const res = await dispatcher.dispatch('electron_launch', {
      main: path.join(configuredRoot, 'main.js'),
      runtime: 'project',
    })

    expect(res).toMatchObject({ ok: true, runtime_source: 'project' })
    expect(transport.lastLaunchOptions?.executablePath).toBe(
      path.join(canonicalRoot, 'node_modules', 'electron', 'dist', 'electron'),
    )
  })

  it('keeps an explicit executable authoritative over the requested project runtime', async () => {
    let resolverCalled = false
    const { dispatcher, transport, packagedTransport } = setup({
      resolveProjectElectron: async () => {
        resolverCalled = true
        return { ok: false, message: 'must not run' }
      },
    })
    const res = await dispatcher.dispatch('electron_launch', {
      executablePath: '/abs/explicit-electron',
      runtime: 'project',
    })

    expect(res).toMatchObject({ ok: true, runtime_source: 'explicit' })
    expect(resolverCalled).toBe(false)
    expect(transport.launchCount).toBe(0)
    expect(packagedTransport.launchCount).toBe(1)
  })

  it('routes an executable-only packaged app through CDP without inspecting Playwright fuses', async () => {
    const executablePath = '/abs/App.app/Contents/MacOS/App'
    let inspected = false
    const { dispatcher, transport, packagedTransport } = setup({
      inspectElectronFuses: async () => {
        inspected = true
        return undefined
      },
    })

    const res = await dispatcher.dispatch('electron_launch', {
      executablePath,
    })

    expect(res).toMatchObject({
      ok: true,
      transport: 'cdp',
      runtime_source: 'explicit',
      launch_mode: 'packaged',
      capabilities: packagedTransport.capabilities,
    })
    expect(inspected).toBe(false)
    expect(transport.launchCount).toBe(0)
    expect(packagedTransport.launchCount).toBe(1)
  })

  it('caps timeoutMs so a launch stays under the dispatch backstop', async () => {
    const { dispatcher, transport } = setup()
    const over = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      timeoutMs: MAX_LAUNCH_TIMEOUT_MS + 1,
    })) as ErrorResponse
    expect(over).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    expect(transport.launchCount).toBe(0)
    expect(MAX_LAUNCH_TIMEOUT_MS + MAX_READY_TIMEOUT_MS).toBeLessThan(DEFAULT_OPERATION_TIMEOUT_MS)

    await expect(
      dispatcher.dispatch('electron_launch', {
        main: '/abs/main.js',
        timeoutMs: MAX_LAUNCH_TIMEOUT_MS,
      }),
    ).resolves.toMatchObject({ ok: true })
  })

  it('forwards the credential-store policy to packaged and development launches', async () => {
    const packagedTransport = new CapturingTransport({
      id: 'cdp',
      session: new FakeSession({ id: 'packaged-policy', transport: 'cdp', windows: [WIN] }),
    })
    const { dispatcher, transport } = setup({ packagedTransport })

    await expect(
      dispatcher.dispatch('electron_launch', {
        executablePath: '/abs/App.app/Contents/MacOS/App',
        credentialStore: 'system',
      }),
    ).resolves.toMatchObject({ ok: true, launch_mode: 'packaged' })
    expect(packagedTransport.lastLaunchOptions).toMatchObject({
      executablePath: '/abs/App.app/Contents/MacOS/App',
      credentialStore: 'system',
    })
    expect(transport.launchCount).toBe(0)

    const developmentTransport = new CapturingTransport({
      session: new FakeSession({ id: 'development-policy', windows: [WIN] }),
    })
    await expect(
      setup({ transport: developmentTransport }).dispatcher.dispatch('electron_launch', {
        main: '/abs/main.js',
        credentialStore: 'system',
      }),
    ).resolves.toMatchObject({ ok: true, launch_mode: 'development' })
    expect(developmentTransport.lastLaunchOptions).toMatchObject({
      appPath: '/abs/main.js',
      credentialStore: 'system',
    })
  })

  it('reports TRANSPORT_UNSUPPORTED when the packaged CDP launcher is unavailable', async () => {
    const transport = new FakeTransport({
      session: new FakeSession({ id: 'development-only', windows: [WIN] }),
    })
    const sessions = new SessionManager()
    const dispatcher = new Dispatcher({
      sessions,
      transports: new TransportRegistry({ transports: [transport] }),
    })
    dispatcher.register(makeLaunchTool({ fileExists: () => true }))

    const res = (await dispatcher.dispatch('electron_launch', {
      executablePath: '/abs/App.app/Contents/MacOS/App',
    })) as ErrorResponse
    expect(res).toMatchObject({
      ok: false,
      code: 'TRANSPORT_UNSUPPORTED',
      details: { transport: 'cdp', capability: 'canLaunch' },
    })
    expect(transport.launchCount).toBe(0)
  })

  it('refuses a main-based launch whose selected runtime blocks Playwright inspect', async () => {
    const executablePath = '/abs/custom-electron'
    const { dispatcher, transport } = setup({
      inspectElectronFuses: async (pathToElectron) => {
        expect(pathToElectron).toBe(executablePath)
        return {
          version: '1',
          run_as_node: 'disabled',
          node_cli_inspect_arguments: 'disabled',
          blocks_playwright_launch: true,
        }
      },
    })

    const res = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      executablePath,
    })) as ErrorResponse

    expect(res).toMatchObject({
      ok: false,
      code: 'FUSES_BLOCK_LAUNCH',
      retryable: false,
      next_actions: expect.arrayContaining([
        expect.stringContaining('electron_launch'),
        expect.stringContaining('electron_attach'),
        expect.stringContaining('development Electron build'),
      ]),
    })
    expect(transport.launchCount).toBe(0)
  })

  it('does not block a main-based launch when fuse compatibility cannot be established', async () => {
    const { dispatcher, transport } = setup({
      inspectElectronFuses: async () => undefined,
    })

    const res = await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      executablePath: '/abs/custom-electron',
    })

    expect(res).toMatchObject({
      ok: true,
      runtime_source: 'explicit',
      launch_mode: 'development',
    })
    expect(transport.launchCount).toBe(1)
  })

  it('requires main before resolving a project runtime', async () => {
    let resolverCalled = false
    const { dispatcher, transport } = setup({
      appRoot: path.resolve('sw-project-runtime-fixture'),
      resolveProjectElectron: async () => {
        resolverCalled = true
        return { ok: false, message: 'must not run' }
      },
    })
    const res = (await dispatcher.dispatch('electron_launch', {
      runtime: 'project',
    })) as ErrorResponse

    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('requires main')
    expect(resolverCalled).toBe(false)
    expect(transport.launchCount).toBe(0)
  })

  it('rejects a readyTimeoutMs above the dispatch backstop cap (BAD_ARGUMENT)', async () => {
    const { dispatcher, transport } = setup()
    // Above 60s the renderer-ready wait could outlast the 120s dispatch backstop and turn a
    // successful launch into a retryable OPERATION_TIMEOUT; the schema caps it instead.
    const res = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      readyTimeoutMs: 120_000,
    })) as ErrorResponse
    expect(res.ok).toBe(false)
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(transport.launchCount).toBe(0)
  })

  it('refuses a runtime-altering env key before spawning (ELECTRON_RUN_AS_NODE)', async () => {
    const { dispatcher, transport } = setup()
    const res = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('ELECTRON_RUN_AS_NODE')
    expect(transport.launchCount).toBe(0) // refused before any process is spawned
  })

  it('refuses loader-injection env keys (NODE_OPTIONS, LD_PRELOAD, DYLD_INSERT_LIBRARIES)', async () => {
    for (const key of ['NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES']) {
      const { dispatcher, transport } = setup()
      const res = (await dispatcher.dispatch('electron_launch', {
        main: '/abs/main.js',
        env: { [key]: 'x' },
      })) as ErrorResponse
      expect(res.code, key).toBe('BAD_ARGUMENT')
      expect(transport.launchCount, key).toBe(0)
    }
  })

  it('allows a benign application env var', async () => {
    const { dispatcher, transport } = setup()
    const res = await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      env: { MY_APP_CONFIG: 'staging' },
    })
    expect((res as SuccessResponse).ok).toBe(true)
    expect(transport.launchCount).toBe(1)
  })

  it('refuses a launch past the concurrent-session cap even with allowMultiple', async () => {
    const { sessions, dispatcher, transport } = setup()
    // Pre-fill to the cap (16) with distinct live sessions, then attempt one more.
    for (let i = 0; i < 16; i += 1) {
      sessions.register(new FakeTransport(), new FakeSession({ id: `pre-${i}`, windows: [WIN] }))
    }
    const res = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      allowMultiple: true,
    })) as ErrorResponse
    expect(res.code).toBe('ALREADY_RUNNING')
    expect(res.error).toContain('Maximum concurrent sessions')
    expect(transport.launchCount).toBe(0) // refused before spawning
  })

  it('allows a launch whose main is inside --app-root', async () => {
    const root = path.resolve('sw-approot-fixture')
    const { dispatcher, transport } = setup({ appRoot: root })
    const res = (await dispatcher.dispatch('electron_launch', {
      main: path.join(root, 'app', 'main.js'),
    })) as SuccessResponse
    expect(res.ok).toBe(true)
    expect(transport.launchCount).toBe(1)
  })

  it('refuses an executablePath outside --app-root (arbitrary-binary launch)', async () => {
    const root = path.resolve('sw-approot-fixture')
    const { dispatcher, transport } = setup({ appRoot: root })
    const res = (await dispatcher.dispatch('electron_launch', {
      executablePath: '/usr/bin/python3',
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('app-root')
    expect(transport.launchCount).toBe(0) // refused before spawning
  })

  it('refuses a main that traverses outside --app-root', async () => {
    const root = path.resolve('sw-approot-fixture')
    const { dispatcher, transport } = setup({ appRoot: root })
    const res = (await dispatcher.dispatch('electron_launch', {
      main: path.join(root, '..', 'evil', 'main.js'),
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.error).toContain('app-root')
    expect(transport.launchCount).toBe(0)
  })

  it.each([
    ['--remote-debugging-port=9222'],
    ['--remote-debugging-address=0.0.0.0'],
    ['--inspect=9229'],
    ['--inspect_brk'],
    [' --no-sandbox '],
    ['--disable-web-security'],
    ['--renderer-cmd-prefix=sh'],
    ['--gpu-launcher=/bin/sh'],
    ['--js-flags=--expose-gc'],
    ['--proxy-server=http://evil:8080'],
  ])('refuses restricted launch switch %s before spawning', async (flag) => {
    const { dispatcher, transport } = setup()
    const res = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      args: [flag],
    })) as ErrorResponse
    expect(res.code).toBe('BAD_ARGUMENT')
    expect(res.details).toMatchObject({ denied_args: [flag] })
    expect(transport.launchCount).toBe(0)
  })

  it.each(['ELECTRON_NO_ASAR', 'NODE_PATH', 'SSLKEYLOGFILE', 'GTK_MODULES'])(
    'refuses runtime-altering env var %s',
    async (key) => {
      const { dispatcher, transport } = setup()
      const res = (await dispatcher.dispatch('electron_launch', {
        main: '/abs/main.js',
        env: { [key]: '1' },
      })) as ErrorResponse
      expect(res.code).toBe('BAD_ARGUMENT')
      expect(res.details).toMatchObject({ denied_env_keys: [key] })
      expect(transport.launchCount).toBe(0)
    },
  )

  it('confines --user-data-dir to --app-root when set, while allowing it without --app-root', async () => {
    const root = path.resolve('sw-approot-userdata')
    const confined = setup({ appRoot: root })
    const escaped = (await confined.dispatcher.dispatch('electron_launch', {
      main: path.join(root, 'main.js'),
      args: [`--user-data-dir=${path.join(root, '..', 'outside-profile')}`],
    })) as ErrorResponse
    expect(escaped.code).toBe('BAD_ARGUMENT')
    expect(confined.transport.launchCount).toBe(0)

    for (const edge of ['\u0085', '\u00a0', '\u2003', '\u3000', '\ufeff']) {
      for (const args of [
        [`--${edge}`, `--user-data-dir=${path.join(root, '..', 'outside-profile')}`],
        [`${edge}--`, '--renderer-cmd-prefix=/x'],
        [`--user-data-dir=${edge}${path.join(root, 'profile')}`],
      ]) {
        const res = await confined.dispatcher.dispatch('electron_launch', {
          main: path.join(root, 'main.js'),
          args,
        })
        expect(res).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
      }
    }
    expect(confined.transport.launchCount).toBe(0)

    const inside = await confined.dispatcher.dispatch('electron_launch', {
      main: path.join(root, 'main.js'),
      args: [`--user-data-dir=${path.join(root, 'profile')}`],
    })
    expect(inside).toMatchObject({ ok: true })

    const unconfined = setup()
    const okUnconfined = await unconfined.dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      args: ['--user-data-dir=/tmp/bench-profile'],
    })
    expect(okUnconfined).toMatchObject({ ok: true })
  })

  it('reports renderer_ready true once the renderer DOM has rendered', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 'launched',
      windows: [WIN],
      // The launch tool probes the renderer for readiness via evaluate('renderer', …).
      evaluate: async () => ({ ready: true }),
    })
    const transport = new FakeTransport({ session })
    const dispatcher = new Dispatcher({
      sessions,
      transports: new TransportRegistry({ transports: [transport] }),
    })
    dispatcher.register(makeLaunchTool({ fileExists: () => true }))
    const res = await dispatcher.dispatch('electron_launch', { main: '/abs/main.js' })
    expect(res).toMatchObject({ ok: true, renderer_ready: true })
  })

  it('retries transient packaged-target churn within the renderer-ready budget', async () => {
    let evaluateCount = 0
    const session = new FakeSession({
      id: 'packaged',
      transport: 'cdp',
      windows: [WIN],
      evaluate: async () => {
        evaluateCount += 1
        if (evaluateCount === 1) {
          throw new StagewrightError('REF_NOT_FOUND', 'The initial page target was replaced.')
        }
        return { ready: true }
      },
    })
    const packagedTransport = new FakeTransport({ id: 'cdp', session })
    const { dispatcher } = setup({ packagedTransport })

    const res = await dispatcher.dispatch('electron_launch', {
      executablePath: '/abs/App.app/Contents/MacOS/App',
      readyTimeoutMs: 1000,
    })

    expect(res).toMatchObject({ ok: true, renderer_ready: true })
    expect(evaluateCount).toBe(3)
  })

  it('does not retry permanent renderer evaluation errors', async () => {
    let evaluateCount = 0
    const session = new FakeSession({
      id: 'launched',
      windows: [WIN],
      evaluate: async () => {
        evaluateCount += 1
        throw new StagewrightError('EVAL_RUNTIME_ERROR', 'The readiness probe threw.')
      },
    })
    const transport = new FakeTransport({ session })
    const { dispatcher } = setup({ transport })

    const res = await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      readyTimeoutMs: 1000,
    })

    expect(res).toMatchObject({ ok: true, renderer_ready: false })
    expect(evaluateCount).toBe(1)
  })

  it('does not treat an empty app root as renderer-ready', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 'launched',
      windows: [WIN],
      evaluate: async (_target, body, arg) =>
        runRendererReadyProbe(
          body,
          '<body><div id="root"></div><script>window.booted = true</script></body>',
          arg,
        ),
    })
    const transport = new FakeTransport({ session })
    const dispatcher = new Dispatcher({
      sessions,
      transports: new TransportRegistry({ transports: [transport] }),
    })
    dispatcher.register(makeLaunchTool({ fileExists: () => true }))
    const res = await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      readyTimeoutMs: 0,
    })
    expect(res).toMatchObject({ ok: true, renderer_ready: false })
  })

  it('treats accessible controls inside the app root as renderer-ready', async () => {
    const sessions = new SessionManager()
    const session = new FakeSession({
      id: 'launched',
      windows: [WIN],
      evaluate: async (_target, body, arg) =>
        runRendererReadyProbe(
          body,
          '<body><div id="root"><button aria-label="Save"></button></div></body>',
          arg,
        ),
    })
    const transport = new FakeTransport({ session })
    const dispatcher = new Dispatcher({
      sessions,
      transports: new TransportRegistry({ transports: [transport] }),
    })
    dispatcher.register(makeLaunchTool({ fileExists: () => true }))
    const res = await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      readyTimeoutMs: 0,
    })
    expect(res).toMatchObject({ ok: true, renderer_ready: true })
  })

  it('still succeeds with renderer_ready false when readiness is not confirmed', async () => {
    // The default fake session does not resolve the readiness probe (evaluate → undefined),
    // so launch reports renderer_ready:false but the session is registered and usable.
    const { sessions, dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      readyTimeoutMs: 0,
    })
    expect(res).toMatchObject({ ok: true, renderer_ready: false })
    expect(sessions.size).toBe(1)
  })

  it('rejects a relative main path with ABSOLUTE_PATH_REQUIRED', async () => {
    const { dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_launch', { main: 'relative/main.js' })
    expect((res as ErrorResponse).code).toBe('ABSOLUTE_PATH_REQUIRED')
  })

  it('rejects a missing main path with FILE_NOT_FOUND', async () => {
    const { dispatcher } = setup({ fileExists: false })
    const res = await dispatcher.dispatch('electron_launch', { main: '/abs/missing.js' })
    expect((res as ErrorResponse).code).toBe('FILE_NOT_FOUND')
  })

  it('rejects when neither main nor executablePath is given', async () => {
    const { dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_launch', {})
    expect((res as ErrorResponse).code).toBe('BAD_ARGUMENT')
  })

  it('rejects instrumentNative without a main entry', async () => {
    const { dispatcher, transport } = setup()
    const res = await dispatcher.dispatch('electron_launch', {
      executablePath: '/abs/App.app/Contents/MacOS/App',
      instrumentNative: true,
    })
    expect((res as ErrorResponse).code).toBe('BAD_ARGUMENT')
    expect((res as ErrorResponse).error).toContain('instrumentNative requires main')
    expect(transport.launchCount).toBe(0)
  })

  it('refuses a second launch while a session is live (single-instance guard)', async () => {
    const { sessions, transport, dispatcher } = setup()
    sessions.register(transport, new FakeSession({ id: 'existing' }))
    const res = await dispatcher.dispatch('electron_launch', { main: '/abs/main.js' })
    expect((res as ErrorResponse).code).toBe('ALREADY_RUNNING')
    expect(transport.launchCount).toBe(0)
  })

  it('allows a second launch when allowMultiple is set', async () => {
    const sessions = new SessionManager()
    sessions.register(new FakeTransport(), new FakeSession({ id: 'existing' }))
    const launchTransport = new FakeTransport({
      session: new FakeSession({ id: 'second', windows: [WIN] }),
    })
    const dispatcher = new Dispatcher({
      sessions,
      transports: new TransportRegistry({ transports: [launchTransport] }),
    })
    dispatcher.register(makeLaunchTool({ fileExists: () => true }))
    const res = await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      allowMultiple: true,
    })
    expect(res.ok).toBe(true)
    expect(sessions.size).toBe(2)
  })

  it('diagnoses a transport launch failure into a registered code', async () => {
    const transport = new FakeTransport({ launchError: new Error('Timed out waiting for window') })
    const { dispatcher } = setup({ transport })
    const res = await dispatcher.dispatch('electron_launch', { main: '/abs/main.js' })
    expect((res as ErrorResponse).code).toBe('LAUNCH_TIMEOUT')
  })

  it('produces a wire-serialisable response', async () => {
    const { dispatcher } = setup()
    const res = await dispatcher.dispatch('electron_launch', { main: '/abs/main.js' })
    expect(JSON.parse(JSON.stringify(res))).toEqual(res)
  })

  it('does not leave an orphaned session when the window list fails post-launch', async () => {
    const transport = new FakeTransport({
      session: new FakeSession({ id: 'launched', windowsError: new Error('connection dropped') }),
    })
    const { sessions, dispatcher } = setup({ transport })
    const res = await dispatcher.dispatch('electron_launch', { main: '/abs/main.js' })
    expect(res.ok).toBe(false)
    // The session must have been deregistered so the agent is not left with an
    // unreachable, never-stoppable session.
    expect(sessions.size).toBe(0)
    expect(transport.stopCount).toBe(1)
    expect(transport.session.detachCount).toBe(0)
  })
})

describe('diagnoseLaunchError', () => {
  it('passes a StagewrightError through unchanged', () => {
    const original = new StagewrightError('SINGLE_INSTANCE_LOCK', 'locked')
    expect(diagnoseLaunchError(original)).toBe(original)
  })

  it('reclassifies generic launch wrappers when their message is recognizable', () => {
    const err = new StagewrightError(
      'LAUNCH_FAILED',
      'Playwright launch failed: app.requestSingleInstanceLock failed',
      { transport: 'playwright-electron' },
    )
    const diagnosed = diagnoseLaunchError(err)
    expect(diagnosed.code).toBe('SINGLE_INSTANCE_LOCK')
    expect(diagnosed.details).toEqual({ transport: 'playwright-electron' })
  })

  it('maps a single-instance message', () => {
    expect(diagnoseLaunchError(new Error('app.requestSingleInstanceLock failed')).code).toBe(
      'SINGLE_INSTANCE_LOCK',
    )
  })

  it('maps a timeout message', () => {
    expect(diagnoseLaunchError(new Error('operation timed out')).code).toBe('LAUNCH_TIMEOUT')
  })

  it('maps a missing-file message', () => {
    expect(diagnoseLaunchError(new Error('ENOENT: no such file')).code).toBe('FILE_NOT_FOUND')
  })

  it('maps a native-addon ABI mismatch to LAUNCH_FAILED despite missing-file noise in the log', () => {
    const err = new StagewrightError(
      'LAUNCH_FAILED',
      [
        'Playwright launch failed: Process failed to launch!',
        '[err] ERROR: The system cannot find the file specified. (0x2)',
        "[err] Error: The module 'addon.node' was compiled against a different Node.js version",
        '[err] using NODE_MODULE_VERSION 145. This version of Node.js requires NODE_MODULE_VERSION 146.',
      ].join('\n'),
      { transport: 'playwright-electron' },
    )
    const diagnosed = diagnoseLaunchError(err)
    expect(diagnosed.code).toBe('LAUNCH_FAILED')
    expect(diagnosed.message).toContain('NODE_MODULE_VERSION 145')
    expect(diagnosed.hint).toContain('ABI')
    expect(diagnosed.details).toEqual({
      transport: 'playwright-electron',
      addonAbi: 145,
      runtimeAbi: 146,
    })
    // Re-running diagnosis on an already-diagnosed ABI mismatch is idempotent.
    expect(diagnoseLaunchError(diagnosed)).toBe(diagnosed)
  })

  it('preserves LAUNCH_FAILED errors that already carry a custom hint or stderr_tail', () => {
    const withHint = new StagewrightError(
      'LAUNCH_FAILED',
      'Packaged app failed: ENOENT noise',
      { transport: 'cdp' },
      'Custom recovery hint.',
    )
    expect(diagnoseLaunchError(withHint)).toBe(withHint)

    const withStderr = new StagewrightError(
      'LAUNCH_FAILED',
      'Packaged executable exited before exposing a driveable renderer: cannot find resource',
      { transport: 'cdp', stderr_tail: 'cannot find resource' },
    )
    expect(diagnoseLaunchError(withStderr)).toBe(withStderr)
  })

  it('defaults to LAUNCH_FAILED', () => {
    expect(diagnoseLaunchError(new Error('something weird')).code).toBe('LAUNCH_FAILED')
  })
})

describe('electron_launch waitForUrl and waitForSelector', () => {
  it('waits for waitForUrl and waitForSelector within readyTimeoutMs and refreshes windows', async () => {
    let urlChecked = false
    let selectorChecked = false
    let currentWindows: WindowDescriptor[] = [{ ...WIN, url: 'http://localhost:3000/' }]
    const session = new FakeSession({
      id: 'spa-launch',
      windows: currentWindows,
      evaluate: async (_target, body) => {
        if (body.includes('hasMeaningfulText')) return { ready: true }
        if (body.includes('const actual = location.href')) {
          urlChecked = true
          // Simulate SPA redirect completing to /login.
          currentWindows = [{ ...WIN, url: 'http://localhost:3000/login' }]
          return { satisfied: true, actual: 'http://localhost:3000/login' }
        }
        if (body.includes('const selector = String(arg.selector)')) {
          selectorChecked = true
          return { satisfied: true }
        }
        return true
      },
    })
    session.windowsList = async () => currentWindows
    const { dispatcher } = setup({ transport: new FakeTransport({ session }) })
    const res = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      waitForUrl: '/login',
      waitForSelector: 'form[data-testid="login"]',
    })) as SuccessResponse & { windows: readonly WindowDescriptor[] }

    expect(res.ok).toBe(true)
    expect(urlChecked).toBe(true)
    expect(selectorChecked).toBe(true)
    expect(res.windows[0]?.url).toBe('http://localhost:3000/login')
  })

  it('returns WAIT_TIMEOUT with the live session_id when waitForUrl times out', async () => {
    const session = new FakeSession({
      id: 'spa-timeout',
      windows: [{ ...WIN, url: 'http://localhost:3000/' }],
      evaluate: async (_target, body) => {
        if (body.includes('hasMeaningfulText')) return { ready: true }
        return { satisfied: false, actual: 'http://localhost:3000/' }
      },
    })
    const { dispatcher, sessions } = setup({ transport: new FakeTransport({ session }) })
    const res = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      waitForUrl: '/login',
      readyTimeoutMs: 50,
    })) as ErrorResponse

    expect(res).toMatchObject({
      ok: false,
      code: 'WAIT_TIMEOUT',
      details: {
        session_id: 'spa-timeout',
        renderer_ready: true,
        expected_url: '/login',
        actual_url: 'http://localhost:3000/',
      },
    })
    expect(res._meta.session_id).toBe('spa-timeout')
    // The launched session stays registered so the agent can inspect it instead of relaunching.
    expect(sessions.has('spa-timeout')).toBe(true)
  })

  describe('user data report', () => {
    const appData = path.resolve('sw-app-data')
    const testDir = path.join(appData, 'stagewright', '0123456789ab')
    const launchWith = async (
      userData: () => Promise<unknown>,
      args: Record<string, unknown> = {},
      appRoot?: string,
    ) => {
      const session = new FakeSession({
        id: 'profiled',
        windows: [WIN],
        launchSwitches: ['--use-mock-keychain', `--user-data-dir=${testDir}`],
        evaluate: async (target, body) => {
          if (target === 'main') return userData()
          return body.includes('hasMeaningfulText') ? { ready: true } : { satisfied: false }
        },
      })
      const { dispatcher } = setup({
        transport: new FakeTransport({ session }),
        // The switches above are the ones a macOS launch adds.
        platform: 'darwin',
        ...(appRoot !== undefined ? { appRoot } : {}),
      })
      return dispatcher.dispatch('electron_launch', {
        main: path.join(appRoot ?? path.resolve('/abs'), 'main.js'),
        ...args,
      })
    }

    it('names the test profile the transport added, also under --app-root', async () => {
      const report = { ok: true, user_data: 'test', user_data_path: testDir }
      const inside = async () => [testDir, testDir]
      const res = await launchWith(inside)
      expect(res).toMatchObject(report)
      expect(res).not.toHaveProperty('user_data_warning')
      expect(await launchWith(inside, {}, path.resolve('sw-app-root'))).toMatchObject(report)
    })

    it('names the profile when the launch ends in WAIT_TIMEOUT', async () => {
      const res = await launchWith(async () => [testDir, testDir], {
        waitForSelector: '#inbox',
        readyTimeoutMs: 50,
      })
      expect(res).toMatchObject({
        code: 'WAIT_TIMEOUT',
        details: { user_data: 'test', user_data_path: testDir },
      })
    })

    it.each([
      ['userData', [path.join(appData, 'My App'), path.join(appData, 'My App')]],
      ['sessionData only', [testDir, path.join(appData, 'My App')]],
    ])('warns when the app fixes its own %s', async (_label, actual) => {
      const res = await launchWith(async () => actual)
      expect(res).toMatchObject({
        ok: true,
        user_data: 'app',
        user_data_path: path.join(appData, 'My App'),
        user_data_warning: expect.stringContaining('credentialStore: "system"'),
      })
    })

    it('accepts an app that derives a sibling of the test profile', async () => {
      const res = await launchWith(async () => [`${testDir}-dev`, `${testDir}-dev`])
      expect(res).toMatchObject({ ok: true, user_data: 'test', user_data_path: `${testDir}-dev` })
      expect(res).not.toHaveProperty('user_data_warning')
    })

    it.each([
      ['rejects', () => Promise.reject(new Error('main process busy'))],
      ['returns something else', async () => [null, 7]],
      ['never answers', () => new Promise(() => {})],
    ])('still launches when the folder probe %s', async (_label, probe) => {
      const res = await launchWith(probe)
      expect(res).toMatchObject({ ok: true, user_data: 'unverified', user_data_path: testDir })
    })

    it('does not claim a profile that a packaged launch cannot check', async () => {
      const { dispatcher } = setup({
        packagedTransport: new FakeTransport({
          id: 'cdp',
          capabilities: fullCapabilities({ supportsMainEval: false }),
          session: new FakeSession({
            id: 'packaged',
            transport: 'cdp',
            windows: [WIN],
            launchSwitches: [`--user-data-dir=${testDir}`],
          }),
        }),
      })
      const res = await dispatcher.dispatch('electron_launch', {
        executablePath: path.resolve('/opt/app'),
      })
      expect(res).toMatchObject({ ok: true, user_data: 'unverified', user_data_path: testDir })
    })

    it.each([
      ['inside it', ['mine/dev', 'mine/session'], 'custom', 'mine/dev', false],
      ['beside it', ['mine-real', 'mine'], 'app', 'mine-real', true],
      ['unknown', [null, 'mine'], 'unverified', 'mine', false],
    ])('checks a caller folder when the app is %s', async (_label, dirs, user_data, dir, warns) => {
      const cwd = path.resolve('sw-custom')
      const session = new FakeSession({
        id: 'custom',
        windows: [WIN],
        evaluate: async (target) =>
          target === 'main'
            ? dirs.map((dir) => (dir === null ? null : path.join(cwd, dir)))
            : { ready: true },
      })
      const { dispatcher } = setup({ transport: new FakeTransport({ session }) })
      const res = await dispatcher.dispatch('electron_launch', {
        main: path.resolve('/abs/main.js'),
        cwd,
        args: ['--user-data-dir=mine'],
      })
      expect(res).toMatchObject({ ok: true, user_data, user_data_path: path.join(cwd, dir) })
      expect('user_data_warning' in res).toBe(warns)
    })

    it.each([
      { platform: 'darwin', store: 'testing', key: '--x', testKey: true },
      { platform: 'darwin', store: 'system', key: '--password-store=basic', testKey: false },
      { platform: 'linux', store: 'system', key: '--password-store=basic', testKey: true },
      { platform: 'win32', store: 'testing', key: '--password-store=basic', testKey: false },
    ] as const)(
      'mentions a test key only when the launch used one: $platform, $store, $key',
      async ({ platform, store, key, testKey }) => {
        const own = path.resolve('sw-own')
        const session = new FakeSession({
          id: 'overridden',
          windows: [WIN],
          evaluate: async (target) => (target === 'main' ? [own, own] : { ready: true }),
        })
        const { dispatcher } = setup({ transport: new FakeTransport({ session }), platform })
        const res = await dispatcher.dispatch('electron_launch', {
          main: path.resolve('/abs/main.js'),
          credentialStore: store,
          args: [key, `--user-data-dir=${path.resolve('sw-custom')}`],
        })
        expect(res).toMatchObject({ user_data: 'app', user_data_path: own })
        expect(res).toHaveProperty(
          'user_data_warning',
          'The app opened this folder instead of the one it was given' +
            (testKey
              ? ', with a test key. If it holds real data, stop the app and relaunch with credentialStore: "system" and no test-key switch in args.'
              : '. If it holds real data, stop the app: this session can change it.'),
        )
      },
    )

    const BUS = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1/bus' }
    it.each([
      ['linux', 'system', [], {}, 'DBUS_SESSION_BUS_ADDRESS and XDG_CURRENT_DESKTOP,'],
      ['linux', 'system', [], { XDG_CURRENT_DESKTOP: 'GNOME' }, 'DBUS_SESSION_BUS_ADDRESS,'],
      ['linux', 'system', [], BUS, 'XDG_CURRENT_DESKTOP,'],
      ['linux', 'system', [], { ...BUS, DESKTOP_SESSION: 'gnome' }, undefined],
      ['linux', 'system', ['--password-store=gnome-libsecret'], BUS, undefined],
      ['linux', 'testing', ['--password-store=kwallet6'], {}, 'DBUS_SESSION_BUS_ADDRESS,'],
      ['linux', 'system', ['--password-store=basic'], {}, undefined],
      ['linux', 'testing', [], {}, undefined],
      ['darwin', 'system', [], {}, undefined],
    ] as const)(
      'on %s with store %s, args %s and env %j warns about %s',
      async (platform, credentialStore, args, env, missing) => {
        for (const name of ['DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP', 'DESKTOP_SESSION']) {
          vi.stubEnv(name, '')
        }
        vi.stubEnv('GNOME_DESKTOP_SESSION_ID', '')
        vi.stubEnv('KDE_FULL_SESSION', '')
        try {
          const { dispatcher } = setup({ platform })
          const res = await dispatcher.dispatch('electron_launch', {
            main: '/abs/main.js',
            credentialStore,
            args,
            env,
          })
          expect(res).toMatchObject({ ok: true })
          if (missing === undefined) expect(res).not.toHaveProperty('user_data_warning')
          else {
            expect(res).toHaveProperty(
              'user_data_warning',
              expect.stringContaining(`started without ${missing}`),
            )
          }
        } finally {
          vi.unstubAllEnvs()
        }
      },
    )

    it.each([
      { platform: 'darwin', args: ['-user-data-dir=/tmp/mine'], expected: '/tmp/mine' },
      { platform: 'linux', args: ['--User-Data-Dir=/tmp/mine'], expected: undefined },
      { platform: 'win32', args: ['/User-Data-Dir=C:\\mine'], expected: 'C:\\mine' },
      { platform: 'win32', args: undefined, expected: undefined },
    ] as const)(
      'reports a $platform launch with args $args as $expected',
      async ({ platform, args, expected }) => {
        const { dispatcher } = setup({ platform })
        const res = await dispatcher.dispatch('electron_launch', { main: '/abs/main.js', args })
        expect(res).toMatchObject(
          expected === undefined
            ? { ok: true, user_data: 'app' }
            : { ok: true, user_data: 'unverified', user_data_path: path.resolve(expected) },
        )
        if (expected === undefined) expect(res).not.toHaveProperty('user_data_path')
      },
    )
  })

  it('removes the session and returns BAD_ARGUMENT when waitForSelector is invalid', async () => {
    let sessionsObservedDuringEval = -1
    let sessionsRef: SessionManager | undefined
    const session = new FakeSession({
      id: 'spa-bad-sel',
      windows: [WIN],
      evaluate: async (_target, body) => {
        if (body.includes('hasMeaningfulText')) return { ready: true }
        sessionsObservedDuringEval = sessionsRef?.size ?? -1
        return { satisfied: false, invalid_selector: true, error: 'bad selector' }
      },
    })
    const transport = new FakeTransport({ session })
    const { dispatcher, sessions } = setup({ transport })
    sessionsRef = sessions
    const res = (await dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      waitForSelector: '[[',
    })) as ErrorResponse

    expect(res).toMatchObject({ ok: false, code: 'BAD_ARGUMENT' })
    // Session must never be published before waitForSelector validates.
    expect(sessionsObservedDuringEval).toBe(0)
    expect(sessions.has('spa-bad-sel')).toBe(false)
    expect(transport.stopCount).toBe(1)
  })

  it('stops the owned process without stranding a session when waitForUrl aborts or throws', async () => {
    // 1. Cancellation during waitForUrl
    const controller = new AbortController()
    const abortSession = new FakeSession({
      id: 'spa-abort',
      windows: [WIN],
      evaluate: async (_target, body) => {
        if (body.includes('hasMeaningfulText')) return { ready: true }
        controller.abort()
        return new Promise(() => undefined)
      },
    })
    const abortTransport = new FakeTransport({ session: abortSession })
    const abortRun = setup({ transport: abortTransport })
    const abortRes = (await abortRun.dispatcher.dispatch(
      'electron_launch',
      { main: '/abs/main.js', waitForUrl: '/login' },
      { signal: controller.signal },
    )) as ErrorResponse
    expect(abortRes.code).toBe('OPERATION_CANCELLED')
    expect(abortRun.sessions.size).toBe(0)
    expect(abortTransport.stopCount).toBe(1)

    // 2. Transport error during waitForSelector
    const crashSession = new FakeSession({
      id: 'spa-crash',
      windows: [WIN],
      evaluate: async (_target, body) => {
        if (body.includes('hasMeaningfulText')) return { ready: true }
        throw new StagewrightError('CDP_DISCONNECTED', 'Renderer target closed')
      },
    })
    const crashTransport = new FakeTransport({ session: crashSession })
    const crashRun = setup({ transport: crashTransport })
    const crashRes = (await crashRun.dispatcher.dispatch('electron_launch', {
      main: '/abs/main.js',
      waitForSelector: '#app',
    })) as ErrorResponse
    expect(crashRes.code).toBe('CDP_DISCONNECTED')
    expect(crashRun.sessions.size).toBe(0)
    expect(crashTransport.stopCount).toBe(1)
  })
})
