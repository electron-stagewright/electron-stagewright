import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vite-plus/test'

import { DEFAULT_ELECTRON_PIN, DEFAULT_PLAYWRIGHT_PIN } from '../src/init.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const FIELD_PREFIX = 'Source-resolved Electron:'

/** Windows checkouts may use CRLF; the field comparison is about content, not line endings. */
function toLf(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

async function readText(relative: string): Promise<string> {
  return toLf(await readFile(path.join(root, relative), 'utf8'))
}

function sourceTuple(rawLock: string): { electron: string; playwright: string } {
  const lock = toLf(rawLock)
  const importer = lock.match(/^  packages\/core:\n([\s\S]*?)(?=^ {0,2}\S|$(?![\s\S]))/m)?.[1]
  if (importer === undefined) throw new Error('Missing packages/core lock importer')
  const version = (name: string): string => {
    // Accept prerelease/build versions (e.g. 43.0.0-beta.2) and strip pnpm's peer suffix.
    const match = importer.match(
      new RegExp(
        `^      ${name}:\\n        specifier: [^\\n]+\\n        version: ([^\\s(]+)(?:\\([^\\n]*\\))?$`,
        'm',
      ),
    )
    if (match?.[1] === undefined) throw new Error(`Missing locked source version: ${name}`)
    return match[1]
  }
  return { electron: version('electron'), playwright: version('playwright') }
}

function assertDocumentSource(lock: string, rawGuide: string): void {
  const guide = toLf(rawGuide)
  const tuple = sourceTuple(lock)
  const field = `${FIELD_PREFIX} \`${tuple.electron}\`; Playwright: \`${tuple.playwright}\`.`
  const occurrences = guide.split(FIELD_PREFIX).length - 1
  if (occurrences !== 1 || !guide.includes(field))
    throw new Error(
      `Source-resolution field differs from frozen lockfile; expected exactly one line: ${field}`,
    )
}

function assertPinnedPlaywrightMatchesLock(lock: string, pin: string): void {
  const { playwright } = sourceTuple(lock)
  if (playwright !== pin) {
    throw new Error(
      `DEFAULT_PLAYWRIGHT_PIN (${pin}) differs from pnpm-lock.yaml packages/core playwright (${playwright}).`,
    )
  }
}

function assertPinnedElectronMatchesLock(lock: string, pin: string): void {
  const { electron } = sourceTuple(lock)
  if (electron !== pin) {
    throw new Error(
      `DEFAULT_ELECTRON_PIN (${pin}) differs from pnpm-lock.yaml packages/core electron (${electron}).`,
    )
  }
}

interface WorkspaceElectronSpec {
  readonly pkg: string
  readonly range: string
}

function assertWorkspaceElectronAligned(
  specs: readonly WorkspaceElectronSpec[],
  expectedRange: string,
): void {
  const drifted = specs.filter((spec) => spec.range !== expectedRange)
  if (drifted.length > 0) {
    const details = drifted.map((spec) => `${spec.pkg} (${spec.range})`).join(', ')
    throw new Error(
      `Workspace devDependencies.electron drifted from packages/core (${expectedRange}): ${details}`,
    )
  }
}

describe('source resolution is distinct from compatibility qualification', () => {
  let lock = ''
  let guide = ''

  beforeAll(async () => {
    ;[lock, guide] = await Promise.all([
      readText('pnpm-lock.yaml'),
      readText('docs/guides/compatibility.md'),
    ])
  })

  it('checks only the documented source field against the core lock importer', () => {
    const { electron, playwright } = sourceTuple(lock)
    expect(() => assertDocumentSource(lock, guide)).not.toThrow()
    expect(() =>
      assertDocumentSource(lock, guide.replace(FIELD_PREFIX, 'Hidden Electron:')),
    ).toThrow('differs')
    expect(() =>
      assertDocumentSource(lock, guide.replace(`Electron: \`${electron}\``, 'Electron: `0.0.0`')),
    ).toThrow('differs')
    expect(() =>
      assertDocumentSource(
        lock,
        guide.replace(`Playwright: \`${playwright}\``, 'Playwright: `0.0.0`'),
      ),
    ).toThrow('differs')
    expect(() =>
      assertDocumentSource(lock, `${guide}\n${FIELD_PREFIX} \`0.0.0\`; Playwright: \`0.0.0\`.\n`),
    ).toThrow('differs')
    expect(guide).toContain('Qualified compatibility evidence')
    expect(guide).toContain('qualification remains pending until')
    expect(guide).toContain('No successful unit result')
    expect(guide).toContain('not recorded in the previous guide')
  })

  it('reads CRLF checkouts the same as LF checkouts', () => {
    const crlfLock = lock.replace(/\n/g, '\r\n')
    const crlfGuide = guide.replace(/\n/g, '\r\n')
    expect(sourceTuple(crlfLock)).toEqual(sourceTuple(lock))
    expect(() => assertDocumentSource(crlfLock, crlfGuide)).not.toThrow()
  })

  it('reads prerelease versions and strips peer suffixes', () => {
    const synthetic = [
      'importers:',
      '',
      '  packages/core:',
      '    devDependencies:',
      '      electron:',
      '        specifier: ^43.0.0-beta.1',
      '        version: 43.0.0-beta.2',
      '      playwright:',
      '        specifier: ^1.64.0',
      '        version: 1.64.0(peer@1.0.0)',
      '',
      '  packages/demo:',
      '    dependencies:',
      '      electron:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      '',
    ].join('\n')
    expect(sourceTuple(synthetic)).toEqual({ electron: '43.0.0-beta.2', playwright: '1.64.0' })
  })

  it('stops at the next top-level section when packages/core is the last importer', () => {
    const synthetic = [
      'importers:',
      '',
      '  packages/core:',
      '    devDependencies:',
      '      electron:',
      '        specifier: ^42.0.0',
      '        version: 42.11.10',
      '',
      'decoy:',
      '      playwright:',
      '        specifier: ^1.0.0',
      '        version: 1.0.0',
      '',
    ].join('\n')
    expect(() => sourceTuple(synthetic)).toThrow('Missing locked source version: playwright')
  })

  it('keeps DEFAULT_PLAYWRIGHT_PIN aligned with the frozen lockfile version', () => {
    expect(() => assertPinnedPlaywrightMatchesLock(lock, DEFAULT_PLAYWRIGHT_PIN)).not.toThrow()
    expect(() => assertPinnedPlaywrightMatchesLock(lock, '1.63.0')).toThrow(
      'DEFAULT_PLAYWRIGHT_PIN',
    )
  })

  it('keeps DEFAULT_ELECTRON_PIN aligned with the frozen lockfile version', () => {
    expect(() => assertPinnedElectronMatchesLock(lock, DEFAULT_ELECTRON_PIN)).not.toThrow()
    expect(() => assertPinnedElectronMatchesLock(lock, '45.0.0')).toThrow('DEFAULT_ELECTRON_PIN')
  })

  it('keeps workspace devDependencies.electron ranges aligned with packages/core', async () => {
    const entries = await readdir(path.join(root, 'packages'), { withFileTypes: true })
    const specs: WorkspaceElectronSpec[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const rel = `packages/${entry.name}/package.json`
      let raw: string
      try {
        raw = await readText(rel)
      } catch {
        continue
      }
      const manifest = JSON.parse(raw) as {
        readonly devDependencies?: Record<string, string>
      }
      const range = manifest.devDependencies?.['electron']
      if (range !== undefined) {
        specs.push({ pkg: rel, range })
      }
    }

    const coreSpec = specs.find((spec) => spec.pkg === 'packages/core/package.json')
    expect(coreSpec?.range).toBeDefined()
    expect(specs.length).toBeGreaterThan(1)
    const coreRange = coreSpec?.range ?? ''
    expect(() => assertWorkspaceElectronAligned(specs, coreRange)).not.toThrow()
    expect(() =>
      assertWorkspaceElectronAligned(
        [...specs, { pkg: 'packages/example/package.json', range: '^45.0.0' }],
        coreRange,
      ),
    ).toThrow('packages/example/package.json (^45.0.0)')
  })

  it('refuses an absent importer instead of looking at unrelated package snapshots', () => {
    expect(() => sourceTuple('packages:\n  electron@42.11.10:\n  playwright@1.66.0:\n')).toThrow(
      'Missing packages/core',
    )
  })
})
