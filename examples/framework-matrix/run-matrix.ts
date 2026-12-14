/**
 * Runner for the cross-framework robustness matrix. Runs the shared scenario against
 * every framework fixture in order, prints a summary table, and exits non-zero if ANY
 * fixture fails — so one broken framework fails the command without hiding the rest.
 *
 * Run (after `pnpm install` + `pnpm build` at the repo root):
 *   pnpm matrix
 * or, scoped:
 *   pnpm --filter @electron-stagewright/framework-matrix matrix
 *
 * The `matrix` script builds the bundled fixtures (e.g. React) first, then runs this.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { type FrameworkFixture, runFixture } from './harness.js'

import { qualifyMatrix, writeMatrixReport } from './matrix.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

const REPORT_PATH =
  process.env['STAGEWRIGHT_MATRIX_REPORT'] ??
  path.join(HERE, '../../output/framework-matrix/results.json')

/** Resolve the evidence SHA without letting a missing git checkout bypass the crash report. */
function resolveSourceSha(): string {
  const fromEnvironment = process.env['GITHUB_SHA']
  if (fromEnvironment) return fromEnvironment
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: HERE, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

const SOURCE_SHA = resolveSourceSha()

/** The fixtures in the matrix. Add a row + a `fixtures/<name>/` directory to extend it. */
const FIXTURES: ReadonlyArray<FrameworkFixture> = [
  {
    name: 'vanilla',
    main: path.join(HERE, 'fixtures/vanilla/main.js'),
    notes: 'baseline — direct DOM, no framework or build step',
  },
  {
    name: 'react',
    main: path.join(HERE, 'fixtures/react/main.js'),
    notes: 'controlled input + synthetic events, Rolldown JSX bundle',
  },
  {
    name: 'vue',
    main: path.join(HERE, 'fixtures/vue/main.js'),
    notes: 'v-model controlled input + reactivity, Rolldown SFC bundle',
  },
  {
    name: 'angular',
    main: path.join(HERE, 'fixtures/angular/main.js'),
    notes: 'standalone component + zone.js change detection, Rolldown JIT bundle',
  },
]

/** Print one line to stderr (stdout is reserved; nothing prints there). */
function log(line: string): void {
  process.stderr.write(`${line}\n`)
}

async function main(): Promise<void> {
  log(`Running the framework matrix (${FIXTURES.length} fixtures)...`)
  const results = await qualifyMatrix(FIXTURES, async (fixture) => {
    log(`\n• ${fixture.name} — ${fixture.notes}`)
    return runFixture(fixture)
  })
  await writeMatrixReport(REPORT_PATH, results, SOURCE_SHA)

  // Summary table.
  log('\nFramework matrix results')
  log('────────────────────────')
  for (const r of results) {
    const verdict = r.ok ? 'PASS' : 'FAIL'
    const tail = r.error ? ` — ${r.error}` : ''
    log(`  ${verdict}  ${r.name.padEnd(10)} ${String(r.roundTrips).padStart(2)} round-trips${tail}`)
  }

  const failed = results.filter((r) => !r.ok)
  if (failed.length > 0) {
    log(`\n${failed.length} of ${results.length} fixtures FAILED.`)
    process.exitCode = 1
  } else {
    log(`\nAll ${results.length} fixtures passed.`)
  }
}

main().catch(async (err: unknown) => {
  const message = err instanceof Error ? err.message : String(err)
  log(`Matrix runner crashed: ${message}`)
  process.exitCode = 1
  try {
    await writeMatrixReport(REPORT_PATH, [], SOURCE_SHA, message)
  } catch (reportError: unknown) {
    log(
      `Could not write the matrix report: ${reportError instanceof Error ? reportError.message : String(reportError)}`,
    )
  }
})
