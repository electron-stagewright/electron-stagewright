/**
 * Unit tests for Electron fuse security-posture checks and live webPreferences evaluation.
 *
 * Uses synthetic binary fixtures containing the official `@electron/fuses` V1 sentinel so every
 * fuse rule is exercised through the real binary reader on any OS without needing a full Electron
 * bundle.
 */

import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vite-plus/test'

import { checkSecurityPosture, evaluateElectronFusePosture } from '../src/checks-security.js'
import {
  INSPECT_WEBPREFERENCES_BODY,
  evaluateWebPreferencesInspection,
  parseRawWebPreferencesInspection,
  type RawWebPreferencesInspection,
} from '../src/webpreferences.js'

const FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'
const ENABLE = 0x31 // '1'
const DISABLE = 0x30 // '0'
const REMOVED = 0x72 // 'r'

const created: string[] = []
afterEach(async () => {
  await Promise.all(created.splice(0).map((p) => rm(p, { recursive: true, force: true })))
})

interface FuseWireSpec {
  readonly runAsNode?: number
  readonly cookieEncryption?: number
  readonly nodeOptions?: number
  readonly nodeCliInspect?: number
  readonly asarIntegrity?: number
  readonly onlyAsar?: number
  readonly v8Snapshot?: number
  readonly fileProtocolExtra?: number
  readonly length?: number
}

function buildFuseBinary(spec: FuseWireSpec = {}): Buffer {
  const bytes = [
    spec.runAsNode ?? DISABLE,
    spec.cookieEncryption ?? ENABLE,
    spec.nodeOptions ?? DISABLE,
    spec.nodeCliInspect ?? DISABLE,
    spec.asarIntegrity ?? ENABLE,
    spec.onlyAsar ?? ENABLE,
    spec.v8Snapshot ?? DISABLE,
    spec.fileProtocolExtra ?? DISABLE,
  ]
  const trimmed = bytes.slice(0, spec.length ?? bytes.length)
  return Buffer.concat([
    Buffer.from('binary-header'),
    Buffer.from(FUSE_SENTINEL),
    Buffer.from([1, trimmed.length]),
    Buffer.from(trimmed),
    Buffer.from('binary-trailer'),
  ])
}

async function makeMacAppWithFuses(
  wire: Buffer | null,
  opts: { versionedOnly?: boolean } = {},
): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-sec-app-'))
  created.push(dir)
  const app = path.join(dir, 'Demo.app')
  await mkdir(path.join(app, 'Contents', 'MacOS'), { recursive: true })
  await writeFile(path.join(app, 'Contents', 'Info.plist'), '<plist/>\n')
  await writeFile(path.join(app, 'Contents', 'MacOS', 'Demo'), '#!/bin/sh\n')
  if (wire !== null) {
    const frameworkDir = opts.versionedOnly
      ? path.join(app, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A')
      : path.join(app, 'Contents', 'Frameworks', 'Electron Framework.framework')
    await mkdir(frameworkDir, { recursive: true })
    await writeFile(path.join(frameworkDir, 'Electron Framework'), wire)
  }
  return app
}

async function makeBinaryFile(name: string, content: Buffer): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sw-sec-bin-'))
  created.push(dir)
  const target = path.join(dir, name)
  await writeFile(target, content)
  return target
}

describe('checkSecurityPosture', () => {
  it('passes a macOS .app bundle with hardened Electron fuses', async () => {
    const app = await makeMacAppWithFuses(buildFuseBinary())
    const result = await checkSecurityPosture(app)
    expect(result.id).toBe('security-posture')
    expect(result.status).toBe('pass')
    expect(result.evidence).toContain('RunAsNode=disabled')
    expect(result.evidence).toContain('OnlyLoadAppFromAsar=enabled')
    expect(result.next_actions).toBeUndefined()
  })

  it('resolves fuses from Versions/<v>/Electron Framework when the top-level framework file is absent', async () => {
    const app = await makeMacAppWithFuses(buildFuseBinary(), { versionedOnly: true })
    const result = await checkSecurityPosture(app)
    expect(result.status).toBe('pass')
  })

  it('passes an unpacked Windows .exe or Linux binary with hardened fuses', async () => {
    const exe = await makeBinaryFile('Demo.exe', buildFuseBinary())
    const elf = await makeBinaryFile('demo', buildFuseBinary())
    expect((await checkSecurityPosture(exe)).status).toBe('pass')
    expect((await checkSecurityPosture(elf)).status).toBe('pass')
  })

  it('fails when RunAsNode is enabled', async () => {
    const exe = await makeBinaryFile('Demo.exe', buildFuseBinary({ runAsNode: ENABLE }))
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('RunAsNode')
    expect(result.next_actions?.some((action) => action.includes('RunAsNode'))).toBe(true)
  })

  it('fails when EnableNodeCliInspectArguments is enabled and notes the Playwright launch trade-off', async () => {
    const exe = await makeBinaryFile('Demo.exe', buildFuseBinary({ nodeCliInspect: ENABLE }))
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('EnableNodeCliInspectArguments')
    expect(
      result.next_actions?.some(
        (action) =>
          action.includes('EnableNodeCliInspectArguments') && action.includes('Playwright'),
      ),
    ).toBe(true)
  })

  it('fails when EnableNodeOptionsEnvironmentVariable is enabled', async () => {
    const exe = await makeBinaryFile('Demo.exe', buildFuseBinary({ nodeOptions: ENABLE }))
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('EnableNodeOptionsEnvironmentVariable')
    expect(
      result.next_actions?.some((action) =>
        action.includes('EnableNodeOptionsEnvironmentVariable'),
      ),
    ).toBe(true)
  })

  it('fails when GrantFileProtocolExtraPrivileges is enabled', async () => {
    const exe = await makeBinaryFile('Demo.exe', buildFuseBinary({ fileProtocolExtra: ENABLE }))
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('GrantFileProtocolExtraPrivileges')
    expect(
      result.next_actions?.some((action) => action.includes('GrantFileProtocolExtraPrivileges')),
    ).toBe(true)
  })

  it('warns when dangerous fuses are disabled but hardening fuses are disabled', async () => {
    const exe = await makeBinaryFile(
      'Demo.exe',
      buildFuseBinary({
        cookieEncryption: DISABLE,
        asarIntegrity: DISABLE,
        onlyAsar: DISABLE,
      }),
    )
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('warn')
    expect(result.detail).toContain('EnableCookieEncryption')
    expect(result.detail).toContain('EnableEmbeddedAsarIntegrityValidation')
    expect(result.detail).toContain('OnlyLoadAppFromAsar')
    expect(result.next_actions).toHaveLength(3)
  })

  it('includes both failure and warning recommendations when both occur together', async () => {
    const exe = await makeBinaryFile(
      'Demo.exe',
      buildFuseBinary({
        runAsNode: ENABLE,
        onlyAsar: DISABLE,
      }),
    )
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('RunAsNode')
    expect(result.detail).toContain('OnlyLoadAppFromAsar')
    expect(result.next_actions).toHaveLength(2)
  })

  it('reports unknown rather than pass for shorter older V1 fuse wires missing security fuses', async () => {
    const exe = await makeBinaryFile('Demo.exe', buildFuseBinary({ length: 4 }))
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('unknown')
    expect(result.detail).toContain('GrantFileProtocolExtraPrivileges')
    expect(result.detail).toContain('not present or unrecognized')
  })

  it('reports unknown rather than pass for zero-length or corrupted all-unknown V1 fuse wires', async () => {
    const exe = await makeBinaryFile('Demo.exe', buildFuseBinary({ length: 0 }))
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('unknown')
    expect(result.detail).toContain('RunAsNode')
  })

  it('reports unknown rather than pass when a hardening fuse is removed or unknown', () => {
    const removedHardening = evaluateElectronFusePosture({
      version: '1',
      run_as_node: 'disabled',
      enable_cookie_encryption: 'enabled',
      enable_node_options_environment_variable: 'disabled',
      enable_node_cli_inspect_arguments: 'disabled',
      enable_embedded_asar_integrity_validation: 'removed',
      only_load_app_from_asar: 'enabled',
      load_browser_process_specific_v8_snapshot: 'disabled',
      grant_file_protocol_extra_privileges: 'disabled',
    })
    expect(removedHardening.status).toBe('unknown')
    expect(removedHardening.detail).toContain('EnableEmbeddedAsarIntegrityValidation')

    const unknownHardening = evaluateElectronFusePosture({
      version: '1',
      run_as_node: 'disabled',
      enable_cookie_encryption: 'enabled',
      enable_node_options_environment_variable: 'disabled',
      enable_node_cli_inspect_arguments: 'disabled',
      enable_embedded_asar_integrity_validation: 'enabled',
      only_load_app_from_asar: 'unknown',
      load_browser_process_specific_v8_snapshot: 'disabled',
      grant_file_protocol_extra_privileges: 'disabled',
    })
    expect(unknownHardening.status).toBe('unknown')
    expect(unknownHardening.detail).toContain('OnlyLoadAppFromAsar')
  })

  it('prioritizes Versions/Current over lexicographically earlier framework versions', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sw-sec-versions-'))
    created.push(dir)
    const app = path.join(dir, 'Demo.app')
    const versionsDir = path.join(
      app,
      'Contents',
      'Frameworks',
      'Electron Framework.framework',
      'Versions',
    )
    await mkdir(path.join(versionsDir, 'A'), { recursive: true })
    await mkdir(path.join(versionsDir, 'B'), { recursive: true })
    // Stale A has dangerous RunAsNode enabled; active B (pointed to by Current) is hardened.
    await writeFile(
      path.join(versionsDir, 'A', 'Electron Framework'),
      buildFuseBinary({ runAsNode: ENABLE }),
    )
    await writeFile(path.join(versionsDir, 'B', 'Electron Framework'), buildFuseBinary())
    await symlink('B', path.join(versionsDir, 'Current'))

    const result = await checkSecurityPosture(app)
    expect(result.status).toBe('pass')
  })

  it('treats removed dangerous fuses as safe', () => {
    const result = evaluateElectronFusePosture({
      version: '1',
      run_as_node: 'removed',
      enable_cookie_encryption: 'enabled',
      enable_node_options_environment_variable: 'removed',
      enable_node_cli_inspect_arguments: 'removed',
      enable_embedded_asar_integrity_validation: 'enabled',
      only_load_app_from_asar: 'enabled',
      load_browser_process_specific_v8_snapshot: 'disabled',
      grant_file_protocol_extra_privileges: 'removed',
    })
    expect(result.status).toBe('pass')
    expect(result.evidence).toContain('RunAsNode=removed')
  })

  it('reports unknown when the artifact has no Electron fuse sentinel', async () => {
    const app = await makeMacAppWithFuses(null)
    const plainExe = await makeBinaryFile('Installer.exe', Buffer.from('not an electron binary'))
    expect((await checkSecurityPosture(app)).status).toBe('unknown')
    expect((await checkSecurityPosture(plainExe)).status).toBe('unknown')
  })

  it('reports unknown for installer and archive formats without scanning embedded bytes', async () => {
    for (const filename of [
      'Demo.msi',
      'Demo.AppImage',
      'Demo.dmg',
      'Demo.pkg',
      'Demo.zip',
      'Demo.deb',
      'Demo.msix',
    ]) {
      const archive = await makeBinaryFile(filename, buildFuseBinary({ runAsNode: REMOVED }))
      expect((await checkSecurityPosture(archive)).status).toBe('unknown')
    }
  })
})

describe('webPreferences evaluation helpers', () => {
  const secureEntry = {
    web_contents_id: 1,
    window_id: 1,
    type: 'window',
    title: 'Main Window',
    url: 'file:///app/index.html',
    available: true,
    web_preferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  }

  it('passes when all windows have hardened webPreferences', () => {
    const raw: RawWebPreferencesInspection = {
      ok: true,
      skipped_devtools: 1,
      entries: [secureEntry],
    }
    const evaluated = evaluateWebPreferencesInspection(raw)
    expect(evaluated.passed).toBe(true)
    expect(evaluated.checked_count).toBe(1)
    expect(evaluated.insecure_count).toBe(0)
    expect(evaluated.skipped_devtools).toBe(1)
    expect(evaluated.findings).toEqual([])
  })

  it('flags nodeIntegration, contextIsolation, sandbox, and webSecurity violations', () => {
    const raw: RawWebPreferencesInspection = {
      ok: true,
      entries: [
        {
          ...secureEntry,
          web_preferences: {
            nodeIntegration: true,
            contextIsolation: false,
            sandbox: false,
            webSecurity: false,
          },
        },
      ],
    }
    const evaluated = evaluateWebPreferencesInspection(raw)
    expect(evaluated.passed).toBe(false)
    expect(evaluated.insecure_count).toBe(1)
    expect(evaluated.findings.map((finding) => finding.setting)).toEqual([
      'nodeIntegration',
      'contextIsolation',
      'sandbox',
      'webSecurity',
    ])
    expect(evaluated.recommendations).toHaveLength(4)
  })

  it('honors allowWebSecurityFalse and excludeWindowIds', () => {
    const raw: RawWebPreferencesInspection = {
      ok: true,
      entries: [
        {
          ...secureEntry,
          web_contents_id: 1,
          window_id: 1,
          web_preferences: { ...secureEntry.web_preferences, webSecurity: false },
        },
        {
          ...secureEntry,
          web_contents_id: 2,
          window_id: 2,
          web_preferences: { ...secureEntry.web_preferences, nodeIntegration: true },
        },
      ],
    }
    const evaluated = evaluateWebPreferencesInspection(raw, {
      allowWebSecurityFalse: true,
      excludeWindowIds: [2],
    })
    expect(evaluated.passed).toBe(true)
    expect(evaluated.checked_count).toBe(1)
    expect(evaluated.excluded_count).toBe(1)
  })

  it('fails closed when getLastWebPreferences was unavailable', () => {
    const raw: RawWebPreferencesInspection = {
      ok: true,
      entries: [
        {
          ...secureEntry,
          available: false,
          web_preferences: {
            nodeIntegration: null,
            contextIsolation: null,
            sandbox: null,
            webSecurity: null,
          },
        },
      ],
    }
    const evaluated = evaluateWebPreferencesInspection(raw)
    expect(evaluated.passed).toBe(false)
    expect(evaluated.findings[0]?.setting).toBe('webPreferences')
  })

  it('fails closed on ok: false, empty entries, and null webPreferences keys', () => {
    const failedRaw = evaluateWebPreferencesInspection({ ok: false, error: 'unavailable' })
    expect(failedRaw.passed).toBe(false)
    expect(failedRaw.checked_count).toBe(0)
    expect(failedRaw.recommendations[0]).toContain('unavailable')

    const emptyRaw = evaluateWebPreferencesInspection({ ok: true, entries: [] })
    expect(emptyRaw.passed).toBe(false)
    expect(emptyRaw.checked_count).toBe(0)

    const nullKeys = evaluateWebPreferencesInspection({
      ok: true,
      entries: [
        {
          ...secureEntry,
          web_preferences: {
            nodeIntegration: null,
            contextIsolation: null,
            sandbox: null,
            webSecurity: null,
          },
        },
      ],
    })
    expect(nullKeys.passed).toBe(false)
    expect(nullKeys.findings.map((finding) => finding.setting)).toEqual([
      'nodeIntegration',
      'contextIsolation',
      'sandbox',
      'webSecurity',
    ])
    expect(nullKeys.findings.every((finding) => finding.actual === null)).toBe(true)
  })

  it('parses valid raw payloads and rejects malformed ones', () => {
    expect(
      parseRawWebPreferencesInspection({
        ok: true,
        skipped_devtools: 0,
        entries: [secureEntry],
      }),
    ).toMatchObject({ ok: true, skipped_devtools: 0, entries: [secureEntry] })
    expect(parseRawWebPreferencesInspection({ ok: false, error: 'boom' })).toEqual({
      ok: false,
      error: 'boom',
    })
    expect(parseRawWebPreferencesInspection(null)).toBeUndefined()
    expect(parseRawWebPreferencesInspection({ ok: true, entries: 'bad' })).toBeUndefined()
    expect(parseRawWebPreferencesInspection({ ok: true, entries: [{}] })).toBeUndefined()
    // Reject non-finite, negative, or fractional ids and malformed preference types.
    expect(
      parseRawWebPreferencesInspection({
        ok: true,
        skipped_devtools: -1,
        entries: [],
      }),
    ).toBeUndefined()
    expect(
      parseRawWebPreferencesInspection({
        ok: true,
        entries: [{ ...secureEntry, web_contents_id: Number.NaN }],
      }),
    ).toBeUndefined()
    expect(
      parseRawWebPreferencesInspection({
        ok: true,
        entries: [{ ...secureEntry, window_id: 'bad' }],
      }),
    ).toBeUndefined()
    expect(
      parseRawWebPreferencesInspection({
        ok: true,
        entries: [
          {
            ...secureEntry,
            web_preferences: { ...secureEntry.web_preferences, nodeIntegration: 'true' },
          },
        ],
      }),
    ).toBeUndefined()
    // Normalize web_preferences to null when available is false and clip oversized error strings.
    const unavailable = parseRawWebPreferencesInspection({
      ok: true,
      entries: [{ ...secureEntry, available: false }],
    })
    expect(unavailable).toMatchObject({
      ok: true,
      entries: [
        {
          available: false,
          web_preferences: {
            nodeIntegration: null,
            contextIsolation: null,
            sandbox: null,
            webSecurity: null,
          },
        },
      ],
    })
    const clippedError = parseRawWebPreferencesInspection({ ok: false, error: 'x'.repeat(1000) })
    expect(clippedError && !clippedError.ok ? clippedError.error?.length : 0).toBeLessThanOrEqual(
      501,
    )
  })

  it('sanitizes credentials/DATA URLs, maps child views, skips unloaded DevTools and destroyed contents in INSPECT_WEBPREFERENCES_BODY', () => {
    const runBody = new Function('electronApp', INSPECT_WEBPREFERENCES_BODY) as (
      electronApp: unknown,
    ) => unknown

    const mainPrefs = {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    }
    const devToolsWc = {
      id: 10,
      isDestroyed: () => false,
      getType: () => 'window',
      getURL: () => '',
      getTitle: () => 'DevTools',
      getLastWebPreferences: () => null,
    }
    const mainWc = {
      id: 1,
      isDestroyed: () => false,
      getType: () => 'window',
      getURL: () => 'https://alice:s3cr3t@app.example/dashboard?token=abc#sec',
      getTitle: () => 'Main',
      devToolsWebContents: devToolsWc,
      getLastWebPreferences: () => mainPrefs,
    }
    const childViewWc = {
      id: 2,
      isDestroyed: () => false,
      getType: () => 'webview',
      getURL: () => 'DATA:text/html;base64,PHNjcmlwdD5zZWNyZXQ8L3NjcmlwdD4=',
      getTitle: () => 'Embedded View',
      hostWebContents: mainWc,
      getLastWebPreferences: () => mainPrefs,
    }
    let closingDestroyed = false
    const closingWc = {
      id: 3,
      isDestroyed: () => closingDestroyed,
      getType: () => 'window',
      getURL: () => 'file:///app/splash.html',
      getTitle: () => 'Splash',
      getLastWebPreferences: () => {
        closingDestroyed = true
        throw new Error('Object has been destroyed')
      },
    }
    const arrayPrefsWc = {
      id: 4,
      isDestroyed: () => false,
      getType: () => 'window',
      getURL: () => 'file:///app/weird.html',
      getTitle: () => 'Array Prefs',
      getLastWebPreferences: () => [],
    }
    const win = {
      id: 7,
      isDestroyed: () => false,
      getTitle: () => 'App Window',
      webContents: mainWc,
    }

    const raw = runBody({
      BrowserWindow: {
        getAllWindows: () => [win],
        fromWebContents: (wc: unknown) => (wc === mainWc ? win : null),
      },
      webContents: {
        getAllWebContents: () => [mainWc, devToolsWc, childViewWc, closingWc, arrayPrefsWc],
      },
    })
    const parsed = parseRawWebPreferencesInspection(raw)
    expect(parsed).toBeDefined()
    expect(parsed?.ok).toBe(true)
    if (!parsed || !parsed.ok) throw new Error('expected ok inspection')

    // Unloaded DevTools skipped; mid-inspection destroyed window skipped cleanly.
    expect(parsed.skipped_devtools).toBe(1)
    expect(parsed.entries.map((entry) => entry.web_contents_id)).toEqual([1, 2, 4])
    // Credentials, query, and hash stripped from URL.
    expect(parsed.entries[0]?.url).toBe('https://app.example/dashboard')
    // Child webview inherits parent window_id and uppercase DATA: URL is truncated.
    expect(parsed.entries[1]?.window_id).toBe(7)
    expect(parsed.entries[1]?.url).toBe('DATA:text/html;base64,...')
    // Array returned by getLastWebPreferences is treated as unavailable.
    expect(parsed.entries[2]?.available).toBe(false)
    // Excluding window 7 excludes both mainWc (id 1) and its child webview (id 2).
    const evaluated = evaluateWebPreferencesInspection(parsed, { excludeWindowIds: [7] })
    expect(evaluated.excluded_count).toBe(2)
    expect(evaluated.checked_count).toBe(1)
  })
})
