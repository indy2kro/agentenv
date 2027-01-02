import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import { AGENT_COMMANDS, isAgentInstalled } from '../adapters/detect.js';
import {
  isQuiet,
  LOGO,
  resolveResultLine,
  setQuietEnabled,
  shouldPrintBanner,
} from '../ui/output.js';
import type { ResultBoxContent } from '../ui/output.js';
import { theme } from '../ui/theme.js';
import {
  BINARY_MAP,
  getEnabledAgents,
  loadConfig,
  TOOL_KEYS,
  validateConfig,
} from '../config/schema.js';
import type { AgentKey } from '../config/schema.js';
import {
  findConfigPath,
  findConfigPathInScope,
  parseScopeFlag,
  userConfigDir,
} from '../config/scopes.js';
import type { ScopeValue } from '../config/scopes.js';
import {
  bashExecutable,
  checkAgentShellConfiguration,
  detectShell,
  generateGitBashPathAddition,
  gitInstallRoot,
  NATIVE_UNIX_TOOLS,
  preferredGitBashLauncher,
  readPersistentWindowsPath,
  resolveOnWindowsPath,
} from '../shell/detector.js';
import {
  getInstalledToolState,
  getMiseVersion,
  getShimsDirValue,
  isMiseInstalled,
  MISE_TOOL_NAMES,
  miseGlobalConfigPath,
  miseTomlPathFor,
  runMiseCaptured,
  miseInstallInstructions,
  PINNED_TOOL_VERSIONS,
  shimsDir,
  shimsDirOnPath,
  findShadowedShims,
  toolAvailabilityClassification,
  usableShimsDir,
} from '../toolchain/mise.js';
import { checkRtkInstallation } from '../toolchain/rtk.js';
import { requestedInstructionFiles } from '../generate/agentsmd.js';
import { userScopeInstructionFiles } from './apply.js';
import { expandHome } from '../utils/paths.js';

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorItem {
  status: DoctorStatus;
  label: string;
  detail: string;
  /** A command that fixes this item, for scripts and agents; absent when there isn't one. */
  fix?: string;
}

export interface DoctorSection {
  title: string;
  items: DoctorItem[];
}

const STATUS_COLOR: Record<DoctorStatus, (text: string) => string> = {
  ok: theme.ok,
  warn: theme.warn,
  fail: theme.fail,
};

export interface DoctorJson {
  command: 'doctor';
  status: 'ok' | 'fail';
  exitCode: 0 | 1;
  sections: DoctorSection[];
}

export function doctorToJson(sections: DoctorSection[]): DoctorJson {
  const hasFail = sections.some((section) => section.items.some((item) => item.status === 'fail'));
  return {
    command: 'doctor',
    status: hasFail ? 'fail' : 'ok',
    exitCode: hasFail ? 1 : 0,
    sections,
  };
}

/**
 * Narrow the report to one section by 1-based index or title prefix.
 * Returns undefined when nothing matches (the caller reports the error).
 */
export function filterDoctorSections(
  sections: DoctorSection[],
  ref: string,
): DoctorSection[] | undefined {
  const index = Number(ref);
  if (Number.isInteger(index) && index >= 1 && index <= sections.length) {
    return [sections[index - 1]];
  }
  const matched = sections.filter((section) =>
    section.title.toLowerCase().startsWith(ref.toLowerCase()),
  );
  return matched.length > 0 ? matched : undefined;
}

export function renderDoctor(
  sections: DoctorSection[],
  options: { includeHeading?: boolean } = {},
): string {
  const lines: string[] = [];
  if (options.includeHeading !== false) {
    lines.push(`\n${theme.heading(LOGO)}\n`);
  }
  for (const section of sections) {
    lines.push(theme.bold(section.title));
    for (const item of section.items) {
      const glyph = item.status === 'ok' ? '[ok]  ' : item.status === 'warn' ? '[warn]' : '[fail]';
      lines.push(
        `  ${STATUS_COLOR[item.status](glyph)} ${item.label}${item.detail ? ` — ${item.detail}` : ''}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

function norm(p: string): string {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

/**
 * Whether a section whose static title starts with `label` should be built,
 * given the raw --section filter. Only skippable for a name-based filter — a
 * numeric (index-based) filter can't be resolved without building the
 * (conditionally-present-RTK-section) list first, so those still gather
 * everything, correctly if not faster.
 */
export function wantsDoctorSection(sectionFilter: string | undefined, label: string): boolean {
  if (sectionFilter === undefined || /^\d+$/.test(sectionFilter)) return true;
  return label.toLowerCase().startsWith(sectionFilter.toLowerCase());
}

/**
 * Injectable seams for gatherDoctor(), every one of which touches this real
 * machine (mise, git bash, config files, agent binaries) when left at its
 * default — the reason this function had close to no direct test coverage.
 * Tests override just enough of these to force each section down a specific
 * branch deterministically, independent of what happens to be installed on
 * whichever machine runs the suite.
 */
export interface GatherDoctorDeps {
  detectShell?: typeof detectShell;
  existsSync?: typeof fs.existsSync;
  readFileSync?: typeof fs.readFileSync;
  isMiseInstalled?: typeof isMiseInstalled;
  getMiseVersion?: typeof getMiseVersion;
  miseGlobalConfigPath?: typeof miseGlobalConfigPath;
  shimsDir?: typeof shimsDir;
  shimsDirOnPath?: typeof shimsDirOnPath;
  findShadowedShims?: typeof findShadowedShims;
  /** Whether `mise which <binary>` resolves, i.e. the install really provides an executable. */
  miseProvidesExecutable?: (binary: string, cwd: string) => boolean;
  findConfigPath?: typeof findConfigPath;
  userConfigDir?: typeof userConfigDir;
  loadConfig?: typeof loadConfig;
  getInstalledToolState?: typeof getInstalledToolState;
  toolAvailabilityClassification?: typeof toolAvailabilityClassification;
  checkRtkInstallation?: typeof checkRtkInstallation;
  isAgentInstalled?: typeof isAgentInstalled;
  platform?: NodeJS.Platform;
  readPersistentPath?: () => string | undefined;
  checkAgentShellConfiguration?: typeof checkAgentShellConfiguration;
}

/** Agents whose Tier 0 fix writes a per-user shell override (see detector.ts). */
const SHELL_MANAGED_AGENTS: AgentKey[] = ['claude_code', 'codex_cli', 'opencode'];

const SHELL_FIX_HINT = 'run `agentenv apply --shell-fix always`';

/**
 * How GNU tools resolve for agents that run commands through PowerShell/cmd
 * rather than Git Bash, using the persistent PATH a fresh Windows shell gets.
 * Windows' own find.exe winning is expected (Git's dirs belong after
 * System32 so cmd keeps working) and only noted, never warned about.
 */
export function nativeUnixToolsItem(
  gitBashPath: string,
  pathVar: string,
  exists: (candidate: string) => boolean,
  pathExt: string | undefined = process.env.PATHEXT,
): DoctorItem {
  // win32 semantics on every host, so this is testable off Windows.
  const winNorm = (p: string): string => path.win32.normalize(p).toLowerCase();
  const root = gitInstallRoot(gitBashPath);
  const gitDirs = root
    ? [
        path.win32.join(root, 'usr', 'bin'),
        path.win32.join(root, 'mingw64', 'bin'),
        path.win32.join(root, 'bin'),
      ].map(winNorm)
    : [];
  const missing: string[] = [];
  const shadowed: string[] = [];
  const shadowingDirs = new Set<string>();
  const notes: string[] = [];
  for (const tool of NATIVE_UNIX_TOOLS) {
    const resolved = resolveOnWindowsPath(tool, pathVar, pathExt, exists);
    if (!resolved) {
      missing.push(tool);
      continue;
    }
    const dir = winNorm(path.win32.dirname(resolved));
    if (gitDirs.includes(dir)) continue;
    if (tool === 'find' && /\\windows\\system32$/.test(dir)) {
      notes.push('find → Windows find.exe (expected; agents should use fd)');
      continue;
    }
    shadowed.push(`${tool} → ${resolved}`);
    shadowingDirs.add(path.win32.dirname(resolved));
  }

  const label = 'Unix tools in PowerShell/cmd';
  if (missing.length === 0 && shadowed.length === 0) {
    return {
      status: 'ok',
      label,
      detail: ['resolve to Git for Windows', ...notes].join('; '),
    };
  }
  const problems = [...shadowed, ...(missing.length > 0 ? [`missing: ${missing.join(', ')}`] : [])];
  const addition = generateGitBashPathAddition(gitBashPath);
  const onPath = new Set(pathVar.split(';').map((entry) => winNorm(entry.trim())));
  const gitOnPath = addition !== '' && addition.split(';').every((dir) => onPath.has(winNorm(dir)));
  let fix: string;
  if (gitOnPath && shadowingDirs.size > 0) {
    // Git's dirs are already there, just later: adding them again won't help.
    fix = `Git's dirs are on PATH but come after ${[...shadowingDirs].join(', ')} — remove or move those entries (system PATH is searched before user PATH)`;
  } else if (addition) {
    fix = `add ${addition} to your user PATH (after System32) for agents not routed to Git Bash`;
  } else {
    fix = "add Git for Windows' usr\\bin to your user PATH for agents not routed to Git Bash";
  }
  return { status: 'warn', label, detail: [...problems, ...notes, fix].join('; ') };
}

/** Whether an agent's configured shell (Tier 0 override) actually works. */
export function agentShellItem(
  agent: AgentKey,
  info: { isConfigured: boolean; shell?: string },
  exists: (candidate: string) => boolean,
): DoctorItem {
  const label = `${agent} shell`;
  if (!info.isConfigured || !info.shell) {
    return { status: 'warn', label, detail: `not pointed at Git Bash — ${SHELL_FIX_HINT}` };
  }
  if (!exists(info.shell)) {
    return { status: 'warn', label, detail: `${info.shell} does not exist — ${SHELL_FIX_HINT}` };
  }
  const launcher = preferredGitBashLauncher(info.shell, exists);
  if (launcher) {
    return {
      status: 'warn',
      label,
      detail: `${info.shell} is the raw MSYS bash (GNU tools missing from non-login shells); switch to ${launcher} — ${SHELL_FIX_HINT}`,
    };
  }
  return { status: 'ok', label, detail: info.shell };
}

/** The deps that make `doctor --scope <scope>` inspect that scope; none without a scope. */
export function scopedDoctorDeps(scope: ScopeValue | undefined): GatherDoctorDeps {
  return scope ? { findConfigPath: () => findConfigPathInScope(scope) } : {};
}

export function gatherDoctor(sectionFilter?: string, deps: GatherDoctorDeps = {}): DoctorSection[] {
  const detectShellFn = deps.detectShell ?? detectShell;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const readFileSync = deps.readFileSync ?? fs.readFileSync;
  const isMiseInstalledFn = deps.isMiseInstalled ?? isMiseInstalled;
  const getMiseVersionFn = deps.getMiseVersion ?? getMiseVersion;
  const miseGlobalConfigPathFn = deps.miseGlobalConfigPath ?? miseGlobalConfigPath;
  const shimsDirFn = deps.shimsDir ?? shimsDir;
  const shimsDirOnPathFn = deps.shimsDirOnPath ?? shimsDirOnPath;
  const findShadowedShimsFn = deps.findShadowedShims ?? findShadowedShims;
  const miseProvidesExecutableFn =
    deps.miseProvidesExecutable ??
    ((binary: string, cwd: string): boolean =>
      runMiseCaptured(['which', binary], { cwd }).status === 0);
  const findConfigPathFn = deps.findConfigPath ?? findConfigPath;
  const userConfigDirFn = deps.userConfigDir ?? userConfigDir;
  const loadConfigFn = deps.loadConfig ?? loadConfig;
  const getInstalledToolStateFn = deps.getInstalledToolState ?? getInstalledToolState;
  const toolAvailabilityClassificationFn =
    deps.toolAvailabilityClassification ?? toolAvailabilityClassification;
  const checkRtkInstallationFn = deps.checkRtkInstallation ?? checkRtkInstallation;
  const isAgentInstalledFn = deps.isAgentInstalled ?? isAgentInstalled;
  const platform = deps.platform ?? process.platform;
  const readPersistentPathFn = deps.readPersistentPath ?? readPersistentWindowsPath;
  const checkAgentShellFn = deps.checkAgentShellConfiguration ?? checkAgentShellConfiguration;

  const sections: DoctorSection[] = [];
  const wants = (label: string): boolean => wantsDoctorSection(sectionFilter, label);

  // System level
  const configPath = findConfigPathFn();
  let configuredGitBash: string | undefined;
  try {
    configuredGitBash = configPath
      ? loadConfigFn(configPath, { layerUserConfig: true }).tier0?.git_bash_path
      : undefined;
  } catch {
    // An unreadable config is reported in the Config section.
  }
  const shell = detectShellFn(undefined, configuredGitBash);
  const system: DoctorItem[] = [
    { status: 'ok', label: 'OS', detail: `${process.platform} (${process.arch})` },
  ];
  system.push({ status: 'ok', label: 'Shell', detail: shell.currentShell });
  if (platform === 'win32') {
    const bashExe = shell.gitBashPath ? bashExecutable(shell.gitBashPath, existsSync) : undefined;
    if (shell.gitBashPath && bashExe && existsSync(bashExe)) {
      system.push({ status: 'ok', label: 'Git Bash', detail: bashExe });
      const persistentPath = readPersistentPathFn();
      if (persistentPath !== undefined) {
        system.push(nativeUnixToolsItem(shell.gitBashPath, persistentPath, existsSync));
      }
    } else {
      system.push({
        status: 'fail',
        label: 'Git Bash',
        detail: configuredGitBash
          ? `no bash.exe at tier0.git_bash_path (${configuredGitBash}) — correct it or remove it to autodetect`
          : 'not found — install Git for Windows so agents get a real POSIX shell',
      });
    }
  }
  sections.push({ title: 'System', items: system });

  // Mise + shims
  const miseItems: DoctorItem[] = [];
  if (isMiseInstalledFn()) {
    miseItems.push({ status: 'ok', label: 'mise', detail: getMiseVersionFn() });
  } else {
    miseItems.push({
      status: 'fail',
      label: 'mise',
      detail: 'not on PATH',
    });
    miseItems.push({
      status: 'fail',
      label: 'Install',
      detail: miseInstallInstructions().join(' '),
    });
    sections.push({ title: 'Mise', items: miseItems });
    return sections;
  }

  const globalConfigPath = miseGlobalConfigPathFn();
  let globalConfig: string | null = null;
  if (existsSync(globalConfigPath)) globalConfig = readFileSync(globalConfigPath, 'utf-8');
  const shimsValue = globalConfig === null ? null : getShimsDirValue(globalConfig);
  const expected = norm(shimsDirFn());
  const configuredShims = usableShimsDir(shimsValue);
  if (configuredShims && norm(configuredShims) === expected) {
    miseItems.push({ status: 'ok', label: 'shims_dir', detail: shimsDirFn() });
  } else if (configuredShims) {
    // apply keeps a working value, so only the user can settle this one.
    miseItems.push({
      status: 'fail',
      label: 'shims_dir',
      detail: `${configuredShims} in ${globalConfigPath}, but MISE_SHIMS_DIR points to ${shimsDirFn()} — make them match or unset MISE_SHIMS_DIR`,
    });
  } else {
    miseItems.push({
      status: 'fail',
      label: 'shims_dir',
      detail: `not set to ${shimsDirFn()} in ${globalConfigPath} — run \`agentenv apply\``,
      fix: 'agentenv apply',
    });
  }
  miseItems.push({
    status: shimsDirOnPathFn() ? 'ok' : 'warn',
    label: 'shims on PATH',
    detail: shimsDirOnPathFn()
      ? shimsDirFn()
      : `${shimsDirFn()} is not on PATH — add it so the shims resolve`,
  });
  sections.push({ title: 'Mise', items: miseItems });

  // Config
  if (!configPath) {
    sections.push({
      title: 'Config',
      items: [
        {
          status: 'warn',
          label: 'agentenv.toml',
          detail: 'not found — run `agentenv setup` to create one',
        },
      ],
    });
    return sections;
  }

  const scope =
    norm(configPath) === norm(path.join(userConfigDirFn(), 'agentenv.toml')) ? 'user' : 'project';
  const configItems: DoctorItem[] = [
    { status: 'ok', label: 'file', detail: `${configPath} (${scope} scope)` },
  ];

  let config;
  // Without the user layer: what apply generates the committed files from.
  let fileConfig;
  try {
    config = loadConfigFn(configPath, { layerUserConfig: true });
    fileConfig = loadConfigFn(configPath);
  } catch (error) {
    configItems.push({
      status: 'fail',
      label: 'validity',
      detail: error instanceof Error ? error.message : String(error),
    });
    sections.push({ title: 'Config', items: configItems });
    return sections;
  }
  const report = validateConfig(config);
  if (report.errors.length > 0) {
    configItems.push({ status: 'fail', label: 'validity', detail: report.errors.join('; ') });
  } else {
    configItems.push({ status: 'ok', label: 'validity', detail: 'no errors' });
  }
  for (const warning of report.warnings) {
    configItems.push({ status: 'warn', label: 'warning', detail: warning });
  }
  sections.push({ title: 'Config', items: configItems });

  // Tools — the section (and its title, which needs no probing) is always
  // present, but the actual mise probing (getInstalledToolState, one call
  // per configured tool) only runs when this section could be selected —
  // skipped entirely otherwise. A skipped section's items are never
  // shown: --section always resolves by title, and a non-matching section's
  // contents are discarded by filterDoctorSections below.
  const tools = config.tools ?? {};
  const enabledTools = TOOL_KEYS.filter((key) => tools[key] === true);
  const toolItems: DoctorItem[] = [];
  if (wants('Tools')) {
    // Same verdict as apply's verify step: a tool apply itself skips (no
    // mise fallback on this platform) or installs-but-needs-a-fresh-shell is
    // never a doctor failure here, only a genuinely-missing one is.
    const installedState = getInstalledToolStateFn();
    for (const key of enabledTools) {
      const binary = BINARY_MAP[key];
      const status = toolAvailabilityClassificationFn(key, binary, installedState);
      const item: DoctorItem = { status: 'ok', label: `${binary} (${key})`, detail: '' };
      if (status === 'needs-new-terminal') {
        item.status = 'warn';
        if (miseProvidesExecutableFn(binary, path.dirname(configPath))) {
          item.detail = 'installed via mise; open a new terminal';
        } else {
          // mise lists it as installed but `mise which` finds nothing to run (e.g. an
          // upstream package whose Windows asset has no .exe), so a new terminal
          // would never fix it.
          const miseName = MISE_TOOL_NAMES[key] || key;
          item.detail = `mise lists it as installed but provides no executable (\`mise which ${binary}\` fails), so a new terminal will not help; reinstall with \`mise install --force ${miseName}\`, and if that fails too the package is broken for this platform: \`agentenv remove ${key}\``;
          item.fix = `mise install --force ${miseName}`;
        }
      } else if (status === 'manual') {
        // Not actionable by agentenv (e.g. tokei, or rga/jless on Windows), so it
        // must not keep the whole report at 'warn' forever.
        item.detail = 'not managed by mise; install manually if you want it';
      } else if (status === 'missing') {
        item.status = 'fail';
        // A tool only the user config enables is installed from there.
        const userScope = scope === 'user' || fileConfig.tools?.[key] !== true;
        item.detail = userScope
          ? 'not on PATH — run `agentenv apply --scope user`'
          : 'not on PATH — run `mise install` in this project';
        item.fix = userScope ? 'agentenv apply --scope user' : 'agentenv apply';
      }
      toolItems.push(item);
    }
    // mise's own `doctor` warns about this; without it every tool above can read
    // [ok] while the agent actually runs a different copy of it.
    const shadowed = findShadowedShimsFn(
      enabledTools.map((key) => BINARY_MAP[key]),
      { pathEnv: process.env.PATH ?? '', shimsDir: shimsDirFn() },
    );
    if (shadowed.length > 0) {
      const shown = shadowed.slice(0, 5).map((s) => `${s.binary} → ${s.shadowedBy}`);
      const more =
        shadowed.length > shown.length ? `, +${shadowed.length - shown.length} more` : '';
      toolItems.push({
        status: 'warn',
        label: 'PATH order',
        detail: `${shadowed.length} tool(s) resolve to another copy before the mise shims: ${shown.join('; ')}${more} — move ${shimsDirFn()} earlier in PATH`,
      });
    }
  }
  sections.push({
    title: `Tools (${enabledTools.length} configured)`,
    items:
      toolItems.length > 0
        ? toolItems
        : [{ status: 'warn', label: 'none', detail: 'no tools enabled' }],
  });

  // RTK — every agent's hook depends on it, and RTK.md itself warns about a
  // name collision with the unrelated "reachingforthejack/rtk" (Rust Type
  // Kit), so this is worth its own check rather than folding into Tools.
  // The section's presence still only depends on config, not on --section;
  // only the rtk subprocess probing is skippable.
  if (config.rtk?.enabled === true || tools.rtk === true) {
    const rtkItems: DoctorItem[] = [];
    if (wants('RTK')) {
      const rtkInfo = checkRtkInstallationFn(path.dirname(configPath));
      if (!rtkInfo.resolvedPath) {
        rtkItems.push({
          status: 'fail',
          label: 'rtk',
          detail: 'not found via `mise which rtk` or on PATH — run `agentenv apply`',
          fix: 'agentenv apply',
        });
      } else {
        rtkItems.push({ status: 'ok', label: 'rtk', detail: rtkInfo.resolvedPath });
        const pinned = config.tool_versions?.rtk ?? PINNED_TOOL_VERSIONS.rtk;
        if (rtkInfo.version) {
          const detail =
            pinned && !rtkInfo.version.includes(pinned)
              ? `${rtkInfo.version} (agentenv pins ${pinned})`
              : rtkInfo.version;
          rtkItems.push({ status: 'ok', label: 'version', detail });
        } else {
          rtkItems.push({ status: 'warn', label: 'version', detail: '`rtk --version` failed' });
        }
        rtkItems.push({
          status: rtkInfo.gainOk ? 'ok' : 'fail',
          label: 'rtk gain',
          detail: rtkInfo.gainOk
            ? 'responds correctly'
            : "failed — this may be the unrelated 'reachingforthejack/rtk' (Rust Type Kit), not agentenv's rtk; see RTK.md",
        });
      }
    }
    sections.push({ title: 'RTK', items: rtkItems });
  }

  // Agents — the per-agent isAgentInstalled() probes (each a subprocess
  // spawn) are skipped entirely when --section filters elsewhere;
  // the section itself, and its cheap title (just enabled-agent count), are
  // always present.
  const agents = getEnabledAgents(config);
  const agentItems: DoctorItem[] = [];
  if (wants('Agents')) {
    for (const agent of agents) {
      const installed = isAgentInstalledFn(agent as AgentKey);
      agentItems.push({
        status: installed ? 'ok' : 'warn',
        label: `${agent} (${AGENT_COMMANDS[agent as AgentKey][0]})`,
        detail: installed
          ? ''
          : 'CLI not found on PATH — install it or disable the agent in config',
        // Installing it is the other way out, but only disabling is a command agentenv owns.
        ...(installed
          ? {}
          : {
              fix: `agentenv remove ${agent}${config.scope === 'user' ? ' --scope user' : ''}`,
            }),
      });
      if (platform === 'win32' && SHELL_MANAGED_AGENTS.includes(agent as AgentKey)) {
        agentItems.push(
          agentShellItem(agent as AgentKey, checkAgentShellFn(agent as AgentKey), existsSync),
        );
      }
    }
  }
  sections.push({
    title: `Agents (${agents.length} enabled)`,
    items:
      agentItems.length > 0
        ? agentItems
        : [{ status: 'warn', label: 'none', detail: 'no agents enabled' }],
  });

  // Generated files — what `apply` wrote and agents actually read. `status`
  // reports the same drift; agents are pointed at `doctor --json`, so it has
  // to see a stripped managed block or a missing custom binary too.
  const baseDir = config.scope === 'user' ? userConfigDirFn() : path.dirname(configPath);
  const applyFix = config.scope === 'user' ? 'agentenv apply --scope user' : 'agentenv apply';
  const marker = fileConfig.generate?.marker_start ?? '<!-- agentenv-managed-start -->';
  const generated: Array<{ label: string; file: string; managed: boolean }> = [
    { label: 'mise.toml', file: miseTomlPathFor(config.scope, baseDir), managed: false },
    ...requestedInstructionFiles(fileConfig).map((name) => ({
      label: name,
      file: path.join(baseDir, name),
      managed: true,
    })),
    ...userScopeInstructionFiles(config, baseDir, {}).map((entry) => ({
      label: entry.path,
      file: entry.path,
      managed: true,
    })),
  ];
  sections.push({
    title: `Generated files (${generated.length})`,
    items: generated.map(({ label, file, managed }): DoctorItem => {
      if (!existsSync(file)) {
        return { status: 'warn', label, detail: `missing — run \`${applyFix}\``, fix: applyFix };
      }
      let content = '';
      try {
        content = String(readFileSync(file, 'utf-8'));
      } catch {
        // Unreadable counts as having no managed block below.
      }
      if (managed && !content.includes(marker)) {
        return {
          status: 'warn',
          label,
          detail: `present but has no agentenv managed block — run \`${applyFix}\``,
          fix: applyFix,
        };
      }
      return { status: 'ok', label, detail: file };
    }),
  });

  const installedCustom = (config.custom_tools ?? []).filter((tool) => tool.already_installed);
  if (installedCustom.length > 0) {
    sections.push({
      title: `Custom tools (${installedCustom.length})`,
      items: installedCustom.map((tool): DoctorItem => {
        const where =
          platform === 'win32'
            ? tool.path_windows
            : platform === 'darwin'
              ? tool.path_macos
              : tool.path_linux;
        return where && existsSync(expandHome(where))
          ? { status: 'ok', label: tool.name, detail: where }
          : {
              status: 'warn',
              label: tool.name,
              detail: where
                ? `not found at ${where}`
                : `no path configured for ${platform}; set path_${platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux'}`,
            };
      }),
    });
  }

  return sections;
}

function doctorSummary(payload: DoctorJson): ResultBoxContent {
  let failCount = 0;
  let warnCount = 0;
  for (const section of payload.sections) {
    for (const item of section.items) {
      if (item.status === 'fail') failCount += 1;
      else if (item.status === 'warn') warnCount += 1;
    }
  }
  if (failCount > 0) {
    return {
      severity: 'fail',
      headline: `${failCount} problem${failCount === 1 ? '' : 's'} found`,
      summary: 'fix the issues above, or run `agentenv apply` to reconfigure',
    };
  }
  if (warnCount > 0) {
    return {
      severity: 'warn',
      headline: 'Environment looks OK',
      summary: `${warnCount} warning${warnCount === 1 ? '' : 's'} — check the notes above`,
    };
  }
  return { severity: 'ok', headline: 'Environment healthy' };
}

export const doctorCommand = new Command()
  .name('doctor')
  .description('Diagnose the machine: mise, shims, config, tools and agents (read-only)')
  .option('--json', 'emit a machine-readable JSON document on stdout')
  .option(
    '--section <index|name>',
    'only run one report section (1-based section index or title prefix)',
  )
  .option('--scope <scope>', 'config scope to inspect: project|user (default: nearest config)')
  .action((options: { json?: boolean; section?: string; scope?: ScopeValue }, command: Command) => {
    const scope = parseScopeFlag(options.scope);
    if (scope.error) {
      command.error(scope.error);
      return;
    }
    const json = options.json === true;
    if (json) setQuietEnabled(true);

    const gathered = gatherDoctor(options.section, scopedDoctorDeps(scope.scope));
    const sections =
      options.section === undefined ? gathered : filterDoctorSections(gathered, options.section);
    if (sections === undefined) {
      // Invalid argument, not an operational failure — docs/guides/exit-codes.md
      // reserves exit 2 for this across every command.
      command.error(
        `No doctor section matched "${options.section}". Sections: ${gathered.map((section, index) => `${index + 1}: ${section.title}`).join(', ')}`,
      );
      return;
    }
    const payload = doctorToJson(sections);

    if (json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      const output = renderDoctor(sections, {
        includeHeading: shouldPrintBanner(process.stdout.isTTY === true, isQuiet()),
      });
      console.log(output.startsWith('\n') ? output.slice(1) : output);
      console.log(resolveResultLine(doctorSummary(payload)));
    }

    if (payload.exitCode === 1) process.exitCode = 1;
  });
