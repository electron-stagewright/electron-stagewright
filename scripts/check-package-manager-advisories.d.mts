export const DEFAULT_REGISTRY_URL: 'https://registry.npmjs.org'
export const DEFAULT_MAX_RESPONSE_BYTES: number

export type SupportedPackageManager = 'pnpm' | 'npm' | 'yarn'

export interface ParsedPackageManager {
  readonly name: SupportedPackageManager
  readonly version: string
  readonly integrity?: string
}

export interface ParsedEngineFloor {
  readonly version: string
}

export interface ParsedCliArgs {
  readonly manifestPath: string
  readonly registry?: string
  readonly json: boolean
}

export interface PackageAdvisory {
  readonly id: number | string
  readonly severity: string
  readonly title: string
  readonly url: string
  readonly vulnerableVersions: string
}

export interface QueryAdvisoryOptions {
  readonly registry?: string
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly retries?: number
  readonly retryDelayMs?: number
  readonly maxResponseBytes?: number
}

export type AdvisoryTargetSource = 'packageManager' | 'engines'

export interface AdvisoryAuditTarget {
  readonly sources: readonly AdvisoryTargetSource[]
  readonly name: SupportedPackageManager
  readonly version: string
  readonly advisories: readonly PackageAdvisory[]
}

export interface PackageManagerAuditResult {
  readonly ok: boolean
  readonly registry: string
  readonly packageManager: ParsedPackageManager
  readonly targets: readonly AdvisoryAuditTarget[]
  readonly totalAdvisories: number
}

export interface RunCliOptions extends QueryAdvisoryOptions {
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
  readonly readFileImpl?: (path: string, encoding: 'utf8') => Promise<string>
  readonly cwd?: string
}

export function parsePackageManager(raw: unknown): ParsedPackageManager

export function parseEngineFloor(range: unknown): ParsedEngineFloor | undefined

export function resolveRegistryUrl(configured?: string): string

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs

export function queryPackageAdvisories(
  name: string,
  version: string,
  options?: QueryAdvisoryOptions,
): Promise<readonly PackageAdvisory[]>

export function auditPackageManagerManifest(
  manifest: unknown,
  options?: QueryAdvisoryOptions,
): Promise<PackageManagerAuditResult>

export function runCli(argv: readonly string[], ioOptions?: RunCliOptions): Promise<number>
