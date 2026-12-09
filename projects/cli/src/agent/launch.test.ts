import { describe, it, expect } from 'bun:test';

import type { AgentFolder } from './folder.js';
import { composeArgv, composeEnv, composePiArgv, type LaunchSpec } from './launch.js';

function createFolder(overrides: Partial<AgentFolder> = {}): AgentFolder {
  return {
    dir: '/agents/helper',
    systemFilePath: null,
    appendSystemFilePath: '/agents/helper/APPEND_SYSTEM.md',
    settings: {},
    providersJson: null,
    mcpServersJson: null,
    skillsDir: null,
    tasksDir: null,
    extensionFiles: [],
    sandbox: {
      posture: 'enabled',
      filesystem: { read: [], write: [], allow: [], unixSocket: [], unixSocketDirBind: [] },
      unsafeMacosSeatbeltRules: []
    },
    warnings: [],
    ...overrides
  };
}

function createSpec(overrides: Partial<LaunchSpec> = {}): LaunchSpec {
  return {
    folder: createFolder(),
    stateDir: '/state/helper',
    extensionsDir: '/state/helper/extensions',
    sessionsDir: '/state/helper/sessions',
    miseCacheDir: '/state/helper/mise-cache',
    sandbox: false,
    passthrough: [],
    nonoBin: 'nono',
    piBin: 'pi',
    profilePath: '/state/helper/nono-profile.json',
    terminalIntegrations: { extensionFiles: [], socketPaths: [], env: {} },
    ...overrides
  };
}

describe('composePiArgv', () => {
  it('should compose the full argv in order for a fully populated spec', () => {
    const spec = createSpec({
      folder: createFolder({
        settings: { defaultProvider: 'ollama', defaultModel: 'qwen', defaultThinkingLevel: 'low' },
        skillsDir: '/agents/helper/skills',
        extensionFiles: ['/agents/helper/extensions/flip.ts', '/agents/helper/extensions/hooks/index.ts'],
        providersJson: '/agents/helper/models.json'
      }),
      sandbox: true,
      passthrough: ['-p', 'hi']
    });
    expect(composePiArgv(spec)).toEqual([
      'pi',
      '--append-system-prompt',
      '/agents/helper/APPEND_SYSTEM.md',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '-e',
      'builtin:mcp',
      '-e',
      'builtin:codemode',
      '-e',
      'builtin:tool-search',
      '-e',
      '/state/helper/extensions/providers.ts',
      '-e',
      '/state/helper/extensions/agent-browser-nono-fallback.ts',
      '-e',
      '/state/helper/extensions/session-workspace.ts',
      '-e',
      '/agents/helper/extensions/flip.ts',
      '-e',
      '/agents/helper/extensions/hooks/index.ts',
      '--skill',
      '/agents/helper/skills',
      '--provider',
      'ollama',
      '--model',
      'qwen',
      '--thinking',
      'low',
      '--session-dir',
      '/state/helper/sessions',
      '-p',
      'hi'
    ]);
  });

  it('should pass agent extensions as -e after the generated providers extension, sandboxed or not', () => {
    const extensionFiles = ['/agents/helper/extensions/flip.ts'];
    const sandboxed = composePiArgv(
      createSpec({
        folder: createFolder({ extensionFiles, providersJson: '/agents/helper/models.json' }),
        sandbox: true,
        extensionsDir: '/ext'
      })
    );
    expect(sandboxed.indexOf('/agents/helper/extensions/flip.ts')).toBeGreaterThan(
      sandboxed.indexOf('/ext/providers.ts')
    );
    const bare = composePiArgv(createSpec({ folder: createFolder({ extensionFiles }), sandbox: false }));
    expect(bare.indexOf('/agents/helper/extensions/flip.ts')).toBeGreaterThan(bare.indexOf('builtin:tool-search'));
  });

  it('should compose the exact minimal argv when every optional part is absent (unsandboxed)', () => {
    expect(composePiArgv(createSpec())).toEqual([
      'pi',
      '--append-system-prompt',
      '/agents/helper/APPEND_SYSTEM.md',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '-e',
      'builtin:mcp',
      '-e',
      'builtin:codemode',
      '-e',
      'builtin:tool-search',
      '-e',
      '/state/helper/extensions/session-workspace.ts',
      '--session-dir',
      '/state/helper/sessions'
    ]);
  });

  it('should map SYSTEM.md to --system-prompt (replace) and emit no --append-system-prompt when absent', () => {
    const argv = composePiArgv(
      createSpec({ folder: createFolder({ systemFilePath: '/agents/helper/SYSTEM.md', appendSystemFilePath: null }) })
    );
    expect(argv.slice(0, 3)).toEqual(['pi', '--system-prompt', '/agents/helper/SYSTEM.md']);
    expect(argv).not.toContain('--append-system-prompt');
  });

  it('should emit --system-prompt before --append-system-prompt when the folder ships both files', () => {
    const argv = composePiArgv(
      createSpec({
        folder: createFolder({
          systemFilePath: '/agents/helper/SYSTEM.md',
          appendSystemFilePath: '/agents/helper/APPEND_SYSTEM.md'
        })
      })
    );
    // pi uses --system-prompt as the base and appends --append-system-prompt on top,
    // so cradle emits both, system first, ahead of the isolation flags.
    expect(argv.slice(0, 5)).toEqual([
      'pi',
      '--system-prompt',
      '/agents/helper/SYSTEM.md',
      '--append-system-prompt',
      '/agents/helper/APPEND_SYSTEM.md'
    ]);
    expect(argv[5]).toBe('--no-extensions');
  });

  it('should place the generated providers extension after the MCP built-ins', () => {
    const argv = composePiArgv(
      createSpec({
        folder: createFolder({ providersJson: '/agents/helper/models.json' }),
        sandbox: true,
        extensionsDir: '/ext'
      })
    );
    expect(argv.indexOf('/ext/providers.ts')).toBe(argv.indexOf('builtin:tool-search') + 2);
  });

  it('should load the agent-browser nono fallback only on nono-backed runs', () => {
    const nonoBacked = composePiArgv(createSpec({ sandbox: true, extensionsDir: '/generated' }));
    expect(nonoBacked).toContain('/generated/agent-browser-nono-fallback.ts');
    const unsandboxed = composePiArgv(createSpec({ sandbox: false, extensionsDir: '/generated' }));
    expect(unsandboxed).not.toContain('/generated/agent-browser-nono-fallback.ts');
  });

  it('loads the MCP built-ins and the session workspace when no agent extensions are configured', () => {
    const argv = composePiArgv(createSpec({ sandbox: false }));
    expect(argv.filter(value => value.startsWith('builtin:'))).toEqual([
      'builtin:mcp',
      'builtin:codemode',
      'builtin:tool-search'
    ]);
    expect(argv).toContain('/state/helper/extensions/session-workspace.ts');
    expect(argv.filter(value => value === '-e')).toHaveLength(4);
    expect(argv).toContain('--no-extensions');
  });

  it('should load generated MCP registrations before agent extensions and permit --no-mcp passthrough', () => {
    const argv = composePiArgv(
      createSpec({
        folder: createFolder({ mcpServersJson: '{}', extensionFiles: ['/agent/custom.ts'] }),
        passthrough: ['--no-mcp']
      })
    );
    expect(argv.indexOf('/state/helper/extensions/mcp.ts')).toBeGreaterThan(argv.indexOf('builtin:mcp'));
    expect(argv.indexOf('/state/helper/extensions/mcp.ts')).toBeLessThan(argv.indexOf('/agent/custom.ts'));
    expect(argv.at(-1)).toBe('--no-mcp');
  });

  it('should keep passthrough args last so they win under last-wins parsing', () => {
    const argv = composePiArgv(createSpec({ passthrough: ['-p', 'hi', '--session-dir', '/custom'] }));
    expect(argv.slice(-4)).toEqual(['-p', 'hi', '--session-dir', '/custom']);
  });

  it('should place package entries after the generated providers and before the folder extensions', () => {
    const folder = createFolder({
      extensionFiles: ['/agents/helper/extensions/flip.ts'],
      providersJson: '/agents/helper/models.json'
    });
    const argv = composePiArgv(
      createSpec({
        folder,
        sandbox: true,
        extensionsDir: '/ext',
        packageEntries: ['/state/helper/npm/node_modules/pi-example-tool/index.ts']
      })
    );
    const indexOf = (value: string) => argv.indexOf(value);
    expect(indexOf('/ext/providers.ts')).toBeLessThan(indexOf('/ext/agent-browser-nono-fallback.ts'));
    expect(indexOf('/ext/agent-browser-nono-fallback.ts')).toBeLessThan(
      indexOf('/state/helper/npm/node_modules/pi-example-tool/index.ts')
    );
    expect(indexOf('/state/helper/npm/node_modules/pi-example-tool/index.ts')).toBeLessThan(
      indexOf('/agents/helper/extensions/flip.ts')
    );
  });

  it('should leave argv unchanged when packageEntries is absent', () => {
    const withEntries = createSpec({ packageEntries: ['/pkg/tool/index.ts'] });
    const { packageEntries, ...specWithoutEntries } = withEntries;
    void packageEntries;
    expect(composePiArgv(specWithoutEntries)).toEqual(composePiArgv(createSpec()));
  });

  it('should add no -e flags for an empty packageEntries array', () => {
    expect(composePiArgv(createSpec({ packageEntries: [] }))).toEqual(composePiArgv(createSpec()));
  });

  it('should spawn the resolved pi path (mise-shim fallback included), not a bare name', () => {
    const argv = composePiArgv(createSpec({ piBin: '/home/u/.local/share/mise/shims/pi' }));
    expect(argv[0]).toBe('/home/u/.local/share/mise/shims/pi');
  });

  it('should derive the providers -e path and --session-dir from the spec paths, not from the state root', () => {
    // stateDir stays at its default while extensionsDir/sessionsDir point elsewhere: the argv must
    // honor the concrete paths, because those are the directories `commands/run.ts` wrote to.
    const argv = composePiArgv(
      createSpec({
        folder: createFolder({ providersJson: '/agents/helper/models.json' }),
        extensionsDir: '/custom/extensions',
        sessionsDir: '/custom/sessions'
      })
    );
    expect(argv).toContain('/custom/extensions/providers.ts');
    expect(argv[argv.indexOf('--session-dir') + 1]).toBe('/custom/sessions');
  });
});

describe('composeArgv', () => {
  it('should return the bare pi argv when unsandboxed', () => {
    const spec = createSpec({ sandbox: false, passthrough: ['-p', 'hi'] });
    const argv = composeArgv(spec);
    expect(argv).toEqual(composePiArgv(spec));
    expect(argv[0]).toBe('pi');
  });

  it('should wrap pi in nono run pointing at the generated per-agent profile when sandboxed, with --silent by default', () => {
    const spec = createSpec({ sandbox: true });
    // Grants no longer ride as flags — they live inside the profile file (see nono/profiles.ts).
    // --silent suppresses nono's startup banner by default.
    expect(composeArgv(spec)).toEqual([
      'nono',
      'run',
      '--silent',
      '--profile',
      '/state/helper/nono-profile.json',
      '--',
      ...composePiArgv(spec)
    ]);
  });

  it('should omit --silent when verbose is true', () => {
    const spec = createSpec({ sandbox: true, verbose: true });
    const argv = composeArgv(spec);
    expect(argv).not.toContain('--silent');
    expect(argv.slice(0, 4)).toEqual(['nono', 'run', '--profile', '/state/helper/nono-profile.json']);
  });

  it('should not carry any per-flag network posture — network lives in the profile now', () => {
    const argv = composeArgv(createSpec({ sandbox: true }));
    expect(argv).not.toContain('--block-net');
    // The wrapper is exactly `nono run --silent --profile <file> --` plus the pi argv.
    expect(argv.slice(0, 5)).toEqual(['nono', 'run', '--silent', '--profile', '/state/helper/nono-profile.json']);
    expect(argv[5]).toBe('--');
  });

  it('should spawn the resolved nono and pi paths, not bare names, once both are resolved', () => {
    const argv = composeArgv(
      createSpec({
        sandbox: true,
        nonoBin: '/home/u/.local/share/mise/shims/nono',
        piBin: '/home/u/.local/share/mise/shims/pi'
      })
    );
    expect(argv[0]).toBe('/home/u/.local/share/mise/shims/nono');
    expect(argv[argv.indexOf('--') + 1]).toBe('/home/u/.local/share/mise/shims/pi');
  });

  it('should use the resolved pi path for an unsandboxed spawn, not the bare name', () => {
    const argv = composeArgv(createSpec({ sandbox: false, piBin: '/home/u/.local/share/mise/shims/pi' }));
    expect(argv[0]).toBe('/home/u/.local/share/mise/shims/pi');
  });
});

describe('composeEnv', () => {
  it('should point MISE_CACHE_DIR at the spec miseCacheDir when sandboxed', () => {
    const spec = createSpec({ sandbox: true, miseCacheDir: '/state/helper/mise-cache' });
    expect(composeEnv(spec)).toEqual({ MISE_CACHE_DIR: '/state/helper/mise-cache' });
  });

  it('should return no env entries when unsandboxed, keeping the shared host mise cache', () => {
    expect(composeEnv(createSpec({ sandbox: false }))).toEqual({});
  });

  it('should merge the terminal integration env alongside the sandboxed mise cache', () => {
    const spec = createSpec({
      sandbox: true,
      terminalIntegrations: { extensionFiles: [], socketPaths: ['/run/u/herdr.sock'], env: { HERDR_AGENT: 'pi' } }
    });
    expect(composeEnv(spec)).toEqual({ MISE_CACHE_DIR: '/state/helper/mise-cache', HERDR_AGENT: 'pi' });
  });

  it('should put the terminal integration env on an unsandboxed run too', () => {
    const spec = createSpec({
      terminalIntegrations: { extensionFiles: [], socketPaths: [], env: { HERDR_AGENT: 'pi' } }
    });
    expect(composeEnv(spec)).toEqual({ HERDR_AGENT: 'pi' });
  });
});

describe('terminal integration extensions', () => {
  it('should load the discovered hook file as an -e entry ahead of the agent’s own extensions', () => {
    const spec = createSpec({
      folder: createFolder({ extensionFiles: ['/agents/helper/extensions/custom.ts'] }),
      terminalIntegrations: {
        extensionFiles: ['/home/u/.pi/agent/extensions/herdr-agent-state.ts'],
        socketPaths: ['/run/u/herdr.sock'],
        env: { HERDR_AGENT: 'pi' }
      }
    });
    const argv = composePiArgv(spec);
    const hook = argv.indexOf('/home/u/.pi/agent/extensions/herdr-agent-state.ts');
    expect(hook).toBeGreaterThan(-1);
    expect(argv.indexOf('/agents/helper/extensions/custom.ts')).toBeGreaterThan(hook);
  });

  it('should add no hook -e entry when nothing was discovered', () => {
    const spec = createSpec({ folder: createFolder({ extensionFiles: ['/agents/helper/extensions/custom.ts'] }) });
    const argv = composePiArgv(spec);
    expect(argv.filter(entry => entry.includes('.pi/agent/extensions'))).toEqual([]);
    expect(argv).toContain('/agents/helper/extensions/custom.ts');
  });
});
