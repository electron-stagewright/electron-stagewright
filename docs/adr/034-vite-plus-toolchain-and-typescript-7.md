# ADR-034: Vite+ unified toolchain and TypeScript 7

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

[ADR-002](./002-runtime-and-language.md) chose Vitest 4, ESLint flat config with
`@typescript-eslint`, Prettier and TypeScript 6, and rejected a combined linter and formatter until
one matured. The renderer walker ([ADR-005](./005-snapshot-schema-v1.md)) and the framework matrix
fixtures were bundled with esbuild. Each tool had its own config file, version line and Renovate
cadence, and `pnpm audit` reported 38 advisories in the dependency tree.

Vite+ 1.10 ships one dependency, `vite-plus`, that bundles a test runner (Vitest 5), a type-aware
linter (Oxlint), a formatter (Oxfmt), a bundler (Rolldown), a task runner (`vp run`) and git hook
management, configured from one `vite.config.ts`. TypeScript 7 ships the native compiler (`tsgo`)
as the `typescript` package's `tsc`.

## Decision

Adopt Vite+ 1.10 as the lint, format, test, task and bundling toolchain, and TypeScript 7 as the
compiler. This supersedes the test runner, linter, formatter and TypeScript-version parts of
ADR-002; its runtime, module-system, package-manager and CI-matrix decisions stand.

- **Config.** `vite.config.ts` holds the test projects and coverage floors, lint rules and format
  style. `eslint.config.js`, `.prettierrc` and `vitest.config.ts` are removed.
- **Tests.** Vitest 5 through `vite-plus/test`; coverage through `@vitest/coverage-v8` on the same
  version.
- **Lint.** Oxlint with `typeAware: true`. The existing rules (`no-explicit-any`,
  `no-non-null-assertion`, `consistent-type-imports`, unused variables) carry over as errors or
  warnings at the same level.
- **Format.** Oxfmt with the previous Prettier style. `llms.txt` is formatted as Markdown. The
  generated agent artifacts reuse the same options, exported from `vite.config.ts`.
- **Bundling.** Rolldown (`vite-plus/pack`) builds the renderer walker bundle and the framework
  matrix fixtures; esbuild is no longer a direct dependency. Packages still compile with `tsc`.
- **Tasks.** `vp run` orders the workspace `build` and `typecheck` scripts. Script caching stays
  off, because the native `tsc` does its file I/O outside the task runner's tracer and would replay
  stale results.
- **Hooks.** `pnpm install` runs `vp config`, which sets `core.hooksPath` to `.vite-hooks/_`;
  `.vite-hooks/pre-push` runs `pnpm verify`. It replaces `simple-git-hooks`.
- **Compiler.** TypeScript 7 with the unchanged strict-plus profile in `tsconfig.base.json`.

## Rationale

- **One version line.** `vite-plus` pins Vitest, Oxlint and Oxfmt exactly, so the tools move
  together and Renovate updates `vite-plus` and `@vitest/coverage-v8` in one pull request.
- **Type-aware lint at native speed.** ADR-002 kept ESLint syntactic to keep lint fast. Oxlint's
  type-aware rules run on a bundled native TypeScript 7 checker (`tsrs`), so lint now sees types.
- **Biome concern answered.** ADR-002 rejected a combined tool because it was young and lacked
  `@typescript-eslint`-style rules. Oxlint ships those rules, type-aware, and the whole repository
  passes with zero warnings.
- **Fewer advisories.** Dropping ESLint, Prettier, `simple-git-hooks` and direct esbuild, plus
  override floors for transitive packages, takes `pnpm audit` from 38 advisories to none.

### Exception to the one-platform-per-major rule

The contribution guide says major updates must not mix platform upgrades in one pull request. The
pull request that adopted this ADR is a one-off exception; the rule itself is unchanged.

- **Vitest 4 to 5** is not a separate choice: `vite-plus` depends on `vitest` at an exact version,
  and `@vitest/coverage-v8` requires that same version.
- **TypeScript 6 to 7** is coupled through the linter rather than strictly required by it. Oxlint
  type-checks with its own bundled TypeScript 7 engine whatever `typescript` version the repository
  installs. Keeping `tsc` on 6 would have the linter and the typecheck gate read the same code with
  two compiler majors, so both moved together.
- **Angular 19 to 21** only touches the `examples/framework-matrix` fixture, which moved off an
  end-of-life line to clear audit advisories; no published package depends on Angular.

## Alternatives considered

| Alternative                                      | Why rejected                                                                                                            |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Keep ESLint, Prettier, Vitest 4 and TypeScript 6 | Five config surfaces and update cadences, syntactic-only lint, and the open audit advisories.                           |
| Oxlint and Oxfmt standalone, without Vite+       | Same tools, but versions drift apart from Vitest and Rolldown and still need separate configs.                          |
| Biome                                            | No type-aware rules comparable to Oxlint's, and no test runner or bundler in the same package.                          |
| Split the change into one pull request per major | Not possible for Vitest 5, and splitting TypeScript 7 would leave lint and typecheck on different compilers in between. |

## Consequences

- `vite.config.ts` is the single source for coverage floors, lint rules and format style.
- `pnpm verify` and CI run `vp` commands; `pnpm format:check` is part of the CI lint job.
- Branches created before this change have no `.vite-hooks/` and run no pre-push check until they
  merge `main`.
- Upgrading Vitest means upgrading `vite-plus`; `@vitest/coverage-v8` must match the Vitest
  version that `vite-plus` pins.
- The CONTRIBUTING rule against mixing platform majors still applies to later updates.

## Status Update (2027-01-02) — Vite+ 1.12.0 security floor

The `vite-plus` floor in root `package.json` is raised from `^1.10.0` to `^1.12.0` to resolve five
high-severity advisories (`GHSA-wjh6-3hx9-jchm`, `GHSA-w3fr-4c3g-xhw3`, `GHSA-9hp4-wvx6-pwcw`,
`GHSA-h9gv-f842-2hfx`, and `GHSA-ff83-cvp9-h5h3`) along with upstream Rust binary fixes
(`RUSTSEC-2026-0620` and `RUSTSEC-2026-0387`).

- Bundled tools advance to `@voidzero-dev/vite-plus-core@8.4.5000` (`vite@8.4.5`), `rolldown@1.5.1`,
  `oxlint@1.99.0`, `oxfmt@0.84.0`, `tsrs@7.1.0`, and `tsdown@0.23.11`.
- `vitest` stays on `5.1.2`, keeping `@vitest/coverage-v8@^5.1.2` aligned without a coverage
  package bump.

## Related decisions

- [ADR-002](./002-runtime-and-language.md) — Runtime and language. Its tooling decisions are
  superseded here.
- [ADR-005](./005-snapshot-schema-v1.md) — Snapshot schema. The walker bundle is now built with
  Rolldown.
