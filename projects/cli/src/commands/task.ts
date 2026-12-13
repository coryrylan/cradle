// `cradle task <action>`: compile an agent folder's `tasks/*.md` into
// OS timers — launchd LaunchAgents on macOS, systemd `--user` timers on
// Linux (see `../schedule/launchd.js`/`../schedule/systemd.js`) — and
// list tasks and reconcile or remove their timers. Mirrors `commands/run.ts`'s
// split between a read-only `planTask` and a side-effecting `materializeTask`
// (writes the timer files, runs launchctl/systemctl) so the CLI can preview a
// `--dry-run` write plan and tests can assert both halves in-process without
// ever spawning a real `launchctl`/`systemctl`.

import { exists, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname } from 'node:path';

import { resolveAgentRef } from '../agent/aliases.js';
import { loadAgentFolder, type AgentFolder } from '../agent/folder.js';
import { loadTasks, missingTasksDirError, unknownTaskMessage, type LoadedTasks, type Task } from '../agent/tasks.js';
import { agentId, sessionTmpDir, stateDirFor, statePaths, stateRootFor, taskStatePaths } from '../agent/state.js';
import { nextFire, parseCron, type CronFields } from '../schedule/cron.js';
import { discoverTimers, type TimerPlatform } from '../schedule/installed.js';
import { composeLaunchdRemoval, composeLaunchdTimer } from '../schedule/launchd.js';
import {
  composeLingerCheckArgv,
  composeSystemdRemoval,
  composeSystemdTimer,
  LINGER_HINT
} from '../schedule/systemd.js';
import type { TimerContext, TimerFile, TimerPlan, TimerRemoval, TimerStep } from '../schedule/timer.js';
import { getErrorMessage, quoteCommandPart } from '../setup/utils.js';
import { lookupBin, requireBin, type WhichFn } from '../util/which.js';

/** `cradle task run` is NOT here: it executes the task in-process through `commands/run.ts`, so `cli.ts` routes it there instead. */
export type TaskAction = 'list' | 'install' | 'remove';

export interface TaskFlags {
  readonly dir: string;
  readonly action: TaskAction;
  /** Optional task name filter for `install` and `remove`. */
  readonly slug?: string;
  /** Preview timer writes and removals. */
  readonly dryRun?: boolean;
}

interface TaskDeps {
  readonly cwd?: string;
  readonly home?: string;
  readonly which?: WhichFn;
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
  /** The OS account name `loginctl show-user <user>` checks — default the real login name. */
  readonly user?: string;
  readonly now?: () => Date;
}

/**
 * How the timer on disk relates to what this task file would compile to
 * now. `stale` is the state that matters: the files exist, so the task
 * looks live, but the OS is still using an older timer configuration.
 */
type TimerStatus = 'installed' | 'stale' | 'not-installed' | 'manual' | 'orphaned' | 'unsupported';

interface TaskRowBase {
  readonly slug: string;
  readonly name: string;
  /** The task's frontmatter `description`, omitted when it declares none (see ARCHITECTURE.md's task frontmatter table). */
  readonly description?: string;
  readonly nextFire: Date | null;
  readonly status: TimerStatus;
  readonly removeCommand?: string;
}

/** A scheduled task shows its cron and timer cwd, including when cron parsing fails. */
export type TaskRow = TaskRowBase &
  (
    | { readonly cron?: never; readonly cwd?: never; readonly cronError?: never }
    | { readonly cron: string; readonly cwd: string; readonly cronError?: string }
  );

interface InstallTarget {
  readonly action: 'install';
  readonly slug: string;
  readonly cwd: string;
  readonly timerCwd: string;
  readonly timerPlan: TimerPlan;
}

interface RemoveTarget {
  readonly action: 'remove';
  readonly slug: string;
  readonly removal: TimerRemoval;
}

type TaskTarget = InstallTarget | RemoveTarget;

export interface TaskPlan {
  readonly action: TaskAction;
  /** Populated for `list` only. */
  readonly rows: readonly TaskRow[];
  /** Timer operations for `install` and `remove`. */
  readonly targets: readonly TaskTarget[];
  readonly warnings: readonly string[];
  readonly dryRun: boolean;
  /** `install` on Linux only — `materializeTask` runs this first and warns `LINGER_HINT` when lingering is off. */
  readonly lingerCheckArgv: readonly string[] | null;
}

function unsupportedPlatformError(platform: NodeJS.Platform): Error {
  return new Error(
    `Task timer management is not supported on ${platform} — launchd (macOS) and systemd (Linux) are the supported timer backends`
  );
}

interface TaskContextBase {
  readonly folder: AgentFolder;
  readonly tasks: readonly Task[];
  readonly warnings: readonly string[];
  readonly stateDir: string;
  readonly stateRoot: string;
  readonly agentId: string;
  readonly installed: ReadonlyMap<string, boolean>;
  readonly orphans: readonly string[];
}

/** Resolve the ref and load the agent folder's `tasks/` — the read-only half every action shares. */
async function loadTaskContext(flags: TaskFlags, deps: ResolvedTaskDeps): Promise<TaskContextBase> {
  const { home, cwd, platform } = deps;
  const { dir, warnings: refWarnings } = await resolveAgentRef(flags.dir, { home, cwd });
  const folder = await loadAgentFolder(dir);
  const id = agentId(folder.dir);
  const stateRoot = stateRootFor(home, cwd);
  const [loaded, installed] = await Promise.all([
    folder.tasksDir === null
      ? ({ tasks: [], warnings: [], fileSlugs: [] } satisfies LoadedTasks)
      : loadTasks(folder.tasksDir),
    platform === null
      ? new Map<string, boolean>()
      : discoverTimers({ home, platform, agentDir: folder.dir, agentId: id })
  ]);
  const files = new Set<string>(loaded.fileSlugs);
  const orphans = [...installed.keys()].filter(slug => installed.get(slug) && !files.has(slug));
  if (folder.tasksDir === null && orphans.length === 0) throw missingTasksDirError(folder.dir);
  return {
    folder,
    tasks: loaded.tasks,
    warnings: [...refWarnings, ...loaded.warnings],
    stateDir: stateDirFor(folder.dir, stateRoot),
    stateRoot,
    agentId: id,
    installed,
    orphans: orphans.sort((left, right) => left.localeCompare(right))
  };
}

/** A `Task` → `TimerContext` builder closing over the run-wide fields (bin, home, uid) every task shares. */
function contextFactory(
  base: TaskContextBase,
  params: { readonly cradleBin: string; readonly home: string; readonly uid: number }
): (task: Task) => TimerContext {
  return task => ({
    task,
    agentId: base.agentId,
    agentDir: base.folder.dir,
    ...taskStatePaths(base.stateDir, task.slug),
    cradleBin: params.cradleBin,
    stateRoot: base.stateRoot,
    home: params.home,
    uid: params.uid
  });
}

interface TaskActionContext {
  readonly flags: TaskFlags;
  readonly base: TaskContextBase;
  readonly contextFor: (task: Task) => TimerContext;
  readonly platform: TimerPlatform | null;
  readonly deps: TaskDeps;
  readonly resolved: ResolvedTaskDeps;
  /** False when `cradle` could not be resolved, so composed content carries the placeholder and cannot be compared. */
  readonly cradleBinResolved: boolean;
}

/**
 * Load the agent's tasks and plan listing, installing, or removing timers.
 * Listing reports a bad cron inline. Removal only needs the task's identity.
 */
export async function planTask(flags: TaskFlags, deps: TaskDeps = {}): Promise<TaskPlan> {
  const resolved = resolveTaskDeps(flags, deps);
  const base = await loadTaskContext(flags, resolved);
  const tasks = selectTasks(base, flags);
  const cradleBin = resolveCradleBin(flags, resolved.dryRun, tasks, deps.which);
  const contextFor = contextFactory(base, { cradleBin, home: resolved.home, uid: resolved.uid });
  const ctx: TaskActionContext = {
    flags,
    base,
    contextFor,
    platform: resolved.platform,
    deps,
    resolved,
    cradleBinResolved: cradleBin !== CRADLE_BIN_PLACEHOLDER
  };
  return flags.action === 'list' ? planTaskList(ctx) : planTaskAction(ctx, tasks);
}

interface ResolvedTaskDeps {
  readonly home: string;
  readonly cwd: string;
  readonly platform: TimerPlatform | null;
  readonly uid: number;
  readonly dryRun: boolean;
}

/** Apply every default (`homedir()`, `process.cwd()`, `process.platform`, `process.getuid()`) in one place, asserting the platform is supported along the way. */
function resolveTaskDeps(flags: TaskFlags, deps: TaskDeps): ResolvedTaskDeps {
  const os = deps.platform ?? process.platform;
  const platform = os === 'darwin' || os === 'linux' ? os : null;
  if (platform === null && flags.action !== 'list') throw unsupportedPlatformError(os);
  return {
    home: deps.home ?? homedir(),
    cwd: deps.cwd ?? process.cwd(),
    platform,
    uid: deps.uid ?? defaultUid(),
    dryRun: flags.dryRun ?? false
  };
}

function defaultUid(): number {
  return process.getuid?.() ?? 0;
}

/**
 * `install` must have a real path or fail loudly. `list` resolves
 * best-effort, because it compares what it composes against the installed
 * file byte for byte and `cradleBin` is written into that file — composing
 * with the bare placeholder would report every installed timer as stale. When
 * `cradle` is unresolvable the placeholder is kept and the comparison is
 * skipped (see `timerFileState`). Removal and install previews use the placeholder.
 */
const CRADLE_BIN_PLACEHOLDER = 'cradle';

function resolveCradleBin(
  flags: TaskFlags,
  dryRun: boolean,
  tasks: readonly Task[],
  which: WhichFn | undefined
): string {
  if (!tasks.some(task => task.cron !== undefined)) return CRADLE_BIN_PLACEHOLDER;
  if (flags.action === 'install' && !dryRun) return requireBin('cradle', which);
  if (flags.action !== 'list') return CRADLE_BIN_PLACEHOLDER;
  return lookupBin('cradle', which) ?? CRADLE_BIN_PLACEHOLDER;
}

async function planTaskList(ctx: TaskActionContext): Promise<TaskPlan> {
  const now = ctx.deps.now ?? ((): Date => new Date());
  const cwd = scheduledCwdPattern(ctx.base.stateDir);
  const rows = await Promise.all(
    ctx.base.tasks.map(task =>
      buildTaskRow(task, {
        timer: ctx.contextFor(task),
        cwd,
        platform: ctx.platform,
        now,
        cradleBinResolved: ctx.cradleBinResolved,
        hasTimer: ctx.base.installed.get(task.slug) === true
      })
    )
  );
  return {
    action: 'list',
    rows: [...rows, ...ctx.base.orphans.map(slug => orphanRow(slug, ctx.base.folder.dir))],
    targets: [],
    warnings: ctx.base.warnings,
    dryRun: ctx.resolved.dryRun,
    lingerCheckArgv: null
  };
}

function planTaskAction(ctx: TaskActionContext, tasks: readonly Task[]): TaskPlan {
  const planned = tasks.map(task => buildTaskTarget(ctx.contextFor(task), ctx));
  const targets = [
    ...planned.filter(target => target !== null),
    ...otherTimerRemovals(ctx, tasks).map(slug => removalTarget(slug, ctx))
  ];
  const lingerCheckArgv =
    ctx.platform === 'linux' && targets.some(target => target.action === 'install')
      ? composeLingerCheckArgv(ctx.deps.user ?? userInfo().username)
      : null;
  const warnings = [...ctx.base.warnings];
  if (ctx.flags.action === 'install' && ctx.flags.slug !== undefined && targets.length === 0) {
    warnings.push(`Task "${ctx.flags.slug}" has no cron. No timer installed.`);
  }
  return {
    action: ctx.flags.action,
    rows: [],
    targets,
    warnings,
    dryRun: ctx.resolved.dryRun,
    lingerCheckArgv
  };
}

/** Filter to one task when a name is supplied. */
function selectTasks(base: TaskContextBase, flags: TaskFlags): readonly Task[] {
  const { tasks, installed, orphans, folder } = base;
  if (flags.action === 'list' || flags.slug === undefined) return tasks;
  const task = tasks.find(candidate => candidate.slug === flags.slug);
  if (task !== undefined) return [task];
  if (flags.action === 'remove' && installed.get(flags.slug) === true) return [];
  const hint = orphans.includes(flags.slug)
    ? `. Use ${removeCommand(folder.dir, flags.slug)} to remove its orphaned timer.`
    : '';
  throw new Error(unknownTaskMessage(flags.slug, tasks) + hint);
}

function otherTimerRemovals(ctx: TaskActionContext, tasks: readonly Task[]): readonly string[] {
  const { action, slug } = ctx.flags;
  if (slug !== undefined) return action === 'remove' && tasks.length === 0 ? [slug] : [];
  if (action === 'install') return ctx.base.orphans;
  const selected = new Set(tasks.map(task => task.slug));
  return [...ctx.base.installed.keys()].filter(name => !selected.has(name) && ctx.base.installed.get(name) === true);
}

function buildTaskTarget(context: TimerContext, ctx: TaskActionContext): TaskTarget | null {
  const { task, cwd } = context;
  if (ctx.flags.action === 'install' && task.cron !== undefined) {
    assertTimerOwnership(task.slug, ctx);
    const timerPlan = composeTimerPlan(context, ctx.platform, parseCron(task.cron));
    return {
      action: 'install',
      slug: task.slug,
      cwd: scheduledCwdPattern(ctx.base.stateDir),
      timerCwd: cwd,
      timerPlan
    };
  }
  if (ctx.flags.action === 'remove' || ctx.base.installed.get(task.slug) === true) {
    return removalTarget(task.slug, ctx);
  }
  return null;
}

function scheduledCwdPattern(stateDir: string): string {
  return sessionTmpDir(statePaths(stateDir).sessionsDir, '<session-id>');
}

function composeTimerPlan(context: TimerContext, platform: TimerPlatform | null, fields: CronFields): TimerPlan {
  return platform === 'darwin' ? composeLaunchdTimer(context, fields) : composeSystemdTimer(context, fields);
}

function assertTimerOwnership(slug: string, ctx: TaskActionContext): void {
  if (ctx.base.installed.get(slug) === false) {
    throw new Error(`Cannot verify ownership of existing timer files for task "${slug}"`);
  }
}

function removalTarget(slug: string, ctx: TaskActionContext): RemoveTarget {
  assertTimerOwnership(slug, ctx);
  const identity = { slug, agentId: ctx.base.agentId, home: ctx.resolved.home };
  const removal =
    ctx.platform === 'darwin' ? composeLaunchdRemoval(identity, ctx.resolved.uid) : composeSystemdRemoval(identity);
  return { action: 'remove', slug, removal };
}

function removeCommand(dir: string, slug: string): string {
  return `cradle task remove ${quoteCommandPart(dir)} ${quoteCommandPart(slug)}`;
}

function orphanRow(slug: string, dir: string): TaskRow {
  return { slug, name: slug, nextFire: null, status: 'orphaned', removeCommand: removeCommand(dir, slug) };
}

interface TaskRowContext {
  readonly timer: TimerContext;
  readonly cwd: string;
  readonly platform: TimerPlatform | null;
  readonly now: () => Date;
  /** False when `cradle` could not be resolved — `timerFileState` then skips content comparison. */
  readonly cradleBinResolved: boolean;
  readonly hasTimer: boolean;
}

/** One `list` row. A cron that fails to parse is reported inline (`cronError`) instead of throwing — one bad task must not hide the others. */
async function buildTaskRow(task: Task, context: TaskRowContext): Promise<TaskRow> {
  const base = {
    slug: task.slug,
    name: task.name,
    ...(task.description !== undefined ? { description: task.description } : {})
  };
  if (task.cron === undefined) {
    return { ...base, nextFire: null, status: context.hasTimer ? 'stale' : 'manual' };
  }
  const scheduled = { ...base, cron: task.cron, cwd: context.cwd };
  if (context.platform === null) return { ...scheduled, nextFire: null, status: 'unsupported' };
  // Composing the timer is inside the guard, not just parsing: both emitters
  // reject expressions their backend cannot encode (launchd's dict cap,
  // systemd's newline check), and an unlistable task must be reported in
  // its own row rather than aborting every other row in the folder.
  try {
    const fields = parseCron(task.cron);
    const timerPlan = composeTimerPlan(context.timer, context.platform, fields);
    return {
      ...scheduled,
      nextFire: nextFire(fields, context.now()),
      status: await timerStatus(timerPlan.files, context.cradleBinResolved)
    };
  } catch (error) {
    return { ...scheduled, cronError: getErrorMessage(error), nextFire: null, status: 'not-installed' };
  }
}

type TimerFileState = 'missing' | 'differs' | 'matches';

// Existence alone cannot distinguish a current timer from one emitted before
// the task file was edited, and that difference is the whole point of the
// status: launchd/systemd keep firing the old artifact, so a drifted timer
// that reports "installed" is a silent wrong answer.
async function timerFileState(file: TimerFile, compareContent: boolean): Promise<TimerFileState> {
  if (!(await exists(file.path))) return 'missing';
  if (!compareContent) return 'matches';
  return (await readFile(file.path, 'utf8')) === file.content ? 'matches' : 'differs';
}

/** Every file absent is a clean "never installed"; anything partial or edited is drift. */
async function timerStatus(files: readonly TimerFile[], compareContent: boolean): Promise<TimerStatus> {
  const states = await Promise.all(files.map(file => timerFileState(file, compareContent)));
  if (states.every(state => state === 'missing')) return 'not-installed';
  return states.every(state => state === 'matches') ? 'installed' : 'stale';
}

/** Format `list`'s rows into the printed report — pure, mirroring `doctor.ts`'s `runDoctor`/`formatDoctorReport` split. */
export function formatTaskList(rows: readonly TaskRow[]): string {
  if (rows.length === 0) return 'No tasks found.';
  return rows.map(formatTaskRow).join('\n\n');
}

const TIMER_STATUS_LABELS: { readonly [key in TimerStatus]: string } = {
  installed: 'installed',
  stale: 'stale — the installed timer differs from the current configuration; run `cradle task install` to update it',
  'not-installed': 'not installed',
  manual: 'none (manual)',
  orphaned: 'orphaned',
  unsupported: 'unsupported on this platform'
};

// One label column for the whole row, sized by the longest label, so the values stay
// in one column whether or not the task declares a description.
const LIST_LABEL_WIDTH = 'description:'.length;

function listLabel(text: string): string {
  return `  ${text.padEnd(LIST_LABEL_WIDTH)}`;
}

function formatTaskRow(row: TaskRow): string {
  return [
    `${row.slug} — ${row.name}`,
    ...(row.description === undefined ? [] : [`${listLabel('description:')} ${row.description}`]),
    ...(row.cron === undefined
      ? []
      : [`${listLabel('cron:')} ${row.cron}  (${formatCronLine(row)})`, `${listLabel('cwd:')} ${row.cwd} (timer)`]),
    `${listLabel('timer:')} ${TIMER_STATUS_LABELS[row.status]}`,
    ...(row.removeCommand === undefined ? [] : [`${listLabel('remove:')} ${row.removeCommand}`])
  ].join('\n');
}

// A stale timer fires the OLD cron, so this row's next-fire is what the
// task would do once reinstalled — never a time the OS will honor today.
function formatCronLine(row: TaskRow): string {
  if (row.cronError !== undefined) return `INVALID: ${row.cronError}`;
  if (row.status === 'unsupported') return 'timer unavailable';
  const label = row.status === 'stale' ? 'next after install' : 'next';
  return `${label}: ${formatNextFire(row.nextFire)}`;
}

function formatNextFire(when: Date | null): string {
  return when === null ? 'never (cannot fire within the next year)' : when.toLocaleString();
}

export interface TimerCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface MaterializeTaskDeps {
  /** Runs one launchctl/systemctl/loginctl argv, capturing both streams; `cli.ts` passes `runCaptureAll` from `util/proc.js`. */
  readonly run?: (argv: readonly string[]) => Promise<TimerCommandResult>;
  /** Reports each timer change as soon as it completes, even if a later target fails. */
  readonly onTimerApplied?: (target: TaskTarget) => void;
}

export interface MaterializeTaskResult {
  readonly warnings: string[];
}

/**
 * Apply a non-`list` plan's side effects. The caller is responsible for
 * skipping this entirely on `--dry-run` (`plan.dryRun`) — same precedent as
 * `commands/run.ts`'s `materializeRun`, which `cli.ts` never calls when
 * `plan.dryRun` is set.
 */
export async function materializeTask(plan: TaskPlan, deps: MaterializeTaskDeps = {}): Promise<MaterializeTaskResult> {
  // A dry-run plan is a preview, and `remove`'s side effects (bootout + unlink)
  // are unrecoverable. Refusing here means a caller that forgets to branch on
  // `plan.dryRun` fails loudly instead of silently uninstalling.
  if (plan.dryRun) throw new Error('Cannot materialize a --dry-run task plan; it is a preview only');
  if (plan.targets.length === 0) return { warnings: [] };
  const run = requireRunner(deps);
  const warnings = await runLingerCheck(plan.lingerCheckArgv, run);
  for (const target of plan.targets) {
    try {
      if (target.action === 'install') await installTimer(target, run);
      else await removeTimer(target, run);
    } catch (error) {
      throw new Error(`Failed to ${target.action} task "${target.slug}": ${getErrorMessage(error)}`, { cause: error });
    }
    deps.onTimerApplied?.(target);
  }
  return { warnings };
}

async function installTimer(target: InstallTarget, run: TaskRunner): Promise<void> {
  // The timer starts Cradle in the directory that holds the task logs.
  await mkdir(target.timerCwd, { recursive: true });
  await writeTimerFiles(target.timerPlan.files);
  await runSteps(run, target.timerPlan.installSteps);
}

/**
 * The linger probe is advisory, so it must never fail the install it precedes.
 * `loginctl` is absent on a container or a non-logind distro, where `Bun.spawn`
 * throws ENOENT rather than exiting non-zero — without this catch, a hint about
 * timer lifetime would abort a run before a single file was written.
 */
async function runLingerCheck(argv: readonly string[] | null, run: TaskRunner): Promise<string[]> {
  if (argv === null) return [];
  try {
    const result = await run(argv);
    return result.stdout.includes('Linger=yes') ? [] : [LINGER_HINT];
  } catch {
    return [LINGER_HINT];
  }
}

async function removeTimer(target: RemoveTarget, run: TaskRunner): Promise<void> {
  await runSteps(run, target.removal.stopSteps);
  await Promise.all(target.removal.paths.map(path => rm(path, { force: true })));
  await runSteps(run, target.removal.reloadSteps);
}

async function writeTimerFiles(files: readonly TimerFile[]): Promise<void> {
  for (const file of files) {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content, 'utf8');
  }
}

type TaskRunner = NonNullable<MaterializeTaskDeps['run']>;

function requireRunner(deps: MaterializeTaskDeps): TaskRunner {
  if (deps.run === undefined) throw new Error('A task install/remove needs a command runner but none was provided');
  return deps.run;
}

async function runSteps(run: TaskRunner, steps: readonly TimerStep[]): Promise<void> {
  for (const step of steps) {
    const result = await run(step.argv);
    if (result.exitCode !== 0 && step.ignoreFailure !== true) {
      const command = step.argv.map(quoteCommandPart).join(' ');
      const detail = result.stderr.trim() || result.stdout.trim();
      throw new Error(`${command} exited with status ${String(result.exitCode)}${detail ? ` — ${detail}` : ''}`);
    }
  }
}
