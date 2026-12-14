import { spawnSync } from 'node:child_process'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import inventory from './real-test-inventory.json' with { type: 'json' }
import { assertRealExecution } from './real-test-report.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const compatMode = process.argv.includes('--compat')
const COMPAT_SMOKE_PATHS = new Set([
  'packages/core/tests/lifecycle-smoke.test.ts',
  'packages/core/tests/interaction-smoke.test.ts',
  'packages/core/tests/expect-smoke.test.ts',
  'packages/core/tests/eval-smoke.test.ts',
  'packages/core/tests/cdp-attach-smoke.test.ts',
  'packages/core/tests/inject-smoke.test.ts',
  'packages/core/tests/surface-targeting-smoke.test.ts',
  'packages/host-supervisor/tests/utility-smoke.test.ts',
  'packages/origin-migration/tests/origin-migration-smoke.test.ts',
  'packages/plugin-native-ui/tests/native-smoke.test.ts',
])
const selectedInventory = compatMode
  ? inventory.filter((row) => COMPAT_SMOKE_PATHS.has(row.path))
  : inventory
if (compatMode && selectedInventory.length !== COMPAT_SMOKE_PATHS.size) {
  throw new Error(
    `Compatibility smoke subset mismatch: expected ${COMPAT_SMOKE_PATHS.size} inventory entries, found ${selectedInventory.length}`,
  )
}
const report = path.join(
  root,
  compatMode ? 'output/real-electron-compat/results.json' : 'output/real-electron/results.json',
)
await mkdir(path.dirname(report), { recursive: true })
await rm(report, { force: true })

async function assertProvisionedElectron(packageRelativePath) {
  const req = createRequire(path.join(root, packageRelativePath))
  // Read provisioned files directly: newer Electron packages may try to download a binary
  // as a side effect of require('electron'). Missing qualification inputs must fail closed.
  // Mirror electron's own resolution, including the ELECTRON_OVERRIDE_DIST_PATH the harness forwards.
  const electronPkgPath = req.resolve('electron/package.json')
  const electronDirectory = path.dirname(electronPkgPath)
  const overrideDist = process.env.ELECTRON_OVERRIDE_DIST_PATH
  try {
    const pathFile = await readFile(path.join(electronDirectory, 'path.txt'), 'utf8').catch(
      (error) => {
        if (overrideDist) return ''
        throw error
      },
    )
    const executable = pathFile.trim() || (overrideDist ? 'electron' : '')
    if (!executable) throw new Error('Empty Electron path.txt')
    await access(path.join(overrideDist || path.join(electronDirectory, 'dist'), executable))
  } catch (cause) {
    throw new Error(
      `Missing provisioned Electron binary for ${packageRelativePath}; run the supported binary preparation before qualification`,
      { cause },
    )
  }
  const pkg = JSON.parse(await readFile(electronPkgPath, 'utf8'))
  return typeof pkg.version === 'string' ? pkg.version : 'unknown'
}

const electronPackages = compatMode
  ? [
      'packages/core/package.json',
      'packages/host-supervisor/package.json',
      'packages/origin-migration/package.json',
    ]
  : ['packages/core/package.json']
const resolvedVersions = await Promise.all(electronPackages.map(assertProvisionedElectron))
const electronVersion = resolvedVersions[0]
if (compatMode && new Set(resolvedVersions).size !== 1) {
  throw new Error(
    `Workspace packages resolved different Electron versions: ${electronPackages
      .map((pkg, i) => `${pkg}=${resolvedVersions[i]}`)
      .join(', ')}`,
  )
}

if (!compatMode) {
  const nativeAddonInputs = {
    STAGEWRIGHT_NATIVE_ADDON_ELECTRON_ARCHIVE: [],
    STAGEWRIGHT_NATIVE_ADDON_HEADERS_DIR: [
      'include/node/node.h',
      ...(process.platform === 'win32' ? ['Release/node.lib'] : []),
    ],
    ...(process.platform === 'win32' ? { STAGEWRIGHT_NATIVE_ADDON_NODE_GYP: [] } : {}),
  }
  for (const [variable, files] of Object.entries(nativeAddonInputs)) {
    const value = process.env[variable]
    if (!value) throw new Error(`Missing required real-runtime prerequisite: ${variable}`)
    for (const file of files.length > 0 ? files.map((f) => path.join(value, f)) : [value]) {
      await access(file)
    }
  }
}
const requireRoot = createRequire(path.join(root, 'package.json'))
const vitest = path.join(path.dirname(requireRoot.resolve('vitest/package.json')), 'vitest.mjs')
const result = spawnSync(
  process.execPath,
  [
    vitest,
    'run',
    '--project',
    'real-electron',
    '--reporter=default',
    '--reporter=json',
    `--outputFile.json=${report}`,
    ...(compatMode ? selectedInventory.map((row) => row.path) : []),
  ],
  {
    cwd: root,
    env: { ...process.env, STAGEWRIGHT_E2E: '1' },
    stdio: 'inherit',
  },
)
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
assertRealExecution(JSON.parse(await readFile(report, 'utf8')), selectedInventory, root)
console.log(
  `Qualified ${selectedInventory.length} reviewed real-runtime files on ${process.platform} (Electron ${electronVersion})`,
)
