---
{ title: 'Commands', description: 'The cradle run, task, and doctor command reference.', layout: 'index.11ty.js' }
---

# Commands

`cradle` has three commands: `run`, which launches an agent, `task`, which runs headless prompts and manages their timers, and `doctor`, which checks your setup.

## Usage

```sh
cradle --version
cradle doctor                         # check pi (required), nono/mise (recommended) on PATH, with versions
cradle run ./my-agent               # run an agent folder with pi; sandboxed when nono.json exists
cradle run my-agent                 # run a name from ~/.cradle/settings.json instead of a path
cradle run . --offline              # block all outbound network (exfil protection)
cradle run . --allow-host api.example.com  # restrict network to these hosts (repeatable)
cradle run . --no-sandbox           # run pi directly (debug)
cradle run . --dry-run -- --resume  # print the write plan + command; forward `--resume` to pi

cradle task list ./my-agent              # tasks, cron, next fire, timer status
cradle task install ./my-agent           # reconcile native OS timers with task files
cradle task install ./my-agent --dry-run # preview timer writes and removals
cradle task run ./my-agent daily-report  # fire one task now, in the foreground
cradle task remove ./my-agent daily-report # unload and delete one timer
```

## How `cradle run` works

`cradle run` starts Pi in your current working directory by default. A [global alias](aliases/) can set a startup `cwd` for named runs. The agent folder defaults to `.`. `--dry-run` prints the planned writes, working directory, and command without launching Pi or checking for `pi` and `nono`.

Everything after `--` is forwarded verbatim to `pi`. Use it for `pi`'s own flags, like `--resume` or `-p "prompt"`, without cradle trying to interpret them.

Cradle stores generated extensions and Pi transcripts under `~/.cradle/agents/<name>-<id>/`. Set `CRADLE_STATE_DIR` to change the `~/.cradle` state root. Each Pi session gets a scratch directory at `sessions/<session_id>/tmp/`, available as `$CRADLE_SESSION_TMP`. A resumed session reuses that directory. [Task runs](tasks/) start in their own fresh scratch directory.

## MCP servers

Cradle enables Pi’s built-in MCP, codemode, and tool-search support. Add `mcp.json` to an agent folder to register its servers; personal and trusted project MCP configurations also apply. Use `/mcp` inside the session to inspect connections. Pass `-- --no-mcp` to disable built-in MCP for one run. See [Agent Folders](agent-folders/) for configuration and precedence.

## Herdr and Moshi

On macOS and Linux, `cradle run` automatically loads your installed Herdr and Moshi Pi hooks when their daemon sockets exist. Run agents normally inside Herdr; no per-agent extension copies or extra `-e` arguments are required. Other personal Pi extensions remain disabled.

Cradle reads `herdr-agent-state.ts` and `moshi-hooks.ts` from `~/.pi/agent/extensions/` (`PI_CODING_AGENT_DIR` overrides the Pi directory). Herdr requires its pane environment and `HERDR_SOCKET_PATH`; Moshi follows `MOSHI_SOCKET_PATH` or its platform socket location. Install Herdr's Pi integration with `herdr integration install pi`, and install Moshi's Pi hook through moshi-hook.

Nono receives connect-only access to the exact socket files. The generated profile records those grants, and `--dry-run` shows the loaded hooks and Herdr detection hint. Task runs skip these integrations.

## Flags

| Flag                            | Effect                                                                                                                                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--offline`                     | Block all outbound network for this run. Requesting a network policy only means something inside the sandbox, so this forces the sandbox on too (same as `--sandbox`) unless `--no-sandbox` is also passed. |
| `--allow-host <host>`           | Restrict outbound network to the given host. Repeatable. Forces the sandbox on, same as `--offline`.                                                                                                        |
| `--no-sandbox`                  | Run `pi` directly, without a sandbox wrapper. Useful for debugging. Combined with `--offline`/`--allow-host`, cradle warns the policy has no effect and runs with no network isolation.                     |
| `--sandbox`                     | Force sandboxing on when no `nono.json` enables it or the folder opts out.                                                                                                                             |
| `--dry-run`                     | Print the write plan and composed command; don't spawn anything.                                                                                                                                            |
| `--verbose`                     | Drop `nono`'s `--silent` flag to show its capabilities banner.                                                                                                                          |
| `-- <args>`                     | Forward everything after `--` to `pi` verbatim.                                                                                                                                                             |

See [Sandbox](sandbox/) for how `--offline`, `--allow-host`, `--no-sandbox`, and a folder’s `nono.json` interact.

## Doctor

`cradle doctor` checks `pi`, `nono`, `mise`, and the timer manager on macOS or Linux. It reports resolved paths and any available versions. Its exit code is nonzero when `pi` is missing.
