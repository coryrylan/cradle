# cradle

![CI Build](https://github.com/coryrylan/cradle/actions/workflows/pull-request.yml/badge.svg)

A runtime for portable agents defined as folders. `cradle run <dir>` reads an agent folder — a `SYSTEM.md` or `APPEND_SYSTEM.md` (at least one) plus optional pi-native config, skills, extensions, and sandbox posture — and launches the [pi](https://github.com/earendil-works/pi-mono) coding agent configured from it. An agent declaring `nono.json` runs inside the [nono](https://github.com/nolabs-ai/nono) filesystem sandbox. See [ARCHITECTURE.md](../../ARCHITECTURE.md) for the folder format and [`examples/hello`](../../examples/hello) for a minimal agent. Built with Bun and TypeScript; install the standalone binary via `install.sh` (primary) or the npm package [`@coryrylan/cradle`](https://www.npmjs.com/package/@coryrylan/cradle) (alternative).

## Dependencies

`cradle` drives external tools rather than bundling them. Run `cradle doctor` to check what's on your PATH.

| Tool                                              | Status          | Why                                                                                                                                                                                                                                                  |
| ------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`pi`](https://github.com/earendil-works/pi-mono) | **Required**    | The coding agent cradle launches. Every `cradle run` spawns it.                                                                                                                                                                                      |
| [`nono`](https://github.com/nolabs-ai/nono)       | **Recommended** | The filesystem sandbox pi runs inside for a sandboxed run — a folder declaring `nono.json`, or `--sandbox`/`--offline`/`--allow-host`; required for that run, not needed otherwise.                                                                  |
| [`mise`](https://mise.jdx.dev)                    | **Recommended** | The supported way to install and manage `pi` and `nono`. cradle doesn't invoke mise directly, but it falls back to mise's shims when resolving the tools, and the generated sandbox profile grants mise's trees so a sandboxed pi finds its runtime. |

## Installation

Install the standalone binary to `~/.local/bin/cradle` (macOS and Linux; no Bun required to run it):

```bash
curl -fsSL https://coryrylan.github.io/cradle/install.sh | bash
```

Or install the npm package — the installed command is still `cradle`, and [Bun](https://bun.sh) must be on your `PATH` to run it:

```bash
npm install -g @coryrylan/cradle
```

The install script and binaries are statically deployed with the [docs site](https://coryrylan.github.io/cradle/); from a clone, `pnpm run install:local` in `projects/cli/` builds and installs the same binary locally.

## Development

From the repo root, install the pinned toolchain and dependencies, then start the CLI:

```bash
mise run install
cd projects/cli
pnpm run start
```

## Commands

| Command                    | Description                                                     |
| -------------------------- | --------------------------------------------------------------- |
| `pnpm run start`           | Run the CLI via Bun                                             |
| `pnpm run build`           | Build ESM bundle, type declarations, and platform binaries      |
| `pnpm run test`            | Run tests (no coverage)                                         |
| `pnpm run test:coverage`   | Run tests with coverage; enforces thresholds from `bunfig.toml` |
| `pnpm run lint`            | Lint this package with ESLint (typescript-eslint strict)        |
| `pnpm run ci`              | Run lint + build + test:coverage (used in CI)                   |
| `pnpm run ci:nocache`      | Clean `dist/` then run `ci` (useful for cache debugging)        |
| `pnpm run install:local`   | Build and install binary to `~/.local/bin`                      |
| `pnpm run uninstall:local` | Remove locally installed binary                                 |

> Formatting (Oxfmt) and Knip (unused files / deps / exports) run at the monorepo root, not per-package. From the repo root: `pnpm run format` / `pnpm run format:fix` and `pnpm run lint:knip`.

## CLI Usage

```bash
cradle --version
cradle doctor                         # check pi (required), nono/mise (recommended) on PATH, with versions
cradle run ./my-agent               # run an agent folder with pi; sandboxed when nono.json exists
cradle run my-agent                 # run a name from ~/.cradle/settings.json instead of a path
cradle run . --offline              # block all outbound network (exfil protection)
cradle run . --allow-host api.example.com  # restrict network to these hosts (repeatable)
cradle run . --no-sandbox           # run pi directly (debug)
cradle run . --dry-run -- --resume  # print the write plan + command; forward `--resume` to pi

cradle task list ./my-agent            # tasks and timer status
cradle task list my-agent              # a name from ~/.cradle/settings.json works here too
cradle task install ./my-agent         # reconcile native OS timers with task files
cradle task run ./my-agent daily-report  # fire one task now, in the foreground
cradle task remove ./my-agent          # unload + delete
```

`cradle run` starts in your working directory by default. An alias can set a fallback startup directory with `cwd`. The agent folder defaults to `.`. Everything after `--` is forwarded to Pi. `--dry-run` prints planned writes, the working directory, and the launch command. Per-agent state lives under `~/.cradle/agents/<agent_id>/`. Pi saves transcripts under `sessions/`, and Cradle exposes each session's scratch directory as `$CRADLE_SESSION_TMP`. Resuming a session reuses its scratch directory.

### Herdr and Moshi

Run `cradle run assist` normally inside Herdr. On macOS and Linux, cradle automatically loads the installed `herdr-agent-state.ts` and `moshi-hooks.ts` Pi integrations when their daemon sockets exist. The hooks come from `~/.pi/agent/extensions/` (or `PI_CODING_AGENT_DIR/extensions/`); unrelated personal extensions stay disabled. Install Herdr's hook with `herdr integration install pi`, and install Moshi's Pi hook through your existing moshi-hook setup.

Nono runs automatically receive connect-only grants for the exact active socket files. No socket-directory write or bind access is added. Cradle also identifies the host wrapper to Herdr as Pi, including when nono hides Pi in another process group. `--dry-run` shows the loaded hooks and the `HERDR_AGENT=pi` wrapper hint; the generated `nono-profile.json` records socket grants.

Task runs skip these host integrations.

You can also declare individual connect-only socket grants in an agent's `nono.json`:

```json
{
  "filesystem": {
    "unix_socket": ["~/.config/herdr/herdr.sock", "~/Library/Application Support/Moshi/moshi-hook.sock"]
  }
}
```

Cradle expands `~`/`$HOME` and deduplicates these paths when merging host integration grants. This adds no bind access or directory writes.

### Tasks (`tasks/`)

Each `tasks/<name>.md` defines a headless prompt. With no frontmatter, the whole file is a manual task. Optional YAML frontmatter can supply `name`, `description`, and `cron`. Cradle warns and skips tasks with unclosed frontmatter, unknown keys, or empty or non-string cron values.

```yaml
---
name: Daily brief
cron: '0 9 * * 1-5'
---
```

`cradle task install` installs launchd or systemd timers for tasks with `cron` and removes leftover timers for manual tasks. Bulk install and remove also clean up timers for deleted task files. `cradle task list` marks those timers `orphaned` and shows their removal commands. On Windows, task runs and listing work and scheduled tasks show `timer: unsupported on this platform`. Timer output lands in `~/.cradle/agents/<id>/tasks/<name>.log`.

Manual and scheduled tasks start in a fresh scratch directory at `~/.cradle/agents/<id>/sessions/<session_id>/tmp/` with `--no-context-files`. Relative paths resolve there, and Pi stores the transcript alongside interactive sessions in the agent's `sessions/` directory. Forward Pi flags with `cradle task run <dir> <name> -- <pi flags>`. Cradle reserves session selection and storage flags for task runs. See [ARCHITECTURE.md](../../ARCHITECTURE.md#tasks) for the full format.

### Global agent aliases (`~/.cradle/settings.json`)

The `dir` positional accepts an alias defined in `~/.cradle/settings.json`. This example defines an alias for `cradle run develop`.

```json
{
  "agents": {
    "develop": { "path": "~/agents/develop", "cwd": "~/dev" }
  }
}
```

Run `cradle run develop` from your home directory and Pi starts in `~/dev`. Run it from `~/dev/games` and Pi starts in `~/dev/games`. Cradle keeps your working directory when it is the configured `cwd` or one of its subdirectories. From elsewhere, it uses the configured `cwd`. If you omit `cwd`, Cradle uses your working directory.

Like `path`, `cwd` accepts absolute, `~/`, and `$HOME/` paths. It must point to an existing directory. The effective working directory determines the sandbox's project grant and appears in `--dry-run`. Task runs start Pi in their session scratch directory. A bare name checks the alias table first and falls back to a local folder of the same name. Explicit paths such as `./my-agent` go straight to the folder. [Full alias resolution rules](../../ARCHITECTURE.md#global-agent-aliases).

Sandbox precedence: `--no-sandbox` disables isolation; `--sandbox` forces it on; otherwise `nono.json` controls it. Restrictive network flags (`--offline`/`--allow-host`) force isolation when the folder has not enabled it. With no sandbox configuration or restrictive flags, cradle runs bare `pi` with an OS-isolation warning. `--sandbox` uses the folder’s grants when present.

Before launching a sandboxed run, Cradle writes the agent's profile at `~/.cradle/agents/<id>/nono-profile.json` and passes that path to `nono run --profile`. Place `nono.json` in the agent root to add grants such as tool data directories to the built-in profile.

```json
{
  "filesystem": {
    "allow": ["~/.some-tool"]
  }
}
```

### Network policy (`network`)

Outbound network is **open by default within a sandboxed run**. A `network` block in `nono.json` tightens it — the keys mirror nono's canonical [`network`](https://nono.sh/docs) profile fields, folded into the generated profile and enforced by nono (a local CONNECT/credential proxy that Seatbelt forces all egress through). Verified enforced on macOS Seatbelt:

```json
{
  "network": {
    "block": false,
    "allow_domain": ["api.example.com", "localhost"],
    "open_port": [11434],
    "listen_port": [8080]
  }
}
```

| Key               | Effect                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| `block`           | `true` denies **all** outbound (full offline).                                                   |
| `allow_domain`    | Host allowlist. **Presence flips nono to default-deny** — unlisted hosts are refused (403).      |
| `open_port`       | localhost TCP ports the agent may connect/bind; `0` allows any outbound localhost port on macOS. |
| `listen_port`     | TCP ports the agent may listen on.                                                               |
| `network_profile` | Named nono network-policy profile (opaque pass-through; requires a host `network-policy.json`).  |

An `allow_domain` allowlist blocks localhost too, so a local-model agent must list `localhost`/`127.0.0.1` **and** open its port (see [`examples/hello`](../../examples/hello), locked to Ollama on `localhost:11434`). CLI flags override the folder: `--offline` (full block) and repeatable `--allow-host <host>` (allowlist). Precedence: `--offline` > `--allow-host` > `nono.json` > open. Requesting a network policy only means something inside the sandbox, so `--offline`/`--allow-host` force the sandbox on (same as `--sandbox`) unless `--no-sandbox` is passed explicitly, in which case cradle warns `network policy has no effect without the sandbox — pi runs with no network isolation (--sandbox to enforce it)` and nothing is enforced. cradle doesn't echo the resolved posture itself — run with `--verbose` to drop nono's `--silent` flag and see its own capabilities banner (grants + network mode), or read the generated per-agent profile (`nono-profile.json` in the agent's state dir). nono **fails closed** — a malformed `network` key or a platform that can't enforce proxy filtering makes the run refuse to start rather than silently ship an unenforced allowlist.

### macOS Seatbelt escape hatch (`unsafe_macos_seatbelt_rules`)

Some tools need OS capabilities the conservative base profile denies. `nono.json` can append raw macOS Seatbelt rules — s-expressions merged verbatim after the base's rules (nono validates the syntax at load). Each one widens the OS sandbox, so audit them where they live: the folder's `nono.json` or the generated per-agent profile (`nono-profile.json` in the agent's state dir) — nono's own capabilities banner (shown with `--verbose`) never lists seatbelt rules. Ignored on Linux.

**Browser automation is the motivating case.** [agent-browser](https://agent-browser.dev/) + Chrome for Testing runs sandboxed under nono with a directory grant, a direct-child Unix socket grant, exactly two macOS rules, and Chrome's own `--no-sandbox` flag:

```json
{
  "filesystem": {
    "allow": ["~/.agent-browser"],
    "unix_socket_dir_bind": ["~/.agent-browser"]
  },
  "network": {
    "open_port": [0]
  },
  "unsafe_macos_seatbelt_rules": ["(allow mach-register)", "(allow iokit-open)"]
}
```

| Entry                                   | Why it's needed                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow ~/.agent-browser`                | agent-browser's state dir — downloaded Chrome, config, and daemon socket files.                                                                               |
| `unix_socket_dir_bind ~/.agent-browser` | Lets the CLI and daemon connect to and bind direct-child Unix sockets; without it, `connect()` returns `EPERM`.                                               |
| `open_port 0`                           | Lets the daemon connect to Chrome's random localhost DevTools port on macOS; without it, the CDP WebSocket returns `EPERM`.                                   |
| `(allow mach-register)`                 | Chrome's Crashpad handler registers a Mach service (`bootstrap_check_in org.chromium.crashpad.*`); the base profile denies it, so the browser process aborts. |
| `(allow iokit-open)`                    | Chrome opens IOKit user clients during startup even headless; without it the browser process crashes before serving CDP.                                      |

`unix_socket_dir_bind` is non-recursive. Point it only at a dedicated socket directory, never a broad parent such as `~` or `/tmp`. Port `0` is nono's macOS-only outbound localhost wildcard; Linux requires explicit ports. The two macOS rules are IPC/IOKit capabilities only — the filesystem and network boundaries stay intact, so the sandbox still denies an ungranted path (verified: a granted read succeeds, `~/some-secret` returns `Operation not permitted`). No grant for Chrome's own `~/Library/…/Chrome for Testing` dir is needed — its Crashpad-database `stat` failure under the sandbox is non-fatal noise.

Chrome's **own** nested sandbox can't initialize inside nono's seatbelt (macOS forbids nesting), so its child processes need `--no-sandbox`. On every sandboxed run, cradle generates and loads `agent-browser-nono-fallback.ts` before package and agent extensions. On macOS it appends `--no-sandbox` to `AGENT_BROWSER_ARGS`; on every platform it maps nono's dynamically injected `HTTPS_PROXY`/`HTTP_PROXY` to `AGENT_BROWSER_PROXY`. Explicit agent-browser proxy configuration still wins. Unsandboxed runs do not load the fallback, so Chrome keeps its own sandbox. See [`examples/browser`](../../examples/browser) for the complete folder.

An agent can declare `{ "sandbox": false }` in `nono.json` to opt out. Cradle then runs pi bare and warns on every run. An explicit `--sandbox` flag forces isolation back on.

## MCP servers

Cradle loads Pi’s built-in MCP, codemode, and tool-search extensions explicitly while keeping `--no-extensions` for other personal extensions. This requires Pi 1.4.0 or newer. Personal `~/.pi/agent/mcp.json` and trusted project `.pi/mcp.json` configurations remain available.

`mcp.json` in the agent folder adds session-local servers through a generated `mcp.ts` extension using `pi.registerMcpServer`. The file must contain an `mcpServers` object:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}
```

Pi validates each server and manages stdio/streamable HTTP connections, environment substitution, OAuth, and tool exposure. A rejected registration warns without preventing the other servers from loading. Relative server working directories and arguments use the session’s working directory, not the agent folder.

Personal and trusted project file configurations override agent registrations with the same server name, following Pi’s extension-registration rules. Agent registrations are session-local: `pi mcp list` does not show them. Use `/mcp` inside the Cradle session to inspect connections; server changes take effect on the next Cradle launch. File-level options such as `autoEnableCodemode` are not mapped from the agent file and warn as unsupported; configure them in Pi’s personal or project `mcp.json`.

MCP servers receive the run’s existing sandbox grants and network policy. Cradle does not widen them automatically. Disable built-in MCP for one run with `cradle run ./my-agent -- --no-mcp`. See [Pi’s MCP documentation](https://pi.dev/docs/latest/mcp) for server configuration fields.

See [`examples/mcp`](../../examples/mcp) for a complete agent.

## Build Targets

The build produces platform-specific standalone binaries in `dist/`:

- `cradle-macos-arm64`
- `cradle-macos-x64`
- `cradle-linux-x64`
- `cradle-linux-arm64`
- `cradle-windows-x64.exe`

## License

MIT
