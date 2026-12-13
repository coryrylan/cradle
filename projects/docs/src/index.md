---
{ title: 'Cradle', description: 'A runtime for portable Pi agents defined as folders.', layout: 'index.11ty.js' }
---

# Cradle

<h2 nve-text="heading muted">Your agent as a directory. One pi install, many agents.</h2>

```
my-agent/
  extensions/         optional   pi extensions: custom tools, commands, hooks
  skills/             optional   markdown playbooks, loaded when relevant
  tasks/              optional   headless prompts with optional cron timers
  nono.json           optional   sandbox posture
  settings.json       optional   pi-native settings (model selection, packages)
  models.json         optional   pi-native custom provider definitions
  mcp.json            optional   pi-native MCP server definitions
  SYSTEM.md           required*  replace Pi's system prompt
  APPEND_SYSTEM.md    required*  append to Pi's system prompt
```

`*` Include at least one system prompt file.

```sh
curl -fsSL https://coryrylan.github.io/cradle/install.sh | bash
```

```sh
cradle run ./my-agent
```

Cradle makes it easy to create custom [Pi Agents](https://pi.dev/) via a folder with a `SYSTEM.md` or `APPEND_SYSTEM.md`. Everything else (model config, skills, extensions, sandbox posture) is an optional file you add as the agent grows. `cradle` is the runtime that reads that folder and launches the [pi](https://github.com/earendil-works/pi-mono) coding agent configured from it. Add `nono.json` to sandbox the agent with [nono](https://github.com/nolabs-ai/nono).
