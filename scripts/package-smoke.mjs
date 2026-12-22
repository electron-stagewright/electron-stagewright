import { execFile as execFileCallback } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { execPackageCommand } from './package-command.mjs'

const execFile = promisify(execFileCallback)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORE_DIR = path.join(ROOT, 'packages', 'core')
const requireFromCore = createRequire(pathToFileURL(path.join(CORE_DIR, 'package.json')))

/** Resolve the already-verified workspace Electron runtime for isolated packed-client launches. */
async function workspaceElectronRuntime() {
  const electronDir = path.dirname(requireFromCore.resolve('electron/package.json'))
  const relativeExecutable = (await readFile(path.join(electronDir, 'path.txt'), 'utf8')).trim()
  const distPath = path.join(electronDir, 'dist')
  if (relativeExecutable === '')
    throw new Error('workspace electron package did not resolve an executable')
  await access(path.join(distPath, relativeExecutable))
  return { distPath, relativeExecutable }
}

/** Point the scratch package's Electron resolver at the verified platform-matched workspace runtime. */
async function configureScratchElectronRuntime(scratchDir, relativeExecutable) {
  const requireFromScratch = createRequire(pathToFileURL(path.join(scratchDir, 'package.json')))
  const scratchElectronDir = path.dirname(requireFromScratch.resolve('electron/package.json'))
  await writeFile(path.join(scratchElectronDir, 'path.txt'), relativeExecutable)
}

const APP_MAIN = `
import { BrowserWindow, app } from 'electron'
import { fileURLToPath } from 'node:url'

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: true, webPreferences: { contextIsolation: true } })
  await win.loadFile(fileURLToPath(new URL('./index.html', import.meta.url)))
})
app.on('window-all-closed', () => app.quit())
`
const APP_HTML = `<!doctype html><title>Package smoke</title><img id="missing-alt" src="missing.png"><button id="greet">Greet</button><p id="status">Waiting</p><script>document.querySelector('#greet').onclick=()=>document.querySelector('#status').textContent='Ready'</script>`
const PLUGIN_SDK_SMOKE = `
import {
  createPluginConfigState,
  requireTransportCapability,
  sessionIdField,
} from '@electron-stagewright/core/plugin-sdk'

const state = createPluginConfigState({ tags: ['default'] })
state.set({ tags: ['configured'] })
if (!Object.isFrozen(state.current) || state.current.tags[0] !== 'configured') {
  throw new Error('published plugin SDK did not expose immutable config state')
}
const capability = requireTransportCapability({ canIntercept: false }, 'canIntercept', () => 'fallback')
if (capability.supported || capability.fallback !== 'fallback') {
  throw new Error('published plugin SDK did not expose the capability guard')
}
if (!sessionIdField.sessionId.safeParse('session-1').success) {
  throw new Error('published plugin SDK did not expose the session schema fragment')
}
`
const MCP_RUNTIME_ENV_HELPER = `
function runtimeEnv(electronDistPath) {
  return { ...process.env, ELECTRON_OVERRIDE_DIST_PATH: electronDistPath }
}
`
const CLIENT_SMOKE = `
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const [cliPath, appMain, electronDistPath, profile] = process.argv.slice(2)
${MCP_RUNTIME_ENV_HELPER}
const client = new Client({ name: 'package-smoke', version: '1.0.0' })
const transport = new StdioClientTransport({
  command: process.execPath,
  args: profile === undefined ? [cliPath] : [cliPath, '--tool-profile', profile],
  env: runtimeEnv(electronDistPath),
})

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args })
  const text = result.content.find((block) => block.type === 'text')?.text
  if (typeof text !== 'string') throw new Error(name + ': no text result')
  const envelope = JSON.parse(text)
  if (!envelope.ok) throw new Error(name + ': ' + JSON.stringify(envelope))
  return envelope
}

let sessionId
try {
  await client.connect(transport)
  const { tools } = await client.listTools()
  const { resources } = await client.listResources()
  const quickstart = resources.find((resource) => resource.uri === 'stagewright://docs/quickstart')
  const profileResource = resources.find((resource) => resource.uri === 'stagewright://manifest/profile')
  if (quickstart === undefined || profileResource === undefined) {
    throw new Error('published server omitted its static MCP resources')
  }
  const quickstartRead = await client.readResource({ uri: quickstart.uri })
  const quickstartText = quickstartRead.contents.find((content) => 'text' in content)?.text
  if (typeof quickstartText !== 'string' || !quickstartText.includes('Agent quick reference')) {
    throw new Error('published quickstart resource did not return generated guidance')
  }
  if (!tools.some((tool) => tool.name === 'electron_launch')) {
    throw new Error('published manifest omitted electron_launch')
  }
  if (profile === 'full') {
    if (!tools.some((tool) => tool.name === 'electron_doctor')) {
      throw new Error('published full manifest omitted electron_doctor')
    }
    const doctor = await call('electron_doctor', {})
    if (!Array.isArray(doctor.checks)) throw new Error('electron_doctor omitted its check list')
  } else {
    if (tools.some((tool) => tool.name === 'electron_doctor')) {
      throw new Error('published essential manifest unexpectedly includes electron_doctor')
    }
    if (!tools.some((tool) => tool.name === 'electron_screenshot')) {
      throw new Error('published essential manifest omitted electron_screenshot')
    }
  }
  const launched = await call('electron_launch', { main: appMain })
  sessionId = launched.session_id
  await call('electron_snapshot', { sessionId })
  await call('electron_click', { sessionId, selector: '#greet' })
  await call('electron_expect_text', { sessionId, selector: '#status', equals: 'Ready' })
} finally {
  if (sessionId !== undefined) await call('electron_stop', { sessionId }).catch(() => undefined)
  await client.close().catch(() => undefined)
}
`
const A11Y_CLIENT_SMOKE = `
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const [cliPath, appMain, electronDistPath] = process.argv.slice(2)
${MCP_RUNTIME_ENV_HELPER}
const client = new Client({ name: 'a11y-package-smoke', version: '1.0.0' })
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [cliPath, '--plugin', '@electron-stagewright/plugin-a11y'],
  env: runtimeEnv(electronDistPath),
})

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args })
  const text = result.content.find((block) => block.type === 'text')?.text
  if (typeof text !== 'string') throw new Error(name + ': no text result')
  return JSON.parse(text)
}

let sessionId
try {
  await client.connect(transport)
  const { tools } = await client.listTools()
  if (!tools.some((tool) => tool.name === 'a11y_audit')) {
    throw new Error('published a11y manifest omitted a11y_audit')
  }
  const launched = await call('electron_launch', { main: appMain })
  if (!launched.ok || typeof launched.session_id !== 'string') {
    throw new Error('electron_launch failed for a11y package smoke')
  }
  sessionId = launched.session_id
  const first = await call('a11y_audit', { sessionId })
  if (!first.ok || first.engine?.cache_hit !== false || first.engine?.transferred_bytes <= 100000) {
    throw new Error('published a11y plugin did not install the fixed engine: ' + JSON.stringify(first))
  }
  if (!first.violations?.some((violation) => violation.id === 'image-alt')) {
    throw new Error('published a11y plugin did not report the fixture image-alt violation')
  }
  const warm = await call('a11y_audit', { sessionId })
  if (!warm.ok || warm.engine?.cache_hit !== true || warm.engine?.transferred_bytes !== 0) {
    throw new Error('published a11y plugin did not reuse its renderer engine cache')
  }
} finally {
  if (sessionId !== undefined) await call('electron_stop', { sessionId }).catch(() => undefined)
  await client.close().catch(() => undefined)
}
`
const VISUAL_CLIENT_SMOKE = `
import { access, mkdir } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const [cliPath, appMain, electronDistPath, baselineDir, artifactsDir] = process.argv.slice(2)
${MCP_RUNTIME_ENV_HELPER}
const client = new Client({ name: 'visual-package-smoke', version: '1.0.0' })
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [
    cliPath,
    '--plugin',
    '@electron-stagewright/plugin-visual',
    '--plugin-config',
    'visual=' + JSON.stringify({ baselineDir, artifactsDir, fontFingerprint: 'package-smoke-fonts-v1' }),
  ],
  env: runtimeEnv(electronDistPath),
})

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args })
  const text = result.content.find((block) => block.type === 'text')?.text
  if (typeof text !== 'string') throw new Error(name + ': no text result')
  return JSON.parse(text)
}

let sessionId
try {
  await mkdir(baselineDir, { recursive: true })
  await mkdir(artifactsDir, { recursive: true })
  await client.connect(transport)
  const { tools } = await client.listTools()
  for (const name of ['visual_capture', 'visual_expect', 'visual_update_baseline']) {
    if (!tools.some((tool) => tool.name === name)) throw new Error('published visual manifest omitted ' + name)
  }
  const launched = await call('electron_launch', { main: appMain })
  if (!launched.ok || typeof launched.session_id !== 'string') {
    throw new Error('electron_launch failed for visual package smoke')
  }
  sessionId = launched.session_id
  const missing = await call('visual_expect', { sessionId, name: 'package-smoke' })
  if (missing.ok || missing.code !== 'visual.BASELINE_NOT_FOUND') {
    throw new Error('published visual plugin did not reject a missing baseline: ' + JSON.stringify(missing))
  }
  const updated = await call('visual_update_baseline', { sessionId, name: 'package-smoke', confirm: true })
  if (!updated.ok || updated.baseline?.replaced !== true) {
    throw new Error('published visual plugin did not create an explicit baseline: ' + JSON.stringify(updated))
  }
  const matched = await call('visual_expect', { sessionId, name: 'package-smoke' })
  if (!matched.ok || matched.matched !== true) {
    throw new Error('published visual plugin did not match its baseline: ' + JSON.stringify(matched))
  }
  const clicked = await call('electron_click', { sessionId, selector: '#greet' })
  if (!clicked.ok) throw new Error('published visual package fixture click failed')
  const mismatch = await call('visual_expect', { sessionId, name: 'package-smoke' })
  if (mismatch.ok || mismatch.code !== 'visual.MISMATCH') {
    throw new Error('published visual plugin did not return a mismatch: ' + JSON.stringify(mismatch))
  }
  await Promise.all([access(mismatch.details?.actual_path), access(mismatch.details?.diff_path)])
} finally {
  if (sessionId !== undefined) await call('electron_stop', { sessionId }).catch(() => undefined)
  await client.close().catch(() => undefined)
}
`
const DEMO_CLIENT_SMOKE = `
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const [cliPath, electronDistPath] = process.argv.slice(2)
${MCP_RUNTIME_ENV_HELPER}
const client = new Client({ name: 'demo-package-smoke', version: '1.0.0' })
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [cliPath, '--demo'],
  env: runtimeEnv(electronDistPath),
})

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args })
  const text = result.content.find((block) => block.type === 'text')?.text
  if (typeof text !== 'string') throw new Error(name + ': no text result')
  const envelope = JSON.parse(text)
  if (!envelope.ok) throw new Error(name + ': ' + (envelope.code ?? envelope.error ?? 'failed'))
  return envelope
}

async function inspectorWindow(sessionId) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const listed = await call('electron_windows_list', { sessionId })
    const inspector = listed.windows.find((window) => window.title === 'Stagewright demo inspector')
    if (inspector !== undefined) return inspector
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('demo inspector window did not appear')
}

let sessionId
try {
  await client.connect(transport)
  const launched = await call('electron_launch', {})
  sessionId = launched.session_id
  const snapshot = await call('electron_snapshot', { sessionId })
  const addTask = snapshot.snapshot.entries.find((entry) => entry.name === 'Add a task')
  if (typeof addTask?.ref !== 'number') throw new Error('demo snapshot omitted Add a task ref')
  await call('electron_click', { sessionId, ref: addTask.ref })
  await call('electron_type', { sessionId, selector: '#task-title', text: 'Tarball verified' })
  await call('electron_click', { sessionId, selector: '#save-task' })
  await call('electron_expect_text', {
    sessionId,
    selector: '#task-summary',
    equals: '1 task · Tarball verified',
  })
  await call('electron_click', { sessionId, selector: '#open-inspector' })
  const inspector = await inspectorWindow(sessionId)
  await call('electron_switch_window', { sessionId, windowId: inspector.id })
  await call('electron_expect_text', {
    sessionId,
    selector: '#inspector-status',
    equals: '1 task in the board',
  })
} finally {
  if (sessionId !== undefined) await call('electron_stop', { sessionId }).catch(() => undefined)
  await client.close().catch(() => undefined)
}
`

async function packageVersion(name) {
  const packagePath = requireFromCore.resolve(`${name}/package.json`)
  const pkg = JSON.parse(await readFile(packagePath, 'utf8'))
  if (typeof pkg.version !== 'string') throw new Error(`${packagePath} has no version`)
  return pkg.version
}

async function installedVersion(candidates) {
  for (const file of candidates) {
    try {
      const { version } = JSON.parse(await readFile(file, 'utf8'))
      if (typeof version === 'string') return version
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  throw new Error(`No installed manifest at ${candidates.join(' or ')}`)
}

const sdkManifest = (root, name) => path.join(root, '@modelcontextprotocol', name, 'package.json')
const majorMinor = (version) => version.split('.').slice(0, 2).join('.')

/** The MCP server version the packed core resolves in the scratch install (nested copy first). */
function installedMcpServerVersion(scratchDir) {
  const modules = path.join(scratchDir, 'node_modules')
  return installedVersion([
    sdkManifest(path.join(modules, '@electron-stagewright', 'core', 'node_modules'), 'server'),
    sdkManifest(modules, 'server'),
  ])
}

/** Fail when the packed core's installed MCP server and the smoke client differ in major.minor. */
export async function assertInstalledMcpSdkParity(scratchDir) {
  const [server, client] = await Promise.all([
    installedMcpServerVersion(scratchDir),
    installedVersion([sdkManifest(path.join(scratchDir, 'node_modules'), 'client')]),
  ])
  if (majorMinor(server) !== majorMinor(client)) {
    throw new Error(
      `Installed MCP SDK skew: core resolved @modelcontextprotocol/server@${server} but the smoke client is @modelcontextprotocol/client@${client}`,
    )
  }
  return { server, client }
}

async function packTracePlugin(packDir) {
  await execPackageCommand(
    'pnpm',
    ['--filter', '@electron-stagewright/plugin-trace', 'pack', '--pack-destination', packDir],
    { cwd: ROOT, maxBuffer: 8 * 1024 * 1024 },
  )
  const filename = (await readdir(packDir)).find(
    (entry) => entry.startsWith('electron-stagewright-plugin-trace-') && entry.endsWith('.tgz'),
  )
  if (filename === undefined) throw new Error('pnpm pack did not produce the trace plugin tarball')
  return path.join(packDir, filename)
}

async function packA11yPlugin(packDir) {
  await execPackageCommand(
    'pnpm',
    ['--filter', '@electron-stagewright/plugin-a11y', 'pack', '--pack-destination', packDir],
    { cwd: ROOT, maxBuffer: 8 * 1024 * 1024 },
  )
  const filename = (await readdir(packDir)).find(
    (entry) => entry.startsWith('electron-stagewright-plugin-a11y-') && entry.endsWith('.tgz'),
  )
  if (filename === undefined) throw new Error('pnpm pack did not produce the a11y plugin tarball')
  return path.join(packDir, filename)
}

async function packVisualPlugin(packDir) {
  await execPackageCommand(
    'pnpm',
    ['--filter', '@electron-stagewright/plugin-visual', 'pack', '--pack-destination', packDir],
    { cwd: ROOT, maxBuffer: 8 * 1024 * 1024 },
  )
  const filename = (await readdir(packDir)).find(
    (entry) => entry.startsWith('electron-stagewright-plugin-visual-') && entry.endsWith('.tgz'),
  )
  if (filename === undefined) throw new Error('pnpm pack did not produce the visual plugin tarball')
  return path.join(packDir, filename)
}

async function packProductionPlugin(packDir) {
  await execPackageCommand(
    'pnpm',
    ['--filter', '@electron-stagewright/plugin-production', 'pack', '--pack-destination', packDir],
    { cwd: ROOT, maxBuffer: 8 * 1024 * 1024 },
  )
  const filename = (await readdir(packDir)).find(
    (entry) =>
      entry.startsWith('electron-stagewright-plugin-production-') && entry.endsWith('.tgz'),
  )
  if (filename === undefined) {
    throw new Error('pnpm pack did not produce the production plugin tarball')
  }
  return path.join(packDir, filename)
}

async function packWebMcpPlugin(packDir) {
  await execPackageCommand(
    'pnpm',
    ['--filter', '@electron-stagewright/plugin-webmcp', 'pack', '--pack-destination', packDir],
    { cwd: ROOT, maxBuffer: 8 * 1024 * 1024 },
  )
  const filename = (await readdir(packDir)).find(
    (entry) => entry.startsWith('electron-stagewright-plugin-webmcp-') && entry.endsWith('.tgz'),
  )
  if (filename === undefined) throw new Error('pnpm pack did not produce the webmcp plugin tarball')
  return path.join(packDir, filename)
}

async function packDemo(packDir) {
  await execPackageCommand(
    'pnpm',
    ['--filter', '@electron-stagewright/demo', 'pack', '--pack-destination', packDir],
    { cwd: ROOT, maxBuffer: 8 * 1024 * 1024 },
  )
  const filename = (await readdir(packDir)).find(
    (entry) => entry.startsWith('electron-stagewright-demo-') && entry.endsWith('.tgz'),
  )
  if (filename === undefined) throw new Error('pnpm pack did not produce the demo tarball')
  return path.join(packDir, filename)
}

async function main() {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'stagewright-package-smoke-'))
  const packDir = path.join(tempRoot, 'pack')
  const a11yPackDir = path.join(tempRoot, 'a11y-pack')
  const visualPackDir = path.join(tempRoot, 'visual-pack')
  const productionPackDir = path.join(tempRoot, 'production-pack')
  const tracePackDir = path.join(tempRoot, 'trace-pack')
  const webmcpPackDir = path.join(tempRoot, 'webmcp-pack')
  const demoPackDir = path.join(tempRoot, 'demo-pack')
  const scratchDir = path.join(tempRoot, 'scratch')
  try {
    await Promise.all([
      mkdir(packDir),
      mkdir(a11yPackDir),
      mkdir(visualPackDir),
      mkdir(productionPackDir),
      mkdir(tracePackDir),
      mkdir(webmcpPackDir),
      mkdir(demoPackDir),
      mkdir(scratchDir),
    ])
    const { stdout } = await execPackageCommand(
      'npm',
      ['pack', '--json', '--pack-destination', packDir],
      {
        cwd: CORE_DIR,
        maxBuffer: 1024 * 1024,
      },
    )
    const packed = JSON.parse(stdout)
    const filename = packed[0]?.filename
    if (typeof filename !== 'string') throw new Error('npm pack did not report a tarball filename')
    const publishedPaths = packed[0]?.files?.map((file) => file.path)
    if (
      !Array.isArray(publishedPaths) ||
      publishedPaths.some((file) => file.includes('testkit') || file.includes('/tests/'))
    ) {
      throw new Error(
        'published core tarball unexpectedly includes private testkit or test sources',
      )
    }
    const coreTarball = path.join(packDir, filename)
    const a11yTarball = await packA11yPlugin(a11yPackDir)
    const visualTarball = await packVisualPlugin(visualPackDir)
    const productionTarball = await packProductionPlugin(productionPackDir)
    const traceTarball = await packTracePlugin(tracePackDir)
    const webmcpTarball = await packWebMcpPlugin(webmcpPackDir)
    const demoTarball = await packDemo(demoPackDir)
    const [playwrightVersion, electronVersion] = await Promise.all([
      packageVersion('playwright'),
      packageVersion('electron'),
    ])
    const electronRuntime = await workspaceElectronRuntime()

    await execPackageCommand(
      'npm',
      [
        'install',
        '--no-audit',
        '--no-fund',
        '--prefer-offline',
        coreTarball,
        a11yTarball,
        visualTarball,
        productionTarball,
        traceTarball,
        webmcpTarball,
        demoTarball,
        `playwright@${playwrightVersion}`,
        `electron@${electronVersion}`,
      ],
      { cwd: scratchDir, maxBuffer: 8 * 1024 * 1024 },
    )
    // Install the newest client on the major.minor npm picked for core's server, as a user would.
    const mcpServerVersion = await installedMcpServerVersion(scratchDir)
    await execPackageCommand(
      'npm',
      [
        'install',
        '--no-audit',
        '--no-fund',
        '--prefer-offline',
        `@modelcontextprotocol/client@~${majorMinor(mcpServerVersion)}`,
      ],
      { cwd: scratchDir, maxBuffer: 8 * 1024 * 1024 },
    )
    await assertInstalledMcpSdkParity(scratchDir)
    await configureScratchElectronRuntime(scratchDir, electronRuntime.relativeExecutable)
    await Promise.all([
      writeFile(path.join(scratchDir, 'app.mjs'), APP_MAIN),
      writeFile(path.join(scratchDir, 'index.html'), APP_HTML),
    ])
    const clientPath = path.join(scratchDir, 'client-smoke.mjs')
    const demoClientPath = path.join(scratchDir, 'demo-client-smoke.mjs')
    const a11yClientPath = path.join(scratchDir, 'a11y-client-smoke.mjs')
    const visualClientPath = path.join(scratchDir, 'visual-client-smoke.mjs')
    const pluginSdkPath = path.join(scratchDir, 'plugin-sdk-smoke.mjs')
    const productionApiPath = path.join(scratchDir, 'production-api-smoke.mjs')
    const webmcpApiPath = path.join(scratchDir, 'webmcp-api-smoke.mjs')
    const productionAppPath = path.join(scratchDir, 'Production.app')
    const productionAppImagePath = path.join(scratchDir, 'Production.AppImage')
    await mkdir(path.join(productionAppPath, 'Contents', 'MacOS'), { recursive: true })
    await Promise.all([
      writeFile(clientPath, CLIENT_SMOKE),
      writeFile(demoClientPath, DEMO_CLIENT_SMOKE),
      writeFile(a11yClientPath, A11Y_CLIENT_SMOKE),
      writeFile(visualClientPath, VISUAL_CLIENT_SMOKE),
      writeFile(pluginSdkPath, PLUGIN_SDK_SMOKE),
      writeFile(
        productionApiPath,
        `
import { validateProductionApp } from '@electron-stagewright/plugin-production'

const report = await validateProductionApp(process.argv[2], { checks: ['bundle-structure'] })
if (!report.passed || report.summary.pass !== 1 || report.checks[0]?.id !== 'bundle-structure') {
  throw new Error('published production library API returned an invalid report')
}

const appImageReport = await validateProductionApp(process.argv[3], {
  runCommand: async () => ({
    ok: true,
    code: 0,
    stdout: '',
    stderr: 'gpg: Good signature from "Package Smoke"',
  }),
})
if (
  appImageReport.artifact_type !== 'linux-appimage' ||
  !appImageReport.passed ||
  appImageReport.checks[0]?.id !== 'appimage-signature'
) {
  throw new Error('published production library API selected an invalid AppImage check')
}
`,
      ),
      writeFile(
        webmcpApiPath,
        `
import webmcpPlugin from '@electron-stagewright/plugin-webmcp'

// Loading the tools imports the packed ajv dependency the schema validator needs.
const names = webmcpPlugin.tools.map((tool) => tool.name).sort().join(',')
if (names !== 'expect_tool,invoke,list') {
  throw new Error('published webmcp plugin exposed unexpected tools: ' + names)
}
`,
      ),
      writeFile(productionAppImagePath, 'synthetic AppImage artifact\n'),
      writeFile(path.join(productionAppPath, 'Contents', 'Info.plist'), '<plist/>\\n'),
      writeFile(path.join(productionAppPath, 'Contents', 'MacOS', 'Production'), '#!/bin/sh\\n'),
      writeFile(
        path.join(scratchDir, 'replay.json'),
        `${JSON.stringify(
          {
            format: 'stagewright-replay',
            version: 1,
            normalizers: ['session_id', 'timestamps', 'absolute_paths'],
            redactions: [],
            steps: [
              {
                tool: 'electron_launch',
                args: { main: path.join(scratchDir, 'app.mjs') },
                captureSession: '$stagewright.session.1',
                expect: { ok: true },
              },
              {
                tool: 'electron_snapshot',
                args: { sessionId: '$stagewright.session.1' },
                expect: { ok: true },
              },
              {
                tool: 'electron_click',
                args: { sessionId: '$stagewright.session.1', selector: '#greet' },
                expect: { ok: true },
              },
              {
                tool: 'electron_expect_text',
                args: {
                  sessionId: '$stagewright.session.1',
                  selector: '#status',
                  equals: 'Ready',
                },
                expect: { ok: true },
              },
              {
                tool: 'electron_stop',
                args: { sessionId: '$stagewright.session.1' },
                expect: { ok: true },
              },
            ],
          },
          null,
          2,
        )}\n`,
      ),
    ])
    await execFile(process.execPath, [pluginSdkPath], {
      cwd: scratchDir,
      maxBuffer: 8 * 1024 * 1024,
    })
    await execFile(
      process.execPath,
      [productionApiPath, productionAppPath, productionAppImagePath],
      {
        cwd: scratchDir,
        maxBuffer: 8 * 1024 * 1024,
      },
    )
    await execFile(process.execPath, [webmcpApiPath], {
      cwd: scratchDir,
      maxBuffer: 8 * 1024 * 1024,
    })
    const cliPath = path.join(
      scratchDir,
      'node_modules',
      '@electron-stagewright',
      'core',
      'dist',
      'cli.js',
    )
    const demoRoot = path.join(scratchDir, 'node_modules', '@electron-stagewright', 'demo')
    const a11yRoot = path.join(scratchDir, 'node_modules', '@electron-stagewright', 'plugin-a11y')
    const visualRoot = path.join(
      scratchDir,
      'node_modules',
      '@electron-stagewright',
      'plugin-visual',
    )
    const a11yNotice = await readFile(path.join(a11yRoot, 'THIRD-PARTY-NOTICES.md'), 'utf8')
    if (!a11yNotice.includes('MPL-2.0')) {
      throw new Error('published a11y plugin omitted its axe-core MPL notice')
    }
    const visualNotice = await readFile(path.join(visualRoot, 'THIRD-PARTY-NOTICES.md'), 'utf8')
    if (!visualNotice.includes('pixelmatch') || !visualNotice.includes('pngjs')) {
      throw new Error('published visual plugin omitted its image dependency notices')
    }
    const demoRuntimeFiles = [
      'dist/manifest.js',
      'dist/main.js',
      'dist/index.html',
      'dist/inspector.html',
    ]
    const demoContents = await Promise.all(
      demoRuntimeFiles.map(async (file) => ({
        file,
        content: await readFile(path.join(demoRoot, file), 'utf8'),
      })),
    )
    if (demoContents.some(({ content }) => content.includes('packages/'))) {
      throw new Error('published demo unexpectedly imports a monorepo path')
    }
    await execFile(
      process.execPath,
      [clientPath, cliPath, path.join(scratchDir, 'app.mjs'), electronRuntime.distPath],
      {
        cwd: scratchDir,
        maxBuffer: 8 * 1024 * 1024,
        timeout: 90_000,
      },
    )
    await execFile(
      process.execPath,
      [clientPath, cliPath, path.join(scratchDir, 'app.mjs'), electronRuntime.distPath, 'full'],
      {
        cwd: scratchDir,
        maxBuffer: 8 * 1024 * 1024,
        timeout: 90_000,
      },
    )
    await execFile(process.execPath, [demoClientPath, cliPath, electronRuntime.distPath], {
      cwd: scratchDir,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 90_000,
    })
    await execFile(
      process.execPath,
      [a11yClientPath, cliPath, path.join(scratchDir, 'app.mjs'), electronRuntime.distPath],
      {
        cwd: scratchDir,
        maxBuffer: 8 * 1024 * 1024,
        timeout: 90_000,
      },
    )
    await execFile(
      process.execPath,
      [
        visualClientPath,
        cliPath,
        path.join(scratchDir, 'app.mjs'),
        electronRuntime.distPath,
        path.join(scratchDir, 'visual-baselines'),
        path.join(scratchDir, 'visual-artifacts'),
      ],
      {
        cwd: scratchDir,
        env: { ...process.env, ELECTRON_OVERRIDE_DIST_PATH: electronRuntime.distPath },
        maxBuffer: 8 * 1024 * 1024,
        timeout: 90_000,
      },
    )
    const replayBin = path.join(scratchDir, 'node_modules', '.bin', 'electron-stagewright-replay')
    const productionBin = path.join(
      scratchDir,
      'node_modules',
      '.bin',
      'electron-stagewright-production',
    )
    for (const [command, args] of [
      [
        process.execPath,
        [
          cliPath,
          'production',
          'validate',
          '--app',
          productionAppPath,
          '--checks',
          'bundle-structure',
          '--json',
        ],
      ],
      [
        productionBin,
        ['validate', '--app', productionAppPath, '--checks', 'bundle-structure', '--json'],
      ],
    ]) {
      const { stdout: productionOutput } = await execPackageCommand(command, args, {
        cwd: scratchDir,
        maxBuffer: 8 * 1024 * 1024,
      })
      const productionReport = JSON.parse(productionOutput)
      if (
        productionReport?.format !== 'electron-stagewright-production-validation' ||
        productionReport?.passed !== true ||
        productionReport?.exit_code !== 0 ||
        productionReport?.checks?.[0]?.id !== 'bundle-structure'
      ) {
        throw new Error(`published production CLI failed: ${productionOutput}`)
      }
    }
    const { stdout: replayOutput } = await execPackageCommand(
      replayBin,
      [path.join(scratchDir, 'replay.json'), '--json'],
      {
        cwd: scratchDir,
        env: { ...process.env, ELECTRON_OVERRIDE_DIST_PATH: electronRuntime.distPath },
        maxBuffer: 8 * 1024 * 1024,
        timeout: 90_000,
      },
    )
    const replayReport = JSON.parse(replayOutput)
    if (
      replayReport?.format !== 'stagewright-replay-report' ||
      replayReport?.passed !== true ||
      replayReport?.exit_code !== 0
    ) {
      throw new Error(`published replay bin failed: ${replayOutput}`)
    }
    process.stderr.write(`package smoke passed: ${coreTarball}\n`)
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
}

if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    process.stderr.write(
      `package smoke failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    )
    process.exitCode = 1
  })
}
