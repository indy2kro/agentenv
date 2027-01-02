/**
 * Agentenv Configuration Schema
 * Defines the structure and validation for agentenv.toml
 */

import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import toml from 'toml';
import { writeFileWithVerify } from '../utils/fs-retry.js';
import { findConfigPath, userConfigDir } from './scopes.js';

export interface CustomTool {
  name: string;
  description: string;
  already_installed?: boolean;
  path_windows?: string;
  path_macos?: string;
  path_linux?: string;
  mise_source?: string;
  /** The version for the OS agentenv runs on. */
  version?: string;
  /** The per-OS `version` table `version` was picked from, kept so a save writes it back whole. */
  version_by_os?: Record<string, string>;
}

export interface RtkConfig {
  enabled?: boolean;
  init?: {
    claude_code?: boolean;
    codex_cli?: boolean;
    copilot?: boolean;
    opencode?: boolean;
    gemini_cli?: boolean;
    cursor?: boolean;
    windsurf?: boolean;
    cline?: boolean;
    vibe?: boolean;
  };
}

export interface Tier0Config {
  check_enabled?: boolean;
  git_bash_path?: string;
  /**
   * Whether the Tier 0 Windows shell fix actually writes files, or only
   * checks and reports:
   *  - "auto" (default): write when stdin is a TTY, otherwise just report
   *    (the long-standing behavior).
   *  - "always": write every time, TTY or not — needed for an AI agent
   *    running `agentenv apply`/`setup --yes`, which never has a TTY but is
   *    exactly who Tier 0 exists for.
   *  - "never": never write; always just report, even with a TTY.
   */
  mode?: 'auto' | 'always' | 'never';
}

export interface GenerateConfig {
  marker_start?: string;
  marker_end?: string;
  files?: string[];
}

export interface AdvancedConfig {
  default_mode?: string;
  show_diff_preview?: boolean;
}

export interface IntegrationConfig {
  enabled?: boolean;
  source?: string;
  scope?: 'project' | 'user';
  agents?: string[];
  allow_hooks?: boolean;
  allow_external_requests?: boolean;
}

export interface IntegrationsConfig {
  superpowers?: IntegrationConfig;
}

export interface AgentenvConfig {
  scope?: 'project' | 'user';
  agents?: {
    claude_code?: boolean;
    codex_cli?: boolean;
    copilot?: boolean;
    opencode?: boolean;
    gemini_cli?: boolean;
    cursor?: boolean;
    windsurf?: boolean;
    cline?: boolean;
    vibe?: boolean;
  };
  tools?: {
    ripgrep?: boolean;
    fd?: boolean;
    jq?: boolean;
    rtk?: boolean;
    ast_grep?: boolean;
    git_delta?: boolean;
    gh?: boolean;
    difftastic?: boolean;
    yq?: boolean;
    bat?: boolean;
    eza?: boolean;
    miller?: boolean;
    tokei?: boolean;
    hyperfine?: boolean;
    fzf?: boolean;
    just?: boolean;
    watchexec?: boolean;
    direnv?: boolean;
    // New tier-3 tools
    ripgrep_all?: boolean;
    zoxide?: boolean;
    shellcheck?: boolean;
    uv?: boolean;
    xh?: boolean;
    actionlint?: boolean;
    gitleaks?: boolean;
    gum?: boolean;
    glow?: boolean;
    jless?: boolean;
    sd?: boolean;
    tealdeer?: boolean;
    duckdb?: boolean;
    qsv?: boolean;
    taplo?: boolean;
    hadolint?: boolean;
    trivy?: boolean;
  };
  custom_tools?: CustomTool[];
  /**
   * Optional per-tool version pins, e.g. `jq = "1.7.1"`. A pinned tool is
   * installed at exactly that version and is excluded from `agentenv update`.
   * Unpinned tools resolve to `latest`.
   */
  tool_versions?: Record<string, string>;
  rtk?: RtkConfig;
  tier0?: Tier0Config;
  generate?: GenerateConfig;
  advanced?: AdvancedConfig;
  integrations?: IntegrationsConfig;
}

// Default configuration values
export const DEFAULT_CONFIG: AgentenvConfig = {
  scope: 'project',
  agents: {
    claude_code: true,
    codex_cli: true,
    copilot: false,
    opencode: false,
    gemini_cli: false,
    cursor: false,
    windsurf: false,
    cline: false,
    vibe: false,
  },
  tools: {
    // Tier 1 - always enabled by default
    ripgrep: true,
    fd: true,
    jq: true,
    rtk: true,
    // Tier 2 - enabled by default
    ast_grep: true,
    git_delta: true,
    gh: true,
    difftastic: true,
    // Tier 3 - disabled by default
    yq: false,
    bat: false,
    eza: false,
    miller: false,
    tokei: false,
    hyperfine: false,
    fzf: false,
    just: false,
    watchexec: false,
    direnv: false,
    // New tier-3 tools (default: disabled)
    ripgrep_all: false,
    zoxide: false,
    shellcheck: false,
    uv: false,
    xh: false,
    actionlint: false,
    gitleaks: false,
    gum: false,
    glow: false,
    jless: false,
    sd: false,
    tealdeer: false,
    duckdb: false,
    qsv: false,
    taplo: false,
    hadolint: false,
    trivy: false,
  },
  rtk: {
    enabled: true,
    init: {
      claude_code: true,
      codex_cli: true,
      copilot: true,
      opencode: true,
      gemini_cli: true,
      cursor: true,
      windsurf: true,
      cline: true,
      vibe: true,
    },
  },
  tier0: {
    check_enabled: true,
  },
  generate: {
    marker_start: '<!-- agentenv-managed-start -->',
    marker_end: '<!-- agentenv-managed-end -->',
    files: ['AGENTS.md', 'CLAUDE.md'],
  },
  integrations: {
    superpowers: {
      enabled: false,
      source: 'github:obra/superpowers',
      agents: ['claude_code', 'codex_cli', 'copilot', 'opencode'],
      allow_hooks: false,
      allow_external_requests: false,
    },
  },
};

// Known agent keys for validation
export const AGENT_KEYS = [
  'claude_code',
  'codex_cli',
  'copilot',
  'opencode',
  'gemini_cli',
  'cursor',
  'windsurf',
  'cline',
  'vibe',
] as const;
export type AgentKey = (typeof AGENT_KEYS)[number];

// Known integration keys for validation
export const INTEGRATION_KEYS = ['superpowers'] as const;
export type IntegrationKey = (typeof INTEGRATION_KEYS)[number];

// Known tool keys for validation
export const TOOL_KEYS: Array<keyof NonNullable<AgentenvConfig['tools']>> = [
  'ripgrep',
  'fd',
  'jq',
  'rtk',
  'ast_grep',
  'git_delta',
  'gh',
  'difftastic',
  'yq',
  'bat',
  'eza',
  'miller',
  'tokei',
  'hyperfine',
  'fzf',
  'just',
  'watchexec',
  'direnv',
  'ripgrep_all',
  'zoxide',
  'shellcheck',
  'uv',
  'xh',
  'actionlint',
  'gitleaks',
  'gum',
  'glow',
  'jless',
  'sd',
  'tealdeer',
  'duckdb',
  'qsv',
  'taplo',
  'hadolint',
  'trivy',
];

// Tool tiers for categorization
export const TOOL_TIERS: Record<string, number> = {
  // Tier 1 - essential
  ripgrep: 1,
  fd: 1,
  jq: 1,
  rtk: 1,
  // Tier 2 - AI-coding value-add
  ast_grep: 2,
  git_delta: 2,
  gh: 2,
  difftastic: 2,
  // Tier 3 - power-user
  yq: 3,
  bat: 3,
  eza: 3,
  miller: 3,
  tokei: 3,
  hyperfine: 3,
  fzf: 3,
  just: 3,
  watchexec: 3,
  direnv: 3,
  // Tier 3 - new additions
  ripgrep_all: 3,
  zoxide: 3,
  shellcheck: 3,
  uv: 3,
  xh: 3,
  actionlint: 3,
  gitleaks: 3,
  gum: 3,
  glow: 3,
  jless: 3,
  sd: 3,
  tealdeer: 3,
  duckdb: 3,
  qsv: 3,
  taplo: 3,
  hadolint: 3,
  trivy: 3,
};

// Binary name mappings (TOML key -> binary name)
export const BINARY_MAP: Record<string, string> = {
  ripgrep: 'rg',
  fd: 'fd',
  jq: 'jq',
  rtk: 'rtk',
  ast_grep: 'ast-grep',
  git_delta: 'delta',
  gh: 'gh',
  difftastic: 'difft',
  yq: 'yq',
  bat: 'bat',
  eza: 'eza',
  miller: 'mlr',
  tokei: 'tokei',
  hyperfine: 'hyperfine',
  fzf: 'fzf',
  just: 'just',
  watchexec: 'watchexec',
  direnv: 'direnv',
  // New tools
  ripgrep_all: 'rga',
  zoxide: 'zoxide',
  shellcheck: 'shellcheck',
  uv: 'uv',
  xh: 'xh',
  actionlint: 'actionlint',
  gitleaks: 'gitleaks',
  gum: 'gum',
  glow: 'glow',
  jless: 'jless',
  sd: 'sd',
  tealdeer: 'tldr',
  duckdb: 'duckdb',
  qsv: 'qsv',
  taplo: 'taplo',
  hadolint: 'hadolint',
  trivy: 'trivy',
};

// Tool descriptions
export const TOOL_DESCRIPTIONS: Record<string, string> = {
  ripgrep: 'Fast text search (use instead of grep -r)',
  fd: 'Fast, user-friendly file finder',
  jq: 'Lightweight and flexible command-line JSON processor',
  rtk: 'CLI proxy that reduces LLM token consumption by 60-90%',
  ast_grep: 'Structural/AST-based code search and rewrite',
  git_delta: 'Syntax-highlighted git diff pager',
  difftastic: 'Structural diff tool that understands syntax',
  gh: 'GitHub CLI for repository operations',
  yq: 'YAML/TOML processor (jq for YAML)',
  bat: 'cat clone with syntax highlighting and git integration',
  eza: 'Modern replacement for ls',
  miller: 'CSV/TSV data processing',
  tokei: 'Fast code statistics (LOC, etc.)',
  hyperfine: 'Command-line benchmarking tool',
  fzf: 'Fuzzy finder with non-interactive filter mode',
  just: 'Command runner for project recipes',
  watchexec: 'File watcher that runs commands on changes',
  direnv: 'Environment variable manager',
  // New tools
  ripgrep_all: 'Fast ripgrep-based search across archives, docs, and code',
  zoxide: 'Smarter cd with fuzzy matching and learning',
  shellcheck: 'Shell script linter',
  uv: 'Fast Python package and project manager',
  xh: 'HTTP client with a curl-like interface',
  actionlint: 'GitHub Actions workflow linter',
  gitleaks: 'Secrets scan and protection (detect leaked secrets)',
  gum: 'Glow up your shell scripts with styled prompts and spinners',
  glow: 'Markdown renderer for the terminal',
  jless: 'Interactive JSON pager',
  sd: 'Intuitive find-and-replace for text files',
  tealdeer: 'Fast, community-driven man pages (tldr)',
  duckdb: 'Embeddable analytical SQL database',
  qsv: 'Ultra-fast CSV data processing toolkit',
  taplo: 'TOML linter/formatter (complements yq)',
  hadolint: 'Dockerfile linter',
  trivy: 'Vulnerability, secret, and IaC scanner',
};

export interface LoadConfigOptions {
  /**
   * Merge a discovered user-scope config in beneath a project-scope one,
   * instead of the project file shadowing it completely — a
   * project config only needs to state what it wants to override; anything
   * it leaves out falls through to the user config, then to DEFAULT_CONFIG.
   * Off by default, so every existing single-file caller — including the
   * whole test suite — keeps today's exact behavior regardless of what user
   * config a given machine happens to have; real command entry points that
   * want layering opt in explicitly.
   */
  layerUserConfig?: boolean;
}

function readAndParseToml(filePath: string): AgentenvConfig {
  const data = fs.readFileSync(filePath, 'utf-8');
  return toml.parse(data) as AgentenvConfig;
}

function userConfigFile(): string {
  return path.join(userConfigDir(), 'agentenv.toml');
}

/**
 * `tier0.git_bash_path`, read from the user's own config file only. It names a
 * program that every agent on the machine will run, so a repository must not be
 * able to choose it. Goes by the file's location: a repository's file can claim
 * `scope = "user"`.
 */
export function userGitBashPath(): string | undefined {
  try {
    const value: unknown = readAndParseToml(userConfigFile()).tier0?.git_bash_path;
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined; // no user config, or an unreadable one (reported by loadConfig)
  }
}

/**
 * Load configuration from agentenv.toml file.
 * With no explicit `configPath`, searches upward from cwd (matching git/mise
 * and findConfigPath()), then the user config directory.
 */
export function loadConfig(configPath?: string, options: LoadConfigOptions = {}): AgentenvConfig {
  const pathToLoad = configPath ?? findConfigPath();

  if (!pathToLoad) {
    return { ...DEFAULT_CONFIG };
  }

  try {
    const parsed = readAndParseToml(pathToLoad);
    // Infer scope from where the file actually was, when the file itself
    // doesn't declare one — a hand-written ~/.config/agentenv/agentenv.toml
    // with no `scope = "user"` line otherwise defaults (via
    // mergeWithDefaults, from DEFAULT_CONFIG) to "project", and every caller
    // that resolves a base directory from config.scope (resolveScopeDir)
    // then writes/reads mise.toml and generated files against cwd instead of
    // the user config dir it was loaded from. An explicit `scope` in the
    // file always wins over this inference.
    if (parsed.scope === undefined) {
      const isUserScopePath =
        path.resolve(path.dirname(pathToLoad)) === path.resolve(userConfigDir());
      parsed.scope = isUserScopePath ? 'user' : 'project';
    }

    if (
      options.layerUserConfig &&
      parsed.tier0?.git_bash_path !== undefined &&
      path.resolve(pathToLoad) !== path.resolve(userConfigFile())
    ) {
      console.warn(
        `warning: ignoring tier0.git_bash_path in ${pathToLoad}: it is only read from your user config (${userConfigFile()})`,
      );
    }

    let base = DEFAULT_CONFIG;
    if (options.layerUserConfig && parsed.scope === 'project') {
      const userConfigPath = userConfigFile();
      if (
        path.resolve(userConfigPath) !== path.resolve(pathToLoad) &&
        fs.existsSync(userConfigPath)
      ) {
        try {
          base = mergeWithDefaults(normalizeConfig(readAndParseToml(userConfigPath)));
        } catch (userErr) {
          // A broken/unreadable user config must not block a valid project
          // config from loading — fall back to DEFAULT_CONFIG, same as if
          // no user config existed at all. Say so on stderr, though, so the
          // user knows their user-level preferences are not being applied.
          console.warn(
            `warning: ignoring unreadable user config ${userConfigPath}: ${userErr instanceof Error ? userErr.message : String(userErr)}`,
          );
        }
      }
    }

    return mergeWithDefaults(normalizeConfig(parsed), base);
  } catch (err) {
    throw new Error(
      `Invalid agentenv configuration at ${pathToLoad}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/**
 * Save configuration to agentenv.toml file
 */
/** Returns true when the file was written, false when it already held this config. */
export function saveConfig(config: AgentenvConfig, configPath: string): boolean {
  try {
    // Re-serializing an unchanged config from scratch would strip whatever
    // hand-written comments/formatting the file has (agentenv.toml.example
    // encourages commenting it) — so when the file already holds this exact
    // config, leave it untouched instead of overwriting it with our
    // canonical (comment-free) rendering. An unparsable existing file falls
    // through to a normal save, which gives the user a valid file back.
    if (fs.existsSync(configPath)) {
      try {
        if (isDeepStrictEqual(loadConfig(configPath), config)) return false;
      } catch {
        // Fall through to a normal save.
      }
    }
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const result = writeFileWithVerify(configPath, configToToml(config));
    if (!result.success) throw new Error(result.message);
    return true;
  } catch (err) {
    throw new Error(`Failed to save config: ${err}`, { cause: err });
  }
}

/**
 * Convert configuration object to TOML string
 */
export function configToToml(config: AgentenvConfig): string {
  const lines: string[] = [];

  // Scope
  if (config.scope) {
    lines.push(`scope = ${tomlString(config.scope)}`);
  }

  // Agents
  if (config.agents) {
    lines.push('\n[agents]');
    for (const key of AGENT_KEYS) {
      const value = config.agents[key];
      if (value !== undefined) lines.push(`${key} = ${value}`);
    }
  }

  // Tools
  if (config.tools) {
    lines.push('\n[tools]');
    for (const key of TOOL_KEYS) {
      if (config.tools[key] !== undefined) {
        lines.push(`${key} = ${config.tools[key]}`);
      }
    }
  }

  // Tool version pins
  if (config.tool_versions && Object.keys(config.tool_versions).length > 0) {
    lines.push('\n[tool_versions]');
    for (const [key, version] of Object.entries(config.tool_versions).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      lines.push(`${key} = ${tomlString(version)}`);
    }
  }

  // Custom tools
  if (config.custom_tools && config.custom_tools.length > 0) {
    for (const ct of config.custom_tools) {
      lines.push('\n[[custom_tools]]');
      lines.push(`name = ${tomlString(ct.name)}`);
      if (ct.description) lines.push(`description = ${tomlString(ct.description)}`);
      if (ct.already_installed !== undefined)
        lines.push(`already_installed = ${ct.already_installed}`);
      if (ct.mise_source) lines.push(`mise_source = ${tomlString(ct.mise_source)}`);
      if (ct.version_by_os) {
        const entries = Object.entries(ct.version_by_os).map(
          ([os, version]) => `${os} = ${tomlString(version)}`,
        );
        lines.push(`version = { ${entries.join(', ')} }`);
      } else if (ct.version) lines.push(`version = ${tomlString(ct.version)}`);
      if (ct.path_windows) lines.push(`path_windows = ${tomlString(ct.path_windows)}`);
      if (ct.path_macos) lines.push(`path_macos = ${tomlString(ct.path_macos)}`);
      if (ct.path_linux) lines.push(`path_linux = ${tomlString(ct.path_linux)}`);
    }
  }

  // RTK
  if (config.rtk) {
    lines.push('\n[rtk]');
    if (config.rtk.enabled !== undefined) lines.push(`enabled = ${config.rtk.enabled}`);
    if (config.rtk.init) {
      lines.push('\n[rtk.init]');
      for (const key of AGENT_KEYS) {
        const value = config.rtk.init[key];
        if (value !== undefined) lines.push(`${key} = ${value}`);
      }
    }
  }

  // Tier0
  if (config.tier0) {
    lines.push('\n[tier0]');
    if (config.tier0.check_enabled !== undefined)
      lines.push(`check_enabled = ${config.tier0.check_enabled}`);
    if (config.tier0.git_bash_path)
      lines.push(`git_bash_path = ${tomlString(config.tier0.git_bash_path)}`);
    if (config.tier0.mode !== undefined) lines.push(`mode = ${tomlString(config.tier0.mode)}`);
  }

  // Generate
  if (config.generate) {
    lines.push('\n[generate]');
    if (config.generate.marker_start)
      lines.push(`marker_start = ${tomlString(config.generate.marker_start)}`);
    if (config.generate.marker_end)
      lines.push(`marker_end = ${tomlString(config.generate.marker_end)}`);
    if (config.generate.files)
      lines.push(`files = [${config.generate.files.map(tomlString).join(', ')}]`);
  }

  // Integrations
  if (config.integrations?.superpowers) {
    const superpowers = config.integrations.superpowers;
    lines.push('\n[integrations.superpowers]');
    if (superpowers.enabled !== undefined) lines.push(`enabled = ${superpowers.enabled}`);
    if (superpowers.source) lines.push(`source = ${tomlString(superpowers.source)}`);
    if (superpowers.scope) lines.push(`scope = ${tomlString(superpowers.scope)}`);
    if (superpowers.agents)
      lines.push(`agents = [${superpowers.agents.map(tomlString).join(', ')}]`);
    if (superpowers.allow_hooks !== undefined)
      lines.push(`allow_hooks = ${superpowers.allow_hooks}`);
    if (superpowers.allow_external_requests !== undefined)
      lines.push(`allow_external_requests = ${superpowers.allow_external_requests}`);
  }

  // Advanced (reserved keys, but a save must not delete what the user wrote)
  const advanced = config.advanced;
  if (advanced) {
    const entries: string[] = [];
    if (advanced.default_mode !== undefined) {
      entries.push(`default_mode = ${tomlString(advanced.default_mode)}`);
    }
    if (advanced.show_diff_preview !== undefined) {
      entries.push(`show_diff_preview = ${advanced.show_diff_preview}`);
    }
    if (entries.length > 0) lines.push('\n[advanced]', ...entries);
  }

  return lines.join('\n');
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * The known top-level keys of AgentenvConfig. Kept as a literal array (not
 * derived from the interface, which TypeScript erases at runtime) so
 * validateConfig can flag a typo'd top-level table like `[tool]` or a
 * misspelled `scop = "user"`.
 */
const TOP_LEVEL_CONFIG_KEYS = [
  'scope',
  'agents',
  'tools',
  'custom_tools',
  'tool_versions',
  'rtk',
  'tier0',
  'generate',
  'advanced',
  'integrations',
] as const;

/**
 * Copy any key of `source` not in `known` onto `target`. mergeWithDefaults
 * otherwise reconstructs each known sub-table field by field, which would
 * silently drop a typo'd key (e.g. `[rtk] enable = true`) before
 * validateConfig — which runs on the merged config — ever sees it.
 */
function copyUnknownKeys(
  source: object | undefined,
  target: Record<string, unknown>,
  known: readonly string[],
): void {
  if (!source) return;
  for (const key of Object.keys(source)) {
    if (!known.includes(key)) {
      target[key] = (source as Record<string, unknown>)[key];
    }
  }
}

/**
 * Merge provided config with defaults (missing properties get default values)
 */
/**
 * Merge a parsed config over `base` (defaulting to DEFAULT_CONFIG): every
 * field `config` sets wins, everything it leaves unset falls through to
 * `base`'s value. Passing a config already merged with DEFAULT_CONFIG as
 * `base` (rather than DEFAULT_CONFIG itself) is what layers a project
 * config over a user config instead of over hardcoded defaults
 * (loadConfig()'s `layerUserConfig` option).
 */
function mergeWithDefaults(
  config: AgentenvConfig,
  base: AgentenvConfig = DEFAULT_CONFIG,
): AgentenvConfig {
  const result: AgentenvConfig = { ...base };
  copyUnknownKeys(config, result as unknown as Record<string, unknown>, TOP_LEVEL_CONFIG_KEYS);

  // Merge scope
  if (config.scope !== undefined) {
    result.scope = config.scope;
  }

  // Merge agents
  if (config.agents) {
    result.agents = { ...base.agents, ...config.agents };
  }

  // Merge tools (data-driven over TOOL_KEYS so a new catalog tool can never
  // be silently dropped here the way a hand-maintained per-key list would)
  if (config.tools) {
    result.tools = Object.fromEntries(
      TOOL_KEYS.map((key) => [key, config.tools?.[key] ?? base.tools?.[key]]),
    ) as NonNullable<AgentenvConfig['tools']>;
    // Keep a key that isn't a catalog tool (a typo like `rpgrep`): dropping it
    // here meant validateConfig's "Unknown tool" error could never fire and the
    // tool was silently ignored. `[agents]` already behaves this way.
    copyUnknownKeys(config.tools, result.tools as unknown as Record<string, unknown>, TOOL_KEYS);
  }

  // Merge custom_tools
  if (config.custom_tools) {
    result.custom_tools = config.custom_tools;
  }

  // Merge tool_versions (opt-in pins; the resulting tool list is not merged
  // into `tools`, the pins only steer the installed version).
  if (config.tool_versions) {
    result.tool_versions = config.tool_versions;
  }

  // Merge rtk
  if (config.rtk) {
    result.rtk = {
      enabled: config.rtk.enabled ?? base.rtk?.enabled,
      init: Object.fromEntries(
        AGENT_KEYS.map((key) => [key, config.rtk?.init?.[key] ?? base.rtk?.init?.[key]]),
      ) as NonNullable<RtkConfig['init']>,
    };
    copyUnknownKeys(config.rtk, result.rtk as unknown as Record<string, unknown>, [
      'enabled',
      'init',
    ]);
    if (config.rtk.init) {
      copyUnknownKeys(
        config.rtk.init,
        result.rtk.init as unknown as Record<string, unknown>,
        AGENT_KEYS,
      );
    }
  }

  // Merge tier0
  if (config.tier0) {
    result.tier0 = {
      check_enabled: config.tier0.check_enabled ?? base.tier0?.check_enabled,
      git_bash_path: config.tier0.git_bash_path ?? base.tier0?.git_bash_path,
      mode: config.tier0.mode ?? base.tier0?.mode,
    };
    copyUnknownKeys(config.tier0, result.tier0 as unknown as Record<string, unknown>, [
      'check_enabled',
      'git_bash_path',
      'mode',
    ]);
  }

  // Merge generate
  if (config.generate) {
    result.generate = {
      marker_start: config.generate.marker_start ?? base.generate?.marker_start,
      marker_end: config.generate.marker_end ?? base.generate?.marker_end,
      files: config.generate.files ?? base.generate?.files,
    };
    copyUnknownKeys(config.generate, result.generate as unknown as Record<string, unknown>, [
      'marker_start',
      'marker_end',
      'files',
    ]);
  }

  // Merge integrations
  if (config.integrations) {
    result.integrations = {
      superpowers: config.integrations.superpowers
        ? {
            enabled:
              config.integrations.superpowers.enabled ?? base.integrations?.superpowers?.enabled,
            source:
              config.integrations.superpowers.source ?? base.integrations?.superpowers?.source,
            scope: config.integrations.superpowers.scope ?? base.integrations?.superpowers?.scope,
            agents:
              config.integrations.superpowers.agents ?? base.integrations?.superpowers?.agents,
            allow_hooks:
              config.integrations.superpowers.allow_hooks ??
              base.integrations?.superpowers?.allow_hooks,
            allow_external_requests:
              config.integrations.superpowers.allow_external_requests ??
              base.integrations?.superpowers?.allow_external_requests,
          }
        : base.integrations?.superpowers,
    };
    copyUnknownKeys(
      config.integrations,
      result.integrations as unknown as Record<string, unknown>,
      ['superpowers'],
    );
    if (config.integrations.superpowers && result.integrations.superpowers) {
      copyUnknownKeys(
        config.integrations.superpowers,
        result.integrations.superpowers as unknown as Record<string, unknown>,
        ['enabled', 'source', 'scope', 'agents', 'allow_hooks', 'allow_external_requests'],
      );
    }
  }

  // Merge advanced
  if (config.advanced) {
    result.advanced = {
      default_mode: config.advanced.default_mode ?? base.advanced?.default_mode,
      show_diff_preview: config.advanced.show_diff_preview ?? base.advanced?.show_diff_preview,
    };
    copyUnknownKeys(config.advanced, result.advanced as unknown as Record<string, unknown>, [
      'default_mode',
      'show_diff_preview',
    ]);
  }

  return result;
}

/**
 * Get enabled agents from config
 */
export function getEnabledAgents(config: AgentenvConfig): string[] {
  const agents = config.agents || DEFAULT_CONFIG.agents || {};
  return AGENT_KEYS.filter((key) => agents[key] === true);
}

/** Whether `agent` gets rtk wiring: rtk is on and `[rtk.init]` doesn't turn this agent off. */
export function rtkEnabledFor(config: AgentenvConfig, agent: AgentKey): boolean {
  return config.rtk?.enabled === true && config.rtk.init?.[agent] !== false;
}

/**
 * Normalize a config parsed from TOML into the canonical schema shape.
 * Accepts the dotted `path.windows` / `version.windows` forms used in the
 * docs example (§6.3) and flattens them to the `path_windows` keys the rest
 * of the pipeline expects.
 */
function normalizeConfig(config: AgentenvConfig): AgentenvConfig {
  if (!Array.isArray(config.custom_tools)) {
    return config;
  }

  const normalized = {
    ...config,
    custom_tools: config.custom_tools.map((ct) => {
      const result: CustomTool = { ...ct };

      const paths = (ct as unknown as { path?: Partial<Record<string, string>> }).path;
      if (paths && typeof paths === 'object') {
        if (paths.windows) result.path_windows = paths.windows;
        if (paths.macos) result.path_macos = paths.macos;
        if (paths.linux) result.path_linux = paths.linux;
      }

      const versions = (ct as unknown as { version?: string | Record<string, string> }).version;
      if (typeof versions === 'string') {
        result.version = versions;
      } else if (versions && typeof versions === 'object' && !Array.isArray(versions)) {
        const platformKey =
          process.platform === 'win32'
            ? 'windows'
            : process.platform === 'darwin'
              ? 'macos'
              : 'linux';
        const picked = versions[platformKey] ?? versions[process.platform];
        result.version = picked;
        result.version_by_os = { ...versions };
      }

      return result;
    }),
  };

  return normalized;
}

/** Levenshtein edit distance, for did-you-mean suggestions on unknown config keys. */
function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => new Array(cols).fill(0));
  for (let i = 0; i < rows; i++) dp[i][0] = i;
  for (let j = 0; j < cols; j++) dp[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[rows - 1][cols - 1];
}

/** The closest known key to `key`, or undefined when nothing is close enough to be a likely typo. */
function didYouMean(key: string, known: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of known) {
    const distance = editDistance(key, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best !== undefined && bestDistance <= Math.max(2, Math.ceil(best.length / 3))
    ? best
    : undefined;
}

/** ` (did you mean "x"?)` when `key` is close to a known name, else nothing. */
function suggestionSuffix(key: string, known: readonly string[]): string {
  const suggestion = didYouMean(key, known);
  return suggestion === undefined ? '' : ` (did you mean "${suggestion}"?)`;
}

/** Warn (with a did-you-mean suggestion where one is close) for any key of `obj` not in `known`. */
function warnUnknownKeys(
  obj: object | undefined,
  known: readonly string[],
  keyPrefix: string,
  warnings: string[],
): void {
  if (!obj) return;
  for (const key of Object.keys(obj)) {
    if (known.includes(key)) continue;
    const suggestion = didYouMean(key, known);
    warnings.push(
      suggestion
        ? `Unknown config key "${keyPrefix}${key}" (did you mean "${keyPrefix}${suggestion}"?)`
        : `Unknown config key "${keyPrefix}${key}"`,
    );
  }
}

/**
 * Validate a config and report problems, separating hard errors from warnings.
 * The CLI refuses to proceed when there are errors; warnings are surfaced but
 * non-fatal (e.g. an unknown config key).
 */
export function validateConfig(config: AgentenvConfig): {
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];

  warnUnknownKeys(config, TOP_LEVEL_CONFIG_KEYS, '', warnings);
  warnUnknownKeys(config.rtk, ['enabled', 'init'], 'rtk.', warnings);
  warnUnknownKeys(config.rtk?.init, AGENT_KEYS, 'rtk.init.', warnings);
  warnUnknownKeys(config.tier0, ['check_enabled', 'git_bash_path', 'mode'], 'tier0.', warnings);
  warnUnknownKeys(config.generate, ['marker_start', 'marker_end', 'files'], 'generate.', warnings);
  warnUnknownKeys(config.advanced, ['default_mode', 'show_diff_preview'], 'advanced.', warnings);
  warnUnknownKeys(config.integrations, ['superpowers'], 'integrations.', warnings);
  warnUnknownKeys(
    config.integrations?.superpowers,
    ['enabled', 'source', 'ref', 'scope', 'agents', 'allow_hooks', 'allow_external_requests'],
    'integrations.superpowers.',
    warnings,
  );

  if (config.scope !== undefined && config.scope !== 'project' && config.scope !== 'user') {
    errors.push(`scope must be "project" or "user", got "${String(config.scope)}"`);
  }

  const agents = config.agents ?? {};
  for (const key of Object.keys(agents)) {
    if (!(AGENT_KEYS as readonly string[]).includes(key)) {
      errors.push(`Unknown agent "${key}"${suggestionSuffix(key, AGENT_KEYS)}`);
    }
  }

  const tools = (config.tools ?? {}) as Record<string, boolean | undefined>;
  for (const key of Object.keys(tools)) {
    if (!(TOOL_KEYS as readonly string[]).includes(key)) {
      errors.push(`Unknown tool "${key}"${suggestionSuffix(key, TOOL_KEYS)}`);
    }
  }

  for (const [key, value] of Object.entries(agents)) {
    if (typeof value !== 'boolean') {
      errors.push(`agents.${key} must be a boolean, got ${JSON.stringify(value)}`);
    }
  }
  for (const [key, value] of Object.entries(tools)) {
    if (typeof value !== 'boolean') {
      errors.push(`tools.${key} must be a boolean, got ${JSON.stringify(value)}`);
    }
  }

  if (config.rtk) {
    if (config.rtk.enabled !== undefined && typeof config.rtk.enabled !== 'boolean') {
      errors.push(`rtk.enabled must be a boolean, got ${JSON.stringify(config.rtk.enabled)}`);
    }
    const init = config.rtk.init ?? {};
    for (const [key, value] of Object.entries(init)) {
      if (!(AGENT_KEYS as readonly string[]).includes(key)) {
        errors.push(`rtk.init references unknown agent "${key}"`);
      } else if (typeof value !== 'boolean') {
        errors.push(`rtk.init.${key} must be a boolean, got ${JSON.stringify(value)}`);
      }
    }
  }

  if (
    config.tier0?.mode !== undefined &&
    config.tier0.mode !== 'auto' &&
    config.tier0.mode !== 'always' &&
    config.tier0.mode !== 'never'
  ) {
    errors.push(
      `tier0.mode must be "auto", "always", or "never", got "${String(config.tier0.mode)}"`,
    );
  }

  const toolVersions = config.tool_versions ?? {};
  for (const [key, version] of Object.entries(toolVersions)) {
    if (!(TOOL_KEYS as readonly string[]).includes(key)) {
      errors.push(`tool_versions references unknown tool "${key}"`);
    }
    if (typeof version !== 'string' || version.trim() === '') {
      errors.push(`tool_versions.${key} must be a non-empty version string`);
    }
  }

  // Loaded from TOML, so the declared types are not guaranteed.
  const tier0: Record<string, unknown> = { ...config.tier0 };
  if (tier0.check_enabled !== undefined && typeof tier0.check_enabled !== 'boolean') {
    errors.push(
      `tier0.check_enabled must be true or false, got ${JSON.stringify(tier0.check_enabled)}`,
    );
  }
  if (tier0.git_bash_path !== undefined && typeof tier0.git_bash_path !== 'string') {
    errors.push(`tier0.git_bash_path must be a string, got ${JSON.stringify(tier0.git_bash_path)}`);
  }

  if (config.custom_tools !== undefined && !Array.isArray(config.custom_tools)) {
    errors.push(
      'custom_tools must be an array of tables: write [[custom_tools]], not [custom_tools]',
    );
  }
  if (Array.isArray(config.custom_tools)) {
    const seenNames = new Set<string>();
    for (const ct of config.custom_tools) {
      if (!ct.name) {
        errors.push('A custom tool entry is missing its "name"');
        continue;
      }
      if (seenNames.has(ct.name)) {
        errors.push(`custom tool "${ct.name}" is defined more than once`);
      }
      seenNames.add(ct.name);
      // Loaded from TOML, so the declared `string` type is not guaranteed.
      const description: unknown = ct.description;
      if (description !== undefined && typeof description !== 'string') {
        errors.push(
          `custom tool "${ct.name}" description must be a string, got ${JSON.stringify(description)}`,
        );
      } else if (!description?.trim()) {
        warnings.push(
          `custom tool "${ct.name}" has no description; agents will only see "Custom tool"`,
        );
      }
      if (ct.already_installed && !ct.path_windows && !ct.path_macos && !ct.path_linux) {
        warnings.push(
          `custom tool "${ct.name}" is marked already_installed but has no OS path set`,
        );
      }
      if (!ct.already_installed && !ct.mise_source) {
        errors.push(
          `custom tool "${ct.name}" must be either already_installed with an OS path or have a mise_source`,
        );
      }
    }
  }

  // No static warning for fallback-only tools (tokei): whether one needs
  // installing depends on PATH, which the per-tool verdict in apply/status/
  // doctor already checks ("manual" only when it is genuinely absent).

  const integrations = (config.integrations ?? {}) as Record<string, IntegrationConfig | undefined>;
  for (const key of Object.keys(integrations)) {
    if (!(INTEGRATION_KEYS as readonly string[]).includes(key)) {
      errors.push(`Unknown integration "${key}"`);
    }
  }

  const superpowers = config.integrations?.superpowers;
  if (superpowers) {
    if (
      superpowers.scope !== undefined &&
      superpowers.scope !== 'project' &&
      superpowers.scope !== 'user'
    ) {
      errors.push(
        `integrations.superpowers.scope must be "project" or "user", got "${String(superpowers.scope)}"`,
      );
    }
    if (superpowers.agents) {
      for (const agent of superpowers.agents) {
        if (!(AGENT_KEYS as readonly string[]).includes(agent)) {
          errors.push(`integrations.superpowers.agents contains unknown agent "${agent}"`);
        }
      }
    }
    for (const field of ['enabled', 'allow_hooks', 'allow_external_requests'] as const) {
      const value = superpowers[field];
      if (value !== undefined && typeof value !== 'boolean') {
        errors.push(
          `integrations.superpowers.${field} must be a boolean, got ${JSON.stringify(value)}`,
        );
      }
    }
    if (superpowers.source !== undefined && superpowers.source.trim() === '') {
      errors.push('integrations.superpowers.source must not be empty');
    }
    // `ref` used to pin the plugin version, but the official marketplace it is
    // installed from cannot pin one, so the key does nothing. Older configs
    // still carry it: say so instead of silently ignoring or rejecting it.
    if ('ref' in superpowers) {
      warnings.push(
        'integrations.superpowers.ref is no longer used (the official marketplace cannot pin a version) and is ignored; remove it from agentenv.toml',
      );
    }
  }

  const generate = config.generate ?? DEFAULT_CONFIG.generate;
  if (generate) {
    if (generate.marker_start !== undefined && typeof generate.marker_start !== 'string') {
      errors.push('generate.marker_start must be a string');
    }
    if (generate.marker_end !== undefined && typeof generate.marker_end !== 'string') {
      errors.push('generate.marker_end must be a string');
    }
    const markerStart = generate.marker_start;
    const markerEnd = generate.marker_end;
    if (typeof markerStart === 'string' && markerStart.trim() === '') {
      errors.push('generate.marker_start must not be empty');
    }
    if (typeof markerEnd === 'string' && markerEnd.trim() === '') {
      errors.push('generate.marker_end must not be empty');
    }
    if (typeof markerStart === 'string' && markerStart !== '' && markerStart === markerEnd) {
      errors.push('generate.marker_start and generate.marker_end must be different');
    }
    if (generate.files !== undefined && !Array.isArray(generate.files)) {
      errors.push('generate.files must be an array of file names');
    } else if (generate.files) {
      for (const name of generate.files) {
        if (name !== 'AGENTS.md' && name !== 'CLAUDE.md') {
          warnings.push(
            `generate.files lists "${name}", which agentenv cannot generate (supported: AGENTS.md, CLAUDE.md)`,
          );
        }
      }
    }
  }

  return { errors, warnings };
}

export type DiffKind = 'added' | 'removed' | 'changed';

export interface ConfigDiffEntry {
  kind: DiffKind;
  key: string;
  oldValue?: unknown;
  newValue?: unknown;
}

/**
 * Structurally diff two configs for the pre-write review in the `setup`
 * wizard and for drift reporting in `agentenv status` (§6.5).
 * Tools/agents flip toggles as added/removed; scalar settings as changed.
 */
export function diffConfigs(
  oldConfig: AgentenvConfig,
  newConfig: AgentenvConfig,
): ConfigDiffEntry[] {
  const entries: ConfigDiffEntry[] = [];
  const oldAgents = oldConfig.agents ?? {};
  const newAgents = newConfig.agents ?? {};
  const oldTools = (oldConfig.tools ?? {}) as Record<string, boolean | undefined>;
  const newTools = (newConfig.tools ?? {}) as Record<string, boolean | undefined>;

  if (oldConfig.scope !== newConfig.scope) {
    entries.push({
      kind: 'changed',
      key: 'scope',
      oldValue: oldConfig.scope,
      newValue: newConfig.scope,
    });
  }

  for (const key of AGENT_KEYS) {
    const oldValue = oldAgents[key] === true;
    const newValue = newAgents[key] === true;
    if (oldValue !== newValue) {
      entries.push({
        kind: newValue ? 'added' : 'removed',
        key: `agents.${key}`,
        oldValue: oldValue,
        newValue: newValue,
      });
    }
  }

  for (const key of TOOL_KEYS) {
    const oldValue = oldTools[key] === true;
    const newValue = newTools[key] === true;
    if (oldValue !== newValue) {
      entries.push({
        kind: newValue ? 'added' : 'removed',
        key: `tools.${key}`,
        oldValue: oldValue,
        newValue: newValue,
      });
    }
  }

  diffCustomTools(oldConfig.custom_tools ?? [], newConfig.custom_tools ?? [], entries);

  const oldVersions = oldConfig.tool_versions ?? {};
  const newVersions = newConfig.tool_versions ?? {};
  for (const key of new Set([...Object.keys(oldVersions), ...Object.keys(newVersions)])) {
    if (oldVersions[key] !== newVersions[key]) {
      entries.push({
        kind: 'changed',
        key: `tool_versions.${key}`,
        oldValue: oldVersions[key],
        newValue: newVersions[key],
      });
    }
  }

  diffNestedSettings(
    [
      ['rtk.enabled', oldConfig.rtk?.enabled, newConfig.rtk?.enabled],
      ['rtk.init.claude_code', oldConfig.rtk?.init?.claude_code, newConfig.rtk?.init?.claude_code],
      ['rtk.init.codex_cli', oldConfig.rtk?.init?.codex_cli, newConfig.rtk?.init?.codex_cli],
      ['rtk.init.copilot', oldConfig.rtk?.init?.copilot, newConfig.rtk?.init?.copilot],
      ['rtk.init.opencode', oldConfig.rtk?.init?.opencode, newConfig.rtk?.init?.opencode],
      ['tier0.check_enabled', oldConfig.tier0?.check_enabled, newConfig.tier0?.check_enabled],
      ['tier0.git_bash_path', oldConfig.tier0?.git_bash_path, newConfig.tier0?.git_bash_path],
      ['tier0.mode', oldConfig.tier0?.mode, newConfig.tier0?.mode],
      ['generate.marker_start', oldConfig.generate?.marker_start, newConfig.generate?.marker_start],
      ['generate.marker_end', oldConfig.generate?.marker_end, newConfig.generate?.marker_end],
      ['generate.files', jsonOr(oldConfig.generate?.files), jsonOr(newConfig.generate?.files)],
      ['advanced.default_mode', oldConfig.advanced?.default_mode, newConfig.advanced?.default_mode],
      [
        'advanced.show_diff_preview',
        oldConfig.advanced?.show_diff_preview,
        newConfig.advanced?.show_diff_preview,
      ],
      [
        'integrations.superpowers.enabled',
        oldConfig.integrations?.superpowers?.enabled,
        newConfig.integrations?.superpowers?.enabled,
      ],
      [
        'integrations.superpowers.source',
        oldConfig.integrations?.superpowers?.source,
        newConfig.integrations?.superpowers?.source,
      ],
      [
        'integrations.superpowers.scope',
        oldConfig.integrations?.superpowers?.scope,
        newConfig.integrations?.superpowers?.scope,
      ],
      [
        'integrations.superpowers.agents',
        jsonOr(oldConfig.integrations?.superpowers?.agents),
        jsonOr(newConfig.integrations?.superpowers?.agents),
      ],
      [
        'integrations.superpowers.allow_hooks',
        oldConfig.integrations?.superpowers?.allow_hooks,
        newConfig.integrations?.superpowers?.allow_hooks,
      ],
      [
        'integrations.superpowers.allow_external_requests',
        oldConfig.integrations?.superpowers?.allow_external_requests,
        newConfig.integrations?.superpowers?.allow_external_requests,
      ],
    ],
    entries,
  );

  return entries;
}

function diffCustomTools(
  oldTools: CustomTool[],
  newTools: CustomTool[],
  entries: ConfigDiffEntry[],
): void {
  const byName = (tools: CustomTool[]) =>
    new Map<string, CustomTool>(tools.map((tool) => [tool.name, tool]));

  const oldByName = byName(oldTools);
  const newByName = byName(newTools);

  for (const [name, oldTool] of oldByName) {
    if (!newByName.has(name)) {
      entries.push({ kind: 'removed', key: `custom_tools.${name}`, oldValue: oldTool });
    }
  }

  for (const [name, newTool] of newByName) {
    if (!oldByName.has(name)) {
      entries.push({ kind: 'added', key: `custom_tools.${name}`, newValue: newTool });
    }
  }

  for (const [name, oldTool] of oldByName) {
    if (!newByName.has(name)) continue;

    const newTool = newByName.get(name)!;
    const fields: Array<[string, unknown, unknown]> = [
      ['description', oldTool.description, newTool.description],
      ['already_installed', oldTool.already_installed, newTool.already_installed],
      ['mise_source', oldTool.mise_source, newTool.mise_source],
      ['version', oldTool.version, newTool.version],
      ['path_windows', oldTool.path_windows, newTool.path_windows],
      ['path_macos', oldTool.path_macos, newTool.path_macos],
      ['path_linux', oldTool.path_linux, newTool.path_linux],
    ];

    for (const [field, oldValue, newValue] of fields) {
      if (oldValue !== newValue) {
        entries.push({
          kind: 'changed',
          key: `custom_tools.${name}.${field}`,
          oldValue,
          newValue,
        });
      }
    }
  }
}

function jsonOr(value: unknown): string | undefined {
  return value === undefined ? undefined : JSON.stringify(value);
}

function diffNestedSettings(
  pairs: Array<[string, unknown, unknown]>,
  entries: ConfigDiffEntry[],
): void {
  for (const [key, oldValue, newValue] of pairs) {
    if (oldValue !== newValue) {
      entries.push({ kind: 'changed', key, oldValue, newValue });
    }
  }
}

/**
 * Resolve the effective scope for an integration: its own `scope` field when
 * set, otherwise the agentenv-level scope, defaulting to "project".
 */
export function resolveIntegrationScope(
  config: AgentenvConfig,
  integration: IntegrationConfig | undefined,
): 'project' | 'user' {
  return integration?.scope ?? config.scope ?? 'project';
}
