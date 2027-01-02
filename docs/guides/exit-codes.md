# Exit codes and machine-readable output

`agentenv` is safe to drive from scripts: every command exits `0`, `1`, or
`2` with a stable meaning, most commands (`status`, `doctor`, `shell-fix`,
`apply`, `update`, `uninstall`, `add`, `remove`) can emit a single JSON
document on stdout, and a global `-q/--quiet` strips
banner chrome while keeping the data lines.

## The exit-code contract

| Code | Meaning |
|------|---------|
| `0` | Success / clean — the requested operation completed and the environment satisfies it |
| `1` | Operational issue — a command failed, or `status`/`doctor` detected real drift or failure |
| `2` | Usage error — invalid or missing arguments/flags |
| `130` | Cancelled — Ctrl+C at an interactive prompt (the wizard, an uninstall confirmation) |

`2` applies across every command: an unknown command/option or a missing
required argument exits `2` (the contract is enforced at the commander
boundary, `src/cli/exit.ts`). `--help` and `--version` exit `0` — they are
successful informational exits, not errors.

### Per-command semantics

| Command | `0` when | `1` when |
|---------|----------|----------|
| `setup` (alias `configure`) | config written and (where requested) tools/applied | any step failed. Idempotent: an existing config is updated in place, never a failure. A user-cancel at the review screen exits `0` (an intentional no-op, not an error). |
| `apply` | all steps completed with no failures | any step failed (mise missing, install failed, tool verification failed, …); with `--dry-run`, apply would fail on a generated file (`success: false` and `errors` in `--json`) |
| `status` | no validation errors AND no drift (see below) | config missing or invalid, or drift detected |
| `update` | tools/runtime updated to latest | an update step failed, including a failed shims precondition |
| `uninstall` | targets removed from the mise store (or nothing to remove — "Nothing to uninstall."); `--dry-run` previews and exits `0` | no config found, unknown tool argument, mise missing with real targets, a failed `mise ls --json`/`mise uninstall`, or a non-TTY run without `--yes` |
| `add` / `remove` | the config was edited (and applied unless `--no-apply`), or there was nothing to change | no config found, invalid config, or the apply step failed. An unknown tool/agent key is a usage error (`2`) |
| `doctor` | no `fail` items | any `fail` item (`warn` items do not flip the code) |
| `shell-fix` | the manifest was shown, or `--revert` restored every recorded file (a no-op manifest also exits `0`) | `--revert` left at least one file untouched because you changed the value after agentenv wrote it |

### `status` drift definition

`status` exits `1` when any of these is true:

- validation errors are present (validation warnings alone do **not** flip it);
- an enabled catalog tool is genuinely **missing**: not on PATH, not in mise's
  store, and no shim for it exists on disk. A tool that `apply` itself skips is
  never drift — it is reported (`~` / `-`) without flipping the exit code:
  - `needs-new-terminal` — mise reports it installed but the current shell's
    PATH is stale (`~` in `status`);
  - `manual` — it has no mise fallback on this platform, so agentenv never
    writes it into `mise.toml` and it effectively means "install manually", not
    "drift" (`-` in `status`). This mirrors `apply`'s verify classification, so
    a tool `apply` deliberately skips is never flagged elsewhere;
- an enabled catalog tool is explicitly pinned to a version (`tool_versions`
  in `agentenv.toml`, or agentenv's internal pin) and mise has installed a
  different version for it (a tool left at `latest` is never version drift —
  there is no fixed expectation to drift from);
- an enabled agent is installed but not configured (`installed && !configured`).
  An enabled-but-never-installed agent is **not** drift (it is reported with
  `installed: false` but doesn't flip the code, matching `doctor`, which
  warns rather than fails on a missing agent CLI);
- a generated file (`mise.toml`, `AGENTS.md`, `CLAUDE.md`) is missing, or
  exists but is missing its managed marker block;
- an enabled integration reports a `missing` or `drifted` state for one of
  the agents it targets. `unsupported` is not drift — it is a documented,
  benign state for agents without a native installer;
- a `custom_tools` entry marked `already_installed` has its OS-specific path
  missing on disk (status flags it as `MISSING on disk`).

## `--json`

`--json` is available on `status`, `doctor`, `shell-fix`, `apply`, `update`,
`uninstall`, `add`, `remove` and `setup --yes`. When set, the
command emits a **single JSON document on stdout and nothing else** (diagnostics
stay on stderr, which is silent on success), skips banner/color, and implies
quiet mode. The process exit code still applies — it is set by the same logic
as the human path and is mirrored inside the document as `exitCode` — so a
consumer can branch on both the code and the structured body.

Where a command knows how to repair a problem it says so in a `fix` field: on
`doctor` items, and on `status` agents, tools and generated files that have
drifted (for example `"fix": "agentenv apply"`, or
`agentenv apply --scope user` for a user-scope config). The field is absent
when there is nothing to run, so check for its presence rather than a value.

`shell-fix --json` prints the recorded Tier 0 manifest (or an empty one) and is
show-only: combining `--json` with the mutating `--revert` is a usage error and
exits `2`.

`status --json` always emits a complete document, including on missing or
invalid config:

- **no config found** → `config: null`, `scope: null`, `baseDir: null`, empty
  collections, `exitCode: 1`;
- **config found but unreadable/invalid** → `config: <path>` (the path is kept
  so a consumer can distinguish "no config" from "broken config"), the parse
  or validation message(s) in `validation.errors`, all other collections
  empty, `exitCode: 1`.

The mutating commands (`apply`, `update`, `uninstall`, `add`, `remove`) share
one envelope, emitted once on completion (or failure):

```json
{ "schemaVersion": 1, "success": true, "messages": [], "errors": [], "...": "command-specific fields" }
```

`schemaVersion` is bumped on any breaking change to these documents, and
`messages`/`errors` are always arrays. `apply` adds `configPath`, `baseDir`,
`warnings` and `elapsedMs` (also on early failures, as `null`/`[]`);
`uninstall`/`add`/`remove` keep a convenience `message` string alongside the
arrays. Only `status`, `doctor` and `shell-fix` mirror the exit code as
`exitCode`; for the others the process exit code is the contract. `setup --yes --json` emits the same envelope with the run's output captured
into `messages`/`errors`; `--json` without `--yes` is a usage error (exit `2`).

Example:

```sh
$ agentenv status --json | jq .exitCode
1
```

## Global `-q/--quiet`

`-q` (or `--quiet`) is global — it can appear before or after the subcommand.
It:

- suppresses banner/footer chrome — the `=== ... ===`-delimited heading and
  complete lines rendered via the banner helper;
- keeps the data lines themselves, including result lines a script may want
  (`Setup complete!`, `Update complete!`, `Configuration applied
  successfully!`);
- leaves stderr unchanged;
- implies nothing about JSON: `--json` *implies* quiet, but quiet does **not**
  imply JSON (the human data lines are still printed).

Banners are also gated on `process.stdout.isTTY`, so piped output already
starts at the data even without `-q`.