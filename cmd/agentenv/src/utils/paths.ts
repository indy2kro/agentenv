import * as os from 'os';
import * as path from 'path';

/** Expand a leading `~` (bare, `~/…` or `~\\…`) to the home directory; anything else is unchanged. */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}
