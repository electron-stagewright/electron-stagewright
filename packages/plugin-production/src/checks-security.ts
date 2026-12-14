/**
 * Static Electron fuse security-posture check for packaged artifacts.
 *
 * Reads the V1 fuse wire without executing the binary. Dangerous fuses fail the check; disabled
 * hardening fuses warn with per-fuse remediation; missing sentinels or archives report `unknown`.
 *
 * @module
 */

import { readdir, realpath } from 'node:fs/promises'
import path from 'node:path'

import {
  inspectElectronFuses,
  type ElectronFuseInspection,
  type ElectronFuseState,
} from '@electron-stagewright/core'

import { isFile, type CheckResult } from './checks-types.js'

const SECURITY_POSTURE_TITLE = 'Electron fuse security posture'
const ELECTRON_FRAMEWORK_DIR = path.join('Contents', 'Frameworks', 'Electron Framework.framework')
const ELECTRON_FRAMEWORK_VERSIONS = path.join(ELECTRON_FRAMEWORK_DIR, 'Versions')
const NON_INSPECTABLE_ARCHIVE_EXTENSIONS = new Set([
  '.msi',
  '.appimage',
  '.dmg',
  '.pkg',
  '.zip',
  '.deb',
  '.rpm',
  '.snap',
  '.nupkg',
  '.msix',
  '.tar',
  '.gz',
  '.tgz',
  '.xz',
  '.7z',
])

interface FuseRule {
  readonly field: keyof Omit<ElectronFuseInspection, 'version' | 'wasm_trap_handlers'>
  readonly name: string
  readonly recommendation: string
}

const DANGEROUS_FUSE_RULES: readonly FuseRule[] = [
  {
    field: 'run_as_node',
    name: 'RunAsNode',
    recommendation:
      'Disable RunAsNode via @electron/fuses so ELECTRON_RUN_AS_NODE=1 cannot execute arbitrary Node.js code inside the signed binary.',
  },
  {
    field: 'enable_node_cli_inspect_arguments',
    name: 'EnableNodeCliInspectArguments',
    recommendation:
      'Disable EnableNodeCliInspectArguments via @electron/fuses so --inspect and --inspect-brk cannot attach a debugger to the packaged main process (note: Playwright launch uses --inspect=0, so run launch tests on a pre-fuse build or attach via CDP).',
  },
  {
    field: 'enable_node_options_environment_variable',
    name: 'EnableNodeOptionsEnvironmentVariable',
    recommendation:
      'Disable EnableNodeOptionsEnvironmentVariable via @electron/fuses so NODE_OPTIONS cannot inject flags or preload scripts.',
  },
  {
    field: 'grant_file_protocol_extra_privileges',
    name: 'GrantFileProtocolExtraPrivileges',
    recommendation:
      'Disable GrantFileProtocolExtraPrivileges via @electron/fuses (serve app assets from a custom protocol instead of privileged file:// URLs).',
  },
]

const HARDENING_FUSE_RULES: readonly FuseRule[] = [
  {
    field: 'enable_cookie_encryption',
    name: 'EnableCookieEncryption',
    recommendation:
      'Enable EnableCookieEncryption via @electron/fuses so stored cookies are encrypted with the OS keystore.',
  },
  {
    field: 'enable_embedded_asar_integrity_validation',
    name: 'EnableEmbeddedAsarIntegrityValidation',
    recommendation:
      'Enable EnableEmbeddedAsarIntegrityValidation via @electron/fuses so Electron validates ASAR integrity hashes at startup.',
  },
  {
    field: 'only_load_app_from_asar',
    name: 'OnlyLoadAppFromAsar',
    recommendation:
      'Enable OnlyLoadAppFromAsar via @electron/fuses so Electron refuses to load unpacked app code outside app.asar.',
  },
]

const ALL_SECURITY_RULES: readonly FuseRule[] = [...DANGEROUS_FUSE_RULES, ...HARDENING_FUSE_RULES]

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function orderFrameworkVersions(entries: readonly string[]): readonly string[] {
  const rest = entries.filter((entry) => entry !== 'Current').sort(compareCodePoints)
  return entries.includes('Current') ? ['Current', ...rest] : rest
}

async function resolveRealPath(target: string): Promise<string> {
  try {
    return await realpath(target)
  } catch {
    return path.resolve(target)
  }
}

async function readArtifactFuses(appPath: string): Promise<ElectronFuseInspection | undefined> {
  const direct = await inspectElectronFuses(appPath)
  if (direct !== undefined) return direct
  if (path.extname(appPath).toLowerCase() !== '.app') return undefined

  const seenPaths = new Set<string>()
  const topLevelFramework = path.join(appPath, ELECTRON_FRAMEWORK_DIR, 'Electron Framework')
  if (await isFile(topLevelFramework)) {
    seenPaths.add(await resolveRealPath(topLevelFramework))
  }

  // Fall back to versioned framework binaries when the top-level framework symlink is absent.
  const versionsDir = path.join(appPath, ELECTRON_FRAMEWORK_VERSIONS)
  let versions: readonly string[]
  try {
    versions = orderFrameworkVersions(await readdir(versionsDir))
  } catch {
    return undefined
  }
  for (const version of versions) {
    const candidate = path.join(versionsDir, version, 'Electron Framework')
    if (!(await isFile(candidate))) continue
    const canonical = await resolveRealPath(candidate)
    if (seenPaths.has(canonical)) continue
    seenPaths.add(canonical)
    const fuses = await inspectElectronFuses(candidate)
    if (fuses !== undefined) return fuses
  }
  return undefined
}

function formatEvidence(fuses: ElectronFuseInspection): string {
  const states = ALL_SECURITY_RULES.map((rule) => `${rule.name}=${fuses[rule.field]}`).join(', ')
  return `v${fuses.version}: ${states}`
}

/** Pure evaluation of a parsed V1 fuse wire into a production check result. */
export function evaluateElectronFusePosture(fuses: ElectronFuseInspection): CheckResult {
  const id = 'security-posture' as const
  const failed: FuseRule[] = []
  const unknownDangerous: FuseRule[] = []
  const warned: FuseRule[] = []
  const unverifiedHardening: FuseRule[] = []

  for (const rule of DANGEROUS_FUSE_RULES) {
    const state: ElectronFuseState = fuses[rule.field]
    if (state === 'enabled') failed.push(rule)
    else if (state !== 'disabled' && state !== 'removed') unknownDangerous.push(rule)
  }
  for (const rule of HARDENING_FUSE_RULES) {
    const state: ElectronFuseState = fuses[rule.field]
    if (state === 'disabled') warned.push(rule)
    else if (state !== 'enabled') unverifiedHardening.push(rule)
  }

  const evidence = formatEvidence(fuses)
  if (failed.length > 0) {
    const failedList = failed.map((rule) => rule.name).join(', ')
    const warnedSuffix =
      warned.length > 0
        ? `; hardening fuse(s) disabled: ${warned.map((rule) => rule.name).join(', ')}`
        : ''
    const unknownSuffix =
      unknownDangerous.length > 0
        ? `; dangerous fuse(s) unverified: ${unknownDangerous.map((rule) => rule.name).join(', ')}`
        : ''
    return {
      id,
      title: SECURITY_POSTURE_TITLE,
      status: 'fail',
      detail: `Dangerous Electron fuse(s) enabled: ${failedList}${warnedSuffix}${unknownSuffix}.`,
      evidence,
      next_actions: [...failed, ...warned].map((rule) => rule.recommendation),
    }
  }

  if (unknownDangerous.length > 0) {
    const unverifiedList = unknownDangerous.map((rule) => rule.name).join(', ')
    const hardeningSuffix =
      unverifiedHardening.length > 0
        ? `; hardening fuse(s) also unverified: ${unverifiedHardening.map((rule) => rule.name).join(', ')}`
        : ''
    return {
      id,
      title: SECURITY_POSTURE_TITLE,
      status: 'unknown',
      detail: `Could not verify all dangerous Electron fuses in this fuse wire (${unverifiedList} not present or unrecognized${hardeningSuffix}).`,
      evidence,
    }
  }

  if (warned.length > 0) {
    const warnedList = warned.map((rule) => rule.name).join(', ')
    const unverifiedSuffix =
      unverifiedHardening.length > 0
        ? `; additional hardening fuse(s) unverified: ${unverifiedHardening.map((rule) => rule.name).join(', ')}`
        : ''
    return {
      id,
      title: SECURITY_POSTURE_TITLE,
      status: 'warn',
      detail: `No dangerous Electron fuses are enabled, but hardening fuse(s) are disabled: ${warnedList}${unverifiedSuffix}.`,
      evidence,
      next_actions: warned.map((rule) => rule.recommendation),
    }
  }

  if (unverifiedHardening.length > 0) {
    const unverifiedList = unverifiedHardening.map((rule) => rule.name).join(', ')
    return {
      id,
      title: SECURITY_POSTURE_TITLE,
      status: 'unknown',
      detail: `Dangerous Electron fuses are disabled, but hardening fuse(s) could not be verified enabled (${unverifiedList} not present, removed, or unrecognized in this Electron fuse wire).`,
      evidence,
    }
  }

  return {
    id,
    title: SECURITY_POSTURE_TITLE,
    status: 'pass',
    detail:
      'Electron fuses are hardened: dangerous execution/inspection fuses are disabled and hardening fuses are enabled.',
    evidence,
  }
}

/**
 * Inspect the Electron V1 fuse posture of a packaged `.app`, unpacked `.exe`, or Electron binary.
 * Installer/archive formats (`.msi`, `.AppImage`, `.dmg`, `.pkg`, `.zip`, etc.) and non-Electron
 * binaries report `unknown`.
 */
export async function checkSecurityPosture(appPath: string): Promise<CheckResult> {
  const id = 'security-posture' as const
  const extension = path.extname(appPath).toLowerCase()
  if (NON_INSPECTABLE_ARCHIVE_EXTENSIONS.has(extension)) {
    return {
      id,
      title: SECURITY_POSTURE_TITLE,
      status: 'unknown',
      detail: `Electron fuses cannot be read directly from ${extension} installer or archive artifacts; validate the unpacked Electron executable or macOS .app bundle.`,
    }
  }

  const fuses = await readArtifactFuses(appPath)
  if (fuses === undefined) {
    return {
      id,
      title: SECURITY_POSTURE_TITLE,
      status: 'unknown',
      detail:
        'No Electron V1 fuse wire was found in the artifact; it may be an installer wrapper or non-Electron binary. Validate the macOS .app bundle or unpacked Electron executable.',
    }
  }

  return evaluateElectronFusePosture(fuses)
}
