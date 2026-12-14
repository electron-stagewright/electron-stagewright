/**
 * Unit tests for Electron fuse security-posture checks and live webPreferences evaluation.
 *
 * Uses synthetic binary fixtures containing the official `@electron/fuses` V1 sentinel so every
 * fuse rule is exercised through the real binary reader on any OS without needing a full Electron
 * bundle.
 */

import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { checkSecurityPosture, evaluateElectronFusePosture } from '../src/checks-security.js'
import {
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

  it('fails when EnableNodeCliInspectArguments is enabled', async () => {
    const exe = await makeBinaryFile('Demo.exe', buildFuseBinary({ nodeCliInspect: ENABLE }))
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('EnableNodeCliInspectArguments')
    expect(
      result.next_actions?.some((action) => action.includes('EnableNodeCliInspectArguments')),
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

  it('notes absent fuses when inspecting a shorter older V1 fuse wire', async () => {
    const exe = await makeBinaryFile('Demo.exe', buildFuseBinary({ length: 4 }))
    const result = await checkSecurityPosture(exe)
    expect(result.status).toBe('pass')
    expect(result.detail).toContain('not present in this Electron fuse wire')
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

  it('reports unknown for .msi and .AppImage installer/archive formats', async () => {
    const msi = await makeBinaryFile('Demo.msi', buildFuseBinary({ runAsNode: REMOVED }))
    const appImage = await makeBinaryFile('Demo.AppImage', buildFuseBinary({ runAsNode: REMOVED }))
    expect((await checkSecurityPosture(msi)).status).toBe('unknown')
    expect((await checkSecurityPosture(appImage)).status).toBe('unknown')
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
  })
})
