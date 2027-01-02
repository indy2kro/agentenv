import { printJson } from '../cli/json.js';
import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import {
  ClaudeCodeAdapter,
  CodexCliAdapter,
  CopilotAdapter,
  OpenCodeAdapter,
  GeminiCliAdapter,
  CursorAdapter,
  WindsurfAdapter,
  ClineAdapter,
  VibeAdapter,
} from '../adapters/index.js';
import type { AdapterConfig, BaseAdapter } from '../adapters/index.js';
import {
  getEnabledAgents,
  loadConfig,
  rtkEnabledFor,
  userGitBashPath,
  validateConfig,
} from '../config/schema.js';
import type { AgentKey } from '../config/schema.js';
import { parseScopeFlag, baseDirForConfig, resolveConfigPath } from '../config/scopes.js';
import type { ScopeValue } from '../config/scopes.js';
import type { AgentenvConfig } from '../config/schema.js';
import { SuperpowersAdapter, integrationResultLines } from '../integrations/index.js';
import type { SuperpowersAdapterDeps } from '../integrations/index.js';
import {
  generateAgentsMd,
  generateInstructionFiles,
  planMarkerUpdate,
  updateWithMarkers,
} from '../generate/agentsmd.js';
import type { GeneratedFile } from '../generate/agentsmd.js';
import {
  checkAgentShellConfiguration,
  detectShell,
  fixShellConfiguration,
} from '../shell/detector.js';
import { shellFixStatePath } from '../shell/shell-fix-state.js';
import type { RtkInitFn } from '../toolchain/rtk.js';
import { isUnsupportedRtkAgentError } from '../toolchain/rtk.js';
import {
  ensureDirOnWindowsUserPath,
  ensureGlobalShimsDir,
  eulaPreflightHint,
  shimsDir,
  generateMiseToml,
  isMiseInstalled,
  miseActivationHint,
  miseInstallInstructions,
  miseInstallOutcome,
  platformUnsupportedHint,
  prereqMessage,
  runMiseInstall,
  saveMiseToml,
  toolAvailabilityLine,
  trustMiseToml,
  verifyHintNeeded,
  verifySummaryLine,
  verifyToolAvailability,
  miseTomlPathFor,
  isUserMiseToml,
  removeLegacyUserMiseToml,
} from '../toolchain/mise.js';
import { AGENT_CONFIG_FILES } from './agent-files.js';
import { normalizeOutput } from '../utils/output.js';
import { colorizeLine, theme } from '../ui/theme.js';
import { renderLogo, setQuietEnabled } from '../ui/output.js';
import { printConfigPath, printMessages, printResult, reportValidation } from '../ui/report.js';
import type { TimelineEntry } from '../ui/report.js';
import { withSpinner } from '../ui/spinner.js';
import type { Spinner } from '../ui/spinner.js';

export interface ApplyResult {
  success: boolean;
  messages: string[];
  errors: string[];
  /** Wall-clock milliseconds the apply took, for the end-of-run timing line. */
  elapsedMs?: number;
  /** Messages and errors in the order the steps produced them (for human output). */
  timeline?: TimelineEntry[];
}

export interface ApplyJsonResult {
  success: boolean;
  configPath: string;
  baseDir: string;
  messages: string[];
  errors: string[];
  warnings: string[];
  elapsedMs?: number;
}

/** Shape `--json` prints for a completed (non-dry-run) apply. */
export function buildApplyJsonResult(
  result: ApplyResult,
  extra: { configPath: string; baseDir: string; warnings: string[] },
): ApplyJsonResult {
  return {
    success: result.success,
    configPath: extra.configPath,
    baseDir: extra.baseDir,
    messages: result.messages,
    errors: result.errors,
    warnings: extra.warnings,
    elapsedMs: result.elapsedMs,
  };
}

export interface DryRunFileStatus {
  path: string;
  status: 'create' | 'update' | 'unchanged' | 'error';
  message?: string;
}

export interface DryRunTier0Agent {
  agent: string;
  needsFix: boolean;
}

/** A file an agent's wiring will write, and whether it is outside the directory being applied. */
export interface DryRunAgentFile {
  agent: string;
  label: string;
  path: string;
  global: boolean;
}

export interface ApplyDryRunPlan {
  configPath: string;
  baseDir: string;
  misePlan: {
    miseTomlPath: string;
    enabledToolCount: number;
    status: 'create' | 'update' | 'unchanged';
    /** The existing mise.toml is hand-written; apply backs it up, then replaces it. */
    replacesUserFile: boolean;
  };
  generatedFiles: DryRunFileStatus[];
  agents: string[];
  /** The main file each wired agent will touch; empty when rtk is off (no agent is wired). */
  agentFiles: DryRunAgentFile[];
  rtkEnabled: boolean;
  integrations: string[];
  /** Per-agent Tier 0 shell-fix plan on Windows with Git Bash found; null everywhere else. */
  tier0: DryRunTier0Agent[] | null;
}

export interface ApplyDryRunJsonResult extends ApplyDryRunPlan {
  /** False when apply would fail on one of the files; `errors` says why. */
  success: boolean;
  errors: string[];
  dryRun: true;
}

/**
 * Compute what `apply` would actually change, without writing anything:
 * mise.toml's and each generated file's create/update/unchanged status (via
 * planMarkerUpdate(), the same decision the real write path uses, so they
 * can never disagree about what counts as a change) and, on Windows with
 * Git Bash found, the per-agent Tier 0 shell-fix plan.
 */
export function buildApplyDryRunPlan(
  config: AgentenvConfig,
  baseDir: string,
  configPath: string,
  files: GeneratedFile[],
  agents: string[],
  integrations: Array<{ getName(): string }>,
  fileConfig?: AgentenvConfig,
): ApplyDryRunPlan {
  // Committed outputs come from the file's own settings, as in applyConfiguration.
  const generated = fileConfig ?? config;
  const enabledToolCount = Object.values(generated.tools ?? {}).filter((on) => on === true).length;
  const miseTomlPath = miseTomlPathFor(config.scope, baseDir);
  const miseContent = generateMiseToml(generated, generated.custom_tools ?? []);
  const miseStatus: 'create' | 'update' | 'unchanged' = !fs.existsSync(miseTomlPath)
    ? 'create'
    : fs.readFileSync(miseTomlPath, 'utf-8') === miseContent
      ? 'unchanged'
      : 'update';

  const markerStart = generated.generate?.marker_start ?? '<!-- agentenv-managed-start -->';
  const markerEnd = generated.generate?.marker_end ?? '<!-- agentenv-managed-end -->';
  const generatedFiles: DryRunFileStatus[] = files.map((file) => {
    const plan = planMarkerUpdate(file.path, file.content, markerStart, markerEnd);
    return plan.status === 'error'
      ? { path: file.path, status: 'error' as const, message: plan.message }
      : { path: file.path, status: plan.status };
  });

  // Which agent files get written, so a project apply can't quietly change the
  // user's home directory: most agents are wired through global config.
  const agentFiles: DryRunAgentFile[] = [];
  if (config.rtk?.enabled === true) {
    for (const agent of agents) {
      const meta = AGENT_CONFIG_FILES[agent as AgentKey];
      if (!meta || (meta.projectOnly && config.scope === 'user')) continue;
      if (!rtkEnabledFor(config, agent as AgentKey)) continue;
      const file = meta.check(baseDir);
      const relative = path.relative(baseDir, file);
      agentFiles.push({
        agent,
        label: meta.label,
        path: file,
        global: relative.startsWith('..') || path.isAbsolute(relative),
      });
    }
  }

  let tier0: DryRunTier0Agent[] | null = null;
  if (process.platform === 'win32') {
    const shell = detectShell(undefined, userGitBashPath());
    if (shell.gitBashPath) {
      tier0 = agents.map((agent) => ({
        agent,
        needsFix: checkAgentShellConfiguration(agent as AgentKey).needsFix,
      }));
    }
  }

  return {
    configPath,
    baseDir,
    misePlan: {
      miseTomlPath,
      enabledToolCount,
      status: miseStatus,
      replacesUserFile: isUserMiseToml(miseTomlPath),
    },
    generatedFiles,
    agents,
    agentFiles,
    rtkEnabled: config.rtk?.enabled === true,
    integrations: integrations.map((integration) => integration.getName()),
    tier0,
  };
}

/** The independent parts of an apply, selectable with `--only`. */
export const APPLY_STEPS = ['files', 'tools', 'agents'] as const;
export type ApplyStep = (typeof APPLY_STEPS)[number];

/**
 * Parse `--only <steps>` (comma-separated). Absent when the flag is; an error
 * naming the valid steps for anything else, so a typo never silently runs
 * everything or nothing.
 */
export function parseOnly(value: string | undefined): { steps?: ApplyStep[]; error?: string } {
  if (value === undefined) return {};
  const requested = value
    .split(',')
    .map((step) => step.trim())
    .filter((step) => step !== '');
  const unknown = requested.filter((step) => !(APPLY_STEPS as readonly string[]).includes(step));
  if (requested.length === 0 || unknown.length > 0) {
    const got = requested.length === 0 ? '(nothing)' : unknown.join(', ');
    return {
      error: 'invalid --only ' + got + ' (expected one or more of: ' + APPLY_STEPS.join(', ') + ')',
    };
  }
  return { steps: [...new Set(requested)] as ApplyStep[] };
}

export interface ApplyOptions {
  /**
   * Skip ensuring/installing via mise. Used by tests and any caller that
   * only wants file generation (e.g. CI too fast, or a dry-run apply).
   */
  skipMiseInstall?: boolean;
  /**
   * Skip pushing the "Prerequisite: mise X" line. `setup` passes
   * this so the line is printed exactly once per run (its own prereq check
   * already printed it).
   */
  skipPrereqMessage?: boolean;
  /** Injectable `rtk init` runner (tests pass a stub). */
  rtkInit?: RtkInitFn;
  /**
   * Overrides config.tier0.mode for this run (e.g. the `--shell-fix` CLI
   * flag). Takes precedence over the config file when set.
   */
  tier0Mode?: 'auto' | 'always' | 'never';
  /** Add the mise shims dir to the Windows user PATH (`apply --fix-path`). */
  fixPath?: boolean;
  /**
   * Run only these parts (`apply --only`): `files` writes mise.toml and the
   * instruction files, `tools` declares and installs the tools, `agents` does
   * the shell fix, per-agent wiring and integrations. Everything when unset.
   */
  only?: ApplyStep[];
  /** Injectable Superpowers adapter dependencies (tests pass a claude stub). */
  superpowersDeps?: SuperpowersAdapterDeps;
  /**
   * The config file's own settings, without the user layer. The committed
   * outputs (mise.toml, AGENTS.md, CLAUDE.md) are generated from this so they
   * read the same for every teammate; only local actions (agent wiring) use
   * the layered `config`. Defaults to `config`.
   */
  fileConfig?: AgentenvConfig;
  /**
   * Optional hooks around the (slow, tens-of-seconds) mise install step, so
   * the CLI layer can show mise's own progress live instead of only seeing
   * it once applyConfiguration resolves. Left unset by every test, so
   * applyConfiguration stays presentation-free by default.
   */
  onMiseInstall?: {
    onStart?: () => void;
    onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
    onEnd?: () => void;
  };
}

/**
 * Whether the Tier 0 Windows shell fix should actually write files this run,
 * given its resolved mode and whether stdin is a TTY:
 *  - "auto" (the long-standing default): only with a TTY.
 *  - "always": always — this is what lets an AI agent (which never has a
 *    TTY) running `apply`/`setup --yes` still get the fix applied.
 *  - "never": never, even with a TTY.
 */
export function resolveTier0WriteFiles(mode: 'auto' | 'always' | 'never', isTTY: boolean): boolean {
  if (mode === 'always') return true;
  if (mode === 'never') return false;
  return isTTY;
}

/** The second line of the success box: claim only what this run did. */
export function applySuccessSummary(skipMiseInstall: boolean, only?: ApplyStep[]): string {
  const skipped = only ? APPLY_STEPS.filter((step) => !only.includes(step)) : [];
  const notInstalled = 'tools were not installed (--skip-mise-install)';
  if (only && skipped.length > 0) {
    const ran = `ran only: ${only.join(', ')} (skipped: ${skipped.join(', ')})`;
    return skipMiseInstall && only.includes('tools') ? `${ran}; ${notInstalled}` : ran;
  }
  return skipMiseInstall
    ? `files written; ${notInstalled}`
    : 'everything is configured and verified';
}

/**
 * Whether step 3 (mise install/verify) should run: only when mise.toml was
 * actually written (there'd be nothing to install otherwise) and
 * --skip-mise-install wasn't passed. Deliberately NOT gated on the
 * cumulative error count — a Tier 0 failure (step 1) is unrelated and must
 * not also skip installing every configured tool: gating this on
 * `errors.length === 0` meant one broken agent shell-fix write silently
 * skipped tool installation entirely.
 */
export function shouldRunMiseInstall(miseTomlWritten: boolean, skipMiseInstall: boolean): boolean {
  return miseTomlWritten && !skipMiseInstall;
}

function adaptersFor(
  config: AgentenvConfig,
  baseDir: string,
  options: ApplyOptions,
): BaseAdapter[] {
  const adapterConfig = (agent: AgentKey): AdapterConfig => ({
    enabled: true,
    baseDir,
    rtkEnabled: rtkEnabledFor(config, agent),
    scope: config.scope,
    rtkInit: options.rtkInit,
  });
  const adapters: BaseAdapter[] = [];
  if (config.agents?.claude_code)
    adapters.push(new ClaudeCodeAdapter(adapterConfig('claude_code')));
  if (config.agents?.codex_cli) adapters.push(new CodexCliAdapter(adapterConfig('codex_cli')));
  if (config.agents?.copilot) adapters.push(new CopilotAdapter(adapterConfig('copilot')));
  if (config.agents?.opencode) adapters.push(new OpenCodeAdapter(adapterConfig('opencode')));
  if (config.agents?.gemini_cli) adapters.push(new GeminiCliAdapter(adapterConfig('gemini_cli')));
  if (config.agents?.cursor) adapters.push(new CursorAdapter(adapterConfig('cursor')));
  if (config.agents?.windsurf) adapters.push(new WindsurfAdapter(adapterConfig('windsurf')));
  if (config.agents?.cline) adapters.push(new ClineAdapter(adapterConfig('cline')));
  if (config.agents?.vibe) adapters.push(new VibeAdapter(adapterConfig('vibe')));
  return adapters;
}

/** Integration adapters whose integration is enabled in the config (e.g. Superpowers). */
function enabledIntegrations(config: AgentenvConfig, options: ApplyOptions): SuperpowersAdapter[] {
  const adapters: SuperpowersAdapter[] = [];
  if (config.integrations?.superpowers?.enabled) {
    adapters.push(new SuperpowersAdapter(options.superpowersDeps));
  }
  return adapters;
}

/**
 * For user/global scope the instruction files are written into each enabled
 * agent's own user-level instruction file (e.g. ~/.claude/CLAUDE.md for
 * Claude Code) instead of only the baseDir copies, which no agent reads.
 * Returns the per-agent files for the scope; empty for project scope.
 */
export function userScopeInstructionFiles(
  config: AgentenvConfig,
  baseDir: string,
  options: ApplyOptions,
): GeneratedFile[] {
  if (config.scope !== 'user') return [];
  const content = generateAgentsMd(config);
  return adaptersFor(config, baseDir, options).map((adapter) => ({
    path: adapter.getUserInstructionFile(),
    content,
  }));
}

/** Apply a validated configuration and return structured results for the CLI. */
export async function applyConfiguration(
  config: AgentenvConfig,
  baseDir: string,
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  const startedAt = Date.now();
  const timeline: TimelineEntry[] = [];
  const track = (list: string[], kind: TimelineEntry['kind']): string[] => {
    const push = list.push.bind(list);
    list.push = (...items: string[]): number => {
      for (const text of items) timeline.push({ kind, text });
      return push(...items);
    };
    return list;
  };
  const messages = track([], 'message');
  const errors = track([], 'error');
  // What the committed files and tool installs are generated from.
  const generated = options.fileConfig ?? config;
  const runs = (step: ApplyStep): boolean =>
    options.only === undefined || options.only.includes(step);

  // Step 0 — self-diagnose the prerequisite before touching anything, so a
  // missing mise fails loudly with install instructions instead of half
  // configuring the project.
  if (!options.skipMiseInstall && runs('tools')) {
    if (!isMiseInstalled()) {
      errors.push('Prerequisite check failed: mise is not installed.');
      errors.push("agentenv uses mise to install and manage this project's tools.");
      errors.push(...miseInstallInstructions());
      return { success: false, messages, errors, elapsedMs: Date.now() - startedAt, timeline };
    }
    if (!options.skipPrereqMessage) {
      messages.push(prereqMessage());
    }
  }

  // Step 1 — Tier 0 shell compatibility fix.
  if (runs('agents') && config.tier0?.check_enabled !== false) {
    const enabledAgents = getEnabledAgents(config) as AgentKey[];
    const tier0Mode = options.tier0Mode ?? config.tier0?.mode ?? 'auto';
    const writeShellFixFiles = resolveTier0WriteFiles(tier0Mode, process.stdin.isTTY === true);
    try {
      const tier0 = fixShellConfiguration(
        baseDir,
        enabledAgents,
        writeShellFixFiles,
        undefined,
        userGitBashPath(),
      );
      (tier0.success ? messages : errors).push(`Tier 0: ${tier0.message}`);
      if (tier0.results) {
        for (const result of tier0.results) {
          messages.push(`  ${result.agent}: ${result.message}`);
        }
      }
    } catch (error) {
      errors.push(`Tier 0: failed — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Step 2 — mise.toml (declares the tools).
  const enabledToolCount = Object.values(generated.tools ?? {}).filter((on) => on === true).length;
  const misePath = miseTomlPathFor(config.scope, baseDir);
  let miseTomlWritten = false;
  // mise.toml is both a generated file and the declaration the install reads.
  if (runs('files') || runs('tools')) {
    try {
      const backup = saveMiseToml(
        generateMiseToml(generated, generated.custom_tools ?? []),
        misePath,
      );
      miseTomlWritten = true;
      if (backup) {
        messages.push(
          `Warning: ${misePath} was not generated by agentenv and has been replaced (original backed up to ${backup}). Keep your own tools and tasks in mise.local.toml, or add tools to agentenv.toml`,
        );
      }
      messages.push(`Tools: wrote ${misePath} (${enabledToolCount} enabled)`);
      if (config.scope === 'user') {
        const legacy = removeLegacyUserMiseToml(baseDir);
        if (legacy) messages.push(`Tools: removed superseded ${legacy}`);
      }
      const platformSkip = platformUnsupportedHint(generated);
      if (platformSkip) messages.push(platformSkip);
    } catch (error) {
      errors.push(
        `Unable to write ${misePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Step 3 — global shims config + trust + install + verify.
  if (runs('tools') && shouldRunMiseInstall(miseTomlWritten, options.skipMiseInstall === true)) {
    const shims = ensureGlobalShimsDir(shellFixStatePath());
    (shims.success ? messages : errors).push(shims.message);
    if (options.fixPath) {
      const fixed = ensureDirOnWindowsUserPath(shimsDir());
      (fixed.success ? messages : errors).push(fixed.message);
    }

    const trust = trustMiseToml(misePath, baseDir);
    (trust.success ? messages : errors).push(trust.message);

    const eulaAhead = eulaPreflightHint(generated);
    if (eulaAhead) messages.push(eulaAhead);

    options.onMiseInstall?.onStart?.();
    const install = await runMiseInstall(misePath, baseDir, options.onMiseInstall?.onOutput);
    options.onMiseInstall?.onEnd?.();
    if (install.success) {
      messages.push(miseInstallOutcome(install.stdout));
      if (install.eulaHint) messages.push(install.eulaHint);
    } else {
      const installDetail = normalizeOutput(install.stderr || install.stdout).trim();
      errors.push(
        `mise install failed${install.exitCode === null ? '' : ` (exit ${install.exitCode})`}: ${installDetail}${install.eulaHint ? ` ${install.eulaHint}` : ''}`,
      );
    }

    if (install.success) {
      const availability = verifyToolAvailability(generated, {
        cwd: baseDir,
        miseTomlPath: misePath,
      });
      const missing = availability.filter((tool) => tool.status === 'missing');
      messages.push(verifySummaryLine(availability));
      for (const tool of availability) messages.push(`  ${toolAvailabilityLine(tool)}`);
      if (verifyHintNeeded(availability)) messages.push(miseActivationHint());
      if (missing.length > 0) {
        errors.push(
          `Tool verification failed: ${missing.length} of ${availability.length} configured tools are not installed (mise install did not produce them)`,
        );
      }
    }
  }

  // Step 4 — instruction files for the agents.
  const markerStart = generated.generate?.marker_start ?? '<!-- agentenv-managed-start -->';
  const markerEnd = generated.generate?.marker_end ?? '<!-- agentenv-managed-end -->';
  const instructionFiles = runs('files')
    ? [
        ...generateInstructionFiles(generated, baseDir),
        ...userScopeInstructionFiles(config, baseDir, options),
      ]
    : [];
  for (const file of instructionFiles) {
    const update = updateWithMarkers(file.path, file.content, markerStart, markerEnd);
    (update.success ? messages : errors).push(update.message);
  }

  // Step 5 - per-agent wiring.
  for (const adapter of runs('agents') ? adaptersFor(config, baseDir, options) : []) {
    const result = await adapter.initialize();
    if (result.success) {
      messages.push(`${adapter.getName()}: ${result.message}`);
    } else if (
      adapter instanceof VibeAdapter &&
      isUnsupportedRtkAgentError(result.errors, 'vibe')
    ) {
      // Known upstream gap: the pinned rtk build's --agent enum doesn't
      // include "vibe" yet. Warn instead of failing the whole apply — this
      // one delegated agent just doesn't get rtk hooks configured.
      messages.push(
        `${adapter.getName()}: skipped — rtk does not yet support "vibe" as an --agent value; rtk delegation for Mistral Vibe is not configured until a newer rtk release adds it.`,
      );
    } else {
      errors.push(`${adapter.getName()}: ${result.errors.join('; ') || result.message}`);
    }
  }

  // Step 6 - optional upstream integrations (Superpowers).
  for (const adapter of runs('agents') ? enabledIntegrations(config, options) : []) {
    const result = await adapter.apply(baseDir, config.integrations?.superpowers);
    for (const line of integrationResultLines(result)) messages.push(`Superpowers: ${line}`);
    for (const error of result.errors) errors.push(`Superpowers: ${error}`);
  }

  return {
    success: errors.length === 0,
    messages,
    errors,
    elapsedMs: Date.now() - startedAt,
    timeline,
  };
}

export const applyCommand = new Command()
  .name('apply')
  .description('Non-interactive: read config and generate everything')
  .option('--skip-mise-install', 'skip mise install (files only; for CI/dry-run)')
  .option('--dry-run', 'show what would be written without changing anything')
  .option(
    '--shell-fix <mode>',
    'Tier 0 Windows shell fix: auto (default; only writes files with a TTY) | always (write even without a TTY — for an agent running apply) | never',
  )
  .option('--scope <scope>', 'config scope to apply: project|user (default: nearest config)')
  .option(
    '--only <steps>',
    'run only some parts: files (mise.toml + AGENTS.md/CLAUDE.md), tools (install), agents (wiring); comma-separated',
  )
  .option('--fix-path', 'Windows: add the mise shims directory to your user PATH (opt-in)')
  .option('--json', 'emit a machine-readable JSON document on stdout')
  .action(
    async (
      options: {
        skipMiseInstall?: boolean;
        dryRun?: boolean;
        shellFix?: string;
        scope?: ScopeValue;
        json?: boolean;
        fixPath?: boolean;
        only?: string;
      },
      command: Command,
    ) => {
      const startedAt = Date.now();
      const json = options.json === true;
      if (json) setQuietEnabled(true);
      renderLogo();
      const dryRun = options.dryRun === true;

      const scope = parseScopeFlag(options.scope);
      if (scope.error) {
        command.error(scope.error);
        return;
      }

      const only = parseOnly(options.only);
      if (only.error) {
        command.error(only.error);
        return;
      }

      let tier0Mode: 'auto' | 'always' | 'never' | undefined;
      if (options.shellFix !== undefined) {
        if (['auto', 'always', 'never'].includes(options.shellFix)) {
          tier0Mode = options.shellFix as 'auto' | 'always' | 'never';
        } else {
          command.error(
            `invalid --shell-fix "${options.shellFix}" (expected "auto", "always", or "never")`,
          );
          return;
        }
      }

      /** Emit a single-error JSON failure document (json mode's equivalent of a themed console.error). */
      const jsonFail = (error: string, configPath: string | null = null): void => {
        printJson({
          success: false,
          configPath,
          baseDir: null,
          messages: [],
          errors: [error],
          warnings: [],
        });
      };

      let config: AgentenvConfig;
      const resolved = resolveConfigPath(scope.scope);
      if (resolved.configPath === null) {
        if (json) jsonFail(resolved.error);
        else console.error(resolved.error);
        process.exitCode = 1;
        return;
      }
      const { configPath } = resolved;
      try {
        config = loadConfig(configPath, { layerUserConfig: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (json) jsonFail(message, configPath);
        else console.error(theme.fail(message));
        process.exitCode = 1;
        return;
      }
      if (!json) printConfigPath(configPath);

      const report = validateConfig(config);
      if (report.errors.length > 0) {
        if (json) {
          printJson({
            success: false,
            configPath,
            baseDir: null,
            messages: [],
            errors: report.errors,
            warnings: report.warnings,
          });
        } else {
          reportValidation(report, 'Configuration invalid — not applying.');
        }
        process.exitCode = 1;
        return;
      }
      if (!json) reportValidation(report, 'Configuration invalid — not applying.');

      const baseDir = baseDirForConfig(configPath, config.scope);
      // Committed files come from the project file alone (see ApplyOptions.fileConfig).
      const fileConfig = config.scope === 'project' ? loadConfig(configPath) : undefined;
      if (dryRun) {
        const files = [
          ...generateInstructionFiles(fileConfig ?? config, baseDir),
          ...userScopeInstructionFiles(config, baseDir, {}),
        ];
        const agents = [...getEnabledAgents(config)];
        const integrations = enabledIntegrations(config, {});
        const plan = buildApplyDryRunPlan(
          config,
          baseDir,
          configPath,
          files,
          agents,
          integrations,
          fileConfig,
        );

        const planErrors = plan.generatedFiles
          .filter((file) => file.status === 'error')
          .map((file) => file.message ?? `Cannot update ${file.path}`);
        if (planErrors.length > 0) process.exitCode = 1;

        if (json) {
          const payload: ApplyDryRunJsonResult = {
            success: planErrors.length === 0,
            dryRun: true,
            errors: planErrors,
            ...plan,
          };
          printJson(payload);
          return;
        }

        console.log(
          `  Tools:          ${plan.misePlan.enabledToolCount} enabled -> ${plan.misePlan.miseTomlPath} [${plan.misePlan.status}]`,
        );
        if (plan.misePlan.replacesUserFile) {
          console.log(
            '    Warning: this file was not generated by agentenv; apply backs it up, then replaces all of it',
          );
        }
        console.log('  Generated files:');
        if (plan.generatedFiles.length === 0) {
          console.log('    (none)');
        } else {
          for (const file of plan.generatedFiles) {
            console.log(
              `    ${file.path} [${file.status}]${file.message ? ` — ${file.message}` : ''}`,
            );
          }
        }
        console.log(
          `  Agents:         ${agents.join(', ') || '(none)'}${config.rtk?.enabled === true ? ' (rtk rewriting on)' : ''}`,
        );
        for (const entry of plan.agentFiles) {
          console.log(
            `    ${entry.label}: ${entry.path}${entry.global ? '  (outside this directory)' : ''}`,
          );
        }
        const outside = plan.agentFiles.filter((entry) => entry.global);
        if (outside.length > 0 && config.scope !== 'user') {
          console.log(
            `  Note: ${outside.length} agent(s) are wired through files outside this project (your home directory); \`apply\` will change them.`,
          );
        }
        console.log(
          `  Integrations:   ${integrations.length > 0 ? integrations.map((i) => i.getName()).join(', ') : '(none)'}`,
        );
        if (plan.tier0) {
          console.log('  Tier 0 (Windows shell fix):');
          for (const entry of plan.tier0) {
            console.log(
              `    ${entry.agent}: ${entry.needsFix ? 'needs fix' : 'already configured'}`,
            );
          }
        }
        if (planErrors.length > 0) {
          printResult(
            'fail',
            'Dry run complete: apply would fail',
            'fix the files marked [error] above; no changes were made',
            Date.now() - startedAt,
          );
          return;
        }
        printResult('ok', 'Dry run complete', 'no changes were made', Date.now() - startedAt);
        return;
      }

      const result = await withSpinner('Applying configuration...', (spinner: Spinner) =>
        applyConfiguration(config, baseDir, {
          skipMiseInstall: options.skipMiseInstall === true,
          fileConfig,
          tier0Mode,
          only: only.steps,
          fixPath: options.fixPath === true,
          // Streamed mise install progress is human-only chrome — it would
          // otherwise interleave raw text into the JSON document.
          onMiseInstall: json
            ? undefined
            : {
                onStart: () => {
                  spinner.stop();
                  console.log(colorizeLine('Installing tools via mise...'));
                },
                onOutput: (chunk) => process.stdout.write(chunk),
                onEnd: () => spinner.start(),
              },
        }),
      );

      if (json) {
        printJson(buildApplyJsonResult(result, { configPath, baseDir, warnings: report.warnings }));
        if (!result.success) process.exitCode = 1;
        return;
      }

      printMessages(result.messages, result.errors, result.timeline);
      if (!result.success) {
        process.exitCode = 1;
        printResult(
          'fail',
          'Apply failed',
          'fix the errors above and re-run `agentenv apply`',
          result.elapsedMs,
        );
        return;
      }
      printResult(
        'ok',
        'Apply complete!',
        applySuccessSummary(options.skipMiseInstall === true, only.steps),
        result.elapsedMs,
      );
    },
  );
