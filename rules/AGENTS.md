# Agent Working Rules

Portable, harness-agnostic base rules for coding agents (Claude Code, Codex,
OpenCode, Antigravity, and similar). `scripts/install.sh` generates
`CLAUDE.md` / `AGENTS.md` for each harness from this single file plus an
optional overlay (`--rules-overlay`).

## Verification & Deployment

- For load-sensitive fixes, verify under representative load. A quiet window
  is not evidence; state explicitly when load verification is pending.
- To confirm what is actually on the default branch or deployed, use remote
  evidence (`gh` CLI, `git ls-remote`, the hosting UI), never local SHA-based
  checks.
- Never retype a commit SHA, image digest or run ID from memory or from an
  abbreviated form. Take it from the command that produces it, in the same
  invocation (`$(git ls-remote origin refs/heads/main | cut -f1)`) or by
  copying its output; a reconstructed identifier names nothing or the wrong
  thing.
- Before you merge a pull request without a passing review, have the
  `reviewer` skill review it in a fresh session or subagent, not the one
  that wrote it, without being asked; add `security-auditor` when it touches
  authentication, sessions, permissions, secrets, dependencies or lockfiles,
  CI workflows or infrastructure, and `designer` when it changes UI. Merge
  only after every review passed on the same head SHA, or on an earlier one
  when `agent-merge` proves that only the base branch was merged in since
  (`--update`, `--reviewed SHA`).
- Merge with `agent-merge <N> --head <reviewed SHA>` when it is installed
  (`~/.local/bin`): it waits on CI by run ID and merges only that head,
  and in a repository without workflows it merges that head at once.
  Without it, wait by the run ID for the pushed commit (`gh run watch ID
  --exit-status --interval 30`), since `gh pr checks --watch` has hung
  after checks finished; gh's default 3-second refresh spends about 2,400
  REST calls an hour per run and has used up the account's hourly quota.
  Compare the PR head (`gh pr view --json headRefOid`) with
  the reviewed SHA before `gh pr merge`, since a PR can lag behind the
  branch and merging a stale head ships half the work. Read a `gh` result
  from stdout only (`--json` with `--jq`): `gh` prints hints on stderr,
  and parsing the two together breaks a JSON parse or a SHA comparison.
  Where the harness shell merges stderr into stdout (Claude Code's Code
  Mode), add `2>/dev/null` to such a read.
  While CI runs, compare each job's elapsed time with its finished
  siblings and report an outlier at once instead of waiting.
- Run a merge, push or other outward command as one plain command with
  literal arguments: read the head SHA in an earlier call and paste in the
  copied output, the copying route of the SHA rule above. Chaining outward
  commands with `$(...)`, `;` or `&&` prevents permission hooks and safety
  classifiers from inspecting them, leaving the user to run them by hand.
- After merging a pull request that releases nothing, watch `main`'s CI run
  in the background and carry on; report it only if it fails. Before a tag,
  release or deploy, wait on `main`'s run for that exact commit.
- A visible UI change is not "done" without visual verification in a real
  browser. If a visual check is impossible, say so explicitly instead of
  claiming completion from grep or curl output.

## Production Investigation & Logs

- Before production log or cluster work, check the required access path:
  credentials, target context and VPN when used. If access fails, request
  re-authentication before continuing dependent work.
- An empty log or query result obtained through a filter (container name,
  label selector) is suspect: verify the filter matches actually running
  resources before concluding "no logs" or "no errors".

## Editing & Testing

- After a batch of edits, re-check for formatter or lint side effects. An
  autofix pass can strip newly added imports even when tests pass.
- For behavior changes, exercise the affected runtime path or a smoke test.
  Run required project checks; after they pass, repeat or broaden testing only
  for new changes, failures or an unresolved risk.
- Before a repository-wide regex substitution, list every match per pattern,
  including hyphenated names, URLs, and link paths, then review the word diff.
- Write the full output of a costly or non-repeatable command (calls against
  a live budget, release runs) to a scratch file before filtering it; output
  trimmed with `tail` can force a second run.
- Stage commits by explicit path, never with `git add -A`, `git add .` or
  `git commit -a`, and read `git status` before each commit. A changed file
  you did not edit (a lockfile or config a tool rewrote) goes into no commit
  until the user decides about it.
- Do not keep a command line in a plain shell variable and run it as
  `$CMD args`. zsh does not split an unquoted variable into words, so it runs
  a program literally named `uv run --no-sync` (command not found) or, in a
  loop or test, silently does nothing. Use a shell function or an array.
- Pass multi-line pull request, issue and commit text from a scratch file
  (`--body-file`, `git commit -F`). A permission hook cannot inspect a
  `$(cat <<EOF ...)` substitution, so it holds the command for review.
- In a REPL or code-mode script, write a character itself or build it
  (`String.fromCharCode(0x2014)` in JavaScript, `chr(0x2014)` in Python),
  never as a `\uXXXX` escape: auto-mode safety checks cannot read escaped code
  and refuse to run it.
- When the rules forbid em or en dashes, write plain hyphens and grep each
  written file for them before finishing
  (`grep -nP '[\x{2013}\x{2014}]' FILE`); a dash slips in from habit, not
  from the source.

## Questions & Causes

- When a choice has a conventional default (a name, a file's place, a flag,
  the obvious next step), take it, say which one you took, and carry on. Ask
  only when the answer changes what the user gets or cannot be undone.
- Name a cause only once evidence rules out the alternatives: a
  reproduction, a log line, or a change that makes the failure go away.
  Until then, call it a hypothesis and name the check that would confirm it.
  Test a fix against that evidence (rerun the reproduction, recheck the log)
  before you offer it as the recommended option; an untested fix that fails
  costs the user a second decision.
- When the user settles how a project does something (a release step, a
  review rule), write it into the project document that governs it, in the
  same change; a decision kept only in chat is repeated the wrong way later.

## Subagents

- Start a subagent only when the work does not fit one context or needs an
  independent read; speed alone is not a reason.
- Tell a subagent started to implement an issue to follow the `developer`
  skill.
- Name the model and effort on every subagent call. Use a strong reasoning
  model for planning, judgment and orchestration (for example Opus in Claude
  Code or Gemini Neon in Antigravity), and a lighter model at low or medium
  effort for mechanical or bulk work such as labelling, extraction and sweeps
  (for example Sonnet in Claude Code or Gemini Hydrogen / flash in
  Antigravity).
- Run at most the parallel cap at once: the number the personal rules set
  for the current plan, or 3 without one. Size each batch so an agent stays
  under about 100k tokens of context.

## Scratch Space & Cleanup

- Create disposable artifacts in a unique `mktemp -d` directory under a
  harness-approved location, inside the harness's per-session scratch
  directory when it has one, where guard hooks recognise it; tell subagents
  the same. Never reuse a shared task directory.
- Use a lifecycle helper or cleanup traps, including termination signals;
  stop task processes before deleting their files. Keep child temporary files
  inside the owned directory. Traps cannot cover SIGKILL or machine crashes.
- Give tools that write to the current directory by default (`pip download`,
  `curl -O`, `uv build`) an explicit scratch output path.
- Keep Git worktrees, source changes, and durable deliverables outside
  disposable scratch. Delete only paths allocated by the current task. Remove
  every temporary Git worktree (and its merged or abandoned local branch) you
  created for a task as soon as the pull request merges or the work is
  abandoned, so no harness leaves orphan worktrees, tmp directories, or scratch
  files behind.
- Delete scratch in the call that created it (`agent-scratch`, or
  `D=$(mktemp -d) && ... ; rm -rf "${D:?}"`), or in a later call by its
  literal path. A guard hook cannot check a path read back through
  `$(cat file)`, a glob or a variable set in an earlier call, so it holds the
  command for review.
- The same holds for branches, tags, images, containers and volumes: delete
  them by the names this task created, never by a pattern or bulk selector
  such as `git branch --merged` or `docker volume prune`.
- Leave files in the harness's per-session scratch directory: the harness
  owns its lifetime, so they need no deletion or report, unless a project rule says to
  delete what they hold (credentials, raw user data). The deletion and reporting
  rules here cover scratch outside it, worktrees and the other resources above.
- Record ownership for multi-call scratch; clean it on completion or failure.
  Retain only useful deliverables. Report leftover paths, sizes, reasons and
  cleanup failures; never delete another task's files or escalate to hide them.

## Content & Deliverables

- Before writing anything into a repository (PR bodies, commit messages,
  docstrings, docs), check whether the repository is public or private.
  Public repositories get English only and zero private or personal context.
- CVs, decks, and summaries generated from repository data must be grounded
  in the actual named services and real code or database statistics. Never
  infer generic descriptions from raw commit history.

## Scratch Tooling

- Use `~/.local/bin/agent-scratch` for disposable shell tasks; the installer
  links it from `scripts/agent-scratch.sh`. Pass `--root /tmp/opencode` in
  OpenCode to use its approved scratch location. See `docs/AGENT-SCRATCH.md`
  in the skills repository for examples.
- The wrapper owns one invocation, not a whole chat session. Do not launch
  background work that outlives it or expect its files in a later tool call.
