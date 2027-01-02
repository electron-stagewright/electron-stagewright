// Generate or verify MCP in-band resources, `.claude-plugin/plugin.json`,
// `.claude-plugin/marketplace.json`, and `skills/*/SKILL.md` from tracked public guides, package
// metadata, `init.ts` pins, and the live tool manifest.
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkAgentArtifacts, writeAgentArtifacts } from './plugin-bundle.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')

const cliArgs = process.argv.slice(2)

if (cliArgs.length === 0) {
  await writeAgentArtifacts(REPO_ROOT)
} else if (cliArgs.length === 1 && cliArgs[0] === '--check') {
  const result = await checkAgentArtifacts(REPO_ROOT)
  if (!result.ok) {
    for (const error of result.errors) {
      process.stderr.write(`${error}\n`)
    }
    process.exitCode = 1
  }
} else {
  process.stderr.write(
    `Unknown arguments: ${cliArgs.join(' ')}. Usage: build-agent-resources.mjs [--check]\n`,
  )
  process.exitCode = 1
}
