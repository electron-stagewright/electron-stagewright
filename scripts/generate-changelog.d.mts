export const DEFAULT_REPO_URL: string
export const CATEGORY_ORDER: readonly string[]

export interface ChangelogCliOptions {
  readonly version: string | undefined
  readonly date: string | undefined
  readonly from: string | undefined
  readonly to: string | undefined
  readonly file: string
  readonly out: string | undefined
  readonly write: boolean
  readonly dryRun: boolean
  readonly notesOnly: boolean
  readonly all: boolean
  readonly allowEmpty: boolean
  readonly repoUrl: string
}

export interface RawCommitRecord {
  readonly hash: string
  readonly subject: string
  readonly body: string
  readonly branchCommits?: readonly RawCommitRecord[]
}

export interface ParsedCommitEntry {
  readonly hash: string
  readonly prNumber?: number
  readonly type: string | null
  readonly scope?: string
  readonly description: string
  readonly breaking: boolean
  readonly breakingNote?: string
  readonly conventional: boolean
  readonly isMerge: boolean
  readonly isMainSyncMerge: boolean
  readonly rawTitle: string
}

export type CategorizedCommits = Readonly<Record<string, readonly ParsedCommitEntry[]>>

export interface RenderReleaseSectionOptions {
  readonly version: string
  readonly date?: string
  readonly categories: CategorizedCommits
  readonly repoUrl?: string
  readonly customBody?: string
}

export interface UpdateChangelogOptions {
  readonly version: string
  readonly date?: string
  readonly sectionMarkdown: string
  readonly previousTag?: string
  readonly latestTag?: string
  readonly repoUrl?: string
}

export interface GenerateChangelogOptions {
  readonly cwd?: string
  readonly version?: string
  readonly date?: string
  readonly from?: string
  readonly to?: string
  readonly file?: string
  readonly out?: string
  readonly write?: boolean
  readonly dryRun?: boolean
  readonly notesOnly?: boolean
  readonly all?: boolean
  readonly allowEmpty?: boolean
  readonly repoUrl?: string
}

export interface GenerateChangelogResult {
  readonly version: string
  readonly date?: string
  readonly from?: string
  readonly to: string
  readonly markdown: string
  readonly entryCount: number
  readonly warnings: readonly string[]
}

export function parseChangelogArguments(argv: readonly string[]): ChangelogCliOptions
export function compareSemverTags(a: string, b: string): number
export function sanitizePublicText(text: string): string
export function escapeMarkdownTitle(title: string): string
export function assertPublicPolicyClean(text: string): void
export function parseCommitRecord(record: RawCommitRecord): ParsedCommitEntry | null
export function categorizeCommits(
  entries: readonly ParsedCommitEntry[],
  options?: { readonly fallbackOtherChanges?: boolean },
): CategorizedCommits
export function renderReleaseSection(options: RenderReleaseSectionOptions): string
export function updateChangelogContent(existing: string, options: UpdateChangelogOptions): string
export function generateChangelogFromGit(
  options?: GenerateChangelogOptions,
): GenerateChangelogResult
