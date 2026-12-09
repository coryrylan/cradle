// Discover timer artifacts without trusting a filename prefix to prove ownership.

import { readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { isTaskSlug } from '../agent/tasks.js';
import { readTextIfExists } from '../setup/install.js';
import { hasErrorCode } from '../setup/utils.js';
import { hasLaunchdOwner, launchdTimerLocation } from './launchd.js';
import { hasSystemdServiceOwner, systemdTimerLocation, systemdTimerOwner } from './systemd.js';
import type { TimerNamespace } from './timer.js';

export type TimerPlatform = 'darwin' | 'linux';
type Ownership = 'owned' | 'foreign' | 'unknown';

interface DiscoveryContext extends TimerNamespace {
  readonly agentDir: string;
  readonly platform: TimerPlatform;
}

interface TimerCandidate {
  readonly slug: string;
  readonly ownership: Ownership;
}

/** Each matching name maps to whether the on-disk artifacts prove ownership. */
export async function discoverTimers(context: DiscoveryContext): Promise<ReadonlyMap<string, boolean>> {
  const { dir, prefix } = context.platform === 'darwin' ? launchdTimerLocation(context) : systemdTimerLocation(context);
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return [];
    throw error;
  });
  const matches = entries.filter(entry => entry.name.startsWith(prefix));
  const candidates = await Promise.all(
    matches.map(async entry => {
      const extension = extname(entry.name);
      const slug = entry.name.slice(prefix.length, -extension.length);
      if (!isTaskSlug(slug) || !isTimerExtension(context.platform, extension)) return null;
      if (!entry.isFile()) return { slug, ownership: 'foreign' } satisfies TimerCandidate;
      const content = await readTextIfExists(join(dir, entry.name));
      return content === undefined
        ? null
        : { slug, ownership: artifactOwner(extension, content, context.agentDir, slug) };
    })
  );
  return groupByOwnership(candidates);
}

function isTimerExtension(platform: TimerPlatform, extension: string): boolean {
  return platform === 'darwin' ? extension === '.plist' : extension === '.service' || extension === '.timer';
}

function artifactOwner(extension: string, content: string, agentDir: string, slug: string): Ownership {
  if (extension === '.timer') return systemdTimerOwner(content, agentDir);
  const matches =
    extension === '.plist' ? hasLaunchdOwner(content, agentDir, slug) : hasSystemdServiceOwner(content, agentDir, slug);
  return matches ? 'owned' : 'foreign';
}

function groupByOwnership(candidates: readonly (TimerCandidate | null)[]): ReadonlyMap<string, boolean> {
  const bySlug = new Map<string, Set<Ownership>>();
  for (const candidate of candidates) {
    if (candidate === null) continue;
    const owners = bySlug.get(candidate.slug) ?? new Set<Ownership>();
    owners.add(candidate.ownership);
    bySlug.set(candidate.slug, owners);
  }
  // A systemd service can prove ownership of its companion timer. An explicit
  // mismatch in either artifact makes the whole unit name unsafe to remove.
  return new Map([...bySlug].map(([slug, owners]) => [slug, owners.has('owned') && !owners.has('foreign')]));
}
