---
{
  title: 'Aliases',
  description: 'Global agent aliases so you can start an agent by name from any working directory.',
  layout: 'index.11ty.js'
}
---

# Aliases

`cradle run <ref>` and `cradle task <action> <ref>` both accept a bare name instead of a path. A bare name is looked up in a global name → folder map at `~/.cradle/settings.json`, so agents you keep far from any project don't need a full path from every working directory:

```json
{
  "agents": {
    "my-agent": { "path": "~/dev/agents/my-agent/", "cwd": "~/dev/my-project/" }
  }
}
```

With that in place, `cradle run my-agent` works from anywhere and starts in `~/dev/my-project/`. `cwd` is optional; without it, the run starts in your terminal's current directory. Both `path` and `cwd` accept absolute paths, `~/`, or `$HOME/`. An incorrectly shaped `cwd` warns and falls back to the terminal directory without dropping the alias; a `cwd` that is not an existing directory stops the run before setup.

## Resolution

| Input                                      | Resolution                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `my-agent`                                 | Checked against the alias table first; falls back to the relative path `./my-agent` only when no alias is defined. |
| `./my-agent`, `../x`, `/abs/x`, `~/x`, `.` | Always a path — never looked up as an alias.                                                                       |

An alias name starts with a letter or digit and may also contain dots, hyphens, and underscores. Explicit paths skip the alias table.

The alias path resolves to an absolute path before the agent folder loads. `cradle run my-agent` and `cradle run ~/dev/agents/my-agent/` share the same state directory and agent ID. The alias's `cwd` sets the working directory and sandbox project grant for `cradle run my-agent`. [Task runs](tasks/) use the alias to find the agent folder and start Pi in the session's scratch directory.

## Shadowing

When an alias shadows a same-named directory in your current working directory, cradle warns and points at `./my-agent` as the escape hatch to reach the local directory instead of the alias.

When a bare name matches neither an alias nor a cwd-relative directory, the error names both misses so you know which lookup failed.

## Config is not state

`~/.cradle/settings.json`'s path derives from your home directory only, entirely apart from `CRADLE_STATE_DIR` (which controls where session history and generated extensions live — see [Commands](commands/)). Redirecting where state lives never silently moves where aliases are read from.

The global `settings.json` holds Cradle aliases. An agent folder's [`settings.json`](agent-folders/) configures model selection and extension packages. Cradle warns about keys it cannot use in either file.
