export declare const TRACKER_MARKER: string

export interface RepoRuntimePins {
  readonly electron: string
  readonly playwright: string
  readonly nodeFloor: string
  readonly nodeMaintenanceLtsFloors: Readonly<Record<number, string>>
}

export interface FreshnessFinding {
  readonly component: 'electron' | 'node' | 'playwright'
  readonly kind: 'patch_behind' | 'major_behind' | 'eol_soon' | 'eol_reached'
  readonly severity: 'warn' | 'error'
  readonly pinned: string
  readonly target: string
  readonly message: string
}

export interface MaintenanceSummaryEntry {
  readonly major: number
  readonly pinned: string
  readonly latestInLine: string
  readonly eolDate: string
  readonly daysUntilEol: number
}

export interface FreshnessReport {
  readonly checkedAt: string
  readonly stale: boolean
  readonly findings: readonly FreshnessFinding[]
  readonly summary: {
    readonly electron: {
      readonly pinned: string
      readonly latestInLine: string
      readonly latestStable: string
      readonly eolDate: string
      readonly daysUntilEol: number
    }
    readonly node: {
      readonly pinned: string
      readonly latestInLine: string
      readonly latestActiveLts: string
      readonly eolDate: string
      readonly daysUntilEol: number
      readonly maintenance: readonly MaintenanceSummaryEntry[]
    }
    readonly playwright: {
      readonly pinned: string
      readonly latest: string
    }
  }
}

export function compareSemver(a: string, b: string): -1 | 0 | 1

export function parseRepoPins(sources: {
  readonly initSource: string
  readonly doctorSource: string
}): RepoRuntimePins

export function evaluateFreshness(input: {
  readonly pins: RepoRuntimePins
  readonly electronReleases: unknown
  readonly electronSchedule: unknown
  readonly nodeIndex: unknown
  readonly nodeSchedule: unknown
  readonly playwrightLatest: unknown
  readonly now?: Date | string
  readonly eolWarnDays?: number
}): FreshnessReport

export function renderMarkdownReport(report: FreshnessReport): string

export function fetchJsonBounded(
  url: string,
  opts?: {
    readonly timeoutMs?: number
    readonly maxBytes?: number
    readonly fetchImpl?: typeof fetch
    readonly headers?: Readonly<Record<string, string>>
  },
): Promise<unknown>

export function upsertTrackingIssue(input: {
  readonly repo: string
  readonly token: string
  readonly report: FreshnessReport
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}): Promise<{
  readonly action: 'created' | 'updated' | 'closed' | 'noop'
  readonly issueNumber: number | null
}>
