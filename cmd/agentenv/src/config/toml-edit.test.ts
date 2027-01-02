import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTomlValues } from './toml-edit.js';

describe('setTomlValues', () => {
  it('changes only the value, keeping comments, spacing and every other line', () => {
    const before = [
      '# Team config',
      'scope = "project"',
      '',
      '[tools] # shared',
      'jq   = true   # needed by scripts',
      'yq = false',
      '',
    ].join('\n');

    assert.equal(
      setTomlValues(before, [{ table: 'tools', key: 'jq', value: false }]),
      before.replace('jq   = true ', 'jq   = false '),
    );
  });

  it('adds a missing key at the end of its table, before the next table and its comment', () => {
    assert.equal(
      setTomlValues('[tools]\njq = true\n\n# hooks\n[rtk]\nenabled = true\n', [
        { table: 'tools', key: 'bat', value: true },
      ]),
      '[tools]\njq = true\nbat = true\n\n# hooks\n[rtk]\nenabled = true\n',
    );
  });

  it('appends a missing table', () => {
    assert.equal(
      setTomlValues('scope = "project"\n', [
        { table: 'tools', key: 'jq', value: true },
        { table: 'tool_versions', key: 'jq', value: '1.7.1' },
      ]),
      'scope = "project"\n\n[tools]\njq = true\n\n[tool_versions]\njq = "1.7.1"\n',
    );
    assert.equal(
      setTomlValues('', [{ table: 'tools', key: 'jq', value: true }]),
      '[tools]\njq = true\n',
    );
  });

  it('replaces a quoted value that contains a hash', () => {
    assert.equal(
      setTomlValues('[tool_versions]\njq = "1#2" # why\n', [
        { table: 'tool_versions', key: 'jq', value: '1.8' },
      ]),
      '[tool_versions]\njq = "1.8" # why\n',
    );
  });

  it('keeps CRLF line endings', () => {
    assert.equal(
      setTomlValues('[tools]\r\njq = true\r\n', [{ table: 'tools', key: 'bat', value: true }]),
      '[tools]\r\njq = true\r\nbat = true\r\n',
    );
  });

  it('returns null for a layout it cannot edit safely', () => {
    const edit = [{ table: 'tools', key: 'jq', value: false }];
    assert.equal(setTomlValues('tools = { jq = true }\n', edit), null);
    assert.equal(setTomlValues('tools.jq = true\n', edit), null);
    assert.equal(setTomlValues('[tools\njq = true\n', edit), null);
    // The header and key are text inside a multi-line string, not a real table.
    assert.equal(setTomlValues('note = """\n[tools]\njq = true\n"""\n', edit), null);
  });
});
