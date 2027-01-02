/**
 * Auto-detect an Electron app's main-process entry point inside an operator-configured
 * `--app-root`, shared by `electron_launch({})` and `electron-stagewright init`.
 *
 * Every candidate is verified to be an existing regular JS file that canonically resolves
 * inside `appRoot` (blocking `..` traversal and symlink escapes).
 *
 * @module
 */

import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { isWithinRoot } from '../tools/app-root.js'
import { rethrowNodePermissionDenied } from './node-permission.js'

export type DetectedAppEntrySource =
  | 'package.json:main'
  | 'electron-forge-vite'
  | 'electron-vite'
  | 'vite-plugin-electron'
  | 'dist'

export interface DetectedAppEntry {
  readonly main: string
  readonly source: DetectedAppEntrySource
}

export interface AppEntryDetectionResult {
  readonly entry?: DetectedAppEntry
  readonly probed: readonly string[]
}

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024
const RUNNABLE_JS_EXTENSIONS = new Set(['.js', '.cjs', '.mjs'])

const FALLBACK_CANDIDATES: ReadonlyArray<{
  readonly relPath: string
  readonly source: Exclude<DetectedAppEntrySource, 'package.json:main'>
}> = [
  { relPath: '.vite/build/main.js', source: 'electron-forge-vite' },
  { relPath: 'out/main/index.js', source: 'electron-vite' },
  { relPath: 'dist-electron/main.js', source: 'vite-plugin-electron' },
  { relPath: 'dist/main.js', source: 'dist' },
]

function isConfinedRegularFile(appRoot: string, candidate: string): boolean {
  if (candidate.includes('\0')) return false
  if (!isWithinRoot(appRoot, candidate)) return false
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

function resolvePackageMainCandidates(appRoot: string, rawMain: string): readonly string[] {
  const trimmed = rawMain.trim()
  if (trimmed === '' || trimmed.includes('\0')) return []
  const resolved = path.resolve(appRoot, trimmed)
  const ext = path.extname(resolved).toLowerCase()
  if (ext !== '') {
    // Skip non-JS source entries (e.g. .ts/.tsx) so detection falls through to built JS output.
    return RUNNABLE_JS_EXTENSIONS.has(ext) ? [resolved] : []
  }
  return [`${resolved}.js`, `${resolved}.cjs`, `${resolved}.mjs`, path.join(resolved, 'index.js')]
}

/**
 * Inspect `appRoot` for a runnable Electron main entry in deterministic priority order:
 * 1. `package.json` `main` (runnable JS only)
 * 2. `.vite/build/main.js` (Electron Forge + Vite)
 * 3. `out/main/index.js` (electron-vite)
 * 4. `dist-electron/main.js` (vite-plugin-electron)
 * 5. `dist/main.js` (plain TypeScript build)
 */
export function detectAppEntry(appRoot: string): AppEntryDetectionResult {
  const probed: string[] = []
  const resolvedRoot = path.resolve(appRoot)
  try {
    statSync(resolvedRoot)
  } catch (err) {
    // Without a grant every probe below would read as "no entry".
    rethrowNodePermissionDenied(err)
  }

  const pkgPath = path.join(resolvedRoot, 'package.json')
  if (isConfinedRegularFile(resolvedRoot, pkgPath)) {
    try {
      if (statSync(pkgPath).size <= MAX_PACKAGE_JSON_BYTES) {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
          readonly main?: unknown
        } | null
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.main === 'string') {
          const candidates = resolvePackageMainCandidates(resolvedRoot, parsed.main)
          for (const candidate of candidates) {
            probed.push(candidate)
            if (isConfinedRegularFile(resolvedRoot, candidate)) {
              return { entry: { main: candidate, source: 'package.json:main' }, probed }
            }
          }
        }
      }
    } catch {
      // Malformed package.json falls through to standard build output probes.
    }
  }

  for (const { relPath, source } of FALLBACK_CANDIDATES) {
    const candidate = path.join(resolvedRoot, relPath)
    probed.push(candidate)
    if (isConfinedRegularFile(resolvedRoot, candidate)) {
      return { entry: { main: candidate, source }, probed }
    }
  }

  return { probed }
}
