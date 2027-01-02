import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { verifySummaryLine, toolAvailabilityLine, miseActivationHint } from '../toolchain/mise.js';
import type { ToolAvailability } from '../toolchain/mise.js';
import { doUpdate, watchAgentenvConfig, watchMiseToml } from './update.js';
import type { UpdateDeps } from './update.js';
import type { AgentenvConfig } from '../config/schema.js';

describe('update verify rendering', () => {
  it('renders a spaces-safe path and a single hint for mixed resolvability', () => {
    const scope = path.join('C:', 'Program Files', 'agentenv project');
    const miseTomlPath = path.join(scope, 'mise.toml');
    assert.ok(miseTomlPath.includes('Program Files'));
    assert.equal(path.basename(miseTomlPath), 'mise.toml');

    const availability: ToolAvailability[] = [
      { key: 'ripgrep', binary: 'rg', onPath: true, status: 'resolvable' },
      { key: 'git_delta', binary: 'delta', onPath: false, status: 'needs-new-terminal' },
    ];
    const summary = verifySummaryLine(availability);
    const lines = [
      summary,
      ...availability.map((tool) => toolAvailabilityLine(tool)),
      miseActivationHint(),
    ];
    assert.match(summary, /need a new terminal/);
    assert.equal(
      lines.filter((line) => line.includes('NEW terminal') || line.includes('mise activate'))
        .length,
      1,
    );
    assert.ok(!toolAvailabilityLine(availability[1]).includes('✗'));
  });
});

/**
 * Poll `check` until it returns true or `timeoutMs` elapses.
 *
 * If `retrigger` is given, it's called again every `retriggerEveryMs` while
 * still waiting. macOS's FSEvents-backed fs.watch() has been observed to not
 * just report changes late but to drop a single notification entirely on a
 * loaded CI runner — no timeout is long enough to wait out an event that
 * never arrives. Re-doing the filesystem change periodically survives that:
 * a later, independent notification gets another chance to be delivered.
 */
async function waitFor(
  check: () => boolean,
  timeoutMs = 8000,
  retrigger?: () => void,
  retriggerEveryMs = 500,
): Promise<void> {
  const start = Date.now();
  let lastRetrigger = start;
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out');
    if (retrigger && Date.now() - lastRetrigger >= retriggerEveryMs) {
      retrigger();
      lastRetrigger = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function withCapturedConsole<T>(
  run: () => Promise<T>,
): Promise<{ result: T; logs: string[]; errors: string[] }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (message?: unknown) => logs.push(String(message));
  console.error = (message?: unknown) => errors.push(String(message));
  try {
    const result = await run();
    return { result, logs, errors };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

/** doUpdate() always resolves agentenv.toml relative to cwd — run `fn` chdir'd into `dir`. */
async function withCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const originalCwd = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(originalCwd);
  }
}

function tempConfig(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-update-'));
  fs.writeFileSync(path.join(dir, 'agentenv.toml'), content);
  return dir;
}

/** A full set of no-op-success stubs; individual tests override what they exercise. */
function happyDeps(overrides: UpdateDeps = {}): UpdateDeps {
  return {
    isMiseInstalled: () => true,
    getMiseVersion: () => '2026.1.1',
    ensureGlobalShimsDir: () => ({ success: true, message: 'shims dir already on PATH' }),
    runMiseSelfUpdate: async () => ({ success: true, output: 'mise 2026.1.1' }),
    trustMiseToml: () => ({ success: true, message: 'trusted' }),
    runMiseUpgrade: async () => ({ success: true, stdout: 'up to date', stderr: '', exitCode: 0 }),
    verifyToolAvailability: () => [],
    watchMiseToml: () => undefined,
    ...overrides,
  };
}

describe('doUpdate', () => {
  it('reports mise-missing as a themed error and exits 1, without touching config resolution', async () => {
    const { errors } = await withCapturedConsole(() =>
      doUpdate({}, { isMiseInstalled: () => false }),
    );
    assert.ok(errors.some((line) => /mise was not found/.test(line)));
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
  });

  it('exits 1 when no agentenv.toml can be found', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-update-'));
    // findConfigPath() falls back to the user-scope config, so this machine's
    // real ~/.config/agentenv/agentenv.toml (if any) must be scrubbed out —
    // point HOME/XDG_CONFIG_HOME at an empty dir instead.
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-update-home-'));
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;
    process.env.XDG_CONFIG_HOME = path.join(emptyHome, 'xdg');
    try {
      const { errors } = await withCwd(dir, () =>
        withCapturedConsole(() => doUpdate({}, happyDeps())),
      );
      assert.ok(errors.some((line) => /No agentenv\.toml found/.test(line)));
      assert.equal(process.exitCode, 1);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = originalXdg;
      process.exitCode = 0;
    }
  });

  it('a successful self + tools update calls every step and reports success', async () => {
    const dir = tempConfig('scope = "project"\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const calls: string[] = [];
    const deps = happyDeps({
      ensureGlobalShimsDir: () => {
        calls.push('shims');
        return { success: true, message: 'ok' };
      },
      runMiseSelfUpdate: async () => {
        calls.push('self-update');
        return { success: true, output: 'up to date' };
      },
      trustMiseToml: () => {
        calls.push('trust');
        return { success: true, message: 'trusted' };
      },
      runMiseUpgrade: async (targets) => {
        calls.push(`upgrade:${targets.join(',')}`);
        return { success: true, stdout: 'ok', stderr: '', exitCode: 0 };
      },
    });

    const { logs } = await withCwd(dir, () =>
      withCapturedConsole(() => doUpdate({ scope: 'project' }, deps)),
    );

    assert.deepEqual(calls.slice(0, 3), ['shims', 'self-update', 'trust']);
    assert.ok(calls[3]?.startsWith('upgrade:'), `expected an upgrade call, got: ${calls[3]}`);
    assert.ok(logs.some((line) => line.includes('Update complete!')));
    assert.equal(process.exitCode, 0);
  });

  it('--scope project finds the config of a parent directory', async () => {
    const dir = tempConfig('scope = "project"\n[tools]\nripgrep = false\n');
    const sub = path.join(dir, 'src', 'deep');
    fs.mkdirSync(sub, { recursive: true });
    const { errors } = await withCwd(sub, () =>
      withCapturedConsole(() => doUpdate({ scope: 'project' }, happyDeps({}))),
    );
    process.exitCode = 0;
    assert.deepEqual(
      errors.filter((line) => line.includes('No agentenv.toml')),
      [],
    );
  });

  it('a plain update only warns when mise cannot update itself', async () => {
    const dir = tempConfig('scope = "project"\n[tools]\nripgrep = true\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '# mise.toml - Generated by agentenv\n');
    const { logs, errors } = await withCwd(dir, () =>
      withCapturedConsole(() =>
        doUpdate(
          { scope: 'project' },
          happyDeps({
            runMiseSelfUpdate: async () => ({ success: false, output: 'not supported' }),
          }),
        ),
      ),
    );
    assert.deepEqual(errors, []);
    assert.ok(
      logs.some((line) => /Warning: mise could not update itself: not supported/.test(line)),
    );
    assert.ok(logs.some((line) => line.includes('Update complete!')));
    assert.equal(process.exitCode, 0);
  });

  it('a failed self-update asked for with --self marks the run failed (exit 1)', async () => {
    const dir = tempConfig('scope = "project"\n[tools]\nripgrep = false\n');
    const { logs, errors } = await withCwd(dir, () =>
      withCapturedConsole(() =>
        doUpdate(
          { scope: 'project', self: true },
          happyDeps({
            runMiseSelfUpdate: async () => ({ success: false, output: 'winget: not supported' }),
          }),
        ),
      ),
    );
    assert.ok(errors.some((line) => /mise self-update failed/.test(line)));
    assert.ok(logs.some((line) => line.includes('Update failed')));
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
  });

  it('reports the tools step failing when mise.toml is missing (needs `agentenv apply` first)', async () => {
    const dir = tempConfig('scope = "project"\n');
    const { errors } = await withCwd(dir, () =>
      withCapturedConsole(() => doUpdate({ scope: 'project' }, happyDeps())),
    );
    assert.ok(errors.some((line) => /not found — run `agentenv apply` first/.test(line)));
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
  });

  it('--self only runs the self-update step, not the tools step', async () => {
    const dir = tempConfig('scope = "project"\n');
    const trustCalled = { value: false };
    await withCwd(dir, () =>
      withCapturedConsole(() =>
        doUpdate(
          { scope: 'project', self: true },
          happyDeps({
            trustMiseToml: () => {
              trustCalled.value = true;
              return { success: true, message: '' };
            },
          }),
        ),
      ),
    );
    assert.equal(trustCalled.value, false);
    process.exitCode = 0;
  });

  it('--tools only runs the tools step, not self-update', async () => {
    const dir = tempConfig('scope = "project"\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const selfCalled = { value: false };
    await withCwd(dir, () =>
      withCapturedConsole(() =>
        doUpdate(
          { scope: 'project', tools: true },
          happyDeps({
            runMiseSelfUpdate: async () => {
              selfCalled.value = true;
              return { success: true, output: '' };
            },
          }),
        ),
      ),
    );
    assert.equal(selfCalled.value, false);
    process.exitCode = 0;
  });

  it('--dry-run never calls the real mutating mise functions', async () => {
    const dir = tempConfig('scope = "project"\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const mutatingCalls: string[] = [];
    const { logs } = await withCwd(dir, () =>
      withCapturedConsole(() =>
        doUpdate(
          { scope: 'project', dryRun: true },
          happyDeps({
            ensureGlobalShimsDir: () => {
              mutatingCalls.push('shims');
              return { success: true, message: 'unexpected' };
            },
            runMiseSelfUpdate: async () => {
              mutatingCalls.push('self-update');
              return { success: true, output: 'unexpected' };
            },
            trustMiseToml: () => {
              mutatingCalls.push('trust');
              return { success: true, message: 'unexpected' };
            },
            runMiseUpgrade: async () => {
              mutatingCalls.push('upgrade');
              return { success: true, stdout: '', stderr: '', exitCode: 0 };
            },
          }),
        ),
      ),
    );
    assert.deepEqual(mutatingCalls, []);
    assert.ok(logs.some((line) => line.includes('Dry run complete')));
    process.exitCode = 0;
  });

  it('--json prints one parseable document with the same shape apply --json uses', async () => {
    const dir = tempConfig('scope = "project"\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const { logs } = await withCwd(dir, () =>
      withCapturedConsole(() => doUpdate({ scope: 'project', json: true }, happyDeps())),
    );
    assert.equal(logs.length, 1, `expected exactly one console.log call, got: ${logs.length}`);
    const parsed = JSON.parse(logs[0]);
    assert.equal(parsed.success, true);
    assert.ok(Array.isArray(parsed.messages));
    assert.ok(Array.isArray(parsed.errors));
    process.exitCode = 0;
  });
});

describe('watchMiseToml', () => {
  it('detects an atomic-rename save (editor-style) and re-reads agentenv.toml fresh each time', async () => {
    // realpathSync: watchMiseToml() itself canonicalizes the directory it
    // hands to fs.watch() (fixes a Windows libuv crash on a short-name
    // path). If this test then wrote through the original, non-canonical
    // form, the watch and the writes would target the same file by two
    // different path strings — on macOS, FSEvents has been observed to miss
    // correlating those. Canonicalizing here too keeps test and production
    // code on the exact same path form.
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-watch-')));
    const configPath = path.join(dir, 'agentenv.toml');
    const miseTomlPath = path.join(dir, 'mise.toml');
    // loadConfig() now layers a user-scope config beneath this project one
    // — this machine's real ~/.config/agentenv/agentenv.toml (if
    // any) must be scrubbed out, or its real enabled tools would leak into
    // getUpgradeableTools() and break the "No upgradeable tools" assertion.
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-watch-home-'));
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;
    process.env.XDG_CONFIG_HOME = path.join(emptyHome, 'xdg');
    // Every Tier 1/2 tool explicitly disabled: getUpgradeableTools() returns
    // [], so the trigger path never has to spawn a real `mise up`.
    fs.writeFileSync(
      configPath,
      [
        'scope = "project"',
        '[tools]',
        'ripgrep = false',
        'fd = false',
        'jq = false',
        'rtk = false',
        'ast_grep = false',
        'git_delta = false',
        'gh = false',
        'difftastic = false',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(miseTomlPath, '[tools]\n');

    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (message?: unknown) => logs.push(String(message));
    console.error = (message?: unknown) => errors.push(String(message));

    const watcher = watchMiseToml(miseTomlPath, dir, configPath, 50);
    assert.ok(watcher, 'watchMiseToml should return a live watcher');

    try {
      // Simulate an editor's atomic-rename save: write a temp file, then
      // rename it over mise.toml — this is what made the old file-specific
      // watch stop firing. Re-issued by waitFor() if the watcher doesn't
      // react in time, since a dropped (not just delayed) FSEvents
      // notification means the first attempt may never be observed.
      const tmpPath = `${miseTomlPath}.tmp`;
      const triggerFirstSave = (): void => {
        fs.writeFileSync(tmpPath, '[tools]\n# touched\n');
        fs.renameSync(tmpPath, miseTomlPath);
      };
      triggerFirstSave();

      await waitFor(
        () => logs.some((line) => line.includes('No upgradeable tools')),
        8000,
        triggerFirstSave,
      );

      // Now make agentenv.toml itself unparsable and trigger another save.
      // The only way the watcher can report this is by re-reading the file
      // fresh on THIS trigger — a stale, captured-at-start config could
      // never produce this error.
      fs.writeFileSync(configPath, '[agents\nbroken');
      const tmpPath2 = `${miseTomlPath}.tmp2`;
      const triggerSecondSave = (): void => {
        fs.writeFileSync(tmpPath2, '[tools]\n# touched again\n');
        fs.renameSync(tmpPath2, miseTomlPath);
      };
      triggerSecondSave();

      await waitFor(
        () => errors.some((line) => line.includes('Could not re-read')),
        8000,
        triggerSecondSave,
      );
    } finally {
      watcher?.close();
      console.log = originalLog;
      console.error = originalError;
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = originalXdg;
    }
  });
});

describe('watchMiseToml — user-scope layout', () => {
  it('watches the directory of the mise file (conf.d), not the agentenv config directory', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-watch-user-')));
    const confD = path.join(dir, 'conf.d');
    fs.mkdirSync(confD);
    const configPath = path.join(dir, 'agentenv.toml');
    const miseTomlPath = path.join(confD, 'agentenv.toml');
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-watch-user-home-'));
    const saved = { ...process.env };
    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;
    process.env.XDG_CONFIG_HOME = path.join(emptyHome, 'xdg');
    fs.writeFileSync(
      configPath,
      [
        'scope = "project"',
        '[tools]',
        ...['ripgrep', 'fd', 'jq', 'rtk', 'ast_grep', 'git_delta', 'gh', 'difftastic'].map(
          (tool) => `${tool} = false`,
        ),
        '',
      ].join('\n'),
    );
    fs.writeFileSync(miseTomlPath, '[tools]\n');

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => logs.push(String(message));
    const watcher = watchMiseToml(miseTomlPath, dir, configPath, 50);
    try {
      assert.ok(watcher, 'watchMiseToml should return a live watcher');
      // macOS FSEvents can replay the setup writes above just after the watch
      // starts; let those drain so only what this test does next is observed.
      await new Promise((resolve) => setTimeout(resolve, 600));
      logs.length = 0;
      // Editing the agentenv config itself must not trigger an upgrade run...
      fs.writeFileSync(configPath, fs.readFileSync(configPath, 'utf-8') + '\n# touched\n');
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(
        logs.some((line) => line.includes('Detected change')),
        false,
        'an agentenv.toml edit must not look like a mise file change',
      );
      // ...while a change to the generated mise file in conf.d must.
      const trigger = (): void => fs.writeFileSync(miseTomlPath, '[tools]\n# regenerated\n');
      trigger();
      await waitFor(() => logs.some((line) => line.includes('Detected change')), 8000, trigger);
    } finally {
      watcher?.close();
      console.log = originalLog;
      for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});

describe('doUpdate — a failed `mise up`', () => {
  const failingOutput = [
    'mise ✗ direnv@2.38.2  371ms · failed: no asset found: direnv.windows-amd64',
    'mise ERROR Failed to install aqua:direnv/direnv@latest: no asset found: direnv.windows-amd64',
    'Available assets:',
    'direnv.windows-386.exe',
  ].join('\n');

  const failingDeps = (): UpdateDeps =>
    happyDeps({
      runMiseUpgrade: async (_targets, _cwd, onOutput) => {
        onOutput?.(`${failingOutput}\n`, 'stderr');
        return { success: false, stdout: '', stderr: failingOutput, exitCode: 1 };
      },
    });

  it('names the tool that broke without repeating output that was already streamed', async () => {
    const dir = tempConfig('scope = "project"\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const { errors } = await withCwd(dir, () =>
      withCapturedConsole(() => doUpdate({ scope: 'project' }, failingDeps())),
    );
    const text = errors.join('\n');
    assert.match(text, /mise up failed \(exit 1\) for:/);
    assert.match(text, /aqua:direnv\/direnv@latest — no asset found/);
    assert.doesNotMatch(text, /Available assets/, 'the streamed output must not be printed twice');
    assert.equal(process.exitCode, 1);
    process.exitCode = 0;
  });

  it('keeps the raw mise output in --json, where nothing was streamed', async () => {
    const dir = tempConfig('scope = "project"\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const { logs } = await withCwd(dir, () =>
      withCapturedConsole(() => doUpdate({ scope: 'project', json: true }, failingDeps())),
    );
    const parsed = JSON.parse(logs[0]);
    assert.equal(parsed.success, false);
    assert.ok(parsed.errors.some((e: string) => e.includes('aqua:direnv/direnv@latest')));
    assert.ok(parsed.errors.some((e: string) => e.includes('Available assets')));
    process.exitCode = 0;
  });
});

describe('doUpdate — --check reports what is actually outdated', () => {
  const outdated = [
    { tool: 'jq', current: '1.7.0', latest: '1.8.2' },
    { tool: 'node', current: '24.21.0', latest: '24.22.0' },
  ];

  it('lists the outdated tools among the ones it would upgrade, and ignores the rest', async () => {
    const dir = tempConfig('scope = "project"\n[tools]\njq = true\nripgrep = true\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const { logs } = await withCwd(dir, () =>
      withCapturedConsole(() =>
        doUpdate(
          { scope: 'project', check: true },
          happyDeps({ getOutdatedTools: () => outdated }),
        ),
      ),
    );
    const text = logs.join('\n');
    assert.match(text, /jq 1\.7\.0 -> 1\.8\.2/);
    assert.doesNotMatch(text, /node 24\.21\.0/, 'node is not one of the managed tools');
    process.exitCode = 0;
  });

  it('says so when everything is current, and when mise cannot be asked', async () => {
    const dir = tempConfig('scope = "project"\n[tools]\njq = true\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const run = async (result: typeof outdated | null) =>
      (
        await withCwd(dir, () =>
          withCapturedConsole(() =>
            doUpdate(
              { scope: 'project', check: true },
              happyDeps({ getOutdatedTools: () => result }),
            ),
          ),
        )
      ).logs.join('\n');
    assert.match(await run([]), /up to date/);
    assert.match(await run(null), /could not check/);
    process.exitCode = 0;
  });

  it('puts the outdated list in --json', async () => {
    const dir = tempConfig('scope = "project"\n[tools]\njq = true\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const { logs } = await withCwd(dir, () =>
      withCapturedConsole(() =>
        doUpdate(
          { scope: 'project', check: true, json: true },
          happyDeps({ getOutdatedTools: () => outdated }),
        ),
      ),
    );
    const parsed = JSON.parse(logs[0]);
    assert.deepEqual(parsed.outdated, [{ tool: 'jq', current: '1.7.0', latest: '1.8.2' }]);
    process.exitCode = 0;
  });
});

describe('watchAgentenvConfig — re-apply when agentenv.toml changes', () => {
  const fixture = () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-watch-cfg-')));
    const configPath = path.join(dir, 'agentenv.toml');
    fs.writeFileSync(configPath, 'scope = "project"\n');
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-watch-cfg-home-'));
    const saved = { ...process.env };
    process.env.HOME = emptyHome;
    process.env.USERPROFILE = emptyHome;
    process.env.XDG_CONFIG_HOME = path.join(emptyHome, 'xdg');
    const restore = (): void => {
      for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    };
    return { dir, configPath, restore };
  };

  it('re-applies only files and tools (never the agent wiring) and pauses the mise watcher meanwhile', async () => {
    const { dir, configPath, restore } = fixture();
    const calls: Array<{ only?: string[]; skipPrereqMessage?: boolean }> = [];
    const busy: boolean[] = [];
    const originalLog = console.log;
    console.log = () => {};
    const watcher = watchAgentenvConfig(configPath, dir, {
      debounceMs: 50,
      settleMs: 50,
      apply: async (_config, _baseDir, options) => {
        calls.push({ only: options?.only, skipPrereqMessage: options?.skipPrereqMessage });
        return { success: true, messages: ['Tools: wrote mise.toml'], errors: [] };
      },
      onBusy: (isBusy) => busy.push(isBusy),
    });
    try {
      assert.ok(watcher, 'a live watcher');
      const touch = (): void =>
        fs.writeFileSync(configPath, `scope = "project"\n# ${Date.now()}\n`);
      touch();
      await waitFor(() => calls.length > 0 && busy[busy.length - 1] === false, 8000, touch);
      assert.deepEqual(calls[0], { only: ['files', 'tools'], skipPrereqMessage: true });
      assert.equal(busy[0], true, 'paused before applying');
    } finally {
      watcher?.close();
      console.log = originalLog;
      restore();
    }
  });

  it('reports an unreadable config and does not apply it', async () => {
    const { dir, configPath, restore } = fixture();
    const errors: string[] = [];
    let applied = 0;
    const originalLog = console.log;
    const originalError = console.error;
    console.log = () => {};
    console.error = (message?: unknown) => errors.push(String(message));
    const watcher = watchAgentenvConfig(configPath, dir, {
      debounceMs: 50,
      settleMs: 50,
      apply: async () => {
        applied += 1;
        return { success: true, messages: [], errors: [] };
      },
      onBusy: () => {},
    });
    try {
      const touch = (): void => fs.writeFileSync(configPath, '[agents\nbroken');
      touch();
      await waitFor(() => errors.some((line) => line.includes('Could not re-read')), 8000, touch);
      assert.equal(applied, 0);
    } finally {
      watcher?.close();
      console.log = originalLog;
      console.error = originalError;
      restore();
    }
  });
});

describe('watchMiseToml — paused while a re-apply writes mise.toml', () => {
  it('ignores mise file changes while paused', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-watch-pause-')));
    const configPath = path.join(dir, 'agentenv.toml');
    const miseTomlPath = path.join(dir, 'mise.toml');
    fs.writeFileSync(configPath, 'scope = "project"\n');
    fs.writeFileSync(miseTomlPath, '[tools]\n');
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => logs.push(String(message));
    const watcher = watchMiseToml(miseTomlPath, dir, configPath, 50, () => true);
    try {
      assert.ok(watcher);
      await new Promise((resolve) => setTimeout(resolve, 600));
      logs.length = 0;
      fs.writeFileSync(miseTomlPath, '[tools]\n# regenerated\n');
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(
        logs.some((line) => line.includes('Detected change')),
        false,
      );
    } finally {
      watcher?.close();
      console.log = originalLog;
    }
  });
});

describe('doUpdate — layered user config', () => {
  it("upgrades and verifies only the tools in the config file's own mise.toml", async () => {
    const dir = tempConfig('scope = "project"\n');
    fs.writeFileSync(path.join(dir, 'mise.toml'), '[tools]\n');
    const own: AgentenvConfig = { scope: 'project', agents: {}, tools: { bat: true } };
    const layered: AgentenvConfig = { ...own, tools: { bat: true, hadolint: true } };
    let upgraded: string[] = [];
    let verified: AgentenvConfig | undefined;
    await withCwd(dir, () =>
      withCapturedConsole(() =>
        doUpdate(
          { tools: true },
          happyDeps({
            loadConfig: (_file, options) => (options?.layerUserConfig ? layered : own),
            runMiseUpgrade: async (targets) => {
              upgraded = targets;
              return { success: true, stdout: '', stderr: '', exitCode: 0 };
            },
            verifyToolAvailability: (config) => {
              verified = config;
              return [];
            },
          }),
        ),
      ),
    );
    assert.deepEqual(upgraded, ['bat']);
    assert.equal(verified?.tools?.hadolint, undefined);
  });
});
