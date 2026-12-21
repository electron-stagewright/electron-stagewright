import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import type { DoctorReport } from '../src/doctor.js'
import {
  buildClientLaunchSpec,
  DEFAULT_ELECTRON_PIN,
  defaultClientConfigPath,
  formatInitReport,
  mergeJsonClientConfig,
  mergeTomlCodexConfig,
  parseInitArgs,
  renderClientConfigSnippet,
  runInit,
} from '../src/init.js'
import { VERSION } from '../src/version.js'

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const dirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const PASSING_DOCTOR: DoctorReport = {
  ok: true,
  checks: [{ id: 'node', status: 'pass', message: 'Node ok' }],
  runtime: { server: { core: VERSION, node: process.version } },
}

describe('init argument parsing', () => {
  it('defaults to claude-code, cwd app-root, and essential profile', () => {
    const parsed = parseInitArgs([], '/tmp/my-app')
    expect(parsed).toEqual({
      help: false,
      client: 'claude-code',
      appRoot: path.resolve('/tmp/my-app'),
      profile: 'essential',
      pluginSpecs: [],
      write: false,
      skipElectronInstall: false,
      json: false,
    })
    expect(parseInitArgs(['--help'])).toMatchObject({ help: true })
  })

  it('parses all supported flags and rejects invalid values', () => {
    const parsed = parseInitArgs(
      [
        '--client',
        'cursor',
        '--app-root',
        './desktop',
        '--profile',
        'testing',
        '--plugin',
        'storage,native-ui',
        '--write',
        '--skip-electron-install',
        '--json',
      ],
      '/workspace',
    )
    expect(parsed).toMatchObject({
      client: 'cursor',
      appRoot: path.resolve('/workspace', 'desktop'),
      profile: 'testing',
      pluginSpecs: ['storage', 'native-ui'],
      write: true,
      skipElectronInstall: true,
      json: true,
    })

    expect(() => parseInitArgs(['--client', 'unknown'])).toThrow(/--client must be one of/)
    expect(() => parseInitArgs(['--profile', 'nope'])).toThrow(/--profile must be/)
    expect(() => parseInitArgs(['--bogus'])).toThrow(/Unknown option for init/)
    expect(() => parseInitArgs(['positional'])).toThrow(/Unexpected argument for init/)
    expect(() => parseInitArgs(['--config-path', 'foo.toml'])).toThrow(/must be a JSON file/)
    expect(() => parseInitArgs(['--client', 'codex', '--config-path', 'foo.json'])).toThrow(
      /must be a TOML file/,
    )
  })
})

describe('client config paths and launch specs', () => {
  it('resolves platform-appropriate default config paths for all 5 clients', () => {
    expect(defaultClientConfigPath('claude-code', '/app', 'darwin', {}, '/home/u')).toBe(
      '/app/.mcp.json',
    )
    expect(defaultClientConfigPath('cursor', '/app', 'darwin', {}, '/home/u')).toBe(
      '/app/.cursor/mcp.json',
    )
    expect(defaultClientConfigPath('vscode', '/app', 'darwin', {}, '/home/u')).toBe(
      '/app/.vscode/mcp.json',
    )
    expect(defaultClientConfigPath('codex', '/app', 'linux', {}, '/home/u')).toBe(
      '/home/u/.codex/config.toml',
    )
    expect(
      defaultClientConfigPath('codex', '/app', 'linux', { CODEX_HOME: '/custom/codex' }, '/home/u'),
    ).toBe('/custom/codex/config.toml')
    expect(defaultClientConfigPath('claude-desktop', '/app', 'darwin', {}, '/home/u')).toBe(
      '/home/u/Library/Application Support/Claude/claude_desktop_config.json',
    )
    expect(
      defaultClientConfigPath(
        'claude-desktop',
        '/app',
        'win32',
        { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' },
        'C:\\Users\\u',
      ),
    ).toBe('C:\\Users\\u\\AppData\\Roaming\\Claude\\claude_desktop_config.json')
    expect(
      defaultClientConfigPath(
        'claude-desktop',
        '/app',
        'linux',
        { XDG_CONFIG_HOME: 'relative/path' },
        '/home/u',
      ),
    ).toBe('/home/u/.config/Claude/claude_desktop_config.json')
  })

  it('prefers project-local node cli.js when installed, falls back to pinned npx, and guards win32 cmd metachars', () => {
    const local = buildClientLaunchSpec('/app', 'essential', ['storage'], {
      platform: 'darwin',
      fileExists: () => true,
    })
    expect(local.mode).toBe('project-local')
    expect(local.command).toBe('node')
    expect(local.args).toContain('--tool-profile')
    expect(local.args).toContain('essential')
    expect(local.args).toContain('--app-root')
    expect(local.args).toContain('/app')
    expect(local.args).toContain('--plugin')
    expect(local.args).toContain('storage')

    const npxMac = buildClientLaunchSpec('/app', 'testing', [], {
      platform: 'darwin',
      fileExists: () => false,
    })
    expect(npxMac.mode).toBe('npx-pinned')
    expect(npxMac.command).toBe('npx')
    expect(npxMac.args).toContain(`@electron-stagewright/core@${VERSION}`)
    expect(npxMac.args).toContain(`electron@${DEFAULT_ELECTRON_PIN}`)

    const npxWin = buildClientLaunchSpec('C:\\app', 'essential', [], {
      platform: 'win32',
      fileExists: () => false,
    })
    expect(npxWin.command).toBe('cmd.exe')
    expect(npxWin.args.slice(0, 3)).toEqual(['/d', '/c', 'npx.cmd'])

    expect(() =>
      buildClientLaunchSpec('C:\\app&calc', 'essential', [], {
        platform: 'win32',
        fileExists: () => false,
      }),
    ).toThrow(/cmd\.exe shell metacharacters/)
  })
})

describe('config merging (JSON and TOML)', () => {
  const spec = buildClientLaunchSpec('/app', 'essential', [], {
    platform: 'darwin',
    fileExists: () => true,
  })

  it('merges into existing JSON configs preserving unrelated servers and user-owned keys', () => {
    const existing = JSON.stringify({
      mcpServers: {
        other: { command: 'echo', args: ['hi'] },
        'electron-stagewright': {
          command: 'old',
          args: [],
          env: { MY_SECRET: 'keep-me' },
        },
      },
    })
    const { content, replacedExisting } = mergeJsonClientConfig(existing, 'claude-code', spec)
    expect(replacedExisting).toBe(true)
    const merged = JSON.parse(content) as {
      mcpServers: Record<string, unknown>
    }
    expect(merged.mcpServers['other']).toEqual({ command: 'echo', args: ['hi'] })
    expect(merged.mcpServers['electron-stagewright']).toEqual({
      env: { MY_SECRET: 'keep-me' },
      command: spec.command,
      args: [...spec.args],
    })

    const vscodeMerged = JSON.parse(mergeJsonClientConfig(undefined, 'vscode', spec).content) as {
      servers: Record<string, unknown>
    }
    expect(vscodeMerged.servers['electron-stagewright']).toMatchObject({
      type: 'stdio',
      command: spec.command,
    })
  })

  it('refuses to overwrite malformed JSON configs', () => {
    expect(() => mergeJsonClientConfig('{ broken json', 'cursor', spec)).toThrow(/not valid JSON/)
  })

  it('replaces Codex TOML section while preserving multi-line strings, subtables, and other sections', () => {
    const existing = [
      'model = "o3"',
      'prompt = """',
      'keep blank lines',
      '',
      '',
      '[not-a-header]',
      '"""',
      '',
      '[mcp_servers.other]',
      'command = "other-mcp"',
      '',
      '[mcp_servers."electron-stagewright"]',
      'command = "old"',
      'args = [',
      '  "old"',
      ']',
      '',
      '[mcp_servers."electron-stagewright".env]',
      'DISPLAY = ":0"',
      '',
      '[profiles.fast]',
      'approval_policy = "never"',
      '',
    ].join('\n')
    const { content: updated, replacedExisting } = mergeTomlCodexConfig(existing, spec)
    expect(replacedExisting).toBe(true)
    expect(updated).toContain('keep blank lines\n\n\n[not-a-header]')
    expect(updated).toContain('[mcp_servers.other]')
    expect(updated).toContain('[mcp_servers."electron-stagewright".env]\nDISPLAY = ":0"')
    expect(updated).toContain('[profiles.fast]')
    expect(updated).not.toContain('command = "old"')
    expect(updated).toContain(`command = "${spec.command}"`)
    expect(updated).toContain('startup_timeout_sec = 60')

    const { snippet } = renderClientConfigSnippet('codex', spec)
    expect(snippet).toContain('[mcp_servers."electron-stagewright"]')

    expect(() =>
      mergeTomlCodexConfig('[mcp_servers]\nelectron-stagewright = { command = "x" }\n', spec),
    ).toThrow(/inline\/dotted TOML/)
  })
})

describe('runInit', () => {
  it('detects app entry, provisions missing Electron to stderr only, and preserves permissions on --write', async () => {
    const root = makeTempDir('stagewright-init-app-')
    mkdirSync(path.join(root, 'dist'), { recursive: true })
    writeFileSync(path.join(root, 'dist', 'main.js'), 'console.log("hi")\n')
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'sample', main: 'dist/main.js' }),
    )
    mkdirSync(path.join(root, '.cursor'), { recursive: true })
    const cursorConfig = path.join(root, '.cursor', 'mcp.json')
    writeFileSync(
      cursorConfig,
      JSON.stringify({ mcpServers: { keep: { command: 'x', args: [] } } }),
    )
    if (process.platform !== 'win32') chmodSync(cursorConfig, 0o600)

    const stderrChunks: string[] = []
    let installed = false
    const report = await runInit(
      parseInitArgs(['--client', 'cursor', '--app-root', root, '--write']),
      {
        inspectDefaultElectron: async () =>
          installed
            ? { ok: true, version: '45.7.0' }
            : { ok: false, reason: 'binary_missing', message: 'binary missing' },
        installElectronBinary: async (writeStderr) => {
          installed = true
          writeStderr('downloaded electron\n')
        },
        resolveProjectElectron: async () => ({
          ok: false,
          code: 'ELECTRON_RUNTIME_MISSING',
          message: 'not declared',
        }),
        runDoctorChecks: async () => PASSING_DOCTOR,
        writeStderr: (chunk) => stderrChunks.push(chunk),
      },
    )

    expect(installed).toBe(true)
    expect(stderrChunks.join('')).toContain('downloaded electron')
    expect(report.ok).toBe(true)
    expect(report.electronProvision).toBe('installed')
    expect(report.detectedEntry).toEqual({
      main: path.join(root, 'dist', 'main.js'),
      source: 'package.json:main',
    })
    expect(report.wroteConfig).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(cursorConfig).mode & 0o777).toBe(0o600)
    }

    const written = JSON.parse(readFileSync(cursorConfig, 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>
    }
    expect(written.mcpServers['keep']).toEqual({ command: 'x', args: [] })
    expect(written.mcpServers['electron-stagewright']?.args).toContain(root)
    const cursorSummary = formatInitReport(report)
    expect(cursorSummary).toContain('Wrote MCP config:')
    expect(cursorSummary).not.toContain('automatic permission mode')
  })

  it('prints a published troubleshooting link for claude-code in both preview and write modes', async () => {
    const root = makeTempDir('stagewright-claude-note-')
    const previewReport = await runInit(
      parseInitArgs(['--client', 'claude-code', '--app-root', root, '--skip-electron-install']),
      {
        inspectDefaultElectron: async () => ({ ok: true }),
        runDoctorChecks: async () => PASSING_DOCTOR,
      },
    )
    const writtenReport = await runInit(
      parseInitArgs([
        '--client',
        'claude-code',
        '--app-root',
        root,
        '--write',
        '--skip-electron-install',
      ]),
      {
        inspectDefaultElectron: async () => ({ ok: true }),
        runDoctorChecks: async () => PASSING_DOCTOR,
      },
    )

    for (const report of [previewReport, writtenReport]) {
      const summary = formatInitReport(report)
      expect(summary).toContain('automatic permission mode')
      expect(summary).toContain(
        'https://electron-stagewright.github.io/electron-stagewright/guides/connect-your-mcp-client.html#troubleshooting',
      )
    }
  })

  it('refuses to write through a symlinked project config file or directory', async () => {
    const outside = makeTempDir('stagewright-outside-cfg-')
    const victim = path.join(outside, 'secret.json')
    writeFileSync(victim, JSON.stringify({ mcpServers: {} }))

    const root = makeTempDir('stagewright-symlink-cfg-')
    symlinkSync(victim, path.join(root, '.mcp.json'))

    await expect(
      runInit(
        parseInitArgs([
          '--client',
          'claude-code',
          '--app-root',
          root,
          '--write',
          '--skip-electron-install',
        ]),
        {
          inspectDefaultElectron: async () => ({ ok: true }),
          runDoctorChecks: async () => PASSING_DOCTOR,
        },
      ),
    ).rejects.toThrow(/outside --app-root|symlinked/)
  })

  it('supports init --help and --json (including error JSON) over the built CLI', () => {
    const helpRes = spawnSync(process.execPath, [cli, 'init', '--help'], {
      encoding: 'utf8',
      timeout: 15_000,
    })
    expect(helpRes.status).toBe(0)
    expect(helpRes.stdout).toContain('Usage: electron-stagewright init')

    const errJson = spawnSync(process.execPath, [cli, 'init', '--client', 'bogus', '--json'], {
      encoding: 'utf8',
      timeout: 15_000,
    })
    expect(errJson.status).toBe(2)
    expect(JSON.parse(errJson.stdout)).toMatchObject({ ok: false })

    const root = makeTempDir('stagewright-init-cli-')
    mkdirSync(path.join(root, '.vite', 'build'), { recursive: true })
    writeFileSync(path.join(root, '.vite', 'build', 'main.js'), '// forge\n')

    const res = spawnSync(
      process.execPath,
      [
        cli,
        'init',
        '--client',
        'claude-code',
        '--app-root',
        root,
        '--skip-electron-install',
        '--json',
      ],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 15_000,
      },
    )
    expect(res.error).toBeUndefined()
    expect(res.stdout).not.toContain('automatic permission mode')
    const parsed = JSON.parse(res.stdout) as {
      client: string
      detectedEntry: { main: string; source: string } | null
      configPath: string
      launchSpec: { mode: string; args: readonly string[] }
    }
    expect(parsed.client).toBe('claude-code')
    expect(parsed.detectedEntry?.source).toBe('electron-forge-vite')
    expect(parsed.configPath).toBe(path.join(root, '.mcp.json'))
    expect(parsed.launchSpec.mode).toBe('npx-pinned')
    expect(parsed.launchSpec.args).toContain(`electron@${DEFAULT_ELECTRON_PIN}`)
  }, 20_000)
})
