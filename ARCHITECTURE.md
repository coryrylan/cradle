# Architecture

## Your agent is a directory

A folder with a `SYSTEM.md` or `APPEND_SYSTEM.md` is a complete agent. Everything else — model config, skills, extensions, sandbox posture — is an optional file you add as the agent grows. The folder is static and portable; `cradle` is the runtime that reads it and launches the [pi](https://github.com/earendil-works/pi-mono) coding agent configured from it. Think of cradle as a pi agent switcher: one pi install, many agents, each defined entirely by its directory.

```
my-agent/
  SYSTEM.md          required*  replace pi's system prompt with the agent's role + instructions
  APPEND_SYSTEM.md   required*  append the agent's role + instructions to pi's default prompt
  settings.json      optional   pi-native settings (model selection)
  models.json        optional   pi-native custom provider definitions
  mcp.json           optional   pi-native MCP server definitions
  skills/            optional   markdown playbooks, loaded when relevant
  extensions/        optional   pi extensions: custom tools, commands, hooks
  nono.json          optional   sandbox posture
  tasks/             optional   headless prompts with optional cron timers
  subagents/         reserved   planned — delegated specialist agents
  channels/          reserved   planned — Slack/Discord/web surfaces
  connections/       reserved   planned — service auth for tools
```

`*` At least one of `SYSTEM.md` / `APPEND_SYSTEM.md` is required; a folder may ship both.

The sections below define the options Cradle uses from each file. Cradle reports unsupported keys in the agent folder's [`settings.json`](#settingsjson).

```sh
cradle run ./my-agent                        # launch pi as this agent; sandboxed when nono.json exists
cradle run ./my-agent --dry-run              # print the write plan + full command
cradle run ./my-agent --sandbox              # force sandboxing on (nono by default)
cradle run ./my-agent -- -p "prompt"         # everything after -- is forwarded to pi
```

`cradle run` starts Pi in your working directory by default. Both interactive and task transcripts live under `~/.cradle/agents/<name>-<hash>/sessions/`. Cradle's session-start extension reads Pi's active session directory and ID, creates `<session_id>/tmp/`, and exposes it as `$CRADLE_SESSION_TMP`. A resumed session reuses its scratch directory. [Task runs](#tasks) start Pi in that scratch directory.

## Global agent aliases

`cradle run <ref>` also accepts a bare name instead of a path. A bare name (no `/`, not `.`/`~`-led — see the resolution table below) is looked up in a global name → folder map at `~/.cradle/settings.json`, so `cradle run my-agent` works from any cwd instead of requiring a full path:

```json
{
  "agents": {
    "my-agent": { "path": "~/dev/agents/my-agent/", "cwd": "~/dev/my-project/" }
  }
}
```

| Input                                      | Resolution                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `my-agent`                                 | alias table first; falls back to the relative path `./my-agent` only when no alias is defined |
| `./my-agent`, `../x`, `/abs/x`, `~/x`, `.` | always a path — never an alias lookup                                                         |

The alias path resolves to an absolute path before `loadAgentFolder` sees it. A named interactive run uses its configured `cwd` when launched from outside that directory. Launches from the configured directory or any of its descendants keep the terminal's working directory. The effective working directory determines the sandbox's project grant. Optional `cwd` accepts absolute, `~/`, and `$HOME/` paths and must point to an existing directory. Interactive runs without an alias `cwd` use the terminal's working directory. Task runs start Pi in their session scratch directory.

`cradle run my-agent` and `cradle run ~/dev/agents/my-agent/` share the same state directory and `agentId`. When an alias shadows a same-named directory in your working directory, Cradle warns and suggests `./my-agent` to run the local folder. If neither lookup succeeds, the error names both misses.

**Config is not state.** `~/.cradle/settings.json`'s path derives from `home` only, entirely apart from `CRADLE_STATE_DIR` (which only ever means the state root described above, never the alias table) — redirecting where session history lives never silently moves where aliases are read from. The filename collides with an agent folder's own pi-native `settings.json`, but they are different files with different schema authorities: cradle owns the global one, so unknown keys there warn as schema errors; an agent folder's `settings.json` stays pi-schema — cradle never validates pi's keys, it warns only that keys it doesn't map won't reach pi.

## File-by-file

### `SYSTEM.md` / `APPEND_SYSTEM.md` (at least one required)

The agent's role, instructions, and personality in Markdown — pi's [system-prompt-file convention](https://pi.dev/docs/latest/usage#system-prompt-files), the same names pi discovers in `~/.pi/agent/` and `<project>/.pi/`. Two variants, mirroring pi:

- **`SYSTEM.md`** _replaces_ pi's default coding-assistant prompt (`--system-prompt <path>`). Use it when the agent should not carry pi's built-in assistant framing. Context files and skills are still appended by pi.
- **`APPEND_SYSTEM.md`** _appends_ to pi's default prompt (`--append-system-prompt <path>`). Use it to layer role and instructions on top of the built-in framing.

A folder may contain both files. Cradle passes each supplied file explicitly. Pi uses `SYSTEM.md` as the base and appends `APPEND_SYSTEM.md`. Each flag takes precedence over Pi's discovery of the corresponding file.

### `settings.json`

Cradle reads the model-selection keys from Pi's settings format.

```json
{
  "defaultProvider": "ollama",
  "defaultModel": "qwen3.6:27b-mlx",
  "defaultThinkingLevel": "low"
}
```

These are passed explicitly as `--provider`/`--model`/`--thinking`, so the machine's personal pi defaults never bleed into an agent run.

`settings.json` also supports pi's own npm-distributed extension mechanism:

```json
{
  "packages": [
    "npm:pi-example-tool",
    "npm:@scope/tool@1.2.0",
    { "source": "npm:pi-multi-tool", "extensions": ["extensions/*.ts", "!extensions/debug.ts"] }
  ],
  "npmCommand": ["npm"]
}
```

Only `npm:<name>[@<version>]` sources are supported — pi also accepts `git:`, `https://`, `ssh://`, and local-path sources, but cradle installs the package itself (agent runs pass `--no-extensions`, so pi's own package loader never runs for them), and those other source forms are warned and dropped rather than installed. Before the sandbox spawns, cradle installs each declared package into a private npm project at `<state>/npm` via the `npmCommand` prefix (a single command naming one of `npm`, `pnpm`, `yarn`, or `bun` — a folder can't supply arbitrary installer argv; default `npm`, so `npm install --ignore-scripts` — package lifecycle scripts never run on the host; reinstalled when the generated package manifest changes or `node_modules` is missing), then resolves each installed package's extensions into explicit `-e` flags — pi loads explicit `-e` paths even under `--no-extensions`.

Discovery mirrors pi's own order: the `package.json` `pi.extensions` entries (each a file, a directory of extensions, or a glob, with the manifest's own `!`/`+`/`-` overrides applied), else a convention `extensions/` directory, else a top-level `index.ts`/`index.js`. A directory contributes its top-level `*.ts`/`*.js` files plus each subdirectory's `index.ts`/`index.js` — the same shapes cradle discovers in an agent's own `extensions/`.

pi's [object form](https://pi.dev/docs/latest/packages#package-filtering) then filters what that discovery found: omit `extensions` to load everything the package declares, `[]` to load none, or list patterns — a plain glob includes, `!` excludes, `+` force-includes an exact path, `-` force-excludes one, all relative to the package root. `"autoload": false` inverts the default: nothing loads except what a pattern names. The sibling `skills`/`prompts`/`themes` filters parse but are warned as ignored — cradle delivers a package's extensions and nothing else, since a package's skills and prompt templates never reach a run under `--no-extensions --no-skills --no-prompt-templates`.

Any other pi-native setting (`theme`, `quietStartup`, `collapseChangelog`, …) has no effect in an agent folder: pi reads those keys from `~/.pi/agent/settings.json` and the project's `.pi/settings.json`, never from the folder, and exposes no CLI flags cradle could map them to — so cradle warns at start instead of silently dropping them.

### `models.json`

pi's native custom-provider format. Define self-hosted or OpenAI-compatible endpoints (Ollama, vLLM, SGLang) exactly as you would in `~/.pi/agent/models.json`; cradle registers each provider at launch via a generated extension. One normalization: models without a `cost` get pi's zero-cost default filled in — pi's own models.json loader defaults it, but the `registerProvider` extension API requires it.

### `mcp.json`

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

See [`examples/mcp`](./examples/mcp) for a complete agent.

### `skills/`

Skill directories containing `SKILL.md` ([Agent Skills](https://agentskills.io) format), passed to pi via `--skill`. Loaded only when relevant, so the agent gets focused guidance without carrying it in every prompt.

### `extensions/`

Full [pi extensions](https://github.com/earendil-works/pi-mono), passed through verbatim as `-e <file>`: top-level `extensions/*.ts` plus each subdirectory's `index.ts` — the same shapes pi discovers in `~/.pi/agent/extensions/`, so an extension written for your personal pi config drops in unchanged. One mechanism covers everything the runtime can grow: model-callable tools (`pi.registerTool`), `/commands`, permission gates, event interception, custom providers, custom rendering.

A model-callable tool is the everyday case:

```ts
// extensions/get-time/index.ts
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'get-time',
    label: 'Get time',
    description: 'Get the current local time',
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: 'text' as const, text: new Date().toString() }], details: {} };
    }
  });
}
```

Cradle loads Pi's MCP built-ins first, then generated provider and MCP registrations, the nono fallback when sandboxed, and the session workspace extension. Host terminal hooks and package extensions load before the agent's own extensions.

**An agent folder is code.** Extensions execute with the pi process's permissions — the nono sandbox contains them at the OS boundary, but inside it they are unrestricted. Treat a third-party agent folder with the same scrutiny as a repo you'd run.

### `nono.json`

Place `nono.json` in the agent root alongside the system prompt.

An agent runs inside the [nono](https://github.com/nolabs-ai/nono) sandbox when it declares `nono.json`, read-write on your cwd and read on the agent folder. Without that file, cradle runs bare `pi` and prints an OS-isolation warning. The file widens or tightens the sandbox posture declaratively:

```json
{
  "network": { "block": true },
  "filesystem": {
    "read": ["~/data"],
    "write": [],
    "allow": ["~/scratch"]
  }
}
```

The `filesystem` block supports `read`, `write`, `allow`, `unix_socket`, and `unix_socket_dir_bind`. `unix_socket` grants connect-only access to individual socket paths, with `~`/`$HOME` expanded and duplicate paths removed when merged with host integration grants. `unix_socket_dir_bind` permits connect and bind only for direct-child Unix socket paths; keep it scoped to a dedicated directory rather than a broad parent such as `~` or `/tmp`.

Within a sandboxed run, network is **open by default**. The `network` block mirrors nono's canonical profile keys — `block` (deny all outbound), `allow_domain` (host allowlist; presence flips nono to default-deny), `open_port`/`listen_port` (localhost/listen TCP; `open_port: [0]` allows any outbound localhost port on macOS), `network_profile` (named nono policy) — and is folded into the generated profile, enforced by nono's proxy (verified on macOS Seatbelt). An `allow_domain` allowlist blocks localhost too, so a local-model agent must list `localhost` and its `open_port`. Precedence: `--offline` (full block) > `--allow-host <host>` (repeatable allowlist) > `nono.json` `network` > open. nono **fails closed**: a malformed `network` key or an unenforceable platform makes the run refuse to start, so cradle never ships a do-nothing allowlist. `--offline`/`--allow-host` request a network policy, and a policy is only enforceable inside the sandbox, so either flag forces the sandbox ON (same as `--sandbox`) unless `--no-sandbox` is passed explicitly — in that case cradle warns `network policy has no effect without the sandbox — pi runs with no network isolation (--sandbox to enforce it)` and runs pi bare.

The optional `command_policies` object is copied into the generated profile, preserving nested values and array order. nono validates and enforces the command rules for each sandboxed run. See the [command policy example](./projects/docs/src/sandbox/index.md#command-policies).

On macOS, a folder can also append raw Seatbelt rules for capabilities the conservative base denies:

```json
{
  "unsafe_macos_seatbelt_rules": ["(allow mach-register)", "(allow iokit-open)"]
}
```

Each entry is an s-expression merged verbatim after the base profile's rules (Seatbelt is last-match-wins). cradle shape-checks that each is parenthesized (warn-and-drop otherwise, like a malformed grant), and nono validates the syntax at profile load. All rules are merged into the generated nono profile; audit an agent folder's `nono.json` and the written profile to review them — each one widens the OS sandbox, so a third-party folder shipping them deserves scrutiny. Ignored on Linux. These two rules are the seatbelt half of what lets [agent-browser](https://agent-browser.dev/) + Chrome for Testing run **sandboxed**: `mach-register` for Chrome's Crashpad Mach handshake and `iokit-open` for the IOKit user clients it opens at startup. The complete recipe grants `allow` and `unix_socket_dir_bind` on `~/.agent-browser`, sets `open_port: [0]` for Chrome's random localhost DevTools port, then launches Chrome with `--no-sandbox` — its own nested sandbox can't initialize inside nono's seatbelt (macOS forbids nesting). The filesystem/network boundaries stay fully enforced either way. See the CLI README and [`examples/browser`](./examples/browser) for the complete recipe.

An agent that _still_ cannot run sandboxed can declare the opt-out in the same file:

```json
{
  "sandbox": false
}
```

Sandbox precedence: `--no-sandbox` disables isolation; `--sandbox` forces it on; otherwise `nono.json` controls it. Restrictive network flags (`--offline`/`--allow-host`) force isolation when the folder has not enabled it. With no sandbox configuration or restrictive flags, cradle runs bare `pi` with an OS-isolation warning. `--sandbox` uses the folder’s grants when present.

Cradle doesn't keep a shared global nono profile. On each run it **generates a per-agent profile** into `~/.cradle/agents/<id>/nono-profile.json` — the embedded `cradle-pi` base (which `extends` nono's built-in `default`, pulls the `node_runtime`, `git_config`, and `unlink_protection` groups, and grants the mise/pi/gh/`say` paths every agent needs) merged with this run's grants: your cwd, the agent folder, the state dir, the `nono.json` `read`/`write`/`allow`/`unix_socket`/`unix_socket_dir_bind` entries above (`~`/`$HOME` expanded), and any `unsafe_macos_seatbelt_rules` (appended after the base's). When the cwd is a linked git worktree or submodule checkout, the `.git` pointer file's resolved shared git dir is granted too — without it every sandboxed git command (and any project hook shelling out to git) fails with `fatal: not a git repository`, since the real git dir lives outside the cwd. Cradle then runs `nono run --silent --profile ~/.cradle/agents/<id>/nono-profile.json …` by default (silent mode suppresses nono's startup banner); `--verbose` drops `--silent` to show nono's capabilities banner, and cradle prints `🔒 Sandbox Active` on silent sandboxed runs. So an agent's entire sandbox posture is described by its own directory — nothing is stored globally, and each agent gets a distinct profile (no cross-agent collisions). The resolved `network` posture is baked into the profile's `network` block too (no `--block-net` flag). Grant `allow`/`read`/`write` paths tightly: nono refuses to start if a grant overlaps its own state root (`~/.local/state/nono`), so never grant `/Users` or `~/`.

### Tasks

Each `tasks/<name>.md` defines a headless Markdown prompt. A task with `cron` can fire on a timer. A task without `cron` runs on demand via `cradle task run`. Frontmatter is optional. If the file begins with `---`, Cradle requires a closing fence, a mapping using only the keys below, and a non-empty string for `cron` when present. Cradle warns and skips invalid tasks.

```yaml
---
name: Daily brief
description: Summarize today's priorities.
cron: '0 9 * * 1-5'
---
```

| Key           | Required | Meaning                                                                                               |
| ------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `cron`        | no       | five-field expression, or an `@hourly` / `@daily` / `@weekly` / `@monthly` / `@yearly` macro          |
| `name`        | no       | display label for `cradle task list` and the Pi session name. Defaults to the filename without `.md`. |
| `description` | no       | shown in `cradle task list`                                                                           |

Cradle trims the Markdown body to form the prompt and skips empty prompts. The filename without `.md` identifies the task and becomes part of its OS timer name. It must start with a letter or digit and may also contain dots, hyphens, and underscores. The agent's `skills/` directory is available to task runs.

Every task run generates a fresh session ID, passes it to Pi as `--session-id`, and creates `sessions/<session_id>/tmp/` before launching Pi there. Timers start Cradle in the agent's `tasks/` log directory and use the same task launch path. Pi receives `--no-context-files` because its cwd is inside the agent state directory. Sandboxed tasks use the regular grants for that cwd and the agent state directory.

Pi saves task transcripts in the agent's shared `sessions/` directory. The workspace extension exposes the task's scratch directory as `$CRADLE_SESSION_TMP`. Arguments after `cradle task run <dir> <name> --` reach Pi before the task prompt. Cradle reserves session selection and storage flags for task runs.

`cradle task install` writes timers for scheduled tasks and removes leftover timers for manual tasks. launchd and systemd invoke `cradle task run <folder> <name>` and append output to `~/.cradle/agents/<id>/tasks/<name>.log`. Timer removal uses the agent ID and task name. Cradle confirms ownership from the launchd arguments, the systemd service command, or the systemd timer's recorded agent path.

```sh
cradle task list ./my-agent                # tasks, cron, next fire, timer status
cradle task install ./my-agent             # reconcile native OS timers with task files
cradle task run ./my-agent daily-report    # fire once now, in the foreground
cradle task remove ./my-agent              # unload + delete
```

Editing a task file leaves its installed timer on disk. `cradle task list` compares scheduled timers with their installed files, marks leftover timers for manual tasks as `stale`, and shows deleted tasks' timers as `orphaned` with a removal command. Bulk install and remove clean up orphans. Windows supports listing and task runs, and shows scheduled timers as unsupported.

Two cron expressions are rejected rather than silently mistranslated: one constraining both day-of-month and day-of-week (cron ORs those two fields, while launchd and systemd both AND them), and one whose launchd calendar expansion would exceed 500 entries.

## How cradle composes the pi invocation

Cradle translates the folder into explicit pi flags — never into files inside `~/.pi/agent`:

| Agent folder                      | pi mechanism                                                                              |
| --------------------------------- | ----------------------------------------------------------------------------------------- |
| `SYSTEM.md`                       | `--system-prompt <path>` (replaces pi's default prompt)                                   |
| `APPEND_SYSTEM.md`                | `--append-system-prompt <path>` (appends to it)                                           |
| `settings.json` model keys        | `--provider` / `--model` / `--thinking`                                                   |
| `mcp.json`                        | generated `-e` extension → `pi.registerMcpServer(…)`                                      |
| `models.json`                     | generated `-e` extension → `pi.registerProvider(…)`                                       |
| `settings.json` `packages`        | per-agent npm install → each package's selected extensions as `-e`                        |
| `skills/`                         | `--skill <dir>`                                                                           |
| `extensions/`                     | `-e <file>` per extension, verbatim, loaded last                                          |
| `tasks/<name>.md`                 | `--session-id <id> --no-context-files --print --name <label> --no-approve -- <prompt>`    |
| session history                   | `--session-dir ~/.cradle/agents/<id>/sessions`                                            |
| isolation from personal pi config | `--no-extensions --no-skills --no-prompt-templates` (host terminal hooks load explicitly) |

Generated extensions land in `~/.cradle/agents/<id>/extensions/` (regenerated every run) with the agent folder's absolute paths baked in as constants.

### Why argv composition instead of `PI_CODING_AGENT_DIR`

Cradle passes Pi its configuration through explicit arguments and extension paths. This lets every agent use the same Pi installation and keeps its prompts and extensions in the agent folder.

- Pi uses its personal configuration directory for settings such as theme, authentication, and project trust. Cradle passes any agent-defined provider, model, and thinking level as flags.
- Cradle loads the agent's package extensions through explicit `-e` flags. Pi's automatic personal extension and package discovery is disabled.
- Cradle passes `--no-context-files` whenever Pi starts inside the agent's state directory, including for every task run.

The mise env override breaks the argv-only rule on purpose: sandboxed runs export `MISE_CACHE_DIR=~/.cradle/agents/<id>/mise-cache`. The generated per-agent profile deliberately denies the shared `~/Library/Caches/mise` — a poisoned `bin_paths` cache written there would redirect which binaries the user's later, unsandboxed mise execs resolve to, invisibly and machine-globally. Without an override, every sandboxed `mise exec` (which pi/nono resolution can trigger via mise shims) fails to write that cache and spams `mise WARN failed to write cache file`. Pointing `MISE_CACHE_DIR` at a private cache inside the already-granted state dir instead gives mise a location it can write to — warnings gone, cache works — without ever exposing the shared host cache to a sandboxed process. mise creates the directory itself; cradle never pre-creates or wipes it. This doesn't undermine the argv rationale above: it configures mise, not pi, and pi's own configuration stays entirely on argv. The failure mode if this env var were ever stripped is benign — mise falls back to the shared cache and the warnings return, nothing breaks.

## Host terminal integrations

Herdr and Moshi are host integrations rather than agent capabilities. For
interactive runs, cradle discovers only their installed Pi entry files:
`herdr-agent-state.ts` and `moshi-hooks.ts` in the personal Pi `extensions/`
directory (`PI_CODING_AGENT_DIR` overrides `~/.pi/agent`). An integration loads
through explicit `-e` only when its daemon socket exists. Herdr also requires
its pane environment. Other personal extensions remain excluded.

The generated nono profile grants connect access to those exact Unix socket
files via `filesystem.unix_socket`, without directory writes or bind access.
Custom socket locations follow `HERDR_SOCKET_PATH`, `MOSHI_SOCKET_PATH`, and
Moshi's platform defaults. Missing hooks or daemons are skipped. Installed hook
files receive individual read grants, including custom Pi homes and symlink targets.
The host wrapper receives `HERDR_AGENT=pi` inside Herdr so foreground detection
can identify Pi behind nono. This configures the terminal, not Pi.

Native hook reporting is supported on macOS and Linux.

## Planned folder entries

- `subagents/` for delegated specialist agents
- `channels/` for running an agent through Slack, Discord, Teams, or the web
- `connections/` for tool authentication

These entries are planned as generated or pass-through Pi extensions.
