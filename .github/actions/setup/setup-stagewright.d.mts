export interface BundledDefaults {
  readonly coreVersion: string
  readonly playwrightVersion: string
  readonly electronVersion: string
  readonly nodeFloor: string
}

export interface ParsedActionInputs {
  readonly version: string
  readonly electronVersion: string
  readonly playwrightVersion: string
  readonly workingDirectory: string
  readonly cache: boolean
  readonly setupXvfb: boolean
  readonly runDoctor: boolean
  readonly failOnDoctor: boolean
}

export interface NodeFloorCheckResult {
  readonly ok: boolean
  readonly warning?: string
}

export type LocalCoreResolution =
  | {
      readonly found: true
      readonly version: string
      readonly coreDir: string
      readonly cliPath: string
      readonly binDir: string
      readonly electronDir: string | null
      readonly electronVersion: string | null
    }
  | {
      readonly found: false
      readonly reason: string
    }

export interface NpmInvocation {
  readonly command: string
  readonly prefixArgs: readonly string[]
}

export interface ResolveElectronBinaryPathOptions {
  readonly projectWorkingDirectory?: string
  readonly isolatedElectronDir?: string | null
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly boundaryDir?: string
}

export interface DoctorPreflightOptions {
  readonly runDoctor: boolean
  readonly failOnDoctor: boolean
  readonly cliPath: string
  readonly workingDirectory: string
  readonly needsXvfb: boolean
  readonly githubOutputPath?: string
  readonly env?: NodeJS.ProcessEnv
}

export interface DoctorPreflightResult {
  readonly status: 'pass' | 'fail' | 'skipped'
  readonly exitCode: number
}

export function readBundledDefaults(manifestPath?: string): BundledDefaults
export function validateVersionPin(name: string, raw: string): string
export function validateBooleanInput(name: string, raw: string): boolean
export function parseActionInputs(env?: NodeJS.ProcessEnv, cwd?: string): ParsedActionInputs
export function checkNodeFloor(currentVersion: string, floorVersion: string): NodeFloorCheckResult
export function resolveElectronCachePath(
  platform?: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
  homeDir?: string,
  workingDirectory?: string,
): string
export function detectElectronVersion(
  workingDirectory: string,
  explicitInput: string,
  bundledFallback: string,
  boundaryDir?: string,
): string
export function detectPlaywrightVersion(
  workingDirectory: string,
  explicitInput: string,
  bundledFallback: string,
  boundaryDir?: string,
): string
export function resolveLocalCore(
  workingDirectory: string,
  env?: NodeJS.ProcessEnv,
  explicitBoundaryDir?: string,
): LocalCoreResolution
export function resolveElectronPackageDir(
  workingDirectory: string,
  env?: NodeJS.ProcessEnv,
  explicitBoundaryDir?: string,
): string | null
export function isElectronBinaryReady(electronDir: string): boolean
export function resolveElectronBinaryPath(options: ResolveElectronBinaryPathOptions): string
export function needsHeadlessXvfb(
  platform?: NodeJS.Platform,
  env?: NodeJS.ProcessEnv,
  setupXvfb?: boolean,
): boolean
export function resolveNpmInvocation(
  execPath?: string,
  platform?: NodeJS.Platform,
  existsFn?: (targetPath: string) => boolean,
): NpmInvocation
export function buildIsolatedNpmEnv(
  env: NodeJS.ProcessEnv | undefined,
  cachePath: string,
): NodeJS.ProcessEnv
export function buildIsolatedNpmArgs(
  toolDir: string,
  coreVersion: string,
  playwrightVersion: string,
  electronVersion: string,
  prefixArgs?: readonly string[],
): string[]
export function prepareIsolatedToolDir(
  coreVersion: string,
  playwrightVersion: string,
  electronVersion: string,
  env?: NodeJS.ProcessEnv,
): string
export function formatGithubOutputLine(key: string, value: string): string
export function appendGithubOutputs(
  filePath: string | undefined,
  outputs: Readonly<Record<string, string>>,
): void
export function appendGithubPath(filePath: string | undefined, dirPath: string): void
export function parseDoctorJsonOutput(stdout: string, exitCode: number | null): 'pass' | 'fail'
export function runDoctorPreflight(options: DoctorPreflightOptions): DoctorPreflightResult
