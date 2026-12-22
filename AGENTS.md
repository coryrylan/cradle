# AGENTS.md

This file provides guidance to agents when working with code in this repository.

## Project Overview

pnpm workspaces monorepo. Packages live under `projects/`.

- `projects/cli/` — `@coryrylan/cradle` CLI app (bin: `cradle`). See [`projects/cli/AGENTS.md`](./projects/cli/AGENTS.md) for package-specific guidance.
- `projects/docs/` — `@coryrylan/cradle-docs`, the Eleventy documentation site for `cradle`, built with the NVIDIA Elements (`nve-*`) UI design system. Build/lint via `pnpm run ci` in `projects/docs/`. Not released to npm, but its build depends on `projects/cli`'s build and statically deploys the CLI `install.sh` + platform binaries (`copy-cli-assets.js`) alongside the site — the documented primary install path.

## Tooling split

- **Root**: oxfmt, commitlint, husky, semantic-release config, [knip](https://knip.dev) (monorepo-aware via `knip.config.js` `workspaces`), monorepo orchestration via wireit. Catalog dev deps shared via `pnpm-workspace.yaml`. The toolchain (Node, pnpm, and Bun) is pinned via `mise.toml` with checksums in `mise.lock`; CI installs it through `jdx/mise-action` in the shared `.github/actions/setup-ci` composite action.
- **Per-package**: ESLint, TypeScript, bunfig, source code, build outputs, install scripts. Each package has its own wireit graph.

## Common commands (run at root)

```bash
mise run install              # install pinned toolchain + workspace deps
mise run setup                # clean + install + full ci
pnpm install --frozen-lockfile # install deps for all workspaces
pnpm run ci                   # format + lint:knip + per-package ci
pnpm run format               # oxfmt check across all packages
pnpm run format:fix           # oxfmt write
pnpm run lint:knip            # knip across all workspaces (unused files / deps / exports)
pnpm run release              # semantic-release per package (CI only)
```

Run package-scoped scripts from the relevant package (e.g. `cd projects/cli && pnpm run build`). Bun remains the CLI runtime, test runner, and binary compiler.

## Releases

- Single root `release.config.js` reads CWD's `package.json` to scope releases. Per-package `release.config.js` is a 1-line re-export.
- Currently only `@coryrylan/cradle` (`projects/cli`) is wired into the release pipeline. `@coryrylan/cradle-docs` is intentionally not released.
- Tag format: `<unscoped-name>-v<version>` (e.g. `cradle-v1.2.3`).
- Scope-gated: only commits with the package's scope trigger that package's release. `@coryrylan/cradle` uses scope `cli`.

## Commit Conventions

Enforced by commitlint (`@commitlint/config-conventional`):

- **Types**: `chore`, `feat`, `fix`
- **Scopes**: `ci`, `cli`, `docs`
- Subject: lower-case, no trailing period, max 100 chars

## Catalog dependencies

Shared dev deps (`@types/bun`, `@eslint/js`, `eslint`, `typescript`, `typescript-eslint`) are declared once in `pnpm-workspace.yaml` under `catalog` with **exact** versions and referenced as `"catalog:"` in package `devDependencies`. New catalog entries must use exact versions (no `^`/`~`).
