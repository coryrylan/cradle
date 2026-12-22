import { afterEach, beforeEach, describe, it, expect } from 'bun:test';
import { chmod, exists, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { agentId, stateDirFor, stateRootFor } from './agent/state.js';

const PKG_ROOT = resolve(import.meta.dirname, '..');

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCli(args: string[], env: Record<string, string> = {}, cwd = PKG_ROOT): Promise<CliResult> {
  const proc = Bun.spawn(['bun', join(PKG_ROOT, 'src/index.ts'), ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, HERDR_ENV: '', MOSHI_SOCKET_PATH: join(tmpdir(), 'cradle-no-daemon.sock'), ...env }
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

describe('run command', () => {
  let root: string;
  let agentDir: string;
  let env: Record<string, string>;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cradle-smoke-'));
    agentDir = join(root, 'hello');
    env = { CRADLE_STATE_DIR: join(root, 'state') };
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(agentDir, 'APPEND_SYSTEM.md'), '# Hello\n', 'utf8');
    await writeFile(join(agentDir, 'nono.json'), '{}');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function stubNono(exitCode = 0): Promise<Record<string, string>> {
    const bin = join(root, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(
      join(bin, 'nono'),
      [
        '#!/bin/sh',
        '[ "$1" = run ] || exit 90',
        'shift',
        'if [ "$1" = --silent ]; then shift; fi',
        '[ "$1" = --profile ] || exit 91',
        '/bin/cat "$2" || exit 92',
        ...(exitCode === 0 ? [] : ['echo "nono: invalid command policy" >&2']),
        `exit ${String(exitCode)}`,
        ''
      ].join('\n'),
      { mode: 0o755 }
    );
    return { ...env, HOME: root, PATH: `${bin}:${process.env.PATH ?? ''}` };
  }

  it('prints the write plan and the composed nono command on --dry-run without needing bins', async () => {
    await writeFile(
      join(agentDir, 'models.json'),
      JSON.stringify({ providers: { ollama: { baseUrl: 'http://x/v1' } } })
    );
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run'], env);
    const lines = stdout.trim().split('\n');
    expect(lines.some(line => line.startsWith('write: ') && line.endsWith('providers.ts'))).toBe(true);
    expect(lines.some(line => line.startsWith('write: ') && line.endsWith('agent-browser-nono-fallback.ts'))).toBe(
      true
    );
    expect(lines.some(line => line.startsWith('write: ') && line.endsWith('nono-profile.json'))).toBe(true);
    const command = lines.at(-1) ?? '';
    // The wrapper points nono at the generated per-agent profile; grants live inside it, not as flags.
    // --silent suppresses nono's startup banner by default. The dry-run print
    // discloses the host environment overrides too (see
    // `agent/launch.ts`'s `composeEnv`) — as a leading shell-assignment.
    expect(command.startsWith('MISE_CACHE_DIR=')).toBe(true);
    expect(command).toContain('/mise-cache nono run --silent --profile ');
    expect(command).toContain('nono-profile.json');
    expect(command).not.toContain('--allow ');
    expect(command).not.toContain('--read ');
    expect(command).toContain(`--append-system-prompt ${join(agentDir, 'APPEND_SYSTEM.md')}`);
    expect(command).toContain('-e ');
    expect(command).toContain('--session-dir');
    expect(exitCode).toBe(0);
  });

  it('should preview agent MCP registrations and explicit built-ins without connecting', async () => {
    await writeFile(join(agentDir, 'mcp.json'), '{"mcpServers":{"docs":{"url":"https://example.com/mcp"}}}');
    const { stdout, stderr, exitCode } = await runCli(['run', agentDir, '--dry-run'], env);
    expect(exitCode).toBe(0);
    expect(stderr).not.toContain('mcp.json');
    expect(stdout).toContain('write: ');
    expect(stdout).toContain('/extensions/mcp.ts');
    expect(stdout).toContain('-e builtin:mcp -e builtin:codemode -e builtin:tool-search');
    expect(await exists(env['CRADLE_STATE_DIR'] ?? '')).toBe(false);
  });

  it('should fall back to bare pi and warn when nono.json is absent', async () => {
    await rm(join(agentDir, 'nono.json'));
    const { stdout, stderr, exitCode } = await runCli(['run', agentDir, '--dry-run'], env);
    expect(stdout.trim().split('\n').at(-1)?.startsWith('pi --append-system-prompt')).toBe(true);
    expect(stdout).not.toContain('agent-browser-nono-fallback.ts');
    expect(stderr).toContain('nono.json not found');
    expect(exitCode).toBe(0);
  });

  it('should force the sandbox on with --sandbox when nono.json is absent', async () => {
    await rm(join(agentDir, 'nono.json'));
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run', '--sandbox'], env);
    const lines = stdout.trim().split('\n');
    expect(lines.some(line => line.startsWith('write: ') && line.endsWith('nono-profile.json'))).toBe(true);
    expect(lines.at(-1)).toContain('/mise-cache nono run --silent --profile ');
    expect(exitCode).toBe(0);
  });

  it('ignores a sandbox policy outside the agent root', async () => {
    await rm(join(agentDir, 'nono.json'));
    await mkdir(join(agentDir, 'sandbox'));
    await writeFile(join(agentDir, 'sandbox', 'nono.json'), JSON.stringify({ network: { block: true } }));
    const { stdout, stderr, exitCode } = await runCli(['run', agentDir, '--dry-run'], env);
    expect(exitCode).toBe(0);
    expect(stderr).toContain('not part of the agent folder format, ignored: sandbox');
    expect(stderr).toContain('nono.json not found');
    expect(stdout).not.toContain('nono-profile.json');
  });

  it('resolves a bare alias name and previews its cwd without needing bins', async () => {
    const projectDir = join(root, 'project');
    await mkdir(projectDir);
    await mkdir(join(root, '.cradle'), { recursive: true });
    await writeFile(
      join(root, '.cradle', 'settings.json'),
      JSON.stringify({ agents: { hello: { path: agentDir, cwd: projectDir } } }),
      'utf8'
    );
    const { stdout, exitCode } = await runCli(['run', 'hello', '--dry-run'], { ...env, HOME: root });
    expect(stdout).toContain(`cwd: ${projectDir}\n`);
    const command = stdout.trim().split('\n').at(-1) ?? '';
    expect(command).toContain(`--append-system-prompt ${join(agentDir, 'APPEND_SYSTEM.md')}`);
    expect(exitCode).toBe(0);
  });

  it('uses the configured alias cwd and preserves subdirectories of it', async () => {
    const projectDir = join(root, 'dev');
    const nestedDir = join(projectDir, 'games');
    const siblingDir = join(root, 'dev-other');
    const fakeBin = join(root, 'bin');
    await mkdir(nestedDir, { recursive: true });
    await mkdir(siblingDir);
    await mkdir(fakeBin);
    await mkdir(join(root, '.cradle'));
    await writeFile(
      join(root, '.cradle', 'settings.json'),
      JSON.stringify({ agents: { develop: { path: agentDir, cwd: '~/dev' } } })
    );
    const fakePi = join(fakeBin, 'pi');
    await writeFile(fakePi, '#!/bin/sh\npwd\n');
    await chmod(fakePi, 0o755);
    const runEnv = { ...env, HOME: root, PATH: `${fakeBin}:${process.env.PATH ?? ''}` };
    for (const [from, expected] of [
      [root, projectDir],
      [projectDir, projectDir],
      [nestedDir, nestedDir],
      [siblingDir, projectDir]
    ] as const) {
      const named = await runCli(['run', 'develop', '--no-sandbox'], runEnv, from);
      expect(named.exitCode).toBe(0);
      expect(named.stdout.trim()).toBe(await realpath(expected));
    }
    const explicit = await runCli(['run', agentDir, '--no-sandbox'], runEnv);
    expect(explicit.exitCode).toBe(0);
    expect(explicit.stdout.trim()).toBe(await realpath(PKG_ROOT));
  });

  it("omits --silent with --verbose to show nono's full capabilities banner", async () => {
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run', '--verbose'], env);
    const command = stdout.trim().split('\n').at(-1) ?? '';
    expect(command.startsWith('MISE_CACHE_DIR=')).toBe(true);
    expect(command).toContain('/mise-cache nono run --profile ');
    expect(command).not.toContain('--silent');
    expect(exitCode).toBe(0);
  });

  it('drops the nono wrapper with --no-sandbox', async () => {
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run', '--no-sandbox'], env);
    const lines = stdout.trim().split('\n');
    const command = lines.at(-1) ?? '';
    expect(command.startsWith('pi --append-system-prompt')).toBe(true);
    expect(command).not.toContain('nono');
    // No sandbox → no generated fallback or profile write lines.
    expect(lines.some(line => line.endsWith('agent-browser-nono-fallback.ts'))).toBe(false);
    expect(lines.some(line => line.endsWith('nono-profile.json'))).toBe(false);
    expect(exitCode).toBe(0);
  });

  it('bakes --offline into the network posture and forwards args after `--` to pi', async () => {
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run', '--offline', '--', '--resume'], env);
    const command = stdout.trim().split('\n').at(-1) ?? '';
    // Network policy lives in the generated profile now, never as a nono flag.
    expect(command).not.toContain('--block-net');
    expect(command.endsWith('--resume')).toBe(true);
    // Network policy is disclosed by nono's startup banner, not echoed by cradle.
    expect(stdout).not.toContain('sandbox network:');
    expect(exitCode).toBe(0);
  });

  it('forwards numeric-looking passthrough tokens after `--` to pi verbatim, not yargs-coerced', async () => {
    const { stdout, exitCode } = await runCli(
      ['run', agentDir, '--dry-run', '--', '--temperature', '1.10', '08', '2.0', '1e3'],
      env
    );
    const command = stdout.trim().split('\n').at(-1) ?? '';
    // Un-fixed yargs numeric coercion would turn these into 1.1, 8, 2, 1000.
    expect(command.endsWith('--temperature 1.10 08 2.0 1e3')).toBe(true);
    expect(exitCode).toBe(0);
  });

  it('bakes --allow-host into the network allowlist via the generated profile', async () => {
    const { stdout, exitCode } = await runCli(
      ['run', agentDir, '--dry-run', '--allow-host', 'api.example.com', '--allow-host', 'localhost'],
      env
    );
    // Network policy is disclosed by nono's startup banner, not echoed by cradle.
    expect(stdout).not.toContain('sandbox network:');
    // The profile is written and contains the generated command.
    expect(stdout).toContain('write: ');
    expect(stdout).toContain('nono-profile.json');
    expect(exitCode).toBe(0);
  });

  it('rejects a directory with neither SYSTEM.md nor APPEND_SYSTEM.md', async () => {
    const { stderr, exitCode } = await runCli(['run', root, '--dry-run'], env);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('Not an agent folder');
  });

  it('composes pi --system-prompt for a SYSTEM.md-only folder (replaces pi’s prompt)', async () => {
    await rm(join(agentDir, 'APPEND_SYSTEM.md'));
    await writeFile(join(agentDir, 'SYSTEM.md'), '# Role\n', 'utf8');
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run', '--no-sandbox'], env);
    const command = stdout.trim().split('\n').at(-1) ?? '';
    expect(command.startsWith(`pi --system-prompt ${join(agentDir, 'SYSTEM.md')}`)).toBe(true);
    expect(command).not.toContain('--append-system-prompt');
    expect(exitCode).toBe(0);
  });

  it('surfaces folder warnings on stderr without failing the run', async () => {
    await writeFile(join(agentDir, 'notes.txt'), '', 'utf8');
    const { stderr, exitCode } = await runCli(['run', agentDir, '--dry-run'], env);
    expect(stderr).toContain('warning:');
    expect(stderr).toContain('notes.txt');
    expect(exitCode).toBe(0);
  });

  it('materializes the extensions, spawns pi with the composed argv, and propagates its exit code', async () => {
    const fakeBin = join(root, 'bin');
    await mkdir(fakeBin, { recursive: true });
    const fakePi = join(fakeBin, 'pi');
    await writeFile(fakePi, '#!/bin/sh\necho "PI_ARGS:$@"\nexit 7\n', 'utf8');
    await chmod(fakePi, 0o755);

    const { stdout, exitCode } = await runCli(['run', agentDir, '--no-sandbox'], {
      ...env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`
    });
    expect(exitCode).toBe(7);
    expect(stdout).toContain('PI_ARGS:');
    expect(stdout).toContain(`--append-system-prompt ${join(agentDir, 'APPEND_SYSTEM.md')}`);
    const stateAgents = join(root, 'state', 'agents');
    expect(await exists(stateAgents)).toBe(true);
  });

  it('reports a materialize failure as a one-line error, not a usage dump or stack trace', async () => {
    const fakeBin = join(root, 'bin');
    await mkdir(fakeBin, { recursive: true });
    const fakePi = join(fakeBin, 'pi');
    await writeFile(fakePi, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(fakePi, 0o755);
    const blocker = join(root, 'state-blocker');
    await writeFile(blocker, '', 'utf8');

    const { stderr, exitCode } = await runCli(['run', agentDir, '--no-sandbox'], {
      ...env,
      CRADLE_STATE_DIR: blocker,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Failed to write agent extensions');
    expect(stderr).not.toContain('Usage:');
    expect(stderr).not.toMatch(/\n\s+at /);
  });

  it('honors a folder-level "sandbox": false opt-out and warns loudly on stderr', async () => {
    await writeFile(join(agentDir, 'nono.json'), JSON.stringify({ sandbox: false }));
    const { stdout, stderr, exitCode } = await runCli(['run', agentDir, '--dry-run'], env);
    const command = stdout.trim().split('\n').at(-1) ?? '';
    expect(command.startsWith('pi --append-system-prompt')).toBe(true);
    expect(command).not.toContain('nono');
    expect(stderr).toContain('sandbox disabled by nono.json');
    expect(exitCode).toBe(0);
  });

  it('lets an explicit --sandbox flag override the folder opt-out', async () => {
    await writeFile(join(agentDir, 'nono.json'), JSON.stringify({ sandbox: false }));
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run', '--sandbox'], env);
    const command = stdout.trim().split('\n').at(-1) ?? '';
    expect(command.startsWith('MISE_CACHE_DIR=')).toBe(true);
    expect(command).toContain('/mise-cache nono run --silent --profile ');
    expect(exitCode).toBe(0);
  });

  it('does not echo agent sandbox grants on stdout (disclosed by nono banner instead)', async () => {
    await writeFile(join(agentDir, 'nono.json'), JSON.stringify({ filesystem: { write: ['~/out'] } }));
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run'], env);
    expect(stdout).not.toContain('sandbox grant:');
    // The profile is written and contains the grant.
    expect(stdout).toContain('write: ');
    expect(stdout).toContain('nono-profile.json');
    expect(exitCode).toBe(0);
  });

  it('passes command policies to nono for interactive and task runs', async () => {
    const commandPolicies = {
      commands: {
        echo: {
          executable: '/bin/echo',
          from: {
            session: {
              sandbox: { fs_read: ['.'] },
              invocation_policy: {
                default: 'deny',
                allow: [
                  { argv: { exact: ['hello', 'world'] }, reason: 'Allow the full greeting' },
                  { argv: { prefix: ['hello'] } }
                ]
              }
            }
          }
        }
      }
    };
    const network = { allow_domain: ['example.com'] };
    const dataDir = join(root, 'data');
    await writeFile(
      join(agentDir, 'nono.json'),
      JSON.stringify({
        command_policies: commandPolicies,
        filesystem: { read: ['~/data'] },
        network,
        unexpected: true
      })
    );
    await mkdir(join(agentDir, 'tasks'));
    await writeFile(join(agentDir, 'tasks', 'daily.md'), "---\ncron: '0 9 * * *'\n---\nSay hello.\n");
    const runEnv = await stubNono();
    const launches = [
      { args: ['run', agentDir, '--offline'], cwd: PKG_ROOT, network: { block: true } },
      {
        args: ['task', 'run', agentDir, 'daily'],
        cwd: expect.stringMatching(/[/\\]sessions[/\\][\da-f-]{36}[/\\]tmp$/),
        network
      }
    ];
    for (const launch of launches) {
      const { stdout, stderr, exitCode } = await runCli(launch.args, runEnv);
      expect(exitCode).toBe(0);
      expect(stderr).toContain('unsupported keys ignored: unexpected');
      expect(stderr).not.toContain('command_policies');
      const profile = JSON.parse(stdout.replace('🔒 Sandbox Active\n', '')) as Record<string, unknown>;
      expect(profile.command_policies).toEqual(commandPolicies);
      expect(profile).not.toHaveProperty('unexpected');
      expect(profile.network).toEqual(launch.network);
      expect(profile.filesystem).toMatchObject({
        read: expect.arrayContaining([agentDir, dataDir]),
        allow: expect.arrayContaining([launch.cwd])
      });
    }
  });

  it('starts tasks in fresh session scratch directories and shares session storage with regular launches', async () => {
    await mkdir(join(agentDir, 'tasks'));
    await writeFile(join(agentDir, 'tasks', 'brief.md'), "---\ncron: '@daily'\n---\nWrite a brief.\n");
    await writeFile(join(agentDir, 'tasks', 'inspect.md'), '---\nname: Inspect\n---\nInspect the project.\n');
    await rm(join(agentDir, 'nono.json'));
    const stateDir = stateDirFor(agentDir, stateRootFor(root, PKG_ROOT, env['CRADLE_STATE_DIR']));
    const sessionsDir = join(stateDir, 'sessions');
    const args = ['task', 'run', agentDir, 'brief'];
    const timerPreview = await runCli(['task', 'install', agentDir, 'brief', '--dry-run'], { ...env, HOME: root });
    expect(timerPreview.exitCode).toBe(0);
    expect(timerPreview.stdout).toContain(`cwd: ${join(sessionsDir, '<session-id>', 'tmp')}\n`);

    const preview = await runCli([...args, '--dry-run'], env);
    expect(preview.exitCode).toBe(0);
    const previewSessionId = preview.stdout.match(/--session-id ([\da-f-]{36})/)?.[1];
    expect(previewSessionId).toBeDefined();
    expect(preview.stdout).toContain(`cwd: ${join(sessionsDir, previewSessionId ?? '', 'tmp')}\n`);
    expect(preview.stdout).not.toContain('--no-session');
    expect(preview.stdout).toContain(`--session-dir ${sessionsDir}`);
    expect(await exists(stateDir)).toBe(false);

    const manualArgs = ['task', 'run', agentDir, 'inspect'];
    const manualPreview = await runCli([...manualArgs, '--dry-run', '--', '--model', '003'], env);
    expect(manualPreview.exitCode).toBe(0);
    expect(manualPreview.stdout).toContain("--model 003 --print --name Inspect --no-approve -- 'Inspect the project.'");

    const bin = join(root, 'bin');
    await mkdir(bin);
    await writeFile(
      join(bin, 'pi'),
      [
        `#!${process.execPath}`,
        "import { writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "const extension = process.argv.find((arg, i) => process.argv[i - 1] === '-e' && arg.endsWith('/session-workspace.ts'));",
        'const { default: setup } = await import(extension);',
        'const hooks = {};',
        "const sessionIdFlag = process.argv.indexOf('--session-id');",
        'const id = sessionIdFlag === -1 ? process.env.TEST_PI_SESSION_ID : process.argv[sessionIdFlag + 1];',
        "const sessionsDir = process.argv[process.argv.indexOf('--session-dir') + 1];",
        'setup({ on: (name, fn) => { hooks[name] = fn; } });',
        'hooks.session_start({}, { sessionManager: { getSessionId: () => id, getSessionDir: () => sessionsDir } });',
        'const systemPromptOptions = { sections: {} };',
        'hooks.before_agent_start({ systemPromptOptions });',
        'const tmp = process.env.CRADLE_SESSION_TMP;',
        "writeFileSync(join(tmp, 'probe.txt'), id);",
        "if (sessionIdFlag !== -1) writeFileSync('relative.txt', id);",
        "const ephemeral = process.argv.includes('--no-session');",
        "if (!ephemeral) writeFileSync(join(sessionsDir, id + '.jsonl'), 'transcript');",
        'console.log(JSON.stringify({ id, cwd: process.cwd(), tmp, ephemeral, ...systemPromptOptions }));',
        ''
      ].join('\n'),
      { mode: 0o755 }
    );

    const runEnv = { ...env, PATH: `${bin}:${process.env.PATH ?? ''}`, TEST_PI_SESSION_ID: 'regular-session' };
    const regular = await runCli(['run', agentDir], runEnv);
    expect(regular.exitCode).toBe(0);
    const regularTmp = join(sessionsDir, 'regular-session', 'tmp');
    expect(JSON.parse(regular.stdout)).toMatchObject({
      cwd: await realpath(PKG_ROOT),
      tmp: regularTmp,
      ephemeral: false
    });
    expect(await exists(join(sessionsDir, 'regular-session.jsonl'))).toBe(true);

    const timerCwd = join(stateDir, 'tasks');
    await mkdir(timerCwd);
    const taskIds = new Set<string>();
    for (const [argv, cwd] of [
      [args, PKG_ROOT],
      [args, timerCwd],
      [manualArgs, PKG_ROOT]
    ] as const) {
      const result = await runCli(argv, runEnv, cwd);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout) as { id: string };
      expect(output.id).toMatch(/^[\da-f-]{36}$/);
      taskIds.add(output.id);
      const tmp = join(sessionsDir, output.id, 'tmp');
      expect(output).toMatchObject({
        cwd: await realpath(tmp),
        tmp,
        ephemeral: false,
        sections: { cradle_session_workspace: expect.stringContaining(tmp) }
      });
      expect(await readFile(join(tmp, 'relative.txt'), 'utf8')).toBe(output.id);
      expect(await exists(join(sessionsDir, `${output.id}.jsonl`))).toBe(true);
    }
    expect(taskIds.size).toBe(3);
    expect(await exists(join(stateDir, 'tasks', 'brief', 'work'))).toBe(false);
    expect(await exists(join(stateDir, 'tasks', 'brief', 'sessions'))).toBe(false);
    expect(await exists(join(stateDir, 'tasks', 'inspect', 'sessions'))).toBe(false);
  });

  it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')(
    'reports installed timers and identifies a failed timer during bulk install',
    async () => {
      const bin = join(root, 'bin');
      const tasks = join(agentDir, 'tasks');
      await mkdir(bin);
      await mkdir(tasks);
      await writeFile(join(bin, 'cradle'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await writeFile(join(bin, 'loginctl'), '#!/bin/sh\necho Linger=yes\n', { mode: 0o755 });
      await writeFile(
        join(bin, process.platform === 'darwin' ? 'launchctl' : 'systemctl'),
        [
          '#!/bin/sh',
          'case "$*" in',
          '  *reject-timer*)',
          '    if [ "$1" = bootstrap ] || [ "$2" = enable ]; then',
          '      echo "Timer registration rejected"',
          '      exit 23',
          '    fi ;;',
          'esac',
          ''
        ].join('\n'),
        { mode: 0o755 }
      );
      const installEnv = { ...env, HOME: join(root, 'home'), PATH: `${bin}:${process.env.PATH ?? ''}` };
      const args = ['task', 'install', agentDir];
      const scheduledTask = "---\ncron: '@daily'\n---\nScheduled prompt.\n";

      const noTimers = await runCli(args, installEnv);
      expect(noTimers.exitCode).toBe(0);
      expect(noTimers.stdout.trim()).toBe('No task timers to install.');

      await writeFile(join(tasks, 'brief.md'), scheduledTask);
      const success = await runCli([...args, 'brief'], installEnv);
      expect(success.exitCode).toBe(0);
      expect(success.stdout.trim()).toBe('Installed timer for task "brief".');

      await writeFile(join(tasks, 'reject-timer.md'), scheduledTask);
      const partial = await runCli(args, installEnv);
      expect(partial.exitCode).toBe(1);
      expect(partial.stdout.trim()).toBe('Installed timer for task "brief".');
      expect(partial.stderr).toContain('Failed to install task "reject-timer"');
      expect(partial.stderr).toContain('exited with status 23 — Timer registration rejected');
    }
  );

  it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')(
    'previews timer writes alongside manual and orphaned timer removals',
    async () => {
      const darwin = process.platform === 'darwin';
      const home = join(root, 'home');
      const id = agentId(agentDir);
      const timerDir = darwin ? join(home, 'Library', 'LaunchAgents') : join(home, '.config', 'systemd', 'user');
      const timerPath = (name: string): string =>
        join(timerDir, darwin ? `com.cradle.${id}.${name}.plist` : `cradle-${id}-${name}.timer`);
      await mkdir(dirname(timerPath('manual')), { recursive: true });
      const installed = new Map<string, string>();
      for (const name of ['manual', 'orphan']) {
        const content = darwin
          ? `<key>ProgramArguments</key>\n<array><string>/bin/cradle</string><string>task</string><string>run</string><string>${agentDir}</string><string>${name}</string></array>`
          : `# CradleAgent=${JSON.stringify(agentDir)}\n`;
        await writeFile(timerPath(name), content);
        installed.set(name, content);
      }
      await mkdir(join(agentDir, 'tasks'));
      await writeFile(join(agentDir, 'tasks', 'manual.md'), '---\n---\nManual prompt.\n');
      await writeFile(join(agentDir, 'tasks', 'timed.md'), "---\ncron: '@daily'\n---\nScheduled prompt.\n");

      const result = await runCli(['task', 'install', agentDir, '--dry-run'], { ...env, HOME: home });
      expect(result.exitCode).toBe(0);
      for (const [name, content] of installed) {
        expect(result.stdout).toContain(`delete: ${timerPath(name)}\n`);
        expect(await readFile(timerPath(name), 'utf8')).toBe(content);
      }
      expect(result.stdout).toContain(`write: ${timerPath('timed')}\n`);
      expect(result.stdout).toContain(darwin ? 'remove: launchctl bootout' : 'remove: systemctl --user disable');
      expect(result.stdout).not.toContain('Installed timer');
      expect(await exists(timerPath('timed'))).toBe(false);
    }
  );

  it('passes malformed nested rules to nono and propagates its rejection', async () => {
    const commandPolicies = {
      commands: { echo: { from: { session: { sandbox: {}, invocation_policy: { default: 'invalid' } } } } }
    };
    await writeFile(join(agentDir, 'nono.json'), JSON.stringify({ command_policies: commandPolicies }));
    const { stdout, stderr, exitCode } = await runCli(['run', agentDir, '--verbose'], await stubNono(23));
    expect(exitCode).toBe(23);
    expect(stderr.trim()).toBe('nono: invalid command policy');
    expect(JSON.parse(stdout)).toHaveProperty('command_policies', commandPolicies);
  });

  it('prints the packages install plan on --dry-run when settings.json declares packages', async () => {
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ packages: ['npm:pi-example-tool'] }), 'utf8');
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run'], env);
    const lines = stdout.trim().split('\n');
    expect(lines.some(line => line.startsWith('write: ') && line.endsWith(join('npm', 'package.json')))).toBe(true);
    expect(
      lines.some(line => line.startsWith('install: npm install ') && line.includes('pi-example-tool@latest'))
    ).toBe(true);
    // Dry-run never installs — the printed command still omits the package -e entries.
    const command = lines.at(-1) ?? '';
    expect(command).not.toContain('pi-example-tool');
    expect(exitCode).toBe(0);
  });

  it('does not echo agent seatbelt rules on stdout (disclosed by nono banner instead)', async () => {
    await writeFile(
      join(agentDir, 'nono.json'),
      JSON.stringify({ unsafe_macos_seatbelt_rules: ['(allow mach-register)', '(allow iokit-open)'] })
    );
    const { stdout, exitCode } = await runCli(['run', agentDir, '--dry-run'], env);
    expect(stdout).not.toContain('sandbox rule:');
    // The profile is written and contains the rules.
    expect(stdout).toContain('write: ');
    expect(stdout).toContain('nono-profile.json');
    expect(exitCode).toBe(0);
  });
});

describe('doctor command', () => {
  it('reports pi (required), nono and mise (recommended); exits non-zero only when pi is absent', async () => {
    const { stdout, exitCode } = await runCli(['doctor']);
    expect(stdout).toContain('pi');
    expect(stdout).toContain('nono');
    expect(stdout).toContain('mise');
    expect([0, 1]).toContain(exitCode);
  });
});

describe('default command', () => {
  it('shows help when no command is given', async () => {
    const { stdout, exitCode } = await runCli([]);
    expect(stdout).toContain('run [dir]');
    expect(stdout).toContain('doctor');
    expect(stdout).not.toContain('setup');
    expect(stdout).toContain('<cmd>');
    expect(stdout).not.toContain('--harness');
    expect(exitCode).toBe(0);
  });
});

describe('--help flag', () => {
  it('prints help and exits 0', async () => {
    const { stdout, exitCode } = await runCli(['--help']);
    expect(stdout).toContain('run [dir]');
    expect(stdout).toContain('--help');
    expect(exitCode).toBe(0);
  });
});

describe('unknown command', () => {
  it.each(['nonexistent', 'schedule'])('rejects the unknown command %s', async command => {
    const { stderr, exitCode } = await runCli([command]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(command);
  });
});

describe('version', () => {
  it('shows version with --version', async () => {
    const { stdout, exitCode } = await runCli(['--version']);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(exitCode).toBe(0);
  });
});
