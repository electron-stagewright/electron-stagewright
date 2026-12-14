export function parseSha256Sums(content: string, filename: string): string
export function verifyFileSha256(filePath: string, expectedHex: string): Promise<boolean>
export function isExtractedBinaryValid(
  electronDir: string,
  expectedVersion: string,
): Promise<boolean>
export function resolveWorkspaceElectron(
  rootDir: string,
  opts?: { readonly expectedLine?: string },
): Promise<{
  readonly version: string
  readonly dir: string
  readonly packages: readonly string[]
}>
