import { describe, it } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import type { checkbox, confirm, input, select } from '@inquirer/prompts';
import { runConfigWizard } from './wizard.js';
import type { WizardDeps } from './wizard.js';
import { DEFAULT_CONFIG } from '../config/schema.js';
import type { AgentenvConfig } from '../config/schema.js';

/**
 * A fake prompt harness keyed by each prompt's exact `message` text — every
 * scenario below answers exactly the messages that scenario's path through
 * the wizard actually asks; an unanswered message throws immediately,
 * turning "the wizard asked something this test didn't expect" into a loud
 * failure instead of a hang.
 */
function fakePrompts(answers: Record<string, unknown>): {
  deps: Pick<WizardDeps, 'checkbox' | 'confirm' | 'input' | 'select'>;
  calls: string[];
} {
  const calls: string[] = [];
  const lookup = (message: string): unknown => {
    calls.push(message);
    if (!(message in answers)) {
      throw new Error(`fakePrompts: no canned answer for "${message}"`);
    }
    return answers[message];
  };
  const asyncLookup = async (opts: { message: string }): Promise<unknown> => lookup(opts.message);
  return {
    deps: {
      checkbox: asyncLookup as unknown as typeof checkbox,
      confirm: asyncLookup as unknown as typeof confirm,
      input: asyncLookup as unknown as typeof input,
      select: asyncLookup as unknown as typeof select,
    },
    calls,
  };
}

const HAPPY_PATH_ANSWERS = {
  'Select agents:': ['claude_code'],
  'Select tools (Tiers 1-3):': ['ripgrep'],
  'Add a custom binary?': false,
  'Scope:': 'project',
  'Enable rtk command rewriting?': true,
  'Enable the optional Superpowers integration for Claude Code? (installs a third-party plugin via `claude plugin install`)': false,
  'Apply this configuration?': true,
};

function baseDeps(overrides: Partial<WizardDeps> = {}): WizardDeps {
  return {
    isTTY: () => true,
    isMiseInstalled: () => true,
    getMiseVersion: () => '3.2.1',
    loadConfig: () => ({ ...DEFAULT_CONFIG }),
    findConfigPath: () => undefined,
    detectInstalledAgents: () => [],
    saveAndApply: async () => {},
    ...overrides,
  };
}

async function withCapturedOutput<T>(
  fn: () => Promise<T> | T,
): Promise<{ result: T; logs: string[]; errors: string[] }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (message?: unknown) => logs.push(String(message));
  console.error = (message?: unknown) => errors.push(String(message));
  try {
    const result = await fn();
    return { result, logs, errors };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

describe('runConfigWizard — preflight gates', () => {
  it('exits 1 without prompting when stdin/stdout is not a TTY', async () => {
    const saved = process.exitCode;
    process.exitCode = undefined;
    const { calls, deps } = fakePrompts({});
    const { errors } = await withCapturedOutput(() =>
      runConfigWizard(baseDeps({ ...deps, isTTY: () => false })),
    );
    assert.equal(process.exitCode, 1);
    assert.ok(errors.some((line) => /Setup is interactive/.test(line)));
    assert.deepEqual(calls, []);
    process.exitCode = saved;
  });

  it('exits 1 without prompting when mise is not installed', async () => {
    const saved = process.exitCode;
    process.exitCode = undefined;
    const { calls, deps } = fakePrompts({});
    const { errors } = await withCapturedOutput(() =>
      runConfigWizard(baseDeps({ ...deps, isMiseInstalled: () => false })),
    );
    assert.equal(process.exitCode, 1);
    assert.ok(errors.some((line) => /agentenv requires mise/.test(line)));
    assert.deepEqual(calls, []);
    process.exitCode = saved;
  });

  it('exits 1 and reports the error when the existing config fails to parse', async () => {
    const saved = process.exitCode;
    process.exitCode = undefined;
    const { calls, deps } = fakePrompts({});
    const { errors } = await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({
          ...deps,
          loadConfig: () => {
            throw new Error('bad toml at line 3');
          },
        }),
      ),
    );
    assert.equal(process.exitCode, 1);
    assert.ok(errors.some((line) => line.includes('bad toml at line 3')));
    assert.deepEqual(calls, []);
    process.exitCode = saved;
  });
});

describe('runConfigWizard — happy path', () => {
  it('walks all 7 steps and calls saveAndApply with the assembled config', async () => {
    const { deps, calls } = fakePrompts(HAPPY_PATH_ANSWERS);
    let savedConfig: AgentenvConfig | undefined;
    let savedFile: string | undefined;
    await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({
          ...deps,
          saveAndApply: async (config, file) => {
            savedConfig = config;
            savedFile = file;
          },
        }),
      ),
    );

    assert.deepEqual(calls, Object.keys(HAPPY_PATH_ANSWERS));
    assert.ok(savedConfig);
    assert.equal(savedConfig?.agents?.claude_code, true);
    assert.equal(savedConfig?.tools?.ripgrep, true);
    assert.equal(savedConfig?.rtk?.enabled, true);
    assert.equal(savedConfig?.scope, 'project');
    // Declined this run and wasn't previously enabled, so it passes through
    // existing.integrations (DEFAULT_CONFIG's) untouched — still disabled.
    assert.equal(savedConfig?.integrations?.superpowers?.enabled, false);
    assert.match(savedFile ?? '', /agentenv\.toml$/);
  });

  it('does not call saveAndApply when the user declines the final confirmation', async () => {
    const { deps } = fakePrompts({ ...HAPPY_PATH_ANSWERS, 'Apply this configuration?': false });
    let saveAndApplyCalled = false;
    const { logs } = await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({
          ...deps,
          saveAndApply: async () => {
            saveAndApplyCalled = true;
          },
        }),
      ),
    );

    assert.equal(saveAndApplyCalled, false);
    assert.ok(logs.some((line) => line.includes('Cancelled')));
  });
});

describe('runConfigWizard — custom binaries', () => {
  it('adds an already-installed custom tool with blank paths (nothing "missing")', async () => {
    const { deps } = fakePrompts({
      ...HAPPY_PATH_ANSWERS,
      'Add a custom binary?': true,
      'Tool name (e.g. "my-tool"):': 'my-tool',
      'Description (optional):': 'a tool',
      'Already installed?': true,
      'Windows path (e.g. C:\\tools\\my-tool.exe):': '',
      'macOS path (e.g. /usr/local/bin/my-tool):': '',
      'Linux path (e.g. /usr/bin/my-tool):': '',
      'Add another custom binary?': false,
    });
    let savedConfig: AgentenvConfig | undefined;
    await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({ ...deps, saveAndApply: async (config) => void (savedConfig = config) }),
      ),
    );

    assert.deepEqual(savedConfig?.custom_tools, [
      {
        name: 'my-tool',
        description: 'a tool',
        already_installed: true,
        path_windows: '',
        path_macos: '',
        path_linux: '',
      },
    ]);
  });

  it('adds a not-yet-installed custom tool with a mise source', async () => {
    const { deps } = fakePrompts({
      ...HAPPY_PATH_ANSWERS,
      'Add a custom binary?': true,
      'Tool name (e.g. "my-tool"):': 'pymgr',
      'Description (optional):': '',
      'Already installed?': false,
      'mise source (e.g. github:owner/repo):': 'github:owner/pymgr',
      'Version (default: latest):': 'latest',
      'Add another custom binary?': false,
    });
    let savedConfig: AgentenvConfig | undefined;
    await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({ ...deps, saveAndApply: async (config) => void (savedConfig = config) }),
      ),
    );

    assert.deepEqual(savedConfig?.custom_tools, [
      {
        name: 'pymgr',
        description: '',
        already_installed: false,
        mise_source: 'github:owner/pymgr',
        version: 'latest',
      },
    ]);
  });
});

describe('runConfigWizard — Superpowers integration', () => {
  it('assembles the Superpowers config when enabled and confirmed', async () => {
    const { deps } = fakePrompts({
      ...HAPPY_PATH_ANSWERS,
      'Enable the optional Superpowers integration for Claude Code? (installs a third-party plugin via `claude plugin install`)': true,
      'Allow Superpowers to register its SessionStart hook for Claude Code?': true,
      'Allow the optional Superpowers visual companion to make external requests?': false,
      'Confirm enabling Superpowers with these settings?': true,
    });
    let savedConfig: AgentenvConfig | undefined;
    await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({ ...deps, saveAndApply: async (config) => void (savedConfig = config) }),
      ),
    );

    assert.deepEqual(savedConfig?.integrations?.superpowers, {
      enabled: true,
      source: 'github:obra/superpowers',
      scope: 'project',
      agents: ['claude_code'],
      allow_hooks: true,
      allow_external_requests: false,
    });
  });

  it('falls back to the existing integrations when the final Superpowers confirmation is declined', async () => {
    const existing: AgentenvConfig = {
      ...DEFAULT_CONFIG,
      integrations: { superpowers: { enabled: false, source: 'x', scope: 'project' } },
    };
    const { deps } = fakePrompts({
      ...HAPPY_PATH_ANSWERS,
      'Enable the optional Superpowers integration for Claude Code? (installs a third-party plugin via `claude plugin install`)': true,
      'Allow Superpowers to register its SessionStart hook for Claude Code?': false,
      'Allow the optional Superpowers visual companion to make external requests?': false,
      'Confirm enabling Superpowers with these settings?': false,
    });
    let savedConfig: AgentenvConfig | undefined;
    await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({
          ...deps,
          loadConfig: () => existing,
          saveAndApply: async (config) => void (savedConfig = config),
        }),
      ),
    );

    assert.deepEqual(savedConfig?.integrations, existing.integrations);
  });

  it('disables a currently-enabled Superpowers integration when declined this run', async () => {
    const existing: AgentenvConfig = {
      ...DEFAULT_CONFIG,
      integrations: {
        superpowers: {
          enabled: true,
          source: 'github:obra/superpowers',
          scope: 'project',
          agents: ['claude_code'],
        },
      },
    };
    const { deps } = fakePrompts(HAPPY_PATH_ANSWERS); // Superpowers prompt answered false.
    let savedConfig: AgentenvConfig | undefined;
    await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({
          ...deps,
          loadConfig: () => existing,
          saveAndApply: async (config) => void (savedConfig = config),
        }),
      ),
    );

    assert.equal(savedConfig?.integrations?.superpowers?.enabled, false);
  });
});

describe('runConfigWizard — scope prompt', () => {
  const runCapturingScopeDefault = async (
    overrides: Partial<WizardDeps>,
  ): Promise<{ scopeDefault: unknown; savedFile: string | undefined }> => {
    let scopeDefault: unknown;
    let savedFile: string | undefined;
    const { deps } = fakePrompts(HAPPY_PATH_ANSWERS);
    const select = (async (opts: { message: string; default?: unknown }) => {
      if (opts.message === 'Scope:') {
        scopeDefault = opts.default;
        return opts.default;
      }
      return (HAPPY_PATH_ANSWERS as Record<string, unknown>)[opts.message];
    }) as unknown as typeof import('@inquirer/prompts').select;
    await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({
          ...deps,
          select,
          saveAndApply: async (_config, file) => {
            savedFile = file;
          },
          ...overrides,
        }),
      ),
    );
    return { scopeDefault, savedFile };
  };

  it('preselects the scope given by `setup --scope`', async () => {
    const { scopeDefault } = await runCapturingScopeDefault({ scope: 'user' });
    assert.equal(scopeDefault, 'user');
  });

  it('defaults to project when there is no existing config and no flag', async () => {
    const { scopeDefault } = await runCapturingScopeDefault({});
    assert.equal(scopeDefault, 'project');
  });

  it('saves over the project config that was found, even in an ancestor directory', async () => {
    const found = path.join(os.tmpdir(), 'ancestor', 'agentenv.toml');
    const { savedFile } = await runCapturingScopeDefault({ findConfigPath: () => found });
    assert.equal(savedFile, found);
  });
});

describe('runConfigWizard — editing an existing config', () => {
  it('keeps custom binaries and tool_versions the wizard has no prompt for', async () => {
    const existing: AgentenvConfig = {
      ...DEFAULT_CONFIG,
      tool_versions: { jq: '1.7.1' },
      custom_tools: [{ name: 'my-tool', description: 'x', already_installed: true }],
    };
    let saved: AgentenvConfig | undefined;
    const { deps } = fakePrompts(HAPPY_PATH_ANSWERS);
    await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({
          ...deps,
          loadConfig: () => existing,
          findConfigPath: () => path.join(os.tmpdir(), 'agentenv-wizard-proj', 'agentenv.toml'),
          saveAndApply: async (config) => {
            saved = config;
          },
        }),
      ),
    );
    assert.deepEqual(saved?.tool_versions, { jq: '1.7.1' });
    assert.equal(saved?.custom_tools?.[0]?.name, 'my-tool');
  });

  it("edits the chosen scope's own file when it differs from the config that was found", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-wizard-scope-'));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = root;
    try {
      const userFile = path.join(root, 'agentenv', 'agentenv.toml');
      fs.mkdirSync(path.dirname(userFile), { recursive: true });
      fs.writeFileSync(userFile, '');
      const found = path.join(root, 'repo', 'agentenv.toml');
      const project: AgentenvConfig = {
        ...DEFAULT_CONFIG,
        tool_versions: { fd: '1.0' },
        custom_tools: [{ name: 'project-tool', description: 'x', mise_source: 'github:a/b' }],
      };
      const user: AgentenvConfig = {
        ...DEFAULT_CONFIG,
        scope: 'user',
        tools: { jq: true },
        tool_versions: { jq: '1.7.1' },
        custom_tools: [{ name: 'user-tool', description: 'x', mise_source: 'github:c/d' }],
      };
      let saved: { config: AgentenvConfig; file: string } | undefined;
      const { deps } = fakePrompts({ ...HAPPY_PATH_ANSWERS, 'Scope:': 'user' });
      const { logs } = await withCapturedOutput(() =>
        runConfigWizard(
          baseDeps({
            ...deps,
            findConfigPath: () => found,
            loadConfig: (file) => (file === userFile ? user : project),
            saveAndApply: async (config, file) => {
              saved = { config, file };
            },
          }),
        ),
      );

      assert.equal(saved?.file, userFile);
      assert.deepEqual(saved?.config.tool_versions, { jq: '1.7.1' });
      assert.deepEqual(
        saved?.config.custom_tools?.map((tool) => tool.name),
        ['user-tool'],
      );
      // The review compares with the file being replaced, where jq was enabled.
      assert.ok(logs.some((line) => /remove\s+tools\.jq/.test(line)));
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
    }
  });
});

describe('runConfigWizard — layered user config', () => {
  it('applies user-layer choices but does not save them into the project file', async () => {
    const own: AgentenvConfig = {
      ...DEFAULT_CONFIG,
      agents: { claude_code: true },
      tools: { ripgrep: true },
    };
    const layered: AgentenvConfig = {
      ...own,
      agents: { claude_code: true, copilot: true },
      tools: { ripgrep: true, hadolint: true, trivy: true },
      rtk: { ...own.rtk, enabled: false },
      integrations: { superpowers: { enabled: true } },
    };
    const { deps } = fakePrompts({
      ...HAPPY_PATH_ANSWERS,
      'Select agents:': ['claude_code', 'copilot'],
      // hadolint kept from the user layer, trivy turned off, jq turned on.
      'Select tools (Tiers 1-3):': ['ripgrep', 'hadolint', 'jq'],
      'Enable rtk command rewriting?': false,
      'Enable the optional Superpowers integration for Claude Code? (installs a third-party plugin via `claude plugin install`)': true,
      'Allow Superpowers to register its SessionStart hook for Claude Code?': false,
      'Allow the optional Superpowers visual companion to make external requests?': false,
      'Confirm enabling Superpowers with these settings?': false,
    });
    let applied: AgentenvConfig | undefined;
    let saved: AgentenvConfig | null | undefined;
    await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({
          ...deps,
          findConfigPath: () => path.join(os.tmpdir(), 'agentenv-wizard-layer', 'agentenv.toml'),
          loadConfig: (_file, options) => (options?.layerUserConfig ? layered : own),
          saveAndApply: async (config, _file, applyDeps) => {
            applied = config;
            saved = applyDeps?.persistConfig;
          },
        }),
      ),
    );

    assert.equal(applied?.tools?.hadolint, true);
    assert.equal(applied?.agents?.copilot, true);
    assert.equal(saved?.tools?.hadolint, undefined);
    assert.equal(saved?.agents?.copilot, undefined);
    assert.equal(saved?.rtk?.enabled, undefined);
    assert.equal(saved?.integrations, undefined);
    assert.equal(saved?.tools?.trivy, false);
    assert.equal(saved?.tools?.jq, true);
    assert.equal(saved?.tools?.ripgrep, true);
  });
});

describe('runConfigWizard: custom tool validation', () => {
  const NAME = 'Tool name (e.g. "my-tool"):';
  const SOURCE = 'mise source (e.g. github:owner/repo):';
  type Validate = (value: string) => string | boolean;

  const runWith = async (miseSource: string) => {
    const { deps } = fakePrompts({
      ...HAPPY_PATH_ANSWERS,
      'Add a custom binary?': true,
      'Already installed?': false,
      'Add another custom binary?': false,
    });
    const validators: Record<string, Validate | undefined> = {};
    const typed: Record<string, string> = { [NAME]: ' mine ', [SOURCE]: miseSource };
    const saves: AgentenvConfig[] = [];
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;
    const { errors } = await withCapturedOutput(() =>
      runConfigWizard(
        baseDeps({
          ...deps,
          loadConfig: () => ({
            ...DEFAULT_CONFIG,
            custom_tools: [{ name: 'taken', description: 'x', mise_source: 'github:a/b' }],
          }),
          input: (async (options: { message: string; validate?: Validate }) => {
            validators[options.message] = options.validate;
            return typed[options.message] ?? 'x';
          }) as unknown as typeof input,
          saveAndApply: async (config) => {
            saves.push(config);
          },
        }),
      ),
    );
    const exitCode = process.exitCode;
    process.exitCode = savedExitCode;
    return { validators, saves, errors, exitCode };
  };

  it('rejects an empty or duplicate name and an empty mise source at the prompt', async () => {
    const { validators, saves } = await runWith('github:me/mine');
    assert.notEqual(validators[NAME]?.('  ') ?? true, true);
    assert.notEqual(validators[NAME]?.('taken') ?? true, true);
    assert.equal(validators[NAME]?.('mine'), true);
    assert.notEqual(validators[SOURCE]?.(' ') ?? true, true);
    assert.equal(validators[SOURCE]?.('github:me/mine'), true);
    assert.ok(saves[0].custom_tools?.some((tool) => tool.name === 'mine'));
  });

  it('does not save a configuration the next command would reject', async () => {
    const { saves, errors, exitCode } = await runWith('');
    assert.equal(saves.length, 0);
    assert.equal(exitCode, 1);
    assert.match(errors.join('\n'), /custom tool "mine"/);
  });
});
