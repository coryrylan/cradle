import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { exists, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentId, stateDirFor, stateRootFor } from '../agent/state.js';
import { createWhichStub, type WhichFn } from '../util/which.js';
import { formatTaskList, materializeTask, planTask, type TaskPlan, type TimerCommandResult } from './task.js';

let root: string;
let agentDir: string;
let home: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cradle-task-'));
  agentDir = join(root, 'my-agent');
  home = join(root, 'home');
  await mkdir(agentDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(agentDir, 'APPEND_SYSTEM.md'), '# Role\n', 'utf8');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function addTask(name: string, frontmatter: Record<string, string>, prompt: string): Promise<void> {
  const path = join(agentDir, 'tasks', name);
  await mkdir(join(path, '..'), { recursive: true });
  const lines = [
    '---',
    ...Object.entries(frontmatter).map(([key, value]) => `${key}: ${value}`),
    '---',
    '',
    prompt,
    ''
  ];
  await writeFile(path, lines.join('\n'), 'utf8');
}

const which = createWhichStub({ cradle: '/shims/cradle' });
const now = (): Date => new Date('2030-01-01T00:00:00');

interface DepsOverrides {
  readonly which?: WhichFn;
  readonly user?: string;
}

// Functions, not module-level consts — `home` is only assigned once
// `beforeEach` runs, so a const built at module-eval time would freeze the
// pre-test (undefined) value instead of picking up each test's temp dir.
function darwinDeps(overrides: DepsOverrides = {}) {
  return { home, which, platform: 'darwin' as const, uid: 501, now, ...overrides };
}

function linuxDeps(overrides: DepsOverrides = {}) {
  return { home, which, platform: 'linux' as const, uid: 1000, now, ...overrides };
}

function okRunner(): (argv: readonly string[]) => Promise<TimerCommandResult> {
  return async () => ({ exitCode: 0, stdout: '', stderr: '' });
}

function installTarget(plan: TaskPlan) {
  return plan.targets.find(target => target.action === 'install');
}

describe('planTask', () => {
  it('should throw naming the folder when tasks/ is absent', async () => {
    await expect(planTask({ dir: agentDir, action: 'list' }, darwinDeps())).rejects.toThrow(
      `No tasks/ directory in ${agentDir}`
    );
  });

  it('rejects timer writes and removals on Windows', async () => {
    for (const action of ['install', 'remove'] as const) {
      await expect(planTask({ dir: agentDir, action }, { home, which, platform: 'win32' })).rejects.toThrow(
        'Task timer management is not supported on win32'
      );
    }
  });

  it('lists tasks without a timer backend on Windows', async () => {
    await addTask('manual.md', {}, 'Run by hand.');
    await addTask('timed.md', { cron: "'@daily'" }, 'Run daily.');
    const plan = await planTask({ dir: agentDir, action: 'list' }, { home, platform: 'win32' });
    expect(plan.rows.map(row => [row.slug, row.status])).toEqual([
      ['manual', 'manual'],
      ['timed', 'unsupported']
    ]);
    expect(formatTaskList(plan.rows)).toMatch(/timer:\s+unsupported on this platform/);
  });

  it('should resolve a bare name through the global alias table, like `cradle run` does', async () => {
    await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Do it.');
    await mkdir(join(home, '.cradle'), { recursive: true });
    await writeFile(
      join(home, '.cradle', 'settings.json'),
      JSON.stringify({ agents: { assistant: { path: agentDir } } }),
      'utf8'
    );
    // cwd deliberately has no `./assistant` directory, so this can only resolve via the alias table.
    const plan = await planTask({ dir: 'assistant', action: 'install' }, { ...darwinDeps(), cwd: root });
    // `nightly.md` exists only in the aliased folder, so its target proves the resolution.
    expect(plan.targets.map(target => target.slug)).toEqual(['nightly']);
  });

  it("should record the alias's resolved absolute path in the timer, not the alias name", async () => {
    await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Do it.');
    await mkdir(join(home, '.cradle'), { recursive: true });
    await writeFile(
      join(home, '.cradle', 'settings.json'),
      JSON.stringify({ agents: { assistant: { path: agentDir } } }),
      'utf8'
    );
    const plan = await planTask({ dir: 'assistant', action: 'install' }, { ...darwinDeps(), cwd: root });
    // An installed timer must survive the alias being renamed or deleted.
    const plist = installTarget(plan)?.timerPlan.files[0]?.content ?? '';
    expect(plist).toContain(`<string>${agentDir}</string>`);
    expect(plist).not.toContain('<string>assistant</string>');
  });

  it('should default uid to process.getuid() when not injected', async () => {
    await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Do it.');
    const plan = await planTask({ dir: agentDir, action: 'install' }, { home, which, platform: 'darwin' });
    // The uid reaches nowhere else: launchd's `gui/<uid>` domain target is its only observable effect.
    const domainTarget = `gui/${String(process.getuid?.() ?? 0)}/com.cradle.${agentId(agentDir)}.nightly`;
    expect(installTarget(plan)?.timerPlan.installSteps[0]?.argv).toEqual(['launchctl', 'bootout', domainTarget]);
  });

  describe('list', () => {
    beforeEach(async () => {
      await addTask('nightly.md', { name: 'Nightly report', cron: "'0 9 * * *'" }, 'Summarize.');
    });

    it("should list every task with cron/cwd/next-fire and status 'not-installed' before install", async () => {
      const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      expect(plan.rows).toHaveLength(1);
      const [row] = plan.rows;
      expect(row?.slug).toBe('nightly');
      expect(row?.name).toBe('Nightly report');
      expect(row?.cwd).toBe(join(stateDirFor(agentDir, stateRootFor(home)), 'sessions', '<session-id>', 'tmp'));
      expect(row?.status).toBe('not-installed');
      expect(row?.nextFire).not.toBeNull();
      expect(row?.cronError).toBeUndefined();
      expect(row?.description).toBeUndefined();
    });

    it('shows the scheduled session cwd without creating a sessions directory', async () => {
      await addTask('brief.md', { cron: "'@daily'" }, 'Summarize.');
      const sessions = join(stateDirFor(agentDir, stateRootFor(home)), 'sessions');
      const timerCwd = join(sessions, '<session-id>', 'tmp');
      const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      const row = plan.rows.find(candidate => candidate.slug === 'brief');
      expect(row?.cwd).toBe(timerCwd);
      const cwdLine = formatTaskList(plan.rows)
        .split('\n')
        .find(line => line.includes(timerCwd));
      expect(cwdLine?.trim().replace(/\s+/g, ' ')).toBe(`cwd: ${timerCwd} (timer)`);
      expect(plan.warnings).toEqual([]);
      expect(await exists(sessions)).toBe(false);
    });

    it('should carry the frontmatter description onto the list row', async () => {
      await addTask(
        'described.md',
        {
          name: 'Described',
          description: 'Summarize commits and open pull requests',
          cron: "'0 9 * * *'"
        },
        'Do it.'
      );
      const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      expect(plan.rows.find(row => row.slug === 'described')?.description).toBe(
        'Summarize commits and open pull requests'
      );
    });

    it('should print the description line under the task title and keep every value in one column', async () => {
      await addTask(
        'described.md',
        { name: 'Described', description: 'Summarize commits', cron: "'0 9 * * *'" },
        'Do it.'
      );
      const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      const described = formatTaskList(plan.rows.filter(row => row.slug === 'described'));
      const [title, description, cronLine, cwdLine, timerLine] = described.split('\n');
      expect(title).toBe('described — Described');
      expect(description).toMatch(/^\s+description:\s+Summarize commits$/);
      expect(cronLine).toContain('0 9 * * *');
      expect(cwdLine).toContain(join(stateDirFor(agentDir, stateRootFor(home)), 'sessions', '<session-id>', 'tmp'));
      expect(timerLine).toContain('not installed');
      // One shared value column regardless of label length. The shared column is the contract; its
      // width is layout, so the assertion stays tolerant of how much padding produces it.
      const valueColumn = (line: string | undefined): number => line?.match(/^\s*\S+\s+/)?.[0].length ?? -1;
      const columns = [description, cronLine, cwdLine, timerLine].map(valueColumn);
      expect(columns).toEqual(columns.map(() => columns[0] ?? -1));
      expect(columns[0]).toBeGreaterThan('description:'.length);
    });

    it('should print no description line for a task that declares none', async () => {
      const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      expect(formatTaskList(plan.rows)).not.toContain('description:');
    });

    it('should list without throwing when "cradle" is unresolvable, unlike install\'s requireBin', async () => {
      const missingWhich = createWhichStub({});
      await expect(
        planTask({ dir: agentDir, action: 'list' }, darwinDeps({ which: missingWhich }))
      ).resolves.toBeDefined();
      await expect(planTask({ dir: agentDir, action: 'install' }, darwinDeps({ which: missingWhich }))).rejects.toThrow(
        'not found on PATH'
      );
    });

    it('should not report a stale timer when "cradle" is unresolvable, since the composed content is a placeholder', async () => {
      const installPlan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
      await materializeTask(installPlan, { run: okRunner() });
      const listPlan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps({ which: createWhichStub({}) }));
      expect(listPlan.rows[0]?.status).toBe('installed');
    });

    it('should still list a task whose cron overflows the launchd dict cap, instead of aborting', async () => {
      // 59 x 23 = 1357 dicts, over the 500 cap: the emitter throws, and that
      // must land in this row rather than hiding every other task.
      await addTask('huge.md', { name: 'Huge', cron: "'1-59 1-23 * * *'" }, 'Do it.');
      const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      expect(plan.rows.map(row => row.slug).sort()).toEqual(['huge', 'nightly']);
      expect(plan.rows.find(row => row.slug === 'huge')?.cronError).toContain('over the 500-dict cap');
      expect(plan.rows.find(row => row.slug === 'nightly')?.cronError).toBeUndefined();
    });

    it('should still list a task whose name breaks the systemd unit syntax', async () => {
      // Double-quoted YAML, so `\n` is a real newline in the parsed value — the
      // only way a name can reach the systemd emitter and trip its unit-value guard.
      await addTask('bad.md', { name: '"line\\nbreak"', cron: "'0 9 * * *'" }, 'Do it.');
      const plan = await planTask({ dir: agentDir, action: 'list' }, linuxDeps());
      expect(plan.rows.map(row => row.slug).sort()).toEqual(['bad', 'nightly']);
      expect(plan.rows.find(row => row.slug === 'bad')?.cronError).toContain('newline');
    });

    it('should still list a task with an unparseable cron, reporting the error instead of aborting', async () => {
      await addTask('broken.md', { name: 'Broken', cron: "'99 * * * *'" }, 'Do it.');
      const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      expect(plan.rows).toHaveLength(2);
      const broken = plan.rows.find(row => row.slug === 'broken');
      expect(broken?.cronError).toContain('Invalid cron expression');
      expect(broken?.nextFire).toBeNull();
      expect(broken?.status).toBe('not-installed');
      // The other, valid task is unaffected.
      expect(plan.rows.find(row => row.slug === 'nightly')?.cronError).toBeUndefined();
    });

    it("should report status 'installed' once the timer files exist on disk (darwin)", async () => {
      const installPlan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
      await materializeTask(installPlan, { run: okRunner() });
      const listPlan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      expect(listPlan.rows[0]?.status).toBe('installed');
    });

    it("should report status 'stale' when the cron changes after install, instead of a passing 'installed'", async () => {
      const installPlan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
      await materializeTask(installPlan, { run: okRunner() });
      await addTask('nightly.md', { name: 'Nightly report', cron: "'0 4 * * 1-5'" }, 'Summarize.');
      const listPlan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      expect(listPlan.rows[0]?.status).toBe('stale');
      const report = formatTaskList(listPlan.rows);
      expect(report).toContain('stale');
      expect(report).toContain('cradle task install');
      // The old timer is what fires, so the row must not present this as a live next-fire.
      expect(report).toContain('next after install');
    });

    it("should report status 'stale' when only one of systemd's unit pair survives", async () => {
      const installPlan = await planTask({ dir: agentDir, action: 'install' }, linuxDeps());
      await materializeTask(installPlan, { run: okRunner() });
      const [, timerUnit] = installTarget(installPlan)?.timerPlan.files ?? [];
      await rm(timerUnit?.path ?? '', { force: true });
      const listPlan = await planTask({ dir: agentDir, action: 'list' }, linuxDeps());
      expect(listPlan.rows[0]?.status).toBe('stale');
    });

    it.each(['darwin', 'linux'] as const)(
      'reports stale for a timer whose launch directory changed on %s',
      async platform => {
        const deps = platform === 'darwin' ? darwinDeps() : linuxDeps();
        const flags = { dir: agentDir, slug: 'nightly' };
        const timerCwd = join(stateDirFor(agentDir, stateRootFor(home)), 'tasks');
        const plan = await planTask({ ...flags, action: 'install' }, deps);
        const install = async () => materializeTask(plan, { run: okRunner() });
        const status = async () => (await planTask({ dir: agentDir, action: 'list' }, deps)).rows[0]?.status;
        await install();
        expect(await status()).toBe('installed');

        const file = installTarget(plan)?.timerPlan.files.find(artifact => artifact.content.includes(timerCwd));
        if (file === undefined) throw new Error('Timer artifact has no working directory');
        await writeFile(file.path, file.content.replace(timerCwd, join(root, 'other-dir')));
        expect(await status()).toBe('stale');
        await install();
        expect(await status()).toBe('installed');
      }
    );

    it('should format an empty list distinctly', () => {
      expect(formatTaskList([])).toBe('No tasks found.');
    });

    it('should format a row with slug, name, cron, cwd, and timer status', async () => {
      const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      const report = formatTaskList(plan.rows);
      expect(report).toContain('nightly — Nightly report');
      expect(report).toContain('0 9 * * *');
      expect(report).toContain(join(stateDirFor(agentDir, stateRootFor(home)), 'sessions', '<session-id>', 'tmp'));
      expect(report).toContain('not installed');
    });

    it('should format an invalid cron row without throwing', async () => {
      await addTask('broken.md', { name: 'Broken', cron: "'99 * * * *'" }, 'Do it.');
      const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
      expect(formatTaskList(plan.rows)).toContain('INVALID');
    });
  });

  describe('slug selection', () => {
    beforeEach(async () => {
      await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Do it.');
    });

    it('should throw naming the requested slug and listing available ones when install/remove/run pass an unknown slug', async () => {
      await expect(planTask({ dir: agentDir, action: 'install', slug: 'nope' }, darwinDeps())).rejects.toThrow(
        'Unknown task "nope" (available: nightly)'
      );
    });

    it('should select every task for `install`/`remove` when no slug is given', async () => {
      await addTask('weekly.md', { name: 'Weekly', cron: "'0 9 * * 0'" }, 'Do it too.');
      const plan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
      expect(plan.targets.map(target => target.slug).sort()).toEqual(['nightly', 'weekly']);
    });

    it('should select only the matching task when a slug is given', async () => {
      await addTask('weekly.md', { name: 'Weekly', cron: "'0 9 * * 0'" }, 'Do it too.');
      const plan = await planTask({ dir: agentDir, action: 'install', slug: 'nightly' }, darwinDeps());
      expect(plan.targets.map(target => target.slug)).toEqual(['nightly']);
    });
  });

  describe('platform dispatch', () => {
    beforeEach(async () => {
      await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Do it.');
    });

    it('should compose a launchd plist target on darwin', async () => {
      const plan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
      const target = installTarget(plan);
      expect(target?.timerPlan.files[0]?.path).toContain('Library/LaunchAgents');
      expect(target?.timerPlan.installSteps[0]?.argv[0]).toBe('launchctl');
    });

    it('should compose a systemd unit pair target on linux', async () => {
      const plan = await planTask({ dir: agentDir, action: 'install' }, linuxDeps());
      const target = installTarget(plan);
      expect(target?.timerPlan.files).toHaveLength(2);
      expect(target?.timerPlan.files.every(file => file.path.includes('.config/systemd/user'))).toBe(true);
      expect(target?.timerPlan.installSteps[0]?.argv[0]).toBe('systemctl');
    });
  });

  describe('dry-run', () => {
    it('should skip the "cradle" bin check on --dry-run, like planRun does, and preview with the bare name', async () => {
      await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Do it.');
      const throwingWhich = (): never => {
        throw new Error('Which must not be called on dry-run');
      };
      const plan = await planTask(
        { dir: agentDir, action: 'install', dryRun: true },
        darwinDeps({ which: throwingWhich })
      );
      expect(plan.dryRun).toBe(true);
      const content = installTarget(plan)?.timerPlan.files[0]?.content ?? '';
      expect(content).toContain('<string>cradle</string>');
      expect(content).not.toContain('/shims/cradle');
    });
  });

  describe('linger check (linux install)', () => {
    beforeEach(async () => {
      await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Do it.');
    });

    it('should compose the linger-check argv only for install on linux', async () => {
      const installPlan = await planTask({ dir: agentDir, action: 'install' }, linuxDeps({ user: 'alice' }));
      expect(installPlan.lingerCheckArgv).toEqual(['loginctl', 'show-user', 'alice', '--property=Linger']);

      const listPlan = await planTask({ dir: agentDir, action: 'list' }, linuxDeps());
      expect(listPlan.lingerCheckArgv).toBeNull();

      const removePlan = await planTask({ dir: agentDir, action: 'remove' }, linuxDeps());
      expect(removePlan.lingerCheckArgv).toBeNull();

      const darwinInstallPlan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
      expect(darwinInstallPlan.lingerCheckArgv).toBeNull();
    });
  });
});

describe('materializeTask', () => {
  it('should refuse a --dry-run plan outright, since remove is unrecoverable', async () => {
    await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Do it.');
    const plan = await planTask({ dir: agentDir, action: 'remove', dryRun: true }, darwinDeps());
    await expect(materializeTask(plan, { run: okRunner() })).rejects.toThrow('preview only');
  });

  it('should not delete timer files or run any step for a --dry-run remove', async () => {
    await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Do it.');
    const installed = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
    await materializeTask(installed, { run: okRunner() });
    const plist = installTarget(installed)?.timerPlan.files[0]?.path ?? '';
    expect(await exists(plist)).toBe(true);

    const preview = await planTask({ dir: agentDir, action: 'remove', dryRun: true }, darwinDeps());
    const ran: string[] = [];
    await expect(
      materializeTask(preview, {
        run: async argv => {
          ran.push(argv.join(' '));
          return { exitCode: 0, stdout: '', stderr: '' };
        }
      })
    ).rejects.toThrow();
    expect(ran).toEqual([]);
    expect(await exists(plist)).toBe(true);
  });

  beforeEach(async () => {
    await addTask('nightly.md', { name: 'Nightly', cron: "'0 9 * * *'" }, 'Summarize.');
  });

  it('should write every timer file and run installSteps in order', async () => {
    const plan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
    const calls: (readonly string[])[] = [];
    await materializeTask(plan, {
      run: async argv => {
        calls.push(argv);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
    });
    const target = installTarget(plan);
    const [file] = target?.timerPlan.files ?? [];
    const installSteps = target?.timerPlan.installSteps ?? [];
    expect(file).toBeDefined();
    expect(await exists(file?.path ?? '')).toBe(true);
    expect((await readFile(file?.path ?? '', 'utf8')).length).toBeGreaterThan(0);
    expect(calls.map(argv => argv[0])).toEqual(installSteps.map(step => step.argv[0]));
  });

  it('should mkdir -p the log directory before running installSteps', async () => {
    const plan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
    await materializeTask(plan, { run: okRunner() });
    const target = installTarget(plan);
    expect(await exists(target?.timerCwd ?? '')).toBe(true);
    expect(await exists(join(stateDirFor(agentDir, stateRootFor(home)), 'tasks'))).toBe(true);
  });

  it('creates the timer log directory on install and keeps session scratch files and logs on removal', async () => {
    const flags = { dir: agentDir, slug: 'nightly' };
    const plan = await planTask({ ...flags, action: 'install' }, darwinDeps());
    const stateDir = stateDirFor(agentDir, stateRootFor(home));
    expect(await exists(stateDir)).toBe(false);
    await materializeTask(plan, {
      run: async () => {
        expect(await exists(join(stateDir, 'tasks'))).toBe(true);
        expect(await exists(join(stateDir, 'tasks', 'nightly', 'work'))).toBe(false);
        expect(await exists(join(stateDir, 'sessions'))).toBe(false);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
    });
    const artifact = installTarget(plan)?.timerPlan.files[0]?.content;
    expect(artifact).toContain(`<key>WorkingDirectory</key>\n  <string>${join(stateDir, 'tasks')}</string>`);
    expect(artifact).toContain('<key>CRADLE_STATE_DIR</key>');
    const scratchDir = join(stateDir, 'sessions', 'session-id', 'tmp');
    const output = join(scratchDir, 'report.md');
    const log = join(stateDir, 'tasks', 'nightly.log');
    await mkdir(scratchDir, { recursive: true });
    await writeFile(output, 'Report.');
    await writeFile(log, 'Timer output.');
    const remove = await planTask({ ...flags, action: 'remove' }, darwinDeps());
    await materializeTask(remove, { run: okRunner() });
    expect(await readFile(output, 'utf8')).toBe('Report.');
    expect(await readFile(log, 'utf8')).toBe('Timer output.');
  });
  it('should honor ignoreFailure and not throw when an ignorable step fails', async () => {
    const plan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
    // launchd's first install step (`launchctl bootout`) is `ignoreFailure: true`.
    await expect(
      materializeTask(plan, {
        run: async argv => ({ exitCode: argv[1] === 'bootout' ? 1 : 0, stdout: '', stderr: 'boom' })
      })
    ).resolves.toBeDefined();
  });

  it('should throw a named error when a non-ignorable step fails', async () => {
    const plan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
    await expect(
      materializeTask(plan, {
        run: async argv => ({ exitCode: argv[1] === 'bootstrap' ? 1 : 0, stdout: '', stderr: 'boom' })
      })
    ).rejects.toThrow(/Failed to install task "nightly".*boom/);
  });

  it('should throw when install/remove needs a runner but none was provided', async () => {
    const plan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
    await expect(materializeTask(plan, {})).rejects.toThrow('command runner');
  });

  it('should warn with LINGER_HINT on linux install when lingering is off', async () => {
    const plan = await planTask({ dir: agentDir, action: 'install' }, linuxDeps({ user: 'alice' }));
    const result = await materializeTask(plan, {
      run: async argv => ({ exitCode: 0, stdout: argv[0] === 'loginctl' ? 'Linger=no\n' : '', stderr: '' })
    });
    expect(result.warnings.join('\n')).toContain('loginctl enable-linger');
  });

  it('should not warn when lingering is already on', async () => {
    const plan = await planTask({ dir: agentDir, action: 'install' }, linuxDeps({ user: 'alice' }));
    const result = await materializeTask(plan, {
      run: async argv => ({ exitCode: 0, stdout: argv[0] === 'loginctl' ? 'Linger=yes\n' : '', stderr: '' })
    });
    expect(result.warnings).toEqual([]);
  });

  it('should run removeSteps and delete the timer files', async () => {
    const installPlan = await planTask({ dir: agentDir, action: 'install' }, darwinDeps());
    await materializeTask(installPlan, { run: okRunner() });
    const target = installTarget(installPlan);
    const [file] = target?.timerPlan.files ?? [];
    expect(await exists(file?.path ?? '')).toBe(true);

    const removePlan = await planTask({ dir: agentDir, action: 'remove' }, darwinDeps());
    await materializeTask(removePlan, { run: okRunner() });
    expect(await exists(file?.path ?? '')).toBe(false);
  });
});

describe('manual tasks', () => {
  it('lists a manual task with its description and timer status only', async () => {
    await addTask('brief.md', { name: 'Brief', description: 'Check priorities' }, 'Write a brief.');
    const plan = await planTask({ dir: agentDir, action: 'list' }, darwinDeps());
    expect(plan.rows).toEqual([
      { slug: 'brief', name: 'Brief', description: 'Check priorities', nextFire: null, status: 'manual' }
    ]);
    expect(formatTaskList(plan.rows)).toMatch(
      /^brief — Brief\n +description: +Check priorities\n +timer: +none \(manual\)$/
    );
  });

  it.each(['darwin', 'linux'] as const)(
    'marks a former scheduled task stale and removes its timer on %s',
    async platform => {
      const deps = platform === 'darwin' ? darwinDeps() : linuxDeps();
      await addTask('brief.md', { cron: "'@daily'" }, 'Write a brief.');
      const flags = { dir: agentDir, action: 'install', slug: 'brief' } as const;
      const first = await planTask(flags, deps);
      await materializeTask(first, { run: okRunner() });
      const paths = installTarget(first)?.timerPlan.files.map(file => file.path) ?? [];
      expect(paths).toHaveLength(platform === 'darwin' ? 1 : 2);
      if (platform === 'linux') await rm(paths[1] ?? '');
      await addTask('brief.md', {}, 'Write a brief.');

      const noCradle = { ...deps, which: createWhichStub({}) };
      const listFlags = { dir: agentDir, action: 'list' } as const;
      const stale = await planTask(listFlags, noCradle);
      expect(stale.rows).toMatchObject([{ status: 'stale' }]);
      expect(formatTaskList(stale.rows)).toContain('cradle task install');
      expect(formatTaskList(stale.rows)).not.toMatch(/(?:cron|cwd):/);

      const reconcile = await planTask(flags, noCradle);
      expect(reconcile.warnings).toEqual([]);
      expect(reconcile.lingerCheckArgv).toBeNull();
      const [target] = reconcile.targets;
      if (target?.action !== 'remove') throw new Error('Expected a timer removal');
      expect(target.removal.paths).toEqual(paths);
      const calls: (readonly string[])[] = [];
      await materializeTask(reconcile, {
        run: async argv => {
          calls.push(argv);
          const filesExist = await exists(paths[0] ?? '');
          expect(filesExist).toBe(argv.at(-1) !== 'daemon-reload');
          return { exitCode: 0, stdout: '', stderr: '' };
        }
      });
      expect(calls).toEqual([...target.removal.stopSteps, ...target.removal.reloadSteps].map(step => step.argv));
      expect(await Promise.all(paths.map(path => exists(path)))).toEqual(paths.map(() => false));
      expect((await planTask(listFlags, noCradle)).rows).toMatchObject([{ status: 'manual' }]);
    }
  );

  it('warns only when a manual task with no timer is named explicitly for install', async () => {
    await addTask('brief.md', {}, 'Write a brief.');
    const deps = linuxDeps({ which: createWhichStub({}) });
    const flags = { dir: agentDir, action: 'install' } as const;
    const named = await planTask({ ...flags, slug: 'brief' }, deps);
    expect(named.warnings).toEqual(['Task "brief" has no cron. No timer installed.']);
    expect(named.targets).toEqual([]);
    expect(named.lingerCheckArgv).toBeNull();
    await expect(materializeTask(named)).resolves.toEqual({ warnings: [] });
    expect((await planTask(flags, deps)).warnings).toEqual([]);
  });

  it('removes a manual task timer and tolerates a second removal', async () => {
    await addTask('brief.md', { cron: "'@daily'" }, 'Write a brief.');
    const install = await planTask({ dir: agentDir, action: 'install', slug: 'brief' }, darwinDeps());
    await materializeTask(install, { run: okRunner() });
    await addTask('brief.md', {}, 'Write a brief.');
    const plan = await planTask({ dir: agentDir, action: 'remove', slug: 'brief' }, darwinDeps());
    const label = `com.cradle.${agentId(agentDir)}.brief`;
    const dir = join(home, 'Library', 'LaunchAgents');
    const plist = join(dir, `${label}.plist`);
    await materializeTask(plan, { run: okRunner() });
    expect(await exists(plist)).toBe(false);

    const calls: (readonly string[])[] = [];
    await materializeTask(plan, {
      run: async argv => {
        calls.push(argv);
        return { exitCode: 1, stdout: '', stderr: 'service not found' };
      }
    });
    expect(calls).toEqual([['launchctl', 'bootout', `gui/501/${label}`]]);
  });
});

describe('orphan timers', () => {
  async function installFixture(dir: string, deps: ReturnType<typeof darwinDeps> | ReturnType<typeof linuxDeps>) {
    const plan = await planTask({ dir, action: 'install' }, deps);
    await materializeTask(plan, { run: okRunner() });
    return installTarget(plan)?.timerPlan.files.map(file => file.path) ?? [];
  }

  it.each(['darwin', 'linux'] as const)('lists orphans and removes them on bulk install on %s', async platform => {
    const deps = platform === 'darwin' ? darwinDeps() : linuxDeps();
    await addTask('vanished.md', { cron: "'@daily'" }, 'Run daily.');
    const paths = await installFixture(agentDir, deps);
    expect(paths).toHaveLength(platform === 'darwin' ? 1 : 2);
    await rm(join(agentDir, 'tasks'), { recursive: true });

    const listed = await planTask({ dir: agentDir, action: 'list' }, deps);
    expect(listed.rows).toMatchObject([{ slug: 'vanished', status: 'orphaned' }]);
    expect(formatTaskList(listed.rows)).toMatch(/timer:\s+orphaned/);
    expect(formatTaskList(listed.rows)).toContain(`cradle task remove ${agentDir} vanished`);
    const flags = { dir: agentDir, action: 'install' } as const;
    await expect(planTask({ ...flags, slug: 'vanished' }, deps)).rejects.toThrow('remove its orphaned timer');

    const preview = await planTask({ ...flags, dryRun: true }, deps);
    expect(preview.targets).toMatchObject([{ slug: 'vanished', action: 'remove', removal: { paths } }]);
    expect(await Promise.all(paths.map(path => exists(path)))).toEqual(paths.map(() => true));
    const plan = await planTask(flags, deps);
    await materializeTask(plan, { run: okRunner() });
    expect(await Promise.all(paths.map(path => exists(path)))).toEqual(paths.map(() => false));
  });

  it.each(['named', 'all'] as const)(
    'removes a %s orphan when only its owned systemd timer survives',
    async selection => {
      await addTask('vanished.md', { cron: "'@daily'" }, 'Run daily.');
      const [service, timer] = await installFixture(agentDir, linuxDeps());
      if (service === undefined || timer === undefined) throw new Error('Expected two fixture units');
      await rm(service);
      await rm(join(agentDir, 'tasks', 'vanished.md'));
      const flags = {
        dir: agentDir,
        action: 'remove',
        ...(selection === 'named' ? { slug: 'vanished' } : {})
      } as const;
      const plan = await planTask(flags, linuxDeps());
      expect(plan.targets).toMatchObject([{ slug: 'vanished', removal: { paths: [service, timer] } }]);
      await materializeTask(plan, { run: okRunner() });
      expect(await exists(timer)).toBe(false);
    }
  );

  it('leaves prefix-matching systemd units owned by a different agent', async () => {
    const otherDir = join(root, `${agentId(agentDir)}-other & agent`);
    // The sanitized basename preserves the first agent's ID as a prefix.
    await mkdir(join(otherDir, 'tasks'), { recursive: true });
    await writeFile(join(otherDir, 'APPEND_SYSTEM.md'), '# Other agent');
    await writeFile(join(otherDir, 'tasks', 'brief.md'), "---\ncron: '@daily'\n---\nDaily brief.");
    const paths = await installFixture(otherDir, linuxDeps());
    expect(paths[0]).toContain(`cradle-${agentId(agentDir)}-`);
    await addTask('manual.md', {}, 'Manual prompt.');
    const label = agentId(otherDir).slice(agentId(agentDir).length + 1) + '-brief';
    const listed = await planTask({ dir: agentDir, action: 'list' }, linuxDeps());
    expect(listed.rows.map(row => row.slug)).toEqual(['manual']);
    await expect(planTask({ dir: agentDir, action: 'remove', slug: label }, linuxDeps())).rejects.toThrow(
      'Unknown task'
    );
    const install = await planTask({ dir: agentDir, action: 'install' }, linuxDeps());
    expect(install.targets).toEqual([]);
    await materializeTask(install);
    expect(await Promise.all(paths.map(path => exists(path)))).toEqual([true, true]);
  });

  it('verifies a marker-less systemd timer through its service and ignores invalid names', async () => {
    await addTask('vanished.md', { cron: "'@daily'" }, 'Run daily.');
    const [service, timer] = await installFixture(agentDir, linuxDeps());
    if (service === undefined || timer === undefined) throw new Error('Expected two fixture units');
    const priorTimer = (await readFile(timer, 'utf8')).replace(/^# CradleAgent=.*\n/m, '');
    await writeFile(timer, priorTimer);
    const invalid = service.replace(/vanished\.service$/, '.invalid.service');
    await writeFile(invalid, (await readFile(service, 'utf8')).replace('"vanished"', '".invalid"'));
    await addTask('vanished.md', { crom: "'@daily'" }, 'Still on disk but invalid.');
    const unchanged = await planTask({ dir: agentDir, action: 'install' }, linuxDeps());
    expect(unchanged.targets).toEqual([]);
    expect(unchanged.warnings.join(' ')).toContain('unknown frontmatter keys: crom');
    await rm(join(agentDir, 'tasks', 'vanished.md'));
    const plan = await planTask({ dir: agentDir, action: 'install' }, linuxDeps());
    expect(plan.targets).toMatchObject([{ slug: 'vanished' }]);
    await materializeTask(plan, { run: okRunner() });
    expect(await exists(invalid)).toBe(true);
  });
});
