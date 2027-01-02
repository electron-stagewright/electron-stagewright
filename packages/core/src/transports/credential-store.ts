/**
 * Credential-store switches and test profile shared by every transport that spawns Electron.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, win32 } from 'node:path'

import { StagewrightError } from '../errors/registry.js'
import { lastSwitchValue } from './launch-args.js'
import type { LaunchOptions } from './types.js'

/** True when `args` carries `--name` or `--name=value` anywhere. */
export function hasSwitch(args: readonly string[], name: string): boolean {
  const prefix = `--${name}`
  return args.some((arg) => arg === prefix || arg.startsWith(`${prefix}=`))
}

/** `path` with symlinks resolved, or as given when it does not exist. */
function canonical(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/** Per-user data folder Electron derives from the environment the app will receive. */
function appDataDir(opts: LaunchOptions, platform: NodeJS.Platform): string {
  const env = { ...process.env, ...opts.env }
  const absolute = (value: string | undefined): string | undefined =>
    value !== undefined && isAbsolute(value) ? value : undefined
  if (platform === 'darwin') {
    // macOS ignores HOME here.
    const home = absolute(env['CFFIXED_USER_HOME']) ?? homedir()
    return join(home, 'Library', 'Application Support')
  }
  return absolute(env['XDG_CONFIG_HOME']) ?? join(absolute(env['HOME']) ?? homedir(), '.config')
}

/**
 * App that a stock Electron binary (`electron`, `electron34`) runs, read from `args` as its default
 * app does. `undefined` for a packaged app, whose binary already identifies it.
 */
export function stockElectronApp(
  executablePath: string,
  args: readonly string[],
): string | undefined {
  // The win32 variant accepts both separators.
  if (!/^electron[\d.-]*(?:\.exe)?$/i.test(win32.basename(executablePath))) return undefined
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    if (arg === '-r' || arg === '--require') i += 1
    else if (arg.startsWith('--app=')) return arg.split('=')[1]
    else if (!arg.startsWith('-')) return arg
  }
  return undefined
}

/**
 * Persistent profile for launches of one app under a test key. Kept short because apps open Unix
 * sockets inside userData and macOS limits those paths to 103 bytes.
 */
export function testProfileDir(opts: LaunchOptions, platform: NodeJS.Platform): string {
  // Resolve before following symlinks, so a relative path means a different app in each cwd.
  const locate = (path: string): string => canonical(resolve(opts.cwd ?? process.cwd(), path))
  const target = opts.appPath ?? opts.executablePath ?? ''
  const key = [locate(target)]
  const app = opts.appPath === undefined ? stockElectronApp(target, opts.args ?? []) : undefined
  if (app !== undefined) key.push(locate(app))
  const id = createHash('sha256').update(key.join('\0')).digest('hex').slice(0, 12)
  return join(appDataDir(opts, platform), 'stagewright', id)
}

export interface CredentialStoreSetup {
  /** Switches the transport must place before the caller's, so a caller's `--` cannot hide them. */
  readonly args: readonly string[]
  /** Folder that must exist before spawning; set only when the launch uses a test key. */
  readonly profileDir?: string
}

/**
 * Under `testing`, keep `safeStorage` off the OS credential store: an unanswered Keychain or
 * secret-service prompt blocks the main process before the first window exists. An app that opens
 * its own profile with a test key can lose its saved logins, so such a launch gets a test profile
 * unless the caller chose a folder.
 */
export function credentialStoreSetup(
  opts: LaunchOptions,
  platform: NodeJS.Platform,
): CredentialStoreSetup {
  const callerArgs = opts.args ?? []
  const testing = opts.credentialStore !== 'system'
  const args: string[] = []
  let testKey = false
  if (platform === 'darwin') {
    const requested = lastSwitchValue(callerArgs, 'use-mock-keychain', platform) !== undefined
    if (testing && !requested) args.push('--use-mock-keychain')
    testKey = testing || requested
  } else if (platform === 'linux') {
    const requested = lastSwitchValue(callerArgs, 'password-store', platform)
    if (testing && requested === undefined) args.push('--password-store=basic')
    testKey = requested === undefined ? testing : requested === 'basic'
  }
  if (!testKey) return { args }

  const callerDir = lastSwitchValue(callerArgs, 'user-data-dir', platform)
  if (callerDir === '') {
    throw new StagewrightError(
      'BAD_ARGUMENT',
      '--user-data-dir needs a value; pass it as --user-data-dir=<folder>.',
    )
  }
  if (callerDir !== undefined) {
    return { args, profileDir: resolve(opts.cwd ?? process.cwd(), callerDir) }
  }
  const profileDir = testProfileDir(opts, platform)
  return { args: [...args, `--user-data-dir=${profileDir}`], profileDir }
}

/** Any of these is enough for Chromium to recognise the desktop, and with it the key store. */
const DESKTOP_ENV = [
  'XDG_CURRENT_DESKTOP',
  'DESKTOP_SESSION',
  'GNOME_DESKTOP_SESSION_ID',
  'KDE_FULL_SESSION',
]

/**
 * Variables that a Linux launch without a test key lacks. Chromium then cannot reach the user's key,
 * silently uses the test one and drops the cookies it cannot decrypt.
 */
export function missingKeyStoreEnv(opts: LaunchOptions, platform: NodeJS.Platform): string[] {
  if (platform !== 'linux' || credentialStoreSetup(opts, platform).profileDir !== undefined) {
    return []
  }
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env }
  // Chromium does not look for the bus in XDG_RUNTIME_DIR.
  const missing = env['DBUS_SESSION_BUS_ADDRESS'] ? [] : ['DBUS_SESSION_BUS_ADDRESS']
  const namesStore = lastSwitchValue(opts.args ?? [], 'password-store', platform) !== undefined
  if (!namesStore && !DESKTOP_ENV.some((name) => env[name])) missing.push('XDG_CURRENT_DESKTOP')
  return missing
}

/** Creates the profile folder of a launch, or throws. */
export type EnsureProfileDir = (dir: string) => Promise<void>

/** Electron silently opens the app's own profile when it cannot create the folder, so fail first. */
export const ensureProfileDir: EnsureProfileDir = async (dir) => {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  } catch (cause) {
    throw new StagewrightError(
      'LAUNCH_FAILED',
      `Could not create the profile folder ${dir}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { user_data_dir: dir },
      'The app was not started: without this folder Electron would open the app\'s own profile with a test key. Pass args: ["--user-data-dir=<writable test folder>"].',
    )
  }
}
