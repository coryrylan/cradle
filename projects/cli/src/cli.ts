#!/usr/bin/env bun

import { join } from 'node:path';

import yargs from 'yargs';

import pkg from '../package.json' with { type: 'json' };
import { composeArgv, composeEnv } from './agent/launch.js';
import { doctorExitCode, formatDoctorReport, normalizeVersionOutput, runDoctor } from './commands/doctor.js';
import { materializeRun, planRun, type RunFlags, type RunPlan } from './commands/run.js';
import { formatTaskList, materializeTask, planTask, type TaskFlags, type TaskPlan } from './commands/task.js';
import { quoteCommandPart } from './setup/utils.js';
import { styleWarning } from './util/style.js';
import { runCaptureAll, runForeground, runInstall } from './util/proc.js';

const cli = yargs(process.argv.slice(2))
  .scriptName('cradle')
  .version(pkg.version)
  .usage('$0 <cmd> [args]')
  // Both flags are required to stop yargs from numerically coercing passthrough
  // tokens after `--` (verified empirically: 'parse-numbers' alone only covers
  // declared/unknown *option* values, not the positional-like `--` array).
  .parserConfiguration({ 'populate--': true, 'parse-numbers': false, 'parse-positional-numbers': false })
  .strict();

cli.command(
  '$0',
  'show help',
  () => {},
  async () => {
    console.log(await cli.getHelp());
  }
);

cli.command(
  'run [dir]',
  'run an agent folder with pi, sandboxed when nono.json is present',
  builder =>
    builder
      .positional('dir', {
        type: 'string',
        default: '.',
        describe: 'agent folder, or a name from ~/.cradle/settings.json (default: .)'
      })
      .option('offline', {
        type: 'boolean',
        description: 'block all outbound network (overrides the folder network policy; implies --sandbox)'
      })
      .option('allow-host', {
        type: 'array',
        string: true,
        description: 'restrict network to these hosts (repeatable; overrides the folder allowlist; implies --sandbox)'
      })
      .option('sandbox', {
        type: 'boolean',
        description:
          'run sandboxed (--sandbox forces it when no nono.json enables it or the folder opts out; --no-sandbox disables)'
      })
      .option('verbose', {
        type: 'boolean',
        default: false,
        description: "show nono's full sandbox capabilities banner instead of the one-line status"
      })
      .option('dry-run', {
        type: 'boolean',
        default: false,
        description: 'print the write plan + command, do not spawn'
      })
      .epilogue('Everything after `--` is forwarded to pi.'),
  async argv => {
    const passthrough = readPiPassthrough(argv['--']);
    const allowHost = ((argv.allowHost as readonly unknown[] | undefined) ?? []).map(String);
    const flags: RunFlags = {
      dir: argv.dir,
      dryRun: argv.dryRun,
      ...(argv.sandbox !== undefined ? { noSandbox: !argv.sandbox } : {}),
      ...(argv.offline ? { offline: true } : {}),
      ...(allowHost.length ? { allowHost } : {}),
      ...(argv.verbose ? { verbose: true } : {}),
      ...(passthrough.length ? { passthrough } : {})
    };
    await executeRun(flags);
  }
);

cli.command(
  'task <action> [dir] [name]',
  'run tasks/*.md prompts and manage their optional launchd or systemd timers',
  builder =>
    builder
      .positional('action', {
        type: 'string',
        choices: ['list', 'install', 'remove', 'run'] as const,
        demandOption: true,
        describe: 'list every task, install/remove their timers, or run one now'
      })
      .positional('dir', {
        type: 'string',
        default: '.',
        describe: 'agent folder, or a name from ~/.cradle/settings.json (default: .)'
      })
      .positional('name', {
        type: 'string',
        describe: 'task filename without .md — required for `run`, optional for `install` and `remove`'
      })
      .option('dry-run', {
        type: 'boolean',
        default: false,
        description: 'install/remove/run: preview without making changes'
      }),
  async argv => {
    // `run` is the task itself, not timer management: it goes through the same
    // pipeline an interactive `cradle run` uses, which is exactly what an
    // installed timer invokes. Everything else manages the timers.
    if (argv.action === 'run') {
      if (argv.name === undefined) {
        reportError(new Error('A task name is required: cradle task run <dir> <name>'));
        return;
      }
      const passthrough = readPiPassthrough(argv['--']);
      await executeRun({ dir: argv.dir, task: argv.name, dryRun: argv.dryRun, passthrough });
      return;
    }
    await executeTask({
      dir: argv.dir,
      action: argv.action,
      ...(argv.name !== undefined ? { slug: argv.name } : {}),
      ...(argv.dryRun ? { dryRun: true } : {})
    });
  }
);

function readPiPassthrough(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

cli.command(
  'doctor',
  'check pi / nono / mise on PATH',
  () => {},
  async () => {
    const checks = await runDoctor({ readVersion: readBinVersion });
    console.log(formatDoctorReport(checks));
    process.exitCode = doctorExitCode(checks);
  }
);

// Every failure exits with the one-line message pattern; a rejection escaping a
// yargs handler would print the full usage dump plus a stack trace instead.
async function executeRun(flags: RunFlags): Promise<void> {
  try {
    const plan = await planRun(flags);
    printWarnings(plan.warnings);
    if (plan.dryRun) {
      printDryRun(plan);
      return;
    }
    const result = await materializeRun(plan, {
      install: runInstall
    });
    printWarnings(result.warnings);
    if (plan.profile !== null && !flags.verbose) console.log('🔒 Sandbox Active');
    process.exit(await runForeground(result.argv, composeEnv(plan.launch), plan.cwd));
  } catch (err) {
    reportError(err);
  }
}

// Same one-line-error contract as `executeRun` — a rejection escaping the
// yargs handler would print the full usage dump plus a stack trace instead.
async function executeTask(flags: TaskFlags): Promise<void> {
  try {
    const plan = await planTask(flags);
    printWarnings(plan.warnings);
    if (plan.action === 'list') {
      console.log(formatTaskList(plan.rows));
      return;
    }
    if (plan.dryRun) {
      printTaskDryRun(plan);
      return;
    }
    const result = await materializeTask(plan, {
      run: runCaptureAll,
      onTimerApplied: ({ action, slug }) => {
        if (plan.action === 'install') {
          const verb = action === 'install' ? 'Installed' : 'Removed';
          console.log(`${verb} timer for task "${slug}".`);
        }
      }
    });
    printWarnings(result.warnings);
    if (plan.action === 'install' && flags.slug === undefined && plan.targets.length === 0) {
      console.log('No task timers to install.');
    }
  } catch (err) {
    reportError(err);
  }
}

// The dry-run preview for a mutating action: exactly what it would run and
// touch, per selected task, without doing any of it. `remove` needs this
// as much as `install` does — more, since its effects are unrecoverable.
function printTaskDryRun(plan: TaskPlan): void {
  for (const target of plan.targets) {
    if (target.action === 'install') {
      console.log(`cwd: ${target.cwd}`);
      for (const file of target.timerPlan.files) console.log(`write: ${file.path}`);
      for (const step of target.timerPlan.installSteps)
        console.log(`install: ${step.argv.map(quoteCommandPart).join(' ')}`);
      continue;
    }
    for (const step of target.removal.stopSteps) console.log(`remove: ${step.argv.map(quoteCommandPart).join(' ')}`);
    for (const path of target.removal.paths) console.log(`delete: ${path}`);
    for (const step of target.removal.reloadSteps) console.log(`remove: ${step.argv.map(quoteCommandPart).join(' ')}`);
  }
}

function printDryRun(plan: RunPlan): void {
  for (const file of plan.files) console.log(`write: ${join(plan.launch.extensionsDir, file.rel)}`);
  if (plan.profile !== null) console.log(`write: ${plan.profile.path}`);
  if (plan.packages !== null) printPackagesPlan(plan.packages);
  console.log(`cwd: ${plan.cwd}`);
  if (plan.profile !== null) console.log(`sandbox allow: ${plan.cwd}`);
  // The dry-run print is an audit surface, so it must disclose the spawn env
  // too (host mise and terminal overrides, see `agent/launch.ts`'s `composeEnv`)
  // — not just the argv.
  const envPrefix = Object.entries(composeEnv(plan.launch)).map(([key, value]) => `${key}=${quoteCommandPart(value)}`);
  const argv = composeArgv(plan.launch);
  console.log([...envPrefix, ...argv.map(quoteCommandPart)].join(' '));
}

// Dry-run never installs; the printed argv legitimately omits the package `-e`
// entries below — they resolve at install time, after this preview prints.
function printPackagesPlan(packages: NonNullable<RunPlan['packages']>): void {
  console.log(`write: ${join(packages.npmDir, 'package.json')}`);
  const specSummary = packages.specs.map(spec => `${spec.name}@${spec.version}`).join(', ');
  console.log(`install: ${packages.installCommand.join(' ')} (${packages.npmDir}): ${specSummary}`);
}

function printWarnings(warnings: readonly string[]): void {
  const stderrTty = process.stderr.isTTY;
  for (const warning of warnings) console.error(styleWarning(`warning: ${warning}`, stderrTty));
}

/**
 * Read a bin's version output. stderr is ignored rather than captured, a missing bin resolves to
 * `null` instead of rejecting (`Bun.spawn` throws ENOENT rather than exiting non-zero — the same
 * reason `commands/task.ts` wraps its linger probe), and a non-zero exit reports no version.
 * A bin that answers but prints nothing version-shaped is `null` too — see `normalizeVersionOutput`.
 */
async function readBinVersion(binPath: string): Promise<string | null> {
  try {
    const proc = Bun.spawn([binPath, '--version'], { stdout: 'pipe', stderr: 'ignore' });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (exitCode !== 0) return null;
    return normalizeVersionOutput(stdout);
  } catch {
    return null;
  }
}

function reportError(err: unknown): void {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

void cli.parse();
