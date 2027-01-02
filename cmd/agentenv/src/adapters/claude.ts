/**
 * Claude Code Adapter
 * Handles Claude Code-specific configuration and hook setup
 */

import * as fs from 'fs';
import * as path from 'path';
import { BaseAdapter, AdapterConfig, AdapterResult } from './base.js';
import { isAgentInstalled } from './detect.js';
import { backupBeforeFirstEdit, writeFileWithRetry } from '../utils/fs-retry.js';
import { claudeConfigDir } from './agent-dirs.js';

export class ClaudeCodeAdapter extends BaseAdapter {
  private configDir: string;

  constructor(config: AdapterConfig) {
    super(config);
    this.configDir = claudeConfigDir();
  }

  getName(): string {
    return 'Claude Code';
  }

  getConfigDir(): string {
    return this.configDir;
  }

  getUserInstructionFile(): string {
    return path.join(this.configDir, 'CLAUDE.md');
  }

  isInstalled(): boolean {
    return isAgentInstalled('claude_code');
  }

  async initialize(): Promise<AdapterResult> {
    const result: AdapterResult = {
      success: true,
      message: '',
      filesCreated: [],
      filesModified: [],
      errors: [],
    };

    if (!this.config.enabled) {
      result.message = 'Claude Code adapter not enabled';
      return result;
    }

    // Create config directory if it doesn't exist
    try {
      if (!fs.existsSync(this.configDir)) {
        fs.mkdirSync(this.configDir, { recursive: true });
        result.filesCreated.push(this.configDir);
      }
    } catch (err) {
      result.success = false;
      result.errors.push(
        `Failed to create config directory: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Initialize settings.json with RTK hooks if enabled
    if (this.config.rtkEnabled) {
      const hookResult = await this.configureHooks();
      if (hookResult.success) {
        result.filesCreated.push(...hookResult.filesCreated);
        result.filesModified.push(...hookResult.filesModified);
      } else {
        result.success = false;
        result.errors.push(...hookResult.errors);
      }
    }

    result.message = 'Claude Code adapter initialized';
    return result;
  }

  async configureHooks(): Promise<AdapterResult> {
    const result: AdapterResult = {
      success: true,
      message: '',
      filesCreated: [],
      filesModified: [],
      errors: [],
    };

    if (!this.config.enabled) {
      result.message = 'Claude Code adapter not enabled';
      return result;
    }

    const settingsPath = path.join(this.configDir, 'settings.json');

    // Claude Code stores hooks by event, then matcher. This matches the
    // structure written by `rtk init` and preserves existing hook entries.
    const rtkHook = {
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'rtk hook claude' }],
    };

    try {
      let settings: any = {};

      // Load existing settings if they exist. Unlike a missing file, invalid
      // JSON means the file is the user's and we can't safely parse it —
      // overwriting it with a fresh object would silently discard whatever
      // permissions/env/model config it held. Fail loudly instead, matching
      // cleanup()'s handling of the same file below.
      if (fs.existsSync(settingsPath)) {
        const content = fs.readFileSync(settingsPath, 'utf-8');
        try {
          settings = JSON.parse(content);
        } catch {
          result.success = false;
          result.errors.push(
            `Failed to configure Claude Code hooks: settings.json is not valid JSON at ${settingsPath}; leaving it untouched`,
          );
          return result;
        }
      }

      if (!settings.hooks || Array.isArray(settings.hooks)) settings.hooks = {};
      if (!Array.isArray(settings.hooks.PreToolUse)) settings.hooks.PreToolUse = [];

      // Check if RTK hook already exists
      const hasRtkHook = settings.hooks.PreToolUse.some(
        (entry: any) =>
          entry.matcher === 'Bash' &&
          entry.hooks?.some((hook: any) => hook.command === 'rtk hook claude'),
      );

      if (!hasRtkHook) {
        settings.hooks.PreToolUse.push(rtkHook);
        // Preserve the user's pre-agentenv settings.json before the first
        // edit — this file is user-global and may predate agentenv.
        const backup = backupBeforeFirstEdit(settingsPath);
        // Only write when the hook was actually missing — re-running apply
        // on an already-configured settings.json must not churn the file
        // (bump its mtime / reformat it) for a no-op.
        writeFileWithRetry(settingsPath, JSON.stringify(settings, null, 2));
        result.filesModified.push(settingsPath);
        result.message = `Added RTK PreToolUse hook to Claude Code settings at ${settingsPath}${backup ? ` (original backed up to ${backup})` : ''}`;
      } else {
        result.message = `RTK hook already exists in Claude Code settings`;
      }
    } catch (err) {
      result.success = false;
      result.errors.push(
        `Failed to configure Claude Code hooks: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // CLAUDE.md is owned by the instruction generator (marker-delimited,
    // honoring generate.files and scope); the adapter must not write a second,
    // marker-less copy.
    return result;
  }

  async cleanup(): Promise<AdapterResult> {
    const result: AdapterResult = {
      success: true,
      message: '',
      filesCreated: [],
      filesModified: [],
      errors: [],
    };

    const settingsPath = path.join(this.configDir, 'settings.json');

    try {
      if (fs.existsSync(settingsPath)) {
        let settings: any;
        const content = fs.readFileSync(settingsPath, 'utf-8');
        try {
          settings = JSON.parse(content);
        } catch {
          result.success = false;
          result.errors.push(
            `Failed to cleanup Claude Code: settings.json is not valid JSON at ${settingsPath}`,
          );
          result.message = 'Claude Code adapter cleanup failed';
          return result;
        }

        // Remove RTK hooks, but only rewrite when the filter actually removed
        // something (a second cleanup is a no-op and must not churn the file).
        if (Array.isArray(settings.hooks?.PreToolUse)) {
          let removed = false;
          settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter((entry: any) => {
            if (entry.matcher !== 'Bash' || !Array.isArray(entry.hooks)) return true;
            // The entry may also hold the user's own hooks: take out only rtk's.
            const kept = entry.hooks.filter((hook: any) => hook.command !== 'rtk hook claude');
            if (kept.length === entry.hooks.length) return true;
            removed = true;
            entry.hooks = kept;
            return kept.length > 0;
          });
          if (removed) {
            writeFileWithRetry(settingsPath, JSON.stringify(settings, null, 2));
            result.filesModified.push(settingsPath);
          }
        }
      }
    } catch (err) {
      result.success = false;
      result.errors.push(
        `Failed to cleanup Claude Code: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    result.message = 'Claude Code adapter cleaned up';
    return result;
  }

  getEnvVars(): Record<string, string> {
    const env: Record<string, string> = {};

    // Set SHELL to bash.exe on Windows if RTK is enabled
    if (process.platform === 'win32' && this.config.rtkEnabled) {
      env.SHELL = 'bash.exe';
    }

    return env;
  }
}
