/**
 * Static Electron fuse security-posture check for packaged artifacts.
 *
 * Reads the V1 fuse wire without executing the binary. Dangerous fuses fail the check; disabled
 * hardening fuses warn with per-fuse remediation; missing sentinels or archives report `unknown`.
 *
 * @module
 */

import { readdir } from 'node:fs/promises'
import path from 'node:path'

import {
  inspectElectronFuses,
  type ElectronFuseInspection,
  type ElectronFuseState,
} from '@electron-stagewright/core'

import { isFile, type CheckResult } from './checks-types.js'

const SECURITY_POSTURE_TITLE = 'Electron fuse security posture'
const ELECTRON_FRAMEWORK_VERSIONS = path.join(
  'Contents',
  'Frameworks',
  'Electron Framework.framework',
  'Versions',
)
const NON_INSPECTABLE_ARCHIVE_EXTENSIONS = new Set(['.msi', '.appimage'])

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
      'Disable EnableNodeCliInspectArguments via @electron/fuses so --inspect and --inspect-brk cannot attach a debugger to the packaged main process.',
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

async function readArtifactFuses(appPath: string): Promise<ElectronFuseInspection | undefined> {
  const direct = await inspectElectronFuses(appPath)
  if (direct !== undefined) return direct
  if (path.extname(appPath).toLowerCase() !== '.app') return undefined

  // Fall back to versioned framework binaries when the top-level framework symlink is absent.
  const versionsDir = path.join(appPath, ELECTRON_FRAMEWORK_VERSIONS)
  let versions: readonly string[]
  try {
    versions = (await readdir(versionsDir)).sort((a, b) => a.localeCompare(b))
  } catch {
    return undefined
  }
  for (const version of versions) {
    const candidate = path.join(versionsDir, version, 'Electron Framework')
    if (!(await isFile(candidate))) continue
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
  const warned: FuseRule[] = []
  const absent: string[] = []

  for (const rule of DANGEROUS_FUSE_RULES) {
    const state: ElectronFuseState = fuses[rule.field]
    if (state === 'enabled') failed.push(rule)
    else if (state === 'unknown') absent.push(rule.name)
  }
  for (const rule of HARDENING_FUSE_RULES) {
    const state: ElectronFuseState = fuses[rule.field]
    if (state === 'disabled') warned.push(rule)
    else if (state === 'unknown') absent.push(rule.name)
  }

  const evidence = formatEvidence(fuses)
  if (failed.length > 0) {
    const failedList = failed.map((rule) => rule.name).join(', ')
    const warnedSuffix =
      warned.length > 0
        ? `; hardening fuse(s) disabled: ${warned.map((rule) => rule.name).join(', ')}`
        : ''
    return {
      id,
      title: SECURITY_POSTURE_TITLE,
      status: 'fail',
      detail: `Dangerous Electron fuse(s) enabled: ${failedList}${warnedSuffix}.`,
      evidence,
      next_actions: [...failed, ...warned].map((rule) => rule.recommendation),
    }
  }

  if (warned.length > 0) {
    const warnedList = warned.map((rule) => rule.name).join(', ')
    return {
      id,
      title: SECURITY_POSTURE_TITLE,
      status: 'warn',
      detail: `No dangerous Electron fuses are enabled, but hardening fuse(s) are disabled: ${warnedList}.`,
      evidence,
      next_actions: warned.map((rule) => rule.recommendation),
    }
  }

  const absentNote =
    absent.length > 0 ? ` (${absent.join(', ')} not present in this Electron fuse wire)` : ''
  return {
    id,
    title: SECURITY_POSTURE_TITLE,
    status: 'pass',
    detail: `Electron fuses are hardened: dangerous execution/inspection fuses are disabled and present hardening fuses are enabled${absentNote}.`,
    evidence,
  }
}

/**
 * Inspect the Electron V1 fuse posture of a packaged `.app`, unpacked `.exe`, or Electron binary.
 * Installer/archive formats (`.msi`, `.AppImage`) and non-Electron binaries report `unknown`.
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
