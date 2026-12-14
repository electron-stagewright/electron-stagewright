// Bundle the renderer-injected snapshot walker into a single self-contained IIFE.
//
// The renderer cannot resolve ESM imports, so the walker plus its helpers
// (accname, fingerprint, state, roles, dom-utils) are bundled by Rolldown into
// one script. The snapshot tool reads dist/snapshot/injected-walker.js and
// injects it via session.evaluate('renderer', …). Run as part of `pnpm build`,
// after tsc has emitted the rest of dist.
import { Rolldown } from 'vite-plus/pack'

await Rolldown.build({
  input: 'src/snapshot/renderer-entry.ts',
  platform: 'browser',
  transform: { target: 'es2022' },
  output: {
    file: 'dist/snapshot/injected-walker.js',
    format: 'iife',
    name: '__stagewrightWalkerBundle',
    comments: false,
  },
})
