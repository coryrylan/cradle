# cradle

![CI Build](https://github.com/coryrylan/cradle/actions/workflows/pull-request.yml/badge.svg)

**A runtime for portable agents defined as folders.** `cradle run <dir>` launches the [pi](https://github.com/earendil-works/pi-mono) coding agent configured from an agent folder, with optional [nono](https://github.com/nolabs-ai/nono) sandboxing through `nono.json`. One pi install, many agents, each described by its own directory.

The folder is static, portable, and committable; runtime state (generated extensions, session history, the generated sandbox profile) lives outside it under `~/.cradle/`. An agent folder is code — extensions run with the pi process's permissions — so treat a third-party folder like any repo you'd run.

```sh
cradle doctor              # check pi (required), nono/mise (recommended) on PATH
cradle run ./my-agent    # launch pi as this agent; sandboxed when nono.json exists
cradle run ./my-agent --offline       # block all outbound network
cradle run ./my-agent --dry-run       # print the write plan + command, do not spawn
cradle run ./my-agent -- -p "prompt"  # everything after -- is forwarded to pi
```

## Install

Standalone binary to `~/.local/bin/cradle` (macOS and Linux; no Bun required to run it):

```bash
curl -fsSL https://coryrylan.github.io/cradle/install.sh | bash
```

Or the npm package (the command is still `cradle`; [Bun](https://bun.sh) must be on your `PATH`):

```bash
npm install -g @coryrylan/cradle
```

Full install, dependency, and usage details are in the [CLI README](./projects/cli/README.md).

## The agent folder

```
my-agent/
  SYSTEM.md          required*  replace pi's system prompt (role + instructions)
  APPEND_SYSTEM.md   required*  append to pi's system prompt (role + instructions)
  settings.json      optional   pi-native settings (model selection, packages)
  models.json        optional   pi-native custom provider definitions
  mcp.json           optional   pi-native MCP server definitions
  skills/            optional   markdown playbooks, loaded when relevant
  extensions/        optional   pi extensions: custom tools, commands, hooks
  nono.json          optional   sandbox posture
  tasks/             optional   headless prompts with optional cron timers
```

`*` Include at least one of `SYSTEM.md` and `APPEND_SYSTEM.md`. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the supported fields and [`examples/`](./examples) for runnable agents.

- [`examples/hello`](./examples/hello) — minimal agent, locked offline to a local Ollama model.
- [`examples/browser`](./examples/browser) — [agent-browser](https://agent-browser.dev/) + Chrome for Testing running sandboxed under nono.

## This repo

This repo uses pnpm workspaces. Packages live under `projects/`. Bun is still used to run, test, and compile the CLI.

- [`projects/cli`](./projects/cli) — `@coryrylan/cradle`, the `cradle` CLI (bin: `cradle`). The runtime itself, built with Bun and TypeScript and compiled to standalone platform binaries.
- [`projects/docs`](./projects/docs) — `@coryrylan/cradle-docs`, the Eleventy + [NVIDIA Elements](https://nvidia.github.io/elements/) documentation site. Deployed statically (it also hosts `install.sh` and the platform binaries); not published to npm.

## Common commands (run at root)

```bash
mise run install    # install the pinned Node, pnpm, and Bun toolchain and workspace dependencies
pnpm run ci         # format + lint:knip + per-package ci (lint + build + test)
pnpm run format     # oxfmt check across the monorepo
pnpm run format:fix # oxfmt write
pnpm run lint:knip  # knip across all workspaces (unused files / deps / exports)
```

With the toolchain already installed, use `pnpm install --frozen-lockfile` to install dependencies. When switching from Bun, remove the old `node_modules` directories in the root and both packages before installing.

Run package-scoped scripts from the relevant package — e.g. `cd projects/cli && pnpm run build`. See each package's `README.md` and the root [`AGENTS.md`](./AGENTS.md) for details.

MCP servers can be declared in an agent’s `mcp.json`. Cradle enables Pi’s MCP built-ins and registers those servers at launch. See [`examples/mcp`](./examples/mcp) and the [folder format](./ARCHITECTURE.md#mcpjson).

## License

MIT
