import { spawnSync } from 'node:child_process'
import { access, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import inventory from './real-test-inventory.json' with { type: 'json' }
import { assertRealExecution } from './real-test-report.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const ELECTRON_WORKSPACE_PACKAGES = [
  'packages/core/package.json',
  'packages/host-supervisor/package.json',
  'packages/origin-migration/package.json',
]

export const COMPAT_SMOKE_PATHS = new Set([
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

function normalizeVersion(raw) {
  return raw.trim().replace(/^v/, '')
}

/** Fail closed on any CLI flag other than `--compat`. */
export function parseRunRealTestsArgs(argv) {
  let compatMode = false
  for (const arg of argv) {
    if (arg === '--compat') {
      compatMode = true
    } else {
      throw new Error(
        `Unknown argument for run-real-tests.mjs: ${arg} (only --compat is supported)`,
      )
    }
  }
  return { compatMode }
}

/** Select the inventory subset and verify exact set equality + uniqueness in compat mode. */
export function selectRealTestInventory(allInventory, compatMode) {
  if (!compatMode) return allInventory
  const selected = []
  const seen = new Set()
  const duplicates = []
  for (const row of allInventory) {
    if (!COMPAT_SMOKE_PATHS.has(row.path)) continue
    if (seen.has(row.path)) {
      duplicates.push(row.path)
      continue
    }
    seen.add(row.path)
    selected.push(row)
  }
  const missing = [...COMPAT_SMOKE_PATHS].filter((expectedPath) => !seen.has(expectedPath))
  if (missing.length > 0 || duplicates.length > 0) {
    const details = [
      ...(missing.length > 0 ? [`missing: ${missing.join(', ')}`] : []),
      ...(duplicates.length > 0 ? [`duplicate: ${duplicates.join(', ')}`] : []),
    ]
    throw new Error(`Compatibility smoke subset mismatch (${details.join('; ')})`)
  }
  return selected
}

/**
 * Verify a workspace package's provisioned Electron binary exists and return its verified version.
 * When `ELECTRON_OVERRIDE_DIST_PATH` is set, the binary and its `version` file come from that dist.
 */
export async function assertProvisionedElectron(packageRelativePath, opts = {}) {
  const rootDir = opts.rootDir ?? root
  const overrideDist =
    opts.overrideDist !== undefined ? opts.overrideDist : process.env.ELECTRON_OVERRIDE_DIST_PATH
  const req = createRequire(path.join(rootDir, packageRelativePath))
  // Read provisioned files directly: newer Electron packages may try to download a binary
  // as a side effect of require('electron'). Missing qualification inputs must fail closed.
  // Mirror electron's own resolution, including the ELECTRON_OVERRIDE_DIST_PATH the harness forwards.
  const electronPkgPath = req.resolve('electron/package.json')
  const electronDirectory = path.dirname(electronPkgPath)
  const distDir = overrideDist || path.join(electronDirectory, 'dist')
  try {
    const pathFile = await readFile(path.join(electronDirectory, 'path.txt'), 'utf8').catch(
      (error) => {
        if (overrideDist) return ''
        throw error
      },
    )
    const executable = pathFile.trim() || (overrideDist ? 'electron' : '')
    if (!executable || executable === '.' || executable === '..' || path.isAbsolute(executable)) {
      throw new Error('Invalid or empty Electron path.txt')
    }
    const binaryPath = path.join(distDir, executable)
    const binaryStat = await stat(binaryPath)
    if (!binaryStat.isFile()) {
      throw new Error(`Electron binary path is not a file: ${binaryPath}`)
    }
    await access(binaryPath)
  } catch (cause) {
    throw new Error(
      `Missing provisioned Electron binary for ${packageRelativePath}; run the supported binary preparation before qualification`,
      { cause },
    )
  }

  if (overrideDist) {
    const distVersionPath = path.join(overrideDist, 'version')
    let overrideVersion = ''
    try {
      overrideVersion = normalizeVersion(await readFile(distVersionPath, 'utf8'))
    } catch (cause) {
      throw new Error(`Missing version file in ELECTRON_OVERRIDE_DIST_PATH (${distVersionPath})`, {
        cause,
      })
    }
    if (overrideVersion === '') {
      throw new Error(`Empty version file in ELECTRON_OVERRIDE_DIST_PATH (${distVersionPath})`)
    }
    return overrideVersion
  }

  const pkg = JSON.parse(await readFile(electronPkgPath, 'utf8'))
  const pkgVersion = typeof pkg.version === 'string' ? normalizeVersion(pkg.version) : ''
  if (pkgVersion === '') {
    throw new Error(`Invalid or missing version in ${electronPkgPath}`)
  }
  const distVersionPath = path.join(electronDirectory, 'dist', 'version')
  const distVersion = await readFile(distVersionPath, 'utf8')
    .then(normalizeVersion)
    .catch(() => null)
  if (distVersion !== null && distVersion !== '' && distVersion !== pkgVersion) {
    throw new Error(
      `Provisioned Electron dist version (${distVersion}) disagrees with ${electronPkgPath} (${pkgVersion})`,
    )
  }
  return pkgVersion
}

async function main() {
  const { compatMode } = parseRunRealTestsArgs(process.argv.slice(2))
  const selectedInventory = selectRealTestInventory(inventory, compatMode)
  const report = path.join(
    root,
    compatMode ? 'output/real-electron-compat/results.json' : 'output/real-electron/results.json',
  )
  await mkdir(path.dirname(report), { recursive: true })
  await rm(report, { force: true })

  // Validate provisioning and single-version alignment across every Electron-bearing package in
  // both full and compat modes so drift in host-supervisor or origin-migration always fails closed.
  const resolvedVersions = await Promise.all(
    ELECTRON_WORKSPACE_PACKAGES.map((pkg) => assertProvisionedElectron(pkg)),
  )
  const electronVersion = resolvedVersions[0]
  if (new Set(resolvedVersions).size !== 1) {
    throw new Error(
      `Workspace packages resolved different Electron versions: ${ELECTRON_WORKSPACE_PACKAGES.map(
        (pkg, i) => `${pkg}=${resolvedVersions[i]}`,
      ).join(', ')}`,
    )
  }

  // Native-addon inputs are only required by native-addon-runtime-smoke.test.ts, which is excluded
  // from the focused --compat smoke subset.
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
  const requireVitePlus = createRequire(requireRoot.resolve('vite-plus/package.json'))
  const vitest = path.join(
    path.dirname(requireVitePlus.resolve('vitest/package.json')),
    'vitest.mjs',
  )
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
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main()
}
