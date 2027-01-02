# Improvement Backlog — 2027-01-02

Target: 40 · Found: 48 deduplicated items · Completed: 28/48

> **How to use this document — read before implementing anything.**
> As you finish each item, change `- [ ]` to `- [x]`, append ` ✅ <commit-sha>`,
> and bump the "Completed" counter above. This file is the source of truth for progress.
> One item = one commit, named like `fix(BUG-01): ...` / `feat(FEAT-02): ...`.

Catalogue audited: the modules under `cmd/agentenv/src/` (commands, config, generate, wizard,
toolchain, shell, adapters, integrations, ui, utils, cli), `.github/workflows/`, and the main
user docs (`usage.md`, `configuration.md`, `guides/exit-codes.md`), run through `.claude/skills/project-improvement-audit`. Method: a mechanical
harvest (build, lint, format:check, tests with coverage, `npm audit`, `npm outdated`, gitleaks,
actionlint, shellcheck), then sequential module-cluster batches. Every finding was read in the
code. Items marked **Reproduced** were also run against the built `dist/`, in temp directories
with a temp `HOME` and no real installs; the others are from reading only. The reproductions ran
on Windows. The 2026-10-17 backlog was compared so that completed items are not re-reported.
No source changes were made during the audit.

Paths are relative to `cmd/agentenv/src/` unless they start with `.github/`, `docs/` or `cmd/`.

Baseline at audit time: build ✓ · lint ✓ · format ✓ · tests 798/801 ✓ (3 skipped) ·
`npm audit` 0 vulns · gitleaks clean · actionlint clean · coverage 88.3% lines / 85.1% branches.
`npm run smoke` was not run.

Themes this round:
- **(a) Saving loses what the user wrote.** `apply` replaces a hand-written `mise.toml`, `add`
  turns an 8-line config into 78 lines without its comments, one missing `description` makes the
  file unparseable, and the wizard can overwrite the other scope's config.
- **(b) Undo doesn't restore.** `shell-fix --revert` says "Restored" but deletes the previous
  value, and unwiring Claude Code removes the user's own hooks that share an entry with rtk's.
- **(c) Documented settings that do nothing.** `[rtk.init]` and `tier0.git_bash_path` are parsed,
  validated and saved, but never read.
- **(d) Checks that disagree with `apply`.** `status` stays green on stale files, and reports
  drift that `agentenv apply` can't fix.

## Summary

| Lens | Count |  | Area | Count |
|------|-------|--|------|-------|
| bug | 30 |  | commands | 28 |
| ux | 9 |  | toolchain | 5 |
| feature | 5 |  | config / generate | 5 |
| test / ci / deps | 3 |  | ci / tests / deps / docs | 4 |
| a11y | 1 |  | shell | 4 |
| | |  | adapters / integrations | 2 |

Each item is counted once, under the area of its first reference.

## Cross-cutting sweeps   (SWEEP-NN)

- [x] **SWEEP-01** [bug] Decide per command whether the user-layered config or the project file applies, and use the project file wherever the target is the project's own `mise.toml` — `commands/uninstall.ts:594,621`, `commands/update.ts:146,227,284,420`, `commands/status.ts:302,372,420`, `commands/doctor.ts:405,577`, `commands/wizard.ts:97,125,132,257` · effort M · impact high ✅ 39574e3
  **Reproduced** for `uninstall` and `status`: with `hadolint` enabled only in the user config, a bare `uninstall` in a project plans to remove it, and `status` lists it although the project's `mise.toml` doesn't declare it. `docs/configuration.md` says layering deliberately covers agent wiring and tool checks, so keep that. But uninstall and update targets should come from the file, a layered-only tool needs `apply --scope user` as its `fix`, and the wizard must not save user-layer choices into the project file.
- [ ] **SWEEP-02** [bug] Treat mise-sourced `custom_tools` like catalog tools when verifying, upgrading and reporting — `toolchain/mise.ts:660-664,1122-1144`, `commands/status.ts:243-246`, `commands/doctor.ts:615` · effort M · impact med
  **Reproduced** for upgrades: `getUpgradeableTools` leaves them out. A failed install also shows no drift in `status` and isn't mentioned by `doctor`, although `docs/configuration.md` promises "installed and verified like a catalog tool".
- [ ] **SWEEP-03** [test] Add tests for the weakest files and raise their floors — `cmd/agentenv/scripts/check-coverage.mjs:29-40` · effort M · impact med
  Lines/branches now: `index` 78/50, `uninstall` 78/75, `superpowers` 80/88, `detector` 79/82, `apply` 81/72, `status` 82/72, `update` 83/70, `setup` 86/68, `wizard` 93/74. Carries over the open part of last round's SWEEP-03. Several bugs below sit in these files.
- [ ] **SWEEP-04** [deps] Take the outstanding major upgrades one at a time: `@inquirer/prompts` 8 → 10, `ora` 9 → 10, `typescript` 5.9 → 7.1 — `cmd/agentenv/package.json` · effort M · impact low
  The first two drive every prompt and spinner, so check the wizard by hand on Windows. Read the TypeScript migration notes before starting, and confirm that `typescript-eslint` supports the new major.
- [ ] **SWEEP-05** [ci] Close the gaps in the CI and release gates — `.github/workflows/ci.yml:92,104`, `.github/workflows/release.yml:67,103-110` · effort S · impact med
  The CLI-surface loops skip `add`, `remove` and `configure`. The release gate runs on Linux only, without `npm audit`, the coverage floors or a check that CI passed on that commit, and it pushes to `main` before publishing. It also interpolates `inputs.custom-version` straight into the shell; pass it through `env:`.

## Correctness bugs   (BUG-NN)

- [x] **BUG-01** `apply` replaces a hand-written project `mise.toml` with no backup or warning — `toolchain/mise.ts:603-614`, `commands/apply.ts:452-457`, `commands/uninstall.ts:364-368` · effort S · impact high ✅ 52e3b8a
  **Reproduced**: a file with `node = "22"` and a `[tasks.build]` table lost both, and `--dry-run` only said `[update]`. Call `backupBeforeFirstEdit` and warn when the agentenv header is missing. `--delete-mise-toml` also needs the header check before it unlinks the file.
- [x] **BUG-02** Saving a custom tool that has no `description` writes `description = undefined`, and the config no longer parses — `config/schema.ts:562,1031-1053` · effort S · impact high ✅ c07de5c
  **Reproduced**: validation reports nothing, but after the save every command fails with a TOML error. Omit the line when it is unset, and validate the field, which the docs call required.
- [x] **BUG-03** `add`/`remove` rewrite a minimal config with every default spelled out, and drop its comments — `commands/config-edit.ts:190,229-235`, `config/schema.ts:520-636` · effort M · impact high ✅ 4fb2456
  **Reproduced**: `add bat` turned 8 lines into 78 and lost the comment. It also wrote `gemini_cli = false` and `hadolint = false`, which now override the user config that enabled them. Edit only the changed keys in place.
- [x] **BUG-04** Choosing the other scope in the wizard overwrites that scope's existing config without reading it — `commands/wizard.ts:304-306,333` · effort M · impact high ✅ 494e476
  `base` is undefined when the scopes differ, so pins, custom tools and markers in the target file are lost. The review diff compares against the config that was found, not the one being replaced. Load the target file once the scope is chosen.
- [x] **BUG-05** `[rtk.init]` and `tier0.git_bash_path` are documented but never read — `commands/apply.ts:339-362`, `shell/detector.ts:164-180`, `config/schema.ts:577-592`, `docs/configuration.md:319,331` · effort S · impact med ✅ 65914eb
  **Reproduced** for rtk: with `codex_cli = false` under `[rtk.init]`, apply still ran `rtk init --codex`. For `git_bash_path`, a search finds no use outside the schema. Honor both, or remove them from the schema and docs.
- [x] **BUG-06** Unwiring Claude Code deletes the user's own hooks when they share an entry with rtk's — `adapters/claude.ts:187-202` · effort S · impact med ✅ a2eeb97
  **Reproduced**: a `Bash` entry holding `my-guard` and `rtk hook claude` was removed whole. Remove only the rtk command, and drop the entry only if it ends up empty.
- [x] **BUG-07** `shell-fix --revert` deletes the previous Codex `shell_path` and mise `shims_dir` instead of restoring them — `shell/detector.ts:1291-1318,1367-1403` · effort S · impact med ✅ 7772f5e
  **Reproduced**: both were recorded with a `previous` value, both reported as `reverted`, and both files ended up empty. The Claude and OpenCode handlers already restore `previous`.
- [x] **BUG-08** Tier 0 ignores `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_CONFIG_HOME` — `shell/detector.ts:712,771,815,1097,1161,1200` · effort S · impact med ✅ 0690cb5
  **Reproduced** for Claude: with `CLAUDE_CONFIG_DIR` set, the fix was written to `~/.claude/settings.json`, which that agent doesn't read. `status` checks the same wrong path and looks fine. Use the helpers in `adapters/agent-dirs.ts`.
- [x] **BUG-09** A comment after a table header makes the line-based TOML editors add a second table — `toolchain/mise.ts:445,469`, `shell/detector.ts:884,1129` · effort S · impact med ✅ 6fa207b
  **Reproduced** for mise: `[settings] # mine` got a second `[settings]`, which is invalid TOML in the global mise config. The Codex `[windows]` editor uses the same exact match. Share one header matcher.
- [x] **BUG-10** `apply` replaces a `shims_dir` the user set in the global mise config — `toolchain/mise.ts:223-230,442-461` · effort S · impact med ✅ 49a478b
  **Reproduced**. Only the `MISE_SHIMS_DIR` environment variable is honored. Read the configured value first and use it as the shims directory.
- [x] **BUG-11** A per-OS `version` table on a custom tool is reduced to the current OS when the config is saved — `config/schema.ts:861-873,566` · effort S · impact med ✅ 3f787b6
  **Reproduced**. The format is documented, so one `agentenv add` on Windows removes the macOS and Linux pins for the whole team.
- [x] **BUG-12** `--scope project` only looks in the current directory in `apply`, `update`, `uninstall`, `add` and `remove` — `commands/apply.ts:640`, `commands/update.ts:126`, `commands/uninstall.ts:578`, `commands/config-edit.ts:158` · effort S · impact med ✅ 967cfea
  **Reproduced** with `apply`: from a subdirectory it fails with "No agentenv.toml found", while `status --scope project` finds the parent's file as documented. Share one resolver.
- [x] **BUG-13** Partial pins such as `jq = "1.7"` can report drift forever — `commands/status.ts:397-401` · effort S · impact med ✅ cae6051
  `installedVersions.includes(pinned)` needs an exact match, but mise resolves `1.7` to a full version such as `1.7.1`, so `apply` can never clear the drift. Compare by version prefix, and treat `latest` as unpinned.
- [x] **BUG-14** `status` and `doctor` don't expand `~` in custom tool paths — `commands/status.ts:235-241`, `commands/doctor.ts:617-634`, `wizard/build.ts:225-245` · effort S · impact med ✅ a46f4da
  **Reproduced**: `~/bin/x.exe` exists, yet `status` says `MISSING on disk` and exits 1. The wizard does expand `~`, so it accepts the path.
- [x] **BUG-15** The committed `mise.toml` depends on the OS that ran `apply` — `toolchain/mise.ts:138-146` · effort M · impact med ✅ cd6d759
  **Reproduced**: on Windows, enabled `jless` and `ripgrep_all` are left out, so Windows and Linux teammates keep rewriting each other's file. Check whether mise's per-tool `os` option covers this, and emit every tool with it.
- [x] **BUG-16** Plain `agentenv update` exits 1 when mise can't update itself, e.g. a winget install — `commands/update.ts:189-203`, `toolchain/mise.ts:671-690` · effort S · impact med ✅ b25874d
  The message itself says winget doesn't support self-update, but the run still counts as failed even if every tool was upgraded. Make it a warning with the package manager's command, unless `--self` was passed.
- [x] **BUG-17** `status` can show Gemini, Codex or Cline as configured when they aren't — `commands/agent-files.ts:27-31,44,57-61` · effort S · impact med ✅ 3a3f7e1
  Any `~/.gemini/GEMINI.md` counts, including the user's own. Codex and Cline both check the same project `RTK.md`, so wiring one marks the other as done. Check for rtk's own content, as `claude_code` and `vibe` do.
- [x] **BUG-18** User-scope instructions send agents to a directory that has no mise config — `generate/agentsmd.ts:209-211` · effort S · impact med ✅ adb67f5
  They say to run `mise trust` and `mise install` in `~/.config/agentenv`, but the file is now in mise's `conf.d`. Say `agentenv apply --scope user`. Every user-scope agent session loads this text.
- [x] **BUG-19** The documented zsh setup, `source <(agentenv completion zsh)`, doesn't register the completion — `commands/completion.ts:146-176`, `docs/usage.md:276-277` · effort S · impact med ✅ 619b5f2
  The script has no `compdef` call and ends by running `_agentenv "$@"`, which only works when it is autoloaded from `fpath`. Read from the generated script, not tested in zsh. Register with `compdef` when sourced.
- [x] **BUG-20** The wizard saves custom tools without validating them — `commands/wizard.ts:151-213`, `commands/setup.ts:94-108` · effort S · impact med ✅ 4237e75
  An empty name or mise source is written to `agentenv.toml`, and the next command then rejects the file. Validate each prompt, and run `validateConfig` before saving.
- [x] **BUG-21** `generate.files = ["CLAUDE.md"]` produces a `CLAUDE.md` that imports a missing `AGENTS.md` — `generate/agentsmd.ts:255,381-386` · effort S · impact low ✅ cce518f
  **Reproduced**. Claude Code then gets no tool instructions. Inline the content when `AGENTS.md` isn't generated.
- [x] **BUG-22** Validation accepts wrong types that crash later — `config/schema.ts:1010-1019,1031` · effort S · impact low ✅ d576923
  **Reproduced**: `[custom_tools]` written as a table passes validation, then generation throws "object is not iterable". `tier0.check_enabled` and `git_bash_path` types aren't checked either.
- [x] **BUG-23** `apply --dry-run --json` always says `success: true`, even when a file in the plan has status `error` — `commands/apply.ts:691-712` · effort S · impact low ✅ d1ffb50
  An agent that checks the plan before applying gets a green light for a run that will fail. Derive `success` and the exit code from the file statuses.
- [ ] **BUG-24** Tier 0 reports success when it refuses to edit an invalid settings file — `shell/detector.ts:737-744,837-844,968-978` · effort S · impact low
  The refusal is only a `skipped` result, and the summary then says "agent shell config already up to date". Report it as a warning that names the file.
- [ ] **BUG-25** `checkGitBash` claims Git Bash whenever Git's directories are on PATH — `shell/detector.ts:285-291` · effort S · impact low
  This contradicts the comment at lines 154-157, which says PATH is not enough. In PowerShell it marks the shell as POSIX-compatible and hides the missing-utilities list.
- [ ] **BUG-26** A Superpowers check that times out is reported as "claude CLI not found" — `integrations/superpowers.ts:61-77,150-163` · effort S · impact low
  A timeout also gives a null exit code, so the user is sent to fix a PATH that is fine. Check `result.error` and report the timeout.
- [ ] **BUG-27** `update --watch` ignores edits saved while a re-apply is running or settling — `commands/update.ts:500,538-541` · effort S · impact low
  The event is dropped, not queued, so the last save may never be applied. Set a flag and run once more at the end.
- [ ] **BUG-28** `shell-fix --revert --dry-run` says "Reverted N" when a file is skipped — `commands/shell-fix.ts:127-139` · effort S · impact low
  The `skipped` branch returns before the `dryRun` check, so a preview looks like a real change and exits 1.

## UX & affordances   (UX-NN)

- [x] **UX-01** `status` prints "Validation: 1 error(s)" but never the error — `commands/status.ts:612-619,640-649` · effort S · impact med ✅ b3337c8
  **Reproduced** with an unnamed custom tool. Warnings are listed, errors only counted, so the user has to know to try `--json` or `doctor`.
- [x] **UX-02** `remove <agent>` leaves the agent's hooks and instruction blocks in place without saying so — `commands/config-edit.ts:229-284` · effort S · impact med ✅ 939057f
  The agent looks disabled, but its rtk hook keeps running. Print the matching `agentenv uninstall --unwire-agents <agent>` command, or offer to run it.
- [ ] **UX-03** `setup --yes --config <path>` silently ignores `--agents`, `--scope`, `--no-tier2`, `--no-rtk` and `--superpowers` — `commands/setup.ts:214-230` · effort S · impact low
  Make the combination a usage error (exit 2), as the other commands do for conflicting flags.
- [x] **UX-04** `apply --only files` ends with "everything is configured and verified" — `commands/apply.ts:329-333,795-800` · effort S · impact low ✅ 6ec0b34
  The summary only looks at `--skip-mise-install`, so a run that installed and wired nothing claims the opposite. Name the steps that ran.
- [ ] **UX-05** `doctor --section Tools` is a usage error when mise or the config is missing — `commands/doctor.ts:353-354,394,687-695` · effort S · impact low
  The early returns leave those sections out, so a valid name exits 2 with "No doctor section matched". Say why the section is unavailable.
- [ ] **UX-06** `uninstall --unwire-agents` hides what it did — `commands/uninstall.ts:538-552` · effort S · impact low
  On failure it prints only the errors, not the agents already unwired. With `--json` it also drops `messages`, including backup locations and manual steps.
- [ ] **UX-07** `update --json` leaves out `configPath`, `baseDir` and validation warnings — `commands/update.ts:109-111,153-161` · effort S · impact low
  `apply --json` has all three, so a script can't tell which config was updated.
- [ ] **UX-08** `doctor` gives incomplete or conflicting advice — `commands/doctor.ts:372-378,386-392,513-519` · effort S · impact low
  "shims on PATH" has no `fix`, although `apply --fix-path` exists on Windows. An rtk version that differs from the pin is `[ok]` here but can be drift in `status`.
- [ ] **UX-09** Correct the docs that disagree with the code — `docs/usage.md:304`, `docs/guides/exit-codes.md:107-108`, `docs/configuration.md:224` · effort S · impact low
  `usage.md` says `--json` always includes `exitCode`, while `exit-codes.md` limits it to three commands. `configuration.md` lists the ast-grep binary as `sg`, but agentenv checks for `ast-grep`.

## Accessibility   (A11Y-NN)

- [x] **A11Y-01** `status` shows a success tick on a file that counts as drift, and ignores ASCII mode — `commands/status.ts:749-757` · effort S · impact low ✅ d0e1084
  A file without its managed block is printed as a green `✓ … (managed marker block missing)`. Both glyphs are hardcoded, so `AGENTENV_ASCII=1` has no effect here. Use `failGlyph()` and `successGlyph()`.

## New functionality   (FEAT-NN)

- [ ] **FEAT-01** Make `status` and `doctor` detect generated files that are out of date with `agentenv.toml` — `commands/status.ts:442-453`, `commands/doctor.ts:593-612` · effort M · impact med
  **Reproduced**: after enabling `bat` without applying, all three files were still reported as managed and `AGENTS.md` didn't list it. `apply --dry-run` already works this out, so reuse its plan. Do this after BUG-15, or Windows and Linux will disagree.
- [ ] **FEAT-02** Add `--dry-run` to `setup --yes` — `commands/setup.ts:373-392` · effort M · impact med
  It is the command people run first, and it writes config, installs tools and edits files in the home directory with no preview.
- [ ] **FEAT-03** Include the Tier 0 and `gh` auth results in `status --json` — `commands/status.ts:100-127,557-571` · effort S · impact low
  The human report shows both, but agents are told to read the JSON and can't see that their own shell needs the fix.
- [ ] **FEAT-04** Complete values for `--only`, `--agents`, `--unwire-agents` and `doctor --section` — `commands/completion.ts:37-40` · effort S · impact low
  Only `--scope` and `--shell-fix` have values today. The first three can reuse the key lists the commands already have.
- [ ] **FEAT-05** Add one command that removes everything agentenv set up — `commands/uninstall.ts:334-380`, `integrations/superpowers.ts:127-148` · effort M · impact low
  Today it takes `uninstall`, `uninstall --unwire-agents --delete-mise-toml` and `shell-fix --revert`. The Superpowers plugin and `.agentenv-state/` are still left behind. Do this after BUG-06 and BUG-07.

---
## Execution Instructions

1. **Pick the mode per item.** Single-area items (`BUG`/`UX`/`A11Y`/`FEAT`): write a failing
   test first (`superpowers:test-driven-development`), then fix. For items not marked
   **Reproduced**, that test is also the confirmation: if it passes on the current code, drop the
   item. `SWEEP-*` items touch several modules: list every site first, fix them in one commit,
   then grep again. SWEEP-04 is one commit per dependency.
2. **One item = one commit.** Reference the item ID in the commit subject, e.g.
   `fix(BUG-01): ...`. Tick the item in a separate `docs: tick BUG-01 in improvement
   backlog` commit, matching the previous rounds. Keep the ID out of the source diff
   (code comments, test names). This file is deleted when the round is done, and IDs are
   reused next round.
3. **Mark progress here.** Flip `- [ ]` → `- [x]`, append ` ✅ <sha>`, and update the Completed counter.
4. **Fan out** (`superpowers:subagent-driven-development`) only for items that touch different
   files. BUG-02, BUG-03, BUG-11 and BUG-22 all edit `config/schema.ts`. BUG-07, BUG-08, BUG-09,
   BUG-24 and BUG-25 edit `shell/detector.ts`, and BUG-05 may too. BUG-01, BUG-09, BUG-10,
   BUG-15 and SWEEP-02 edit `toolchain/mise.ts`. SWEEP-01, SWEEP-02, BUG-13, BUG-14, UX-01,
   A11Y-01, FEAT-01 and FEAT-03 edit `commands/status.ts`. BUG-04 and BUG-20 edit the wizard.
5. **Verify before ticking.** From `cmd/agentenv/`: `npm run build && npm run lint && npm run format:check && npm test`
   (plus `npm run smoke` for apply/setup/adapter changes). Done = all four gates green. Use a temp
   `HOME` for anything that runs `apply`, because it edits the real `~/.claude`, `~/.codex` and
   similar. For BUG-03, check that a commented, minimal config keeps its comments and gains only
   the changed key. For BUG-15, compare the output generated on Windows and Linux.
6. **Docs.** When flags or behavior change, update `docs/usage.md` / `docs/configuration.md` and
   `docs/guides/exit-codes.md` in the same commit. Release notes are generated
   (`release.yml --generate-notes`), so there is no CHANGELOG to edit.
7. **Suggested order:** BUG-01 → BUG-02 → BUG-03 → BUG-04 → SWEEP-01 → BUG-06 → BUG-07 →
   BUG-05 → BUG-08 → the remaining med-impact S items → BUG-15 → FEAT-01 → SWEEP-02 → SWEEP-05 →
   SWEEP-03 → the low-impact items.
