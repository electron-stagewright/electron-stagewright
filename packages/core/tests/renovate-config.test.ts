/**
 * Offline validation for `renovate.json`: ensures Renovate tracks the default
 * Playwright and Electron pins in `packages/core/src/init.ts`, groups them with
 * their npm package updates, bumps caret ranges without touching peer floors,
 * and keeps major updates gated on the Dependency Dashboard.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vite-plus/test'

import { DEFAULT_ELECTRON_PIN, DEFAULT_PLAYWRIGHT_PIN } from '../src/init.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
const INIT_REL_PATH = 'packages/core/src/init.ts'

interface RenovateCustomManager {
  readonly customType?: string
  readonly managerFilePatterns?: readonly string[]
  readonly matchStrings?: readonly string[]
  readonly depNameTemplate?: string
  readonly datasourceTemplate?: string
  readonly versioningTemplate?: string
}

interface RenovatePackageRule {
  readonly description?: string
  readonly matchManagers?: readonly string[]
  readonly matchDepTypes?: readonly string[]
  readonly matchPackageNames?: readonly string[]
  readonly matchUpdateTypes?: readonly string[]
  readonly dependencyDashboardApproval?: boolean
  readonly groupName?: string
  readonly groupSlug?: string
  readonly rangeStrategy?: string
}

interface RenovateConfig {
  readonly customManagers?: readonly RenovateCustomManager[]
  readonly packageRules?: readonly RenovatePackageRule[]
}

function toLf(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function parseRenovateRegex(pattern: string): RegExp {
  const match = /^\/(.+)\/([a-z]*)$/.exec(pattern)
  if (match?.[1] === undefined) {
    throw new Error(`Expected slash-delimited Renovate regex pattern, got: ${pattern}`)
  }
  return new RegExp(match[1], match[2] ?? '')
}

async function readRenovateConfig(): Promise<RenovateConfig> {
  return JSON.parse(await readFile(path.join(REPO_ROOT, 'renovate.json'), 'utf8')) as RenovateConfig
}

describe('renovate.json', () => {
  it('tracks DEFAULT_PLAYWRIGHT_PIN and DEFAULT_ELECTRON_PIN in packages/core/src/init.ts', async () => {
    const config = await readRenovateConfig()
    const initSource = toLf(await readFile(path.join(REPO_ROOT, INIT_REL_PATH), 'utf8'))
    const managers = config.customManagers ?? []

    for (const [depName, expectedPin] of [
      ['playwright', DEFAULT_PLAYWRIGHT_PIN],
      ['electron', DEFAULT_ELECTRON_PIN],
    ] as const) {
      const manager = managers.find(
        (entry) => entry.customType === 'regex' && entry.depNameTemplate === depName,
      )
      expect(manager, `missing custom regex manager for ${depName}`).toBeDefined()
      expect(manager?.datasourceTemplate).toBe('npm')
      expect(manager?.versioningTemplate).toBe('npm')

      const filePatterns = (manager?.managerFilePatterns ?? []).map(parseRenovateRegex)
      expect(filePatterns.length).toBeGreaterThan(0)
      expect(filePatterns.some((pattern) => pattern.test(INIT_REL_PATH))).toBe(true)
      expect(filePatterns.some((pattern) => pattern.test(`other/${INIT_REL_PATH}`))).toBe(false)
      expect(filePatterns.some((pattern) => pattern.test(`${INIT_REL_PATH}.bak`))).toBe(false)

      const matchStrings = manager?.matchStrings ?? []
      expect(matchStrings.length).toBeGreaterThan(0)
      const extracted = matchStrings.flatMap((raw) =>
        Array.from(initSource.matchAll(new RegExp(raw, 'g')), (m) => m.groups?.['currentValue']),
      )
      expect(extracted).toEqual([expectedPin])
    }
  })

  it('groups non-major Electron and Playwright updates with init.ts after npm-non-major', async () => {
    const config = await readRenovateConfig()
    const rules = config.packageRules ?? []

    const npmNonMajorIndex = rules.findIndex((rule) => rule.groupSlug === 'npm-non-major')
    expect(npmNonMajorIndex).toBeGreaterThanOrEqual(0)

    for (const expected of [
      { pkg: 'electron', groupName: 'Electron runtime', groupSlug: 'electron-non-major' },
      { pkg: 'playwright', groupName: 'Playwright driver', groupSlug: 'playwright-non-major' },
    ] as const) {
      const ruleIndex = rules.findIndex((rule) => rule.groupSlug === expected.groupSlug)
      expect(ruleIndex, `missing ${expected.groupSlug} packageRule`).toBeGreaterThan(
        npmNonMajorIndex,
      )
      const rule = rules[ruleIndex]
      expect(rule?.groupName).toBe(expected.groupName)
      expect(rule?.matchPackageNames).toEqual([expected.pkg])
      expect(rule?.matchManagers).toEqual(expect.arrayContaining(['npm', 'custom.regex']))
      expect(rule?.matchUpdateTypes).toEqual(
        expect.arrayContaining(['minor', 'patch', 'pin', 'digest']),
      )
      expect(rule?.matchUpdateTypes).not.toContain('major')
    }
  })

  it('bumps npm ranges for Electron and Playwright without touching peerDependencies', async () => {
    const config = await readRenovateConfig()
    const rules = config.packageRules ?? []

    const bumpRule = rules.find(
      (rule) =>
        rule.rangeStrategy === 'bump' &&
        rule.matchManagers?.includes('npm') === true &&
        rule.matchPackageNames?.includes('electron') === true &&
        rule.matchPackageNames?.includes('playwright') === true,
    )
    expect(bumpRule).toBeDefined()
    expect(bumpRule?.matchDepTypes).toEqual(
      expect.arrayContaining(['dependencies', 'devDependencies']),
    )
    expect(bumpRule?.matchDepTypes).not.toContain('peerDependencies')
  })

  it('keeps major updates gated on Dependency Dashboard and spans both managers', async () => {
    const config = await readRenovateConfig()
    const rules = config.packageRules ?? []

    const majorGate = rules.find(
      (rule) =>
        rule.matchUpdateTypes?.includes('major') === true &&
        rule.dependencyDashboardApproval === true,
    )
    expect(majorGate).toBeDefined()

    for (const slug of ['electron-major', 'playwright-major'] as const) {
      const majorRule = rules.find((rule) => rule.groupSlug === slug)
      expect(majorRule, `missing ${slug} packageRule`).toBeDefined()
      expect(majorRule?.matchUpdateTypes).toEqual(['major'])
      // Omitting matchManagers ensures approved majors update package.json and init.ts together.
      expect(majorRule?.matchManagers).toBeUndefined()
    }
  })
})
