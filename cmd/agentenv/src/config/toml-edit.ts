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

/** Any table header line, with or without a trailing comment. */
const ANY_HEADER = /^\s*\[\[?[^[\]]+\]\]?\s*(?:#.*)?\s*$/;

/** The line range of `[table]`: its header index and the index just past its last line. */
function findTomlTable(lines: string[], table: string): { start: number; end: number } | null {
  const header = new RegExp(String.raw`^\s*\[\s*${table}\s*\]\s*(?:#.*)?\s*$`);
  const start = lines.findIndex((line) => header.test(line));
  if (start === -1) return null;
  const next = lines.findIndex((line, i) => i > start && ANY_HEADER.test(line));
  return { start, end: next === -1 ? lines.length : next };
}

/** The index of the `key = ...` line inside `[table]`, or -1. */
function findTomlKey(lines: string[], table: string, key: string): number {
  const range = findTomlTable(lines, table);
  if (!range) return -1;
  const assignment = new RegExp(String.raw`^\s*${key}\s*=`);
  return lines.findIndex((line, i) => i > range.start && i < range.end && assignment.test(line));
}

/** The string `key` holds in `[table]`, or null when it is absent or not a one-line string. */
export function readTomlString(content: string, table: string, key: string): string | null {
  const lines = content.split(/\r?\n/);
  const index = findTomlKey(lines, table, key);
  if (index === -1) return null;
  try {
    const value = (toml.parse(lines[index]) as Record<string, unknown>)[key];
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Put `assignment` (a whole `key = value` line) in `[table]`, replacing the
 * key's line or adding it right after the header. For files agentenv doesn't
 * own, where everything else must stay as the user wrote it.
 */
export function upsertTomlLine(
  content: string,
  table: string,
  key: string,
  assignment: string,
): string {
  const lines = content.split(/\r?\n/);
  const range = findTomlTable(lines, table);
  if (!range) {
    const trimmed = content.trimEnd();
    return `${trimmed === '' ? '' : `${trimmed}\n\n`}[${table}]\n${assignment}\n`;
  }
  const index = findTomlKey(lines, table, key);
  if (index === -1) lines.splice(range.start + 1, 0, assignment);
  else if (lines[index].trim() === assignment) return content;
  else lines[index] = assignment;
  return lines.join(content.includes('\r\n') ? '\r\n' : '\n');
}

/**
 * Counterpart of upsertTomlLine: drop the key's line, and the table header too
 * when nothing else is left in it. Unchanged when the key isn't there.
 */
export function removeTomlLine(content: string, table: string, key: string): string {
  const lines = content.split(/\r?\n/);
  const index = findTomlKey(lines, table, key);
  if (index === -1) return content;
  lines.splice(index, 1);

  const range = findTomlTable(lines, table);
  if (range && lines.slice(range.start + 1, range.end).every((line) => line.trim() === '')) {
    lines.splice(range.start, 1);
    if (lines[range.start]?.trim() === '') lines.splice(range.start, 1);
  }

  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  return lines.length > 0 ? `${lines.join(eol)}${eol}` : '';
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
