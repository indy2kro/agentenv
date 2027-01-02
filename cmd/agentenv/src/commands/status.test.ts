import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'os';
import * as path from 'path';
import {
  AGENT_CONFIG_FILES,
  computeStatusExitCode,
  gatherStatus,
  renderStatus,
  renderStatusShort,
  statusToJson,
} from './status.js';
import type { StatusJson, StatusReport } from './status.js';
import { AGENT_KEYS } from '../config/schema.js';
import type { AgentenvConfig } from '../config/schema.js';

describe('status agent descriptors', () => {
  it('covers every agent key', () => {
    for (const key of AGENT_KEYS) {
      assert.ok(AGENT_CONFIG_FILES[key], `AGENT_CONFIG_FILES missing ${key}`);
      assert.ok(AGENT_CONFIG_FILES[key].label.length > 0);
    }
  });

  it('points new delegation agents at their real (verified) artifact, not all at the same file', () => {
    assert.equal(AGENT_CONFIG_FILES.gemini_cli.label, 'Gemini CLI');
    assert.equal(AGENT_CONFIG_FILES.cursor.label, 'Cursor');
    assert.equal(AGENT_CONFIG_FILES.cline.label, 'Cline CLI');
    // Verified against rtk 0.49.0: cline gets its own rules file, and gemini_cli's
    // hook lands in Gemini's global settings.
    assert.match(AGENT_CONFIG_FILES.cline.check('/proj'), /\.clinerules$/);
    assert.match(AGENT_CONFIG_FILES.gemini_cli.check('/proj'), /\.gemini[/\\]settings\.json$/);
    assert.doesNotMatch(AGENT_CONFIG_FILES.gemini_cli.check('/proj'), /^\/proj/);
    // cursor (`-g --agent cursor`) writes into the shared Claude Code
    // anchor (~/.claude/RTK.md), not baseDir (verified live).
    assert.match(AGENT_CONFIG_FILES.cursor.check('/proj'), /\.claude[/\\]RTK\.md$/);
    assert.doesNotMatch(AGENT_CONFIG_FILES.cursor.check('/proj'), /^\/proj/);
  });
});

function base(overrides: Partial<StatusJson> = {}): StatusJson {
  return {
    command: 'status',
    config: '/tmp/agentenv.toml',
    scope: 'project',
    baseDir: '/tmp',
    exitCode: 0,
    validation: { errors: [], warnings: [] },
    agents: [],
    tools: [],
    customTools: [],
    generated: [],
    integrations: [],
    ...overrides,
  };
}

describe('computeStatusExitCode', () => {
  it('is 0 for a clean report', () => {
    assert.equal(computeStatusExitCode(base()), 0);
  });

  it('is 1 for missing config', () => {
    assert.equal(computeStatusExitCode(base({ config: null, scope: null, baseDir: null })), 1);
  });

  it('is 1 when validation errors exist', () => {
    assert.equal(computeStatusExitCode(base({ validation: { errors: ['bad'], warnings: [] } })), 1);
  });

  it('is 1 for a missing enabled tool', () => {
    assert.equal(
      computeStatusExitCode(
        base({
          tools: [
            {
              key: 'gh',
              binary: 'gh',
              tier: 3,
              found: false,
              status: 'missing',
              drift: true,
              pinned: null,
              installed: null,
            },
          ],
        }),
      ),
      1,
    );
  });

  it('is 1 for agent drift, 0 when merely not installed', () => {
    assert.equal(
      computeStatusExitCode(
        base({
          agents: [
            {
              key: 'claude_code',
              label: 'Claude Code',
              installed: true,
              configured: false,
              drift: true,
            },
          ],
        }),
      ),
      1,
    );
    assert.equal(
      computeStatusExitCode(
        base({
          agents: [
            {
              key: 'claude_code',
              label: 'Claude Code',
              installed: false,
              configured: false,
              drift: false,
            },
          ],
        }),
      ),
      0,
    );
  });

  it('is 1 for a missing or unmanaged generated file', () => {
    assert.equal(
      computeStatusExitCode(
        base({ generated: [{ label: 'AGENTS.md', exists: false, managed: false }] }),
      ),
      1,
    );
    assert.equal(
      computeStatusExitCode(
        base({ generated: [{ label: 'AGENTS.md', exists: true, managed: false }] }),
      ),
      1,
    );
  });

  it('is 1 for a found tool whose explicit version pin does not match the installed version', () => {
    assert.equal(
      computeStatusExitCode(
        base({
          tools: [
            {
              key: 'gh',
              binary: 'gh',
              tier: 3,
              found: true,
              status: 'resolvable',
              drift: true,
              pinned: '2.100.0',
              installed: '2.101.0',
            },
          ],
        }),
      ),
      1,
    );
  });

  it('is 1 for missing/drifted integrations, 0 for unsupported', () => {
    const integration = (drift: boolean) => ({
      key: 'superpowers',
      enabled: true,
      source: null,
      scope: 'project',
      agents: [],
      states: [],
      drift,
    });
    assert.equal(computeStatusExitCode(base({ integrations: [integration(true)] })), 1);
    assert.equal(computeStatusExitCode(base({ integrations: [integration(false)] })), 0);
  });

  it('is 1 for a custom tool whose declared path is missing', () => {
    assert.equal(
      computeStatusExitCode(
        base({ customTools: [{ name: 'foo', status: 'MISSING on disk', drift: true }] }),
      ),
      1,
    );
  });

  it('ignores validation warnings', () => {
    assert.equal(
      computeStatusExitCode(base({ validation: { errors: [], warnings: ['advisory'] } })),
      0,
    );
  });
});

const noopConfig = {
  agents: {},
  tools: {},
  custom_tools: [],
  generate: {
    marker_start: '<!-- agentenv-managed-start -->',
    marker_end: '<!-- agentenv-managed-end -->',
  },
} as unknown as import('../config/schema.js').AgentenvConfig;

describe('gatherStatus', () => {
  it('returns a null-config report with exit 1 when no config exists', async () => {
    const report = await gatherStatus({ findConfigPath: () => undefined });
    assert.equal(report.config, null);
    assert.equal(report.exitCode, 1);
    assert.deepEqual(statusToJson(report).agents, []);
    const json = statusToJson(report);
    assert.ok(!('rtkEnabled' in json));
    assert.ok(!('tier0' in json));
    assert.ok(!('ghAuth' in json));
    assert.ok(!('integrationDetails' in json));
  });

  it('derives baseDir from where a project config was actually found, not resolveScopeDir(scope)', async () => {
    // findConfigPath now searches parent directories, so a project config
    // discovered from e.g. `repo/src/commands` no longer lives at cwd — the
    // real fix here is that baseDir must follow the config's own directory,
    // not a stubbed/assumed cwd.
    const report = await gatherStatus({
      findConfigPath: () => path.join('C:', 'repo', 'agentenv.toml'),
      loadConfig: () => noopConfig,
      resolveScopeDir: () => {
        throw new Error('resolveScopeDir should not be consulted for project scope');
      },
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => true,
      hasManagedMarker: () => true,
    });
    assert.equal(report.baseDir, path.join('C:', 'repo'));
  });

  it('reports a Claude Code settings.json without the rtk hook as drift, not configured', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => ({ ...noopConfig, rtk: { enabled: true } }),
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => ['claude_code'],
      isAgentInstalled: () => true,
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => true,
      fileContains: () => false,
      hasManagedMarker: () => true,
    });
    const agent = report.agents.find((a) => a.key === 'claude_code');
    assert.equal(agent?.configured, false);
    assert.equal(agent?.drift, true);
  });

  it('puts a load failure into validation.errors and keeps the path', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => {
        throw new Error('bad toml');
      },
      resolveScopeDir: () => '/tmp',
    });
    assert.equal(report.config, '/tmp/agentenv.toml');
    assert.deepEqual(report.validation.errors, ['bad toml']);
    assert.equal(report.exitCode, 1);
  });

  it('reports exit 0 for a drift-free config with no agents/tools/files', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => noopConfig,
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => true,
      hasManagedMarker: () => true,
    });
    assert.equal(report.exitCode, 0);
  });

  it('does not report a manual tool (no mise fallback) as drift', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => ({ ...noopConfig, tools: { tokei: true } }) as never,
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: true,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      getInstalledToolState: () => ({}),
      resolveBinary: () => null,
      shimExists: () => false,
      fileExists: () => true,
      hasManagedMarker: () => true,
    });
    assert.equal(report.tools[0]?.status, 'manual');
    assert.equal(report.tools[0]?.drift, false);
    assert.equal(report.exitCode, 0);
  });

  it('does not report an installed-but-stale-PATH tool as drift', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => ({ ...noopConfig, tools: { gh: true } }) as never,
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: true,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      getInstalledToolState: () => ({ gh: { installed: true, versions: ['3.0.0'] } }),
      resolveBinary: () => null,
      shimExists: () => false,
      fileExists: () => true,
      hasManagedMarker: () => true,
    });
    assert.equal(report.tools[0]?.status, 'needs-new-terminal');
    assert.equal(report.tools[0]?.drift, false);
    assert.equal(report.exitCode, 0);
  });

  it('reports a genuinely missing tool as drift', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => ({ ...noopConfig, tools: { gh: true } }) as never,
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: true,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      getInstalledToolState: () => ({}),
      resolveBinary: () => null,
      shimExists: () => false,
      fileExists: () => true,
      hasManagedMarker: () => true,
    });
    assert.equal(report.tools[0]?.status, 'missing');
    assert.equal(report.tools[0]?.drift, true);
    assert.equal(report.exitCode, 1);
  });

  it('does not report a missing rtk-owned file as agent drift when rtk rewriting is off', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () =>
        ({ ...noopConfig, agents: { cline: true }, rtk: { enabled: false } }) as never,
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => ['cline'],
      detectShell: () =>
        ({
          isWindows: true,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      isAgentInstalled: () => true,
      // Only the agent's own .clinerules is "missing" — generated files still
      // "exist" so this test isolates agent drift from generated-file drift.
      fileExists: (file: string) => !file.endsWith('.clinerules'),
      hasManagedMarker: () => true,
    });
    assert.equal(report.agents[0]?.installed, true);
    assert.equal(report.agents[0]?.configured, false);
    assert.equal(report.agents[0]?.drift, false);
    assert.equal(report.exitCode, 0);
  });

  it('does report the same missing file as agent drift when rtk rewriting is on', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () =>
        ({ ...noopConfig, agents: { cline: true }, rtk: { enabled: true } }) as never,
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => ['cline'],
      detectShell: () =>
        ({
          isWindows: true,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      isAgentInstalled: () => true,
      fileExists: () => false,
      hasManagedMarker: () => true,
    });
    assert.equal(report.agents[0]?.drift, true);
    assert.equal(report.exitCode, 1);
  });

  it('does not treat an unsupported integration state as drift', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () =>
        ({
          ...noopConfig,
          integrations: { superpowers: { enabled: true, scope: 'project' } },
        }) as never,
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => true,
      hasManagedMarker: () => true,
      superpowersStatus: async () => ({
        name: 'Superpowers',
        scope: 'project',
        agents: [{ agent: 'copilot', state: 'unsupported' }],
        changedFiles: [],
        nativeCommands: [],
        warnings: [],
        errors: [],
      }),
    });
    assert.equal(report.integrations[0]?.drift, false);
    assert.equal(report.exitCode, 0);
  });
});

describe('gatherStatus — Superpowers base dir', () => {
  it("checks a project integration in the config file's directory, not the cwd", async () => {
    const seen: string[] = [];
    await gatherStatus({
      findConfigPath: () => path.join('/repo', 'agentenv.toml'),
      loadConfig: () =>
        ({
          ...noopConfig,
          scope: 'project',
          integrations: { superpowers: { enabled: true, scope: 'project' } },
        }) as never,
      // What a run from /repo/src would resolve 'project' to.
      resolveScopeDir: () => path.join('/repo', 'src'),
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => true,
      hasManagedMarker: () => true,
      superpowersStatus: async (baseDir) => {
        seen.push(baseDir);
        return {
          name: 'Superpowers',
          scope: 'project',
          agents: [],
          changedFiles: [],
          nativeCommands: [],
          warnings: [],
          errors: [],
        };
      },
    });
    assert.deepEqual(seen, [path.join('/repo')]);
  });
});

describe('renderStatusShort', () => {
  const clean = (): StatusReport => ({
    ...base(),
    rtkEnabled: true,
    tier0: null,
    ghAuth: null,
    miseVersion: '2026.9.5',
    integrationDetails: [],
  });

  it('collapses a clean report to one line per area', () => {
    const out = renderStatusShort(clean());
    assert.match(out, /Config: \/tmp\/agentenv\.toml/);
    assert.match(out, /Tools: 0 configured/);
    assert.match(out, /Agents: 0 enabled/);
    assert.match(out, /Generated files: 0/);
  });

  it('counts drifted areas without per-item detail', () => {
    const out = renderStatusShort({
      ...clean(),
      tools: [
        {
          key: 'gh',
          binary: 'gh',
          tier: 3,
          found: false,
          status: 'missing',
          drift: true,
          pinned: null,
          installed: null,
        },
      ],
      generated: [{ label: 'AGENTS.md', exists: false, managed: false }],
    });
    assert.match(out, /Tools: 1 configured, 1 drifted/);
    assert.match(out, /Generated files: 1, 1 missing\/unmanaged/);
    assert.doesNotMatch(out, /gh/);
  });
});

describe('renderStatus agent lines', () => {
  const report = (agents: StatusReport['agents']): StatusReport => ({
    command: 'status',
    config: '/tmp/agentenv.toml',
    scope: 'project',
    baseDir: '/tmp',
    exitCode: 0,
    validation: { errors: [], warnings: [] },
    agents,
    tools: [],
    customTools: [],
    generated: [],
    integrations: [],
    rtkEnabled: true,
    tier0: null,
    ghAuth: null,
    miseVersion: '2026.9.5',
    integrationDetails: [],
  });

  it('aligns the configured column for installed yes/no', () => {
    const out = renderStatus(
      report([
        {
          key: 'claude_code',
          label: 'Claude Code',
          installed: true,
          configured: true,
          drift: false,
        },
        { key: 'codex_cli', label: 'Codex CLI', installed: false, configured: false, drift: false },
      ]),
    );
    const yesLine = out.split('\n').find((line) => line.includes('Claude Code'));
    const noLine = out.split('\n').find((line) => line.includes('Codex CLI'));
    assert.ok(yesLine && noLine);
    assert.ok(yesLine.includes('installed: yes '));
    // 'no' is padded to width 3 before the three-space separator, so the
    // `configured:` column starts at the same offset on both lines.
    assert.equal(
      yesLine.indexOf('configured:'),
      noLine.indexOf('configured:'),
      'configured column must align regardless of yes/no',
    );
  });
});

describe('gatherStatus — user-scope instruction files', () => {
  it("checks the per-agent files apply writes (e.g. Claude's own CLAUDE.md), not only the config dir copies", async () => {
    const home = path.join(os.tmpdir(), 'agentenv-status-home');
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    const savedClaude = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const checked: string[] = [];
      const report = await gatherStatus({
        findConfigPath: () => path.join(home, '.config', 'agentenv', 'agentenv.toml'),
        loadConfig: () =>
          ({ ...noopConfig, scope: 'user', agents: { claude_code: true } }) as never,
        resolveScopeDir: () => path.join(home, '.config', 'agentenv'),
        validateConfig: () => ({ errors: [], warnings: [] }),
        getEnabledAgents: () => ['claude_code'],
        detectShell: () =>
          ({
            isWindows: false,
            isPosixCompatible: true,
            currentShell: 'bash',
            missingUtilities: [],
          }) as never,
        isAgentInstalled: () => true,
        fileExists: (file) => {
          checked.push(file);
          return true;
        },
        hasManagedMarker: () => true,
      });

      const claudeFile = path.join(home, '.claude', 'CLAUDE.md');
      assert.ok(checked.includes(claudeFile), `expected ${claudeFile} among ${checked.join(', ')}`);
      assert.ok(
        report.generated.some(
          (entry) => entry.label.endsWith('CLAUDE.md') && entry.label.includes('.claude'),
        ),
      );
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (savedClaude !== undefined) process.env.CLAUDE_CONFIG_DIR = savedClaude;
    }
  });
});

describe('gatherStatus — fix commands on drift', () => {
  const run = (scope: 'project' | 'user', installed: boolean) =>
    gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () =>
        ({ ...noopConfig, scope, agents: { claude_code: true }, rtk: { enabled: true } }) as never,
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => ['claude_code'],
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      isAgentInstalled: () => installed,
      fileExists: () => false,
      hasManagedMarker: () => false,
    });

  it('tells a drifting entry which command fixes it, scope-aware', async () => {
    const project = await run('project', true);
    assert.equal(project.agents[0]?.drift, true);
    assert.equal(project.agents[0]?.fix, 'agentenv apply');
    assert.ok(project.generated.every((entry) => entry.fix === 'agentenv apply'));

    const user = await run('user', true);
    assert.equal(user.agents[0]?.fix, 'agentenv apply --scope user');
  });

  it('adds no fix to an entry that is not drifting', async () => {
    const report = await run('project', false);
    assert.equal(report.agents[0]?.drift, false);
    assert.equal('fix' in (report.agents[0] ?? {}), false);
  });
});

describe('gatherStatus — project-only rtk wiring in user scope', () => {
  const run = (scope: 'project' | 'user') =>
    gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () =>
        ({ ...noopConfig, scope, agents: { codex_cli: true }, rtk: { enabled: true } }) as never,
      resolveScopeDir: () => '/tmp',
      validateConfig: () => ({ errors: [], warnings: [] }),
      getEnabledAgents: () => ['codex_cli'],
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      isAgentInstalled: () => true,
      fileExists: () => false,
      hasManagedMarker: () => true,
    });

  it('is not drift in user scope: apply deliberately skips that wiring there', async () => {
    const report = await run('user');
    assert.equal(report.agents[0]?.configured, false);
    assert.equal(report.agents[0]?.drift, false);
  });

  it('is still drift in project scope', async () => {
    assert.equal((await run('project')).agents[0]?.drift, true);
  });
});

describe('gatherStatus — layered user config', () => {
  const own: AgentenvConfig = {
    scope: 'project',
    agents: {},
    tools: { bat: true },
    tool_versions: { bat: '1.0.0' },
    generate: { marker_start: '<!-- own -->', files: ['AGENTS.md'] },
  };
  const layered: AgentenvConfig = {
    ...own,
    tools: { bat: true, hadolint: true },
    tool_versions: { bat: '2.0.0' },
    generate: { marker_start: '<!-- user -->', files: ['AGENTS.md', 'CLAUDE.md'] },
  };
  const gather = () => {
    const markers: Array<string | undefined> = [];
    return gatherStatus({
      findConfigPath: () => path.join(os.tmpdir(), 'repo', 'agentenv.toml'),
      loadConfig: (_file, options) => (options?.layerUserConfig ? layered : own),
      getInstalledToolState: () => ({}),
      resolveBinary: () => null,
      shimExists: () => false,
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => true,
      hasManagedMarker: (_file, config) => {
        markers.push(config.generate?.marker_start);
        return true;
      },
    }).then((report) => ({ report, markers }));
  };

  it('points a tool only the user config enables at a user-scope apply', async () => {
    const { report } = await gather();
    const fix = (key: string) => report.tools.find((tool) => tool.key === key)?.fix;
    assert.equal(fix('bat'), 'agentenv apply');
    assert.equal(fix('hadolint'), 'agentenv apply --scope user');
  });

  it("checks committed files and pins against the project file's own settings", async () => {
    const { report, markers } = await gather();
    assert.deepEqual(
      report.generated.map((entry) => entry.label),
      ['mise.toml', 'AGENTS.md'],
    );
    assert.deepEqual(markers, ['<!-- own -->']);
    assert.equal(report.tools.find((tool) => tool.key === 'bat')?.pinned, '1.0.0');
  });
});

describe('gatherStatus — agents turned off under rtk.init', () => {
  it('does not count their missing rtk wiring as drift', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => ({ ...noopConfig, rtk: { enabled: true, init: { cline: false } } }),
      resolveScopeDir: () => '/tmp',
      getEnabledAgents: () => ['cline', 'codex_cli'],
      isAgentInstalled: () => true,
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => false,
      hasManagedMarker: () => true,
    });
    assert.deepEqual(
      report.agents.map((agent) => agent.drift),
      [false, true],
    );
  });
});

describe('gatherStatus — version pins', () => {
  const jq = async (pin: string, versions: string[]) => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => ({ ...noopConfig, tools: { jq: true }, tool_versions: { jq: pin } }),
      resolveScopeDir: () => '/tmp',
      getEnabledAgents: () => [],
      getInstalledToolState: () => ({ jq: { installed: true, versions } }),
      resolveBinary: () => '/shims/jq',
      shimExists: () => true,
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => true,
      hasManagedMarker: () => true,
    });
    return { tool: report.tools[0], text: renderStatus(report) };
  };

  it('accepts any version a partial pin resolves to', async () => {
    const { tool, text } = await jq('1.7', ['1.7.1', '1.8.0']);
    assert.equal(tool.drift, false);
    assert.equal(tool.installed, '1.7.1');
    assert.doesNotMatch(text, /drift: version/);
  });

  it('treats a "latest" pin as unpinned', async () => {
    const { tool } = await jq('latest', ['1.8.0']);
    assert.equal(tool.drift, false);
    assert.equal(tool.pinned, null);
  });

  it('still reports a version outside the pin', async () => {
    const { tool, text } = await jq('1.7', ['1.70.0']);
    assert.equal(tool.drift, true);
    assert.match(text, /drift: version 1\.7 configured, 1\.70\.0 installed/);
  });
});

describe('gatherStatus — custom tool paths', () => {
  it('expands ~ like the wizard does', async () => {
    const report = await gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => ({
        ...noopConfig,
        custom_tools: [
          {
            name: 'x',
            description: 'x',
            already_installed: true,
            path_windows: '~/bin/x',
            path_macos: '~/bin/x',
            path_linux: '~/bin/x',
          },
        ],
      }),
      resolveScopeDir: () => '/tmp',
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: (file) => !file.startsWith('~'),
      hasManagedMarker: () => true,
    });
    assert.equal(report.customTools[0].drift, false, report.customTools[0].status);
  });
});

describe('gatherStatus — whose wiring is it', () => {
  const configured = async (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-wiring-'));
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    try {
      const report = await gatherStatus({
        findConfigPath: () => path.join(dir, 'agentenv.toml'),
        loadConfig: () => ({ ...noopConfig, rtk: { enabled: true } }),
        getEnabledAgents: () => ['codex_cli', 'gemini_cli', 'cline'],
        isAgentInstalled: () => true,
        detectShell: () =>
          ({
            isWindows: false,
            isPosixCompatible: true,
            currentShell: 'bash',
            missingUtilities: [],
          }) as never,
      });
      return report.agents.filter((agent) => agent.configured).map((agent) => agent.key);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };

  it("does not take the user's own files for rtk's", async () => {
    const files = {
      'AGENTS.md': '# Mine\n',
      '.clinerules': 'Be nice.\n',
      '.gemini/GEMINI.md': '# Mine\n',
      '.gemini/settings.json': '{}',
    };
    assert.deepEqual(await configured(files), []);
  });

  it('tells Codex and Cline apart', async () => {
    const codex = { 'RTK.md': '# RTK\n', 'AGENTS.md': '@RTK.md\n' };
    const cline = { '.clinerules': '# RTK\nPrefix every shell command with `rtk`\n' };
    assert.deepEqual(await configured(codex), ['codex_cli']);
    assert.deepEqual(await configured(cline), ['cline']);
  });

  it("recognizes Gemini's rtk hook", async () => {
    const settings = '{"hooks":{"BeforeTool":[{"hooks":[{"command":"rtk-hook-gemini.sh"}]}]}}';
    assert.deepEqual(await configured({ '.gemini/settings.json': settings }), ['gemini_cli']);
  });
});

describe('renderStatus: invalid config', () => {
  const gather = (custom_tools: AgentenvConfig['custom_tools']) =>
    gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => ({ ...noopConfig, custom_tools }),
      resolveScopeDir: () => '/tmp',
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => true,
      hasManagedMarker: () => true,
    });

  it('prints each validation error, in the full and the short report', async () => {
    const report = await gather([{ name: '', description: 'x', mise_source: 'github:a/b' }]);
    const line = /^ {2}error: A custom tool entry is missing its "name"$/m;
    assert.match(renderStatus(report), line);
    assert.match(renderStatusShort(report), line);
  });
});

describe('renderStatus: generated files', () => {
  const gather = () =>
    gatherStatus({
      findConfigPath: () => '/tmp/agentenv.toml',
      loadConfig: () => noopConfig,
      resolveScopeDir: () => '/tmp',
      getEnabledAgents: () => [],
      detectShell: () =>
        ({
          isWindows: false,
          isPosixCompatible: true,
          currentShell: 'bash',
          missingUtilities: [],
        }) as never,
      fileExists: () => true,
      hasManagedMarker: () => false,
    });

  it('marks a file without its managed block as failed, in ASCII when asked', async () => {
    const report = await gather();
    const saved = process.env.AGENTENV_ASCII;
    process.env.AGENTENV_ASCII = '1';
    try {
      assert.match(renderStatus(report), /\[FAIL\] .*\(managed marker block missing\)/);
    } finally {
      if (saved === undefined) delete process.env.AGENTENV_ASCII;
      else process.env.AGENTENV_ASCII = saved;
    }
  });
});
