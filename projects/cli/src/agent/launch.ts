// Compose pi argv and optional nono wrapping with host environment overrides.

import { join } from 'node:path';

import { AGENT_BROWSER_NONO_FALLBACK_EXTENSION_FILE } from './extensions/agent-browser-nono-fallback.js';
import { MCP_EXTENSION_FILE } from './extensions/mcp.js';
import { SESSION_WORKSPACE_EXTENSION_FILE } from './extensions/session-workspace.js';
import type { AgentFolder } from './folder.js';
import type { TerminalIntegrations } from './terminal-integrations.js';

export interface LaunchSpec {
  readonly folder: AgentFolder;
  /**
   * The resolved per-agent state root this launch was projected from
   * (`agent/state.ts`'s `stateDirFor`) — the parent of the three paths below.
   * argv composition reads those concrete paths, never this root, so the argv
   * names the directories `commands/run.ts` prepares for the launch.
   */
  readonly stateDir: string;
  /**
   * Where generated extensions are written, derived in `commands/run.ts`
   * from `agent/state.ts`'s `statePaths`.
   */
  readonly extensionsDir: string;
  /** Storage for the interactive or task-specific Pi sessions. */
  readonly sessionsDir: string;
  /** Skip context discovery when the launch cwd lives inside the agent state directory. */
  readonly noContextFiles?: boolean;
  /**
   * Where sandboxed runs point `MISE_CACHE_DIR` (see `composeEnv`), sourced
   * from the plan's `statePaths` derivation like `extensionsDir`/`sessionsDir`.
   */
  readonly miseCacheDir: string;
  /** Whether nono wraps this launch. */
  readonly sandbox: boolean;
  readonly passthrough: readonly string[];
  /** Resolved path, or bare `nono` for dry-run previews. */
  readonly nonoBin: string;
  /**
   * Resolved path (mise-shim fallback included, see `util/which.ts`), or bare
   * `pi` for dry-run previews. Used consistently whether or not the run is
   * nono-sandboxed — the generated profile already grants read on the mise
   * install tree (see `nono/cradle-pi.json`), so the absolute path resolves
   * inside the sandbox too; a bare `pi` only resolves on whatever PATH the
   * spawning process happens to have, which is exactly the gap a fresh
   * mise-only install falls into.
   */
  readonly piBin: string;
  /** Abs path of the generated per-agent nono profile; used only when `sandbox` is true. */
  readonly profilePath: string;
  /**
   * When true, nono runs without `--silent` so its capabilities banner
   * (effective grants + network disclosure) prints; default is silent — the
   * generated profile file and `--verbose` are the audit surfaces.
   */
  readonly verbose?: boolean;
  /**
   * Abs paths of the pi extension entry files resolved from settings.json's
   * `packages` (see `./packages.js`), installed into `<stateDir>/npm` by
   * `commands/run.ts`. Absent/empty on the argv-only preview used for
   * `--dry-run` (packages resolve at install time, after the preview is
   * printed) and on folders that declare no packages.
   */
  readonly packageEntries?: readonly string[];
  /**
   * Discovered host terminal hook extensions and their sockets, plus any foreground-detection
   * env (`HERDR_AGENT`). Always present: `getTerminalIntegrations` yields empty arrays and an
   * empty env when nothing is installed, on Windows, or for a task run.
   */
  readonly terminalIntegrations: TerminalIntegrations;
}

/**
 * The system-prompt flags for a folder: `--system-prompt <SYSTEM.md>` (replaces
 * pi's default prompt) and/or `--append-system-prompt <APPEND_SYSTEM.md>`
 * (appends to it). pi reads a flag value as a file when it's an existing path,
 * so cradle passes the paths explicitly (pi can't discover either file in an
 * arbitrary folder). Both ride together when the folder ships both — pi uses
 * SYSTEM.md as the base with APPEND_SYSTEM.md appended — and `loadAgentFolder`
 * guarantees at least one path is non-null, so this is never empty.
 */
function composeSystemPromptArgs(folder: AgentFolder): string[] {
  const args: string[] = [];
  if (folder.systemFilePath !== null) args.push('--system-prompt', folder.systemFilePath);
  if (folder.appendSystemFilePath !== null) args.push('--append-system-prompt', folder.appendSystemFilePath);
  return args;
}

/**
 * Build the bare pi argv. `passthrough` lands last so user-passed flags win
 * under pi's last-wins parsing. The `-e` order is load-bearing:
 * MCP built-ins load explicitly because --no-extensions disables them too.
 * Generated providers and MCP registrations precede the nono-only agent-browser
 * host-socket fallback, installed host terminal hooks, resolved package entries,
 * then the agent's own
 * `extensions/` files — which load with the agent's providers registered,
 * nono subprocess compatibility configured, and any package-provided tools
 * already available, since the agent's own extensions may depend on them.
 */
export function composePiArgv(spec: LaunchSpec): string[] {
  const { folder } = spec;
  const { settings } = folder;
  const argv = [
    spec.piBin,
    ...composeSystemPromptArgs(folder),
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    ...(spec.noContextFiles ? ['--no-context-files'] : []),
    ...['mcp', 'codemode', 'tool-search'].flatMap(name => ['-e', `builtin:${name}`])
  ];
  if (folder.providersJson !== null) argv.push('-e', join(spec.extensionsDir, 'providers.ts'));
  if (folder.mcpServersJson !== null) argv.push('-e', join(spec.extensionsDir, MCP_EXTENSION_FILE));
  if (spec.sandbox) argv.push('-e', join(spec.extensionsDir, AGENT_BROWSER_NONO_FALLBACK_EXTENSION_FILE));
  argv.push('-e', join(spec.extensionsDir, SESSION_WORKSPACE_EXTENSION_FILE));
  for (const extension of getExtensionFiles(spec)) argv.push('-e', extension);
  if (folder.skillsDir !== null) argv.push('--skill', folder.skillsDir);
  if (settings.defaultProvider !== undefined) argv.push('--provider', settings.defaultProvider);
  if (settings.defaultModel !== undefined) argv.push('--model', settings.defaultModel);
  if (settings.defaultThinkingLevel !== undefined) argv.push('--thinking', settings.defaultThinkingLevel);
  argv.push('--session-dir', spec.sessionsDir);
  argv.push(...spec.passthrough);
  return argv;
}

function getExtensionFiles(spec: LaunchSpec): ReadonlySet<string> {
  return new Set([
    ...spec.terminalIntegrations.extensionFiles,
    ...(spec.packageEntries ?? []),
    ...spec.folder.extensionFiles
  ]);
}

/**
 * Compose host environment overrides: private MISE_CACHE_DIR for nono, plus
 * HERDR_AGENT=pi when running inside a Herdr pane with or without sandboxing.
 *
 * The generated profile denies the shared `~/Library/Caches/mise` on purpose
 * — a poisoned `bin_paths` cache would redirect which binaries the user's
 * later UNSANDBOXED mise execs resolve to, invisibly and machine-globally.
 * Without this override, every sandboxed `mise exec` spams `mise WARN failed
 * to write cache file` because it can't write there. Pointing `MISE_CACHE_DIR`
 * at a private cache inside the already-granted state dir instead lets mise
 * cache writes succeed (no warnings, working cache) while the shared host
 * cache stays untouched; mise creates the directory itself, cradle never
 * pre-creates or wipes it. Unsandboxed runs produce `{}` and keep the shared
 * host mise cache — no override needed since there's no sandbox denial to work
 * around.
 *
 * This deliberately overrides any user-set `MISE_CACHE_DIR` for sandboxed
 * runs — the profile wouldn't grant a custom location either, so honoring one
 * would just trade the warning spam for a silent cache-write failure. It is
 * one of cradle's host-only exceptions to argv-only composition (see the module
 * header and `ARCHITECTURE.md`'s "Why argv" section): this configures mise,
 * not pi, so it doesn't touch the argv-survives-sandboxing rationale that
 * motivates keeping pi's own configuration on argv. The failure mode if this
 * env var were ever stripped is benign — mise falls back to the shared cache
 * and the warnings return, nothing breaks.
 */
export function composeEnv(spec: LaunchSpec): Record<string, string> {
  return {
    ...(spec.sandbox ? { MISE_CACHE_DIR: spec.miseCacheDir } : {}),
    ...spec.terminalIntegrations.env
  };
}

/**
 * Build the argv for `nono run … -- pi …` when sandboxed, or bare pi otherwise.
 *
 * All filesystem grants (cwd, agent dir, state dir, and the agent's own
 * `nono.json` entries) AND the network posture live inside the
 * generated per-agent profile at `spec.profilePath` — see `nono/profiles.ts`.
 * The wrapper is `nono run --silent --profile <file>` by default (silent mode
 * suppresses nono's startup banner); `--verbose` omits `--silent` to show the
 * capabilities banner, and cradle prints `🔒 Sandbox Active` on silent runs.
 * No per-flag network posture — it all lives in the profile.
 *
 * Both `spec.nonoBin` and `spec.piBin` are resolved paths (mise-shim fallback
 * included), never bare names: cradle spawns `nonoBin` directly, and a
 * freshly mise-installed nono may not be on PATH yet; `piBin` is passed
 * through to nono as plain argv (`-- <piBin> …`), and nono execs it *inside*
 * the sandbox, where the resolved absolute path resolves fine against the
 * mise install tree the base profile already grants read on (see
 * `nono/cradle-pi.json`) — no PATH lookup needed either side of the sandbox
 * boundary. nono guarantees child processes inherit the sandbox, so pi
 * spawning its own subprocesses is covered too.
 */
export function composeArgv(spec: LaunchSpec): string[] {
  const piArgv = composePiArgv(spec);
  if (!spec.sandbox) return piArgv;
  return [
    spec.nonoBin,
    'run',
    ...(spec.verbose === true ? [] : ['--silent']),
    '--profile',
    spec.profilePath,
    '--',
    ...piArgv
  ];
}
