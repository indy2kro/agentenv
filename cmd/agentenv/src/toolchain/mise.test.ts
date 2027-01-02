import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import {
  ensureDirOnWindowsUserPath,
  ensureGlobalShimsDir,
  MISE_TOOL_NAMES,
  generateMiseToml,
  getShimsDirValue,
  removeShimsDirValue,
  getToolsToInstall,
  getUpgradeableTools,
  getInstalledToolState,
  parseInstalledToolState,
  classifyToolResolvability,
  detectEulaPrompt,
  eulaPreflightHint,
  findShadowedShims,
  miseActivationHint,
  miseGlobalConfigDir,
  miseGlobalConfigPath,
  miseTomlPathFor,
  parseOutdated,
  miseInstallInstructions,
  miseInstallOutcome,
  miseSpawnOptions,
  pathContainsDir,
  platformUnsupportedHint,
  runMiseUpgrade,
  summarizeMiseFailures,
  shimsDir,
  shimsDirOnPath,
  trustMiseToml,
  upsertShimsDir,
  verifyCounts,
  verifyHintNeeded,
  verifyToolAvailability,
  toolAvailabilityClassification,
} from './mise.js';
import { DEFAULT_CONFIG, TOOL_KEYS } from '../config/schema.js';

describe('mise.toml generation', () => {
  it('pins rtk (invoked directly by agentenv) to a verified version', () => {
    const output = generateMiseToml(DEFAULT_CONFIG, []);
    assert.match(output, /rtk = "0\.49\.0"/);
  });

  it('pins duckdb below 2.0.0 (renamed release assets broke the aqua backend)', () => {
    const output = generateMiseToml(
      { ...DEFAULT_CONFIG, tools: { ...DEFAULT_CONFIG.tools, duckdb: true } },
      [],
    );
    assert.match(output, /^duckdb = "1\.5\.6"$/m);
  });

  it('is deterministic for an identical config', () => {
    const first = generateMiseToml(DEFAULT_CONFIG, []);
    const second = generateMiseToml(DEFAULT_CONFIG, []);
    assert.equal(first, second);
  });

  it('declares custom tools from their mise_source', () => {
    const output = generateMiseToml(DEFAULT_CONFIG, [
      { name: 'otherthing', mise_source: 'github:someorg/otherthing', version: 'v1.0.0' },
    ]);

    assert.match(output, /^"github:someorg\/otherthing" = "v1\.0\.0"$/m);
  });

  it('quotes a mise_source key that is not a bare TOML key (`:`/`/` are invalid unquoted)', () => {
    const output = generateMiseToml(DEFAULT_CONFIG, [
      { name: 'x', mise_source: 'aqua:owner/x@sub', version: '1.0"rc' },
    ]);
    assert.match(output, /^"aqua:owner\/x@sub" = "1\.0\\"rc"$/m);
  });

  it('keeps a bare-key mise_source (e.g. a registry short name) unquoted', () => {
    const output = generateMiseToml(DEFAULT_CONFIG, [{ name: 'node', mise_source: 'node' }]);
    assert.match(output, /^node = "latest"$/m);
  });

  it('does not double-quote a mise_source that was hand-quoted as a workaround', () => {
    const output = generateMiseToml(DEFAULT_CONFIG, [
      { name: 'o', mise_source: '"github:someorg/otherthing"' },
    ]);
    assert.match(output, /^"github:someorg\/otherthing" = "latest"$/m);
  });

  it('uses latest when a custom tool version is omitted', () => {
    const output = generateMiseToml(DEFAULT_CONFIG, [
      { name: 'otherthing', mise_source: 'github:someorg/otherthing' },
    ]);

    assert.match(output, /^"github:someorg\/otherthing" = "latest"$/m);
  });

  it('honors pinned tool versions in the install planner', () => {
    const tools = getToolsToInstall(DEFAULT_CONFIG);
    const rtk = tools.find((tool) => tool.name === 'rtk');

    assert.ok(rtk);
    assert.equal(rtk?.version, '0.49.0');
  });

  it('keeps the project mise.toml free of shims_dir (that setting belongs to the global mise config)', () => {
    const output = generateMiseToml(DEFAULT_CONFIG, []);
    assert.equal(output.includes('shims_dir'), false);
    assert.ok(shimsDir().length > 0);
  });

  it('resolves config tool_versions pins in the generated mise.toml', () => {
    const config = { ...DEFAULT_CONFIG, tool_versions: { jq: '2.0.0' } };
    const output = generateMiseToml(config, []);

    assert.match(output, /^jq = "2\.0\.0"$/m);
    assert.doesNotMatch(output, /^jq = "latest"$/m);
  });

  it("lets a user's tool_versions pin override agentenv's built-in pin", () => {
    const config = { ...DEFAULT_CONFIG, tool_versions: { rtk: '9.9.9' } };

    assert.match(generateMiseToml(config, []), /^rtk = "9.9.9"$/m);
    assert.equal(getToolsToInstall(config).find((tool) => tool.name === 'rtk')?.version, '9.9.9');
  });

  it('records config tool_versions pins in the install planner', () => {
    const config = { ...DEFAULT_CONFIG, tool_versions: { jq: '1.4.0' } };
    const tools = getToolsToInstall(config);
    const jq = tools.find((tool) => tool.name === 'jq');

    assert.ok(jq);
    assert.equal(jq?.version, '1.4.0');
  });

  it('generates the same file on every OS', () => {
    const config = { ...DEFAULT_CONFIG, tools: { ...DEFAULT_CONFIG.tools, jless: true } };
    const version_by_os = { windows: '1.0-win', linux: '1.0-unix', macos: '1.0-unix' };
    const original = process.platform;
    const on = (platform: NodeJS.Platform, version: string): string => {
      Object.defineProperty(process, 'platform', { value: platform });
      try {
        return generateMiseToml(config, [
          { name: 'x', mise_source: 'github:a/x', version, version_by_os },
        ]);
      } finally {
        Object.defineProperty(process, 'platform', { value: original });
      }
    };
    const windows = on('win32', '1.0-win');
    assert.equal(windows, on('linux', '1.0-unix'));
    assert.ok(
      windows.includes(
        '"github:a/x" = [{ version = "1.0-win", os = ["windows"] }, { version = "1.0-unix", os = ["linux", "macos"] }]',
      ),
      windows,
    );
  });

  it('only installs, on this platform, the tools mise can (e.g. not ripgrep_all/jless on win32)', () => {
    const config = {
      ...DEFAULT_CONFIG,
      tools: { ...DEFAULT_CONFIG.tools, ripgrep_all: true, jless: true },
    };
    const output = generateMiseToml(config, []);
    const tools = getToolsToInstall(config);
    // Declared everywhere (the file is shared), but mise skips them on Windows.
    assert.match(output, /^ripgrep-all = \{ version = "latest", os = \["linux", "macos"\] \}$/m);
    assert.match(output, /^jless = \{ version = "latest", os = \["linux", "macos"\] \}$/m);
    if (process.platform === 'win32') {
      assert.equal(
        tools.some((tool) => tool.name === 'ripgrep_all'),
        false,
      );
      assert.equal(
        tools.some((tool) => tool.name === 'jless'),
        false,
      );
      assert.match(platformUnsupportedHint(config), /ripgrep_all/);
      assert.match(platformUnsupportedHint(config), /jless/);
    } else {
      assert.equal(platformUnsupportedHint(config), '');
    }
  });

  it('platformUnsupportedHint is empty when nothing enabled is platform-unsupported', () => {
    assert.equal(platformUnsupportedHint(DEFAULT_CONFIG), '');
  });

  it('getUpgradeableTools excludes rtk and pinned tools, keeps unpinned ones', () => {
    const upgradeable = getUpgradeableTools({
      ...DEFAULT_CONFIG,
      tool_versions: { jq: '1.7.1' },
    });

    assert.ok(upgradeable.includes('ripgrep'));
    assert.ok(upgradeable.includes('fd'));
    assert.equal(upgradeable.includes('rtk'), false);
    assert.equal(upgradeable.includes('jq'), false);
    assert.equal(
      upgradeable.includes('difftastic'),
      false,
      'difftastic is pinned (0.71.0+ upstream asset naming broke the aqua backend)',
    );
  });
});

describe('global mise config shims_dir', () => {
  it('creates a [settings] section with the shims_dir when the file is empty', () => {
    const output = upsertShimsDir('', 'C:\\Users\\me\\.local\\bin');
    assert.equal(output, '[settings]\nshims_dir = "C:/Users/me/.local/bin"\n');
  });

  it('appends a [settings] section and preserves existing content', () => {
    const output = upsertShimsDir('[env]\nFOO = "bar"', 'C:\\Users\\me\\.local\\bin');
    assert.ok(output.includes('[settings]'));
    assert.ok(output.includes('shims_dir = "C:/Users/me/.local/bin"'));
    assert.ok(output.startsWith('[env]\nFOO = "bar"'));
  });

  it('inserts shims_dir under an existing [settings] before the next section', () => {
    const output = upsertShimsDir(
      '[settings]\njobs = 4\n\n[env]\nFOO = "bar"',
      'C:\\Users\\me\\.local\\bin',
    );
    assert.equal(
      output,
      '[settings]\nshims_dir = "C:/Users/me/.local/bin"\njobs = 4\n\n[env]\nFOO = "bar"',
    );
  });

  it('replaces an existing shims_dir value in place', () => {
    const output = upsertShimsDir(
      '[settings]\nshims_dir = "C:/old/path"\n',
      'C:\\Users\\me\\.local\\bin',
    );
    assert.equal(output, '[settings]\nshims_dir = "C:/Users/me/.local/bin"\n');
  });

  it('does not treat [[array]] headers as section boundaries', () => {
    // shims_dir must only be injected into [settings], never after a nested array.
    const input = '[settings]\n\n[[tools]]\nname = "x"';
    const output = upsertShimsDir(input, 'C:\\Users\\me\\.local\\bin');
    assert.ok(output.startsWith('[settings]\nshims_dir = "C:/Users/me/.local/bin"\n'));
    assert.ok(output.endsWith('[[tools]]\nname = "x"'));
  });

  it('getShimsDirValue reads the honored value and ignores other sections', () => {
    assert.equal(
      getShimsDirValue('[settings]\nshims_dir = "C:/Users/me/.local/bin"\n'),
      'C:/Users/me/.local/bin',
    );
    assert.equal(getShimsDirValue('[env]\nshims_dir = "not-this"\n'), null);
    assert.equal(getShimsDirValue('[settings]\njobs = 4\n\n[tools]\n'), null);
  });

  it('removeShimsDirValue undoes the shims_dir line', () => {
    const input = upsertShimsDir('[env]\nFOO = "bar"\n', 'C:\\Users\\me\\.local\\bin');
    assert.equal(removeShimsDirValue(input), '[env]\nFOO = "bar"\n');
  });

  it('removeShimsDirValue drops a [settings] section left empty by the removal', () => {
    const input = upsertShimsDir('', 'C:\\Users\\me\\.local\\bin');
    assert.equal(removeShimsDirValue(input), '');
  });

  it('removeShimsDirValue keeps [settings] and everything after its shims_dir line', () => {
    const input = upsertShimsDir(
      '[settings]\njobs = 4\n\n[env]\nFOO = "bar"',
      'C:\\Users\\me\\.local\\bin',
    );
    assert.equal(removeShimsDirValue(input), '[settings]\njobs = 4\n\n[env]\nFOO = "bar"\n');
  });

  it('removeShimsDirValue is a no-op when no shims_dir is set', () => {
    const input = '[settings]\njobs = 4\n';
    assert.equal(removeShimsDirValue(input), input);
  });

  it('removeShimsDirValue drops the [settings] header but keeps a trailing [[tools]] array', () => {
    const input = '[settings]\n\n[[tools]]\nname = "x"\n';
    const output = upsertShimsDir(input, 'C:\\Users\\me\\.local\\bin');
    assert.equal(removeShimsDirValue(output), '[[tools]]\nname = "x"\n');
  });
});

describe('mise spawn environment', () => {
  it('never exports MISE_CONFIG_FILE (that would demote the global config)', () => {
    const toml = path.join('some', 'project', 'mise.toml');
    const { env } = miseSpawnOptions({ miseTomlPath: toml });
    assert.equal(env.MISE_CONFIG_FILE, undefined);
    assert.equal(env.MISE_GLOBAL_CONFIG_FILE, undefined);
  });

  it('runs from the directory containing the mise.toml so mise finds it locally', () => {
    const toml = path.join('some', 'project', 'mise.toml');
    assert.equal(miseSpawnOptions({ miseTomlPath: toml }).cwd, path.join('some', 'project'));
    assert.equal(miseSpawnOptions({ cwd: 'explicit', miseTomlPath: toml }).cwd, 'explicit');
    assert.equal(miseSpawnOptions().cwd, undefined);
  });
});

describe('mise global config directory resolution', () => {
  const KEYS = ['MISE_CONFIG_DIR', 'XDG_CONFIG_HOME'] as const;
  const snapshot = () => KEYS.map((key) => [key, process.env[key]] as const);
  const restore = (saved: ReturnType<typeof snapshot>) => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const withEnv = (values: Partial<Record<(typeof KEYS)[number], string>>, fn: () => void) => {
    const saved = snapshot();
    for (const key of KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    try {
      fn();
    } finally {
      restore(saved);
    }
  };

  const DEFAULT_DIR = path.join(os.homedir(), '.config', 'mise');

  it('defaults to ~/.config/mise and derives config.toml from it', () => {
    withEnv({}, () => {
      assert.equal(miseGlobalConfigDir(), DEFAULT_DIR);
      assert.equal(miseGlobalConfigPath(), path.join(DEFAULT_DIR, 'config.toml'));
    });
  });

  it('prefers MISE_CONFIG_DIR, expanding a leading ~', () => {
    withEnv({ MISE_CONFIG_DIR: path.join('custom', 'mise') }, () => {
      assert.equal(miseGlobalConfigDir(), path.join('custom', 'mise'));
    });
    withEnv({ MISE_CONFIG_DIR: '~/misecfg' }, () => {
      assert.equal(miseGlobalConfigDir(), path.join(os.homedir(), 'misecfg'));
    });
  });

  it('honors an absolute XDG_CONFIG_HOME as $XDG_CONFIG_HOME/mise', () => {
    const xdg = path.join(os.tmpdir(), 'agentenv-xdg-cfg');
    withEnv({ XDG_CONFIG_HOME: xdg }, () => {
      assert.equal(miseGlobalConfigDir(), path.join(xdg, 'mise'));
    });
  });

  it('ignores a relative XDG_CONFIG_HOME and an empty MISE_CONFIG_DIR', () => {
    withEnv({ XDG_CONFIG_HOME: 'relative/xdg', MISE_CONFIG_DIR: '  ' }, () => {
      assert.equal(miseGlobalConfigDir(), DEFAULT_DIR);
    });
  });
});

describe('shimsDir resolution', () => {
  const saved = process.env.MISE_SHIMS_DIR;
  const restore = () => {
    if (saved === undefined) delete process.env.MISE_SHIMS_DIR;
    else process.env.MISE_SHIMS_DIR = saved;
  };
  const withOverride = (value: string | undefined, fn: () => void) => {
    // Away from this machine's own global mise config, which may set shims_dir.
    const savedConfigDir = process.env.MISE_CONFIG_DIR;
    process.env.MISE_CONFIG_DIR = path.join(os.tmpdir(), 'agentenv-no-mise-config');
    if (value === undefined) delete process.env.MISE_SHIMS_DIR;
    else process.env.MISE_SHIMS_DIR = value;
    try {
      fn();
    } finally {
      restore();
      if (savedConfigDir === undefined) delete process.env.MISE_CONFIG_DIR;
      else process.env.MISE_CONFIG_DIR = savedConfigDir;
    }
  };
  const defaultDir = () => path.join(os.homedir(), '.local', 'bin');

  it('defaults to ~/.local/bin when MISE_SHIMS_DIR is unset', () => {
    withOverride(undefined, () => assert.equal(shimsDir(), defaultDir()));
  });

  it('honors a non-empty MISE_SHIMS_DIR (mirroring mise) and expands a leading ~', () => {
    const custom = path.join(os.tmpdir(), 'agentenv-shims');
    withOverride(custom, () => assert.equal(shimsDir(), custom));
    withOverride('~/bin-mise', () => assert.equal(shimsDir(), path.join(os.homedir(), 'bin-mise')));
  });

  it('ignores a blank MISE_SHIMS_DIR', () => {
    withOverride('   ', () => assert.equal(shimsDir(), defaultDir()));
  });

  it('ignores a relative MISE_SHIMS_DIR (mise requires an absolute shims_dir)', () => {
    withOverride(path.join('relative', 'shims'), () => assert.equal(shimsDir(), defaultDir()));
  });

  it('shimsDirOnPath reflects the overridden dir', () => {
    const custom = path.join(os.tmpdir(), 'agentenv-shims-onpath');
    withOverride(custom, () => {
      const prev = process.env.PATH;
      process.env.PATH = `${custom}${path.delimiter}${prev ?? ''}`;
      try {
        assert.equal(shimsDirOnPath(), true);
      } finally {
        if (prev === undefined) delete process.env.PATH;
        else process.env.PATH = prev;
      }
    });
  });
});

describe('PATH membership helpers', () => {
  it('pathContainsDir matches entries that resolve to the dir', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-'));
    const part = path.join(base, 'bin');
    const sep = path.delimiter;
    assert.equal(pathContainsDir(`${part}${sep}${base}`, part), true);
    assert.equal(pathContainsDir(`${base}${sep}${part}`, part), true);
    assert.equal(pathContainsDir(base, part), false);
  });

  it('shimsDirOnPath returns a boolean', () => {
    assert.equal(typeof shimsDirOnPath(), 'boolean');
  });
});

describe('mise install outcome parsing', () => {
  it('reports a fresh install', () => {
    assert.equal(
      miseInstallOutcome('8/8 · installed 3 tools · 5 already installed'),
      'mise install completed (installed 3 tools)',
    );
  });

  it('reports an already-installed state truthfully', () => {
    assert.equal(
      miseInstallOutcome('8/8 · installed 0 tools · 8 already installed'),
      'mise install completed (tools already installed, nothing to fetch)',
    );
  });

  it('falls back when output is unexpected', () => {
    assert.equal(miseInstallOutcome(''), 'mise install completed');
  });
});

describe('mise self-diagnosis helpers', () => {
  it('provides platform install instructions referencing mise', () => {
    const lines = miseInstallInstructions();
    assert.ok(lines.length >= 2);
    assert.ok(lines.some((line) => /winget|brew|curl/.test(line)));
  });

  it('provides an activation hint for tools not yet on PATH', () => {
    const hint = miseActivationHint();
    assert.ok(hint.length > 0);
  });

  it('verifies only enabled tools and maps each to its binary', () => {
    const availability = verifyToolAvailability({
      ...DEFAULT_CONFIG,
      tools: { ripgrep: true, difftastic: true, yq: false },
    });
    assert.deepEqual(
      availability.map((tool) => `${tool.key}:${tool.binary}`),
      ['ripgrep:rg', 'difftastic:difft'],
    );
    for (const tool of availability) {
      assert.ok(['resolvable', 'needs-new-terminal', 'missing'].includes(tool.status));
    }
  });
});

describe('mise trust', () => {
  it('returns a structured failure when mise is not on PATH', () => {
    // trustMiseToml must fail gracefully (not throw) if `mise` cannot run,
    // e.g. on CI hosts or machines without mise installed.
    const result = trustMiseToml('nope.toml', '');
    assert.equal(typeof result.success, 'boolean');
    assert.equal(typeof result.message, 'string');
  });
});

describe('MISE_TOOL_NAMES invariant', () => {
  it('has a mise registry name for every catalog tool except custom-only ones', () => {
    const customOnly = new Set(['tokei']);
    for (const key of TOOL_KEYS) {
      if (customOnly.has(key)) continue;
      assert.ok(MISE_TOOL_NAMES[key], `MISE_TOOL_NAMES missing entry for tool: ${key}`);
    }
  });
});

describe('Windows 3-state verify and activation hint', () => {
  it('classifies on-path, shim-only, and missing binaries', () => {
    assert.equal(classifyToolResolvability(true, false, true), 'resolvable');
    assert.equal(classifyToolResolvability(false, true, true), 'needs-new-terminal');
    assert.equal(classifyToolResolvability(false, false, true), 'missing');
    assert.equal(classifyToolResolvability(false, true, false), 'missing');
  });

  it('treats a mise-installed tool off-PATH as needs-new-terminal on every OS', () => {
    // The Windows false-failure: `mise install` puts tools in mise's store but
    // does not always leave a shim in the shims dir, so PATH + shim alone
    // misread a successful install as "missing" and fail the whole apply.
    assert.equal(classifyToolResolvability(false, false, true, true), 'needs-new-terminal');
    assert.equal(classifyToolResolvability(false, false, false, true), 'needs-new-terminal');
    assert.equal(classifyToolResolvability(false, false, true, false), 'missing');
  });

  it('consults mise installed state before declaring a tool missing', () => {
    const availability = verifyToolAvailability(
      { ...DEFAULT_CONFIG, tools: { git_delta: true } },
      { installedState: { delta: { installed: true, versions: ['0.19.2'] } } },
    );
    assert.equal(availability.length, 1);
    assert.equal(availability[0].key, 'git_delta');
    assert.notEqual(availability[0].status, 'missing');
  });

  it('marks tools agentenv never installs via mise as manual, never missing', () => {
    // tokei is a fallback tool (manual install) and is deliberately absent
    // from the generated mise.toml, so `mise install` can never produce it.
    const availability = verifyToolAvailability(
      { ...DEFAULT_CONFIG, tools: { tokei: true } },
      { installedState: {}, resolveFn: () => null, shimCheck: () => false },
    );
    assert.equal(availability.length, 1);
    assert.equal(availability[0].status, 'manual');
    assert.equal(verifyCounts(availability).missing, 0);
    assert.equal(verifyHintNeeded(availability), false);
  });

  it('keeps the activation hint to three lines or fewer', () => {
    const hint = miseActivationHint();
    assert.ok(hint.split('\n').length <= 3);
  });

  it('emits a gitleaks EULA instruction without a yes-pipe', () => {
    const detection = detectEulaPrompt('Accept EULA for gitleaks? [y/n]', '');
    assert.deepEqual(detection.eulaTools, ['gitleaks']);
    assert.match(detection.eulaHint, /gitleaks requires accepting a EULA/);
    assert.equal(detection.eulaHint.includes('echo y'), false);
    const ahead = eulaPreflightHint({ tools: { gitleaks: true } });
    assert.match(ahead, /mise install gitleaks/);
    assert.equal(ahead.includes('echo y'), false);
  });
});

describe('toolAvailabilityClassification', () => {
  const empty: Record<string, never> = {};
  const resolvable = (value: string | null) => () => value;
  const noShim = () => false;

  it('marks a fallback tool manual when absent but resolvable when on PATH', () => {
    // tokei is never handed to mise, but `apt install tokei` on Linux puts it
    // on PATH — then it IS installed, just not via mise: report it
    // as resolvable instead of nagging the user to install what they have.
    assert.equal(
      toolAvailabilityClassification('tokei', 'tokei', empty, resolvable(null), noShim),
      'manual',
    );
    assert.equal(
      toolAvailabilityClassification('tokei', 'tokei', empty, resolvable('/usr/bin/tokei'), noShim),
      'resolvable',
    );
  });

  it('reports resolvable when on PATH and missing when neither', () => {
    assert.equal(
      toolAvailabilityClassification('gh', 'gh', empty, resolvable('/usr/bin/gh'), noShim),
      'resolvable',
    );
    assert.equal(
      toolAvailabilityClassification('gh', 'gh', empty, resolvable(null), noShim),
      'missing',
    );
  });

  it('reports a shim-only tool needs-new-terminal on Windows only', () => {
    // A stale-PATH shim means "open a new terminal" on Windows (where agentenv
    // relies on the shims dir to expose mise tools); on Linux/macOS a shim with
    // nothing mise-installed is genuinely missing. The deterministic
    // platform matrix is covered by the classifyToolResolvability tests above.
    const expected = process.platform === 'win32' ? 'needs-new-terminal' : 'missing';
    assert.equal(
      toolAvailabilityClassification('gh', 'gh', empty, resolvable(null), () => true),
      expected,
    );
  });

  it('reports needs-new-terminal when mise-installed but off PATH', () => {
    assert.equal(
      toolAvailabilityClassification(
        'gh',
        'gh',
        { gh: { installed: true, versions: ['3.0.0'] } },
        resolvable(null),
        noShim,
      ),
      'needs-new-terminal',
    );
  });
});

describe('getInstalledToolState', () => {
  it('parses the real object-keyed mise ls --json shape', () => {
    const state = getInstalledToolState(
      JSON.stringify({
        'ast-grep': [{ version: '0.45.3', install_path: 'x', installed: true, active: false }],
        delta: [{ version: '0.19.2', install_path: 'x', installed: false, active: true }],
      }),
    );
    assert.equal(state['ast-grep'].installed, true);
    assert.deepEqual(state['ast-grep'].versions, ['0.45.3']);
    assert.equal(state['delta'].installed, false);
    assert.deepEqual(state['delta'].versions, ['0.19.2']);
  });

  it('marks a tool installed when any of its versions is installed', () => {
    const state = getInstalledToolState(
      JSON.stringify({
        uv: [
          { version: '0.7.1', install_path: 'z', installed: false, active: false },
          { version: '0.8.2', install_path: 'y', installed: true, active: false },
        ],
      }),
    );
    assert.equal(state['uv'].installed, true);
    assert.deepEqual(state['uv'].versions, ['0.7.1', '0.8.2']);
  });

  it('parses a legacy array of {name, version}', () => {
    const state = getInstalledToolState(
      JSON.stringify([
        { name: 'jq', version: '1.8.2' },
        { name: 'fd', version: '10.5.0' },
      ]),
    );
    assert.equal(state['jq'].installed, true);
    assert.deepEqual(state['jq'].versions, ['1.8.2']);
  });

  it('returns an empty map for unparseable or empty output', () => {
    assert.deepEqual(getInstalledToolState(''), {});
    assert.deepEqual(getInstalledToolState('not json'), {});
  });
});

describe('parseInstalledToolState', () => {
  it('parses the same shapes as getInstalledToolState', () => {
    const state = parseInstalledToolState(
      JSON.stringify({ 'ast-grep': [{ version: '0.45.3', installed: true }] }),
    );
    assert.equal(state?.['ast-grep'].installed, true);
    assert.deepEqual(
      parseInstalledToolState(JSON.stringify([{ name: 'jq', version: '1.8.2' }]))?.['jq'].versions,
      ['1.8.2'],
    );
  });

  it('returns null for unparseable or unrecognized output (fail closed)', () => {
    assert.equal(parseInstalledToolState(''), null);
    assert.equal(parseInstalledToolState('not json'), null);
    assert.equal(parseInstalledToolState('['), null);
    assert.equal(parseInstalledToolState('null'), null);
    assert.equal(parseInstalledToolState('"jq"'), null);
  });

  it('treats "{}" as a valid empty state, not a failure', () => {
    assert.deepEqual(parseInstalledToolState('{}'), {});
    assert.notEqual(parseInstalledToolState('{}'), null);
  });
});

describe('miseTomlPathFor', () => {
  it('keeps project scope at <baseDir>/mise.toml (a local config mise discovers from the repo)', () => {
    const base = path.join('some', 'project');
    assert.equal(miseTomlPathFor('project', base), path.join(base, 'mise.toml'));
    assert.equal(miseTomlPathFor(undefined, base), path.join(base, 'mise.toml'));
  });

  it("puts user scope in mise's global conf.d so the tools resolve from every directory", () => {
    const saved = process.env.MISE_CONFIG_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-mise-confd-'));
    process.env.MISE_CONFIG_DIR = dir;
    try {
      assert.equal(
        miseTomlPathFor('user', path.join('ignored', 'agentenv')),
        path.join(dir, 'conf.d', 'agentenv.toml'),
      );
    } finally {
      if (saved === undefined) delete process.env.MISE_CONFIG_DIR;
      else process.env.MISE_CONFIG_DIR = saved;
    }
  });
});

describe('ensureDirOnWindowsUserPath', () => {
  const shims = 'C:/Users/me/.local/bin';

  it('does nothing off Windows and never runs PowerShell', () => {
    let ran = false;
    const result = ensureDirOnWindowsUserPath(shims, 'linux', () => {
      ran = true;
      return { status: 0, stdout: '', stderr: '' };
    });
    assert.equal(result.success, true);
    assert.equal(ran, false);
  });

  it('reports added vs already present, passing the dir via env (not the script)', () => {
    const seen: Array<{ script: string; env: Record<string, string> }> = [];
    const runner = (stdout: string) => (script: string, env: Record<string, string>) => {
      seen.push({ script, env });
      return { status: 0, stdout, stderr: '' };
    };
    const added = ensureDirOnWindowsUserPath(shims, 'win32', runner('added\r\n'));
    assert.match(added.message, /added .* to your user PATH; open a new terminal/);
    const present = ensureDirOnWindowsUserPath(shims, 'win32', runner('present'));
    assert.match(present.message, /already on your user PATH/);
    assert.equal(seen[0].env.AGENTENV_PATH_DIR, shims);
    assert.ok(!seen[0].script.includes(shims));
  });

  it('surfaces a PowerShell failure', () => {
    const result = ensureDirOnWindowsUserPath(shims, 'win32', () => ({
      status: 1,
      stdout: '',
      stderr: 'access denied',
    }));
    assert.equal(result.success, false);
    assert.match(result.message, /access denied/);
  });
});

describe('runMiseUpgrade', () => {
  /** A fake `mise up` child that emits the given chunks, then closes with `code`. */
  function fakeSpawn(chunks: string[], code: number | null, record: string[][] = []) {
    return ((_cmd: string, args: readonly string[]) => {
      record.push([...args]);
      const child = new EventEmitter() as EventEmitter & { stdout: Readable; stderr: Readable };
      child.stdout = new Readable({ read() {} });
      child.stderr = new Readable({ read() {} });
      setImmediate(() => {
        for (const chunk of chunks) child.stdout.push(chunk);
        child.stdout.push(null);
        child.stderr.push(null);
        setImmediate(() => child.emit('close', code));
      });
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
  }

  it('streams mise output as it arrives and returns the collected result', async () => {
    const seen: string[] = [];
    const calls: string[][] = [];
    const result = await runMiseUpgrade(
      ['jq', 'fd'],
      '.',
      (chunk) => seen.push(chunk),
      fakeSpawn(['upgrading jq\n', 'upgrading fd\n'], 0, calls),
    );

    assert.deepEqual(calls, [['up', 'jq', 'fd']]);
    assert.deepEqual(seen, ['upgrading jq\n', 'upgrading fd\n']);
    assert.equal(result.success, true);
    assert.equal(result.stdout, 'upgrading jq\nupgrading fd\n');
    assert.equal(result.exitCode, 0);
  });

  it('reports a non-zero exit as a failure with its code', async () => {
    const result = await runMiseUpgrade(['jq'], '.', undefined, fakeSpawn([], 3));
    assert.equal(result.success, false);
    assert.equal(result.exitCode, 3);
  });

  it('has no fixed time limit, so a slow but working upgrade is not killed at 2 minutes', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, 'mise.js'), 'utf-8');
    const body = source.slice(source.indexOf('async function runMiseUpgrade'));
    assert.doesNotMatch(body.slice(0, body.indexOf('\n}\n')), /timeout:\s*120000/);
  });
});

describe('summarizeMiseFailures', () => {
  const real = [
    'mise ✗ direnv@2.38.2    371ms · failed: no asset found: direnv.windows-amd64',
    String.raw`mise WARN  not replacing unmanaged file in shims directory: C:\Users\x\.local\bin\uv.exe`,
    'mise ERROR Failed to install aqua:direnv/direnv@latest: no asset found: direnv.windows-amd64',
    'Available assets:',
    'direnv.windows-386.exe',
    'mise ERROR Version: 2026.10.11 windows-x64 (2026-10-15)',
    'mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information',
  ].join('\n');

  it('names each tool mise failed to install, with its reason, and nothing else', () => {
    assert.deepEqual(summarizeMiseFailures(real), [
      'aqua:direnv/direnv@latest — no asset found: direnv.windows-amd64',
    ]);
  });

  it('ignores colour codes and returns nothing when no tool failed', () => {
    const esc = String.fromCharCode(27);
    assert.deepEqual(
      summarizeMiseFailures(`${esc}[31mmise ERROR${esc}[0m Failed to install jq@1: boom`),
      ['jq@1 — boom'],
    );
    assert.deepEqual(summarizeMiseFailures('mise ✓ jq@1.8.2  1.0s'), []);
  });
});

describe('findShadowedShims', () => {
  const winPath = [
    String.raw`C:\Windows\system32`,
    String.raw`C:\Users\me\AppData\Local\Microsoft\WinGet\Links`,
    String.raw`C:\Program Files\php85`,
    String.raw`C:\Users\me\.local\bin`,
  ].join(';');
  const present = new Set([
    String.raw`C:\Users\me\AppData\Local\Microsoft\WinGet\Links\jq.exe`,
    String.raw`C:\Program Files\php85\rg.exe`,
    String.raw`C:\Users\me\.local\bin\fd.exe`,
  ]);
  const exists = (file: string): boolean => present.has(file);

  it('reports a binary whose first PATH hit comes before the shims dir', () => {
    const shadowed = findShadowedShims(['jq', 'rg', 'fd', 'bat'], {
      pathEnv: winPath,
      shimsDir: String.raw`C:\Users\me\.local\bin`,
      platform: 'win32',
      exists,
    });
    assert.deepEqual(shadowed, [
      {
        binary: 'jq',
        shadowedBy: String.raw`C:\Users\me\AppData\Local\Microsoft\WinGet\Links\jq.exe`,
      },
      { binary: 'rg', shadowedBy: String.raw`C:\Program Files\php85\rg.exe` },
    ]);
  });

  it('matches the shims dir case-insensitively and with a trailing separator on Windows', () => {
    const shadowed = findShadowedShims(['rg'], {
      pathEnv: winPath.replace(
        String.raw`C:\Users\me\.local\bin`,
        String.raw`c:\users\ME\.local\bin` + '\\',
      ),
      shimsDir: String.raw`C:\Users\me\.local\bin`,
      platform: 'win32',
      exists,
    });
    assert.equal(shadowed.length, 1);
  });

  it('finds nothing when the shims dir is not on PATH (a different check owns that)', () => {
    assert.deepEqual(
      findShadowedShims(['jq'], {
        pathEnv: String.raw`C:\Windows\system32`,
        shimsDir: String.raw`C:\Users\me\.local\bin`,
        platform: 'win32',
        exists,
      }),
      [],
    );
  });

  it('uses the POSIX delimiter and bare names off Windows', () => {
    const shadowed = findShadowedShims(['jq'], {
      pathEnv: '/usr/local/bin:/home/me/.local/bin',
      shimsDir: '/home/me/.local/bin',
      platform: 'linux',
      exists: (file) => file === '/usr/local/bin/jq',
    });
    assert.deepEqual(shadowed, [{ binary: 'jq', shadowedBy: '/usr/local/bin/jq' }]);
  });
});

describe('parseOutdated', () => {
  const real = JSON.stringify({
    direnv: {
      name: 'direnv',
      requested: 'latest',
      current: '2.37.1',
      bump: null,
      latest: '2.38.2',
    },
    node: { name: 'node', requested: '24', current: '24.21.0', bump: null, latest: '24.22.0' },
  });

  it('reads mise outdated --json into tool/current/latest rows', () => {
    assert.deepEqual(parseOutdated(real), [
      { tool: 'direnv', current: '2.37.1', latest: '2.38.2' },
      { tool: 'node', current: '24.21.0', latest: '24.22.0' },
    ]);
  });

  it('treats an empty report as nothing outdated, and unreadable output as unknown', () => {
    assert.deepEqual(parseOutdated('{}'), []);
    assert.equal(parseOutdated(''), null);
    assert.equal(parseOutdated('not json'), null);
    assert.equal(parseOutdated('[1, 2]'), null);
  });

  it('skips entries that lack a current or latest version', () => {
    assert.deepEqual(
      parseOutdated(
        JSON.stringify({ a: { name: 'a', latest: '2' }, b: { current: '1', latest: '2' } }),
      ),
      [{ tool: 'b', current: '1', latest: '2' }],
    );
  });
});

describe('global mise config with comments on its table headers', () => {
  const input = '[settings] # mine\njobs = 4\n\n[env] # also mine\nFOO = "bar"\n';

  it('adds shims_dir to the existing table instead of a second one', () => {
    assert.equal(
      upsertShimsDir(input, '/shims'),
      '[settings] # mine\nshims_dir = "/shims"\njobs = 4\n\n[env] # also mine\nFOO = "bar"\n',
    );
  });

  it('reads and removes shims_dir there, and only there', () => {
    const own = `${input}shims_dir = "not-this"\n`;
    const written = upsertShimsDir(own, '/shims');
    assert.equal(getShimsDirValue(written), '/shims');
    assert.equal(removeShimsDirValue(written), own);
  });
});

describe('a shims_dir the user set in the global mise config', () => {
  const KEYS = ['MISE_CONFIG_DIR', 'MISE_SHIMS_DIR'] as const;
  const withConfig = (content: string, fn: (file: string) => void) => {
    const saved = KEYS.map((key) => [key, process.env[key]] as const);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-misecfg-'));
    const file = path.join(dir, 'config.toml');
    fs.writeFileSync(file, content);
    process.env.MISE_CONFIG_DIR = dir;
    delete process.env.MISE_SHIMS_DIR;
    try {
      fn(file);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };

  it('is used as the shims directory and left alone', () => {
    const content = "[settings]\nshims_dir = '~/my-shims' # mine\n";
    withConfig(content, (file) => {
      assert.equal(shimsDir(), path.join(os.homedir(), 'my-shims'));
      assert.equal(ensureGlobalShimsDir().success, true);
      assert.equal(fs.readFileSync(file, 'utf-8'), content);
    });
  });

  it('is left alone when MISE_SHIMS_DIR overrides it', () => {
    const content = '[settings]\nshims_dir = "/mine"\n';
    withConfig(content, (file) => {
      const override = path.join(os.tmpdir(), 'agentenv-env-shims');
      process.env.MISE_SHIMS_DIR = override;
      assert.equal(shimsDir(), override);
      ensureGlobalShimsDir();
      assert.equal(fs.readFileSync(file, 'utf-8'), content);
    });
  });

  it('is replaced when mise could not use it (a relative path)', () => {
    withConfig('[settings]\nshims_dir = "shims"\n', (file) => {
      ensureGlobalShimsDir();
      assert.match(fs.readFileSync(file, 'utf-8'), /shims_dir = ".*\/\.local\/bin"/);
    });
  });
});
