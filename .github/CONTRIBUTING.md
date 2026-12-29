# Contributing to Electron Stagewright

This project is pre-1.0. The core server can already launch and drive real
Electron apps, and first-party plugin packages cover accessibility audits,
visual baselines, traces, IPC, network capture, storage, virtual time, native UI,
and production checks. Packages are
published to npm; feedback through GitHub Discussions and Issues still shapes the
next capabilities and documentation.

## How we work

- Architectural direction is maintained by the maintainers and discussed publicly in GitHub Issues and Discussions before structural changes land.
- All discussion happens in GitHub Issues and Discussions (no private channels until the project grows).
- Conventional Commits format for commit messages.
- Pull requests require: passing CI (`pnpm verify`), conventional commits, a reasonably-scoped diff.
- How the project is governed — roles, decision-making, and the path to becoming a co-maintainer — is documented in [GOVERNANCE.md](./GOVERNANCE.md).
- How maintainers publish a release is documented in [RELEASING.md](./RELEASING.md).

## Your first contribution

1. Fork the repo and create a branch from `main`.
2. Make your change; keep the diff reasonably scoped.
3. Run `pnpm verify` (lint + typecheck + test + build + format check) until it is green.
4. Write [Conventional Commits](https://www.conventionalcommits.org) messages.
5. Open a pull request against `main` with a clear description of what changed and why.

If you are new to the codebase, the most useful first step is often opening a discussion with your use case (see above) before writing code.

## Local development

```bash
git clone https://github.com/electron-stagewright/electron-stagewright.git
cd electron-stagewright

# Enable Corepack-managed pnpm
corepack enable

pnpm install
pnpm verify  # lint + typecheck + test + build + format check
```

`pnpm install` sets `core.hooksPath` to `.vite-hooks/_`, so `.vite-hooks/pre-push` runs `pnpm verify`
before each push; branches created before Vite+ was adopted should merge `main` to get that hook.

## Dependency updates

Renovate opens a weekly grouped pull request for non-breaking npm maintenance; updates are never
automergeable and still require the normal review and CI gates. Major updates are separate, require
Dependency Dashboard approval, and must not mix platform upgrades in one pull request. Before merging a
major Electron, Playwright, TypeScript, or framework update, run `pnpm verify`, `pnpm matrix`,
`pnpm test:real`, and `pnpm package:smoke` against the proposed version.

GitHub Actions are pinned to a commit SHA with a `# vX.Y.Z` comment. Dependabot opens a weekly grouped
pull request for updates within a major; majors are raised by hand.

In a workflow `run` step, save a `curl` or similar download to a file and check it with a
`sha256sum --check --strict` line that names the file before anything uses it. A test catches common
mistakes; it is a regression guard, not a security boundary, and it does not cover downloads made by
scripts or package managers.

## Project structure

```
electron-stagewright/
├── examples/                 # Example Electron apps + scripted scenarios
├── packages/
│   └── core/                 # @electron-stagewright/core — MCP server
│       └── scripts/          # Package-local build helpers
└── .github/workflows/        # CI
```

First-party plugin packages live under `packages/plugin-*/` and publish as `@electron-stagewright/plugin-*`.

## Code style

- TypeScript strict mode (see `tsconfig.base.json`).
- ESM only — no CommonJS.
- Oxfmt-formatted via Vite+ (run `pnpm format`).
- Oxlint with type-aware rules via Vite+ (run `pnpm lint`).

## Public-repo content policy — no internal-planning references

This repository ships **only** content that is intended to remain public and stable. Internal planning vocabulary stays out of the codebase, documentation, commit messages, PR descriptions, and code comments. Concretely:

- **Do not** reference iteration codes, sprint codes, milestone labels, internal ticket IDs, or roadmap shorthand (e.g. `Hito X`, `Sprint Y`, `RL-XXX`, `TIK-XXX`, "lands in week N", "by Q3"). If a fix or feature has internal planning context, leave that context in the internal tracker and write the public artifact (code, doc, commit) so it stands alone without it.
- If you find an existing reference to internal planning in this repo, fix it inline as part of whatever PR you're working on, no separate ticket needed.

This policy keeps the public artifact legible to people who arrive without prior context, and avoids leaking ephemeral planning vocabulary that loses meaning the moment the milestone closes.

## Reporting issues

Use the issue templates. For security vulnerabilities, see [SECURITY.md](./SECURITY.md) — do **not** open a public issue.

## License

By contributing, you agree your contributions are licensed under MIT (see [LICENSE](../LICENSE) at the repo root).
