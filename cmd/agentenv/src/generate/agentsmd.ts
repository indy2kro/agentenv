/**
 * AGENTS.md and CLAUDE.md Generation
 * Generates instruction files for AI coding agents
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  AgentenvConfig,
  BINARY_MAP,
  TOOL_DESCRIPTIONS,
  DEFAULT_CONFIG,
  rtkEnabledFor,
} from '../config/schema.js';
import {
  PLATFORM_UNSUPPORTED_TOOLS,
  isPlatformUnsupported,
  requiresFallback,
} from '../toolchain/fallbacks.js';
import { backupBeforeFirstEdit, writeFileWithRetry } from '../utils/fs-retry.js';

// Tool categories for organization
export const TOOL_CATEGORIES: Record<string, string> = {
  // Search & Text Processing
  ripgrep: 'Search & Text Processing',
  fd: 'Search & Text Processing',
  jq: 'Search & Text Processing',
  yq: 'Search & Text Processing',
  ast_grep: 'Search & Text Processing',
  ripgrep_all: 'Search & Text Processing',
  sd: 'Search & Text Processing',

  // Code Navigation
  git_delta: 'Code Navigation',
  difftastic: 'Code Navigation',
  gh: 'Code Navigation',

  // Utilities
  bat: 'Utilities',
  eza: 'Utilities',
  miller: 'Utilities',
  tokei: 'Utilities',
  hyperfine: 'Utilities',
  fzf: 'Utilities',
  just: 'Utilities',
  watchexec: 'Utilities',
  direnv: 'Utilities',
  zoxide: 'Utilities',
  uv: 'Utilities',
  xh: 'Utilities',
  gum: 'Utilities',
  glow: 'Utilities',

  // Token Optimization
  rtk: 'Token Optimization',

  // Linting & Security
  shellcheck: 'Linting & Security',
  actionlint: 'Linting & Security',
  gitleaks: 'Linting & Security',
  taplo: 'Linting & Security',
  hadolint: 'Linting & Security',
  trivy: 'Linting & Security',

  // Data & Analysis
  duckdb: 'Data & Analysis',
  qsv: 'Data & Analysis',

  // Docs & Reading
  jless: 'Docs & Reading',
  tealdeer: 'Docs & Reading',
};

export interface GeneratedFile {
  path: string;
  content: string;
}

/**
 * Per-tool tips for the "General Instructions" section. Only tools that are
 * actually enabled get a tip, so agents are never told to use a binary that
 * isn't installed. `bat`/`git_delta` point agents at non-interactive
 * flags/commands instead of a pager, since agents run without a TTY.
 */
const GENERAL_INSTRUCTION_TIPS: Record<string, string> = {
  ripgrep: 'For file search, use `rg` (ripgrep) instead of `grep -r`',
  fd: 'For finding files, use `fd` instead of `find`',
  jq: 'For JSON processing, use `jq`',
  bat: 'For viewing files, use `bat --plain --paging=never` instead of `cat` (skips the pager and decorations, which matter for a human, not an agent)',
  eza: 'For directory listings, use `eza` instead of `ls`',
  tealdeer:
    '`tldr` has no pages until the cache is downloaded: run `tldr --update` once before first use',
  git_delta:
    '`delta` gives syntax-highlighted diffs for human review; run `git --no-pager diff` (or plain `git diff`) directly instead of piping through it',
};

/**
 * Generate AGENTS.md content from configuration
 */
export function generateAgentsMd(config: AgentenvConfig): string {
  const lines: string[] = [];
  const markerStart =
    config.generate?.marker_start ||
    DEFAULT_CONFIG.generate?.marker_start ||
    '<!-- agentenv-managed-start -->';
  const markerEnd =
    config.generate?.marker_end ||
    DEFAULT_CONFIG.generate?.marker_end ||
    '<!-- agentenv-managed-end -->';
  const isUserScope = config.scope === 'user';

  // Keep all agentenv-owned content in a single block. User-authored content
  // can safely live before or after it.
  lines.push(markerStart);
  lines.push('<!-- Managed by agentenv: edits inside this block are overwritten on apply. -->');
  lines.push('');

  // Header
  lines.push('# AI Coding Agent Instructions');
  lines.push('');
  lines.push(
    isUserScope
      ? 'This file provides instructions for AI coding agents, configured globally by agentenv.'
      : 'This file provides instructions for AI coding agents operating in this repository.',
  );
  lines.push('');

  // Available Tools section
  lines.push('## Available Tools');
  lines.push('');
  lines.push('The following tools are available via agentenv:');
  lines.push('');

  // A user-scope file is only read on this machine, so tools that can't be
  // installed here are left out. A project file is committed and shared
  // across operating systems, so those tools stay listed with a caveat.
  const enabledTools = getEnabledToolsForOutput(config).filter(
    (tool) => !isUserScope || !isPlatformUnsupported(tool),
  );
  const categorizedTools = categorizeTools(
    config.rtk?.enabled ? enabledTools.filter((tool) => tool !== 'rtk') : enabledTools,
  );

  for (const [category, tools] of Object.entries(categorizedTools)) {
    if (tools.length > 0) {
      lines.push(`### ${category}`);
      lines.push('');
      for (const tool of tools) {
        const description = TOOL_DESCRIPTIONS[tool] || 'Available via agentenv';
        const binaryName = BINARY_MAP[tool] || tool;
        lines.push(
          `- **${tool}** (binary: \`${binaryName}\`): ${description}${platformCaveat(tool)}`,
        );
      }
      lines.push('');
    }
  }

  const customLines = customToolLines(config);
  if (customLines.length > 0) {
    lines.push('### Custom Tools');
    lines.push('');
    lines.push(...customLines);
    lines.push('');
  }

  // A single rtk section (catalog entry + usage notes combined, rather than
  // repeating the same "rewrites commands to save tokens" claim twice under
  // two separate headings).
  if (config.rtk?.enabled) {
    lines.push('### Token Optimization');
    lines.push('');
    lines.push(
      '- **rtk** (binary: `rtk`): CLI proxy that reduces LLM token consumption by 60-90% on common dev commands',
    );
    lines.push(
      '  - Rewrites commands like `grep`, `find`, `cat`, etc. to faster, more token-efficient alternatives; output is truncated to reduce token usage while preserving essential information',
    );
    // Windsurf and Cline have no command hook: rtk can only tell them to
    // prefix commands themselves, so don't promise them transparent rewriting.
    const hookless = (['windsurf', 'cline'] as const).filter((key) => config.agents?.[key]);
    if (hookless.length > 0) {
      const names = hookless.map((key) => (key === 'windsurf' ? 'Windsurf' : 'Cline'));
      lines.push(
        `  - ${names.join(' and ')} ${names.length > 1 ? 'have' : 'has'} no rewrite hook: prefix shell commands with \`rtk\` yourself`,
      );
    }
    lines.push(
      "  - If a rewrite misbehaves (e.g. drops a flag it doesn't understand), run `rtk proxy <cmd>` to execute the original command unmodified",
    );
    lines.push('  - Use `rtk --help` for more information');
    lines.push('');
  }

  lines.push('');

  // General Instructions section — generated from the enabled tools so an
  // agent is never told to use a binary that isn't actually available.
  lines.push('## General Instructions');
  lines.push('');
  lines.push('- Prefer using the tools listed above for their respective tasks');
  for (const tool of enabledTools) {
    const tip = GENERAL_INSTRUCTION_TIPS[tool];
    if (tip) lines.push(`- ${tip}`);
  }

  lines.push('');
  lines.push('## Environment Notes');
  lines.push('');
  if (isUserScope) {
    lines.push(
      '- This machine has been configured with agentenv (user scope) for optimal AI coding agent performance',
    );
    lines.push('- Tools are managed via [mise](https://mise.jdx.dev)');
    lines.push(
      '- If a listed tool is missing, run `agentenv apply --scope user` (from any directory)',
    );
  } else {
    lines.push(
      '- This repository has been configured with agentenv for optimal AI coding agent performance',
    );
    lines.push('- Tools are managed via [mise](https://mise.jdx.dev)');
    lines.push(
      '- If a listed tool is missing, run `mise trust` and `mise install` in the repo root',
    );
  }
  lines.push('- Configuration is managed in `agentenv.toml`');
  lines.push(
    '- To diagnose a missing tool or drift, run `agentenv doctor --json` (environment checks) or `agentenv status --json` (what is configured vs. installed); each prints one JSON document',
  );
  lines.push('');
  lines.push(markerEnd);

  return lines.join('\n');
}

/**
 * Generate CLAUDE.md content
 * Points to AGENTS.md since Claude Code doesn't read AGENTS.md natively yet
 */
export function generateClaudeMd(config: AgentenvConfig = DEFAULT_CONFIG): string {
  const lines: string[] = [];
  const markerStart =
    config.generate?.marker_start ||
    DEFAULT_CONFIG.generate?.marker_start ||
    '<!-- agentenv-managed-start -->';
  const markerEnd =
    config.generate?.marker_end ||
    DEFAULT_CONFIG.generate?.marker_end ||
    '<!-- agentenv-managed-end -->';

  lines.push(markerStart);

  lines.push('# CLAUDE.md');
  lines.push('');
  lines.push('This file provides Claude Code-specific instructions.');
  lines.push('');
  lines.push('## General Instructions');
  lines.push('');
  // Claude Code loads `@path` imports but does not follow markdown links.
  lines.push('@AGENTS.md');
  lines.push('');
  lines.push('The instructions in AGENTS.md apply to Claude Code as well.');
  lines.push('');
  lines.push('## Claude Code Specific Notes');
  lines.push('');
  lines.push('- AGENTS.md is the source of truth for tool availability and usage instructions');
  if (rtkEnabledFor(config, 'claude_code')) {
    lines.push('- RTK hooks are configured to optimize command execution');
  }
  lines.push('');
  lines.push(markerEnd);

  return lines.join('\n');
}

const PLATFORM_LABELS: Partial<Record<NodeJS.Platform, string>> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
};

/** " (not available on Windows)" for tools with a platform gap, else "". */
function platformCaveat(tool: string): string {
  // agentenv never hands these to mise, so `mise install` won't provide them.
  if (requiresFallback(tool)) return ' (not installed by agentenv; install manually)';
  const gaps = PLATFORM_UNSUPPORTED_TOOLS[tool];
  if (!gaps || gaps.length === 0) return '';
  return ` (not available on ${gaps.map((p) => PLATFORM_LABELS[p] ?? p).join(', ')})`;
}

/**
 * The "Custom Tools" bullets: each declared custom binary with its own
 * description. Mise-sourced ones are on PATH by name; already-installed ones
 * are listed with their per-OS paths (a committed file is read on several OSes).
 */
function customToolLines(config: AgentenvConfig): string[] {
  const lines: string[] = [];
  for (const tool of config.custom_tools ?? []) {
    const description = tool.description?.trim() || 'Custom tool';
    if (tool.already_installed) {
      const paths = [
        tool.path_windows && `Windows: \`${tool.path_windows}\``,
        tool.path_macos && `macOS: \`${tool.path_macos}\``,
        tool.path_linux && `Linux: \`${tool.path_linux}\``,
      ].filter(Boolean);
      const where = paths.length > 0 ? ` — ${paths.join(', ')}` : '';
      lines.push(`- **${tool.name}** (installed${where}): ${description}`);
    } else if (tool.mise_source) {
      lines.push(`- **${tool.name}** (binary: \`${tool.name}\`): ${description}`);
    }
  }
  return lines;
}

/**
 * Categorize tools by their category
 */
function categorizeTools(tools: string[]): Record<string, string[]> {
  const categories: Record<string, string[]> = {};

  for (const tool of tools) {
    const category = TOOL_CATEGORIES[tool] || 'Other';
    if (!categories[category]) {
      categories[category] = [];
    }
    categories[category].push(tool);
  }

  return categories;
}

/**
 * Get enabled tools for output
 */
function getEnabledToolsForOutput(config: AgentenvConfig): string[] {
  const tools = config.tools || DEFAULT_CONFIG.tools || {};
  const enabled: string[] = [];

  const toolKeys = Object.keys(tools) as Array<keyof typeof tools>;

  for (const key of toolKeys) {
    if (tools[key]) {
      enabled.push(key);
    }
  }

  return enabled;
}

/**
 * The instruction files agentenv can generate. `config.generate.files` may
 * request a subset (e.g. only AGENTS.md) so output repos are never handed a
 * CLAUDE.md they don't want.
 */
export const GENERATED_FILE_NAMES = ['AGENTS.md', 'CLAUDE.md'] as const;

/**
 * Which instruction files apply writes: generate.files when set, otherwise
 * AGENTS.md always and CLAUDE.md only when Claude Code is an enabled agent
 * (a Codex/Copilot-only repo has no use for a CLAUDE.md).
 */
export function requestedInstructionFiles(config: AgentenvConfig): string[] {
  if (config.generate?.files && config.generate.files.length > 0) return config.generate.files;
  return GENERATED_FILE_NAMES.filter((name) => name !== 'CLAUDE.md' || config.agents?.claude_code);
}

/**
 * Generate the requested AGENTS.md / CLAUDE.md files, honoring
 * `config.generate.files` (default: both). Files outside that list are never
 * produced here; a config requesting only unknown names yields an empty list.
 */
export function generateInstructionFiles(
  config: AgentenvConfig,
  baseDir: string = '.',
): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const requested = requestedInstructionFiles(config);

  if (requested.includes('AGENTS.md')) {
    files.push({
      path: path.join(baseDir, 'AGENTS.md'),
      content: generateAgentsMd(config),
    });
  }

  if (requested.includes('CLAUDE.md')) {
    files.push({
      path: path.join(baseDir, 'CLAUDE.md'),
      // The short version only points at AGENTS.md, so it needs that file next to it.
      content: requested.includes('AGENTS.md')
        ? generateClaudeMd(config)
        : generateAgentsMd(config),
    });
  }

  return files;
}

/**
 * Save generated files to disk
 */
export function saveGeneratedFiles(files: GeneratedFile[]): {
  success: boolean;
  saved: string[];
  errors: Array<{ path: string; error: string }>;
} {
  const saved: string[] = [];
  const errors: Array<{ path: string; error: string }> = [];

  for (const file of files) {
    try {
      fs.mkdirSync(path.dirname(file.path), { recursive: true });
      writeFileWithRetry(file.path, file.content);
      saved.push(file.path);
    } catch (err) {
      errors.push({
        path: file.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    success: errors.length === 0,
    saved,
    errors,
  };
}

/** The dominant line ending in `content`, defaulting to LF for empty/LF-only content. */
function detectLineEnding(content: string): '\r\n' | '\n' {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

/** Normalize `content` to LF, then to `eol` — so callers never double up an existing `\r`. */
function matchLineEndings(content: string, eol: '\r\n' | '\n'): string {
  const normalized = content.replace(/\r\n/g, '\n');
  return eol === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized;
}

export type MarkerUpdatePlan =
  | { status: 'create'; content: string }
  | { status: 'update'; content: string; backupFirst: boolean }
  | { status: 'unchanged' }
  | { status: 'error'; message: string };

/**
 * Decide what updateWithMarkers() would do to `filePath`, without writing
 * anything (it still reads the existing file, if any). The single source of
 * truth for both the real write and `apply --dry-run`'s preview,
 * so they can never disagree about what counts as a change.
 */
export function planMarkerUpdate(
  filePath: string,
  newContent: string,
  markerStart: string,
  markerEnd: string,
): MarkerUpdatePlan {
  if (!fs.existsSync(filePath)) {
    return { status: 'create', content: newContent };
  }

  const existingContent = fs.readFileSync(filePath, 'utf-8');
  const hasStart = existingContent.includes(markerStart);
  const hasEnd = existingContent.includes(markerEnd);

  // Only one marker present means a crashed/incomplete prior write; treat
  // the file as broken rather than appending a second block, which the next
  // pass would otherwise replace from the first start-marker to the later
  // end-marker — clobbering any user text between them.
  if (hasStart !== hasEnd) {
    return {
      status: 'error',
      message: `File ${filePath} contains only one managed marker (a partial write); leaving it untouched`,
    };
  }

  // Existing files without markers belong to the user. Preserve them and
  // append only our newly managed block.
  if (!hasStart) {
    // A block written under different markers (the defaults, before the user
    // customized generate.marker_*) would be left behind and duplicated.
    const defaultStart = DEFAULT_CONFIG.generate?.marker_start;
    const defaultEnd = DEFAULT_CONFIG.generate?.marker_end;
    if (
      defaultStart &&
      defaultEnd &&
      defaultStart !== markerStart &&
      existingContent.includes(defaultStart) &&
      existingContent.includes(defaultEnd)
    ) {
      return {
        status: 'error',
        message: `File ${filePath} already holds a managed block under different markers (${defaultStart}); remove that block or restore generate.marker_start/marker_end so it is not duplicated`,
      };
    }
    const newStartIndex = newContent.indexOf(markerStart);
    const newEndIndex = newContent.indexOf(markerEnd, newStartIndex);
    if (newStartIndex === -1 || newEndIndex === -1) {
      return { status: 'error', message: `Markers not found in new content` };
    }

    const eol = detectLineEnding(existingContent);
    const managedBlock = matchLineEndings(
      newContent.substring(newStartIndex, newEndIndex + markerEnd.length),
      eol,
    );
    const separator =
      existingContent.length === 0 || existingContent.endsWith(eol) ? eol : eol + eol;
    return {
      status: 'update',
      content: `${existingContent}${separator}${managedBlock}${eol}`,
      backupFirst: true,
    };
  }

  // Extract the parts before and after the markers
  const startIndex = existingContent.indexOf(markerStart);
  const endIndex = existingContent.indexOf(markerEnd, startIndex);
  if (startIndex === -1 || endIndex === -1 || startIndex >= endIndex) {
    return { status: 'error', message: `Invalid marker positions in ${filePath}` };
  }

  const before = existingContent.substring(0, startIndex);
  const after = existingContent.substring(endIndex + markerEnd.length);

  // Find the content between markers in the new content
  const newStartIndex = newContent.indexOf(markerStart);
  const newEndIndex = newContent.indexOf(markerEnd, newStartIndex);
  if (newStartIndex === -1 || newEndIndex === -1) {
    return { status: 'error', message: `Markers not found in new content` };
  }

  const newMiddle = matchLineEndings(
    newContent.substring(newStartIndex, newEndIndex + markerEnd.length),
    detectLineEnding(existingContent),
  );
  const updatedContent = before + newMiddle + after;

  if (updatedContent === existingContent) {
    return { status: 'unchanged' };
  }
  return { status: 'update', content: updatedContent, backupFirst: false };
}

/**
 * Update existing AGENTS.md/CLAUDE.md with new content, preserving user additions
 * Uses marker blocks to only replace the managed sections
 */
export function updateWithMarkers(
  filePath: string,
  newContent: string,
  markerStart: string,
  markerEnd: string,
): {
  success: boolean;
  updated: boolean;
  message: string;
} {
  try {
    const plan = planMarkerUpdate(filePath, newContent, markerStart, markerEnd);
    switch (plan.status) {
      case 'error':
        return { success: false, updated: false, message: plan.message };
      case 'unchanged':
        return { success: true, updated: false, message: `No changes needed for ${filePath}` };
      case 'create':
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileWithRetry(filePath, plan.content);
        return { success: true, updated: true, message: `Created ${filePath}` };
      case 'update': {
        // This file predates agentenv (it had no managed markers yet) —
        // back up the user's original content before appending to it.
        const backup = plan.backupFirst ? backupBeforeFirstEdit(filePath) : null;
        writeFileWithRetry(filePath, plan.content);
        return {
          success: true,
          updated: true,
          message: plan.backupFirst
            ? `Added managed block to ${filePath}${backup ? ` (original backed up to ${backup})` : ''}`
            : `Updated ${filePath}`,
        };
      }
    }
  } catch (err) {
    return {
      success: false,
      updated: false,
      message: `Error updating ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export type MarkerRemovalPlan =
  | { status: 'delete' }
  | { status: 'strip'; content: string }
  | { status: 'absent' }
  | { status: 'no-markers' }
  | { status: 'error'; message: string };

/**
 * Decide what removeMarkerBlock() would do to `filePath` — the read half of
 * an unwire, mirroring planMarkerUpdate()'s role for apply. A file
 * that contains only the managed block (nothing else before/after it, once
 * whitespace is trimmed) is deleted outright rather than left as an empty
 * shell; a file with user content around the block keeps that content and
 * loses only the block.
 */
export function planMarkerRemoval(
  filePath: string,
  markerStart: string,
  markerEnd: string,
): MarkerRemovalPlan {
  if (!fs.existsSync(filePath)) {
    return { status: 'absent' };
  }

  const existingContent = fs.readFileSync(filePath, 'utf-8');
  const hasStart = existingContent.includes(markerStart);
  const hasEnd = existingContent.includes(markerEnd);

  if (!hasStart && !hasEnd) {
    return { status: 'no-markers' };
  }
  if (hasStart !== hasEnd) {
    return {
      status: 'error',
      message: `File ${filePath} contains only one managed marker (a partial write); leaving it untouched`,
    };
  }

  const startIndex = existingContent.indexOf(markerStart);
  const endIndex = existingContent.indexOf(markerEnd, startIndex);
  if (startIndex === -1 || endIndex === -1 || startIndex >= endIndex) {
    return { status: 'error', message: `Invalid marker positions in ${filePath}` };
  }

  const before = existingContent.slice(0, startIndex).replace(/\s+$/, '');
  const after = existingContent.slice(endIndex + markerEnd.length).replace(/^\s+/, '');

  if (before.length === 0 && after.length === 0) {
    return { status: 'delete' };
  }

  const eol = detectLineEnding(existingContent);
  const separator = before.length > 0 && after.length > 0 ? eol + eol : '';
  const body = `${before}${separator}${after}`;
  return { status: 'strip', content: body.endsWith(eol) ? body : `${body}${eol}` };
}

/**
 * Remove the agentenv-managed block from `filePath` (the write half of an
 * unwire). Deletes the file when it held only the managed block;
 * otherwise strips just the block and preserves the surrounding user
 * content. A file with no markers, or that doesn't exist, is left untouched.
 */
export function removeMarkerBlock(
  filePath: string,
  markerStart: string,
  markerEnd: string,
): { success: boolean; removed: boolean; deleted: boolean; message: string } {
  try {
    const plan = planMarkerRemoval(filePath, markerStart, markerEnd);
    switch (plan.status) {
      case 'absent':
        return {
          success: true,
          removed: false,
          deleted: false,
          message: `${filePath} does not exist; nothing to remove`,
        };
      case 'no-markers':
        return {
          success: true,
          removed: false,
          deleted: false,
          message: `${filePath} has no managed block; left untouched`,
        };
      case 'error':
        return { success: false, removed: false, deleted: false, message: plan.message };
      case 'delete':
        fs.unlinkSync(filePath);
        return {
          success: true,
          removed: true,
          deleted: true,
          message: `Deleted ${filePath} (contained only agentenv-managed content)`,
        };
      case 'strip':
        writeFileWithRetry(filePath, plan.content);
        return {
          success: true,
          removed: true,
          deleted: false,
          message: `Removed managed block from ${filePath}`,
        };
    }
  } catch (err) {
    return {
      success: false,
      removed: false,
      deleted: false,
      message: `Error removing managed block from ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
