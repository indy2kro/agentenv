import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  agentShellItem,
  renderDoctor,
  filterDoctorSections,
  wantsDoctorSection,
  gatherDoctor,
  nativeUnixToolsItem,
  scopedDoctorDeps,
} from './doctor.js';
import type { DoctorSection, GatherDoctorDeps } from './doctor.js';
import { LOGO } from '../ui/output.js';
import { DEFAULT_CONFIG } from '../config/schema.js';
import type { AgentenvConfig } from '../config/schema.js';

describe('doctor renderer', () => {
  it('renders ok/warn/fail glyphs and sections in order', () => {
    const sections: DoctorSection[] = [
      {
        title: 'System',
        items: [{ status: 'ok', label: 'Shell', detail: 'PowerShell' }],
      },
      {
        title: 'Mise',
        items: [
          { status: 'ok', label: 'mise', detail: '2026.9.5' },
          { status: 'fail', label: 'shims_dir', detail: 'not set — run `agentenv apply`' },
        ],
      },
      {
        title: 'Tools',
        items: [{ status: 'warn', label: 'rg (ripgrep)', detail: 'not on PATH' }],
      },
    ];

    const output = renderDoctor(sections);
    assert.ok(output.includes(LOGO));
    assert.match(output, /\[ok\] {3}Shell — PowerShell/);
    assert.match(output, /\[fail\] shims_dir — not set — run `agentenv apply`/);
    assert.match(output, /\[warn\] rg \(ripgrep\) — not on PATH/);
    assert.ok(output.indexOf('System') < output.indexOf('Mise'));
    assert.ok(output.indexOf('Mise') < output.indexOf('Tools'));
  });

  it('omits the trailing dash when detail is empty', () => {
    const output = renderDoctor([
      { title: 'X', items: [{ status: 'ok', label: 'plain', detail: '' }] },
    ]);
    assert.match(output, /\[ok\] {3}plain\n/);
  });
});

import { doctorToJson } from './doctor.js';

describe('doctorToJson', () => {
  const sections: DoctorSection[] = [
    { title: 'System', items: [{ status: 'ok', label: 'OS', detail: 'linux' }] },
    { title: 'Tools', items: [{ status: 'warn', label: 'rg', detail: 'not on PATH' }] },
  ];

  it('reports ok / exit 0 when no item fails', () => {
    const json = doctorToJson(sections);
    assert.equal(json.command, 'doctor');
    assert.equal(json.status, 'ok');
    assert.equal(json.exitCode, 0);
    assert.deepEqual(json.sections, sections);
  });

  it('reports fail / exit 1 when any item fails', () => {
    const json = doctorToJson([
      { title: 'X', items: [{ status: 'fail', label: 'shims_dir', detail: 'unset' }] },
    ]);
    assert.equal(json.status, 'fail');
    assert.equal(json.exitCode, 1);
  });

  it('omits the heading when includeHeading is false', () => {
    assert.ok(!renderDoctor(sections, { includeHeading: false }).includes(LOGO));
    assert.ok(renderDoctor(sections).includes(LOGO));
  });
});

describe('filterDoctorSections', () => {
  const sections: DoctorSection[] = [
    { title: 'System', items: [{ status: 'ok', label: 'OS', detail: 'win32' }] },
    { title: 'Mise', items: [{ status: 'ok', label: 'mise', detail: 'x' }] },
    { title: 'Tools', items: [{ status: 'fail', label: 'rg', detail: 'missing' }] },
  ];

  it('selects by 1-based index', () => {
    const one = filterDoctorSections(sections, '1');
    assert.equal(one?.length, 1);
    assert.equal(one?.[0].title, 'System');
    assert.equal(filterDoctorSections(sections, '3')?.[0].title, 'Tools');
  });

  it('selects by case-insensitive title prefix', () => {
    assert.equal(filterDoctorSections(sections, 'tool')?.[0].title, 'Tools');
    assert.equal(filterDoctorSections(sections, 'TOOLS')?.[0].title, 'Tools');
  });

  it('returns undefined for an out-of-range index or unmatched prefix', () => {
    assert.equal(filterDoctorSections(sections, '9'), undefined);
    assert.equal(filterDoctorSections(sections, 'agents'), undefined);
  });
});

describe('wantsDoctorSection', () => {
  it('wants every section when there is no filter', () => {
    assert.equal(wantsDoctorSection(undefined, 'Tools'), true);
    assert.equal(wantsDoctorSection(undefined, 'RTK'), true);
  });

  it('wants every section for a numeric (index-based) filter — cannot be resolved cheaply', () => {
    assert.equal(wantsDoctorSection('3', 'Tools'), true);
    assert.equal(wantsDoctorSection('3', 'Agents'), true);
  });

  it('only wants the section matching a name-based filter (case-insensitive prefix)', () => {
    assert.equal(wantsDoctorSection('rtk', 'RTK'), true);
    assert.equal(wantsDoctorSection('RTK', 'RTK'), true);
    assert.equal(wantsDoctorSection('rtk', 'Tools'), false);
    assert.equal(wantsDoctorSection('rtk', 'Agents'), false);
  });
});

function section(sections: DoctorSection[], title: string): DoctorSection | undefined {
  return sections.find((s) => s.title === title || s.title.startsWith(title));
}

/** A fully healthy, deterministic baseline — every test overrides only what it needs to change. */
function baseDeps(overrides: Partial<GatherDoctorDeps> = {}): GatherDoctorDeps {
  const config: AgentenvConfig = {
    ...DEFAULT_CONFIG,
    agents: { claude_code: true },
    tools: { ripgrep: true },
    rtk: { enabled: false },
  };
  return {
    detectShell: () => ({
      currentShell: 'bash',
      isPosixCompatible: true,
      isWindows: false,
      isMacOS: false,
      isGitBash: false,
      missingUtilities: [],
      pathEnvironment: '',
    }),
    existsSync: () => true,
    readFileSync: (() =>
      '[settings]\nshims_dir = "/fake/shims"\n') as unknown as typeof import('fs').readFileSync,
    isMiseInstalled: () => true,
    getMiseVersion: () => '2026.1.1',
    miseGlobalConfigPath: () => '/fake/mise/config.toml',
    shimsDir: () => '/fake/shims',
    shimsDirOnPath: () => true,
    findConfigPath: () => '/fake/project/agentenv.toml',
    userConfigDir: () => '/fake/home/.config/agentenv',
    loadConfig: () => config,
    getInstalledToolState: () => ({}),
    toolAvailabilityClassification: () => 'resolvable',
    checkRtkInstallation: () => ({ resolvedPath: null, version: null, gainOk: null }),
    isAgentInstalled: () => true,
    // Pinned so the win32-only checks never probe the real registry or
    // agent configs; the Windows tests below opt in explicitly.
    platform: 'linux',
    readPersistentPath: () => undefined,
    checkAgentShellConfiguration: () => ({ isConfigured: false, needsFix: true }),
    // Never spawn a real `mise which` from a unit test.
    miseProvidesExecutable: () => true,
    ...overrides,
  };
}

describe('gatherDoctor — System', () => {
  it(
    'reports OS and shell without a Git Bash line on non-Windows',
    { skip: process.platform === 'win32' },
    () => {
      const sections = gatherDoctor(undefined, baseDeps());
      const system = section(sections, 'System');
      assert.ok(system?.items.some((i) => i.label === 'OS'));
      assert.ok(system?.items.some((i) => i.label === 'Shell' && i.detail === 'bash'));
      assert.ok(!system?.items.some((i) => i.label === 'Git Bash'));
    },
  );
});

describe('gatherDoctor — Mise', () => {
  it('reports a fail and stops (no further sections) when mise is not installed', () => {
    const sections = gatherDoctor(undefined, baseDeps({ isMiseInstalled: () => false }));
    assert.equal(sections.length, 2); // System, Mise — stops before Config/Tools/RTK/Agents.
    const mise = section(sections, 'Mise');
    assert.ok(mise?.items.some((i) => i.status === 'fail' && i.label === 'mise'));
    assert.ok(mise?.items.some((i) => i.label === 'Install'));
  });

  it('reports shims_dir ok when the global mise config matches, fail when it does not', () => {
    const ok = gatherDoctor(undefined, baseDeps());
    assert.ok(section(ok, 'Mise')?.items.some((i) => i.status === 'ok' && i.label === 'shims_dir'));

    const stale = gatherDoctor(
      undefined,
      baseDeps({
        readFileSync: (() =>
          '[settings]\nshims_dir = "/somewhere/else"\n') as unknown as typeof import('fs').readFileSync,
      }),
    );
    assert.ok(
      section(stale, 'Mise')?.items.some((i) => i.status === 'fail' && i.label === 'shims_dir'),
    );
  });

  it('reports shims_dir fail when the global config file does not exist at all', () => {
    const sections = gatherDoctor(undefined, baseDeps({ existsSync: () => false }));
    assert.ok(
      section(sections, 'Mise')?.items.some((i) => i.status === 'fail' && i.label === 'shims_dir'),
    );
  });

  it('reports shims-on-PATH as warn when not on PATH', () => {
    const sections = gatherDoctor(undefined, baseDeps({ shimsDirOnPath: () => false }));
    assert.ok(
      section(sections, 'Mise')?.items.some(
        (i) => i.status === 'warn' && i.label === 'shims on PATH',
      ),
    );
  });
});

describe('gatherDoctor — Config', () => {
  it('reports a warn and stops when no config is found', () => {
    const sections = gatherDoctor(undefined, baseDeps({ findConfigPath: () => undefined }));
    assert.equal(sections.length, 3); // System, Mise, Config
    assert.ok(
      section(sections, 'Config')?.items.some(
        (i) => i.status === 'warn' && i.label === 'agentenv.toml',
      ),
    );
  });

  it('reports validity fail and stops when the config fails to parse', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () => {
          throw new Error('bad toml');
        },
      }),
    );
    assert.equal(sections.length, 3);
    assert.ok(
      section(sections, 'Config')?.items.some(
        (i) => i.status === 'fail' && i.label === 'validity' && i.detail.includes('bad toml'),
      ),
    );
  });

  it('reports the user scope when the config path matches userConfigDir', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        findConfigPath: () => '/fake/home/.config/agentenv/agentenv.toml',
        userConfigDir: () => '/fake/home/.config/agentenv',
      }),
    );
    assert.match(section(sections, 'Config')?.items[0].detail ?? '', /\(user scope\)/);
  });

  it('reports the project scope otherwise', () => {
    const sections = gatherDoctor(undefined, baseDeps());
    assert.match(section(sections, 'Config')?.items[0].detail ?? '', /\(project scope\)/);
  });

  it('reports validation errors as fail and warnings as warn items', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () =>
          ({ ...DEFAULT_CONFIG, agents: { not_a_real_agent: true } }) as AgentenvConfig,
      }),
    );
    const config = section(sections, 'Config');
    // An unknown top-level agent key is a validation error, not silently dropped.
    assert.ok(config?.items.some((i) => i.status === 'fail' && i.label === 'validity'));
  });
});

describe('gatherDoctor — Tools', () => {
  it('skips the mise probe entirely when --section filters elsewhere', () => {
    const sections = gatherDoctor(
      'agents',
      baseDeps({
        getInstalledToolState: () => {
          throw new Error('must not probe mise when Tools is filtered out');
        },
      }),
    );
    assert.ok(section(sections, 'Tools'));
  });

  it('classifies each enabled tool via toolAvailabilityClassification', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: { ripgrep: true, fd: true } }),
        toolAvailabilityClassification: (key) =>
          key === 'ripgrep' ? 'missing' : 'needs-new-terminal',
      }),
    );
    const tools = section(sections, 'Tools');
    assert.ok(tools?.items.some((i) => i.status === 'fail' && i.label.startsWith('rg ')));
    assert.ok(tools?.items.some((i) => i.status === 'warn' && i.label.startsWith('fd ')));
  });

  it('reports "no tools enabled" when the config enables none', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({ loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: {} }) }),
    );
    assert.ok(section(sections, 'Tools')?.items.some((i) => i.label === 'none'));
  });
});

describe('gatherDoctor — RTK', () => {
  it('omits the RTK section entirely when rtk is disabled and not an enabled tool', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: {}, rtk: { enabled: false } }),
      }),
    );
    assert.equal(section(sections, 'RTK'), undefined);
  });

  it('includes the RTK section when tools.rtk is enabled even if [rtk].enabled is not', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () => ({
          ...DEFAULT_CONFIG,
          agents: {},
          tools: { rtk: true },
          rtk: { enabled: false },
        }),
      }),
    );
    assert.ok(section(sections, 'RTK'));
  });

  it('reports fail when rtk cannot be resolved at all', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: {}, rtk: { enabled: true } }),
        checkRtkInstallation: () => ({ resolvedPath: null, version: null, gainOk: null }),
      }),
    );
    assert.ok(
      section(sections, 'RTK')?.items.some((i) => i.status === 'fail' && i.label === 'rtk'),
    );
  });

  it('reports version ok and notes a mismatch against the pinned version', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: {}, rtk: { enabled: true } }),
        checkRtkInstallation: () => ({
          resolvedPath: '/mise/shims/rtk',
          version: 'rtk 0.1.0',
          gainOk: true,
        }),
      }),
    );
    const rtk = section(sections, 'RTK');
    const versionItem = rtk?.items.find((i) => i.label === 'version');
    assert.equal(versionItem?.status, 'ok');
    assert.match(versionItem?.detail ?? '', /agentenv pins/);
    assert.ok(rtk?.items.some((i) => i.label === 'rtk gain' && i.status === 'ok'));
  });

  it('warns on version when `rtk --version` failed, and fails rtk gain when it did', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: {}, rtk: { enabled: true } }),
        checkRtkInstallation: () => ({
          resolvedPath: '/usr/local/bin/rtk',
          version: null,
          gainOk: false,
        }),
      }),
    );
    const rtk = section(sections, 'RTK');
    assert.equal(rtk?.items.find((i) => i.label === 'version')?.status, 'warn');
    assert.equal(rtk?.items.find((i) => i.label === 'rtk gain')?.status, 'fail');
  });

  it('skips the rtk probe entirely when --section filters elsewhere', () => {
    const sections = gatherDoctor(
      'tools',
      baseDeps({
        loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: {}, rtk: { enabled: true } }),
        checkRtkInstallation: () => {
          throw new Error('must not probe rtk when RTK is filtered out');
        },
      }),
    );
    assert.deepEqual(section(sections, 'RTK')?.items, []);
  });
});

describe('gatherDoctor — Agents', () => {
  it('reports installed vs. not-installed agents', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () => ({
          ...DEFAULT_CONFIG,
          agents: { claude_code: true, codex_cli: true },
          tools: {},
        }),
        isAgentInstalled: (agent) => agent === 'claude_code',
      }),
    );
    const agents = section(sections, 'Agents');
    assert.equal(agents?.items.find((i) => i.label.startsWith('claude_code'))?.status, 'ok');
    assert.equal(agents?.items.find((i) => i.label.startsWith('codex_cli'))?.status, 'warn');
  });

  it('reports "no agents enabled" when none are configured', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({ loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: {} }) }),
    );
    assert.ok(section(sections, 'Agents')?.items.some((i) => i.label === 'none'));
  });

  it('skips the per-agent probe entirely when --section filters elsewhere', () => {
    // isAgentInstalled would throw if called — reaching the assertion at all
    // (with the untouched "no agents enabled" placeholder, since the section
    // can't tell "skipped" from "genuinely empty" by item count) proves the
    // probe never ran.
    const sections = gatherDoctor(
      'tools',
      baseDeps({
        loadConfig: () => ({ ...DEFAULT_CONFIG, agents: { claude_code: true }, tools: {} }),
        isAgentInstalled: () => {
          throw new Error('must not probe agents when Agents is filtered out');
        },
      }),
    );
    assert.deepEqual(section(sections, 'Agents')?.items, [
      { status: 'warn', label: 'none', detail: 'no agents enabled' },
    ]);
  });
});

describe('doctor — Windows shell checks', () => {
  const gitUsrBin = 'C:\\Program Files\\Git\\usr\\bin';
  const launcher = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const rawBash = 'C:\\Program Files\\Git\\usr\\bin\\bash.exe';

  function existsOnly(...paths: string[]): (candidate: string) => boolean {
    const set = new Set(paths.map((p) => p.toLowerCase()));
    return (candidate) => set.has(candidate.toLowerCase());
  }

  it('is ok when every tool resolves to Git for Windows, noting Windows find.exe', () => {
    const tools = ['grep', 'sed', 'awk', 'xargs', 'diff', 'head', 'tail', 'wc'];
    const exists = existsOnly(
      'C:\\WINDOWS\\system32\\find.exe',
      ...tools.map((tool) => `${gitUsrBin}\\${tool}.exe`),
    );
    const item = nativeUnixToolsItem(
      gitUsrBin,
      `C:\\WINDOWS\\system32;${gitUsrBin}`,
      exists,
      '.EXE',
    );
    assert.equal(item.status, 'ok');
    assert.match(item.detail, /find → Windows find\.exe/);
  });

  it('warns on shadowed and missing tools and suggests the Git PATH entries', () => {
    const exists = existsOnly(
      'C:\\Tools\\other\\sed.exe',
      'C:\\Tools\\legacy\\grep.exe',
      `${gitUsrBin}\\sed.exe`,
    );
    const item = nativeUnixToolsItem(
      gitUsrBin,
      'C:\\WINDOWS\\system32;C:\\Tools\\other;C:\\Tools\\legacy',
      exists,
      '.EXE',
    );
    assert.equal(item.status, 'warn');
    assert.ok(item.detail.includes('sed → C:\\Tools\\other\\sed.exe'));
    assert.ok(item.detail.includes('grep → C:\\Tools\\legacy\\grep.exe'));
    assert.ok(item.detail.includes('missing: awk, find, xargs'));
    assert.ok(
      item.detail.includes(
        'add C:\\Program Files\\Git\\mingw64\\bin;C:\\Program Files\\Git\\usr\\bin to your user PATH',
      ),
    );
  });

  it('names the shadowing dir instead of re-suggesting Git dirs already on PATH', () => {
    const tools = ['grep', 'sed', 'awk', 'xargs', 'diff', 'head', 'tail', 'wc', 'find'];
    const exists = existsOnly(
      'C:\\Tools\\legacy\\grep.exe',
      ...tools.map((tool) => `${gitUsrBin}\\${tool}.exe`),
    );
    const item = nativeUnixToolsItem(
      gitUsrBin,
      `C:\\Tools\\legacy;C:\\Program Files\\Git\\mingw64\\bin;${gitUsrBin}`,
      exists,
      '.EXE',
    );
    assert.equal(item.status, 'warn');
    assert.ok(item.detail.includes('come after C:\\Tools\\legacy'));
    assert.ok(!item.detail.includes('to your user PATH'));
  });

  it('grades an agent shell: unset, missing file, raw MSYS bash, launcher', () => {
    const exists = existsOnly(launcher, rawBash);
    assert.equal(agentShellItem('claude_code', { isConfigured: false }, exists).status, 'warn');

    const gone = agentShellItem(
      'codex_cli',
      { isConfigured: true, shell: 'C:\\nope\\bash.exe' },
      exists,
    );
    assert.equal(gone.status, 'warn');
    assert.match(gone.detail, /does not exist/);

    const raw = agentShellItem('opencode', { isConfigured: true, shell: rawBash }, exists);
    assert.equal(raw.status, 'warn');
    assert.match(raw.detail, /raw MSYS bash/);
    assert.ok(raw.detail.includes(launcher));

    assert.deepEqual(
      agentShellItem('claude_code', { isConfigured: true, shell: launcher }, exists),
      { status: 'ok', label: 'claude_code shell', detail: launcher },
    );
  });

  it('adds the tools line to System and a shell line per managed agent on win32', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        platform: 'win32',
        detectShell: () => ({
          currentShell: 'PowerShell',
          isPosixCompatible: false,
          isWindows: true,
          isMacOS: false,
          isGitBash: false,
          gitBashPath: gitUsrBin,
          missingUtilities: [],
          pathEnvironment: '',
        }),
        readPersistentPath: () => 'C:\\WINDOWS\\system32',
        loadConfig: () => ({
          ...DEFAULT_CONFIG,
          agents: { claude_code: true, cursor: true },
          tools: {},
        }),
        checkAgentShellConfiguration: () => ({
          isConfigured: true,
          shell: rawBash,
          needsFix: true,
        }),
      }),
    );
    const system = section(sections, 'System');
    assert.ok(system?.items.some((i) => i.label === 'Unix tools in PowerShell/cmd'));
    const agents = section(sections, 'Agents');
    // cursor has no Tier 0 shell override, so only claude_code gets a shell line.
    assert.deepEqual(
      agents?.items.filter((i) => i.label.endsWith(' shell')).map((i) => i.label),
      ['claude_code shell'],
    );
  });
});

describe('gatherDoctor — missing tool hint', () => {
  const missingDeps = (configPath: string): Partial<GatherDoctorDeps> => ({
    findConfigPath: () => configPath,
    toolAvailabilityClassification: () => 'missing',
  });
  const hint = (configPath: string): string | undefined =>
    section(gatherDoctor(undefined, baseDeps(missingDeps(configPath))), 'Tools')?.items[0]?.detail;

  it('points a project config at `mise install` in the project', () => {
    assert.match(hint('/fake/project/agentenv.toml') ?? '', /mise install/);
  });

  it('points a user config at `agentenv apply --scope user`, not at a project directory', () => {
    const detail = hint('/fake/home/.config/agentenv/agentenv.toml') ?? '';
    assert.match(detail, /agentenv apply --scope user/);
    assert.doesNotMatch(detail, /in this project/);
  });
});

describe('gatherDoctor — tools mise does not manage', () => {
  it('does not warn about a manual-install tool: agentenv cannot fix it and it never will', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: { tokei: true } }),
        toolAvailabilityClassification: () => 'manual',
      }),
    );
    const item = section(sections, 'Tools')?.items.find((i) => i.label.startsWith('tokei'));
    assert.equal(item?.status, 'ok');
    assert.match(item?.detail ?? '', /install manually/);
  });
});

describe('gatherDoctor — shadowed mise shims', () => {
  const toolsConfig = () => ({
    ...DEFAULT_CONFIG,
    agents: {},
    tools: { ripgrep: true, jq: true },
  });
  const tools = (deps: Partial<GatherDoctorDeps>) =>
    section(gatherDoctor(undefined, baseDeps({ loadConfig: toolsConfig, ...deps })), 'Tools');

  it('warns, naming each shadowing executable, when other copies win over the shims', () => {
    const asked: string[][] = [];
    const item = tools({
      findShadowedShims: (binaries) => {
        asked.push(binaries);
        return [{ binary: 'rg', shadowedBy: '/opt/php/rg' }];
      },
    })?.items.find((i) => i.label === 'PATH order');

    assert.equal(item?.status, 'warn');
    assert.match(item?.detail ?? '', /rg → \/opt\/php\/rg/);
    assert.match(item?.detail ?? '', /\/fake\/shims/);
    assert.deepEqual(asked[0].sort(), ['jq', 'rg']);
  });

  it('adds no item when nothing is shadowed', () => {
    const items = tools({ findShadowedShims: () => [] })?.items ?? [];
    assert.equal(
      items.some((i) => i.label === 'PATH order'),
      false,
    );
  });
});

describe('gatherDoctor — machine-readable fix commands', () => {
  it('gives a missing tool the command to run, scope-aware', () => {
    const missing = (configPath: string) =>
      section(
        gatherDoctor(
          undefined,
          baseDeps({
            findConfigPath: () => configPath,
            toolAvailabilityClassification: () => 'missing',
          }),
        ),
        'Tools',
      )?.items[0];
    assert.equal(missing('/fake/project/agentenv.toml')?.fix, 'agentenv apply');
    assert.equal(
      missing('/fake/home/.config/agentenv/agentenv.toml')?.fix,
      'agentenv apply --scope user',
    );
  });

  it('gives an unset shims_dir the command to run and leaves healthy items without a fix', () => {
    const sections = gatherDoctor(
      undefined,
      baseDeps({ readFileSync: (() => '') as unknown as typeof import('fs').readFileSync }),
    );
    const mise = section(sections, 'Mise');
    assert.equal(mise?.items.find((i) => i.label === 'shims_dir')?.fix, 'agentenv apply');
    assert.equal(mise?.items.find((i) => i.label === 'mise')?.fix, undefined);
  });
});

describe('gatherDoctor — generated files and custom tools', () => {
  const MARKER = '<!-- agentenv-managed-start -->';
  const files = (deps: Partial<GatherDoctorDeps>) =>
    section(gatherDoctor(undefined, baseDeps(deps)), 'Generated files');

  it('is ok when every generated file exists with its managed block', () => {
    const items = files({
      readFileSync: (() => `${MARKER}\n[settings]\nshims_dir = "/fake/shims"\n`) as never,
    })?.items;
    assert.ok(items && items.length >= 2);
    assert.ok(
      items.every((item) => item.status === 'ok'),
      JSON.stringify(items),
    );
  });

  it('warns, with the command to regenerate it, when a generated file is missing', () => {
    const items = files({ existsSync: (file) => !String(file).endsWith('AGENTS.md') })?.items;
    const agents = items?.find((item) => item.label === 'AGENTS.md');
    assert.equal(agents?.status, 'warn');
    assert.match(agents?.detail ?? '', /missing/);
    assert.equal(agents?.fix, 'agentenv apply');
  });

  it('warns when an instruction file exists but has lost its managed block', () => {
    const items = files({
      readFileSync: (() => '[settings]\nshims_dir = "/fake/shims"\n') as never,
    })?.items;
    const agents = items?.find((item) => item.label === 'AGENTS.md');
    assert.equal(agents?.status, 'warn');
    assert.match(agents?.detail ?? '', /no agentenv managed block/);
  });

  it('checks already-installed custom binaries for this OS and stays absent when there are none', () => {
    const withCustom = (exists: boolean) =>
      section(
        gatherDoctor(
          undefined,
          baseDeps({
            existsSync: (file) => (String(file).includes('corp-cli') ? exists : true),
            loadConfig: () => ({
              ...DEFAULT_CONFIG,
              agents: {},
              tools: {},
              custom_tools: [
                {
                  name: 'corp-cli',
                  description: 'x',
                  already_installed: true,
                  path_windows: '/opt/corp-cli',
                  path_macos: '/opt/corp-cli',
                  path_linux: '/opt/corp-cli',
                },
              ],
            }),
          }),
        ),
        'Custom tools',
      )?.items[0];
    assert.equal(withCustom(true)?.status, 'ok');
    assert.equal(withCustom(false)?.status, 'warn');
    assert.match(withCustom(false)?.detail ?? '', /\/opt\/corp-cli/);

    assert.equal(section(gatherDoctor(undefined, baseDeps()), 'Custom tools'), undefined);
  });
});

describe('scopedDoctorDeps', () => {
  it('changes nothing without --scope', () => {
    assert.deepEqual(scopedDoctorDeps(undefined), {});
  });

  it('makes doctor inspect the requested scope even when a project config is nearer', () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-doctor-scope-'));
    fs.mkdirSync(path.join(userDir, 'agentenv'), { recursive: true });
    fs.writeFileSync(path.join(userDir, 'agentenv', 'agentenv.toml'), 'scope = "user"\n');
    const prior = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = userDir;
    try {
      const deps = scopedDoctorDeps('user');
      const userFile = path.join(userDir, 'agentenv', 'agentenv.toml');
      assert.equal(deps.findConfigPath?.(), userFile);

      const config = section(
        gatherDoctor(
          undefined,
          baseDeps({ ...deps, userConfigDir: () => path.join(userDir, 'agentenv') }),
        ),
        'Config',
      );
      assert.match(config?.items[0]?.detail ?? '', /user scope/);
    } finally {
      if (prior === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prior;
    }
  });
});

describe('gatherDoctor — installed but nothing to run', () => {
  const direnv = (providesExecutable: boolean) =>
    section(
      gatherDoctor(
        undefined,
        baseDeps({
          loadConfig: () => ({ ...DEFAULT_CONFIG, agents: {}, tools: { direnv: true } }),
          toolAvailabilityClassification: () => 'needs-new-terminal',
          miseProvidesExecutable: () => providesExecutable,
        }),
      ),
      'Tools',
    )?.items.find((item) => item.label.startsWith('direnv'));

  it("still says 'open a new terminal' when mise can resolve the executable", () => {
    const item = direnv(true);
    assert.equal(item?.status, 'warn');
    assert.match(item?.detail ?? '', /open a new terminal/);
    assert.equal(item?.fix, undefined);
  });

  it("doesn't tell the user to open a new terminal when mise installed no runnable binary", () => {
    const item = direnv(false);
    assert.equal(item?.status, 'warn');
    assert.doesNotMatch(item?.detail ?? '', /open a new terminal/);
    assert.match(item?.detail ?? '', /no executable/);
    assert.match(item?.detail ?? '', /agentenv remove direnv/);
    assert.equal(item?.fix, 'mise install --force direnv');
  });
});

describe('gatherDoctor — an enabled agent that is not installed', () => {
  const agentItem = (configPath: string) =>
    section(
      gatherDoctor(
        undefined,
        baseDeps({
          findConfigPath: () => configPath,
          loadConfig: () => ({
            ...DEFAULT_CONFIG,
            scope: configPath.includes('.config') ? 'user' : 'project',
            agents: { cursor: true },
          }),
          isAgentInstalled: () => false,
        }),
      ),
      'Agents',
    )?.items.find((item) => item.label.startsWith('cursor'));

  it('offers `agentenv remove <agent>` as the fix, in the config’s own scope', () => {
    const project = agentItem('/fake/project/agentenv.toml');
    assert.equal(project?.status, 'warn');
    assert.equal(project?.fix, 'agentenv remove cursor');

    const user = agentItem('/fake/home/.config/agentenv/agentenv.toml');
    assert.equal(user?.fix, 'agentenv remove cursor --scope user');
  });

  it('adds no fix for an installed agent', () => {
    const installed = section(
      gatherDoctor(
        undefined,
        baseDeps({
          loadConfig: () => ({ ...DEFAULT_CONFIG, agents: { cursor: true } }),
          isAgentInstalled: () => true,
        }),
      ),
      'Agents',
    )?.items.find((item) => item.label.startsWith('cursor'));
    assert.equal(installed?.status, 'ok');
    assert.equal(installed?.fix, undefined);
  });
});

describe('gatherDoctor — layered user config', () => {
  it('checks committed files against the project file and repairs user-layer tools in user scope', () => {
    const own: AgentenvConfig = {
      scope: 'project',
      agents: {},
      tools: { bat: true },
      generate: { marker_start: '<!-- own -->', files: ['AGENTS.md'] },
    };
    const layered: AgentenvConfig = {
      ...own,
      tools: { bat: true, hadolint: true },
      generate: { marker_start: '<!-- user -->', files: ['AGENTS.md', 'CLAUDE.md'] },
    };
    const sections = gatherDoctor(undefined, {
      detectShell: () =>
        ({ isWindows: false, currentShell: 'bash', missingUtilities: [] }) as never,
      platform: 'linux',
      existsSync: () => true,
      readFileSync: (() => '<!-- own -->') as never,
      isMiseInstalled: () => true,
      getMiseVersion: () => '1',
      shimsDirOnPath: () => true,
      findShadowedShims: () => [],
      findConfigPath: () => path.join(os.tmpdir(), 'repo', 'agentenv.toml'),
      loadConfig: (_file, options) => (options?.layerUserConfig ? layered : own),
      getInstalledToolState: () => ({}),
      toolAvailabilityClassification: () => 'missing',
    });
    const items = (title: string) => sections.find((s) => s.title.startsWith(title))?.items ?? [];

    assert.deepEqual(
      items('Generated files').map((item) => [item.label, item.status]),
      [
        ['mise.toml', 'ok'],
        ['AGENTS.md', 'ok'],
      ],
    );
    assert.deepEqual(
      items('Tools').map((item) => item.fix),
      ['agentenv apply', 'agentenv apply --scope user'],
    );
  });
});

describe('gatherDoctor — custom tool paths', () => {
  it('expands ~ like the wizard does', () => {
    const tool = { path_windows: '~/bin/x', path_macos: '~/bin/x', path_linux: '~/bin/x' };
    const sections = gatherDoctor(
      undefined,
      baseDeps({
        existsSync: (file) => !String(file).startsWith('~'),
        loadConfig: () => ({
          ...DEFAULT_CONFIG,
          custom_tools: [{ name: 'x', description: 'x', already_installed: true, ...tool }],
        }),
      }),
    );
    assert.equal(section(sections, 'Custom tools')?.items[0].status, 'ok');
  });
});
