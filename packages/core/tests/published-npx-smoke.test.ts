/**
 * Unit-test the published npx smoke's assertion contract.
 *
 * The smoke previously had no executable coverage and only ran on a published release, so its first
 * real run was against a live release. These tests pin what it owns: the documented install-electron
 * then doctor sequence, exactly one valid doctor JSON document on stdout, the required checks, and a
 * diagnosable failure message.
 */

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const SMOKE = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'published-npx-smoke.mjs')).href

const { assertDoctorReport, npxArguments, writeProjectFixture } = (await import(SMOKE)) as {
  assertDoctorReport: (outcome: { stdout: string; stderr: string; code: number }) => {
    readonly ok: boolean
    readonly checks: readonly { readonly id: string; readonly status: string }[]
  }
  npxArguments: (packages: readonly string[], command: readonly string[]) => string[]
  writeProjectFixture: (directory: string, packages: readonly string[]) => Promise<string[]>
}

function report(overrides: readonly { id: string; status: string }[] = []): string {
  const checks = [
    { id: 'node', status: 'pass', message: 'node' },
    { id: 'playwright', status: 'pass', message: 'playwright' },
    { id: 'electron', status: 'pass', message: 'electron' },
    { id: 'eval_policy', status: 'pass', message: 'eval' },
  ].map((check) => overrides.find((override) => override.id === check.id) ?? check)
  return JSON.stringify({ ok: checks.every((c) => c.status !== 'fail'), checks })
}

function outcome(
  stdout: string,
  code = 0,
  stderr = '',
): { stdout: string; stderr: string; code: number } {
  return { stdout, stderr, code }
}

describe('published npx smoke assertions', () => {
  it('accepts a clean report', () => {
    expect(assertDoctorReport(outcome(report())).ok).toBe(true)
  })

  it('rejects a report whose electron check failed, since install-electron ran first', () => {
    const stdout = report([{ id: 'electron', status: 'fail' }])

    expect(() => assertDoctorReport(outcome(stdout, 1))).toThrow(/did not pass the electron check/)
  })

  it('runs install-electron and doctor with the same package list', () => {
    const packages = ['@electron-stagewright/core@1.0.0', 'playwright@1.0.0', 'electron@1.0.0']
    const install = npxArguments(packages, ['install-electron'])
    const doctor = npxArguments(packages, ['electron-stagewright', 'doctor', '--json'])

    expect(install.at(-1)).toBe('install-electron')
    expect(install.slice(0, -1)).toEqual(doctor.slice(0, -3))
  })

  it('points npx at the home directory so a project copy of a peer is not reused', () => {
    expect(npxArguments(['playwright@1.0.0'], ['install-electron']).slice(0, 3)).toEqual([
      '-y',
      '--prefix',
      '~/',
    ])
  })

  it('runs from a project that already has the pinned launch peers', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'stagewright-npx-fixture-'))
    try {
      const peers = await writeProjectFixture(directory, [
        '@electron-stagewright/core@1.0.0',
        'playwright@1.2.3',
        'electron@4.5.6',
      ])
      const manifest = JSON.parse(
        await readFile(path.join(directory, 'node_modules', 'playwright', 'package.json'), 'utf8'),
      ) as unknown

      expect(peers).toEqual(['playwright', 'electron'])
      expect(manifest).toEqual({ name: 'playwright', version: '1.2.3' })
      expect((await readdir(path.join(directory, 'node_modules'))).sort()).toEqual([
        'electron',
        'playwright',
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects stdout polluted by an installer, which would break an MCP host', () => {
    const polluted = `Downloading electron@42.3.0: 42%\n${report()}`

    expect(() => assertDoctorReport(outcome(polluted))).toThrow(
      /did not emit a single doctor JSON document/,
    )
  })

  it('rejects a report whose own dependency checks failed', () => {
    const stdout = report([{ id: 'playwright', status: 'fail' }])

    expect(() => assertDoctorReport(outcome(stdout, 1))).toThrow(
      /did not pass the playwright check/,
    )
  })

  it('surfaces stdout and stderr so a failure is diagnosable', () => {
    expect(() => assertDoctorReport(outcome('', 1, 'npm error code E404'))).toThrow(/E404|stderr/)
  })

  it('rejects output that parses but carries no checks', () => {
    expect(() => assertDoctorReport(outcome(JSON.stringify({ ok: true })))).toThrow(
      /not a report with checks/,
    )
  })
})
