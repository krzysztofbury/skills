# Hooks

`claude/` holds Claude Code hook scripts, `codex/` holds the Codex patch lint
hook, and `antigravity/` holds Antigravity hooks and adapters. They are
optional, harness-specific, and not portable Agent Skills.

`scripts/install.sh --claude` links every `claude/*.sh` into
`~/.claude/hooks/` and merges `claude/hooks.json` into
`~/.claude/settings.json`; `--codex` does the same for Codex and
`--antigravity` links `antigravity/*.sh` into `~/.gemini/config/hooks/` and
merges `antigravity/hooks.json` into `~/.gemini/config/hooks.json` (see
[docs/INSTALL.md](../docs/INSTALL.md)). The PreToolUse hooks require `jq` and
source `command-scan.sh` from the directory of the resolved script, so a
symlinked hook finds it automatically; a copied hook needs the helper copied
next to it. A missing helper makes every Bash command ask for confirmation.

- `claude/block-dangerous.sh` requests confirmation for commands with destructive
  patterns. It is a guardrail, not a sandbox or command parser.
- `claude/confirm-external-impact.sh` requests confirmation before publishing,
  deploying, or mutating remote infrastructure. It checks a fixed allowlist of
  common publish/deploy commands (not exhaustive).
- `claude/guard-readonly-postgres.sh` requests confirmation for uninspectable or
  state-changing `psql` input. It does not replace a least-privilege database
  role.
- `claude/guard-dashes.sh` refuses Edit, MultiEdit and Write calls that add em
  or en dashes (U+2014, U+2013), for authors who use plain hyphens only. Only
  dashes the call adds count, so editing text that already contains them still
  works. No harness has a setting for this, so it is a hook.
- `claude/auto-lint.sh` reports lint/format findings only. It never rewrites a
  user file. `codex/auto-lint.mjs` does the same for Codex `apply_patch`.
- `antigravity/command-guard.sh` adapts Antigravity `run_command` PreToolUse
  payloads to the shared `claude/` command guards (`block-dangerous.sh`,
  `confirm-external-impact.sh`, `guard-readonly-postgres.sh`) and maps their
  `ask` responses to `force_ask`. It appends `<artifactDirectoryPath>/scratch`
  (when both `artifactDirectoryPath` and `scratch` are existing, owned
  non-symlink directories without `:` or newlines) to
  `CLAUDE_HOOK_DISPOSABLE_ROOTS` so cleaning up the current session's scratch
  files passes `block-dangerous.sh`. When Antigravity CLI `settings.json` has
  `"agentMode": "auto"` (and `toolPermission` is not `"strict"`), it passes
  `permission_mode: "auto"` to the guards and honors `ANTIGRAVITY_HOOK_AUTO_DEFER`,
  `CLAUDE_HOOK_AUTO_DEFER`, or `${XDG_CONFIG_HOME:-~/.config}/claude-hooks/auto-defer`
  (first non-empty, non-`#` line, comma-separated without spaces, e.g.
  `pr-create,pr-merge,push-protected`) so configured `confirm-external-impact.sh`
  checks defer to Antigravity's own permission rules and auto classifier (note
  that `settings.json` reflects the configured default `agentMode`, not
  per-session `--mode` flags). Note that user `hooks.json` hooks in
  Antigravity fail open on runner errors (missing binary, timeout, invalid JSON).
- `antigravity/guard-dashes.sh` refuses `edit_file` and `write_file` calls that
  add em or en dashes (U+2014, U+2013).
- `antigravity/auto-lint.sh` runs `ruff`, `sqlfluff`, and `shellcheck` after
  `edit_file` and `write_file` and reports findings without modifying files.

Agent attribution in commits and pull requests is a setting, not a hook:
Claude Code's `attribution.commit`, `attribution.pr` and
`attribution.sessionUrl`, and Codex's `commit_attribution`.

- `claude/command-scan.sh` is the shared helper, not a hook. It splits a command
  into simple commands and words, so rules match programs where they run
  (`docker rm`, `rg psql`, and `ls ~/.netlify` no longer trigger `rm`, `psql`, or
  Netlify rules). Words it cannot resolve, such as `$VAR`, `$(...)`, escapes, and
  brace expansion, cannot use exemptions for recognized commands. Dynamic
  executable names, aliases, scripts and unrecognized commands can escape
  classification. These detectors are not an enforcement boundary.

## Hooks vs Native Harness Safety

Per [SPEC.md](../SPEC.md), prefer a harness setting or native OS sandbox over a
shell hook whenever the harness provides one. Each hook in this directory falls
into one of two categories:

1. **Deterministic rules no harness covers natively (keep):**
   - `guard-dashes.sh`: Neither Claude Code, Antigravity CLI, nor Codex CLI has
     a native setting that prevents agents from writing em or en dashes
     (`U+2014`, `U+2013`). Prompt instructions alone leak dashes from model
     weights, so a PreToolUse edit/write hook stays the reliable enforcement.
   - `guard-readonly-postgres.sh`: Native sandboxes and classifiers do not parse
     `psql` flags/SQL to distinguish read-only inspection from state-changing
     queries against named development targets.
   - `auto-lint.sh` / `auto-lint.mjs`: Optional non-destructive post-edit lint
     feedback (`ruff`, `sqlfluff`, `shellcheck`).
2. **Bash pattern guards that partially overlap modern Auto Modes and sandboxes:**
   - `block-dangerous.sh` and `confirm-external-impact.sh` (and Antigravity's
     `command-guard.sh` adapter) remain useful as a fast, deterministic backstop
     when running without an OS sandbox or in permissive/turbo modes, not as a
     security boundary.
   - **Claude Code:** Native Auto Mode runs a safety classifier configured by
     `autoMode` environment rules. Set `CLAUDE_HOOK_AUTO_DEFER` (for example
     `pr-create,pr-merge,push-protected`) so routine PR/branch actions defer to
     Auto Mode instead of double-prompting, while hooks keep `onFailure: block`
     as a deterministic backstop when OS sandboxing is off.
   - **Antigravity (`agy`):** Native `Auto` and `Request Review` presets run
     commands inside a terminal sandbox. Because user `hooks.json` hooks fail
     open on runner errors, rely on Antigravity's native sandbox and permission
     rules (`Deny > Ask > Allow`) as the primary boundary, and treat
     `command-guard.sh` as a convenience guard only.
   - **Codex CLI:** Native Landlock/seccomp sandboxing (`workspace-write` +
     `on-request`) enforces filesystem and network boundaries at the OS level,
     and Codex does not support Claude-style `ask` hook responses. Bash regex
     guards are intentionally not ported to Codex; only `auto-lint.mjs` ships
     there.

| Hook | Claude Code | Antigravity | Codex CLI | Role |
| --- | --- | --- | --- | --- |
| `block-dangerous.sh` | PreToolUse (`onFailure: block`) | Via `command-guard.sh` (fail-open) | None (OS sandbox) | Destructive command fallback |
| `confirm-external-impact.sh` | PreToolUse (`onFailure: block`, auto-defer) | Via `command-guard.sh` (fail-open, auto-defer) | None (OS sandbox) | External mutation gate |
| `guard-readonly-postgres.sh` | PreToolUse (`onFailure: block`) | Via `command-guard.sh` (fail-open) | None | Deterministic `psql` guard |
| `guard-dashes.sh` | PreToolUse (`Edit\|Write\|MultiEdit`) | PreToolUse (`edit_file\|write_file`) | None | Hard U+2014/U+2013 block |
| `auto-lint.sh` / `auto-lint.mjs` | PostToolUse (`Edit\|Write`) | PostToolUse (`edit_file\|write_file`) | PostToolUse (`apply_patch`) | Non-destructive lint check |

## Low-friction development

The guards cover known command patterns with the following quiet paths:

- `rm -r`, `rm -f`, globbed `rm`, and `find -delete` pass when every target is
  inside a disposable root: the current Claude Code session's temporary
  directory (`<tmp>/claude-<uid>/<project>/<session_id>/`, matched by the hook
  payload's `session_id`) or a directory listed in `CLAUDE_HOOK_DISPOSABLE_ROOTS`
  (colon-separated absolute paths; `/`, `/tmp`, `$HOME` themselves, a path with
  a `..` and one whose last component is a symlink are refused). `rm` also
  passes for build and cache output inside the current Git work tree
  (`node_modules`, `dist`, `build`, `target`, `__pycache__`, `*.pyc`, tool
  caches) when Git reports the path as ignored, which it does not for a
  directory that still holds tracked files. `find -delete` outside owned
  scratch asks even for artifact-like names: a predicate does not prove
  ownership. `sudo`, `xargs`, `find -exec rm`, `docker exec`, `ssh`, `..`, and
  unresolved paths always ask. An operand `"$NAME"`, `"${NAME:?}"` or
  `"$NAME/literal"` resolves when NAME is set once, at the top level, before
  the `rm`, from `$(mktemp ...)` or a disposable literal path; a suffix after a
  mktemp variable needs `&&` or `${NAME:?}`. Unquoted expansions resolve only
  for literal paths in commands that leave `IFS` alone.
- A `cd` that opens the command, at the top level, to a literal existing
  directory (absolute, `./`, `../` or `~/`) sets the working directory for the
  rest of it. Any other `cd`, `pushd` or `popd` leaves it unresolved. A command
  that uses `eval`, `source`, `trap`, `exec`, a function definition or a
  dynamic program name leaves the directory unresolved, including the one it
  started in; `declare`, `export`, `read` or `printf -v` leave variables
  unresolved.
- `git push` of a non-protected branch passes. Force pushes (including
  `--force-with-lease` and `+refspec`), deletions, tags, mirrors, pushes to
  `main`, `master`, `trunk`, `develop`, `production`, `prod`, `release*`, or the
  remote's default branch, custom push mappings, `-c`/`--config-env` overrides,
  and pushes whose directory is unresolved ask.
- In auto mode (`permission_mode: "auto"`), `CLAUDE_HOOK_AUTO_DEFER` names
  confirmations to leave to the auto mode classifier: `pr-create`, `pr-merge`,
  and `push-protected` (a plain push whose only concern is a protected or
  default branch). It is unset by default, and other modes always ask.
- `docker rm` of a local container passes; removing volumes, pruning, or a
  remote daemon (`-H`, `--context`, `DOCKER_HOST`) asks.
- `sqlite3` on an in-memory database, a session file, or a file in the work
  tree passes.
- `psql` may change a development database listed in
  `${CLAUDE_HOOK_POSTGRES_DEV_TARGETS:-~/.config/claude-hooks/postgres-dev-targets}`,
  one `host[:port]/dbname` per line (port defaults to 5432). Host and database
  must both be explicit in a single unambiguous connection form: `-h`/`-d`,
  a plain host/port/database URI, simple `host port dbname` conninfo, or
  `PGHOST=`/`PGDATABASE=` prefixes. URI queries, hostaddr, services, repeated or
  mixed connection forms, wrappers and inherited routing overrides cannot use
  the exemption. Inline credentials are checked before any exemption. Shell
  profile defaults do not establish a dev target. The list is opt-in and empty
  by default: a port forward
  to a production database also listens on `localhost`. `psql --version`,
  `psql -l`, and describe meta-commands such as `\dt` pass without it.
- `aws --version`, `aws s3 ls`, and `get-`/`describe-`/`list-`/`head-` calls
  pass; each `aws` or `gcloud` invocation in a compound command is inspected on
  its own.

Set the environment variables in the shell that starts Claude Code or in the
`env` block of `settings.json`.

The scripts do not inspect psql startup files, called SQL functions or later
connections made by a script. Use database roles to enforce access. The
installer registers the three Bash hooks with `"onFailure": "block"`, so a
hook that times out or cannot start refuses the command instead of letting it
run; this matters most in Code Mode, where one script makes many calls. A
missing registration still bypasses them.
The `ask` response is Claude-specific; Codex does not support it. Do not copy
these registrations into another harness as an equivalent policy.

Example `~/.claude/settings.json` entries:

```json
{
  "hooks": {
    "PreToolUse": [{
      "matcher": "Bash",
      "hooks": [
        {"type": "command", "command": "bash ~/.claude/hooks/block-dangerous.sh", "onFailure": "block"},
        {"type": "command", "command": "bash ~/.claude/hooks/confirm-external-impact.sh", "onFailure": "block"},
        {"type": "command", "command": "bash ~/.claude/hooks/guard-readonly-postgres.sh", "onFailure": "block"}
      ]
    }],
    "PostToolUse": [{
      "matcher": "Edit|Write",
      "hooks": [
        {"type": "command", "command": "bash ~/.claude/hooks/auto-lint.sh"}
      ]
    }]
  }
}
```
