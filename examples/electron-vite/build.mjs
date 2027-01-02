// Build the electron-vite starter into the authentic `out/` layout without adding
// heavyweight electron-vite transitive dependencies to the workspace lockfile.
import { rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'vite-plus'
import { Rolldown } from 'vite-plus/pack'

const here = dirname(fileURLToPath(import.meta.url))

function parseOutRoot(argv) {
  let outRoot = here
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out-dir') {
      const next = argv[i + 1]
      if (next === undefined || next === '' || next.startsWith('-')) {
        throw new Error('Missing directory path after --out-dir')
      }
      outRoot = resolve(next)
      i += 1
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  return outRoot
}

async function main() {
  const outRoot = parseOutRoot(process.argv.slice(2))
  const outDir = join(outRoot, 'out')

  await rm(outDir, { recursive: true, force: true })

  // Relative base keeps asset paths valid when Electron loads index.html over file://.
  await build({
    configFile: false,
    root: join(here, 'src', 'renderer'),
    base: './',
    logLevel: 'silent',
    build: {
      outDir: join(outDir, 'renderer'),
      emptyOutDir: true,
    },
  })

  await Rolldown.build({
    input: join(here, 'src', 'main', 'index.js'),
    platform: 'node',
    external: ['electron'],
    output: {
      file: join(outDir, 'main', 'index.js'),
      format: 'es',
    },
  })

  // Sandboxed Electron preload scripts require CommonJS even when the package is type: module.
  await Rolldown.build({
    input: join(here, 'src', 'preload', 'index.js'),
    platform: 'node',
    external: ['electron'],
    output: {
      file: join(outDir, 'preload', 'index.cjs'),
      format: 'cjs',
    },
  })

  process.stderr.write(`Built electron-vite starter into ${outDir}\n`)
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exitCode = 1
})
