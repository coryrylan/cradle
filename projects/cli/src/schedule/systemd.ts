// Composes the systemd user-unit artifacts for a scheduled task — the
// Linux half of the shared TimerPlan contract in `./timer.js`. Pure
// composition, like `nono/profiles.ts`: no filesystem
// writes, no `systemctl` spawning — that's the command layer's job.

import { join } from 'node:path';

import type { CronField, CronFields } from './cron.js';
import type { TimerContext, TimerIdentity, TimerNamespace, TimerPlan, TimerRemoval, TimerStep } from './timer.js';

/** Thrown when a value bound for a unit file contains a raw newline, which would corrupt the ini-style syntax. */
export class SystemdUnitValueError extends Error {
  constructor(value: string) {
    super(`systemd unit values cannot contain a newline, got ${JSON.stringify(value)}`);
    this.name = 'SystemdUnitValueError';
  }
}

// `%` doubles because systemd expands `%`-specifiers (`%h`, `%u`, ...) in
// unit file values; a raw `%` in a path or name would otherwise be
// reinterpreted instead of taken literally.
function escapeSystemdValue(value: string): string {
  if (value.includes('\n')) throw new SystemdUnitValueError(value);
  return value.replaceAll('%', '%%');
}

/**
 * Quote an `ExecStart` argument or `Environment` assignment. These settings
 * tokenize on whitespace, so a path containing a space needs quoting. Single-value
 * settings (`WorkingDirectory`, `StandardOutput`) take the rest of the line
 * verbatim and must NOT be quoted — see systemd.syntax(7).
 */
function quoteUnitWord(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function zeroPad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Comma-joined, ascending, zero-padded — `*` for an unconstrained field. Values arrive pre-sorted from `parseCron`. */
function renderNumericField(field: CronField): string {
  return field === null ? '*' : field.map(zeroPad).join(',');
}

const DAY_OF_WEEK_NAMES: readonly [string, string, string, string, string, string, string] = [
  'Sun',
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat'
];

// `CronFields.dayOfWeek` is contractually 0-6 (cron.ts normalizes 7 -> 0), so
// this index is always in range; the guard exists only to satisfy
// `noUncheckedIndexedAccess`, not because the value is ever untrusted here.
function dayOfWeekName(value: number): string {
  const name = DAY_OF_WEEK_NAMES[value];
  if (name === undefined) throw new Error(`Day-of-week value out of range: ${String(value)}`);
  return name;
}

function renderDayOfWeekField(field: CronField): string | undefined {
  return field === null ? undefined : field.map(dayOfWeekName).join(',');
}

/**
 * `[DOW] YYYY-MM-DD HH:MM:SS` in systemd calendar syntax. Year is always
 * `*`; systemd's native lists/ranges/steps mean, unlike launchd, no
 * cartesian expansion is ever needed here.
 */
function composeOnCalendar(fields: CronFields): string {
  const dayOfWeekPart = renderDayOfWeekField(fields.dayOfWeek);
  const datePart = `*-${renderNumericField(fields.month)}-${renderNumericField(fields.dayOfMonth)}`;
  const timePart = `${renderNumericField(fields.hour)}:${renderNumericField(fields.minute)}:00`;
  return dayOfWeekPart === undefined ? `${datePart} ${timePart}` : `${dayOfWeekPart} ${datePart} ${timePart}`;
}

// The systemd user manager's default PATH excludes `~/.local/bin` and mise's
// shims, exactly as launchd's does — see `launchd.ts`'s `composeLaunchdPath`.
// Without this, a tool `pi` shells out to resolves differently on Linux than
// macOS and the same task quietly behaves differently per platform.
function composeSystemdPath(home: string): string {
  return [
    join(home, '.local', 'bin'),
    join(home, '.local', 'share', 'mise', 'shims'),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ].join(':');
}

function composeServiceFile(context: TimerContext): string {
  const description = escapeSystemdValue(context.task.name);
  const workingDirectory = escapeSystemdValue(context.cwd);
  const logPath = escapeSystemdValue(context.logPath);
  return [
    '[Unit]',
    `Description=${description}`,
    '',
    '[Service]',
    'Type=oneshot',
    `WorkingDirectory=${workingDirectory}`,
    `Environment=PATH=${escapeSystemdValue(composeSystemdPath(context.home))}`,
    `Environment=${quoteUnitWord(`CRADLE_STATE_DIR=${escapeSystemdValue(context.stateRoot)}`)}`,
    `ExecStart=${quoteUnitWord(escapeSystemdValue(context.cradleBin))} ${taskArguments(context.agentDir, context.task.slug)}`,
    `StandardOutput=append:${logPath}`,
    `StandardError=append:${logPath}`,
    ''
  ].join('\n');
}

function taskArguments(agentDir: string, slug: string): string {
  return ['task', 'run', agentDir, slug].map(value => quoteUnitWord(escapeSystemdValue(value))).join(' ');
}

export function hasSystemdServiceOwner(content: string, agentDir: string, slug: string): boolean {
  // The generated ExecStart has exactly one quoted executable followed by the task arguments.
  const prefix = /^ExecStart="(?:[^"\\\r\n]|\\.)*" /;
  return (
    !agentDir.includes('\n') &&
    content.split(/\r?\n/).some(line => prefix.test(line) && line.replace(prefix, '') === taskArguments(agentDir, slug))
  );
}

const OWNER_MARKER = '# CradleAgent=';

export function systemdTimerOwner(content: string, agentDir: string): 'owned' | 'foreign' | 'unknown' {
  const marker = content.split(/\r?\n/).find(line => line.startsWith(OWNER_MARKER));
  if (marker === undefined) return 'unknown';
  return marker === OWNER_MARKER + JSON.stringify(agentDir) ? 'owned' : 'foreign';
}

function composeTimerFile(context: TimerContext, fields: CronFields): string {
  const description = escapeSystemdValue(context.task.name);
  const onCalendar = composeOnCalendar(fields);
  return [
    '[Unit]',
    OWNER_MARKER + JSON.stringify(context.agentDir),
    `Description=${description}`,
    '',
    '[Timer]',
    `OnCalendar=${onCalendar}`,
    // systemd's equivalent of launchd's wake catch-up: a fire missed while
    // the session was down (asleep, logged out, rebooting) runs once on the
    // next start instead of being silently dropped.
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    ''
  ].join('\n');
}

export function systemdTimerLocation({ home, agentId }: TimerNamespace): { dir: string; prefix: string } {
  return { dir: join(home, '.config', 'systemd', 'user'), prefix: `cradle-${agentId}-` };
}

function systemdTarget(identity: TimerIdentity): { servicePath: string; timerPath: string; timerUnit: string } {
  const { dir, prefix } = systemdTimerLocation(identity);
  const base = prefix + identity.slug;
  const timerUnit = `${base}.timer`;
  return { servicePath: join(dir, `${base}.service`), timerPath: join(dir, timerUnit), timerUnit };
}

const DAEMON_RELOAD: TimerStep = { argv: ['systemctl', '--user', 'daemon-reload'] };

export function composeSystemdRemoval(identity: TimerIdentity): TimerRemoval {
  const { servicePath, timerPath, timerUnit } = systemdTarget(identity);
  return {
    paths: [servicePath, timerPath],
    stopSteps: [{ argv: ['systemctl', '--user', 'disable', '--now', timerUnit], ignoreFailure: true }],
    reloadSteps: [DAEMON_RELOAD]
  };
}

/** Compose the unit contents and the commands to load and enable the timer. */
export function composeSystemdTimer(context: TimerContext, fields: CronFields): TimerPlan {
  const { servicePath, timerPath, timerUnit } = systemdTarget({ ...context, slug: context.task.slug });
  return {
    files: [
      { path: servicePath, content: composeServiceFile(context) },
      { path: timerPath, content: composeTimerFile(context, fields) }
    ],
    installSteps: [DAEMON_RELOAD, { argv: ['systemctl', '--user', 'enable', '--now', timerUnit] }]
  };
}

/** `loginctl show-user <user> --property=Linger` — user timers do not fire without a session unless lingering is on. */
export function composeLingerCheckArgv(user: string): readonly string[] {
  return ['loginctl', 'show-user', user, '--property=Linger'];
}

/** One-line hint for the command layer to surface when lingering is off. */
export const LINGER_HINT =
  'systemd user timers stop firing once you log out unless lingering is enabled — run `loginctl enable-linger <user>` to keep them running';
