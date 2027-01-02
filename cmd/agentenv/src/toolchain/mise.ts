/**
 * Mise Toolchain Integration
 * Handles mise.toml generation and mise commands
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as child_process from 'child_process';
import { AgentenvConfig, BINARY_MAP, TOOL_KEYS, TOOL_TIERS } from '../config/schema.js';
import { readTomlString, removeTomlLine, upsertTomlLine } from '../config/toml-edit.js';
import { resolveBinary } from '../adapters/detect.js';
import {
  backupBeforeFirstEdit,
  backupPathFor,
  writeFileWithRetry,
  writeFileWithVerify,
} from '../utils/fs-retry.js';
import { expandHome } from '../utils/paths.js';
import { FALLBACK_REQUIRED_TOOLS, isPlatformUnsupported, requiresFallback } from './fallbacks.js';
import { failGlyph, successGlyph } from '../ui/theme.js';
import {
  mergeShellFixEntries,
  readShellFixState,
  writeShellFixState,
} from '../shell/shell-fix-state.js';

// Tool to mise name mappings
export const MISE_TOOL_NAMES: Record<string, string> = {
  ripgrep: 'ripgrep',
  fd: 'fd',
  jq: 'jq',
  rtk: 'rtk',
  ast_grep: 'ast-grep',
  git_delta: 'delta',
  gh: 'gh',
  difftastic: 'difftastic',
  yq: 'yq',
  bat: 'bat',
  eza: 'eza',
  miller: 'miller',
  tokei: 'tokei',
  hyperfine: 'hyperfine',
  fzf: 'fzf',
  just: 'just',
  watchexec: 'watchexec',
  direnv: 'direnv',
  // New tools
  ripgrep_all: 'ripgrep-all',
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
  tealdeer: 'tealdeer',
  duckdb: 'duckdb',
  qsv: 'qsv',
  taplo: 'taplo',
  hadolint: 'hadolint',
  trivy: 'trivy',
};

// Tools that cannot be installed via mise and require fallback
// tokei: no prebuilt release binaries, so mise could only build it via cargo
export { FALLBACK_REQUIRED_TOOLS, isPlatformUnsupported, requiresFallback };

export interface MiseTool {
  name: string;
  miseName: string;
  version: string;
  tier: number;
  category: string;
}

/**
 * Tools agentenv invokes directly are pinned to versions we have verified;
 * everything else resolves to latest. rtk is invoked by agentenv's delegation
 * (its `init` flags are the hook contract), moves fast, and must stay pinned —
 * bump deliberately per plan §10. A catalog tool is also pinned when its
 * `latest` release is currently broken upstream (mise's aqua backend cannot
 * install it), so the generated mise.toml ships a known-good version instead
 * of reproducing the upstream failure on every user machine.
 */
export const PINNED_TOOL_VERSIONS: Record<string, string> = {
  // Pin review (2026-09-23): a real (non-mise, bare-PATH) rtk 0.42.4
  // binary on this machine confirms vibe is still unsupported (`rtk init
  // --agent`'s enum has no "vibe" entry) — see toolchain/rtk.ts's
  // RTK_AGENT_MIN_VERSIONS doc comment. That doesn't establish whether the
  // pinned 0.49.0 differs, and there's no safe read-only way to check a
  // version this project doesn't already have installed. Left at 0.49.0
  // pending a deliberate bump (per plan §10) once someone verifies a real
  // release against the full delegated-agent flag set, not just vibe.
  rtk: '0.49.0',
  // difftastic 0.71.0+ renamed its release assets to `difft-<version>-…`
  // (unversioned before), which the aqua registry's asset template does not
  // match on any platform — `mise install` fails with "no asset found:
  // difft-x86_64-unknown-linux-musl.tar.gz". 0.70.0 is the last verified
  // installable release (phase0 research docs). Unpin when upstream fixes
  // the asset naming or mise resolves it for us.
  difftastic: '0.70.0',
  // duckdb 2.0.0 renamed its CLI release assets from `duckdb_cli-<os>-<arch>.zip`
  // to `duckdb-cli-<os>-<arch>.tar.gz` on every platform, which the aqua
  // registry's asset template does not match — `mise install` fails with
  // "no asset found: duckdb_cli-linux-amd64.zip". 1.5.6 is the last release
  // with the old naming. Unpin when the aqua registry catches up.
  duckdb: '1.5.6',
};

/**
 * Whether an installed version is one mise could have picked for `pin`: a
 * partial pin ("1.7") matches every release under it. Selectors that aren't
 * plain versions ("ref:main", "lts") can't be judged and count as matching.
 */
export function satisfiesPin(installed: string, pin: string): boolean {
  const bare = (version: string): string => version.replace(/^v(?=\d)/, '');
  const wanted = bare(pin);
  if (!/^\d/.test(wanted)) return true;
  return bare(installed) === wanted || bare(installed).startsWith(`${wanted}.`);
}

/** Each OS by mise's name for it, as used in a tool's `os` option, and by Node's. */
const MISE_OSES: Array<{ os: string; platform: NodeJS.Platform }> = [
  { os: 'linux', platform: 'linux' },
  { os: 'macos', platform: 'darwin' },
  { os: 'windows', platform: 'win32' },
];

/** A mise version entry that applies on the given OSes only. */
function osLimitedVersion(version: string, oses: string[]): string {
  return `{ version = ${JSON.stringify(version)}, os = [${oses.map((os) => `"${os}"`).join(', ')}] }`;
}

/** The mise value for a custom tool: one version, or one entry per distinct per-OS version. */
function customToolVersion(tool: {
  version?: string;
  version_by_os?: Record<string, string>;
}): string {
  const byOs = tool.version_by_os;
  if (!byOs) return JSON.stringify(tool.version || 'latest');
  const oses = new Map<string, string[]>();
  for (const { os, platform } of [...MISE_OSES].reverse()) {
    const version = byOs[os] || byOs[platform] || 'latest';
    oses.set(version, [os, ...(oses.get(version) ?? [])]);
  }
  const entries = [...oses];
  if (entries.length === 1) return JSON.stringify(entries[0][0]);
  return `[${entries.map(([version, names]) => osLimitedVersion(version, names)).join(', ')}]`;
}

/**
 * Generate mise.toml content from agentenv config
 */
export function generateMiseToml(
  config: AgentenvConfig,
  customTools: Array<{
    name: string;
    mise_source?: string;
    version?: string;
    version_by_os?: Record<string, string>;
  }> = [],
): string {
  const lines: string[] = [];

  lines.push(GENERATED_MISE_TOML_HEADER);
  lines.push('# Do not edit directly; edit agentenv.toml instead');
  lines.push('');

  // Tools section
  lines.push('[tools]');

  const tools = config.tools || {};
  const toolKeys = Object.keys(tools) as Array<keyof typeof tools>;

  // Process tools by tier
  const tier1Tools = toolKeys.filter((key) => TOOL_TIERS[key] === 1 && tools[key]);
  const tier2Tools = toolKeys.filter((key) => TOOL_TIERS[key] === 2 && tools[key]);
  const tier3Tools = toolKeys.filter((key) => TOOL_TIERS[key] === 3 && tools[key]);

  // Add enabled tools
  const allEnabledTools = [...tier1Tools, ...tier2Tools, ...tier3Tools];

  for (const toolKey of allEnabledTools) {
    // Skip tools agentenv does not install via mise (see fallbacks.ts). One that
    // only some platforms lack is still declared, limited to the others: this
    // file is committed, so it must not depend on the OS that ran apply.
    if (requiresFallback(toolKey)) continue;
    const miseName = MISE_TOOL_NAMES[toolKey] || toolKey;
    const version = config.tool_versions?.[toolKey] || PINNED_TOOL_VERSIONS[miseName] || 'latest';
    const supported = MISE_OSES.filter(({ platform }) => !isPlatformUnsupported(toolKey, platform));
    lines.push(
      supported.length === MISE_OSES.length
        ? `${miseName} = "${version}"`
        : `${miseName} = ${osLimitedVersion(
            version,
            supported.map(({ os }) => os),
          )}`,
    );
  }

  // Add custom tools with mise_source
  for (const ct of customTools) {
    if (ct.mise_source) {
      lines.push(`\n# Custom tool: ${ct.name}`);
      lines.push(`${tomlKey(ct.mise_source)} = ${customToolVersion(ct)}`);
    }
  }

  lines.push('');

  // Env section for agentenv-specific variables
  lines.push('[env]');
  lines.push('AGENTENV_MANAGED = "true"');
  lines.push('');

  return lines.join('\n');
}

/**
 * Render a mise tool name as a TOML key. Backend-qualified names
 * (`github:owner/repo`, `aqua:…`) contain characters a bare key may not, so
 * they must be quoted or mise rejects the whole file ("invalid unquoted key").
 * A value already wrapped in quotes — the workaround users applied before this
 * was fixed — is unwrapped first so it is not double-quoted.
 */
function tomlKey(name: string): string {
  const unwrapped = /^"(.*)"$/.test(name) ? name.slice(1, -1) : name;
  return /^[A-Za-z0-9_-]+$/.test(unwrapped) ? unwrapped : JSON.stringify(unwrapped);
}

/**
 * Where the generated mise config for a scope lives. Project scope keeps
 * `<repo>/mise.toml`, which mise discovers as a local config from inside the
 * repo. User scope must be global, so it goes in mise's `conf.d/` (read as
 * global config from every directory). A `mise.toml` in agentenv's own config
 * dir would only apply when the cwd is that dir, so every shim elsewhere fails
 * with "No version is set for shim".
 */
export function miseTomlPathFor(scope: 'project' | 'user' | undefined, baseDir: string): string {
  return scope === 'user'
    ? path.join(miseGlobalConfigDir(), 'conf.d', 'agentenv.toml')
    : path.join(baseDir, 'mise.toml');
}

/** Header line generateMiseToml writes; identifies a file agentenv owns. */
export const GENERATED_MISE_TOML_HEADER = '# mise.toml - Generated by agentenv';

/**
 * True when `filePath` is a mise.toml agentenv did not generate, so replacing
 * or deleting it would lose the user's own tools, tasks or settings. An
 * unreadable file counts as theirs: ownership can't be confirmed.
 */
export function isUserMiseToml(filePath: string): boolean {
  if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return false;
  try {
    return !fs.readFileSync(filePath, 'utf-8').startsWith(GENERATED_MISE_TOML_HEADER);
  } catch {
    return true;
  }
}

/**
 * Remove the pre-conf.d user-scope `<baseDir>/mise.toml` if agentenv
 * generated it, so it can't linger as a stale config. Returns the deleted
 * path, or null when there was nothing of ours to remove.
 */
export function removeLegacyUserMiseToml(baseDir: string): string | null {
  const legacy = path.join(baseDir, 'mise.toml');
  try {
    if (!fs.readFileSync(legacy, 'utf-8').startsWith(GENERATED_MISE_TOML_HEADER)) return null;
    fs.unlinkSync(legacy);
    return legacy;
  } catch {
    return null;
  }
}

/**
 * Directory where agentenv asks mise to place shims. Shim files are what make
 * the installed tools resolve by name ("difft", "rg", ...) from any shell —
 * PowerShell, cmd, bash or the agents themselves.
 *
 * Precedence mirrors mise: a non-empty, absolute `MISE_SHIMS_DIR` env var wins
 * (mise binds it to the `shims_dir` setting, which must resolve to an absolute
 * path), then a `shims_dir` already in the global config, else the default
 * agentenv writes there (`~/.local/bin`). Honoring the override keeps agentenv's shim-existence checks pointed at the
 * directory mise actually populates instead of the configured default.
 */
export function shimsDir(): string {
  return (
    usableShimsDir(process.env.MISE_SHIMS_DIR) ??
    configuredShimsDir() ??
    path.join(os.homedir(), '.local', 'bin')
  );
}

/** The directory a `shims_dir` value means to mise, or null when mise can't use it. */
export function usableShimsDir(value: string | null | undefined): string | null {
  if (!value || value.trim() === '') return null;
  const expanded = expandHome(value);
  return path.isAbsolute(expanded) ? expanded : null;
}

function configuredShimsDir(): string | null {
  try {
    return usableShimsDir(getShimsDirValue(fs.readFileSync(miseGlobalConfigPath(), 'utf-8')));
  } catch {
    return null; // no global config yet
  }
}

/**
 * mise's global config directory, resolved the same way mise resolves it —
 * `MISE_CONFIG_DIR`, else an absolute `$XDG_CONFIG_HOME/mise`, else
 * `~/.config/mise`. `shims_dir` is a global-only setting: mise strips it from
 * any config it does not consider global and warns ("ignored for security
 * reasons"), so it must land in the file mise actually reads. A custom
 * `XDG_CONFIG_HOME` (common in Linux dotfile setups) otherwise points the two
 * at different directories. agentenv likewise never points `MISE_CONFIG_FILE`
 * at a project `mise.toml` (see {@link miseSpawnOptions}) — doing so would
 * demote this file and re-trigger that warning.
 */
export function miseGlobalConfigDir(): string {
  const override = process.env.MISE_CONFIG_DIR;
  if (override && override.trim() !== '') return expandHome(override);
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'mise');
  return path.join(os.homedir(), '.config', 'mise');
}

export function miseGlobalConfigPath(): string {
  return path.join(miseGlobalConfigDir(), 'config.toml');
}

/**
 * True when a PATH variable entry resolves to the given directory
 * (case-folded on Windows where PATH entries and real paths often differ in
 * case).
 */
export function pathContainsDir(pathVar: string, dir: string): boolean {
  const target = path.resolve(dir);
  const want = process.platform === 'win32' ? target.toLowerCase() : target;
  return pathVar
    .split(path.delimiter)
    .filter((entry) => entry.trim() !== '')
    .some((entry) => {
      const resolved = path.resolve(entry);
      const have = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      return have === want;
    });
}

/** Whether the shims dir (~/.local/bin) is already resolvable from PATH. */
export function shimsDirOnPath(): boolean {
  return pathContainsDir(process.env.PATH ?? '', shimsDir());
}

export interface OutdatedTool {
  tool: string;
  current: string;
  latest: string;
}

/**
 * Parse `mise outdated --json` (an object keyed by tool name with `current` and
 * `latest` versions) into rows. Empty output means nothing is outdated; output
 * that isn't that object returns null, meaning "couldn't tell".
 */
export function parseOutdated(raw: string): OutdatedTool[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const rows: OutdatedTool[] = [];
  for (const [tool, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const { current, latest } = (entry ?? {}) as { current?: unknown; latest?: unknown };
    if (typeof current === 'string' && typeof latest === 'string') {
      rows.push({ tool, current, latest });
    }
  }
  return rows;
}

/** Ask mise which installed tools have a newer version; null when mise couldn't answer. */
export function getOutdatedTools(cwd: string): OutdatedTool[] | null {
  const result = runMiseCaptured(['outdated', '--json'], { cwd, timeoutMs: 60000 });
  return result.status === 0 ? parseOutdated(result.stdout) : null;
}

export interface ShadowedShim {
  binary: string;
  /** The executable that wins over the mise shim. */
  shadowedBy: string;
}

/**
 * Binaries whose first hit on PATH sits *before* the mise shims dir, i.e. the
 * agent runs another copy (WinGet, a bundled `rg.exe`, …) instead of the
 * version agentenv installed. Returns nothing when the shims dir isn't on PATH
 * at all; shimsDirOnPath() reports that separately.
 */
export function findShadowedShims(
  binaries: string[],
  opts: {
    pathEnv: string;
    shimsDir: string;
    platform?: NodeJS.Platform;
    exists?: (file: string) => boolean;
  },
): ShadowedShim[] {
  const win = (opts.platform ?? process.platform) === 'win32';
  const pathApi = win ? path.win32 : path.posix;
  const exists = opts.exists ?? fs.existsSync;
  const norm = (dir: string): string => {
    const resolved = pathApi.resolve(dir);
    return win ? resolved.toLowerCase() : resolved;
  };

  const entries = opts.pathEnv.split(win ? ';' : ':').filter((entry) => entry.trim() !== '');
  const shimsIndex = entries.findIndex((entry) => norm(entry) === norm(opts.shimsDir));
  if (shimsIndex < 0) return [];
  const before = entries.slice(0, shimsIndex);
  const extensions = win ? ['.exe', '.cmd', '.bat', '.com'] : [''];

  const shadowed: ShadowedShim[] = [];
  for (const binary of binaries) {
    const hit = before
      .flatMap((dir) => extensions.map((ext) => pathApi.join(dir, `${binary}${ext}`)))
      .find((candidate) => exists(candidate));
    if (hit) shadowed.push({ binary, shadowedBy: hit });
  }
  return shadowed;
}

/** Runs a PowerShell script with extra env vars; injectable so tests never touch the registry. */
export type PowerShellRunner = (
  script: string,
  env: Record<string, string>,
) => { status: number | null; stdout: string; stderr: string };

const defaultPowerShellRunner: PowerShellRunner = (script, env) => {
  const result = child_process.spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf-8', env: { ...process.env, ...env }, timeout: 15000, windowsHide: true },
  );
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

// Reads/writes the *persistent* per-user PATH (not the process copy). Passing
// the directory through an env var avoids any quoting of the path itself.
// [char]92 is a backslash, so trailing-separator differences don't hide a match.
const ADD_TO_USER_PATH_SCRIPT = [
  '$d = $env:AGENTENV_PATH_DIR',
  "$cur = [Environment]::GetEnvironmentVariable('Path', 'User')",
  "if ($null -eq $cur) { $cur = '' }",
  '$want = $d.TrimEnd([char]92).ToLowerInvariant()',
  "$has = ($cur -split ';' | Where-Object { $_ -ne '' } | ForEach-Object { $_.TrimEnd([char]92).ToLowerInvariant() }) -contains $want",
  "if ($has) { 'present' } else {",
  "  $next = if ($cur) { $cur.TrimEnd(';') + ';' + $d } else { $d }",
  "  [Environment]::SetEnvironmentVariable('Path', $next, 'User')",
  "  'added'",
  '}',
].join('; ');

/**
 * Windows only: append `dir` to the persistent user PATH (idempotent). Opt-in
 * (`apply --fix-path`) because it edits a user-global setting; new terminals
 * pick it up, the current one does not.
 */
export function ensureDirOnWindowsUserPath(
  dir: string,
  platform: string = process.platform,
  run: PowerShellRunner = defaultPowerShellRunner,
): { success: boolean; message: string } {
  if (platform !== 'win32') {
    return { success: true, message: 'PATH: --fix-path only applies on Windows; nothing to do' };
  }
  try {
    const result = run(ADD_TO_USER_PATH_SCRIPT, { AGENTENV_PATH_DIR: dir });
    const out = result.stdout.trim();
    if (result.status === 0 && out === 'present') {
      return { success: true, message: `PATH: ${dir} is already on your user PATH` };
    }
    if (result.status === 0 && out === 'added') {
      return {
        success: true,
        message: `PATH: added ${dir} to your user PATH; open a new terminal for it to take effect`,
      };
    }
    return {
      success: false,
      message: `PATH: could not update the user PATH (exit ${result.status ?? 'null'}): ${(result.stderr || out).trim()}`,
    };
  } catch (err) {
    return {
      success: false,
      message: `PATH: could not update the user PATH: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Line-based insert/update of `shims_dir = "<dir>"` under `[settings]` in a
 * mise config. Surgical on purpose: the global mise config may carry the
 * user's own comments/settings, and a full TOML round-trip would destroy them.
 */
export function upsertShimsDir(content: string, dir: string): string {
  return upsertTomlLine(content, 'settings', 'shims_dir', `shims_dir = "${tomlPath(dir)}"`);
}

/**
 * Extract the `shims_dir` value mise would honor from `[settings]` in a mise
 * config, or null when it is absent. Used by `agentenv doctor`.
 */
export function getShimsDirValue(content: string): string | null {
  return readTomlString(content, 'settings', 'shims_dir');
}

/**
 * Remove the `shims_dir` line that upsertShimsDir writes and, if that leaves
 * the `[settings]` section with no other keys, the section header too ("other
 * keys" means any non-empty line between the header and the next section).
 * Returns the content unchanged when no `shims_dir` line is present. Surgical
 * counterpart to upsertShimsDir, used by `shell-fix --revert`.
 */
export function removeShimsDirValue(content: string): string {
  return removeTomlLine(content, 'settings', 'shims_dir');
}

/**
 * Ensure mise's GLOBAL config declares a shims_dir (one the user already set is
 * kept), and tell the user whether the shims dir is actually on PATH. Idempotent.
 *
 * When `statePath` is given, a change made here is recorded in the shell-fix
 * manifest (agent `mise`) so `agentenv shell-fix --revert` can undo it. The
 * existing manifest's bashExe is preserved when merging so a Tier 0 entry and
 * the mise entry coexist in one apply run without clobbering each other's
 * revert comparison value.
 */
export function ensureGlobalShimsDir(statePath?: string): {
  success: boolean;
  message: string;
} {
  const dir = shimsDir();
  const configPath = miseGlobalConfigPath();
  try {
    fs.mkdirSync(miseGlobalConfigDir(), { recursive: true });
    const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf-8') : '';
    // A working value is the user's choice (or ours from an earlier run): keep it.
    const configured = getShimsDirValue(existing);
    const updated = usableShimsDir(configured) ? existing : upsertShimsDir(existing, dir);
    if (updated !== existing) {
      writeFileWithRetry(configPath, updated);
      if (statePath) {
        recordShimsDirState(configPath, existing, tomlPath(dir), statePath);
      }
    }

    const pathLine = shimsDirOnPath()
      ? `${dir} is on PATH`
      : `Add ${dir} to PATH so the shims resolve (Windows: re-run: agentenv apply --fix-path, or System Properties > Environment Variables > Path)`;
    if (updated !== existing) {
      return {
        success: true,
        message: `mise: set shims_dir in ${configPath}; ${pathLine}`,
      };
    }
    return {
      success: true,
      message: `mise: shims_dir already set (${configured}); ${pathLine}`,
    };
  } catch (err) {
    return {
      success: false,
      message: `Failed to configure mise shims_dir: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Format a path for embedding in a TOML string (mise wants forward slashes). */
function tomlPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Record a mise shims_dir write in the shell-fix manifest, preserving the
 * existing manifest's bashExe so Tier 0 entries keep comparing against the
 * git-bash path they were written with. Advisory: a recording failure must
 * never fail the (already-successful) shims config itself.
 */
function recordShimsDirState(
  configPath: string,
  existing: string,
  setValue: string,
  statePath: string,
): void {
  try {
    const existingState = readShellFixState(statePath);
    writeShellFixState(
      mergeShellFixEntries(
        existingState,
        [
          {
            agent: 'mise',
            file: configPath,
            createdFile: existing === '',
            fields: [{ key: 'shims_dir', previous: getShimsDirValue(existing), set: setValue }],
          },
        ],
        existingState?.bashExe ?? setValue,
      ),
      statePath,
    );
  } catch {
    // Recording is advisory; the fix itself already succeeded.
  }
}

/**
 * Save mise.toml to a file. A file agentenv did not generate is backed up
 * first, and left untouched (this throws) when that isn't possible. Returns
 * the backup path when one was made, otherwise null.
 */
export function saveMiseToml(content: string, outputPath: string): string | null {
  try {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    let backup: string | null = null;
    if (isUserMiseToml(outputPath)) {
      backup = backupBeforeFirstEdit(outputPath);
      if (!backup) {
        throw new Error(
          `the existing file was not generated by agentenv and could not be backed up to ${backupPathFor(outputPath)}; move that backup or the file itself, then retry`,
        );
      }
    }
    const result = writeFileWithVerify(outputPath, content);
    if (!result.success) throw new Error(result.message);
    return backup;
  } catch (err) {
    throw new Error(
      `Failed to save mise.toml: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/**
 * Get list of tools to install from config
 */
export function getToolsToInstall(config: AgentenvConfig): Array<{
  name: string;
  miseName: string;
  version: string;
  tier: number;
}> {
  const tools = config.tools || {};
  const toolKeys = Object.keys(tools) as Array<keyof typeof tools>;

  const result: Array<{
    name: string;
    miseName: string;
    version: string;
    tier: number;
  }> = [];

  for (const key of toolKeys) {
    if (tools[key]) {
      // Skip tools agentenv does not install via mise (see fallbacks.ts)
      if (requiresFallback(key) || isPlatformUnsupported(key)) {
        continue;
      }
      const miseName = MISE_TOOL_NAMES[key] || key;
      result.push({
        name: key,
        miseName,
        version: config.tool_versions?.[key] || PINNED_TOOL_VERSIONS[miseName] || 'latest',
        tier: TOOL_TIERS[key] || 3,
      });
    }
  }

  return result;
}

/**
 * The mise tool names `agentenv update` may safely bump: enabled, non-fallback
 * tools that resolve to `latest`. Pinned tools (rtk's code pin and any
 * `agentenv.toml [tool_versions]` entry) are excluded so `mise up` never moves
 * a version the user (or the hook contract) chose to pin.
 */
export function getUpgradeableTools(config: AgentenvConfig): string[] {
  return getToolsToInstall(config)
    .filter((tool) => tool.version === 'latest')
    .map((tool) => tool.miseName);
}

/**
 * Update mise itself. Unattended (`MISE_YES=1`); surfaces stderr as-is because
 * some install methods (e.g. winget) do not support in-place self-updates and
 * the user must see that instead of a silent no-op.
 */
export async function runMiseSelfUpdate(): Promise<{
  success: boolean;
  output: string;
}> {
  try {
    const result = child_process.spawnSync('mise', ['self-update'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MISE_YES: '1' },
      timeout: 60000,
    });
    const output = (result.stdout || result.stderr || '').trim();
    return { success: result.status === 0, output };
  } catch (err) {
    return {
      success: false,
      output: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Bump the given `mise up` targets to their latest versions within the current
 * config constraints (pins stay put because pinned tools are not passed in).
 */
export async function runMiseUpgrade(
  tools: string[],
  cwd: string,
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void,
  spawnFn: typeof child_process.spawn = child_process.spawn,
): Promise<{
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}> {
  // Async spawn with no fixed time limit, like runMiseInstall: upgrading a
  // full tool list routinely takes minutes, a sync call froze the spinner for
  // all of it, and killing a slow-but-working upgrade at a deadline reported
  // an empty "failed (exit null)".
  return new Promise((resolve) => {
    let child: child_process.ChildProcess;
    try {
      child = spawnFn('mise', ['up', ...tools], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        success: false,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: null,
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf-8').on('data', (chunk: string) => {
      stdout += chunk;
      onOutput?.(chunk, 'stdout');
    });
    child.stderr?.setEncoding('utf-8').on('data', (chunk: string) => {
      stderr += chunk;
      onOutput?.(chunk, 'stderr');
    });
    child.on('error', (err) => {
      resolve({ success: false, stdout, stderr: stderr || err.message, exitCode: null });
    });
    child.on('close', (code) => {
      resolve({ success: code === 0, stdout, stderr, exitCode: code });
    });
  });
}

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');

/**
 * The tools mise reported it could not install, one `spec — reason` line each,
 * pulled from its `ERROR Failed to install <spec>: <reason>` lines. A failed
 * `mise up` otherwise buries the one tool that broke under progress bars for
 * the ones that worked.
 */
export function summarizeMiseFailures(output: string): string[] {
  const failures: string[] = [];
  for (const line of output.replace(ANSI_ESCAPE, '').split(/\r?\n/)) {
    const match = /ERROR\s+Failed to install\s+(\S+?):\s+(.+)$/.exec(line);
    if (match) failures.push(`${match[1]} — ${match[2].trim()}`);
  }
  return failures;
}

/**
 * Uninstall the given tools from the mise store. Each tool name is passed
 * version-less (no `@version`) together with `--all`, removing every installed
 * version of that tool. `--all` is required: without it, mise 2026.x bails with
 * "multiple tools specified, use --all to uninstall all versions" as soon as a
 * named tool has more than one version installed. Surfaces the captured
 * subprocess result like runMiseUpgrade does.
 */
export function runMiseUninstall(
  tools: string[],
  cwd: string = '.',
  miseTomlPath?: string,
): {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
} {
  // Deleting installed tool files can take longer than a metadata query.
  const result = runMiseCaptured(['uninstall', '--all', ...tools], {
    cwd,
    miseTomlPath,
    timeoutMs: 60000,
  });
  return {
    success: result.status === 0,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    exitCode: result.status ?? null,
  };
}

export interface RunMiseCapturedOptions {
  cwd?: string;
  /**
   * Path to the generated project `mise.toml`. Used only to derive the working
   * directory when `cwd` is omitted — mise discovers the file as a local config
   * from there. It is deliberately NOT passed as `MISE_CONFIG_FILE`; see
   * {@link miseSpawnOptions} for why.
   */
  miseTomlPath?: string;
  /**
   * Max time to wait before killing a hung `mise` (a stuck network call would
   * otherwise freeze `status`/`doctor`/`apply` indefinitely). Default 30s
   * covers this funnel's normal callers (--version/which/trust/ls); callers
   * expecting more work (e.g. uninstall) pass a longer one.
   */
  timeoutMs?: number;
}

/**
 * Build the working directory and environment for a mise invocation.
 *
 * `miseTomlPath` selects the directory to run from so mise discovers the
 * generated `mise.toml` as a *local* config. It must never be exported as
 * `MISE_CONFIG_FILE`: mise treats that variable as its **global** config file
 * (`MISE_GLOBAL_CONFIG_FILE` falls back to `MISE_CONFIG_FILE`), so pointing it
 * at a project file demotes the real global config
 * (`~/.config/mise/config.toml`) to a non-global one. mise then strips
 * global-only settings from it — including `shims_dir` — and warns
 * "shims_dir in non-global config ... is ignored for security reasons".
 * Running from the containing directory instead keeps the global config global.
 */
export function miseSpawnOptions(opts: RunMiseCapturedOptions = {}): {
  cwd: string | undefined;
  env: NodeJS.ProcessEnv;
} {
  const cwd = opts.cwd ?? (opts.miseTomlPath ? path.dirname(opts.miseTomlPath) : undefined);
  return { cwd, env: process.env };
}

export interface MiseCapturedOutput {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run a single mise command with args passed as an array (never a
 * string-built command — paths with spaces would break parsing on Windows)
 * and with stderr captured instead of inherited. This is the one funnel every
 * mise capture goes through so a `mise WARN` update notice on stderr can
 * never leak into agentenv's stdout.
 */
export function runMiseCaptured(
  args: string[],
  opts: RunMiseCapturedOptions = {},
): MiseCapturedOutput {
  const { cwd, env } = miseSpawnOptions(opts);
  let result: child_process.SpawnSyncReturns<string>;
  try {
    result = child_process.spawnSync('mise', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      timeout: opts.timeoutMs ?? 30000,
    });
  } catch (err) {
    return {
      status: null,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
  const stderr = result.error ? result.error.message : (result.stderr ?? '');
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr,
  };
}

/**
 * Check if a specific tool is installed via mise
 */
export function isMiseInstalled(): boolean {
  return runMiseCaptured(['--version']).status === 0;
}

/**
 * Get mise version. The probe is silent by construction: it only reads
 * stdout, never surfaces whatever mise may have written to stderr (a
 * `mise WARN release available` update notice is not truth about the
 * installed version, so it is dropped here).
 */
export function getMiseVersion(): string {
  const result = runMiseCaptured(['--version']);
  const version = result.stdout.trim();
  return result.status === 0 && version !== '' ? version : 'unknown';
}

/**
 * Check if a specific tool is installed via mise
 */
export function isToolInstalled(toolName: string): boolean {
  return runMiseCaptured(['which', toolName]).status === 0;
}

/**
 * Install mise itself
 * This should be done by the user before running agentenv
 */
export function ensureMiseInstalled(): {
  success: boolean;
  message: string;
} {
  if (isMiseInstalled()) {
    return {
      success: true,
      message: `mise is already installed (${getMiseVersion()})`,
    };
  }

  return {
    success: false,
    message:
      "mise is not installed. agentenv uses mise to install and manage this project's tools.\n" +
      miseInstallInstructions().join('\n'),
  };
}

/**
 * The literal "Prerequisite: mise X" line, built from a version string so
 * setup/configure/apply all render identically without drifting.
 */
export function prereqLine(version: string): string {
  return `Prerequisite: mise ${version}`;
}

/**
 * The shared "Prerequisite: mise X" string, resolved from the real mise. Both
 * paths that funnel into `apply` (setup/configure) can tell apply "we already
 * printed it" without the line drifting.
 */
export function prereqMessage(): string {
  return prereqLine(getMiseVersion());
}

/**
 * Platform-specific instructions for installing mise, used for self-diagnosis
 * when `mise` is missing from PATH.
 */
export function miseInstallInstructions(): string[] {
  const lines = ['To install mise, run one of the following:'];

  if (process.platform === 'win32') {
    lines.push('  winget install jdx.mise');
    lines.push('  # or: irm https://mise.jdx.dev/install.ps1 | iex');
  } else if (process.platform === 'darwin') {
    lines.push('  brew install mise');
  } else {
    lines.push('  curl https://mise.jdx.dev/install.sh | sh');
  }

  lines.push('Then open a new terminal so `mise` is available on PATH.');
  lines.push('Full docs: https://mise.jdx.dev/getting-started.html');
  return lines;
}

/**
 * Mark the generated mise.toml as trusted so `mise` (and the shims it creates)
 * actually use it in this directory. Idempotent: re-trusting is a no-op success.
 */
export function trustMiseToml(
  miseTomlPath: string,
  cwd: string = '.',
): {
  success: boolean;
  message: string;
} {
  const result = runMiseCaptured(['trust', miseTomlPath], { cwd });
  if (result.status === 0) {
    return { success: true, message: `Trusted ${miseTomlPath} (mise trust)` };
  }
  const detail = (result.stderr || result.stdout || '').trim();
  if (result.status === null && detail) {
    return { success: false, message: `mise trust errored: ${detail}` };
  }
  return {
    success: false,
    message: `mise trust failed (exit ${result.status ?? 'null'}): ${detail}`,
  };
}

/**
 * Turn raw `mise install` output into a truthful one-liner, so "already
 * installed" runs don't imply anything new was fetched.
 */
export function miseInstallOutcome(stdout: string): string {
  const match = stdout.match(/installed (\d+) tools?/);
  if (match) {
    const installed = Number(match[1]);
    if (installed === 0)
      return 'mise install completed (tools already installed, nothing to fetch)';
    return `mise install completed (installed ${installed} tool${installed === 1 ? '' : 's'})`;
  }
  return 'mise install completed';
}

export type ToolResolvability = 'resolvable' | 'needs-new-terminal' | 'manual' | 'missing';

export interface ToolAvailability {
  key: string;
  binary: string;
  onPath: boolean;
  status: ToolResolvability;
}

/**
 * True when a shim file for `binary` exists on disk under `dir` (case-folded,
 * and accepting the .exe/.cmd/.bat suffix Windows shims get). This is what
 * distinguishes "installed, just not on this stale PATH's resolve set" from
 * "not installed at all" — a new terminal picks the shim up from here.
 */
export function shimExistsIn(binary: string, dir: string): boolean {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return false;
  }
  const base = binary.toLowerCase();
  return entries.some((entry) => {
    const name = entry.toLowerCase();
    return (
      name === base || name === `${base}.exe` || name === `${base}.cmd` || name === `${base}.bat`
    );
  });
}

/** Whether the shim for `binary` exists in the common shims dir (~/.local/bin). */
export function shimExists(binary: string): boolean {
  return shimExistsIn(binary, shimsDir());
}

/**
 * The three-state verdict for one binary. `resolvable` means it is on the
 * current PATH; `needs-new-terminal` means it is installed (mise's own store
 * reports it, or a mise shim exists on disk) but the current shell's PATH is
 * stale; `missing` means neither — the only case that is a genuine failure.
 * (`manual` is assigned by `toolAvailabilityClassification` /
 * `verifyToolAvailability`, not here: it marks tools agentenv never hands to
 * mise, so they can never be "missing".)
 */
export function classifyToolResolvability(
  onPath: boolean,
  shimPresent: boolean,
  isWindows: boolean = process.platform === 'win32',
  miseInstalled = false,
): ToolResolvability {
  if (onPath) return 'resolvable';
  // mise's store is authoritative: a tool it reports installed is not
  // "missing" just because this shell cannot resolve it yet. Windows in
  // particular installs project tools without always leaving a shim in the
  // shims dir, which previously made a successful install fail verification.
  if (miseInstalled) return 'needs-new-terminal';
  if (isWindows && shimPresent) return 'needs-new-terminal';
  return 'missing';
}

export function toolResolvability(binary: string): ToolResolvability {
  return classifyToolResolvability(resolveBinary(binary) !== null, shimExists(binary));
}

/**
 * The single per-tool verdict both the write pipelines (`verifyToolAvailability`)
 * and the read-only commands (`status`, `doctor`) use, so they can never drift
 * apart: tools with no mise fallback on this platform are `manual` (agentenv
 * never hands them to mise, so they are never "missing"), and a tool mise
 * reports as installed is `needs-new-terminal`, not drift. `resolveFn` and
 * `shimCheck` honor the injectable dependencies the status command passes in
 * tests so a result cannot depend on the machine the test runs on.
 */
export function toolAvailabilityClassification(
  key: string,
  binary: string,
  installedState: Record<string, InstalledToolState>,
  resolveFn: (binary: string) => string | null = resolveBinary,
  shimCheck: (binary: string) => boolean = shimExists,
): ToolResolvability {
  if (requiresFallback(key) || isPlatformUnsupported(key)) {
    // A tool agentenv never hands to mise (tokei) or can't install on this
    // platform (jless/rga on Windows) may still be present on PATH: e.g.
    // `apt install tokei` → /usr/bin/tokei on Linux. Report it as installed
    // then; only absent ones are "manual / install manually", never drift.
    return resolveFn(binary) !== null ? 'resolvable' : 'manual';
  }
  const miseName = MISE_TOOL_NAMES[key] ?? key;
  const onPath = resolveFn(binary) !== null;
  return classifyToolResolvability(
    onPath,
    shimCheck(binary),
    undefined,
    installedState[miseName]?.installed === true,
  );
}

export interface VerifyToolOptions {
  /** Pre-fetched `mise ls --json` state; fetched lazily from mise when omitted. */
  installedState?: Record<string, InstalledToolState>;
  /** cwd / mise.toml for the lazy `mise ls --json` probe (scope-aware). */
  cwd?: string;
  miseTomlPath?: string;
  /** Injectable PATH resolver; defaults to the real `resolveBinary`. */
  resolveFn?: (binary: string) => string | null;
  /** Injectable shim check; defaults to the real `shimExists`. */
  shimCheck?: (binary: string) => boolean;
}

/**
 * After `mise install`, check which enabled tools actually resolve on PATH so
 * setup/apply can report honestly whether shims are active in this shell. A tool
 * mise reports as installed but that is not on this shell's PATH is classified
 * `needs-new-terminal`, not `missing` — on Windows (and any shell without mise
 * activation) that is the difference between a truthful hint and a false apply
 * failure.
 */
export function verifyToolAvailability(
  config: AgentenvConfig,
  options: VerifyToolOptions = {},
): ToolAvailability[] {
  const installedState =
    options.installedState ??
    getInstalledToolState(undefined, { cwd: options.cwd, miseTomlPath: options.miseTomlPath });
  const tools = config.tools || {};
  const result: ToolAvailability[] = [];
  const resolveFn = options.resolveFn ?? resolveBinary;
  const shimCheck = options.shimCheck ?? shimExists;
  for (const key of TOOL_KEYS) {
    if (tools[key] !== true) continue;
    const binary = BINARY_MAP[key];
    result.push({
      key,
      binary,
      onPath: resolveFn(binary) !== null,
      status: toolAvailabilityClassification(key, binary, installedState, resolveFn, shimCheck),
    });
  }
  return result;
}

export interface VerifyCounts {
  resolvable: number;
  needsNewTerminal: number;
  manual: number;
  missing: number;
}

export function verifyCounts(availability: ToolAvailability[]): VerifyCounts {
  const counts: VerifyCounts = { resolvable: 0, needsNewTerminal: 0, manual: 0, missing: 0 };
  for (const tool of availability) {
    if (tool.status === 'resolvable') counts.resolvable++;
    else if (tool.status === 'needs-new-terminal') counts.needsNewTerminal++;
    else if (tool.status === 'manual') counts.manual++;
    else counts.missing++;
  }
  return counts;
}

/**
 * Shared summary line used by `apply` and `update`. The old
 * "N/M configured tools resolve on PATH" phrasing is kept only as a superset
 * when something is not immediately resolvable.
 */
export function verifySummaryLine(availability: ToolAvailability[]): string {
  const counts = verifyCounts(availability);
  const manual = counts.manual > 0 ? ` / ${counts.manual} manual` : '';
  const base = `Verify: ${counts.resolvable} resolvable / ${counts.needsNewTerminal} need a new terminal${manual} / ${counts.missing} missing`;
  if (counts.needsNewTerminal + counts.missing > 0) {
    return `${base} — ${counts.resolvable}/${availability.length} configured tools resolve on PATH now`;
  }
  return base;
}

/** One line per tool, symbol-prefixed (commands add their own indentation). */
export function toolAvailabilityLine(tool: ToolAvailability): string {
  if (tool.status === 'resolvable') return `${successGlyph()} ${tool.binary} (${tool.key})`;
  if (tool.status === 'needs-new-terminal') {
    return `~ ${tool.binary} (${tool.key}) — installed; open a new terminal`;
  }
  if (tool.status === 'manual') {
    return `- ${tool.binary} (${tool.key}) — not managed by mise; install manually`;
  }
  return `${failGlyph()} ${tool.binary} (${tool.key}) — not installed (mise install did not produce it)`;
}

/**
 * Whether the activation hint should be shown at all: only when at least one
 * tool is installed-but-stale or missing. Emitted once per run by the caller.
 */
export function verifyHintNeeded(availability: ToolAvailability[]): boolean {
  return availability.some(
    (tool) => tool.status === 'needs-new-terminal' || tool.status === 'missing',
  );
}

/**
 * Concise, actionable guidance for the case where tools are installed via mise
 * but are not yet resolvable from the current shell.
 */
export function miseActivationHint(): string {
  if (process.platform === 'win32') {
    return [
      'Tools ARE installed via mise and resolve inside this project (shims in ~/.local/bin).',
      "If one still isn't found: open a NEW terminal in this project, or run `mise trust` + `mise install`, or `mise use -g <tool>`.",
    ].join('\n');
  }
  return [
    'Enable mise in your shell so tools resolve on PATH: add `eval "$(mise activate bash)"` to ~/.bashrc (or `mise activate zsh` for zsh).',
    'Then start a new terminal.',
  ].join('\n');
}

/**
 * Patterns that indicate an interactive acceptance prompt (EULA/license) in
 * install output. Detected so the user is told *which* tool wants acceptance
 * with a one-line instruction instead of a deadlocked/hung non-interactive run.
 */
export const EULA_PROMPT_PATTERNS: RegExp[] = [
  /\beula\b/i,
  /accept.*(?:license|terms|eula)/i,
  /\by\/n\b/i,
  /\bpress\s+(?:enter|y)\b/i,
];

/**
 * Known tools whose first install asks for a EULA. Keyed by tool name the same
 * way `verifyToolAvailability` keys tools (data-driven; never blanket-pipe
 * `yes` into a blind install).
 */
export const EULA_TOOL_NAMES: string[] = ['gitleaks'];

/** Printed before `mise install` when a known EULA-gated tool is enabled. Never auto-accepts. */
export function eulaPreflightHint(config: AgentenvConfig): string {
  const tools = config.tools || {};
  const flagged = EULA_TOOL_NAMES.filter((name) => tools[name as keyof typeof tools] === true);
  if (flagged.length === 0) return '';
  const tool = flagged[0];
  return `${tool} requires accepting a EULA on first install — run \`mise install ${tool}\` in an interactive terminal and accept it, then re-run \`agentenv apply\`.`;
}

/**
 * Printed instead of silently dropping enabled tools that mise cannot
 * install at all on this platform (see PLATFORM_UNSUPPORTED_TOOLS) — without
 * this, `generateMiseToml`/`getToolsToInstall` quietly excluding them would
 * leave the user thinking those tools installed when they never even ran.
 */
export function platformUnsupportedHint(config: AgentenvConfig): string {
  const tools = config.tools || {};
  const skipped = TOOL_KEYS.filter((key) => tools[key] === true && isPlatformUnsupported(key));
  if (skipped.length === 0) return '';
  return `Skipped on ${process.platform} (no mise backend supports it here): ${skipped.join(', ')}`;
}

export interface EulaDetection {
  eulaTools: string[];
  eulaHint: string;
}

/** Detect a likely interactive-acceptance prompt in captured install output. */
export function detectEulaPrompt(stdout: string, stderr: string): EulaDetection {
  const combined = `${stdout}\n${stderr}`;
  const prompted = EULA_PROMPT_PATTERNS.some((pattern) => pattern.test(combined));
  if (!prompted) return { eulaTools: [], eulaHint: '' };
  const tool = EULA_TOOL_NAMES.find((name) => combined.toLowerCase().includes(name));
  if (tool) {
    return {
      eulaTools: [tool],
      eulaHint: `gitleaks requires accepting a EULA on first install — run \`mise install ${tool}\` in an interactive terminal and accept it, then re-run \`agentenv apply\`.`,
    };
  }
  return {
    eulaTools: [],
    eulaHint:
      'mise install wants an interactive acceptance — run `mise install` in an interactive terminal and accept it, then re-run `agentenv apply`.',
  };
}

export interface MiseInstallResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  /** Tools (from EULA_TOOL_NAMES) whose EULA likely needs accepting. */
  eulaTools: string[];
  /** One-line instruction for the acceptance case; empty when no prompt. */
  eulaHint: string;
}

/**
 * Run mise install
 * Installs all tools listed in mise.toml
 *
 * Runs via async `spawn` (not `spawnSync`): `mise install` can take tens of
 * seconds (downloading/extracting many tools), and a sync call would block
 * the whole Node event loop for that entire duration — freezing any ora
 * spinner (which redraws via a timer) and delaying every captured line of
 * output until the process exits. `onOutput`, when given, is called with
 * each chunk as it arrives so a caller can stream mise's own progress output
 * live instead of only seeing it after install finishes.
 */
export async function runMiseInstall(
  miseTomlPath: string,
  cwd: string = '.',
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void,
): Promise<MiseInstallResult> {
  const { cwd: spawnCwd, env } = miseSpawnOptions({ cwd, miseTomlPath });
  return new Promise<MiseInstallResult>((resolve) => {
    let child: child_process.ChildProcess;
    try {
      child = child_process.spawn('mise', ['install'], {
        cwd: spawnCwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        success: false,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: null,
        eulaTools: [],
        eulaHint: '',
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf-8').on('data', (chunk: string) => {
      stdout += chunk;
      onOutput?.(chunk, 'stdout');
    });
    child.stderr?.setEncoding('utf-8').on('data', (chunk: string) => {
      stderr += chunk;
      onOutput?.(chunk, 'stderr');
    });
    child.on('error', (err) => {
      resolve({
        success: false,
        stdout,
        stderr: stderr || err.message,
        exitCode: null,
        eulaTools: [],
        eulaHint: '',
      });
    });
    child.on('close', (code) => {
      const eula = detectEulaPrompt(stdout, stderr);
      resolve({
        success: code === 0,
        stdout,
        stderr,
        exitCode: code,
        eulaTools: eula.eulaTools,
        eulaHint: eula.eulaHint,
      });
    });
  });
}

export interface InstalledToolState {
  installed: boolean;
  versions: string[];
}

/**
 * Parse `mise ls --json` output into installed-tool state, or `null` when the
 * output is not valid JSON in a recognizable shape. mise's real output is an
 * object keyed by tool name mapping to entries like `{version, install_path,
 * installed, active}`; declared-but-uninstalled tools still appear with
 * `installed: false`. A legacy `[{name, version}]` array shape is tolerated
 * so an older/downgraded mise cannot silently regress the caller to "nothing
 * installed". Callers that mutate the store must fail closed on `null` —
 * unrecognized output is never evidence that nothing is installed.
 */
export function parseInstalledToolState(raw: string): Record<string, InstalledToolState> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const state: Record<string, InstalledToolState> = {};
  if (Array.isArray(parsed)) {
    for (const item of parsed as Array<{ name?: string; version?: string }>) {
      if (typeof item?.name !== 'string') continue;
      const entry = (state[item.name] ??= { installed: true, versions: [] });
      if (typeof item.version === 'string') entry.versions.push(item.version);
    }
    return state;
  }

  if (parsed && typeof parsed === 'object') {
    for (const [name, entries] of Object.entries(parsed as Record<string, unknown>)) {
      const list = Array.isArray(entries)
        ? (entries as Array<{ version?: string; installed?: boolean }>)
        : [];
      state[name] = {
        installed: list.some((entry) => entry.installed === true),
        versions: list
          .map((entry) => (typeof entry.version === 'string' ? entry.version : ''))
          .filter((version) => version !== ''),
      };
    }
    return state;
  }

  return null;
}

/**
 * Tolerant installed-tool state view for read-only callers: unlike
 * `parseInstalledToolState`, unparseable or unrecognized `mise ls --json`
 * output (or an absent mise) yields an empty map rather than `null`.
 */
export function getInstalledToolState(
  raw?: string,
  opts: RunMiseCapturedOptions = {},
): Record<string, InstalledToolState> {
  return parseInstalledToolState(raw ?? runMiseCaptured(['ls', '--json'], opts).stdout) ?? {};
}
