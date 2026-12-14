export const ELECTRON_WORKSPACE_PACKAGES: readonly string[]
export const COMPAT_SMOKE_PATHS: ReadonlySet<string>
export function parseRunRealTestsArgs(argv: readonly string[]): { readonly compatMode: boolean }
export function selectRealTestInventory<T extends { readonly path: string }>(
  allInventory: readonly T[],
  compatMode: boolean,
): readonly T[]
export function assertProvisionedElectron(
  packageRelativePath: string,
  opts?: { readonly rootDir?: string; readonly overrideDist?: string },
): Promise<string>
