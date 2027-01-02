/**
 * Scope Resolution
 * Determines where config (and generated files) live for a given scope,
 * matching agentenv.toml.example and the load path used by loadConfig().
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const SCOPE_VALUES = ['project', 'user'] as const;
export type ScopeValue = (typeof SCOPE_VALUES)[number];

/**
 * Validate a `--scope <value>` flag. Returns a normalized `scope` when the
 * flag was passed a valid value, an `error` when passed an invalid value, and
 * neither when the flag is absent (callers then fall back to nearest-config
 * resolution). Invalid values are a usage error — a typo must never silently
 * retarget the other scope.
 */
export function parseScopeFlag(value: string | undefined): { scope?: ScopeValue; error?: string } {
  if (value === undefined) return {};
  if (value === 'project' || value === 'user') return { scope: value };
  return { error: `invalid --scope "${value}" (expected "project" or "user")` };
}

export function userConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, 'agentenv');
  }
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  return path.join(home, '.config', 'agentenv');
}

export function resolveScopeDir(scope: 'project' | 'user' | undefined): string {
  return scope === 'user' ? userConfigDir() : process.cwd();
}

/**
 * The directory a config's generated files live in, derived from where the
 * config was actually found: the user config dir for user scope, otherwise
 * the directory holding the (possibly ancestor-level) project agentenv.toml.
 */
export function baseDirForConfig(
  configPath: string,
  scope: 'project' | 'user' | undefined,
): string {
  return scope === 'user' ? userConfigDir() : path.dirname(path.resolve(configPath));
}

export function configFilePath(scope: 'project' | 'user' | undefined): string {
  return path.join(resolveScopeDir(scope), 'agentenv.toml');
}

/**
 * Walk from `startDir` up to the filesystem root looking for `filename`, the
 * way git looks for `.git` and mise looks for `mise.toml`. Returns the first
 * match, or undefined if none exists all the way to the root.
 */
function findUpward(startDir: string, filename: string): string | undefined {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, filename);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The existing config for one explicit scope, for read-only commands'
 * `--scope`: project searches upward from `cwd` like findConfigPath does, user
 * looks in the user config dir. Never falls back to the other scope — asking
 * for one scope and silently getting the other would answer the wrong question.
 * Without a scope this is plain nearest-config resolution.
 */
export function findConfigPathInScope(
  scope: ScopeValue | undefined,
  cwd: string = process.cwd(),
): string | undefined {
  if (scope === undefined) return findConfigPath(cwd);
  if (scope === 'project') return findUpward(cwd, 'agentenv.toml');
  const user = path.join(userConfigDir(), 'agentenv.toml');
  return fs.existsSync(user) ? user : undefined;
}

/**
 * The config a command should work on, or the message to fail with: the one in
 * the `--scope` the user passed, otherwise the nearest.
 */
export function resolveConfigPath(
  scope: ScopeValue | undefined,
): { configPath: string } | { configPath: null; error: string } {
  const configPath = findConfigPathInScope(scope);
  if (configPath) return { configPath };
  if (scope === undefined) {
    return { configPath: null, error: 'No agentenv.toml found. Run `agentenv setup` first.' };
  }
  const where = `${configFilePath(scope)}${scope === 'project' ? ' or in a parent directory' : ''}`;
  return { configPath: null, error: `No agentenv.toml found at ${where} (scope ${scope}).` };
}

/**
 * Locate an existing agentenv.toml: project config first — searching `cwd`
 * and its parent directories, so `agentenv status` from `repo/src` still
 * finds `repo/agentenv.toml` — then user/global. Returns the first match, or
 * undefined when none exists.
 */
export function findConfigPath(cwd: string = process.cwd()): string | undefined {
  const project = findUpward(cwd, 'agentenv.toml');
  if (project) return project;
  const user = path.join(userConfigDir(), 'agentenv.toml');
  if (fs.existsSync(user)) return user;
  return undefined;
}
