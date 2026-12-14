import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { FuseState, FuseV1Options, FuseVersion } from '@electron/fuses'
import { describe, expect, it } from 'vite-plus/test'

import {
  describeElectronFuses,
  describeElectronLaunchFuses,
  inspectElectronFuses,
  inspectElectronLaunchFuses,
} from '../src/runtime/electron-fuses.js'

const FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'

describe('describeElectronLaunchFuses', () => {
  it('marks a disabled Node CLI inspect fuse as launch-blocking', () => {
    const wire = {
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: FuseState.DISABLE,
      [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.DISABLE,
    }

    expect(describeElectronLaunchFuses(wire)).toEqual({
      version: '1',
      run_as_node: 'disabled',
      node_cli_inspect_arguments: 'disabled',
      blocks_playwright_launch: true,
    })
  })

  it('does not block solely because RunAsNode is disabled', () => {
    const wire = {
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: FuseState.DISABLE,
      [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.ENABLE,
    }

    expect(describeElectronLaunchFuses(wire)).toMatchObject({
      run_as_node: 'disabled',
      node_cli_inspect_arguments: 'enabled',
      blocks_playwright_launch: false,
    })
  })

  it('treats a removed inspect fuse as unavailable and missing values as unknown', () => {
    const wire = {
      version: FuseVersion.V1,
      [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.REMOVED,
    }

    expect(describeElectronLaunchFuses(wire)).toMatchObject({
      run_as_node: 'unknown',
      node_cli_inspect_arguments: 'removed',
      blocks_playwright_launch: true,
    })
  })

  it('reads a fuse wire from disk through the official Electron helper', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stagewright-fuses-'))
    const executablePath = path.join(dir, 'electron')
    try {
      await writeFile(
        executablePath,
        Buffer.concat([
          Buffer.from('binary-prefix'),
          Buffer.from(FUSE_SENTINEL),
          Buffer.from([1, 4]),
          Buffer.from([FuseState.ENABLE, FuseState.DISABLE, FuseState.DISABLE, FuseState.DISABLE]),
          Buffer.from('binary-suffix'),
        ]),
      )

      await expect(inspectElectronLaunchFuses(executablePath)).resolves.toMatchObject({
        run_as_node: 'enabled',
        node_cli_inspect_arguments: 'disabled',
        blocks_playwright_launch: true,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('describeElectronFuses & inspectElectronFuses', () => {
  it('maps all V1 fuses including optional WasmTrapHandlers', () => {
    const wire = {
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: FuseState.DISABLE,
      [FuseV1Options.EnableCookieEncryption]: FuseState.ENABLE,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: FuseState.DISABLE,
      [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.DISABLE,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: FuseState.ENABLE,
      [FuseV1Options.OnlyLoadAppFromAsar]: FuseState.ENABLE,
      [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: FuseState.DISABLE,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: FuseState.REMOVED,
      [FuseV1Options.WasmTrapHandlers]: FuseState.ENABLE,
    }

    expect(describeElectronFuses(wire)).toEqual({
      version: '1',
      run_as_node: 'disabled',
      enable_cookie_encryption: 'enabled',
      enable_node_options_environment_variable: 'disabled',
      enable_node_cli_inspect_arguments: 'disabled',
      enable_embedded_asar_integrity_validation: 'enabled',
      only_load_app_from_asar: 'enabled',
      load_browser_process_specific_v8_snapshot: 'disabled',
      grant_file_protocol_extra_privileges: 'removed',
      wasm_trap_handlers: 'enabled',
    })
  })

  it('marks omitted fuses on a shorter V1 wire as unknown and omits absent optional fuses', () => {
    const wire = {
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: FuseState.ENABLE,
      [FuseV1Options.EnableCookieEncryption]: FuseState.DISABLE,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: FuseState.ENABLE,
      [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.DISABLE,
    }

    expect(describeElectronFuses(wire)).toEqual({
      version: '1',
      run_as_node: 'enabled',
      enable_cookie_encryption: 'disabled',
      enable_node_options_environment_variable: 'enabled',
      enable_node_cli_inspect_arguments: 'disabled',
      enable_embedded_asar_integrity_validation: 'unknown',
      only_load_app_from_asar: 'unknown',
      load_browser_process_specific_v8_snapshot: 'unknown',
      grant_file_protocol_extra_privileges: 'unknown',
    })
  })

  it('returns undefined for an unknown fuse wire version', () => {
    const wire = { version: '2' as unknown as FuseVersion.V1 }
    expect(describeElectronFuses(wire)).toBeUndefined()
  })

  it('reads all 8 V1 fuses from a binary on disk', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stagewright-fuses-all-'))
    const executablePath = path.join(dir, 'electron')
    try {
      await writeFile(
        executablePath,
        Buffer.concat([
          Buffer.from('prefix'),
          Buffer.from(FUSE_SENTINEL),
          Buffer.from([1, 8]),
          Buffer.from([
            FuseState.DISABLE, // RunAsNode (0)
            FuseState.ENABLE, // EnableCookieEncryption (1)
            FuseState.DISABLE, // EnableNodeOptionsEnvironmentVariable (2)
            FuseState.DISABLE, // EnableNodeCliInspectArguments (3)
            FuseState.ENABLE, // EnableEmbeddedAsarIntegrityValidation (4)
            FuseState.ENABLE, // OnlyLoadAppFromAsar (5)
            FuseState.DISABLE, // LoadBrowserProcessSpecificV8Snapshot (6)
            FuseState.DISABLE, // GrantFileProtocolExtraPrivileges (7)
          ]),
          Buffer.from('suffix'),
        ]),
      )

      await expect(inspectElectronFuses(executablePath)).resolves.toEqual({
        version: '1',
        run_as_node: 'disabled',
        enable_cookie_encryption: 'enabled',
        enable_node_options_environment_variable: 'disabled',
        enable_node_cli_inspect_arguments: 'disabled',
        enable_embedded_asar_integrity_validation: 'enabled',
        only_load_app_from_asar: 'enabled',
        load_browser_process_specific_v8_snapshot: 'disabled',
        grant_file_protocol_extra_privileges: 'disabled',
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns undefined when the sentinel is missing or the file does not exist', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stagewright-fuses-none-'))
    const plainBinary = path.join(dir, 'plain')
    try {
      await writeFile(plainBinary, Buffer.from('not an electron binary'))
      await expect(inspectElectronFuses(plainBinary)).resolves.toBeUndefined()
      await expect(inspectElectronFuses(path.join(dir, 'missing'))).resolves.toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns undefined for directories and empty files without throwing', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'stagewright-fuses-nonfile-'))
    const subdir = path.join(dir, 'unpacked-dir')
    const emptyFile = path.join(dir, 'empty')
    try {
      await mkdir(subdir)
      await writeFile(emptyFile, Buffer.alloc(0))
      await expect(inspectElectronFuses(subdir)).resolves.toBeUndefined()
      await expect(inspectElectronFuses(emptyFile)).resolves.toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'does not permanently cache transient I/O errors such as EACCES',
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'stagewright-fuses-retry-'))
      const executablePath = path.join(dir, 'electron')
      try {
        await writeFile(
          executablePath,
          Buffer.concat([
            Buffer.from('prefix'),
            Buffer.from(FUSE_SENTINEL),
            Buffer.from([1, 4]),
            Buffer.from([
              FuseState.DISABLE,
              FuseState.ENABLE,
              FuseState.DISABLE,
              FuseState.DISABLE,
            ]),
            Buffer.from('suffix'),
          ]),
        )
        await chmod(executablePath, 0o000)
        await expect(inspectElectronFuses(executablePath)).resolves.toBeUndefined()

        await chmod(executablePath, 0o644)
        await expect(inspectElectronFuses(executablePath)).resolves.toMatchObject({
          version: '1',
          run_as_node: 'disabled',
          enable_cookie_encryption: 'enabled',
        })
      } finally {
        await chmod(executablePath, 0o644).catch(() => undefined)
        await rm(dir, { recursive: true, force: true })
      }
    },
  )
})
