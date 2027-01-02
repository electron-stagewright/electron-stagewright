/**
 * Shared launch-time security policy for agent-supplied environment variables and
 * CLI switches. Enforced at the `electron_launch` tool boundary and re-asserted
 * inside the Playwright and CDP launch transports for defense in depth.
 *
 * @module
 */

/**
 * Env keys that reprogram module loading, TLS trust, native libraries, or the Chromium sandbox —
 * turning an app launch into arbitrary host code execution, sandbox bypass, or credential exfiltration.
 */
export const DENIED_ENV_KEYS: ReadonlySet<string> = new Set([
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'ELECTRON_LOG_FILE',
  'ELECTRON_DISABLE_SANDBOX',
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
  const eq = key.indexOf('=')
  const upper = (eq === -1 ? key : key.slice(0, eq)).toUpperCase()
  if (eq === -1 && ALLOWED_NODE_ENV_KEYS.has(upper)) return false
  if (DENIED_ENV_KEYS.has(upper)) return true
  return DENIED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
}

/** Return all denied env keys present in an agent-supplied `env` map. */
export function findDeniedEnvKeys(env: Readonly<Record<string, string>>): string[] {
  return Object.keys(env).filter(isDeniedEnvKey)
}

/**
 * Best-effort denylist of Chromium/Electron switches that hijack remote debugging, spawn
 * arbitrary host commands, disable process sandboxes, write arbitrary files, expand
 * file-origin access, or tamper with TLS/network routing. Compared lower-cased with
 * underscores normalized to hyphens.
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
  'allow-file-access-from-files',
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
  'ignore-certificate-errors-spki-list',
  'proxy-server',
  'proxy-pac-url',
  'proxy-bypass-list',
  'host-resolver-rules',
  'host-rules',
])

function isChromiumAsciiWhitespace(code: number): boolean {
  return (code >= 0x09 && code <= 0x0d) || code === 0x20
}

function isChromiumWideWhitespace(code: number): boolean {
  return (
    isChromiumAsciiWhitespace(code) ||
    code === 0x0085 ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  )
}

/**
 * Trim leading/trailing whitespace matching Chromium's `CommandLine`:
 * `kWhitespaceASCII` on POSIX and `kWhitespaceWide` (includes U+0085, excludes U+FEFF) on Windows.
 */
function trimChromiumArg(arg: string, platform: NodeJS.Platform): string {
  const isWs = platform === 'win32' ? isChromiumWideWhitespace : isChromiumAsciiWhitespace
  let start = 0
  let end = arg.length
  while (start < end && isWs(arg.charCodeAt(start))) start++
  while (end > start && isWs(arg.charCodeAt(end - 1))) end--
  return start === 0 && end === arg.length ? arg : arg.slice(start, end)
}

/**
 * Extract the normalized switch name (trimmed, lower-cased, `_` -> `-`) when `arg` has a
 * Chromium switch prefix (`--` or `-` everywhere, plus `/` on Windows).
 */
function longFlagName(arg: string, platform: NodeJS.Platform): string | undefined {
  const trimmed = trimChromiumArg(arg, platform)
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
    const trimmed = trimChromiumArg(arg, platform)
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
    const trimmed = trimChromiumArg(arg, platform)
    if (trimmed === '--') break
    const name = longFlagName(trimmed, platform)
    if (name !== 'user-data-dir') continue
    const eq = trimmed.indexOf('=')
    values.push(eq === -1 ? '' : trimChromiumArg(trimmed.slice(eq + 1), platform))
  }
  return values
}
