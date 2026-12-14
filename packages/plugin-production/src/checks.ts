/**
 * Production-readiness checks for packaged macOS, Windows, and Linux artifacts (ADR-012).
 *
 * Domain checks live in sibling modules (`checks-types.ts`, `checks-macos-bundle.ts`,
 * `checks-signatures.ts`) and are orchestrated in canonical order here.
 *
 * @module
 */

import type { RunCommand } from './command.js'
import {
  CHECK_IDS,
  type CheckId,
  type CheckResult,
  type CheckStartObserver,
  type CheckStatus,
} from './checks-types.js'
import {
  checkBundleStructure,
  checkCrashReporter,
  checkInfoPlist,
  checkProtocolSchemes,
  checkUpdaterFeed,
} from './checks-macos-bundle.js'
import { checkSecurityPosture, evaluateElectronFusePosture } from './checks-security.js'
import {
  checkAppImageSignature,
  checkCodeSigning,
  checkGatekeeper,
  checkNotarization,
  checkWindowsAuthenticode,
  isAppImageArtifactPath,
  isWindowsArtifactPath,
} from './checks-signatures.js'

export {
  CHECK_IDS,
  checkAppImageSignature,
  checkBundleStructure,
  checkCodeSigning,
  checkCrashReporter,
  checkGatekeeper,
  checkInfoPlist,
  checkNotarization,
  checkProtocolSchemes,
  checkSecurityPosture,
  checkUpdaterFeed,
  checkWindowsAuthenticode,
  evaluateElectronFusePosture,
  isAppImageArtifactPath,
  isWindowsArtifactPath,
}
export type { CheckId, CheckResult, CheckStartObserver, CheckStatus }

const RUNNERS: Readonly<
  Record<CheckId, (appPath: string, run: RunCommand) => Promise<CheckResult>>
> = {
  'bundle-structure': (appPath) => checkBundleStructure(appPath),
  'info-plist': (appPath, run) => checkInfoPlist(appPath, run),
  'protocol-schemes': (appPath, run) => checkProtocolSchemes(appPath, run),
  'updater-feed': (appPath) => checkUpdaterFeed(appPath),
  'crash-reporter': (appPath) => checkCrashReporter(appPath),
  'security-posture': (appPath) => checkSecurityPosture(appPath),
  'code-signing': (appPath, run) => checkCodeSigning(appPath, run),
  notarization: (appPath, run) => checkNotarization(appPath, run),
  gatekeeper: (appPath, run) => checkGatekeeper(appPath, run),
  'windows-authenticode': (appPath, run) => checkWindowsAuthenticode(appPath, run),
  'appimage-signature': (appPath, run) => checkAppImageSignature(appPath, run),
}

/**
 * Run the selected checks (default: all) against `appPath`, always in the canonical
 * {@link CHECK_IDS} order regardless of the order requested, and deduped — so the result is
 * deterministic. Checks run sequentially; each is independent and self-classifying.
 */
export async function runChecks(
  appPath: string,
  run: RunCommand,
  ids: readonly CheckId[] = CHECK_IDS,
  onCheckStart?: CheckStartObserver,
): Promise<readonly CheckResult[]> {
  const requested = new Set(ids)
  const selected = CHECK_IDS.filter((id) => requested.has(id))
  const results: CheckResult[] = []
  for (let index = 0; index < selected.length; index += 1) {
    const id = selected[index]
    if (id === undefined) continue
    try {
      onCheckStart?.({ id, index, total: selected.length })
    } catch {
      // Advisory progress observation must never alter validation results.
    }
    results.push(await RUNNERS[id](appPath, run))
  }
  return results
}
