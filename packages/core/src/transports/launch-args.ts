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

/** One argument that is, or could be read as, a switch. */
export interface LaunchSwitch {
  readonly arg: string
  /** Name as Chromium reads it, or `undefined` when only the looser policy reading finds a switch. */
  readonly exact: string | undefined
  /** Lower-cased, `_` as `-` and any Unicode whitespace trimmed: what a policy check compares. */
  readonly name: string
  /** Value Chromium uses, `''` when there is none. */
  readonly value: string
}

/** Captures the text between `space` characters; unlike `/[…]+$/`, linear on long inner runs. */
const between = (space: string): RegExp => new RegExp(`^[${space}]*((?:.*[^${space}])?).*$`, 's')

/** Edge whitespace Chromium trims from an argument: ASCII on POSIX, Unicode on Windows. */
const POSIX_EDGES = between('\\t-\\r ')
const WINDOWS_EDGES = between(
  '\\t-\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000',
)
const ANY_EDGES = between('\\s\\x85\\u180e')

/**
 * The only reader of launch switches, so that checks and their consumers cannot disagree. Only an
 * argument every platform reads as `--` ends the switches; when in doubt, scanning goes on.
 */
export function readLaunchSwitches(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): LaunchSwitch[] {
  const windows = platform === 'win32'
  const prefix = windows ? /^(?:--?|\/)/ : /^--?/
  const switches: LaunchSwitch[] = []
  for (const arg of args) {
    if (arg.replace(POSIX_EDGES, '$1') === '--') break
    const trimmed = arg.replace(windows ? WINDOWS_EDGES : POSIX_EDGES, '$1')
    const eq = trimmed.indexOf('=')
    const key = eq === -1 ? trimmed : trimmed.slice(0, eq)
    const looseKey = key.replace(ANY_EDGES, '$1')
    if (!prefix.test(looseKey)) continue
    const exact = prefix.test(key) ? key.replace(prefix, '') : undefined
    switches.push({
      arg,
      exact: windows ? exact?.toLowerCase() : exact,
      name: looseKey.replace(prefix, '').toLowerCase().replace(/_/g, '-'),
      value: eq === -1 ? '' : trimmed.slice(eq + 1),
    })
  }
  return switches
}

/** Value Chromium uses for `name`: the last one wins. `''` when the switch has no value. */
export function lastSwitchValue(
  args: readonly string[],
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return readLaunchSwitches(args, platform).findLast((item) => item.exact === name)?.value
}

/**
 * Return the original arguments that match the launch-switch denylist.
 * Stops scanning at `--` because Chromium and Node treat all following arguments as positional.
 */
export function findDeniedLaunchArgs(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  return readLaunchSwitches(args, platform)
    .filter((item) => DENIED_LONG_FLAGS.has(item.name))
    .map((item) => item.arg)
}

/**
 * Extract every `--user-data-dir` value before `--`. Chromium only parses `--user-data-dir=<path>`
 * (not space-separated); a switch without `=` yields `''` so confinement rejects it cleanly.
 */
export function extractUserDataDirArgs(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  return readLaunchSwitches(args, platform)
    .filter((item) => item.name === 'user-data-dir')
    .map((item) => item.value)
}
