import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodexCliAdapter } from './codex.js';
import { CopilotAdapter } from './copilot.js';
import { OpenCodeAdapter } from './opencode.js';
import { GeminiCliAdapter } from './gemini.js';
import { CursorAdapter } from './cursor.js';
import { WindsurfAdapter } from './windsurf.js';
import { ClineAdapter } from './cline.js';
import { VibeAdapter } from './vibe.js';
import type { RtkInitFn } from '../toolchain/rtk.js';
import { rtkMessage } from '../toolchain/rtk.js';

interface RtkCall {
  args: string[];
  cwd: string;
}

/**
 * A fake `rtk init` that records argv and writes the files verified for the
 * real rtk 0.42.4 (see docs/research/rtk-init-delegation.md).
 */
function fakeRtkInit(): { fn: RtkInitFn; calls: RtkCall[] } {
  const calls: RtkCall[] = [];
  const fn: RtkInitFn = (args, cwd) => {
    calls.push({ args, cwd });
    const joined = args.join(' ');
    if (joined === '--codex') {
      fs.writeFileSync(path.join(cwd, 'RTK.md'), '# RTK\n\nToken-optimized CLI proxy.\n');
    } else if (joined === '--copilot') {
      fs.mkdirSync(path.join(cwd, '.github', 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(cwd, '.github', 'copilot-instructions.md'), '# Copilot\n');
      fs.writeFileSync(
        path.join(cwd, '.github', 'hooks', 'rtk-rewrite.json'),
        '{"version":1,"hooks":{"PreToolUse":[{"command":"rtk hook copilot"}]}}\n',
      );
    } else if (joined === '-g --opencode') {
      const home = process.env.HOME || process.env.USERPROFILE || '';
      const dir = path.join(home, '.config', 'opencode', 'plugins');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'rtk.ts'), 'export const rtkPlugin = true;\n');
    } else if (joined === '-g --gemini --auto-patch') {
      const home = process.env.HOME || process.env.USERPROFILE || '';
      fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.gemini', 'settings.json'),
        '{"hooks":{"BeforeTool":[{"hooks":[{"command":"rtk-hook-gemini.sh"}]}]}}\n',
      );
      fs.writeFileSync(path.join(cwd, 'RTK.md'), '# RTK (Gemini CLI)\n');
    } else if (joined === '-g --agent cursor') {
      fs.writeFileSync(path.join(cwd, 'RTK.md'), '# RTK (Cursor)\n');
    } else if (joined === '-g --agent windsurf') {
      fs.writeFileSync(path.join(cwd, 'RTK.md'), '# RTK (Windsurf)\n');
    } else if (joined === '--agent cline') {
      fs.writeFileSync(path.join(cwd, '.clinerules'), '# RTK (Cline CLI)\n');
    } else if (joined === '-g --agent vibe --auto-patch') {
      const home = process.env.HOME || process.env.USERPROFILE || '';
      fs.mkdirSync(path.join(home, '.vibe'), { recursive: true });
      fs.writeFileSync(path.join(home, '.vibe', 'hooks.toml'), 'command = "rtk hook vibe"\n');
      fs.writeFileSync(path.join(cwd, 'RTK.md'), '# RTK (Mistral Vibe)\n');
    } else {
      calls[calls.length - 1].args = ['UNEXPECTED', ...args];
    }
    return { success: true, message: `rtk init ${joined} succeeded`, stdout: '', stderr: '' };
  };
  return { fn, calls };
}

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-adapter-'));
}

function withHome(home: string, run: () => Promise<void>): Promise<void> {
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  return run().finally(() => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
  });
}

/** Temporarily set (or unset with undefined) a group of env vars for `run`. */
function withEnv(
  vars: Record<string, string | undefined>,
  run: () => Promise<void>,
): Promise<void> {
  const prior: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) prior[key] = process.env[key];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return run().finally(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

describe('Codex CLI adapter', () => {
  it('creates config.toml and delegates hooks to `rtk init --codex`', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const rtk = fakeRtkInit();
      const adapter = new CodexCliAdapter({
        enabled: true,
        baseDir: home,
        rtkEnabled: true,
        rtkInit: rtk.fn,
      });
      const result = await adapter.initialize();

      assert.equal(result.success, true);
      // Baseline config.toml without hooks.json (delegation instead)
      assert.match(
        fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'),
        /hooks = true/,
      );
      assert.equal(fs.existsSync(path.join(home, '.codex', 'hooks.json')), false);
      // Delegated RTK.md written in the project dir
      assert.equal(fs.existsSync(path.join(home, 'RTK.md')), true);
      assert.deepEqual(rtk.calls, [{ args: ['--codex'], cwd: home }]);
    });
  });

  it('does not delegate hooks when rtk is disabled', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const rtk = fakeRtkInit();
      const adapter = new CodexCliAdapter({
        enabled: true,
        baseDir: home,
        rtkEnabled: false,
        rtkInit: rtk.fn,
      });
      await adapter.initialize();

      assert.equal(fs.existsSync(path.join(home, '.codex', 'config.toml')), true);
      assert.equal(fs.existsSync(path.join(home, 'RTK.md')), false);
      assert.equal(rtk.calls.length, 0);
    });
  });

  it('reports failure (not fake success) when config.toml cannot be created', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      // .codex already exists as a *file*, so config.toml can't be written
      // under it — a real, if unusual, failure mode (permissions would look
      // the same to the adapter: writeFileWithRetry throws).
      fs.writeFileSync(path.join(home, '.codex'), 'not a directory');
      const rtk = fakeRtkInit();
      const adapter = new CodexCliAdapter({
        enabled: true,
        baseDir: home,
        rtkEnabled: true,
        rtkInit: rtk.fn,
      });

      const result = await adapter.initialize();

      assert.equal(result.success, false);
      assert.ok(result.errors.some((error) => /Failed to create config\.toml/.test(error)));
    });
  });

  it('honors CODEX_HOME over the default ~/.codex', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-codex-relocated-'));
      await withEnv({ CODEX_HOME: codexHome }, async () => {
        const rtk = fakeRtkInit();
        const adapter = new CodexCliAdapter({
          enabled: true,
          baseDir: home,
          rtkEnabled: true,
          rtkInit: rtk.fn,
        });
        assert.equal(adapter.getConfigDir(), codexHome);

        const result = await adapter.initialize();
        assert.equal(result.success, true);
        assert.equal(fs.existsSync(path.join(codexHome, 'config.toml')), true);
        assert.equal(fs.existsSync(path.join(home, '.codex', 'config.toml')), false);
      });
    });
  });
});

describe('GitHub Copilot adapter', () => {
  it('delegates hooks to `rtk init --copilot` and reports the .github files', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const rtk = fakeRtkInit();
      const adapter = new CopilotAdapter({
        enabled: true,
        baseDir: home,
        rtkEnabled: true,
        rtkInit: rtk.fn,
      });
      const result = await adapter.initialize();

      assert.equal(result.success, true);
      assert.equal(fs.existsSync(path.join(home, '.github', 'copilot-instructions.md')), true);
      assert.equal(fs.existsSync(path.join(home, '.github', 'hooks', 'rtk-rewrite.json')), true);
      assert.deepEqual(rtk.calls, [{ args: ['--copilot'], cwd: home }]);
    });
  });

  it('does not delegate hooks when rtk is disabled', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const rtk = fakeRtkInit();
      const adapter = new CopilotAdapter({
        enabled: true,
        baseDir: home,
        rtkEnabled: false,
        rtkInit: rtk.fn,
      });
      const result = await adapter.initialize();

      assert.equal(result.success, true);
      assert.equal(fs.existsSync(path.join(home, '.github', 'copilot-instructions.md')), false);
      assert.equal(rtk.calls.length, 0);
    });
  });

  it('honors XDG_CONFIG_HOME over the default ~/.config', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const xdgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-copilot-xdg-'));
      await withEnv({ XDG_CONFIG_HOME: xdgHome }, async () => {
        const adapter = new CopilotAdapter({ enabled: true, baseDir: home, rtkEnabled: false });
        assert.equal(adapter.getConfigDir(), path.join(xdgHome, 'github-copilot'));
      });
    });
  });
});

describe('OpenCode adapter', () => {
  it('delegates plugin install to `rtk init -g --opencode`', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const rtk = fakeRtkInit();
      const adapter = new OpenCodeAdapter({
        enabled: true,
        baseDir: home,
        rtkEnabled: true,
        rtkInit: rtk.fn,
      });
      const result = await adapter.initialize();

      assert.equal(result.success, true);
      assert.equal(
        fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', 'rtk.ts')),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', 'rtk-optimizer.js')),
        false,
      );
      assert.deepEqual(rtk.calls, [{ args: ['-g', '--opencode'], cwd: home }]);
    });
  });

  it('does not install the plugin when rtk is disabled', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const rtk = fakeRtkInit();
      const adapter = new OpenCodeAdapter({
        enabled: true,
        baseDir: home,
        rtkEnabled: false,
        rtkInit: rtk.fn,
      });
      const result = await adapter.initialize();

      assert.equal(result.success, true);
      assert.equal(
        fs.existsSync(path.join(home, '.config', 'opencode', 'plugins', 'rtk.ts')),
        false,
      );
      assert.equal(rtk.calls.length, 0);
    });
  });

  it('honors XDG_CONFIG_HOME over the default ~/.config', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const xdgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-opencode-xdg-'));
      await withEnv({ XDG_CONFIG_HOME: xdgHome }, async () => {
        const adapter = new OpenCodeAdapter({ enabled: true, baseDir: home, rtkEnabled: false });
        assert.equal(adapter.getConfigDir(), path.join(xdgHome, 'opencode'));
      });
    });
  });
});

describe('delegation failure path', () => {
  it('surfaces a failed rtk init as an adapter error', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const failing: RtkInitFn = (args, _cwd) => ({
        success: false,
        message: `rtk init ${args.join(' ')} failed (exit 1)`,
        stdout: '',
        stderr: 'not configured yet',
      });
      const adapter = new CodexCliAdapter({
        enabled: true,
        baseDir: home,
        rtkEnabled: true,
        rtkInit: failing,
      });
      const result = await adapter.initialize();

      assert.equal(result.success, false);
      assert.ok(result.errors.some((e) => e.includes('not configured yet')));
    });
  });
});

describe('rtkMessage transparency log', () => {
  it('relays what rtk rewrote, collapses whitespace, and elides long output', () => {
    assert.equal(
      rtkMessage({
        success: true,
        message: 'rtk init --codex succeeded',
        stdout: 'patched AGENTS.md\nadded RTK.md',
        stderr: '',
      }),
      'rtk init --codex succeeded: patched AGENTS.md added RTK.md',
    );
    assert.equal(
      rtkMessage({
        success: true,
        message: 'rtk init --codex succeeded',
        stdout: '',
        stderr: '',
      }),
      'rtk init --codex succeeded',
    );
    const long = 'x'.repeat(600);
    const message = rtkMessage({
      success: true,
      message: 'm',
      stdout: long,
      stderr: '',
    });
    assert.ok(message.endsWith('...'), 'long rewrote output is elided');
    assert.ok(message.length < 430, 'elided message stays bounded');
  });
});

for (const [label, AdapterCtor, rtkFlags, configDirName] of [
  ['Gemini CLI', GeminiCliAdapter, ['-g', '--gemini', '--auto-patch'], '.gemini'],
  ['Cursor', CursorAdapter, ['-g', '--agent', 'cursor'], '.cursor'],
  ['Windsurf', WindsurfAdapter, ['-g', '--agent', 'windsurf'], '.windsurf'],
  ['Cline CLI', ClineAdapter, ['--agent', 'cline'], '.cline'],
  ['Mistral Vibe', VibeAdapter, ['-g', '--agent', 'vibe', '--auto-patch'], '.vibe'],
] as const) {
  describe(`${label} adapter`, () => {
    it('delegates hooks to rtk init and creates configDir', async () => {
      await withHome(tempHome(), async () => {
        const home = process.env.HOME as string;
        const rtk = fakeRtkInit();
        const adapter = new AdapterCtor({
          enabled: true,
          baseDir: home,
          rtkEnabled: true,
          rtkInit: rtk.fn,
        });
        const result = await adapter.initialize();

        assert.equal(result.success, true);
        assert.ok(result.message.includes('rtk init'));
        assert.ok(fs.existsSync(path.join(home, configDirName)));
        const written = label === 'Cline CLI' ? '.clinerules' : 'RTK.md';
        assert.ok(fs.existsSync(path.join(home, written)));
        assert.deepEqual(rtk.calls, [{ args: rtkFlags, cwd: home }]);
        assert.equal(adapter.getName(), label);
      });
    });

    it('does not call rtk when rtkEnabled is false', async () => {
      await withHome(tempHome(), async () => {
        const home = process.env.HOME as string;
        const rtk = fakeRtkInit();
        const adapter = new AdapterCtor({
          enabled: true,
          baseDir: home,
          rtkEnabled: false,
          rtkInit: rtk.fn,
        });
        await adapter.initialize();
        assert.deepEqual(rtk.calls, []);
      });
    });

    it('cleanup only runs rtk uninstall when it is scoped to this agent', async () => {
      const calls: string[][] = [];
      const adapter = new AdapterCtor({
        enabled: true,
        baseDir: '/tmp',
        rtkEnabled: true,
        rtkInit: (args) => {
          calls.push(args);
          return { success: true, message: 'ok', stdout: '', stderr: '' };
        },
      });
      const result = await adapter.cleanup();
      assert.equal(result.success, true);
      assert.equal(result.filesCreated.length, 0);
      // Only verified-scoped uninstalls (copilot, vibe) invoke rtk; the rest
      // must not run rtk's agent-unscoped global uninstall.
      assert.ok(calls.length <= 1);
      if (calls.length === 1) assert.equal(calls[0][calls[0].length - 1], '--uninstall');
      else assert.match(result.message, /nothing was removed/);
    });
  });
}

describe('Cursor adapter extraGlobalDirs', () => {
  it('also creates ~/.claude, which real rtk needs on Windows for its shared RTK.md anchor', async () => {
    await withHome(tempHome(), async () => {
      const home = process.env.HOME as string;
      const rtk = fakeRtkInit();
      const adapter = new CursorAdapter({
        enabled: true,
        baseDir: home,
        rtkEnabled: true,
        rtkInit: rtk.fn,
      });
      const result = await adapter.initialize();

      assert.equal(result.success, true);
      assert.ok(fs.existsSync(path.join(home, '.cursor')));
      assert.ok(fs.existsSync(path.join(home, '.claude')));
      assert.ok(result.filesCreated.includes(path.join(home, '.claude')));
    });
  });
});

describe('Copilot and OpenCode failure paths', () => {
  const failingRtk = () => ({
    success: false,
    message: 'rtk init failed (exit 1)',
    stdout: '',
    stderr: 'boom',
  });

  for (const [name, Ctor] of [
    ['GitHub Copilot', CopilotAdapter],
    ['OpenCode', OpenCodeAdapter],
  ] as const) {
    it(`${name}: a failing rtk init fails initialize() with the rtk error`, async () => {
      await withHome(tempHome(), async () => {
        const home = process.env.HOME as string;
        const adapter = new Ctor({
          enabled: true,
          baseDir: home,
          rtkEnabled: true,
          rtkInit: failingRtk,
        });
        const result = await adapter.initialize();
        assert.equal(result.success, false);
        assert.ok(result.errors.some((e) => e.includes('boom')));
      });
    });

    it(`${name}: a disabled adapter does nothing`, async () => {
      const rtk = fakeRtkInit();
      const adapter = new Ctor({
        enabled: false,
        baseDir: os.tmpdir(),
        rtkEnabled: true,
        rtkInit: rtk.fn,
      });
      const result = await adapter.initialize();
      assert.equal(result.success, true);
      assert.match(result.message, /not enabled/);
      assert.equal(rtk.calls.length, 0);
    });

    it(`${name}: exposes SHELL=bash.exe on Windows only when rtk is enabled`, () => {
      const original = process.platform;
      try {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        assert.deepEqual(
          new Ctor({ enabled: true, baseDir: os.tmpdir(), rtkEnabled: true }).getEnvVars(),
          { SHELL: 'bash.exe' },
        );
        assert.deepEqual(
          new Ctor({ enabled: true, baseDir: os.tmpdir(), rtkEnabled: false }).getEnvVars(),
          {},
        );
      } finally {
        Object.defineProperty(process, 'platform', { value: original });
      }
    });
  }
});

for (const [label, AdapterCtor] of [
  ['Codex CLI', CodexCliAdapter],
  ['GitHub Copilot', CopilotAdapter],
  ['Windsurf', WindsurfAdapter],
  ['Cline CLI', ClineAdapter],
] as const) {
  describe(`${label} adapter in user scope`, () => {
    it('does not run its project-only rtk init, and says why', async () => {
      await withHome(tempHome(), async () => {
        const home = process.env.HOME as string;
        const rtk = fakeRtkInit();
        const adapter = new AdapterCtor({
          enabled: true,
          baseDir: path.join(home, '.config', 'agentenv'),
          rtkEnabled: true,
          rtkInit: rtk.fn,
          scope: 'user',
        });

        const result = await adapter.initialize();

        assert.equal(result.success, true, result.errors.join('; '));
        assert.deepEqual(rtk.calls, [], 'rtk init must not run');
        assert.match(result.message, /user scope/);
        assert.match(result.message, /agentenv apply/);
      });
    });

    it('still runs rtk init in project scope', async () => {
      await withHome(tempHome(), async () => {
        const home = process.env.HOME as string;
        const rtk = fakeRtkInit();
        const adapter = new AdapterCtor({
          enabled: true,
          baseDir: home,
          rtkEnabled: true,
          rtkInit: rtk.fn,
          scope: 'project',
        });

        await adapter.initialize();

        assert.equal(rtk.calls.length, 1);
      });
    });
  });
}
