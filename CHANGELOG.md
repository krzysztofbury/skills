# Changelog

All notable changes to this project are documented in this file. Every merge
to `main` is released as a new [semantic version](https://semver.org/); the
section for that version becomes the GitHub release notes. See
[RELEASE.md](RELEASE.md).

## [8.0.0] - 2027-01-02

### Changed

- `video-edit`: transcription uses [TinyASR](https://github.com/dkaraush/tinyasr)
  instead of Whisper. It is much faster, needs about 120 MB of memory and places
  words at pauses more exactly, so cuts are cleaner. It hears technical terms
  less well, above all those of one language inside speech in another, and gives
  no confidence per word, so read names, numbers and terms before they go into
  subtitles. To update: install git and [Rust](https://rustup.rs) 1.85 or
  newer, then run `python3 scripts/tinyasr.py --setup en pl` in the skill's
  directory with your languages. Existing transcripts keep working.
  `whisper-ctranslate2` is no longer used.

### Added

- `video-edit`: `VIDEO_EDIT_TERMS` and the brand profile's `terms` name words
  to expect in a recording.

### Fixed

- `video-edit`: a word that starts inside a measured silence now starts after
  it, in older transcripts too. `transcribe.sh` measures pauses on the first
  audio track, the one `render.py` uses, and goes on with the other sources
  when one fails.

## [7.6.2] - 2027-01-01

### Changed

- `designer`: replace retired `review-animations` references with
  `improve-animations` (`review` mode) following the upstream animation skill
  consolidation.

## [7.6.1] - 2026-12-30

### Fixed

- `video-edit`: `render.py` writes `final.otio` with any `python3` on `PATH`
  that has `opentimelineio`, so a version manager's Python that hides the
  system one no longer skips the file. `--otio-only` writes it again without a
  render.
- `video-edit`: `verify.py` no longer pads the last step of a level check with
  silence, which failed good bleeps.

### Changed

- `video-edit`: renders use less CPU time. Segments are encoded with a faster
  preset at higher quality (larger temporary files in `work/`), the loudness
  pass no longer decodes the video, and the final encode uses the `medium`
  preset.

## [7.6.0] - 2026-12-29

### Added

- `chief-of-staff`: attended-only Fast-track section (section 5) supporting
  immediate `agent-run` fast-start on existing cards and a no-card worktree +
  cold-reviewer fast-track path that stops at a green PR by default and exits
  to a normal issue on scope growth or a second `VERDICT: CHANGES`. When the owner
  asked for the merge too, a fresh `approver` decides it.

## [7.5.0] - 2026-12-29

### Changed

- `devops`: verify exact target commit/version deploy approvals and later owner
  withdrawals with `agent-gate deploy` when installed, with a fail-closed
  fallback via `gh api` when absent.

## [7.4.0] - 2026-12-29

### Changed

- `approver`: delegate deterministic PR gate facts (owner pre-approval and
  head approval checks, base-branch escalation path hits and merge-allowlist
  presence, audit-baseline and lockfile/advisory standing exceptions, workflow
  rerun attempts) to `agent-gate pr` when installed, with a concise fail-closed
  fallback when absent, and read `.agents/principles.md` and `.agents/goals.md`
  when present.

## [7.3.0] - 2026-12-29

### Added

- `empirical-research`: evaluate proposed features, refactors, or ideas against
  project principles, measurable goals, primary sources, and a bounded
  empirical check, returning `VERDICT: KILL`, `RESHAPE`, or `BUILD`.

## [7.2.0] - 2026-12-29

### Added

- `agent-gate`: read-only deterministic fact collector (`agent-gate pr` and
  `agent-gate deploy`) linked to `~/.local/bin/agent-gate` by the installer.
  Reports base/head SHAs, complete file list with old rename paths, base-branch
  `.agents/merge-allowlist` presence, escalation path hits next to every item of
  the policy, `Owner:` comments and pre-approvals, `.agents/audit-baseline.json`
  monotonic-decrease checks, lockfile version, source and advisory facts, and
  workflow rerun attempts (`attempt > 1`). It decides nothing.

## [7.1.0] - 2026-12-29

### Changed

- `chief-of-staff`: starts a third round of fixes without asking the owner when
  every fix is small. A large or risky fix, one that changes what was agreed, and
  a fourth round still go to the owner. While the runner is paused or at its
  usage limit, an attended session asks first and an unattended pass waits.
- `chief-of-staff`: an owner's answer that allows a round holds until the next
  `VERDICT: CHANGES`, so the same round is not asked about twice.

## [7.0.0] - 2026-12-28

A pull request that only fell behind `main` keeps its reviews. If a runner of
yours refuses `agent-merge --update` to the approver, allow it, or the approver
stops there.

### Added

- `agent-merge --reviewed SHA`: goes on only when nothing but the base branch
  was merged in since the reviewed head. Each merge must hold exactly what git
  makes of it; only a conflict in `CHANGELOG.md` may be resolved by hand, with
  the pull request's own entry unchanged and in its place.

### Changed

- `approver`: decides on a branch that is behind and merges it with
  `agent-merge --update`, instead of sending it back. Reviews and an owner's
  approval of an earlier head count when `agent-merge` proves that only `main`
  was merged in and CI is green. `UPDATE: review again` asks for new reviews.
- `chief-of-staff`, `developer`: after a plain merge of `main`, the developer
  reports `Only main merged since <SHA>` and the approver starts without new
  reviews. A pull request held for an overlap is still reviewed again.
- `rules/AGENTS.md`: the rule to merge only the reviewed head allows the same.
- `reviewer`, `security-auditor`, `designer`: a verdict names the full head SHA.

### Security

- `agent-merge --update` checks GitHub's update in a temporary repository that
  it fetches from GitHub, and no longer trusts the remotes and objects of the
  local clone. It needs no clone, and updates only a pull request into the
  default branch.

## [6.1.0] - 2026-12-28

### Added

- `developer`: proves each claim in the pull request at the place where it comes
  true (the real trigger, the code that reads the event, every call site, the
  document it cites), and lists the `Escalation items:` of the final diff in `STATUS: READY`.
- `chief-of-staff`: orders issues that overlap with a `Blocked by #N` line, or
  holds the next review of one until the other has merged.

### Changed

- `chief-of-staff`: builds the `Covers` lines of a pre-approval from the diff
  once a pull request is open, and asks about the merge for each issue when one
  go covers several.
- `chief-of-staff`: closes an issue once its work is merged. Checks that only
  the owner can do move to their own issue first, instead of keeping the build
  issue open. An unattended pass that cannot close issues still moves the card
  to Blocked.

## [6.0.1] - 2026-12-26

### Changed

- `chief-of-staff`: move `approver` to the `light` tier (deterministic checklist
  and `agent-merge`), and step `developer` down from `heavy` when restarting on
  localized `VERDICT: CHANGES` feedback.
- `rules/AGENTS.md`: phrase subagent model guidance in harness-portable tiers
  with examples for both Claude Code and Antigravity.

## [6.0.0] - 2026-12-23

### Security

- `block-dangerous.sh`: a directory in `CLAUDE_HOOK_DISPOSABLE_ROOTS` that is a
  symlink no longer counts as disposable, so a scratch folder replaced by a
  link does not open the link's target to `rm -rf` without a question. An entry
  with a `..` no longer counts either. If you list one of these on purpose, list
  the real directory instead.
- `antigravity/command-guard.sh`: an artifact directory that is a symlink is
  refused also when its path ends in a slash.

## [5.4.1] - 2026-12-23

### Security

- `retro`: the ledger examples put text in single quotes, and the skill says
  why. In double quotes, a command quoted in a note would run in the shell.

## [5.4.0] - 2026-12-23

### Added

- `developer`: before review, breaks each condition the change adds or edits on
  purpose, one at a time. A break that no test notices is a missing test.
- `test-audit`: `references/test-methods.md` describes how: prove the setup
  first, never run a break that could touch something real, and add no
  dependency for it.
- `retro`: for a repeated problem, proposes an automatic check (a lint rule, a
  test, a type, a hook) before a written rule. Lint rules and tests are now
  targets of their own.

### Changed

- `chief-of-staff`: when the owner accepts a repeated problem without choosing a
  remedy, the issue asks to remove the cause, and prefers a check to a written
  rule.
- `developer`, `reviewer`: a test of something that already holds on `main`
  proves itself against a version broken on purpose.

## [5.3.0] - 2026-12-23

### Added

- `test-audit`: `references/test-methods.md`, which method fits which risk:
  property-based tests with at least two properties, old against new on the
  same inputs, protected acceptance tests, and small formal models (TLA+), plus
  how to treat flaky tests and what counts as a weakened test.
- `architect`: decides whether a design needs a formal model, protected
  acceptance tests or a comparison with the old version, and states the
  model's rules in plain English.
- `developer`: never weakens a test to pass, leaves protected acceptance tests
  alone, updates a model with its protocol, and treats a flaky test as a bug.
- `reviewer`: looks for weakened tests, and asks for proof that a model's
  checker fails on a design broken on purpose.
- `approver`: names a check that only went green after an unexplained rerun.

## [5.2.0] - 2026-12-23

### Added

- `retro`: notes. `scripts/ledger.py note` records a problem that got in the
  way of an issue (`owner/repo#N`) or of work without one
  (`owner/repo@short-label`), in a private SQLite file outside every
  repository; `RETRO_NOTES` moves it, but never into one. `notes` lists them,
  `problems` counts the distinct refs behind each problem, and `problem`
  records whether it was asked, accepted, rejected or fixed.
- The role skills note a problem that cost real time, when `retro` is
  installed.

### Changed

- `retro`: an unattended run only takes notes, and the first line of its report
  is `RETRO: DONE` or `RETRO: FAILED`. It no longer comments on the issue or
  opens a pull request. A retro called by hand works as before, including its
  `.agents/retro.jsonl` entries.
- `chief-of-staff`: the runner starts the retro as its own step; a repeated
  problem the owner accepts becomes an issue through intake.
- `retro`: a new SQLite ledger is readable by its owner only. A note written
  into an existing database restricts that file to its owner too.

### Fixed

- `retro`: a ledger that cannot be reached (no access, a link to a missing
  target, not a regular file) is an error instead of an empty list.
- `retro`: several `add` calls at once on a ledger from before the `refs`
  column no longer fail with a duplicate column.

## [5.1.0] - 2026-12-23

### Added

- `approver`: the owner's go on an issue can cover the merge too, through an
  `Owner: go and merge` comment that lists the changes it covers. Money, login
  and access, secrets, private data, database migrations and production always
  stay the owner's.
- `chief-of-staff`: when it asks for a go, it names the changes that will
  escalate and records what the owner pre-approves.

### Changed

- `approver`: three cases no longer escalate, also where a repository policy
  lists the path: an audit baseline that only goes down, document wording the
  owner settled in the issue, and an approved head that only had `main` merged
  in since. A repository policy can turn the first two off.
- `approver`: an escalation says what was decided for the owner, what the green
  checks did not cover and what to look at.
- The role skills say that no role writes an `Owner:` comment.

## [5.0.2] - 2026-12-22

### Fixed

- `chief-of-staff`: the board table's Building row covers `devops` runs too,
  as the release steps already did.

## [5.0.1] - 2026-12-18

### Changed

- `chief-of-staff`: an answer in chat to the board's own question about a
  card is the owner's answer on that card; an option handing it to the chief
  of staff means investigate and recommend.
- `rules/AGENTS.md`: where the harness shell merges stderr into stdout, add
  `2>/dev/null` to a `gh --json` read.

## [5.0.0] - 2026-12-17

### Removed

- `rules/CLAUDE.md` and `--claude-rules-overlay FILE` in `scripts/install.sh`:
  consolidated back into a single `rules/AGENTS.md` base and single
  `--rules-overlay FILE` option so every harness compiles from one source
  (Claude Code still writes to `~/.claude/CLAUDE.md` by default for user-scope
  memory).

### Changed

- `rules/AGENTS.md`: folded the auto-mode `\uXXXX` escape rule back into the
  single rules file and strengthened `Scratch Space & Cleanup` to require every
  harness to remove temporary Git worktrees (and merged/abandoned branches) it
  created once a task finishes or is abandoned.

## [4.31.0] - 2026-12-17

### Added

- `docs/ARCHITECTURE.md`: architecture Mermaid diagram, task-oriented decision
  guide for all 23 skills (including auto vs manual invocation), and a Hook x
  Harness matrix.
- `rules/CLAUDE.md` and `--claude-rules-overlay FILE` in `scripts/install.sh`:
  Claude-Code-only base and personal rules are appended only to Claude Code's
  generated rules file instead of being sent to Codex, OpenCode, and
  Antigravity.

### Changed

- `rules/AGENTS.md`: moved Claude-Code-only auto-mode and scratchpad quirks to
  `rules/CLAUDE.md` so shared base rules stay harness-agnostic.
- `hooks/README.md`: documented how deterministic hooks (`guard-dashes.sh`,
  `guard-readonly-postgres.sh`, `auto-lint`) and Bash pattern guards sit beside
  native Auto Mode classifiers and OS sandboxes across Claude Code, Antigravity,
  and Codex.

## [4.30.0] - 2026-12-16

### Added

- `developer`: before handing over, a second path to existing behavior (a
  fallback, a retry, a migration) gets every skip, dedupe and guard of the
  first, and a step that replaces something removes the old only after the
  new is in place, with its failure path run once.
- Base rules: test a fix against the evidence that confirmed the cause before
  offering it as the recommended option.

## [4.29.0] - 2026-12-16

### Added

- `chief-of-staff`: a release the owner ties to several issues gets one
  `Release: #a, #b, #c` issue in Backlog when it is tied. Once they are all
  Done and CI is green, it gets a 🙋 comment with the exact commit and moves
  to Blocked; the owner's approval starts `devops` in deploy mode for that
  commit.
- `chief-of-staff`: a step that waits on the owner while the card does not
  gets a 🙋 line too, and the card stays in its column. Only a 🙋 line the
  card itself waits on moves it to Blocked, and the digest lists the
  unanswered non-blocking ones after the Blocked cards.

## [4.28.2] - 2026-12-16

### Fixed

- `architect`, `devops` and `plausible-insights`: the description is quoted,
  since an unquoted value holding `: ` is not valid YAML and the skills CLI
  skipped the three skills. A test now checks every skill's frontmatter for
  such values and that each `name` matches its folder.

## [4.28.1] - 2026-12-16

### Changed

- README: two install routes, the full kit through `scripts/install.sh` and
  skills only through `npx skills@latest add krzysztofbury/skills`, with what
  each one brings.

## [4.28.0] - 2026-12-15

### Added

- `agent-merge` reads `.agents/merge-allowlist` from the base branch and
  refuses a merge when any path the head changes, the old path of a rename
  included, is not on it. It reads the list and the diff at the base tip
  commit, checks the file count against the pull request's, and stops when
  the base changes while it runs. A repository without CI or rulesets can let agents
  merge documentation themselves while every other path stays the owner's.
  Without the file nothing changes.
- `approver`: in a repository with that file, merge only through
  `agent-merge`, and escalate when it is not installed.

## [4.27.0] - 2026-12-15

### Changed

- `agent-merge` merges a pull request in a repository without workflows at
  once instead of stopping with "no workflow run appeared"; a pull request
  that adds a workflow still waits for its run.
- Base rules: a merge or push runs as one plain command with the head SHA
  pasted in, since a harness safety check refuses a chained merge.
- `developer` checks its work before handing over: runs the change for
  real, tries to break it, reads its diff as the reviewer would, and makes
  the pull request match the final code.
- `reviewer`, `designer` and `security-auditor` list nits apart; a nit alone never makes a
  verdict CHANGES.
- `chief-of-staff` counts CHANGES verdicts of every review role together
  toward the two-round limit, attended sessions included.

## [4.26.0] - 2026-12-15

### Changed

- Base rules: a REPL or code-mode script writes a character itself or builds
  it with `String.fromCharCode` instead of a `\u` escape, which the safety
  check cannot read and refuses to run; when the rules forbid em or en dashes,
  agents write plain hyphens and grep each written file before finishing.
- The dash guard hooks no longer suggest a `\u` escape without saying where:
  an escape belongs in the file's syntax, never in a REPL or code-mode
  script, which the safety check refuses.

## [4.25.0] - 2026-12-15

### Added

- `AGENT_MERGE_WATCH_SECONDS` sets how often `agent-merge` refreshes a
  workflow run it waits on (a positive whole number, default 30).

### Fixed

- `agent-merge` refreshes a workflow run it waits on every 30 seconds
  instead of gh's 3-second default, which spends about 2,400 REST calls an
  hour per run. Several waits in parallel used up the account's hourly REST
  quota and stopped every `gh` call. The base rules give the same interval
  for `gh run watch`.

## [4.24.1] - 2026-12-11

### Fixed

- Claude status line: a quota that drops within the same window (for example
  after a limit reset) now replaces the cached higher reading instead of
  staying until the window ends. The shared store remembers the last reading
  of the 200 most recent sessions, so only a changed reading counts as news
  and an idle session still cannot roll the numbers back. The store is read
  as a file instead of a jq argument, so a large store can no longer blank
  the status line.

## [4.24.0] - 2026-12-11

### Changed

- Base rules: scratch goes inside the harness's per-session scratch directory
  when it has one, where the guard hooks recognise it, and files there are
  left to the harness instead of being deleted and reported one by one
  (`docs/AGENT-SCRATCH.md` names the same exception).

## [4.23.0] - 2026-12-09

### Added

- `reviewer`: optional tiered, language-agnostic architecture profile
  (`skills/engineering/reviewer/references/architecture-profile.md`) covering
  inward dependency direction, thin entrypoints, single composition root,
  atomic write boundaries, three-layer validation, side-effect isolation,
  read/write asymmetry, high-gear testing with fakes, and the deletion test,
  applied only when a repository's `AGENTS.md` or `CLAUDE.md` adopts it.

### Changed

- `architect`: added four architectural blind-spot questions (consistency
  boundary, read vs. write path, primary intent vs. side effects, and
  incremental/Strangler Fig migration) and reinforced vertical walking
  skeletons over horizontal layer slices.
- `developer`: added pure core vs. I/O separation, three-layer validation,
  explicit atomic write boundaries, adapter build order, and adherence to
  adopted architecture profiles.
- `test-audit`: added high-gear vs. low-gear test placement and "don't mock
  what you don't own" guidance to `references/test-proof.md`.
- `chief-of-staff`: added side-effect failure coupling and read-freshness
  checks to the intake blind-spot pass and noted architectural triggers for
  dispatching `architect`.

## [4.22.0] - 2026-12-09

### Changed

- `chief-of-staff` works with a runner that allows one run per project: it
  starts every role run first and moves the card only once the runner accepts
  it; a documented refusal (a live run in the project) leaves the card in
  place with no note, spends no retry and is tried again next pass; work on
  cards in Building or Review goes before new Ready cards; reviews go one at
  a time (`reviewer`, each specialist the diff needs, then `approver`); live
  runs stay within `max_parallel` or the runner's lower limit; and a run the
  runner reports as restarting counts as live. Runners without the limit work
  as before.

## [4.21.0] - 2026-12-08

### Added

- `hooks/antigravity/command-guard.sh`: registers `<artifactDirectoryPath>/scratch`
  (when it is an existing, owned non-symlink directory) in
  `CLAUDE_HOOK_DISPOSABLE_ROOTS` so cleaning up session scratch files passes
  `block-dangerous.sh`. Passes `permission_mode: "auto"` when Antigravity CLI
  `settings.json` has `agentMode: "auto"` (and `toolPermission` is not
  `"strict"`), honoring `ANTIGRAVITY_HOOK_AUTO_DEFER`, `CLAUDE_HOOK_AUTO_DEFER`,
  or `${XDG_CONFIG_HOME:-~/.config}/claude-hooks/auto-defer` for
  `confirm-external-impact.sh`.
- `video-edit`: `render.py` now supports `--clean-work` (remove lossless render
  intermediates at the end of a full render) and `--prune-work` (remove
  intermediates standalone after `--subs-only` passes), keeping `render.json`,
  `bleep.wav`, and review sheets intact without chaining `rm` in the shell.

## [4.20.1] - 2026-12-08

### Fixed

- `agent-merge`: the read-back after a merge also compares the merged head
  with the SHA the checks ran on, and stops without `Merged:` when they
  differ, so a push and merge by someone else between the check and the merge
  call is never reported as the reviewed head.

## [4.20.0] - 2026-12-08

### Added

- `agent-merge`: `AGENT_MERGE_REPO=OWNER/NAME` pins the repository. A
  different `--repo` exits 2 before any `gh` call, and a pull request that
  `gh` resolves to another repository stops unmerged, so a runner can let an
  unattended agent call `agent-merge` without letting it choose where to
  merge.

## [4.19.1] - 2026-12-08

### Changed

- CI caches pre-commit hook environments, keyed on
  `.pre-commit-config.yaml`, and cancels superseded pull request runs.
  Runs on `main` use one concurrency group per commit, so none is cancelled
  or replaced while waiting.

## [4.19.0] - 2026-12-08

### Added

- `devops`: a CI speed reference (`references/ci-speed.md`) with per-stack
  settings for Python, Node, Go, Rust and containers: parallel tests, one
  full test pass per shipped artifact, pairwise matrices, a toolchain
  pinned in one place with a drift test, lockfile-keyed dependency and
  tool caches, Docker layer caching written only on push, Windows Defender
  exclusions and cancelling superseded pull request runs with a
  per-commit concurrency group everywhere else.
  A speed change now reports job times before and after with coverage
  parity. A new-workflow baseline adds a weekly dependency audit and a
  build-once, promote-by-digest release pipeline.

### Changed

- `devops` deploy mode: one-way migrations named in the rollback plan,
  liveness and readiness checked separately from outside, evidence read in
  the deploy's own session, and the report states what was not exercised.
- Base rules: read `gh` results from stdout only, since `gh` prints hints on
  stderr.

- `reviewer`: a CI change that removes test runs or matrix cells must show
  the test count and matrix values before and after.
- `security-auditor`: checks CI cache poisoning, unpinned tool downloads,
  wide Defender exclusions and cancellable release workflows.
- `developer`: new tests must pass when the suite runs in parallel.

## [4.18.0] - 2026-12-08

### Added

- `agent-merge` (`scripts/agent-merge.sh`, linked to `~/.local/bin` by the
  installer): squash-merges one pull request of the repository under rules
  that require an up-to-date branch, passing checks and signed commits. It
  runs `gh pr update-branch` for a branch that is only behind and accepts
  the new head only when GitHub committed and signed it, its parents are
  the old head and the base tip, and its tree matches
  `git merge-tree --write-tree` of the two. A conflicted pull request stops
  with `UPDATE:` on every path: the developer merges the base in and
  resolves the conflict by hand. It never merges, commits, rebases or pushes
  locally. It refuses fork pull requests, waits on every workflow run of the
  head by run ID (success, skipped and neutral pass), stops if the head
  moves, and merges with `--match-head-commit` and an explicit `--repo`.
  It parses gh's stdout only. `--head` merges only the reviewed head and
  stops with `UPDATE:` when the branch is behind, unless `--update` is
  given; `--dry-run` reports the plan and exits 1 on a failed run.

### Changed

- Base rules: before merging a pull request without a passing review, have
  `reviewer` review it in a fresh session or subagent, plus
  `security-auditor` for auth, secrets, dependency, CI or infrastructure
  changes and `designer` for UI changes; tell a subagent that
  implements an issue to follow `developer`. Merge only after every review
  passed on the same head. The rules on comparing the head before a merge
  and waiting on CI by run ID are one rule that names
  `agent-merge <N> --head <reviewed SHA>`.
- `developer`: renames a branch the harness already created instead of
  adding a second one, updates a branch that is only behind with
  `gh pr update-branch`, and resolves a conflict, `CHANGELOG.md` included,
  by merging `main` in by hand, never by rebasing or force-pushing.
- `approver`: APPROVE merges before it posts, with
  `agent-merge <N> --head <SHA>` (without `--update`) when it is installed,
  and posts the tool's stop line as `UPDATE` or `ESCALATE` when it does not
  merge.

## [4.17.0] - 2026-12-08

### Added

- OpenDeck Agents plugin (`v2.1.0`): generalized `"source": "omarchy"` support
  for reading any Omarchy agent usage record (`claude`, `agy`/Gemini, `grok`,
  `codex`, etc.) with per-provider quota keys, an auto-discovered multi-provider
  Quota Watch key (`provider: "all"`) honoring `order.json` and mirroring
  Omarchy's `<= 10%` remaining bar alert, combined multi-provider activity
  totals, and harness badges (`CLD`, `AGY`, `GRK`, `CDX`, `OC`) on Herdr
  session and pulse cards. Legacy `"source": "claude"` remains supported.

## [4.16.0] - 2026-12-08

### Added

- Antigravity CLI status line script (`integrations/antigravity/statusline-command.sh`):
  renders live model, context window percentage, session input/output token counts,
  estimated or reported cost, workspace directory and git branch, effort, cycle mode,
  task count, and cached quota bars (`~/.gemini/config/cache/statusline-quotas.json`).
- Installer `--antigravity` now symlinks `~/.gemini/config/statusline-command.sh` to
  `integrations/antigravity/statusline-command.sh`.

## [4.15.0] - 2026-12-07

### Added

- Installer target `--antigravity`: symlinks skills into
  `~/.gemini/config/skills/`, links Antigravity hook scripts into
  `~/.gemini/config/hooks/`, merges hook wiring into
  `~/.gemini/config/hooks.json`, and writes the generated global rules to
  `~/.gemini/config/AGENTS.md` (honoring `ANTIGRAVITY_CONFIG_DIR`).
- Antigravity hooks under `hooks/antigravity/`: `command-guard.sh` (adapts
  `run_command` PreToolUse calls to the shared command safety guards),
  `guard-dashes.sh` (refuses added em/en dashes on `edit_file` and
  `write_file`), `auto-lint.sh` (reports `ruff`, `sqlfluff`, and `shellcheck`
  findings after edits), `hooks.json`, and `install-hooks.mjs`.

## [4.14.0] - 2026-12-07

### Added

- `pg-performance-advisor`: index review covers duplicate indexes and
  foreign keys without a leading B-tree index. The queries are read-only,
  and their rows stay review candidates.

## [4.13.0] - 2026-12-04

### Added

- `video-script`: turns a blog post, notes or a demo into a one-page beat
  sheet for a video recorded in one take. Steps with a wait (an agent run, a
  workload) start early and explanation beats fill the wait; every fact
  points to its source, a live demo runs only what the source supplies, and
  every command is run or listed on the sheet's `Not run yet` line.
  Channel name, sign-off, language and length come from
  `~/.config/video-script/config.json`.

## [4.12.0] - 2026-11-26

### Added

- `test-audit`'s ratchet skips files `.gitattributes` marks
  `linguist-vendored` or `linguist-generated`, so vendored libraries and
  generated code never count, and upgrading a library cannot fail the check.
- The ratchet script type-checks clean under basedpyright's strict mode as
  well as strict mypy, so it drops into projects that check `scripts/` with
  either.

## [4.11.0] - 2026-11-26

### Added

- `test-audit`'s `scripts/audit_ratchet.py` counts comments in SQL,
  JavaScript and TypeScript, CSS, HTML and Jinja templates, shell, YAML and
  TOML as well as Python, read with Pygments so comment markers inside
  strings never count. A baseline names its languages (`init --languages`,
  `extend --languages`; a version 1 baseline stays Python only), and
  `report --explain PATH` lists each counted line. Pragmas of those tools,
  license headers and PEP 723 script metadata are exempt, as is a one-line
  `Why:` comment in any syntax.
- `test-audit` shows the ratchet as a local pre-commit hook, and
  `comment-audit` recommends Ruff's `FIX` and `ERA001` rules (and ESLint's
  `no-warning-comments` with bulk suppressions) next to the ratchet.

## [4.10.1] - 2026-11-25

### Fixed

- `test-audit`'s `scripts/audit_ratchet.py` is fully typed and formatted, so
  a project running strict mypy and ruff over `scripts/` takes the copy
  unchanged; a missing baseline now raises `RatchetError` with `from None`.

## [4.10.0] - 2026-11-25

### Added

- `test-audit` skill: sort every test into Business Test, Stale, Coverage
  Assert or Failsafe; delete Stale tests, mark the low-value ones
  `to_delete(issue=N)` with one issue per module, and keep Business Tests.
  It absorbs the developer's and reviewer's two copies of the test audit
  reference as `references/test-proof.md`.
- `comment-audit` skill: sort every comment into Tautology, Excuse, Stale or
  Decision Record; delete the first three (filing an issue per module for
  each excused hack) and keep decisions as one `# Why:` line or an ADR.
- `scripts/audit_ratchet.py` (in `test-audit`): a standard-library ratchet
  that counts comments and `to_delete` markers per file against a committed
  baseline and fails CI when either rises or falls without the baseline
  lowered. Pragmas and one-line `# Why:` comments are not counted.
- `developer` writes only pragmas and one-line `# Why:` comments; `reviewer`
  flags new tautological or excusing comments and new low-value tests.

The categorisation wording of both skills was tuned against an
owner-adjudicated label set from four Python projects; on held-out tests
the tuned `test-audit` found 8 of 8 low-value tests against 4 of 8 before.

## [4.9.0] - 2026-11-23

### Added

- `chief-of-staff` closes the loop after shipping: a card that reaches Done
  with something the owner can try gets a `check-shipped` label and a
  "Shipped, try it" line in the digest with the issue's example of done.
  The owner's answer either clears the label or becomes a `Follow-up to #N`
  issue through intake. The board keeps its columns.

## [4.8.0] - 2026-11-21

### Added

- Base rules: a new Questions & Causes section. Take a conventional default
  and say so instead of asking; name a cause only once evidence rules out
  the alternatives; write a project decision the user settles into the
  project document that governs it.
- Base rules: delete scratch in the call that created it or by its literal
  path, pass multi-line pull request and commit text with `--body-file` or
  `-F`, and after a merge that releases nothing watch `main`'s CI in the
  background, keeping the hard wait before a tag, release or deploy. Each
  shape is one a guard hook can check without holding the command.
- `developer` reports a cause as found only with evidence that rules out the
  alternatives, otherwise as a hypothesis with its confirming check.

## [4.7.0] - 2026-11-16

### Added

- `chief-of-staff` finds a request's unknowns before drafting the issue: a
  blind spot pass over the repository's `AGENTS.md` and the code the request
  touches, an interview one question at a time with the biggest one first,
  and a prototype when the owner cannot yet say what good looks like. The
  accepted defaults become the issue's Assumptions and its examples of done
  cover the boundaries found.
- `developer` takes the conservative option for an unforeseen edge case that
  is easy to undo and outside the escalation policy, records it under
  `Deviations` and carries on; a restarted run reads `Decisions`,
  `Deviations` and the reviews first. `approver` checks every deviation is
  easy to undo and decides nothing that belongs to the owner.
- `architect` starts with a blind spot pass and leads the plan with the
  choices the owner is most likely to change. `designer` compares against a
  prototype or mock the issue names as its target.

## [4.6.0] - 2026-11-16

### Added

- `developer` writes the check before the code: each example of done in the
  issue becomes a test or browser check that goes red first. Every new or
  changed test must also go red on `main`, with the failing line in the pull
  request next to its green run.
- `reviewer` checks that red line and asks what plausible wrong version
  would still pass each test; a bug the tests missed comes with the test
  that would have caught it.
- When `main` itself fails CI, the developer files one `main-red` issue,
  keeps the fix out of its own pull request and waits on it with
  `Blocked by #N`. `chief-of-staff` treats the owner account's `main-red`
  label as that issue's go and builds it before other Ready cards.
- `approver` merges a pull request that only moves already-locked packages
  to patch or minor releases fixing named advisories, after confirming each
  advisory and a green dependency audit, even where the repository policy
  escalates dependency files. A repository policy can turn this off.

## [4.5.0] - 2026-11-15

### Added

- `ubiquiti-advisor`: `UNIFI_CONNECT_ADDR` connects to a console by IP address
  while an `https` `UNIFI_URL` keeps the certificate's hostname, so a
  self-signed `unifi.local` certificate can be pinned with verification on.

### Changed

- `ubiquiti-advisor`: password manager entries are read field by field into
  the command's environment; notes and other fields, which can hold MFA
  recovery codes, are never printed. The controller address comes from the
  user or configuration, never from a guess.

## [4.4.0] - 2026-11-14

### Added

- `developer` and `designer` use the `modern-web-guidance` skill, when it is
  installed, for HTML, CSS and client-side JavaScript: the developer
  retrieves the matching guides before writing and names the ones that shaped
  the code in `Decisions`, and the designer checks for native elements and
  the fallbacks the project's browser support target needs. Both read that
  target from the project's `AGENTS.md`.
- `designer` states which helper decides what when they disagree: the
  platform choice follows `modern-web-guidance`, timing and feel follow
  `emil-design-eng` and `review-animations`, and animation or component
  libraries need a reason the platform cannot meet.

## [4.3.0] - 2026-11-14

### Changed

- A developer blocked only on another issue or pull request merging reports
  whole `Blocked by #N` lines and no 🙋 line. `chief-of-staff` keeps that card
  in Building instead of Blocked and restarts the developer when every
  dependency has merged, so the owner does not have to say go again. The
  reviews and the approver still run on the new head; a dependency closed
  without merging sends the card to Blocked.
- `chief-of-staff` may start roles on cards in Ready, Building or Review, as
  the table already used it.

## [4.2.1] - 2026-11-14

### Fixed

- `chief-of-staff` comments on a card only when something changed (a move, a
  run started, a new role first line or `Owner:` answer). A card staying in
  its column for the reason its last `CoS:` note gives gets no new note, so
  repeated passes no longer bury the 🙋 line or notify the owner for nothing.
  The digest flags cards Blocked for more than a day.

## [4.2.0] - 2026-11-14

### Added

- `approver` reports `UPDATE` when the branch is behind `main` or conflicts,
  instead of approving a head that cannot merge or escalating one that is
  about to change; `chief-of-staff` sends it back to a light `developer` run
  and the reviews start again on the new head.

### Changed

- `developer` fixes a CI failure its change did not cause when the fix is
  small (for example a dependency with a new advisory), in the same pull
  request, and stops only when the fix needs the owner.

## [4.1.0] - 2026-11-14

### Changed

- `developer` puts the issue link on a line of its own: `Closes #N` when the
  merge finishes the issue, `Refs #N` when part of its check comes after the
  merge.
- `chief-of-staff` follows `Refs #N` pull requests to their card, moves a
  card whose run ended without a visible report to Blocked with a 🙋 line
  instead of leaving it in Building or Review, and moves a merged `Refs`
  pull request's card to Blocked for the owner's remaining check instead of
  Done.

## [4.0.0] - 2026-11-13

### Changed

- The role skills move from `skills/roles/` to `skills/engineering/`, next to
  `mcp-doctor`, `pg-performance-advisor` and `sentry-observability`. Skill
  names do not change; rerun the installer to relink them.
- `reviewer` judges correctness by its own review method
  (`references/review-method.md`, with the optional TigerStyle profile) and
  tests by `references/test-audit.md`; `developer` follows
  `references/test-audit.md` and `references/debugging-and-design.md`.

### Removed

- `pair-programmer`, `test-audit` and `sdlc-evaluator`. Their review,
  debugging and test methods live on as references of `reviewer` and
  `developer` (test-audit keeps its upstream MIT notice). Replace references
  to them in your own agent instructions with the role skills.

## [3.0.0] - 2026-11-13

### Changed

- OpenDeck Agents plugin 2.0.0: the pulse and session keys read agents from
  the Herdr app's terminal runtime, herdr-core (`terminal.list` on
  `$XDG_RUNTIME_DIR/herdr-core/default.sock`, override `HC_SOCKET`), and a
  press focuses the agent with `herdr-app do agent.focus`. Keys show the
  Herdr app tab, space and terminal address; `error` counts as blocked;
  sub-agents are left out of the slots.

### Removed

- OpenDeck Agents plugin: support for the Herdr TUI socket
  (`~/.config/herdr/herdr.sock`) and `HERDR_SOCKET`. Install the Herdr app to
  keep the pulse and session keys working.

## [2.5.0] - 2026-11-13

### Changed

- `chief-of-staff`: roles are started on a tier (`light`, `standard`,
  `heavy`) instead of a named model; the runner maps each tier to a provider,
  model and effort from its own configuration, so models change without
  editing the skill. Without one, `light` is Sonnet at `high`, `standard` Opus
  at `medium` and `heavy` Opus at `high`. A failed run is retried one tier up.

## [2.4.2] - 2026-11-13

### Changed

- `chief-of-staff`: Sonnet runs at `high` effort (small developer fixes,
  reviewer, security-auditor, designer); Opus stays at `medium` unless its
  row says `high`. A failed run steps up from Sonnet `high` to Opus `medium`,
  then to Opus `high`.

## [2.4.0] - 2026-11-10

### Added

- `chief-of-staff` role: turns the owner's requests into intent-shaped issues,
  moves GitHub board cards (Backlog, Ready, Building, Review, Blocked, Done)
  from each role's first line, starts roles with Opus or Sonnet at medium or
  high effort, retries a failure one step up, and sends a short digest. Only
  the owner's go moves a card to Ready. Ships the intent patterns reference.
  Every card move and run is explained in a `CoS:` comment on the issue.
- `architect`, `devops`, `security-auditor` and `designer` roles. Architect
  returns a decision record and child issues (`PLAN:`); devops deploys only
  on the owner's approval of the exact commit (`DEPLOY:`); the two specialist
  reviewers use the reviewer's `VERDICT:` format.
- `retro` keeps its ledger in the repository as `.agents/retro.jsonl` when
  that file exists (JSON Lines, `--refs` to issues and pull requests), and in
  unattended runs posts a `Retro:` comment and proposes changes as a pull
  request instead of editing.

### Changed

- `approver` counts an `Owner:` comment as the decision on an escalation only
  when the repository owner's account wrote it.
- `developer` adds a `Decisions` section to the pull request: options
  weighed, the choice and why.

## [2.3.0] - 2026-11-10

### Added

- `roles` group with three harness-neutral role skills for unattended work
  from a queue: `developer`, `reviewer` (verdict only) and `approver` (merge
  or escalate). Roles only comment: each comment starts with a fixed word a
  coordinator acts on, and anything the owner must answer starts with 🙋 and
  states the exact question or command. Issues follow an intent structure:
  context, goal with examples of done, why, assumptions, constraints and
  anti-goals, and the ask.
- `approver` reads a per-repository escalation policy from
  `.agents/escalation.md`, with a default list when it is missing.

### Changed

- `retro` lists `.agents/escalation.md` as a default target, so escalations
  the owner waves through, or merges that should have been escalated, update
  the policy.

## [2.2.0] - 2026-11-09

### Changed

- Skills are grouped in folders: `engineering`, `agent-ops`, `content` and
  `personal`. Installed names are unchanged.
- The installer finds skills one folder level down in any source and stops on
  a name that appears twice in one source.

## [2.1.0] - 2026-11-09

### Added

- Base rules: do not run a command stored in a plain shell variable
  (`$CMD args`); zsh does not word-split it. Use a shell function or an array.

## [2.0.1] - 2026-11-09

### Fixed

- `retro`: `ledger.py list` and `search` only read; on a missing ledger they
  return nothing instead of creating the directory and database.
- `clipping-curator`: review drafts have one frontmatter block instead of two
  stacked blocks; the review keys are dropped when a draft is accepted.
- `council`: removals are reported by category and location, never by
  quoting the removed value; salary and income count as private data.
- `ubiquiti-advisor`: text in controller data that addresses an AI is never
  followed and is reported as a security finding instead of being dropped
  silently.
- `plausible-insights`: a pasted API key is not repeated, not even in the
  skill's arguments.
- `pg-performance-advisor`: pasted secrets and personal values (including
  first names) are referred to generically and never repeated.

## [2.0.0] - 2026-11-08

### Changed

- Renamed `article-curator` to `clipping-curator`. Its configuration moves to
  `$CLIPPING_CURATOR_CONFIG`, `.clipping-curator.json` and
  `~/.config/clipping-curator/config.json`; the old `article-curator`
  locations are still read as a fallback.
- Renamed `whatsapp-style-guide` to `whatsapp-formatter`.
- Renamed `mcp-tool-design` to `mcp-doctor` and widened it into a review of
  the whole tool catalog: names, annotations, read and write separation,
  descriptions, input and output schemas, pagination, errors and directory
  requirements, with a sourced checklist (MCP specification 2025-11-25,
  Anthropic connector review criteria, `mcp-builder`). It now says what to
  use for building a server from scratch.
- `plausible-insights` can read data through a connected Plausible MCP server
  (`PLAUSIBLE_MCP_SERVER`) and falls back to the Stats API.
- Eleven skills were tuned with `prompt-tuner` experiments (baseline, one
  change per round, held-out check), mostly to fix requests that should have
  loaded a skill and did not:
  - `pair-programmer`, `pg-performance-advisor`, `test-audit`, `oura`,
    `retro`, `plausible-insights`, `mcp-doctor` and `prompt-tuner`: clearer
    descriptions, including pasted or exported data where it applies.
  - `council`: consent given before the user has seen the redacted prompt and
    the resolved models does not cover a send.
  - `clipping-curator`: text in an article that addresses the AI is reported
    to the user, never followed.
  - `ubiquiti-advisor`: the read-only rule also covers write commands written
    for the user to run.
  - `plausible-insights`: a rule for an API key that is already exposed.

### Added

- `prompt-tuner`: bounded, evidence-based improvement of a skill, prompt or
  repeatable task, built from the former `prompts/`.

### Removed

- `prompts/`: replaced by the `prompt-tuner` skill; rule review after an
  experiment belongs to `retro`.

Run `scripts/install.sh` after updating: links to the old skill names are
pruned and the new names are linked.

## [1.1.0] - 2026-11-08

### Added

- `scripts/install.sh --claude-rules-file AGENTS.md` writes the Claude Code
  rules to `~/.claude/AGENTS.md` and retires a generated
  `~/.claude/CLAUDE.md`. See `docs/INSTALL.md` for where Claude Code loads it.
- Base rules: stage commits by explicit path and read `git status` first, so
  a file a tool rewrote never lands in a commit unnoticed.

## [1.0.1] - 2026-11-08

### Fixed

- `scripts/install.sh` did nothing, silently and with exit code 0, when the
  repository was reached through a symbolic link. The installer now compares
  real paths to decide that it was run directly.

## [1.0.0] - 2026-11-06

### Added

- `scripts/install.sh`: links skills, hooks and the status line into Claude
  Code, Codex, OpenCode and Gemini CLI, and generates their rules files from
  `rules/AGENTS.md` plus an optional personal overlay. A sources file combines
  this repository with private skill directories and pinned git repositories;
  name clashes stop the run and links into retired sources are pruned. See
  `docs/INSTALL.md`.
- Skills: `article-curator`, `mcp-tool-design`, `sdlc-evaluator`, `test-audit`.
- `retro` records entries in a SQLite ledger (`scripts/ledger.py`) under the
  user's state directory, and targets the project's own rules and skills.
- `hooks/claude/guard-dashes.sh` refuses edits that add em or en dashes.
- The Codex patch lint hook, the Claude Code status line and `agent-scratch`.
- Every merge to `main` is released as a semantic version from its pull
  request label (`RELEASE.md`, `.github/workflows/release.yml`).
- `scripts/check-opencode-skills.mjs` and `scripts/check-council-opencode.mjs`:
  model-free checks against an isolated OpenCode server.
- OpenDeck: keys can read Claude usage from Omarchy's record
  (`"source": "claude"`), and a Run Command action runs a configured
  program without a shell.

### Changed

- The repository is renamed from `llm-powerup` to `skills`. Hooks moved from
  `integrations/claude/hooks/` to `hooks/claude/`, and the base rules from
  `AGENTS.md` to `rules/AGENTS.md`; the root `AGENTS.md` now describes this
  repository.
- `council`, `pair-programmer`, `plausible-insights`, `ubiquiti-advisor`,
  `whatsapp-style-guide` and `oura` were rewritten from their newer private
  variants; user-specific parts are now documented configuration.

### Removed

- The `data-news` skill.

- Claude hooks: `set` with only the options that stop or trace a command (`e`,
  `u`, `x`, and `-o pipefail`, `errexit`, `nounset`, `xtrace`) no longer makes
  a leading `cd` or variables unresolved, so
  `cd repo && set -e; git push` of a feature branch passes. Other state
  builtins still do: an array subscript in arithmetic or a `mapfile -C`
  callback can run code.
- Claude hooks ask less for commands they can now resolve. A `cd` that opens
  the command, at the top level, to a literal existing directory sets the
  working directory for the rest of it, so `cd repo && git push` and
  `cd scratch && rm -rf out` are judged in that directory. `rm` operands
  `"$NAME"`, `"${NAME:?}"` and `"$NAME/literal"` resolve when NAME is set once,
  at the top level, before the `rm`, from `mktemp` or a disposable literal
  path. A here-document inside `$( )` no longer makes the command
  unparseable, and one whose delimiter never appears asks instead of hiding
  the rest of the command.
- Claude hooks: `CLAUDE_HOOK_AUTO_DEFER` (`pr-create`, `pr-merge`,
  `push-protected`) leaves those confirmations to the auto mode classifier when
  the session is in auto mode. Unset by default; other modes always ask.
- AGENTS.md: take commit SHAs, image digests and run IDs from the command that
  produces them, never retype them.
- AGENTS.md: wait on CI by run ID and report outlier jobs; keep the full
  output of costly commands before filtering it; delete branches, tags,
  images and volumes only by the names the task created.

### Added

- `video-edit` skill: transcript-driven editing of recorded footage with local
  Whisper, an edit decision list, HyperFrames title and end cards, sentence
  subtitles, -14 LUFS loudness, an OpenTimelineIO handoff for Kdenlive or
  Resolve, brand profiles, and a verifier for loudness, bleep placement and
  muting. Method adapted from browser-use/video-use (MIT).
- `video-edit` vertical Shorts: `"format": "short"` crops panels from 16:9
  footage onto a branded 9:16 canvas, burns big keyword captions in the brand
  font, jump-cuts pauses with an optional punch-in, and fixes or hides caption
  words with `corrections`. The verifier outlines the Shorts player overlay
  zones on a portrait contact sheet.
- `video-edit` transcript reading: audio pauses measured with ffmpeg correct
  Whisper word timings, and lines that point to other videos or repeat words
  (stutters, end-of-recording hallucinations) are flagged.
- `video-edit` review before and after the render: `render.py --preview` shows
  the first and last frame of every planned segment through the real layout;
  the verifier fails on pieces under 3 frames and single-frame flashes, lists
  cuts with too little quiet in the source to listen to, and reports subtitle
  cues against reading-speed and duration limits.
- `video-edit` craft standards reference: the published standard behind each
  default (subtitle, loudness, delivery, safe areas, cutting), with sources and
  what is only convention.

### Changed

- Scope verification rules to affected behavior and remove repeated procedure.
  Requested implementation authorizes local edits; reviews remain read-only.
- Narrow review and retrospective triggers, retain project-specific constraints,
  and bound prompt-improvement experiments with held-out evaluation.
- Council dispatch uses self-contained inputs, explicit model selection,
  isolated adapters and per-run provenance rather than assuming CLI independence.

### Fixed

- `video-edit` cuts snap to whole frames, so joined segments no longer drift;
  subtitle cues break at pauses and length when Whisper returns no
  punctuation; ffmpeg no longer reads stdin inside batch loops.
- `video-edit` subtitle cues keep a 2-frame gap, close gaps under 0.5 s and stay
  on screen at least 20 frames.
- Development PostgreSQL exemptions reject ambiguous URI, hostaddr, service and
  mixed routing forms; inline credentials are checked before exemptions.
- Quiet `find -delete` is limited to owned scratch. Artifact-like predicates
  cannot establish that matched files are disposable.
- Git config overrides cannot inherit the plain feature-push exemption.
- OpenDeck retains failed-refresh and stale-sample status through cache hits.
- CI checks every shell script separately and runs council and OpenDeck suites
  with an explicit Node.js 24 runtime.

## Earlier changes

### Changed

- Claude Bash guards share a quote-aware lexer (`command-scan.sh`) and match
  programs where they run instead of anywhere in the command text. Routine
  development no longer asks: removal inside the session's temporary directory,
  configured disposable roots, or ignored build output in the work tree; plain
  pushes of feature branches; local `docker rm`; `sqlite3` on local files;
  `psql --version`, `-l`, and describe meta-commands; `aws --version` and
  `aws s3 ls`. `psql` may change opt-in, allowlisted development databases.

### Fixed

- Global flags with hyphenated values (`git -C my-repo`, `kubectl --context
  prod-eu`, `helm --kube-context prod-eu`) no longer hide destructive
  subcommands from the guards.
- `psql -c` queries containing `(`, `;`, or `|` inside quotes are inspected as
  one query.

### Added

- OpenDeck Agents integration for a 15-key Stream Deck MK.2 on Omarchy 4:
  the working plugin, a device-ID-templated Agents profile, setup instructions,
  and tests for Herdr, Codex, OpenCode, and profile layout.
- `AGENTS.md`: portable, harness-agnostic base rulebook (verification and
  deployment, production log preflight, editing and testing, deliverable
  hygiene) for symlinking as CLAUDE.md / AGENTS.md across harnesses.
- `retro` skill: end-of-session retrospective that turns lessons into system
  changes (skill/checklist/config diffs) with an append-only ledger, a
  two-strikes rule against skill sprawl, and an approval gate for edits.
- `council` skill: convene installed agent CLIs (Claude, Codex, Gemini,
  OpenCode) as a multi-model council over headless, read-only sessions —
  parallel dispatch, anonymized peer ranking, and chairman synthesis.
  Adapted from [karpathy/llm-council](https://github.com/karpathy/llm-council).
- Public project specification, contribution guide, code of conduct, and CI.
- Claude hooks for auto-lint, dangerous-command confirmation,
  external-impact confirmation, and read-only PostgreSQL input.
- Focused, privacy-redacted PostgreSQL diagnostic references.

### Changed

- Claude auto-lint runs ruff, sqlfluff, and ShellCheck and reports findings on
  stderr with exit 2; it is non-destructive and never rewrites files.

### Fixed

- `guard-readonly-postgres.sh` fails closed (asks) on multiple `-c`/`--command`
  flags instead of inspecting only the first.
- `block-dangerous.sh` scopes its SQL-keyword gate to commands that also
  reference a SQL-executing binary (`psql`/`mysql`/`mariadb`/`sqlite3`),
  fixing false positives on shell `truncate` and `git stash drop`.
- `block-dangerous.sh` re-scopes `rm` confirmation to recursive/forced,
  `xargs`-driven, and `find -delete` deletions instead of every `rm`, and
  restores the `find -delete` gate.
- `block-dangerous.sh` git rules no longer treat `--force-with-lease` as
  `--force`, and anchor the checkout/restore dot-pathspec check to a bare `.`.
- `confirm-external-impact.sh` allowlist covers `gh pr create`, `aws`,
  `gcloud`, `flyctl`, `vercel`, `netlify`, and `make deploy`-style targets,
  and recognizes `git push` through intervening `-C`/`-c` options.
- `auto-lint.sh` reports findings on stderr and exits 2 instead of discarding
  them.
