// Generate or verify MCP in-band resources, `.claude-plugin/plugin.json`, and `skills/*/SKILL.md`
// from tracked public guides, package metadata, `init.ts` pins, and the live tool manifest.
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkAgentArtifacts, writeAgentArtifacts } from './plugin-bundle.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')

if (process.argv.includes('--check')) {
  const result = await checkAgentArtifacts(REPO_ROOT)
  if (!result.ok) {
    for (const error of result.errors) {
      process.stderr.write(`${error}\n`)
    }
    process.exitCode = 1
  }
} else {
  await writeAgentArtifacts(REPO_ROOT)
}
