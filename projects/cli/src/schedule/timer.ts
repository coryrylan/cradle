// Shared types for scheduled task timers:
// a launchd LaunchAgent (see `./launchd.js`) on macOS, a systemd user timer
// (see `./systemd.js`) on Linux. Both emitters return the identical
// `TimerPlan` shape, so the command layer that writes files and shells out
// dispatches on platform exactly once and never branches on it again.

import type { Task } from '../agent/tasks.js';

/** Directory and agent ID identify the timer namespace on disk. */
export interface TimerNamespace {
  /** From `agent/state.ts`'s `agentId()` — e.g. `my-agent-a1b2c3d4`. Keeps two same-named folders from colliding. */
  readonly agentId: string;
  readonly home: string;
}

export interface TimerIdentity extends TimerNamespace {
  readonly slug: string;
}

/** Everything both timer emitters need to compose their platform's artifacts. */
export interface TimerContext extends TimerNamespace {
  readonly task: Task;
  readonly agentDir: string;
  /** Working directory the timer launches Cradle in. */
  readonly cwd: string;
  /** Absolute path to the `cradle` binary — launchd and systemd load no shell profile, so this is never a bare name. */
  readonly cradleBin: string;
  /** Where the task's stdout/stderr is captured. */
  readonly logPath: string;
  /** State root the timer passes to Cradle so it uses the same agent state as install. */
  readonly stateRoot: string;
  /** launchd domain target (`gui/<uid>`); systemd ignores it. */
  readonly uid: number;
}

/** One file the command layer must write before running `installSteps`. */
export interface TimerFile {
  readonly path: string;
  readonly content: string;
}

/** One argv to run, in order, as part of installing or removing a timer. */
export interface TimerStep {
  readonly argv: readonly string[];
  /** A non-zero exit is expected and must be ignored — e.g. `launchctl bootout` when nothing is loaded yet. */
  readonly ignoreFailure?: boolean;
}

/** The platform-neutral result of composing a task's OS timer — the command layer's only input. */
export interface TimerPlan {
  readonly files: readonly TimerFile[];
  readonly installSteps: readonly TimerStep[];
}

/** Paths and commands for removing a timer, even after its task loses its cron. */
export interface TimerRemoval {
  readonly paths: readonly string[];
  readonly stopSteps: readonly TimerStep[];
  /** Refresh the timer manager after the files have been deleted. */
  readonly reloadSteps: readonly TimerStep[];
}
