import { isDeepStrictEqual } from 'node:util';
import toml from 'toml';

/** One `key = value` to set in a top-level table of a TOML file. */
export interface TomlEdit {
  table: string;
  key: string;
  value: string | boolean;
}

/** A single-line value: a basic string, a literal string, or a bare scalar. */
const VALUE = String.raw`"(?:[^"\\]|\\.)*"|'[^']*'|[^\s#"']+`;

/**
 * Set values in TOML text by touching only the lines concerned, so comments,
 * spacing, key order and everything the user left unset survive. Keys and
 * tables must be bare names.
 *
 * Returns null when the text can't be edited this way (inline or dotted
 * tables, a match inside a multi-line string, invalid TOML): the result is
 * re-parsed and must differ from the original by exactly the requested edits.
 */
export function setTomlValues(text: string, edits: TomlEdit[]): string | null {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  for (const edit of edits) setLine(lines, edit);
  const result = lines.join(eol);

  try {
    // JSON round-trip: compare plain data, not the parser's object prototypes.
    const expected = plain(text);
    for (const { table, key, value } of edits) {
      expected[table] = { ...(expected[table] as object | undefined), [key]: value };
    }
    return isDeepStrictEqual(plain(result), expected) ? result : null;
  } catch {
    return null;
  }
}

function plain(text: string): Record<string, unknown> {
  return JSON.parse(JSON.stringify(toml.parse(text))) as Record<string, unknown>;
}

function setLine(lines: string[], { table, key, value }: TomlEdit): void {
  const rendered = JSON.stringify(value);
  const header = new RegExp(String.raw`^\s*\[\s*${table}\s*\]\s*(?:#.*)?$`);
  const start = lines.findIndex((line) => header.test(line));

  if (start === -1) {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length > 0) lines.push('');
    lines.push(`[${table}]`, `${key} = ${rendered}`, '');
    return;
  }

  const next = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  const end = next === -1 ? lines.length : next;
  const assignment = new RegExp(
    String.raw`^(\s*(?:${key}|"${key}"|'${key}')\s*=\s*)(?:${VALUE})(.*)$`,
  );
  let insertAt = start + 1;
  for (let i = start + 1; i < end; i++) {
    const match = assignment.exec(lines[i]);
    if (match) {
      lines[i] = `${match[1]}${rendered}${match[2]}`;
      return;
    }
    // Trailing comments usually introduce the next table, so stay above them.
    if (!/^\s*(?:#.*)?$/.test(lines[i])) insertAt = i + 1;
  }
  lines.splice(insertAt, 0, `${key} = ${rendered}`);
}
