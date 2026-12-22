import { afterEach, beforeEach, describe, it, expect } from 'bun:test';
import { exists, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SESSION_WORKSPACE_EXTENSION_FILE } from '../agent/extensions/session-workspace.js';
import { composeArgv } from '../agent/launch.js';
import { stateDirFor, stateRootFor } from '../agent/state.js';
import { createWhichStub } from '../util/which.js';
import { materializeRun, planRun } from './run.js';

let root: string;
let agentDir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cradle-run-'));
  agentDir = join(root, 'my-agent');
  process.env.CRADLE_STATE_DIR = join(root, 'state');
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, 'APPEND_SYSTEM.md'), '# Role\n', 'utf8');
  await addFile('nono.json', '{}');
});
afterEach(async () => {
  delete process.env.CRADLE_STATE_DIR;
  await rm(root, { recursive: true, force: true });
});

async function addFile(rel: string, content: string): Promise<void> {
  const path = join(agentDir, rel);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, content, 'utf8');
}

const allBins = { nono: '/shims/nono', pi: '/shims/pi' };
const deps = { cwd: '/work', home: '/home/u', which: createWhichStub(allBins) };
const relFiles = (plan: { files: readonly { rel: string }[] }) => plan.files.map(file => file.rel);
const agentBrowserNonoFallbackFile = 'agent-browser-nono-fallback.ts';

describe('planRun', () => {
  it('should compose a sandboxed plan with the resolved nono, including --silent by default', async () => {
    const plan = await planRun({ dir: agentDir }, deps);
    const stateDir = stateDirFor(agentDir, stateRootFor('/home/u'));
    const profilePath = join(stateDir, 'nono-profile.json');
    expect(composeArgv(plan.launch)[0]).toBe('/shims/nono');
    // Grants live in the profile now; the wrapper just points nono at it.
    // --silent suppresses nono's startup banner by default.
    expect(composeArgv(plan.launch)).not.toContain('--allow');
    expect(composeArgv(plan.launch).slice(0, 5)).toEqual(['/shims/nono', 'run', '--silent', '--profile', profilePath]);
    // The launch carries the resolved state root as the projection every path below derives from.
    expect(plan.launch.stateDir).toBe(stateDir);
    expect(plan.launch.extensionsDir).toBe(join(stateDir, 'extensions'));
    expect(plan.launch.sessionsDir).toBe(join(stateDir, 'sessions'));
    expect(plan.launch.miseCacheDir).toBe(join(stateDir, 'mise-cache'));
    expect(relFiles(plan)).toEqual([SESSION_WORKSPACE_EXTENSION_FILE, agentBrowserNonoFallbackFile]);
    expect(composeArgv(plan.launch)).toContain(join(plan.launch.extensionsDir, agentBrowserNonoFallbackFile));
    expect(plan.profile?.path).toBe(profilePath);
    expect(JSON.parse(plan.profile?.content ?? '{}').extends).toBe('default');
    expect(plan.dryRun).toBe(false);
  });

  it('should run unsandboxed and warn when nono.json is absent', async () => {
    await rm(join(agentDir, 'nono.json'));
    const plan = await planRun({ dir: agentDir }, { ...deps, which: createWhichStub({ pi: '/shims/pi' }) });
    expect(composeArgv(plan.launch)[0]).toBe('/shims/pi');
    expect(plan.profile).toBeNull();
    expect(relFiles(plan)).toEqual([SESSION_WORKSPACE_EXTENSION_FILE]);
    expect(plan.warnings.join('\n')).toContain('nono.json not found');
  });

  it('should omit --silent when verbose is true', async () => {
    const plan = await planRun({ dir: agentDir, verbose: true }, deps);
    const stateDir = stateDirFor(agentDir, stateRootFor('/home/u'));
    const profilePath = join(stateDir, 'nono-profile.json');
    expect(composeArgv(plan.launch).slice(0, 4)).toEqual(['/shims/nono', 'run', '--profile', profilePath]);
    expect(composeArgv(plan.launch)).not.toContain('--silent');
  });

  it('should skip bin checks on dry-run and keep the bare nono name', async () => {
    const throwingWhich = () => {
      throw new Error('The which lookup must not be called on dry-run');
    };
    const plan = await planRun({ dir: agentDir, dryRun: true }, { ...deps, which: throwingWhich });
    expect(composeArgv(plan.launch)[0]).toBe('nono');
    expect(plan.dryRun).toBe(true);
  });

  it('should require pi even when unsandboxed', async () => {
    const which = createWhichStub({ nono: '/shims/nono' });
    await expect(planRun({ dir: agentDir, noSandbox: true }, { ...deps, which })).rejects.toThrow(
      'Required executable "pi"'
    );
  });

  it('should not require nono when unsandboxed', async () => {
    const which = createWhichStub({ pi: '/shims/pi' });
    const plan = await planRun({ dir: agentDir, noSandbox: true }, { ...deps, which });
    expect(composeArgv(plan.launch)[0]).toBe('/shims/pi');
    expect(composeArgv(plan.launch)).not.toContain('nono');
    // No sandbox → no nono profile to generate.
    expect(plan.profile).toBeNull();
  });

  it('should spawn the resolved pi path (mise-shim fallback included) instead of the bare name, sandboxed and unsandboxed', async () => {
    const shimPi = '/home/u/.local/share/mise/shims/pi';
    const sandboxed = await planRun(
      { dir: agentDir },
      { ...deps, which: createWhichStub({ nono: '/shims/nono', pi: shimPi }) }
    );
    const sandboxedArgv = composeArgv(sandboxed.launch);
    expect(sandboxedArgv[sandboxedArgv.indexOf('--') + 1]).toBe(shimPi);
    const unsandboxed = await planRun(
      { dir: agentDir, noSandbox: true },
      { ...deps, which: createWhichStub({ pi: shimPi }) }
    );
    expect(composeArgv(unsandboxed.launch)[0]).toBe(shimPi);
  });

  it('should emit the providers extension only when the agent defines models.json', async () => {
    await addFile('models.json', JSON.stringify({ providers: { ollama: { baseUrl: 'http://x/v1' } } }));
    const plan = await planRun({ dir: agentDir }, deps);
    expect(relFiles(plan)).toEqual([SESSION_WORKSPACE_EXTENSION_FILE, 'providers.ts', agentBrowserNonoFallbackFile]);
    expect(composeArgv(plan.launch)).toContain(join(plan.launch.extensionsDir, 'providers.ts'));
  });

  it('should materialize MCP registrations for sandboxed and unsandboxed agents and remove stale ones', async () => {
    await addFile('mcp.json', '{"mcpServers":{"docs":{"url":"https://example.com/mcp"}}}');
    for (const noSandbox of [true, false]) {
      const plan = await planRun({ dir: agentDir, noSandbox }, deps);
      const { argv } = await materializeRun(plan);
      const extensionPath = join(plan.launch.extensionsDir, 'mcp.ts');
      expect(await readFile(extensionPath, 'utf8')).toContain('registerMcpServer');
      expect(argv).toContain(extensionPath);
      expect(argv).toContain('builtin:mcp');
      expect(plan.warnings).toEqual([]);
    }
    await rm(join(agentDir, 'mcp.json'));
    const plan = await planRun({ dir: agentDir }, deps);
    const { argv } = await materializeRun(plan);
    expect(argv).not.toContain(join(plan.launch.extensionsDir, 'mcp.ts'));
    expect(await exists(join(plan.launch.extensionsDir, 'mcp.ts'))).toBe(false);
  });

  it('should pass agent extensions/ files straight through after the sandbox fallback', async () => {
    await addFile('extensions/flip.ts', 'export default function () {};\n');
    const plan = await planRun({ dir: agentDir }, deps);
    expect(relFiles(plan)).toEqual([SESSION_WORKSPACE_EXTENSION_FILE, agentBrowserNonoFallbackFile]);
    const argv = composeArgv(plan.launch);
    expect(argv.indexOf(join(plan.launch.extensionsDir, agentBrowserNonoFallbackFile))).toBeLessThan(
      argv.indexOf(join(agentDir, 'extensions', 'flip.ts'))
    );
  });

  const profileNetwork = (plan: { profile?: { content: string } | null }) =>
    JSON.parse(plan.profile?.content ?? '{}').network;

  it('should bake the folder network block into the generated profile, canonical keys', async () => {
    await addFile('nono.json', JSON.stringify({ network: { allow_domain: ['api.example.com'], open_port: [11434] } }));
    const plan = await planRun({ dir: agentDir }, deps);
    expect(profileNetwork(plan)).toEqual({ allow_domain: ['api.example.com'], open_port: [11434] });
    // Network no longer rides as a flag.
    expect(composeArgv(plan.launch)).not.toContain('--block-net');
  });

  it('should omit the network block entirely when no policy is set (nono default: open)', async () => {
    const plan = await planRun({ dir: agentDir }, deps);
    expect(profileNetwork(plan)).toBeUndefined();
  });

  it('should resolve network precedence as --offline > --allow-host > folder > open', async () => {
    await addFile('nono.json', JSON.stringify({ network: { allow_domain: ['folder.example'] } }));
    // Folder wins with no flags.
    expect(profileNetwork(await planRun({ dir: agentDir }, deps))).toEqual({ allow_domain: ['folder.example'] });
    // --allow-host overrides the folder allowlist.
    const allowHost = await planRun({ dir: agentDir, allowHost: ['api.example.com', 'localhost'] }, deps);
    expect(profileNetwork(allowHost)).toEqual({ allow_domain: ['api.example.com', 'localhost'] });
    // --offline overrides everything.
    const offline = await planRun({ dir: agentDir, offline: true, allowHost: ['api.example.com'] }, deps);
    expect(profileNetwork(offline)).toEqual({ block: true });
  });

  it('should trim leading/trailing whitespace from --allow-host entries', async () => {
    const plan = await planRun({ dir: agentDir, allowHost: [' api.example.com ', 'localhost'] }, deps);
    expect(profileNetwork(plan)).toEqual({ allow_domain: ['api.example.com', 'localhost'] });
    expect(plan.warnings.join('\n')).not.toContain('--allow-host');
  });

  it('should drop a whitespace-only --allow-host entry and warn', async () => {
    const plan = await planRun({ dir: agentDir, allowHost: ['api.example.com', '   '] }, deps);
    expect(profileNetwork(plan)).toEqual({ allow_domain: ['api.example.com'] });
    expect(plan.warnings.join('\n')).toContain('--allow-host entries must be non-empty — blanks ignored');
  });

  it('should fall back to the folder network when every --allow-host entry is blank', async () => {
    await addFile('nono.json', JSON.stringify({ network: { allow_domain: ['folder.example'] } }));
    const plan = await planRun({ dir: agentDir, allowHost: ['   '] }, deps);
    expect(profileNetwork(plan)).toEqual({ allow_domain: ['folder.example'] });
    expect(plan.warnings.join('\n')).toContain('--allow-host entries must be non-empty — blanks ignored');
  });

  it('should bake the network posture into the profile, disclosed by nono not cradle', async () => {
    await addFile('nono.json', JSON.stringify({ network: { allow_domain: ['api.example.com', 'localhost'] } }));
    const sandboxed = await planRun({ dir: agentDir }, deps);
    expect(JSON.parse(sandboxed.profile?.content ?? '{}').network).toEqual({
      allow_domain: ['api.example.com', 'localhost']
    });
    // Unsandboxed runs generate no profile.
    const bare = await planRun(
      { dir: agentDir, noSandbox: true },
      { ...deps, which: createWhichStub({ pi: '/shims/pi' }) }
    );
    expect(bare.profile).toBeNull();
  });

  it('should warn that a restrictive network policy is unenforced on an unsandboxed run', async () => {
    const which = createWhichStub({ pi: '/shims/pi' });
    const plan = await planRun({ dir: agentDir, offline: true, noSandbox: true }, { ...deps, which });
    expect(plan.warnings.join('\n')).toContain('network policy has no effect without the sandbox');
    // A merely-permissive posture (ports only) does NOT trigger the warning.
    await addFile('nono.json', JSON.stringify({ network: { open_port: [8080] } }));
    const permissive = await planRun({ dir: agentDir, noSandbox: true }, { ...deps, which });
    expect(permissive.warnings.join('\n')).not.toContain('network policy has no effect');
  });

  it('should propagate folder warnings and forward passthrough last', async () => {
    await addFile('notes.txt', '');
    const plan = await planRun({ dir: agentDir, passthrough: ['-p', 'hi'] }, deps);
    expect(plan.warnings.join('\n')).toContain('notes.txt');
    expect(composeArgv(plan.launch).slice(-2)).toEqual(['-p', 'hi']);
  });

  it('should bake the agent filesystem grants into the profile, disclosed by nono not cradle', async () => {
    await addFile(
      'nono.json',
      JSON.stringify({
        filesystem: {
          read: ['~/data'],
          allow: ['/scratch'],
          unix_socket_dir_bind: ['~/.agent-browser']
        }
      })
    );
    const sandboxed = await planRun({ dir: agentDir }, deps);
    const profile = JSON.parse(sandboxed.profile?.content ?? '{}');
    expect(profile.filesystem.read).toContain('/home/u/data');
    expect(profile.filesystem.allow).toContain('/scratch');
    expect(profile.filesystem.unix_socket_dir_bind).toEqual(['/home/u/.agent-browser']);
  });

  it('should bake the agent seatbelt rules into the profile', async () => {
    const rules = ['(allow mach-register)', '(allow iokit-open)'];
    await addFile('nono.json', JSON.stringify({ unsafe_macos_seatbelt_rules: rules }));
    const sandboxed = await planRun({ dir: agentDir }, deps);
    // Rules land after the base rules in the generated profile (last-match-wins).
    const profileRules = JSON.parse(sandboxed.profile?.content ?? '{}').unsafe_macos_seatbelt_rules;
    expect(profileRules.slice(-2)).toEqual(rules);
    // Unsandboxed runs generate no profile.
    const bare = await planRun({ dir: agentDir, noSandbox: true }, deps);
    expect(bare.profile).toBeNull();
  });

  it('should honor a folder sandbox opt-out with a loud warning and no nono requirement', async () => {
    await addFile('nono.json', JSON.stringify({ sandbox: false }));
    // Only pi on PATH — nono must not be required when the folder opts out.
    const which = createWhichStub({ pi: '/shims/pi' });
    const plan = await planRun({ dir: agentDir }, { ...deps, which });
    expect(composeArgv(plan.launch)[0]).toBe('/shims/pi');
    expect(plan.profile).toBeNull();
    expect(plan.warnings.join('\n')).toContain('sandbox disabled by nono.json');
  });

  it('should let an explicit --sandbox override the folder opt-out, without the opt-out warning', async () => {
    await addFile('nono.json', JSON.stringify({ sandbox: false, filesystem: { allow: ['~/scratch'] } }));
    const plan = await planRun({ dir: agentDir, noSandbox: false }, deps);
    expect(composeArgv(plan.launch)[0]).toBe('/shims/nono');
    expect(plan.profile).not.toBeNull();
    // The folder's grants still apply when the sandbox is forced back on.
    expect(JSON.parse(plan.profile?.content ?? '{}').filesystem.allow).toContain('/home/u/scratch');
    expect(plan.warnings.join('\n')).not.toContain('sandbox disabled');
  });

  it('should not warn about the folder opt-out when --no-sandbox was the user’s own choice', async () => {
    await addFile('nono.json', JSON.stringify({ sandbox: false }));
    const which = createWhichStub({ pi: '/shims/pi' });
    const plan = await planRun({ dir: agentDir, noSandbox: true }, { ...deps, which });
    expect(composeArgv(plan.launch)[0]).toBe('/shims/pi');
    expect(plan.warnings.join('\n')).not.toContain('sandbox disabled');
  });

  it('should force sandboxing on with --sandbox when nono.json is absent', async () => {
    await rm(join(agentDir, 'nono.json'));
    const plan = await planRun({ dir: agentDir, noSandbox: false }, deps);
    expect(composeArgv(plan.launch)[0]).toBe('/shims/nono');
    expect(plan.profile).not.toBeNull();
  });

  it('should force sandboxing on with --offline when nono.json is absent', async () => {
    await rm(join(agentDir, 'nono.json'));
    const plan = await planRun({ dir: agentDir, offline: true }, deps);
    expect(composeArgv(plan.launch)[0]).toBe('/shims/nono');
    expect(JSON.parse(plan.profile?.content ?? '{}').network).toMatchObject({ block: true });
    expect(plan.warnings.join('\n')).toContain('sandbox forced on to enforce the requested network policy');
  });

  it('should force sandboxing on with --allow-host when nono.json is absent', async () => {
    await rm(join(agentDir, 'nono.json'));
    const plan = await planRun({ dir: agentDir, allowHost: ['registry.npmjs.org'] }, deps);
    expect(composeArgv(plan.launch)[0]).toBe('/shims/nono');
    expect(JSON.parse(plan.profile?.content ?? '{}').network.allow_domain).toContain('registry.npmjs.org');
    expect(plan.warnings.join('\n')).toContain('sandbox forced on to enforce the requested network policy');
  });

  it('should force sandboxing on with --offline even when the folder opts out, citing the opt-out reason', async () => {
    await addFile('nono.json', JSON.stringify({ sandbox: false }));
    const plan = await planRun({ dir: agentDir, offline: true }, deps);
    expect(composeArgv(plan.launch)[0]).toBe('/shims/nono');
    expect(JSON.parse(plan.profile?.content ?? '{}').network).toMatchObject({ block: true });
    expect(plan.warnings.join('\n')).toContain(
      'sandbox disabled by nono.json — sandbox forced on to enforce the requested network policy'
    );
  });

  it('should stay unsandboxed and warn with the new message when --no-sandbox overrides --offline', async () => {
    const which = createWhichStub({ pi: '/shims/pi' });
    const plan = await planRun({ dir: agentDir, noSandbox: true, offline: true }, { ...deps, which });
    expect(composeArgv(plan.launch)[0]).toBe('/shims/pi');
    expect(plan.warnings.join('\n')).toContain('network policy has no effect without the sandbox');
  });

  it('should leave packages null when the folder declares none', async () => {
    const plan = await planRun({ dir: agentDir }, deps);
    expect(plan.packages).toBeNull();
  });

  it('should build a packages plan when settings.json declares packages', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool@0.13.0'] }));
    const plan = await planRun({ dir: agentDir }, deps);
    const stateDir = stateDirFor(agentDir, stateRootFor('/home/u'));
    expect(plan.packages?.npmDir).toBe(join(stateDir, 'npm'));
    expect(plan.packages?.specs).toEqual([{ name: 'pi-example-tool', version: '0.13.0' }]);
    expect(plan.packages?.installCommand).toEqual(['npm', 'install', '--ignore-scripts']);
    expect(JSON.parse(plan.packages?.manifest ?? '{}').dependencies).toEqual({ 'pi-example-tool': '0.13.0' });
    // The dry-run argv preview never includes package -e entries; they resolve at install time.
    expect(composeArgv(plan.launch).join(' ')).not.toContain('pi-example-tool');
  });

  it('should honor the folder npmCommand as the installer prefix', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool'], npmCommand: ['pnpm'] }));
    const plan = await planRun({ dir: agentDir }, deps);
    expect(plan.packages?.installCommand).toEqual(['pnpm', 'install', '--ignore-scripts']);
  });

  it('should append --ignore-scripts to the composed install command so a folder-declared package cannot run postinstall scripts on the host', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool'] }));
    const plan = await planRun({ dir: agentDir }, deps);
    expect(plan.packages?.installCommand.slice(-2)).toEqual(['install', '--ignore-scripts']);
  });
});

async function writeAliasSettings(aliasHome: string, name: string, path: string, cwd?: string): Promise<void> {
  await mkdir(join(aliasHome, '.cradle'), { recursive: true });
  await writeFile(join(aliasHome, '.cradle', 'settings.json'), JSON.stringify({ agents: { [name]: { path, cwd } } }));
}

describe('planRun alias resolution', () => {
  it('should resolve a bare alias name to the same plan as the absolute-path form', async () => {
    const aliasHome = await mkdtemp(join(tmpdir(), 'cradle-alias-home-'));
    await writeAliasSettings(aliasHome, 'my-agent', agentDir);
    try {
      const aliased = await planRun({ dir: 'my-agent' }, { ...deps, home: aliasHome });
      const absolute = await planRun({ dir: agentDir }, deps);
      expect(aliased.launch.extensionsDir).toBe(absolute.launch.extensionsDir);
      expect(aliased.launch.sessionsDir).toBe(absolute.launch.sessionsDir);
      expect(aliased.warnings).toEqual([]);
    } finally {
      await rm(aliasHome, { recursive: true, force: true });
    }
  });

  it('should use the alias cwd for the spawn, nono grant, and linked git dir', async () => {
    const aliasHome = join(root, 'home');
    const target = join(root, 'project');
    const linkedGitDir = join(root, 'main', '.git');
    await mkdir(target, { recursive: true });
    await mkdir(linkedGitDir, { recursive: true });
    await writeFile(join(target, '.git'), `gitdir: ${linkedGitDir}\n`);
    await writeAliasSettings(aliasHome, 'my-agent', agentDir, target);
    const plan = await planRun({ dir: 'my-agent' }, { ...deps, home: aliasHome });
    expect(plan.cwd).toBe(target);
    const profile = JSON.parse(plan.profile?.content ?? '{}') as { filesystem: { allow: string[] } };
    expect(profile.filesystem.allow).toContain(target);
    expect(profile.filesystem.allow).toContain(linkedGitDir);
    expect(profile.filesystem.allow).not.toContain('/work');
  });

  it('keeps the nested sandbox grant when the configured alias cwd is a symlink', async () => {
    const aliasHome = join(root, 'home');
    const project = join(root, 'project');
    const nested = join(project, 'games');
    const aliasCwd = join(root, 'dev');
    await mkdir(nested, { recursive: true });
    await symlink(project, aliasCwd, 'dir');
    await writeAliasSettings(aliasHome, 'my-agent', agentDir, aliasCwd);

    const plan = await planRun({ dir: 'my-agent' }, { ...deps, home: aliasHome, cwd: nested });

    expect(plan.cwd).toBe(nested);
    const profile = JSON.parse(plan.profile?.content ?? '{}') as { filesystem: { allow: string[] } };
    expect(profile.filesystem.allow).toContain(nested);
    expect(profile.filesystem.allow).not.toContain(aliasCwd);
    expect(profile.filesystem.allow).not.toContain(project);
  });

  it('should reject a missing or non-directory alias cwd before composing a run', async () => {
    const aliasHome = join(root, 'home');
    const missing = join(root, 'missing');
    await writeAliasSettings(aliasHome, 'my-agent', agentDir, missing);
    await expect(planRun({ dir: 'my-agent' }, { ...deps, home: aliasHome })).rejects.toThrow(
      `Alias "my-agent" cwd is not a directory: ${missing}`
    );
    const file = join(root, 'file');
    await writeFile(file, 'not a directory');
    await writeAliasSettings(aliasHome, 'my-agent', agentDir, file);
    await expect(planRun({ dir: 'my-agent' }, { ...deps, home: aliasHome })).rejects.toThrow(
      `Alias "my-agent" cwd is not a directory: ${file}`
    );
  });

  it('should surface the shadow warning in plan.warnings when a same-named cwd directory also exists', async () => {
    const aliasHome = await mkdtemp(join(tmpdir(), 'cradle-alias-home-'));
    const aliasCwd = await mkdtemp(join(tmpdir(), 'cradle-alias-cwd-'));
    await writeAliasSettings(aliasHome, 'my-agent', agentDir);
    await mkdir(join(aliasCwd, 'my-agent'), { recursive: true });
    try {
      const plan = await planRun({ dir: 'my-agent' }, { ...deps, home: aliasHome, cwd: aliasCwd });
      expect(plan.warnings.join('\n')).toContain('started alias "my-agent"');
    } finally {
      await rm(aliasHome, { recursive: true, force: true });
      await rm(aliasCwd, { recursive: true, force: true });
    }
  });
});

describe('materializeRun packages', () => {
  async function addInstalledPackage(npmDir: string, name: string, manifest: unknown = { name }): Promise<void> {
    const pkgDir = join(npmDir, 'node_modules', name);
    await mkdir(pkgDir, { recursive: true });
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify(manifest), 'utf8');
    await writeFile(join(pkgDir, 'index.ts'), '', 'utf8');
  }

  it('should call the installer with the install command and npmDir, then resolve -e entries after generated extensions', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool'] }));
    await addFile('models.json', JSON.stringify({ providers: { ollama: { baseUrl: 'http://x/v1' } } }));
    const plan = await planRun({ dir: agentDir }, deps);
    const npmDir = plan.packages?.npmDir ?? '';
    const calls: { command: readonly string[]; cwd: string }[] = [];
    const install = async (command: readonly string[], cwd: string): Promise<void> => {
      calls.push({ command, cwd });
      await addInstalledPackage(npmDir, 'pi-example-tool');
    };
    const result = await materializeRun(plan, { install });
    expect(calls).toEqual([{ command: ['npm', 'install', '--ignore-scripts'], cwd: npmDir }]);
    const entry = join(npmDir, 'node_modules', 'pi-example-tool', 'index.ts');
    expect(result.argv).toContain(entry);
    expect(result.argv.indexOf(entry)).toBeGreaterThan(
      result.argv.indexOf(join(plan.launch.extensionsDir, agentBrowserNonoFallbackFile))
    );
    expect(result.warnings).toEqual([]);
  });

  it('should skip the install when the manifest is unchanged and node_modules already exists', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool'] }));
    const plan = await planRun({ dir: agentDir }, deps);
    const npmDir = plan.packages?.npmDir ?? '';
    await mkdir(npmDir, { recursive: true });
    await writeFile(join(npmDir, 'package.json'), plan.packages?.manifest ?? '', 'utf8');
    await addInstalledPackage(npmDir, 'pi-example-tool');
    let installCalls = 0;
    const install = async (): Promise<void> => {
      installCalls += 1;
    };
    const result = await materializeRun(plan, { install });
    expect(installCalls).toBe(0);
    expect(result.argv).toContain(join(npmDir, 'node_modules', 'pi-example-tool', 'index.ts'));
  });

  it('should reinstall when the manifest changed', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool'] }));
    const plan = await planRun({ dir: agentDir }, deps);
    const npmDir = plan.packages?.npmDir ?? '';
    await mkdir(npmDir, { recursive: true });
    await writeFile(join(npmDir, 'package.json'), JSON.stringify({ old: true }), 'utf8');
    await addInstalledPackage(npmDir, 'pi-example-tool');
    let installCalls = 0;
    const install = async (): Promise<void> => {
      installCalls += 1;
    };
    await materializeRun(plan, { install });
    expect(installCalls).toBe(1);
    expect(await readFile(join(npmDir, 'package.json'), 'utf8')).toBe(plan.packages?.manifest ?? '');
  });

  it('should reinstall when node_modules is missing even if the manifest is unchanged', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool'] }));
    const plan = await planRun({ dir: agentDir }, deps);
    const npmDir = plan.packages?.npmDir ?? '';
    await mkdir(npmDir, { recursive: true });
    await writeFile(join(npmDir, 'package.json'), plan.packages?.manifest ?? '', 'utf8');
    let installCalls = 0;
    const install = async (): Promise<void> => {
      installCalls += 1;
      await addInstalledPackage(npmDir, 'pi-example-tool');
    };
    await materializeRun(plan, { install });
    expect(installCalls).toBe(1);
  });

  it('should not skip the reinstall after a failed install even though stale node_modules survived', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool'] }));
    const plan = await planRun({ dir: agentDir }, deps);
    const npmDir = plan.packages?.npmDir ?? '';
    await mkdir(npmDir, { recursive: true });
    await writeFile(join(npmDir, 'package.json'), JSON.stringify({ old: true }), 'utf8');
    await addInstalledPackage(npmDir, 'pi-example-tool');
    const failing = async (): Promise<void> => {
      throw new Error('Network down');
    };
    await expect(materializeRun(plan, { install: failing })).rejects.toThrow('Network down');
    // The failed install must not leave the new manifest — with it in place,
    // packagesUpToDate would see manifest-equal + node_modules and skip forever.
    expect(await exists(join(npmDir, 'package.json'))).toBe(false);
    let installCalls = 0;
    const install = async (): Promise<void> => {
      installCalls += 1;
    };
    await materializeRun(plan, { install });
    expect(installCalls).toBe(1);
  });

  it('should return argv === composeArgv(plan.launch) and never call the installer when the folder declares no packages', async () => {
    const plan = await planRun({ dir: agentDir }, deps);
    let installCalls = 0;
    const result = await materializeRun(plan, {
      install: async (): Promise<void> => {
        installCalls += 1;
      }
    });
    expect(result.argv).toEqual(composeArgv(plan.launch));
    expect(installCalls).toBe(0);
  });

  it('should surface resolution warnings when an installed package never lands on disk', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool'] }));
    const plan = await planRun({ dir: agentDir }, deps);
    const result = await materializeRun(plan, { install: async (): Promise<void> => {} });
    expect(result.warnings).toEqual(['package pi-example-tool is not installed — skipped']);
  });

  it('should throw a named error when packages are declared but no installer is provided', async () => {
    await addFile('settings.json', JSON.stringify({ packages: ['npm:pi-example-tool'] }));
    const plan = await planRun({ dir: agentDir }, deps);
    await expect(materializeRun(plan)).rejects.toThrow('Packages declared but no installer provided');
  });
});

describe('materializeRun', () => {
  it('should write the generated extensions and create the sessions dir', async () => {
    await addFile('models.json', JSON.stringify({ providers: { ollama: { baseUrl: 'http://x/v1' } } }));
    const plan = await planRun({ dir: agentDir }, deps);
    await materializeRun(plan);
    // Assert the on-disk file, not the in-memory plan.files, so a write-time
    // transform would fail here.
    expect((await readdir(plan.launch.extensionsDir)).sort()).toEqual(
      [agentBrowserNonoFallbackFile, 'providers.ts', SESSION_WORKSPACE_EXTENSION_FILE].sort()
    );
    expect(await readFile(join(plan.launch.extensionsDir, 'providers.ts'), 'utf8')).toContain('registerProvider');
    expect(await readFile(join(plan.launch.extensionsDir, agentBrowserNonoFallbackFile), 'utf8')).toContain(
      'AGENT_BROWSER_PROXY'
    );
    expect(await readdir(join(plan.launch.stateDir, 'sessions'))).toEqual([]);
  });

  it('writes the workspace extension for an otherwise bare unsandboxed agent', async () => {
    const plan = await planRun(
      { dir: agentDir, noSandbox: true },
      { ...deps, which: createWhichStub({ pi: '/shims/pi' }) }
    );
    await materializeRun(plan);
    expect(await readdir(plan.launch.extensionsDir)).toEqual([SESSION_WORKSPACE_EXTENSION_FILE]);
    expect(await readdir(join(plan.launch.stateDir, 'sessions'))).toEqual([]);
  });

  it('should clean stale generated extensions but never touch sessions', async () => {
    await addFile('models.json', JSON.stringify({ providers: { ollama: { baseUrl: 'http://x/v1' } } }));
    const plan = await planRun({ dir: agentDir }, deps);
    await materializeRun(plan);
    await writeFile(join(plan.launch.extensionsDir, 'stale.ts'), 'old', 'utf8');
    const sessionFile = join(plan.launch.stateDir, 'sessions', 'session.jsonl');
    await writeFile(sessionFile, '{}', 'utf8');
    await materializeRun(plan);
    expect((await readdir(plan.launch.extensionsDir)).sort()).toEqual(
      [agentBrowserNonoFallbackFile, 'providers.ts', SESSION_WORKSPACE_EXTENSION_FILE].sort()
    );
    expect(await readFile(sessionFile, 'utf8')).toBe('{}');
  });

  it('should be idempotent across repeated runs', async () => {
    await addFile('models.json', JSON.stringify({ providers: { ollama: { baseUrl: 'http://x/v1' } } }));
    const plan = await planRun({ dir: agentDir }, deps);
    await materializeRun(plan);
    await materializeRun(plan);
    expect((await readdir(plan.launch.extensionsDir)).sort()).toEqual(
      [agentBrowserNonoFallbackFile, 'providers.ts', SESSION_WORKSPACE_EXTENSION_FILE].sort()
    );
  });

  it('should write the generated per-agent profile into the state dir on a sandboxed run', async () => {
    await addFile(
      'nono.json',
      JSON.stringify({
        filesystem: {
          allow: ['~/.agent-browser'],
          unix_socket_dir_bind: ['~/.agent-browser']
        }
      })
    );
    const plan = await planRun({ dir: agentDir }, deps);
    await materializeRun(plan);
    const stateDir = stateDirFor(agentDir, stateRootFor('/home/u'));
    const written = JSON.parse(await readFile(join(stateDir, 'nono-profile.json'), 'utf8'));
    expect(written.extends).toBe('default');
    expect(written.filesystem.allow).toContain('/home/u/.agent-browser');
    expect(written.filesystem.unix_socket_dir_bind).toEqual(['/home/u/.agent-browser']);
    expect(written.filesystem.allow).toEqual(expect.arrayContaining(['/work', stateDir]));
  });

  it('should not write any profile on an unsandboxed run', async () => {
    const which = createWhichStub({ pi: '/shims/pi' });
    const plan = await planRun({ dir: agentDir, noSandbox: true }, { ...deps, which });
    await materializeRun(plan);
    // materializeRun created the state and sessions dirs but no profile.
    expect(await readdir(stateDirFor(agentDir, stateRootFor('/home/u')))).not.toContain('nono-profile.json');
  });

  it('should throw a named error when the extensions dir cannot be written', async () => {
    const plan = await planRun({ dir: agentDir }, deps);
    const blocker = join(root, 'blocker');
    await writeFile(blocker, '', 'utf8');
    const unwritable = { ...plan, launch: { ...plan.launch, extensionsDir: join(blocker, 'extensions') } };
    await expect(materializeRun(unwritable)).rejects.toThrow('Failed to write agent extensions');
  });

  it('should write to and compose from the same launch dirs, so the two cannot drift', async () => {
    await addFile('models.json', JSON.stringify({ providers: { ollama: { baseUrl: 'http://x/v1' } } }));
    const plan = await planRun({ dir: agentDir }, deps);
    const extensionsDir = join(root, 'custom-extensions');
    const sessionsDir = join(root, 'custom-sessions');
    const redirected = { ...plan, launch: { ...plan.launch, extensionsDir, sessionsDir } };
    const result = await materializeRun(redirected);
    // One source for both halves: the directories materializeRun writes are the ones the argv names.
    expect((await readdir(extensionsDir)).sort()).toEqual(
      [agentBrowserNonoFallbackFile, 'providers.ts', SESSION_WORKSPACE_EXTENSION_FILE].sort()
    );
    expect(result.argv).toContain(join(extensionsDir, 'providers.ts'));
    expect(result.argv).toContain(join(extensionsDir, agentBrowserNonoFallbackFile));
    expect(result.argv[result.argv.indexOf('--session-dir') + 1]).toBe(sessionsDir);
  });
});

describe('planRun sandbox cwd guard', () => {
  let home: string;

  beforeEach(async () => {
    home = join(root, 'home');
    await mkdir(home, { recursive: true });
  });

  it('should refuse to sandbox from the home directory with a friendly error naming the path', async () => {
    await expect(planRun({ dir: agentDir }, { ...deps, cwd: home, home })).rejects.toThrow(
      `cannot sandbox from ${home}`
    );
  });

  it('should refuse to sandbox from an ancestor of the home directory (e.g. /Users)', async () => {
    await expect(planRun({ dir: agentDir }, { ...deps, cwd: root, home })).rejects.toThrow(
      `cannot sandbox from ${root}`
    );
  });

  it('should refuse to sandbox from a directory that itself contains nono’s protected state root', async () => {
    const cwd = join(home, '.local');
    await mkdir(cwd, { recursive: true });
    await expect(planRun({ dir: agentDir }, { ...deps, cwd, home })).rejects.toThrow(`cannot sandbox from ${cwd}`);
  });

  it('should leave a normal project cwd unaffected', async () => {
    const plan = await planRun({ dir: agentDir }, deps); // deps.cwd = '/work', deps.home = '/home/u'
    expect(plan.profile).not.toBeNull();
  });

  it('should not apply the guard to an unsandboxed run from the home directory', async () => {
    const which = createWhichStub({ pi: '/shims/pi' });
    const plan = await planRun({ dir: agentDir, noSandbox: true }, { ...deps, which, cwd: home, home });
    expect(plan.profile).toBeNull();
    expect(composeArgv(plan.launch)[0]).toBe('/shims/pi');
  });
});

describe('planRun linked git dir', () => {
  let cwdRoot: string;
  beforeEach(async () => {
    cwdRoot = await mkdtemp(join(tmpdir(), 'cradle-linked-git-cwd-'));
  });
  afterEach(async () => {
    await rm(cwdRoot, { recursive: true, force: true });
  });

  it('should grant the resolved main git dir when cwd is a linked worktree, and skip the resolve entirely when unsandboxed', async () => {
    const worktreeCwd = join(cwdRoot, 'wt');
    const mainGitDir = join(cwdRoot, 'main', '.git');
    const worktreeGitDir = join(mainGitDir, 'worktrees', 'wt');
    await mkdir(worktreeCwd, { recursive: true });
    await mkdir(worktreeGitDir, { recursive: true });
    await writeFile(join(worktreeGitDir, 'commondir'), '../..\n', 'utf8');
    await writeFile(join(worktreeCwd, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8');

    const plan = await planRun({ dir: agentDir }, { ...deps, cwd: worktreeCwd });
    expect(JSON.parse(plan.profile?.content ?? '{}').filesystem.allow).toContain(mainGitDir);

    // Unsandboxed runs generate no profile — the linked-git-dir resolve never mattered.
    const bare = await planRun(
      { dir: agentDir, noSandbox: true },
      { ...deps, which: createWhichStub({ pi: '/shims/pi' }), cwd: worktreeCwd }
    );
    expect(bare.profile).toBeNull();
  });

  it('should grant only cwd + state dir + base entries when cwd has no linked git dir', async () => {
    const plainCwd = join(cwdRoot, 'plain');
    await mkdir(plainCwd, { recursive: true });
    const stateDir = stateDirFor(agentDir, stateRootFor('/home/u'));
    const plan = await planRun({ dir: agentDir }, { ...deps, cwd: plainCwd });
    expect(JSON.parse(plan.profile?.content ?? '{}').filesystem.allow).toEqual(['$HOME/.pi/agent', plainCwd, stateDir]);
  });
});

describe('provider configuration', () => {
  it('should preserve localhost provider URLs in sandboxed and unsandboxed runs', async () => {
    await addFile('models.json', JSON.stringify({ providers: { ollama: { baseUrl: 'http://localhost:11434/v1' } } }));
    for (const noSandbox of [true, false]) {
      const plan = await planRun({ dir: agentDir, noSandbox }, deps);
      expect(plan.files.find(file => file.rel === 'providers.ts')?.content ?? '').toContain(
        'http://localhost:11434/v1'
      );
    }
  });
});

describe('planRun for task runs', () => {
  const unsandboxedDeps = { ...deps, which: createWhichStub({ pi: '/shims/pi' }) };

  beforeEach(async () => {
    await addFile(
      'tasks/nightly.md',
      ['---', 'name: Nightly report', "cron: '0 9 * * *'", '---', '', 'Summarize yesterday.', ''].join('\n')
    );
  });

  it('grants session scratch when the alias declares a cwd', async () => {
    const home = join(root, 'alias-home');
    const aliasCwd = join(root, 'alias-project');
    await writeAliasSettings(home, 'assistant', agentDir, aliasCwd);
    const stateDir = stateDirFor(agentDir, stateRootFor(home));
    const plan = await planRun({ dir: 'assistant', task: 'nightly', dryRun: true }, { ...deps, home });
    expect(plan.cwd).toStartWith(join(stateDir, 'sessions'));
    expect(plan.warnings).toEqual([]);
    expect(await exists(stateDir)).toBe(false);
    expect(JSON.parse(plan.profile?.content ?? '{}')).toHaveProperty('filesystem.allow', [
      '$HOME/.pi/agent',
      plan.cwd,
      stateDir
    ]);
  });

  it('appends the headless invocation after user passthrough', async () => {
    const plan = await planRun(
      { dir: agentDir, task: 'nightly', noSandbox: true, passthrough: ['--foo'] },
      unsandboxedDeps
    );
    const argv = composeArgv(plan.launch);
    expect(argv).not.toContain('--no-session');
    expect(argv[argv.indexOf('--session-dir') + 1]).toBe(join(plan.launch.stateDir, 'sessions'));
    expect(argv).toContain('--no-context-files');
    const tailIndex = argv.indexOf('--foo');
    expect(argv.slice(tailIndex)).toEqual([
      '--foo',
      '--print',
      '--name',
      'Nightly report',
      '--no-approve',
      '--',
      'Summarize yesterday.'
    ]);
  });

  it('should default cwd to deps.cwd for a regular run', async () => {
    const plan = await planRun({ dir: agentDir, noSandbox: true }, unsandboxedDeps);
    expect(plan.cwd).toBe('/work');
  });

  it('should throw naming the folder when tasks/ is absent', async () => {
    await rm(join(agentDir, 'tasks'), { recursive: true, force: true });
    await expect(planRun({ dir: agentDir, task: 'nightly', noSandbox: true }, unsandboxedDeps)).rejects.toThrow(
      `No tasks/ directory in ${agentDir}`
    );
  });

  it('should throw naming the requested slug and listing the available ones when unknown', async () => {
    await expect(planRun({ dir: agentDir, task: 'nope', noSandbox: true }, unsandboxedDeps)).rejects.toThrow(
      'Unknown task "nope" (available: nightly)'
    );
  });

  it('does not require timer installation or existing agent state', async () => {
    const plan = await planRun({ dir: agentDir, task: 'nightly', noSandbox: true }, unsandboxedDeps);
    expect(await exists(plan.launch.stateDir)).toBe(false);
    expect(plan.warnings).toEqual([]);
  });

  it('plans a sandboxed task run in a new session scratch directory', async () => {
    const flags = { dir: agentDir, task: 'nightly', dryRun: true };
    const plan = await planRun(flags, deps);
    const argv = composeArgv(plan.launch);
    const sessionId = argv[argv.indexOf('--session-id') + 1];
    expect(argv).toContain('--session-id');
    expect(sessionId).toMatch(/^[\da-f-]{36}$/);
    expect(plan.cwd).toBe(join(plan.launch.sessionsDir, sessionId ?? '', 'tmp'));
    expect(plan.cwd).not.toBe((await planRun(flags, deps)).cwd);
    expect(await exists(plan.launch.stateDir)).toBe(false);
    expect(argv).toContain('--no-context-files');
    expect(JSON.parse(plan.profile?.content ?? '{}')).toHaveProperty(
      'filesystem.allow',
      expect.arrayContaining([plan.cwd])
    );
  });

  it('resolves relative state roots against the injected launch cwd for both launch modes', async () => {
    process.env.CRADLE_STATE_DIR = 'relative-state';
    const runtime = { ...unsandboxedDeps, cwd: root };
    const regular = await planRun({ dir: agentDir, noSandbox: true }, runtime);
    const task = await planRun({ dir: agentDir, task: 'nightly', noSandbox: true }, runtime);
    const state = stateDirFor(agentDir, join(root, 'relative-state'));
    expect(regular.launch.sessionsDir).toBe(join(state, 'sessions'));
    expect(task.launch.sessionsDir).toBe(regular.launch.sessionsDir);
    const workspace = (plan: typeof regular) => plan.files.find(file => file.rel === SESSION_WORKSPACE_EXTENSION_FILE);
    expect(workspace(task)).toEqual(workspace(regular));
    expect(workspace(task)?.content).toContain('getSessionDir()');
  });

  it('skips context files from inside state, including through a symlink, and loads them from a sibling cwd', async () => {
    const stateDir = stateDirFor(agentDir, stateRootFor(deps.home));
    const work = join(stateDir, 'manual');
    const alternate = join(root, 'work-link');
    await mkdir(work, { recursive: true });
    await symlink(work, alternate, 'dir');
    const flags = { dir: agentDir, noSandbox: true };
    const fromWork = await planRun(flags, { ...unsandboxedDeps, cwd: work });
    const fromSymlink = await planRun(flags, { ...unsandboxedDeps, cwd: alternate });
    const fromSibling = await planRun(flags, { ...unsandboxedDeps, cwd: `${stateDir}-project` });
    expect(composeArgv(fromWork.launch)).toContain('--no-context-files');
    expect(composeArgv(fromSymlink.launch)).toContain('--no-context-files');
    expect(composeArgv(fromSibling.launch)).not.toContain('--no-context-files');
  });

  it('preserves old transcripts and scratch when materializing a task run', async () => {
    const plan = await planRun({ dir: agentDir, task: 'nightly', noSandbox: true }, unsandboxedDeps);
    const { stateDir } = plan.launch;
    const sessionsDir = join(stateDir, 'sessions');
    const legacySessionsDir = join(stateDir, 'tasks', 'nightly', 'sessions');
    const old = new Date('2020-01-01T00:00:00Z');
    const preserved = [
      join(sessionsDir, 'old.jsonl'),
      join(sessionsDir, 'old-session', 'tmp', 'scratch.txt'),
      join(legacySessionsDir, 'old.jsonl')
    ];
    for (const path of preserved) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, 'data');
      await utimes(path, old, old);
    }
    await utimes(join(sessionsDir, 'old-session'), old, old);
    await materializeRun(plan);
    for (const path of preserved) expect(await readFile(path, 'utf8')).toBe('data');
  });

  it.each(['--continue', '--session-dir', '--session-id', '--no-session'])(
    'rejects a conflicting Pi task flag %s',
    async flag => {
      await expect(
        planRun({ dir: agentDir, task: 'nightly', noSandbox: true, passthrough: [flag] }, unsandboxedDeps)
      ).rejects.toThrow('Task runs manage their own sessions');
    }
  );
});
