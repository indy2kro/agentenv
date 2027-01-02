import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  generateClaudeMd,
  generateAgentsMd,
  generateInstructionFiles,
  removeMarkerBlock,
  updateWithMarkers,
} from './agentsmd.js';
import { DEFAULT_CONFIG } from '../config/schema.js';
import type { AgentenvConfig } from '../config/schema.js';

const start = '<!-- agentenv-managed-start -->';
const end = '<!-- agentenv-managed-end -->';

describe('managed instruction blocks', () => {
  it('appends a managed block without replacing user content when markers are absent', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-markers-'));
    const filePath = path.join(directory, 'AGENTS.md');
    const originalContent = '# My instructions\n\nKeep this.\n';
    fs.writeFileSync(filePath, originalContent);

    updateWithMarkers(filePath, `${start}\nmanaged\n${end}\n`, start, end);

    assert.equal(
      fs.readFileSync(filePath, 'utf8'),
      '# My instructions\n\nKeep this.\n\n<!-- agentenv-managed-start -->\nmanaged\n<!-- agentenv-managed-end -->\n',
    );
    // this file predated agentenv (no markers), so its original
    // content is backed up before the first append.
    assert.equal(fs.readFileSync(`${filePath}.agentenv-backup`, 'utf8'), originalContent);
  });

  it('replaces only the existing managed block and preserves surrounding content', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-markers-'));
    const filePath = path.join(directory, 'CLAUDE.md');
    fs.writeFileSync(filePath, `before\n${start}\nold\n${end}\nafter\n`);

    updateWithMarkers(filePath, `${start}\nnew\n${end}\n`, start, end);

    assert.equal(fs.readFileSync(filePath, 'utf8'), `before\n${start}\nnew\n${end}\nafter\n`);
  });

  it('is idempotent: an identical re-apply makes no changes', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-markers-'));
    const filePath = path.join(directory, 'AGENTS.md');
    const content = `${start}\nmanaged\n${end}\n`;
    fs.writeFileSync(filePath, content);

    const result = updateWithMarkers(filePath, content, start, end);

    assert.equal(result.success, true);
    assert.equal(result.updated, false);
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);
  });

  it('matches a CRLF file when replacing the managed block', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-markers-'));
    const filePath = path.join(directory, 'CLAUDE.md');
    fs.writeFileSync(filePath, `before\r\n${start}\r\nold\r\n${end}\r\nafter\r\n`);

    updateWithMarkers(filePath, `${start}\nnew\n${end}\n`, start, end);

    assert.equal(
      fs.readFileSync(filePath, 'utf8'),
      `before\r\n${start}\r\nnew\r\n${end}\r\nafter\r\n`,
    );
  });

  it('matches a CRLF file when appending a managed block', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-markers-'));
    const filePath = path.join(directory, 'AGENTS.md');
    fs.writeFileSync(filePath, '# My instructions\r\n\r\nKeep this.\r\n');

    updateWithMarkers(filePath, `${start}\nmanaged\n${end}\n`, start, end);

    assert.equal(
      fs.readFileSync(filePath, 'utf8'),
      `# My instructions\r\n\r\nKeep this.\r\n\r\n${start}\r\nmanaged\r\n${end}\r\n`,
    );
  });

  it('fails safely when a file has only one marker (partial write)', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-markers-'));
    const filePath = path.join(directory, 'AGENTS.md');
    fs.writeFileSync(filePath, `user text\n${start}\nome-players\n`);

    const result = updateWithMarkers(filePath, `${start}\nmanaged\n${end}\n`, start, end);

    assert.equal(result.success, false);
    assert.equal(result.updated, false);
    assert.match(result.message, /only one managed marker/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), `user text\n${start}\nome-players\n`);
  });
});

describe('removeMarkerBlock (unwire)', () => {
  it('deletes the file when it holds only the agentenv-managed block', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-unwire-'));
    const filePath = path.join(directory, 'AGENTS.md');
    fs.writeFileSync(filePath, `${start}\nmanaged\n${end}\n`);

    const result = removeMarkerBlock(filePath, start, end);

    assert.equal(result.success, true);
    assert.equal(result.removed, true);
    assert.equal(result.deleted, true);
    assert.equal(fs.existsSync(filePath), false);
  });

  it('strips only the managed block and preserves surrounding user content', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-unwire-'));
    const filePath = path.join(directory, 'AGENTS.md');
    fs.writeFileSync(filePath, `# My notes\n\n${start}\nmanaged\n${end}\n\nmore notes\n`);

    const result = removeMarkerBlock(filePath, start, end);

    assert.equal(result.success, true);
    assert.equal(result.removed, true);
    assert.equal(result.deleted, false);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(content, '# My notes\n\nmore notes\n');
    assert.ok(!content.includes(start));
  });

  it('is idempotent: a second removal is a no-op once the block is gone', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-unwire-'));
    const filePath = path.join(directory, 'AGENTS.md');
    fs.writeFileSync(filePath, `intro\n${start}\nmanaged\n${end}\noutro\n`);

    const first = removeMarkerBlock(filePath, start, end);
    assert.equal(first.removed, true);
    const contentAfterFirst = fs.readFileSync(filePath, 'utf8');

    const second = removeMarkerBlock(filePath, start, end);
    assert.equal(second.success, true);
    assert.equal(second.removed, false);
    assert.match(second.message, /no managed block/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), contentAfterFirst);
  });

  it('leaves a file with no markers untouched', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-unwire-'));
    const filePath = path.join(directory, 'NOTES.md');
    fs.writeFileSync(filePath, 'just user content\n');

    const result = removeMarkerBlock(filePath, start, end);

    assert.equal(result.success, true);
    assert.equal(result.removed, false);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'just user content\n');
  });

  it('is a no-op when the file does not exist', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-unwire-'));
    const filePath = path.join(directory, 'MISSING.md');

    const result = removeMarkerBlock(filePath, start, end);

    assert.equal(result.success, true);
    assert.equal(result.removed, false);
    assert.match(result.message, /does not exist/);
  });

  it('fails safely on a partial write (only one marker present)', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-unwire-'));
    const filePath = path.join(directory, 'AGENTS.md');
    fs.writeFileSync(filePath, `intro\n${start}\nonly start\n`);

    const result = removeMarkerBlock(filePath, start, end);

    assert.equal(result.success, false);
    assert.match(result.message, /only one managed marker/);
    assert.equal(fs.readFileSync(filePath, 'utf8'), `intro\n${start}\nonly start\n`);
  });

  it('matches a CRLF file when stripping the managed block', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-unwire-'));
    const filePath = path.join(directory, 'AGENTS.md');
    fs.writeFileSync(filePath, `intro\r\n${start}\r\nmanaged\r\n${end}\r\noutro\r\n`);

    const result = removeMarkerBlock(filePath, start, end);

    assert.equal(result.success, true);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'intro\r\n\r\noutro\r\n');
  });
});

describe('generated AGENTS.md tool listing', () => {
  it('renders rtk only once (in the RTK section, not the categorized tools)', () => {
    const config: AgentenvConfig = {
      scope: 'project',
      tools: { ripgrep: true, rtk: true },
      rtk: { enabled: true },
    };
    const output = generateAgentsMd(config);
    assert.equal((output.match(/### Token Optimization/g) ?? []).length, 1);
    assert.equal((output.match(/\*\*rtk\*\*/g) ?? []).length, 1);
    assert.equal((output.match(/- \*\*ripgrep\*\*/g) ?? []).length, 1);
  });

  it('still lists rtk under the categorized tools when rtk rewriting is disabled', () => {
    const config: AgentenvConfig = {
      scope: 'project',
      tools: { rtk: true },
      rtk: { enabled: false },
    };
    const output = generateAgentsMd(config);
    assert.equal((output.match(/### Token Optimization/g) ?? []).length, 1);
    assert.equal((output.match(/--- RTK Configuration/m) ?? []).length, 0);
  });

  it('never calls RTK "Red Teaming Kit"', () => {
    const config: AgentenvConfig = {
      scope: 'project',
      tools: { rtk: true },
      rtk: { enabled: true },
    };
    const output = generateAgentsMd(config);
    assert.doesNotMatch(output, /Red Teaming Kit/);
    assert.match(output, /Rust Token Killer|CLI proxy that reduces LLM token consumption/);
  });

  it('points agents at the `rtk proxy` escape hatch', () => {
    const config: AgentenvConfig = {
      scope: 'project',
      tools: { rtk: true },
      rtk: { enabled: true },
    };
    const output = generateAgentsMd(config);
    assert.match(output, /rtk proxy <cmd>/);
  });

  it('only recommends General Instructions tips for tools that are enabled', () => {
    const withBat = generateAgentsMd({
      scope: 'project',
      tools: { bat: true, eza: true },
    });
    assert.match(withBat, /use `bat --plain --paging=never`/);
    assert.match(withBat, /use `eza` instead of `ls`/);

    const withoutBat = generateAgentsMd({
      scope: 'project',
      tools: { ripgrep: true },
    });
    assert.doesNotMatch(withoutBat, /`bat`/);
    assert.doesNotMatch(withoutBat, /`eza`/);
    assert.match(withoutBat, /use `rg` \(ripgrep\) instead of `grep -r`/);
  });

  it('does not tell agents to pipe diffs through the interactive `delta` pager', () => {
    const output = generateAgentsMd({ scope: 'project', tools: { git_delta: true } });
    assert.doesNotMatch(output, /use `delta` for syntax-highlighted output/);
    assert.match(output, /git --no-pager diff/);
  });

  it('drops the "Supported Agents" section', () => {
    const output = generateAgentsMd({ scope: 'project', agents: { claude_code: true } });
    assert.doesNotMatch(output, /## Supported Agents/);
  });

  it('uses scope-aware wording for a user-scope config instead of "this repository"', () => {
    const projectOutput = generateAgentsMd({ scope: 'project' });
    const userOutput = generateAgentsMd({ scope: 'user' });

    assert.match(projectOutput, /operating in this repository/);
    assert.match(projectOutput, /in the repo root/);
    assert.doesNotMatch(userOutput, /this repository/);
    assert.doesNotMatch(userOutput, /repo root/);
    assert.match(userOutput, /configured globally by agentenv/);
    assert.match(userOutput, /run `agentenv apply --scope user`/);
  });
});

describe('generateInstructionFiles (config.generate.files)', () => {
  const metaConfig: AgentenvConfig = { scope: 'project', agents: { claude_code: true } };

  it('generates both AGENTS.md and CLAUDE.md by default', () => {
    const files = generateInstructionFiles(metaConfig, '/base');
    assert.deepEqual(
      files.map((file) => file.path),
      [path.join('/base', 'AGENTS.md'), path.join('/base', 'CLAUDE.md')],
    );
  });

  it('honors a requested subset of files', () => {
    const files = generateInstructionFiles(
      { ...metaConfig, generate: { files: ['AGENTS.md'] } },
      '/base',
    );
    assert.deepEqual(
      files.map((file) => file.path),
      [path.join('/base', 'AGENTS.md')],
    );
  });

  it('generates nothing when only unknown file names are requested', () => {
    const files = generateInstructionFiles(
      { ...metaConfig, generate: { files: ['README.md'] } },
      '/base',
    );
    assert.deepEqual(files, []);
  });
});

describe('generateClaudeMd', () => {
  it('imports AGENTS.md with an @import, not a markdown link', () => {
    const out = generateClaudeMd({ rtk: { enabled: false } } as AgentenvConfig);
    assert.match(out, /^@AGENTS\.md$/m);
    assert.doesNotMatch(out, /\]\(\.\/AGENTS\.md\)/);
  });

  it('only claims RTK hooks when rtk is enabled', () => {
    assert.doesNotMatch(
      generateClaudeMd({ rtk: { enabled: false } } as AgentenvConfig),
      /RTK hooks are configured/,
    );
    assert.match(
      generateClaudeMd({ rtk: { enabled: true } } as AgentenvConfig),
      /RTK hooks are configured/,
    );
  });
});

describe('platform-unsupported tools in generated output', () => {
  const cfg = (scope: 'user' | 'project'): AgentenvConfig =>
    ({ scope, tools: { ripgrep: true, jless: true } }) as AgentenvConfig;

  it('lists jless with a caveat in a shared project file', () => {
    const out = generateAgentsMd(cfg('project'));
    assert.match(out, /\*\*jless\*\*.*\(not available on Windows\)/);
    assert.doesNotMatch(out, /\*\*ripgrep\*\*.*not available/);
  });

  it(
    'omits unsupported tools from a user-scope file on that platform',
    { skip: process.platform !== 'win32' },
    () => {
      assert.doesNotMatch(generateAgentsMd(cfg('user')), /\*\*jless\*\*/);
    },
  );
});

describe('changed markers', () => {
  it('refuses to add a second block when one exists under the default markers', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-markers-'));
    try {
      const file = path.join(dir, 'AGENTS.md');
      fs.writeFileSync(
        file,
        '<!-- agentenv-managed-start -->\nold\n<!-- agentenv-managed-end -->\n',
      );
      const result = updateWithMarkers(
        file,
        '<!-- s -->\nnew\n<!-- e -->',
        '<!-- s -->',
        '<!-- e -->',
      );
      assert.equal(result.success, false);
      assert.match(result.message, /different markers/);
      assert.match(fs.readFileSync(file, 'utf-8'), /old/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('generated guidance', () => {
  it('points agents at doctor/status JSON for self-diagnosis', () => {
    const out = generateAgentsMd({ tools: { ripgrep: true } } as AgentenvConfig);
    assert.match(out, /agentenv doctor --json/);
    assert.match(out, /agentenv status --json/);
  });

  it('tells agents to download the tldr cache when tealdeer is enabled', () => {
    assert.match(
      generateAgentsMd({ tools: { tealdeer: true } } as AgentenvConfig),
      /tldr --update/,
    );
    assert.doesNotMatch(
      generateAgentsMd({ tools: { ripgrep: true } } as AgentenvConfig),
      /tldr --update/,
    );
  });

  it('generates CLAUDE.md by default only when claude_code is enabled', () => {
    const names = (agents: Record<string, boolean>): string[] =>
      generateInstructionFiles({ agents } as AgentenvConfig, '.').map((f) => path.basename(f.path));
    assert.deepEqual(names({ claude_code: true }), ['AGENTS.md', 'CLAUDE.md']);
    assert.deepEqual(names({ codex_cli: true }), ['AGENTS.md']);
  });
});

describe('backup reporting', () => {
  it('mentions the backup path when the first edit to a pre-existing file creates one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentenv-backup-msg-'));
    try {
      const file = path.join(dir, 'AGENTS.md');
      fs.writeFileSync(file, 'my own notes\n');
      const result = updateWithMarkers(
        file,
        '<!-- s -->\nx\n<!-- e -->',
        '<!-- s -->',
        '<!-- e -->',
      );
      assert.equal(result.success, true);
      assert.match(result.message, /original backed up to .*AGENTS\.md\.agentenv-backup/);
      const second = updateWithMarkers(
        file,
        '<!-- s -->\ny\n<!-- e -->',
        '<!-- s -->',
        '<!-- e -->',
      );
      assert.doesNotMatch(second.message, /backed up/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('generateAgentsMd — custom tools', () => {
  const config: AgentenvConfig = {
    scope: 'project',
    agents: { claude_code: true },
    tools: { ripgrep: true },
    custom_tools: [
      { name: 'my-lint', description: 'Project linter', mise_source: 'github:acme/my-lint' },
      {
        name: 'corp-cli',
        description: 'Internal deploy CLI',
        already_installed: true,
        path_windows: String.raw`C:\tools\corp.exe`,
        path_linux: '/opt/corp/bin/corp',
      },
    ],
  };

  it("lists each custom tool with its own description instead of 'Available via agentenv'", () => {
    const md = generateAgentsMd(config);
    assert.match(md, /- \*\*my-lint\*\* \(binary: `my-lint`\): Project linter/);
    assert.doesNotMatch(md, /my-lint.*Available via agentenv/);
  });

  it('lists already-installed custom binaries with their per-OS paths', () => {
    const md = generateAgentsMd(config);
    assert.match(md, /\*\*corp-cli\*\*.*Internal deploy CLI/);
    assert.ok(md.includes(String.raw`C:\tools\corp.exe`));
    assert.ok(md.includes('/opt/corp/bin/corp'));
  });
});

describe('generateAgentsMd — honesty about what is installed and wired', () => {
  const base: AgentenvConfig = {
    scope: 'project',
    agents: { claude_code: true },
    tools: { ripgrep: true, tokei: true },
    rtk: { enabled: true },
  };

  it('marks tokei as a manual install, since agentenv never installs it', () => {
    const line = generateAgentsMd(base)
      .split('\n')
      .find((l) => l.includes('**tokei**'));
    assert.ok(line, 'tokei is still listed');
    assert.match(line, /install manually/);
  });

  it('does not claim transparent rewriting for agents that have no rtk hook', () => {
    const hookless = generateAgentsMd({ ...base, agents: { claude_code: true, windsurf: true } });
    assert.match(hookless, /Windsurf.*prefix.*`rtk`/i);

    const hooked = generateAgentsMd(base);
    assert.doesNotMatch(hooked, /no rewrite hook/);
  });

  it('says inside the managed block that edits there are overwritten', () => {
    const md = generateAgentsMd(base);
    const block = md.slice(md.indexOf(start), md.indexOf(end));
    assert.match(block, /overwritten on apply/);
  });
});

describe('recovery advice for a missing tool', () => {
  it('sends user-scope agents to agentenv, not to a directory mise does not read', () => {
    const content = generateAgentsMd({ ...DEFAULT_CONFIG, scope: 'user' });
    assert.match(content, /If a listed tool is missing, run `agentenv apply --scope user`/);
    assert.doesNotMatch(content, /mise install/);
  });
});

describe('CLAUDE.md without AGENTS.md', () => {
  it('holds the instructions itself instead of importing a file that is not generated', () => {
    const files = generateInstructionFiles({
      ...DEFAULT_CONFIG,
      generate: { ...DEFAULT_CONFIG.generate, files: ['CLAUDE.md'] },
    });
    assert.equal(files.length, 1);
    assert.doesNotMatch(files[0].content, /@AGENTS\.md/);
    assert.match(files[0].content, /\*\*ripgrep\*\*/);
  });
});
