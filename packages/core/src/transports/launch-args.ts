/**
 * Shared launch-time security policy for agent-supplied environment variables and
 * CLI switches. Enforced at the `electron_launch` tool boundary and re-asserted
 * inside the Playwright and CDP launch transports for defense in depth.
 *
 * @module
 */

/**
 * Env keys that reprogram module loading, TLS trust, or native libraries — turning an app
 * launch into arbitrary host code execution or credential exfiltration outside the app.
 */
export const DENIED_ENV_KEYS: ReadonlySet<string> = new Set([
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'ELECTRON_LOG_FILE',
  'SSLKEYLOGFILE',
])

const DENIED_ENV_PREFIXES: readonly string[] = [
  'NODE_',
  'LD_',
  'DYLD_',
  'GTK_',
  'GIO_',
  'GDK_',
  'LIBGL_',
  '__EGL_',
  'VK_',
]

/** Benign Node env keys apps routinely pass when launching in test/dev/prod modes. */
const ALLOWED_NODE_ENV_KEYS: ReadonlySet<string> = new Set(['NODE_ENV'])

/** Whether an agent-supplied env key reprograms the loader/runtime and must be refused. */
export function isDeniedEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (ALLOWED_NODE_ENV_KEYS.has(upper)) return false
  if (DENIED_ENV_KEYS.has(upper)) return true
  return DENIED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
}

/** Return all denied env keys present in an agent-supplied `env` map. */
export function findDeniedEnvKeys(env: Readonly<Record<string, string>>): string[] {
  return Object.keys(env).filter(isDeniedEnvKey)
}

/**
 * Best-effort denylist of Chromium/Electron switches that hijack remote debugging, spawn
 * arbitrary host commands, disable process sandboxes, write arbitrary files, or tamper with
 * TLS/network routing. Compared lower-cased with underscores normalized to hyphens.
 */
const DENIED_LONG_FLAGS: ReadonlySet<string> = new Set([
  'remote-debugging-port',
  'remote-debugging-address',
  'remote-debugging-pipe',
  'remote-allow-origins',
  'inspect',
  'inspect-brk',
  'inspect-brk-node',
  'inspect-port',
  'inspect-wait',
  'inspect-publish-uid',
  'debug',
  'debug-brk',
  'renderer-cmd-prefix',
  'gpu-launcher',
  'utility-cmd-prefix',
  'browser-subprocess-path',
  'disable-web-security',
  'no-sandbox',
  'disable-gpu-sandbox',
  'single-process',
  'no-zygote',
  'disable-setuid-sandbox',
  'disable-seccomp-filter-sandbox',
  'disable-site-isolation-trials',
  'js-flags',
  'load-extension',
  'log-file',
  'log-net-log',
  'trace-startup-file',
  'ignore-certificate-errors',
  'proxy-server',
  'host-resolver-rules',
  'host-rules',
])

/**
 * Extract the normalized switch name (trimmed, lower-cased, `_` -> `-`) when `arg` has a
 * Chromium switch prefix (`--` or `-` everywhere, plus `/` on Windows).
 */
function longFlagName(arg: string, platform: NodeJS.Platform): string | undefined {
  const trimmed = arg.trim()
  let stripped: string | undefined
  if (trimmed.startsWith('--') && trimmed.length > 2) stripped = trimmed.slice(2)
  else if (trimmed.startsWith('-') && trimmed.length > 2) stripped = trimmed.slice(1)
  else if (platform === 'win32' && trimmed.startsWith('/') && trimmed.length > 2) {
    stripped = trimmed.slice(1)
  }
  if (stripped === undefined) return undefined
  const eq = stripped.indexOf('=')
  const raw = eq === -1 ? stripped : stripped.slice(0, eq)
  return raw.length > 1 ? raw.toLowerCase().replace(/_/g, '-') : undefined
}

/**
 * Return the original arguments that match the launch-switch denylist.
 * Stops scanning at `--` because Chromium and Node treat all following arguments as positional.
 */
export function findDeniedLaunchArgs(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const denied: string[] = []
  for (const arg of args) {
    const trimmed = arg.trim()
    if (trimmed === '--') break
    const name = longFlagName(trimmed, platform)
    if (name !== undefined && DENIED_LONG_FLAGS.has(name)) {
      denied.push(arg)
    }
  }
  return denied
}

/**
 * Extract every `--user-data-dir` value before `--`. Chromium only parses `--user-data-dir=<path>`
 * (not space-separated); a switch without `=` yields `''` so confinement rejects it cleanly.
 */
export function extractUserDataDirArgs(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const values: string[] = []
  for (const arg of args) {
    const trimmed = arg.trim()
    if (trimmed === '--') break
    const name = longFlagName(trimmed, platform)
    if (name !== 'user-data-dir') continue
    const eq = trimmed.indexOf('=')
    values.push(eq === -1 ? '' : trimmed.slice(eq + 1).trim())
  }
  return values
}

/**
 * Host environment variables that break or subvert launched Electron apps when inherited
 * from an Electron-based MCP host or parent Node process.
 */
const STRIPPED_INHERITED_APP_ENV_KEYS: ReadonlySet<string> = new Set([
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
])

function isStrippedInheritedAppEnvKey(key: string, platform: NodeJS.Platform): boolean {
  return STRIPPED_INHERITED_APP_ENV_KEYS.has(platform === 'win32' ? key.toUpperCase() : key)
}

/**
 * Whether `baseEnv` defines any inherited key that must be stripped before spawning an Electron
 * app (`ELECTRON_RUN_AS_NODE` or `NODE_OPTIONS`, matched case-insensitively on Windows).
 */
export function hasStrippedInheritedAppEnvKey(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string' && isStrippedInheritedAppEnvKey(key, platform)) return true
  }
  return false
}

/**
 * Copy string entries from `baseEnv` while stripping inherited `ELECTRON_RUN_AS_NODE` and
 * `NODE_OPTIONS` (case-insensitively on Windows), then overlay allowed `launchEnv` keys.
 */
export function sanitizeInheritedAppEnv(
  baseEnv: NodeJS.ProcessEnv,
  launchEnv?: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const entries = new Map<string, string>()
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string' && !isStrippedInheritedAppEnvKey(key, platform)) {
      entries.set(key, value)
    }
  }
  if (launchEnv !== undefined) {
    for (const [key, value] of Object.entries(launchEnv)) {
      if (typeof value === 'string' && !isDeniedEnvKey(key)) {
        entries.set(key, value)
      }
    }
  }
  return Object.fromEntries(entries)
}
