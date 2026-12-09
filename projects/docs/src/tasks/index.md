---
{
  title: 'Tasks',
  description: 'Headless prompts defined in the agent folder, with optional native OS timers.',
  layout: 'index.11ty.js'
}
---

# Tasks

Each `tasks/<name>.md` defines a headless prompt. Add `cron` to make it a scheduled task, or omit it to make a manual task that runs on demand.

```yaml
---
name: Daily brief
description: Summarize today's priorities.
cron: '0 9 * * 1-5'
---
```

Everything below the closing `---` is the prompt, verbatim.

| Key | Required | Meaning |
| --- | --- | --- |
| `cron` | no | non-empty five-field expression or a macro such as `@daily`. Omit it for a manual task. |
| `name` | no | display label for `cradle task list` and the session name; defaults to the filename |
| `description` | no | optional; shown in `cradle task list` as its own `description:` line, omitted when absent |

A manual task can omit the frontmatter block entirely. Cradle uses the whole Markdown file as the prompt when its first line is plain Markdown.

The filename is the task's identity — `daily-report.md` is the task `daily-report` — so it must be a bare name: letters, digits, `.`, `-`, `_`. It becomes a launchd label and a systemd unit name, which is why the shape is enforced.

Cradle warns and skips a task with unclosed or malformed frontmatter, unknown frontmatter keys, or an empty or non-string `cron`. It continues loading the other tasks.

## Commands

```sh
cradle task list ./my-agent                # tasks, cron, next fire, timer status
cradle task install ./my-agent             # reconcile timers with task files
cradle task install ./my-agent --dry-run   # preview writes and removals
cradle task run ./my-agent daily-report    # fire once now, in the foreground
cradle task run ./my-agent daily-report --dry-run # preview the working directory and launch
cradle task run ./my-agent daily-report -- --thinking low # forward a Pi flag
cradle task remove ./my-agent              # unload + delete
cradle task remove ./my-agent daily-report # unload + delete one task
```

Every subcommand takes the same agent reference `cradle run` does, so a [global alias](../aliases/) works in place of a path:

```sh
cradle task list assistant
cradle task install assistant
```

The alias is resolved to an absolute path *before* the timer is written, and that absolute path is what the timer records. An installed task keeps firing correctly even if you later rename the alias or remove it from `~/.cradle/settings.json`.

### Timer status

`cradle task list` shows the timer status for each task. Scheduled tasks also show the cron expression, next fire time, and timer launch directory. Manual tasks omit the `cron:` and `cwd:` lines.

| `timer:` | Meaning |
| --- | --- |
| `installed` | the installed timer matches the current configuration |
| `stale` | the installed timer still uses an older configuration |
| `not installed` | the task has a cron expression and its timer is absent |
| `none (manual)` | the task has neither a cron expression nor a timer |
| `orphaned` | a timer remains after its task file was deleted |
| `unsupported on this platform` | the task has a cron expression on a platform without a timer backend |

When you edit `cron`, the old timer keeps firing until you run `cradle task install`. For stale scheduled tasks, `list` labels the computed time `next after install`. If you remove `cron`, the task shows as `stale` while any of its timer files remain.

`cradle task install` writes timers for scheduled tasks and removes leftover timers for manual tasks. An install with no task name also removes orphaned timers. `--dry-run` previews writes and removals. Naming a manual task with no leftover timer succeeds with a warning. For an orphan, `list` shows the `cradle task remove` command. `cradle task remove` with no name removes all of the agent's timers, including orphans.

`cradle task run` uses the task's body as the prompt. A run started from a terminal keeps its launch cwd. Timer install creates `~/.cradle/agents/<agent_id>/tasks/<name>/work/`, where that task's timer launches. `list` and `install --dry-run` show the timer cwd. Whenever the launch cwd is inside the agent's state directory, Cradle passes `--no-context-files` to Pi. Other working directories use Pi's normal context discovery.

## What a task run can do

Task runs use the same sandbox grants as regular runs. The sandbox grants read and write access to the launch cwd and the agent's state directory, including the session scratch directory. For a report that needs to land outside those directories, name its destination in the prompt and grant write access to that path in `nono.json`.

Skills need no wiring. The agent's own `skills/` directory is already loaded, so a task body names a skill exactly as you would in an interactive turn.

Each task run starts a fresh Pi conversation and saves its transcript under `~/.cradle/agents/<agent_id>/tasks/<name>/sessions/`. Scratch lives in that directory under `<session_id>/tmp/` and is available to shell commands as `$CRADLE_SESSION_TMP`. At launch, Cradle removes entries from the task's sessions directory whose last modification was more than 14 days ago. Interactive sessions and scratch stay under the agent's top-level `sessions/`. Timers append output to `~/.cradle/agents/<agent_id>/tasks/<name>.log`.

Task runs pass `--print` and `--no-approve` for unattended execution. Add `--` after the task name to forward Pi flags before the prompt. Cradle reserves session selection and storage flags for task runs.

## Cron expressions

Each field accepts `*`, a number, a range (`1-5`), a step (`*/15`, `0-30/10`), or a comma-separated list. Month and day names work too, case-insensitively: `0 9 * * mon-fri`.

| Expression | Fires |
| --- | --- |
| `0 9 * * *` | every day at 09:00 |
| `0 9 * * 1-5` | weekdays at 09:00 |
| `*/15 * * * *` | every 15 minutes |
| `0 0 1 * *` | midnight on the 1st of each month |
| `@daily` | midnight every day |

Two expressions are rejected outright rather than silently mistranslated:

- **Both day-of-month and day-of-week constrained**, such as `0 0 1 * 1`. Cron treats those two fields as OR — "the 1st, *or* any Monday" — while launchd and systemd both AND them. Neither timer can express the OR, so cradle refuses the expression instead of installing a timer that fires on the wrong days.
- **An expression whose launchd expansion exceeds 500 calendar entries.** launchd has no step syntax, so a step has to be expanded into one entry per occurrence; a pathological expression would otherwise write a multi-megabyte plist.

## macOS

`cradle task install` writes and loads one LaunchAgent per scheduled task:

```text
~/Library/LaunchAgents/com.cradle.<agent-id>.<task>.plist
```

launchd is used rather than cron because it runs a missed calendar job after the Mac wakes, where cron silently skips it. The plist records an absolute path to the `cradle` binary and an explicit `PATH`, because launchd loads no shell profile.

```sh
launchctl print gui/$(id -u)/com.cradle.<agent-id>.<task>   # inspect a loaded task
```

## Linux

One `.service` and `.timer` pair per scheduled task:

```text
~/.config/systemd/user/cradle-<agent-id>-<task>.service
~/.config/systemd/user/cradle-<agent-id>-<task>.timer
```

The timer sets `Persistent=true`, systemd's equivalent of launchd's wake catch-up: a run missed while the machine was off fires once on next boot.

```sh
systemctl --user list-timers                    # inspect loaded tasks
```

User timers only fire while you have an active session unless lingering is enabled. `cradle task install` checks this and prints the fix if it is off:

```sh
loginctl enable-linger $USER
```

## Windows

`cradle task run` and `cradle task list` work on Windows. Scheduled tasks show `timer: unsupported on this platform`. Timer installation and removal require launchd on macOS or systemd on Linux.
