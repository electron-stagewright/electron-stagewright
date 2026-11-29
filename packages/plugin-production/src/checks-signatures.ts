/**
 * Platform code-signing, notarization, Gatekeeper, Windows Authenticode, and AppImage checks.
 *
 * @module
 */

import { Buffer } from 'node:buffer'
import path from 'node:path'
import process from 'node:process'

import type { CommandResult, RunCommand } from './command.js'
import { clip, firstLine, isPlistDictionary, type CheckResult } from './checks-types.js'

const SIGNING_TITLE = 'Code signing'

/** Best-effort signing authority from `codesign -dvvv` (printed on stderr), for `evidence`. */
async function readSigningIdentity(appPath: string, run: RunCommand): Promise<string | undefined> {
  const res = await run('codesign', ['-dvvv', appPath])
  return res.stderr
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('Authority='))
}

/**
 * Verify the app's code signature with `codesign --verify --deep --strict`. A clean run is `pass`
 * (with the signing authority as evidence when readable); a non-zero exit is `fail` (signature
 * missing/invalid/broken seal); a spawn failure — `codesign` absent (non-macOS) or a timeout — is
 * `unknown`.
 *
 * The `pass` path makes a SECOND `codesign -dvvv` call for the signing authority, so a pass costs
 * up to 2× the command timeout; that read is best-effort — if it fails, the `pass` simply carries
 * no `evidence`.
 */
export async function checkCodeSigning(appPath: string, run: RunCommand): Promise<CheckResult> {
  const id = 'code-signing' as const
  const res = await run('codesign', ['--verify', '--deep', '--strict', appPath])
  if (res.spawnError !== undefined) {
    return {
      id,
      title: SIGNING_TITLE,
      status: 'unknown',
      detail: `codesign could not run (${res.spawnError}); code signing is only verifiable on macOS with the developer toolchain installed.`,
    }
  }
  if (res.ok) {
    const identity = await readSigningIdentity(appPath, run)
    return {
      id,
      title: SIGNING_TITLE,
      status: 'pass',
      detail: 'The app passed codesign --verify --deep --strict.',
      ...(identity !== undefined ? { evidence: identity } : {}),
    }
  }
  return {
    id,
    title: SIGNING_TITLE,
    status: 'fail',
    detail: 'codesign --verify failed: the signature is missing, invalid, or the seal is broken.',
    ...(res.stderr.trim() !== '' ? { evidence: firstLine(res.stderr) } : {}),
    next_actions: [
      'Sign the app with a valid Developer ID Application certificate (codesign --deep --options runtime).',
      'Re-run codesign --verify --deep --strict to confirm the seal.',
    ],
  }
}

const WINDOWS_AUTHENTICODE_TITLE = 'Windows Authenticode signature'
const WINDOWS_ARTIFACT_EXTENSIONS = new Set(['.exe', '.msi'])

/** Whether a file name identifies a Windows release artifact supported by this plugin. */
export function isWindowsArtifactPath(artifactPath: string): boolean {
  return WINDOWS_ARTIFACT_EXTENSIONS.has(path.extname(artifactPath).toLowerCase())
}

interface AuthenticodeReport {
  readonly status: string
  readonly statusMessage?: string
  readonly signerSubject?: string
  readonly thumbprint?: string
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function parseAuthenticodeReport(output: string): AuthenticodeReport | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(output.replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
  if (!isPlistDictionary(parsed)) return undefined
  const status = optionalString(parsed['status'])
  if (status === undefined) return undefined
  const statusMessage = optionalString(parsed['status_message'])
  const signerSubject = optionalString(parsed['signer_subject'])
  const thumbprint = optionalString(parsed['thumbprint'])
  return {
    status,
    ...(statusMessage === undefined ? {} : { statusMessage }),
    ...(signerSubject === undefined ? {} : { signerSubject }),
    ...(thumbprint === undefined ? {} : { thumbprint }),
  }
}

/**
 * Build a fixed PowerShell program whose only artifact-specific value is base64 data. The inspected
 * path is never interpolated as code, and `-LiteralPath` prevents wildcard interpretation.
 */
function authenticodeInspectionScript(artifactPath: string): string {
  const encodedPath = Buffer.from(artifactPath, 'utf8').toString('base64')
  return [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$artifact = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedPath}'))`,
    '$signature = Get-AuthenticodeSignature -LiteralPath $artifact -ErrorAction Stop',
    '$subject = if ($null -eq $signature.SignerCertificate) { $null } else { $signature.SignerCertificate.Subject }',
    '$thumbprint = if ($null -eq $signature.SignerCertificate) { $null } else { $signature.SignerCertificate.Thumbprint }',
    '[pscustomobject]@{ status = [string]$signature.Status; status_message = [string]$signature.StatusMessage; signer_subject = $subject; thumbprint = $thumbprint } | ConvertTo-Json -Compress',
  ].join('; ')
}

/**
 * Verify an Electron Windows installer or executable through Windows' Authenticode implementation.
 *
 * `Get-AuthenticodeSignature` is part of Windows PowerShell. Its structured status distinguishes a
 * valid signature from unsigned, tampered, or untrusted artifacts. Missing PowerShell, an
 * unsupported host, or an unparseable response is `unknown`, never a false failure.
 */
export async function checkWindowsAuthenticode(
  artifactPath: string,
  run: RunCommand,
): Promise<CheckResult> {
  const id = 'windows-authenticode' as const
  if (!isWindowsArtifactPath(artifactPath)) {
    return {
      id,
      title: WINDOWS_AUTHENTICODE_TITLE,
      status: 'unknown',
      detail: 'Authenticode applies to Windows .exe and .msi release artifacts.',
    }
  }

  const res = await run('powershell.exe', [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    authenticodeInspectionScript(artifactPath),
  ])
  if (res.spawnError !== undefined) {
    return {
      id,
      title: WINDOWS_AUTHENTICODE_TITLE,
      status: 'unknown',
      detail: `Windows PowerShell could not run (${res.spawnError}); Authenticode is only verifiable on Windows.`,
    }
  }
  if (!res.ok) {
    const output = res.stderr.trim() !== '' ? res.stderr : res.stdout
    return {
      id,
      title: WINDOWS_AUTHENTICODE_TITLE,
      status: 'unknown',
      detail: 'Windows PowerShell ran but could not inspect the Authenticode signature.',
      ...(output.trim() === '' ? {} : { evidence: clip(firstLine(output)) }),
    }
  }

  const report = parseAuthenticodeReport(res.stdout)
  if (report === undefined) {
    return {
      id,
      title: WINDOWS_AUTHENTICODE_TITLE,
      status: 'unknown',
      detail: 'Windows PowerShell exited cleanly but returned an invalid Authenticode report.',
    }
  }
  if (report.status === 'Valid') {
    const identity = [
      report.signerSubject === undefined ? undefined : `subject=${clip(report.signerSubject)}`,
      report.thumbprint === undefined ? undefined : `thumbprint=${clip(report.thumbprint)}`,
    ].filter((value): value is string => value !== undefined)
    return {
      id,
      title: WINDOWS_AUTHENTICODE_TITLE,
      status: 'pass',
      detail: 'Windows reports a valid Authenticode signature for the artifact.',
      evidence: identity.length === 0 ? 'status=Valid' : identity.join('; '),
    }
  }

  if (
    report.status === 'NotSigned' ||
    report.status === 'HashMismatch' ||
    report.status === 'NotTrusted' ||
    report.status === 'UnknownError'
  ) {
    return {
      id,
      title: WINDOWS_AUTHENTICODE_TITLE,
      status: 'fail',
      detail: `Windows rejected the Authenticode signature with status ${clip(report.status)}.`,
      evidence:
        report.statusMessage === undefined
          ? `status=${clip(report.status)}`
          : clip(report.statusMessage),
      next_actions: [
        'Sign the Windows artifact with a trusted Authenticode certificate and a SHA-256 timestamp, then rebuild and validate it on Windows.',
      ],
    }
  }

  return {
    id,
    title: WINDOWS_AUTHENTICODE_TITLE,
    status: 'unknown',
    detail: `Windows returned Authenticode status ${clip(report.status)}, which does not prove validity.`,
    ...(report.statusMessage === undefined ? {} : { evidence: clip(report.statusMessage) }),
  }
}

const APPIMAGE_SIGNATURE_TITLE = 'AppImage embedded signature'

/** Whether a file name identifies an AppImage release artifact supported by this plugin. */
export function isAppImageArtifactPath(artifactPath: string): boolean {
  return path.extname(artifactPath).toLowerCase() === '.appimage'
}

function matchingLine(output: string, pattern: RegExp): string | undefined {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => pattern.test(line))
}

/**
 * Validate an AppImage's embedded OpenPGP signature with AppImageKit's external `validate` helper.
 *
 * Running an AppImage with `--appimage-signature` only displays its signature and executes
 * untrusted artifact code, so this check deliberately does neither. A pass requires both exit zero
 * and the validator's `Good signature` marker. Missing public keys remain `unknown`.
 */
export async function checkAppImageSignature(
  artifactPath: string,
  run: RunCommand,
): Promise<CheckResult> {
  const id = 'appimage-signature' as const
  if (!isAppImageArtifactPath(artifactPath)) {
    return {
      id,
      title: APPIMAGE_SIGNATURE_TITLE,
      status: 'unknown',
      detail: 'Embedded AppImage signatures apply only to .AppImage release artifacts.',
    }
  }

  const res = await run('validate', [artifactPath])
  if (res.spawnError !== undefined) {
    return {
      id,
      title: APPIMAGE_SIGNATURE_TITLE,
      status: 'unknown',
      detail: `The AppImage validate helper could not run (${res.spawnError}); install AppImageKit's external validator to verify embedded signatures.`,
    }
  }

  const output = `${res.stdout}\n${res.stderr}`.trim()
  const goodSignature = matchingLine(output, /\bgood signature\b/i)
  if (res.ok && goodSignature !== undefined) {
    return {
      id,
      title: APPIMAGE_SIGNATURE_TITLE,
      status: 'pass',
      detail: 'The AppImage embedded OpenPGP signature is valid.',
      evidence: clip(goodSignature),
    }
  }

  const missingKey = matchingLine(output, /no public key|can't check signature/i)
  if (missingKey !== undefined) {
    return {
      id,
      title: APPIMAGE_SIGNATURE_TITLE,
      status: 'unknown',
      detail: 'The AppImage has a signature, but its public key is unavailable for verification.',
      evidence: clip(missingKey),
    }
  }

  const invalidSignature = matchingLine(
    output,
    /bad signature|invalid signature|does not contain (?:an? )?signature|not signed|no valid openpgp data/i,
  )
  if (invalidSignature !== undefined) {
    return {
      id,
      title: APPIMAGE_SIGNATURE_TITLE,
      status: 'fail',
      detail: 'The AppImage is unsigned or its embedded OpenPGP signature is invalid.',
      evidence: clip(invalidSignature),
      next_actions: [
        'Sign the AppImage with appimagetool --sign, publish the corresponding public key, and validate the rebuilt artifact.',
      ],
    }
  }

  return {
    id,
    title: APPIMAGE_SIGNATURE_TITLE,
    status: 'unknown',
    detail: res.ok
      ? 'The AppImage validator exited cleanly without proving a good signature.'
      : 'The AppImage validator could not determine whether the embedded signature is valid.',
    ...(output === '' ? {} : { evidence: clip(firstLine(output)) }),
  }
}

const NOTARIZATION_TITLE = 'Notarization'

/**
 * Detect the "toolchain unavailable" outcome of `xcrun stapler validate`: xcrun itself ran (so it
 * is not a `spawnError`) but could not find the `stapler` utility, or the active developer
 * directory is invalid (a misconfigured `xcode-select`). That is MISSING evidence — an incomplete
 * developer toolchain → `unknown`, not a real "no stapled ticket" defect → `fail`. Both share a
 * non-zero exit, so they are told apart by the xcrun diagnostic text rather than the exit code.
 */
function isStaplerToolchainUnavailable(res: CommandResult): boolean {
  const output = `${res.stderr}\n${res.stdout}`.toLowerCase()
  return (
    output.includes('unable to find utility "stapler"') ||
    output.includes("unable to find utility 'stapler'") ||
    output.includes('invalid active developer path')
  )
}

/**
 * Best-effort notarization source from `spctl --assess --type execute --verbose` (printed on
 * stderr), for `evidence` on a pass — the `source=Notarized Developer ID` line corroborates that
 * the stapled ticket is Apple-issued.
 */
async function readNotarizationSource(
  appPath: string,
  run: RunCommand,
): Promise<string | undefined> {
  const res = await run('spctl', ['--assess', '--type', 'execute', '--verbose', appPath])
  return res.stderr
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('source='))
}

/**
 * Verify a valid notarization ticket is STAPLED to the bundle via `xcrun stapler validate`. A clean
 * run is `pass` (with the spctl notarization source as evidence when readable); a non-zero exit is
 * `fail` (no/invalid stapled ticket); a spawn failure — `xcrun` absent (non-macOS) or a timeout —
 * is `unknown`.
 *
 * `stapler validate` is OFFLINE — it inspects the ticket embedded in the bundle, with no network
 * lookup — so a non-zero exit reliably means "no valid stapled ticket" (a real defect) and is
 * classified `fail`, never softened to `unknown`. The output stream varies by toolchain version, so
 * the verdict is driven purely by the exit code and `evidence` reads whichever stream is non-empty.
 *
 * The `pass` path makes a SECOND `spctl` call for the notarization source, so a pass costs up to 2×
 * the command timeout; that read is best-effort — if it fails, the `pass` simply carries no
 * `evidence`.
 */
export async function checkNotarization(appPath: string, run: RunCommand): Promise<CheckResult> {
  const id = 'notarization' as const
  const res = await run('xcrun', ['stapler', 'validate', appPath])
  if (res.spawnError !== undefined) {
    return {
      id,
      title: NOTARIZATION_TITLE,
      status: 'unknown',
      detail: `xcrun stapler could not run (${res.spawnError}); notarization is only verifiable on macOS with the developer toolchain installed.`,
    }
  }
  if (isStaplerToolchainUnavailable(res)) {
    return {
      id,
      title: NOTARIZATION_TITLE,
      status: 'unknown',
      detail:
        'xcrun ran, but stapler is unavailable or the active developer directory is invalid; notarization is only verifiable with a working macOS developer toolchain.',
      ...(res.stderr.trim() !== '' ? { evidence: firstLine(res.stderr) } : {}),
    }
  }
  if (res.ok) {
    const source = await readNotarizationSource(appPath, run)
    return {
      id,
      title: NOTARIZATION_TITLE,
      status: 'pass',
      detail: 'A valid notarization ticket is stapled to the app (xcrun stapler validate passed).',
      ...(source !== undefined ? { evidence: source } : {}),
    }
  }
  // stapler prints to stdout in some toolchain versions and stderr in others; read whichever is
  // non-empty so the evidence survives either.
  const failOutput = res.stderr.trim() !== '' ? res.stderr : res.stdout
  return {
    id,
    title: NOTARIZATION_TITLE,
    status: 'fail',
    detail:
      'No valid notarization ticket is stapled to the app (xcrun stapler validate failed): it was never notarized, or the ticket was not stapled into the bundle.',
    ...(failOutput.trim() !== '' ? { evidence: firstLine(failOutput) } : {}),
    next_actions: [
      'Notarize the app with the Apple notary service (xcrun notarytool submit --wait).',
      'Staple the issued ticket into the bundle (xcrun stapler staple) so it validates offline.',
      'Re-run xcrun stapler validate to confirm the ticket is attached.',
    ],
  }
}

const GATEKEEPER_TITLE = 'Gatekeeper assessment'

/**
 * Assess whether Gatekeeper will accept the app for execution via `spctl --assess --type execute`.
 * Acceptance is `pass`; rejection is `fail` (unsigned, not notarized, or untrusted); a spawn
 * failure — `spctl` absent (non-macOS) or a timeout — is `unknown`.
 */
export async function checkGatekeeper(appPath: string, run: RunCommand): Promise<CheckResult> {
  const id = 'gatekeeper' as const
  const res = await run('spctl', ['--assess', '--type', 'execute', '--verbose', appPath])
  if (res.spawnError !== undefined) {
    return {
      id,
      title: GATEKEEPER_TITLE,
      status: 'unknown',
      detail: `spctl could not run (${res.spawnError}); Gatekeeper assessment is only available on macOS.`,
    }
  }
  if (res.ok) {
    return {
      id,
      title: GATEKEEPER_TITLE,
      status: 'pass',
      detail: 'Gatekeeper accepts the app for execution (spctl --assess passed).',
    }
  }
  return {
    id,
    title: GATEKEEPER_TITLE,
    status: 'fail',
    detail:
      'Gatekeeper rejected the app (spctl --assess failed): it is unsigned, not notarized, or the signature is not trusted.',
    ...(res.stderr.trim() !== '' ? { evidence: firstLine(res.stderr) } : {}),
    next_actions: [
      'Notarize the app with the Apple notary service and staple the ticket (xcrun notarytool + stapler).',
      'Re-run spctl --assess --type execute to confirm acceptance.',
    ],
  }
}

/** Maps each id to its runner. Bundle ignores the command runner (pure filesystem). */
