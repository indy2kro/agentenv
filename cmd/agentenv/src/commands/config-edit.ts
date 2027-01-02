/**
 * `agentenv add` / `agentenv remove` — non-interactive config edits.
 * Flips tool/agent booleans in agentenv.toml and (by default) re-applies,
 * so an AI agent can say "enable jq here" without the TTY-only wizard or
 * hand-editing TOML.
 */
import { printJson } from '../cli/json.js';
import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import {
  AGENT_KEYS,
  TOOL_KEYS,
  loadConfig,
  saveConfig,
  validateConfig,
  type AgentenvConfig,
} from '../config/schema.js';
import { setTomlValues } from '../config/toml-edit.js';
import { parseScopeFlag, resolveConfigPath } from '../config/scopes.js';
import type { ScopeValue } from '../config/scopes.js';
import { applyConfiguration, buildApplyJsonResult } from './apply.js';
import { saveAndApply } from './setup.js';
import { renderLogo, setQuietEnabled } from '../ui/output.js';
import { theme } from '../ui/theme.js';
import { writeFileWithVerify } from '../utils/fs-retry.js';
import { printConfigPath, printResult, reportValidation } from '../ui/report.js';

export type ConfigEditKind = 'tool' | 'agent';

/** Classify `name` as a tool or agent config key, or undefined if it's neither. */
export function classifyConfigKey(name: string): ConfigEditKind | undefined {
  if ((AGENT_KEYS as readonly string[]).includes(name)) return 'agent';
  if ((TOOL_KEYS as readonly string[]).includes(name)) return 'tool';
  return undefined;
}

export interface ConfigEditToggle {
  kind: ConfigEditKind;
  key: string;
  from: boolean;
  to: boolean;
}

/** A `tool@version` pin written to `[tool_versions]`. */
export interface ConfigEditPin {
  kind: 'pin';
  key: string;
  from: string | null;
  to: string;
}

export type ConfigEditChange = ConfigEditToggle | ConfigEditPin;

export interface ConfigEditPlan {
  changes: ConfigEditChange[];
  unknown: string[];
}

/**
 * Plan the tool/agent boolean flips `add`/`remove` would make, without
 * mutating `config`. An item already at the target value produces no
 * change — `add jq` on an already-enabled jq is a silent no-op, not an
 * error, matching `uninstall`'s "already gone" treatment of a live target.
 */
export function planConfigEdit(
  config: AgentenvConfig,
  items: string[],
  enable: boolean,
): ConfigEditPlan {
  const changes: ConfigEditChange[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    // `tool@version` enables the tool (if needed) and pins it; only `add`, only tools.
    const at = item.indexOf('@');
    const name = at < 0 ? item : item.slice(0, at);
    const version = at < 0 ? undefined : item.slice(at + 1).trim();
    const kind = classifyConfigKey(name);
    if (!kind || (version !== undefined && (!enable || kind !== 'tool' || version === ''))) {
      unknown.push(item);
      continue;
    }
    if (version !== undefined) {
      const pinned = config.tool_versions?.[name] ?? null;
      const enabled = (config.tools as Record<string, boolean> | undefined)?.[name] ?? false;
      if (!enabled) changes.push({ kind: 'tool', key: name, from: false, to: true });
      if (pinned !== version) changes.push({ kind: 'pin', key: name, from: pinned, to: version });
      continue;
    }
    const current =
      kind === 'agent'
        ? ((config.agents as Record<string, boolean> | undefined)?.[name] ?? false)
        : ((config.tools as Record<string, boolean> | undefined)?.[name] ?? false);
    if (current === enable) continue;
    changes.push({ kind, key: name, from: current, to: enable });
  }
  return { changes, unknown };
}

/** Apply a plan's changes to a shallow copy of `config`; never mutates the input. */
export function applyConfigEdit(config: AgentenvConfig, plan: ConfigEditPlan): AgentenvConfig {
  const next: AgentenvConfig = {
    ...config,
    agents: { ...config.agents },
    tools: { ...config.tools },
  };
  for (const change of plan.changes) {
    if (change.kind === 'pin') {
      next.tool_versions = { ...next.tool_versions, [change.key]: change.to };
      continue;
    }
    const bucket = (change.kind === 'agent' ? next.agents : next.tools) as Record<string, boolean>;
    bucket[change.key] = change.to;
  }
  return next;
}

/**
 * Write a plan to the config file by editing only the keys it changes: a full
 * save would drop the user's comments and spell out every default, and those
 * defaults would then override the user-level config. Falls back to that full
 * save of `next` when the file can't be edited in place.
 */
function saveConfigEdit(next: AgentenvConfig, configPath: string, plan: ConfigEditPlan): boolean {
  const table = { agent: 'agents', tool: 'tools', pin: 'tool_versions' } as const;
  const edited = setTomlValues(
    fs.readFileSync(configPath, 'utf-8'),
    plan.changes.map((change) => ({
      table: table[change.kind],
      key: change.key,
      value: change.to,
    })),
  );
  if (edited === null) return saveConfig(next, configPath);
  const result = writeFileWithVerify(configPath, edited);
  if (!result.success) throw new Error(`Failed to save config: ${result.message}`);
  return true;
}

function changeLine(change: ConfigEditChange): string {
  if (change.kind === 'pin')
    return `  pin ${change.key}: ${change.from ?? 'unpinned'} -> ${change.to}`;
  return `  ${change.kind} ${change.key}: ${change.from} -> ${change.to}`;
}

/** `remove <agent>` only edits the config, so say what it leaves behind and how to remove that. */
function leftoverWiringNote(
  plan: ConfigEditPlan,
  scope: ScopeValue | undefined,
): string | undefined {
  const agents = plan.changes
    .filter((change) => change.kind === 'agent' && !change.to)
    .map((change) => change.key)
    .join(',');
  if (agents === '') return undefined;
  const command = `agentenv uninstall --unwire-agents ${agents}${scope ? ` --scope ${scope}` : ''}`;
  return `Hooks and instructions already set up for ${agents} stay in place. To remove them, run \`${command}\`.`;
}

interface ConfigEditOptions {
  scope?: ScopeValue;
  dryRun?: boolean;
  json?: boolean;
  /** commander's --no-apply sets this to false; default true. */
  apply?: boolean;
  skipMiseInstall?: boolean;
  command?: Command;
}

async function doConfigEdit(
  items: string[],
  enable: boolean,
  options: ConfigEditOptions,
): Promise<void> {
  const startedAt = Date.now();
  const json = options.json === true;
  if (json) setQuietEnabled(true);
  renderLogo();
  const verb = enable ? 'add' : 'remove';

  const fail = (message: string, exitCode: 1 | 2 = 1): void => {
    if (json) printJson({ success: false, message });
    else console.error(message);
    process.exitCode = exitCode;
  };
  const usageError = (message: string): void => {
    if (options.command && !json) options.command.error(message);
    else fail(message, 2);
  };

  const resolved = resolveConfigPath(options.scope);
  if (resolved.configPath === null) {
    fail(resolved.error);
    return;
  }
  const { configPath } = resolved;
  if (!json) printConfigPath(configPath);

  let config: AgentenvConfig;
  try {
    config = loadConfig(configPath, { layerUserConfig: true });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    return;
  }
  const report = validateConfig(config);
  if (report.errors.length > 0) {
    if (json) printJson({ success: false, message: report.errors.join('; ') });
    else reportValidation(report, 'Configuration invalid — not editing.');
    process.exitCode = 1;
    return;
  }
  if (!json) reportValidation(report, 'Configuration invalid — not editing.');

  // Plan against the file's own settings: a tool the user config already
  // enables must still be declarable in (or removable from) this file.
  const fileConfig = loadConfig(configPath);
  const plan = planConfigEdit(fileConfig, items, enable);
  if (plan.unknown.length > 0) {
    usageError(
      `Unknown tool/agent key(s) to ${verb}: ${plan.unknown.join(', ')}. Valid keys: ${[...AGENT_KEYS, ...TOOL_KEYS].join(', ')}`,
    );
    return;
  }

  if (plan.changes.length === 0) {
    if (json) {
      printJson({
        success: true,
        message: 'Nothing to change.',
        configPath,
        warnings: report.warnings,
      });
    } else printResult('warn', 'Nothing to change.');
    return;
  }

  const note = leftoverWiringNote(plan, options.scope);
  if (note) report.warnings.push(note);
  const printNote = (): void => {
    if (note) console.log(theme.warn(note));
  };

  if (options.dryRun) {
    if (json) {
      printJson({
        success: true,
        message: 'no changes were made',
        configPath,
        dryRun: true,
        changes: plan.changes,
        warnings: report.warnings,
      });
    } else {
      console.log(plan.changes.map(changeLine).join('\n'));
      printNote();
      printResult('warn', 'Dry run complete', 'no changes were made', Date.now() - startedAt);
    }
    return;
  }

  const nextConfig = applyConfigEdit(config, plan);
  // `config` is the user-layered view used for planning and applying; only
  // the file's own (unlayered) settings plus this edit may be written back,
  // so user-level preferences are never baked into the project agentenv.toml.
  const persisted = applyConfigEdit(fileConfig, plan);

  if (options.apply === false) {
    saveConfigEdit(persisted, configPath, plan);
    const message = `Updated ${plan.changes.length} setting(s)`;
    if (json) {
      printJson({
        success: true,
        message,
        configPath,
        changes: plan.changes,
        applied: false,
        warnings: report.warnings,
      });
    } else {
      console.log(plan.changes.map(changeLine).join('\n'));
      printNote();
      printResult(
        'ok',
        message,
        'Run `agentenv apply` to apply the change.',
        Date.now() - startedAt,
      );
    }
    return;
  }

  if (json) {
    saveConfigEdit(persisted, configPath, plan);
    const baseDir = path.dirname(configPath);
    const result = await applyConfiguration(nextConfig, baseDir, {
      skipMiseInstall: options.skipMiseInstall,
      skipPrereqMessage: true,
      fileConfig: persisted.scope === 'project' ? persisted : undefined,
    });
    const applyJson = buildApplyJsonResult(result, {
      configPath,
      baseDir,
      warnings: report.warnings,
    });
    printJson({ ...applyJson, changes: plan.changes });
    if (!result.success) process.exitCode = 1;
    return;
  }

  console.log(plan.changes.map(changeLine).join('\n'));
  await saveAndApply(nextConfig, configPath, {
    persistConfig: persisted,
    saveConfig: (next, file) => saveConfigEdit(next, file, plan),
    startedAt,
    successMessage: `Updated ${plan.changes.length} setting(s) and applied`,
    skipMiseInstall: options.skipMiseInstall,
  });
  printNote();
}

function registerConfigEditFlags(command: Command): Command {
  return command
    .option('--scope <scope>', 'config scope to use: project|user (default: nearest config)')
    .option('--dry-run', 'print what would change without saving or applying')
    .option('--json', 'emit a machine-readable JSON document on stdout')
    .option('--no-apply', 'save the config change without running apply')
    .option('--skip-mise-install', 'when applying, generate files only — no `mise install`');
}

export const addCommand = registerConfigEditFlags(
  new Command()
    .name('add')
    .description('Enable tool(s)/agent(s) in agentenv.toml, then apply (unless --no-apply)')
    .argument(
      '<items...>',
      'tool or agent config keys to enable (e.g. ripgrep, claude_code); tool@version also pins it (e.g. jq@1.7.1)',
    ),
).action((items: string[], options: ConfigEditOptions, command: Command) => {
  const scope = parseScopeFlag(options.scope);
  if (scope.error) {
    command.error(scope.error);
    return;
  }
  return doConfigEdit(items, true, { ...options, scope: scope.scope, command });
});

export const removeCommand = registerConfigEditFlags(
  new Command()
    .name('remove')
    .description('Disable tool(s)/agent(s) in agentenv.toml, then apply (unless --no-apply)')
    .argument('<items...>', 'tool or agent config keys to disable (e.g. ripgrep, claude_code)'),
).action((items: string[], options: ConfigEditOptions, command: Command) => {
  const scope = parseScopeFlag(options.scope);
  if (scope.error) {
    command.error(scope.error);
    return;
  }
  return doConfigEdit(items, false, { ...options, scope: scope.scope, command });
});
