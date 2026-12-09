// Per-agent runtime state lives outside the (portable, committable) agent
// folder: generated pi extensions, session history, and (on sandboxed runs) a
// private mise cache go under `~/.cradle/agents/<basename>-<hash>/`. The hash
// keys the absolute folder path so two agents with the same basename never
// collide. `mise-cache/` is created lazily by mise itself on sandboxed runs
// (see `agent/launch.ts`'s `composeEnv`) — cradle never pre-creates or wipes it.

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export interface StatePaths {
  readonly extensionsDir: string;
  readonly sessionsDir: string;
  readonly miseCacheDir: string;
}

/** Stable, readable id for an agent folder: sanitized basename + 8-hex path hash. */
export function agentId(absDir: string): string {
  const name = basename(absDir)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const hash = createHash('sha256').update(absDir).digest('hex').slice(0, 8);
  return `${name === '' ? 'agent' : name}-${hash}`;
}

/** Resolve the state root against the caller's cwd before any launch cwd override. */
export function stateRootFor(
  home: string = homedir(),
  cwd: string = process.cwd(),
  override: string | undefined = process.env.CRADLE_STATE_DIR
): string {
  return resolve(cwd, override || join(home, '.cradle'));
}

export function stateDirFor(absDir: string, stateRoot: string): string {
  return join(stateRoot, 'agents', agentId(absDir));
}

export function taskStatePaths(stateDir: string, slug: string): { cwd: string; sessionsDir: string; logPath: string } {
  const tasksDir = join(stateDir, 'tasks');
  const taskDir = join(tasksDir, slug);
  return { cwd: join(taskDir, 'work'), sessionsDir: join(taskDir, 'sessions'), logPath: join(tasksDir, `${slug}.log`) };
}

export function statePaths(stateDir: string, task?: string): StatePaths {
  return {
    extensionsDir: join(stateDir, 'extensions'),
    sessionsDir: task === undefined ? join(stateDir, 'sessions') : taskStatePaths(stateDir, task).sessionsDir,
    miseCacheDir: join(stateDir, 'mise-cache')
  };
}
