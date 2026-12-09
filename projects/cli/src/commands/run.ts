// Load an agent folder, plan its pi launch and optional nono profile, then
// materialize generated files and packages before spawning.

import { exists, lstat, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import { resolveAgentRef } from '../agent/aliases.js';
import {
  AGENT_BROWSER_NONO_FALLBACK_EXTENSION_FILE,
  emitAgentBrowserNonoFallbackExtension
} from '../agent/extensions/agent-browser-nono-fallback.js';
import { emitProvidersExtension } from '../agent/extensions/providers.js';
import { emitMcpExtension, MCP_EXTENSION_FILE } from '../agent/extensions/mcp.js';
import {
  emitSessionWorkspaceExtension,
  SESSION_WORKSPACE_EXTENSION_FILE
} from '../agent/extensions/session-workspace.js';
import { loadAgentFolder, type AgentFolder, type AgentNetwork } from '../agent/folder.js';
import { composeArgv, type LaunchSpec } from '../agent/launch.js';
import { emitPackagesManifest, resolvePackageEntries, type NpmPackageSpec } from '../agent/packages.js';
import { loadTasks, missingTasksDirError, unknownTaskMessage } from '../agent/tasks.js';
import { stateDirFor, statePaths, stateRootFor, taskStatePaths } from '../agent/state.js';
import { getTerminalIntegrations, type TerminalIntegrations } from '../agent/terminal-integrations.js';
import { resolveLinkedGitDir } from '../nono/linked-git-dir.js';
import { AGENT_PROFILE_FILE, buildProfileJson, findDegenerateSandboxCwd } from '../nono/profiles.js';
import { installTree, readTextIfExists, type TreeFile } from '../setup/install.js';
import { getErrorMessage, hasErrorCode, trimHostEntries } from '../setup/utils.js';
import { requireBin, type WhichFn } from '../util/which.js';

export interface RunFlags {
  readonly dir: string;
  /** `--offline` → full network block. Overrides the folder network posture and forces the sandbox on (unless --no-sandbox). */
  readonly offline?: boolean;
  /** `--allow-host` (repeatable) → network host allowlist. Overrides the folder allowlist and forces the sandbox on (unless --no-sandbox). */
  readonly allowHost?: readonly string[];
  /** Explicit CLI choice: `--no-sandbox` → true, `--sandbox` → false. Absent = defer to the folder. */
  readonly noSandbox?: boolean;
  readonly dryRun?: boolean;
  readonly passthrough?: readonly string[];
  /** `--verbose` → show nono's full sandbox capabilities banner instead of the one-line status. */
  readonly verbose?: boolean;
  /**
   * The filename of a headless prompt in `tasks/`, without the extension.
   * Task runs start a new Pi session with task-specific storage. The body is appended
   * to the launch passthrough as `--print --name <name> --no-approve --
   * <prompt>`, after any user `--` passthrough so it always terminates the
   * argv. Set only by `cradle task run` — and therefore by the OS timers,
   * whose composed argv is exactly that command (see `schedule/launchd.ts`
   * and `schedule/systemd.ts`).
   */
  readonly task?: string;
}

interface RunDeps {
  readonly cwd?: string;
  readonly home?: string;
  readonly which?: WhichFn;
  /** Host terminal discovery environment; defaults to the inherited process environment. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

/**
 * The agent's settings.json `packages` resolved into a per-agent npm install
 * plan. `npmDir` is a private npm project under the agent's state dir — never
 * the folder itself, so the install stays out of the portable, committable
 * agent folder.
 */
export interface PackagesPlan {
  readonly npmDir: string;
  /** `emitPackagesManifest` output — the package.json cradle writes into `npmDir`. */
  readonly manifest: string;
  readonly specs: readonly NpmPackageSpec[];
  /**
   * `[...(settings.npmCommand ?? ['npm']), 'install', '--ignore-scripts']`.
   * This install runs on the host, unsandboxed, before the sandbox spawns —
   * `--ignore-scripts` stops a folder-declared package's postinstall from
   * running arbitrary host code (`npmCommand` is validated upstream to a
   * single-element allowlist of `npm`/`pnpm`/`yarn`/`bun`, all of which accept
   * this flag).
   */
  readonly installCommand: readonly string[];
}

export interface RunPlan {
  /** Generated extensions, relative to `launch.extensionsDir`. */
  readonly files: readonly TreeFile[];
  readonly warnings: readonly string[];
  /** The generated per-agent nono profile to write before spawning; `null` when sandboxing is disabled. */
  readonly profile: { readonly path: string; readonly content: string } | null;
  /** Settings.json `packages` resolved into an install plan; `null` when the folder declares none. */
  readonly packages: PackagesPlan | null;
  /**
   * The single source for both the argv (`composeArgv(plan.launch)`) and the state paths
   * `materializeRun` writes to — `extensionsDir`, `sessionsDir`, `miseCacheDir`, each derived
   * once from `agent/state.ts`'s `statePaths` off `launch.stateDir`. Package entries stay
   * absent until `materializeRun` recomposes with the resolved ones.
   */
  readonly launch: LaunchSpec;
  /**
   * The launch cwd, which a named alias can override for regular runs.
   */
  readonly cwd: string;
  /** Set for task runs, which prune their own session storage before launch. */
  readonly task?: string;
  readonly dryRun: boolean;
}

/**
 * Resolve the ref (bare alias name or path — see `../agent/aliases.js`), load
 * the agent folder, and compose the launch. Returns a plan; the caller
 * decides whether to print it (`--dry-run`) or materialize + spawn it.
 *
 * `--dry-run` only previews, so it deliberately skips the bin checks — you can
 * compose a command before nono/pi are installed.
 */
export async function planRun(flags: RunFlags, deps: RunDeps = {}): Promise<RunPlan> {
  const home = deps.home ?? homedir();
  const baseCwd = deps.cwd ?? process.cwd();
  const { dir, cwd: aliasCwd, warnings: refWarnings } = await resolveAgentRef(flags.dir, { home, cwd: baseCwd });
  const folder = await loadAgentFolder(dir);
  const stateDir = stateDirFor(folder.dir, stateRootFor(home, baseCwd));
  const taskRun = await resolveTaskRun(flags, folder);
  const cwd = flags.task === undefined ? (aliasCwd ?? baseCwd) : baseCwd;
  if (aliasCwd !== undefined && flags.task === undefined) await assertAliasCwd(aliasCwd, flags.dir);
  const paths = statePaths(stateDir, flags.task);
  const posture = resolvePosture(flags, folder);
  const dryRun = flags.dryRun ?? false;
  const launch = await buildLaunch({
    home,
    deps,
    folder,
    flags,
    passthrough: taskRun.passthrough,
    sandbox: posture.sandbox,
    bins: resolveBins(posture.sandbox, dryRun, deps.which),
    stateDir,
    noContextFiles: await isStateCwd(stateDir, cwd),
    ...paths
  });
  const profile = await buildProfile({
    posture,
    folder,
    home,
    cwd,
    stateDir,
    profilePath: launch.profilePath,
    terminalIntegrations: launch.terminalIntegrations
  });
  return {
    files: emitExtensionFiles(folder, posture.sandbox),
    warnings: [...refWarnings, ...taskRun.warnings, ...posture.warnings],
    profile,
    packages: buildPackagesPlan(folder, stateDir),
    launch,
    cwd,
    ...(flags.task !== undefined ? { task: flags.task } : {}),
    dryRun
  };
}

function includesCwd(stateDir: string, cwd: string): boolean {
  const path = relative(stateDir, cwd);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function isStateCwd(stateDir: string, cwd: string): Promise<boolean> {
  if (includesCwd(stateDir, cwd)) return true;
  try {
    const [realState, realCwd] = await Promise.all([realpath(stateDir), realpath(cwd)]);
    return includesCwd(realState, realCwd);
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) return false;
    throw error;
  }
}

async function assertAliasCwd(cwd: string, name: string): Promise<void> {
  if ((await exists(cwd)) && (await stat(cwd)).isDirectory()) return;
  throw new Error(`Alias "${name}" cwd is not a directory: ${cwd}`);
}

interface TaskRunPlan {
  /** `flags.passthrough` as-is, or with the task's headless invocation appended. */
  readonly passthrough: readonly string[];
  readonly warnings: readonly string[];
}

// Pi's session selectors can also change cwd. Task runs own session selection and storage.
const TASK_SESSION_FLAGS = new Set([
  '--',
  '--no-session',
  '--session-dir',
  '--session',
  '--session-id',
  '--continue',
  '-c',
  '--resume',
  '-r',
  '--fork'
]);

/**
 * Resolve the task in the folder's `tasks/` directory and add its prompt
 * to the Pi arguments. Requires
 * `folder.tasksDir` and a matching slug — both hard errors, since a
 * task run that silently falls back to an interactive session would
 * hang a headless invocation forever.
 */
async function resolveTaskRun(flags: RunFlags, folder: AgentFolder): Promise<TaskRunPlan> {
  const interactive: TaskRunPlan = {
    passthrough: flags.passthrough ?? [],
    warnings: []
  };
  if (flags.task === undefined) return interactive;
  if (folder.tasksDir === null) {
    throw missingTasksDirError(folder.dir);
  }
  const { tasks, warnings } = await loadTasks(folder.tasksDir);
  const task = tasks.find(candidate => candidate.slug === flags.task);
  if (task === undefined) {
    throw new Error(unknownTaskMessage(flags.task, tasks));
  }
  const conflict = interactive.passthrough.find(arg => TASK_SESSION_FLAGS.has(arg));
  if (conflict !== undefined)
    throw new Error(`Task runs manage their own sessions. Remove "${conflict}" from Pi passthrough.`);
  return {
    passthrough: [...interactive.passthrough, '--print', '--name', task.name, '--no-approve', '--', task.prompt],
    warnings
  };
}

interface LaunchContext {
  readonly home: string;
  readonly deps: RunDeps;
  readonly folder: AgentFolder;
  readonly flags: RunFlags;
  /** Passthrough arguments, including the headless flags and prompt for a task run. */
  readonly passthrough: readonly string[];
  readonly sandbox: boolean;
  readonly bins: ResolvedBins;
  readonly stateDir: string;
  readonly extensionsDir: string;
  readonly sessionsDir: string;
  readonly miseCacheDir: string;
  readonly noContextFiles: boolean;
}

/** Resolve the generated-extension paths and profile path into the `LaunchSpec` `composeArgv` consumes. */
async function buildLaunch(ctx: LaunchContext): Promise<LaunchSpec> {
  const { folder, flags, passthrough, sandbox, bins, stateDir, extensionsDir, sessionsDir, miseCacheDir } = ctx;
  return {
    terminalIntegrations: await getTerminalIntegrations({
      home: ctx.home,
      env: ctx.deps.env ?? process.env,
      platform: ctx.deps.platform ?? process.platform,
      enabled: flags.task === undefined
    }),
    folder,
    stateDir,
    extensionsDir,
    sessionsDir,
    noContextFiles: ctx.noContextFiles,
    miseCacheDir,
    sandbox,
    passthrough,
    nonoBin: bins.nonoBin,
    piBin: bins.piBin,
    profilePath: join(stateDir, AGENT_PROFILE_FILE),
    ...(flags.verbose ? { verbose: true } : {})
  };
}

/** Resolve settings.json's `packages` (see `../agent/packages.js`) into a per-agent npm install plan; `null` when none. */
function buildPackagesPlan(folder: AgentFolder, stateDir: string): PackagesPlan | null {
  const specs = folder.settings.packages;
  if (specs === undefined || specs.length === 0) return null;
  return {
    npmDir: join(stateDir, 'npm'),
    manifest: emitPackagesManifest(specs),
    specs,
    installCommand: [...(folder.settings.npmCommand ?? ['npm']), 'install', '--ignore-scripts']
  };
}

interface ResolvedPosture {
  readonly sandbox: boolean;
  readonly network: AgentNetwork | undefined;
  readonly warnings: readonly string[];
}

/** Resolve sandbox enablement and the network posture together, with their combined warnings. */
function resolvePosture(flags: RunFlags, folder: AgentFolder): ResolvedPosture {
  const { sandbox, warnings } = resolveSandbox(flags, folder);
  const networkWarnings: string[] = [];
  const network = resolveNetwork(flags, folder, networkWarnings);
  return {
    sandbox,
    network,
    warnings: withUnsandboxedNetworkWarning(sandbox, network, [...warnings, ...networkWarnings])
  };
}

/**
 * Precedence: `--offline` > `--allow-host` > nono.json network > open default. CLI flags REPLACE the folder network
 * (no merge) so the effective posture is always unambiguous.
 */
function resolveNetwork(flags: RunFlags, folder: AgentFolder, warnings: string[]): AgentNetwork | undefined {
  if (flags.offline) return { block: true };
  const allowHost = readCliHostList(flags.allowHost ?? [], warnings);
  if (allowHost.length > 0) return { allowDomain: allowHost };
  return folder.sandbox.network;
}

/**
 * Trim and drop blank `--allow-host` entries with the same `trimHostEntries` rule as `folder.ts`'s
 * `readHostList`: an untrimmed host lands verbatim in the profile's `allow_domain` and never
 * matches at proxy time.
 */
function readCliHostList(hosts: readonly string[], warnings: string[]): readonly string[] {
  const trimmed = trimHostEntries(hosts);
  if (trimmed.length !== hosts.length) warnings.push('--allow-host entries must be non-empty — blanks ignored');
  return trimmed;
}

/** A restrictive posture (block/allowlist) needs the sandbox to mean anything; open/port-only doesn't. */
function isRestrictiveNetwork(network: AgentNetwork | undefined): boolean {
  return network !== undefined && (network.block === true || (network.allowDomain?.length ?? 0) > 0);
}

/** An unsandboxed run enforces no network policy — a restrictive posture (block/allowlist) warns loudly regardless of why the sandbox is off. */
function withUnsandboxedNetworkWarning(
  sandbox: boolean,
  network: AgentNetwork | undefined,
  base: readonly string[]
): readonly string[] {
  if (sandbox || !isRestrictiveNetwork(network)) return base;
  return [
    ...base,
    'network policy has no effect without the sandbox — pi runs with no network isolation (--sandbox to enforce it)'
  ];
}

/** `--offline`/`--allow-host` request a network posture restrictive enough to force the sandbox on. */
function hasRestrictiveNetworkFlags(flags: RunFlags): boolean {
  return flags.offline === true || (flags.allowHost?.length ?? 0) > 0;
}

/** CLI sandbox overrides take precedence over the folder posture. */
function resolveSandbox(flags: RunFlags, folder: AgentFolder): Pick<ResolvedPosture, 'sandbox' | 'warnings'> {
  if (flags.noSandbox === true) return { sandbox: false, warnings: folder.warnings };
  if (flags.noSandbox === false || folder.sandbox.posture === 'enabled') {
    return { sandbox: true, warnings: folder.warnings };
  }
  const reason = folder.sandbox.posture === 'disabled' ? 'sandbox disabled by nono.json' : 'nono.json not found';
  if (hasRestrictiveNetworkFlags(flags)) {
    return {
      sandbox: true,
      warnings: [
        ...folder.warnings,
        `${reason} — sandbox forced on to enforce the requested network policy (--no-sandbox to override)`
      ]
    };
  }
  return {
    sandbox: false,
    warnings: [...folder.warnings, `${reason} — agent is running without OS isolation (--sandbox to force enable)`]
  };
}

export interface MaterializeDeps {
  /** Runs a package install (e.g. `npm install`) in `cwd`; `cli.ts` always passes `runInstall` from `util/proc.js`. */
  readonly install?: (command: readonly string[], cwd: string) => Promise<void>;
}

/**
 * Write the generated extensions (replacing stale ones), ensure the sessions
 * dir, and (re)write the generated per-agent nono profile when sandboxed. When the
 * folder declares `packages`, also (re)install the per-agent npm project and
 * resolve each package's pi extension entries, returning the final argv with
 * those entries appended as `-e` flags plus any resolution warnings;
 * otherwise the plan's argv is already final.
 */
export async function materializeRun(
  plan: RunPlan,
  deps: MaterializeDeps = {}
): Promise<{ argv: string[]; warnings: string[] }> {
  // Sequential on purpose: the generated-extension write is the failure most likely to hit an
  // unwritable state dir, and its named message must surface before the raw fs error the later
  // writes against that same dir would throw.
  try {
    await installTree(plan.launch.extensionsDir, plan.files);
  } catch (error) {
    throw new Error(`Failed to write agent extensions: ${getErrorMessage(error)}`, { cause: error });
  }
  await mkdir(plan.launch.sessionsDir, { recursive: true });
  if (plan.task !== undefined) await pruneTaskSessions(plan.launch.stateDir, plan.task);
  if (plan.profile !== null) {
    await mkdir(dirname(plan.profile.path), { recursive: true });
    await writeFile(plan.profile.path, plan.profile.content, 'utf8');
  }
  return plan.packages === null
    ? { argv: composeArgv(plan.launch), warnings: [] }
    : await installAndResolvePackages(plan.packages, plan.launch, deps);
}

const TASK_SESSION_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

async function pruneTaskSessions(stateDir: string, task: string): Promise<void> {
  const canonicalStateDir = await realpath(stateDir);
  const { sessionsDir } = taskStatePaths(canonicalStateDir, task);
  if (relative(sessionsDir, await realpath(sessionsDir)) !== '') {
    throw new Error(`Cannot prune task sessions through a symlink: ${sessionsDir}`);
  }
  const cutoff = Date.now() - TASK_SESSION_RETENTION_MS;
  const entries = await readdir(sessionsDir);
  await Promise.all(entries.map(entry => pruneSessionEntry(join(sessionsDir, entry), cutoff)));
}

async function pruneSessionEntry(path: string, cutoff: number): Promise<void> {
  try {
    if ((await lstat(path)).mtimeMs < cutoff) await rm(path, { recursive: true, force: true });
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
  }
}

/** Skip a reinstall when the manifest is unchanged and `node_modules` already exists — npm install is not free. */
async function packagesUpToDate(npmDir: string, manifest: string): Promise<boolean> {
  const existingManifest = await readTextIfExists(join(npmDir, 'package.json'));
  if (existingManifest !== manifest) return false;
  return exists(join(npmDir, 'node_modules'));
}

async function installAndResolvePackages(
  packages: PackagesPlan,
  launch: LaunchSpec,
  deps: MaterializeDeps
): Promise<{ argv: string[]; warnings: string[] }> {
  await mkdir(packages.npmDir, { recursive: true });
  if (!(await packagesUpToDate(packages.npmDir, packages.manifest))) {
    if (deps.install === undefined) {
      throw new Error('Packages declared but no installer provided');
    }
    const manifestPath = join(packages.npmDir, 'package.json');
    await writeFile(manifestPath, packages.manifest, 'utf8');
    try {
      await deps.install(packages.installCommand, packages.npmDir);
    } catch (error) {
      // A failed install must not leave the new manifest behind: with stale
      // node_modules present, packagesUpToDate would skip the reinstall forever.
      await rm(manifestPath, { force: true });
      throw error;
    }
  }
  const { entries, warnings } = await resolvePackageEntries(packages.npmDir, packages.specs);
  return { argv: composeArgv({ ...launch, packageEntries: entries }), warnings };
}

interface ResolvedBins {
  readonly nonoBin: string;
  readonly piBin: string;
}

/** Resolve pi and, when sandboxed, nono; dry-run needs no installed binaries. */
function resolveBins(sandbox: boolean, dryRun: boolean, which?: WhichFn): ResolvedBins {
  if (dryRun) return { nonoBin: 'nono', piBin: 'pi' };
  return {
    nonoBin: sandbox ? requireBin('nono', which) : 'nono',
    piBin: requireBin('pi', which)
  };
}

interface ProfileContext {
  readonly posture: ResolvedPosture;
  readonly folder: AgentFolder;
  readonly home: string;
  readonly cwd: string;
  readonly stateDir: string;
  readonly profilePath: string;
  readonly terminalIntegrations: TerminalIntegrations;
}

/**
 * Nono-only artifact of the plan: the generated per-agent nono profile
 * (path + content; grants, network, command policies, and seatbelt rules baked in). Runs are
 * silent by default (`--silent` is passed to nono); `--verbose` shows nono's
 * capabilities banner (grants + network mode), and the generated profile file
 * is the complete audit surface (seatbelt rules never appear in the banner
 * even with `--verbose`). Returns `null` when sandboxing is disabled.
 *
 * Fails fast on a degenerate cwd (see `findDegenerateSandboxCwd`) before
 * baking it in as the profile's cwd `allow` grant: nono itself refuses to
 * start when a grant overlaps its protected state root, and that refusal is
 * opaque — a cradle-level error here names the offending directory instead.
 */
async function buildProfile(ctx: ProfileContext): Promise<RunPlan['profile']> {
  const { posture, folder } = ctx;
  if (!posture.sandbox) return null;
  const degenerateCwd = findDegenerateSandboxCwd(ctx.cwd, ctx.home);
  if (degenerateCwd !== undefined) {
    throw new Error(
      `cannot sandbox from ${degenerateCwd} — this directory is (or contains) nono's protected state root ` +
        `(~/.local/state/nono) and nono refuses to start with an overlapping grant; run \`cradle run\` from a ` +
        `project directory instead`
    );
  }
  // Resolved only once the run is known to be sandboxed: an unsandboxed run grants nothing,
  // so there is no git dir to look for.
  const linkedGitDir = await resolveLinkedGitDir(ctx.cwd);
  const content = buildProfileJson({
    home: ctx.home,
    cwd: ctx.cwd,
    agentDir: folder.dir,
    stateDir: ctx.stateDir,
    grants: folder.sandbox.filesystem,
    rules: folder.sandbox.unsafeMacosSeatbeltRules,
    commandPolicies: folder.sandbox.commandPolicies,
    terminalSocketPaths: ctx.terminalIntegrations.socketPaths,
    terminalExtensionFiles: ctx.terminalIntegrations.extensionFiles,
    ...(posture.network !== undefined ? { network: posture.network } : {}),
    ...(linkedGitDir !== undefined ? { linkedGitDir } : {})
  });
  return { path: ctx.profilePath, content };
}

function emitExtensionFiles(folder: AgentFolder, sandbox: boolean): TreeFile[] {
  return [
    { rel: SESSION_WORKSPACE_EXTENSION_FILE, content: emitSessionWorkspaceExtension() },
    ...(folder.providersJson !== null
      ? [
          {
            rel: 'providers.ts',
            content: emitProvidersExtension(folder.providersJson)
          }
        ]
      : []),
    ...(folder.mcpServersJson !== null
      ? [{ rel: MCP_EXTENSION_FILE, content: emitMcpExtension(folder.mcpServersJson) }]
      : []),
    ...(sandbox
      ? [
          {
            rel: AGENT_BROWSER_NONO_FALLBACK_EXTENSION_FILE,
            content: emitAgentBrowserNonoFallbackExtension()
          }
        ]
      : [])
  ];
}
