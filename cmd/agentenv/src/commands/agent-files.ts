import * as path from 'path';
import { claudeConfigDir, homeDir, opencodeConfigDir } from '../adapters/agent-dirs.js';
import type { AgentKey } from '../config/schema.js';

/**
 * Where each agent's rtk wiring lands, for `status` (is it configured?) and
 * `apply --dry-run` (which files will it touch?). Lives apart from both so
 * neither has to import the other.
 */
export const AGENT_CONFIG_FILES: Record<
  AgentKey,
  {
    label: string;
    check: (baseDir: string) => string;
    contains?: string;
    /** rtk wiring that only works in a project: apply skips it in user scope, so it is never drift there. */
    projectOnly?: boolean;
  }
> = {
  claude_code: {
    label: 'Claude Code',
    check: () => path.join(claudeConfigDir(), 'settings.json'),
    // settings.json usually exists already; only the rtk hook entry means wired.
    contains: 'rtk hook claude',
  },
  // `rtk init --codex` writes RTK.md and references it from AGENTS.md; the
  // reference is what makes Codex read it.
  codex_cli: {
    label: 'Codex CLI',
    check: (baseDir) => path.join(baseDir, 'AGENTS.md'),
    contains: '@RTK.md',
    projectOnly: true,
  },
  copilot: {
    label: 'GitHub Copilot',
    // copilot-instructions.md may be the user's own; the rtk hook file is ours.
    check: (baseDir) => path.join(baseDir, '.github', 'hooks', 'rtk-rewrite.json'),
    projectOnly: true,
  },
  opencode: {
    label: 'OpenCode',
    check: () => path.join(opencodeConfigDir(), 'plugins', 'rtk.ts'),
  },
  // `-g --gemini` also writes GEMINI.md, which may be the user's own; the hook
  // in settings.json is what rewrites commands.
  gemini_cli: {
    label: 'Gemini CLI',
    check: () => path.join(homeDir(), '.gemini', 'settings.json'),
    contains: 'rtk-hook-gemini',
  },
  // `-g --agent cursor` writes into the shared Claude Code anchor, not
  // Cursor's own config dir or baseDir — see adapters/cursor.ts's
  // extraGlobalDirs comment; confirmed live.
  cursor: { label: 'Cursor', check: () => path.join(claudeConfigDir(), 'RTK.md') },
  // Verified against rtk 0.49.0: `-g --agent windsurf` writes .windsurfrules into
  // the project dir (no RTK.md).
  windsurf: {
    label: 'Windsurf',
    check: (baseDir) => path.join(baseDir, '.windsurfrules'),
    projectOnly: true,
  },
  // Verified against rtk 0.49.0: `--agent cline` writes .clinerules into the
  // project dir (no RTK.md).
  cline: {
    label: 'Cline CLI',
    check: (baseDir) => path.join(baseDir, '.clinerules'),
    contains: 'rtk',
    projectOnly: true,
  },
  // Verified against rtk 0.49.0: `-g --agent vibe` registers ~/.vibe/hooks.toml.
  vibe: {
    label: 'Mistral Vibe',
    check: () => path.join(homeDir(), '.vibe', 'hooks.toml'),
    contains: 'rtk',
  },
};
