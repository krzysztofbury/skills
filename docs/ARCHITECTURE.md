# Architecture & Skill Guide

This guide explains how the pieces of this repository fit together, when to
reach for each skill, and which hooks and rules run in each harness.

## How the repository maps onto harnesses

`scripts/install.sh` (`scripts/install.mjs`) is the single entry point that
symlinks skills, hooks, status lines, and helper scripts, and generates each
harness's global rules file from the single `rules/AGENTS.md` source plus any
optional `--rules-overlay FILE`.

```mermaid
flowchart LR
    subgraph Repo["skills repository"]
        SK["skills/ (23 portable skills)"]
        RA["rules/AGENTS.md (single base)"]
        HK["hooks/ (claude, antigravity, codex)"]
        INT["integrations/ (status lines; OpenDeck installed separately)"]
        SCR["scripts/ (agent-scratch, agent-merge)"]
    end

    subgraph User["Optional user inputs"]
        SRC["--sources FILE (private + pinned git skills)"]
        OVL["--rules-overlay FILE (personal rules)"]
    end

    INST["scripts/install.sh (install.mjs)"]

    SK --> INST
    RA --> INST
    HK --> INST
    INT --> INST
    SCR --> INST
    SRC --> INST
    OVL --> INST

    INST -->|--claude| CL["~/.claude/ (skills, hooks, statusline, CLAUDE.md)"]
    INST -->|--agents| AG["~/.agents/skills/, ~/.codex/AGENTS.md, ~/.config/opencode/AGENTS.md"]
    INST -->|--codex| CX["as --agents + $CODEX_HOME/hooks/auto-lint.mjs"]
    INST -->|--antigravity| AGY["~/.gemini/config/ (skills, hooks, statusline, AGENTS.md)"]
    INST -->|every target| BIN["~/.local/bin/ (agent-scratch, agent-merge)"]
```

Key boundaries:
- **Skills are always symlinked, never copied.** Pulling this repository or
  updating a pinned commit in `--sources` updates every harness in place.
- **Rules are generated from one source.** Edit `rules/AGENTS.md` or your
  `--rules-overlay` file and rerun `scripts/install.sh`. Every harness receives
  the same generated content (written to `~/.claude/CLAUDE.md` for Claude Code
  user memory and `AGENTS.md` for Codex, OpenCode, and Antigravity).
- **Hooks are merged non-destructively.** Existing user hooks and unrelated
  settings stay intact.

## Skill decision guide

Skills are organized on disk under four folders (`engineering`, `agent-ops`,
`content`, `personal`), but installed flat by skill name. Pick a skill by the
job you are doing:

### 1. Autonomous board and pull request pipeline

These eight role skills (`chief-of-staff` and the seven specialist roles) work
alone or together as a review-gated pipeline:

| When you need to... | Skill | Invocation | Output / gate |
| --- | --- | --- | --- |
| Triage requests, manage a GitHub Project board, and dispatch role runs | `chief-of-staff` | Auto or explicit | Intent-shaped issues, card moves, owner digest |
| Break a large or ambiguous issue into a decision record and child issues | `architect` | Auto or explicit | `PLAN: READY` or `PLAN: BLOCKED` |
| Implement one queued issue on a branch with tests and evidence | `developer` | Auto or explicit | PR + `STATUS: READY` or `STATUS: BLOCKED` |
| Implement CI/Docker/infra PRs or run an owner-approved production deploy | `devops` | Auto or explicit | `STATUS: READY` / `DEPLOY: DONE` or `BLOCKED` |
| Review a PR against its issue and evidence (never merges) | `reviewer` | Auto or explicit | `VERDICT: PASS` or `CHANGES` |
| Audit a PR touching auth, sessions, permissions, secrets, deps, CI, or infra | `security-auditor` | Auto or explicit | `VERDICT: PASS` or `CHANGES` |
| Review a UI PR in a real browser (mobile + desktop, light + dark) | `designer` | Auto or explicit | `VERDICT: PASS` or `CHANGES` |
| Final merge or escalation gate after all required reviews pass | `approver` | Auto or explicit | `APPROVE`, `ESCALATE`, `UPDATE`, or `UPDATE: review again` |

### 2. Code, test, database, and observability audits

| When you need to... | Skill | Invocation | Notes |
| --- | --- | --- | --- |
| Prune stale tests, mark weak ones, and add a ratchet (or design Python/SQL tests) | `test-audit` | Auto or explicit | Includes `references/test-proof.md` and `references/test-methods.md` |
| Delete tautology/excuse/stale comments, keep `# Why:` decisions, add a ratchet | `comment-audit` | Auto or explicit | Files issues for hacks covered by excuses |
| Test a proposed feature, refactor or idea against principles, goals and evidence before planning it | `empirical-research` | Auto or explicit | `VERDICT: KILL`, `RESHAPE` or `BUILD`; read-only |
| Review, score, and fix an existing MCP server's tool catalog and schemas | `mcp-doctor` | Auto or explicit | Not for scaffolding from scratch |
| Diagnose slow PostgreSQL queries, locks, bloat, autovacuum, or indexes | `pg-performance-advisor` | Auto or explicit | Read-only and redacted by default |
| Set up, review, or triage Sentry monitoring, tracing, source maps, and alerts | `sentry-observability` | Auto or explicit | Privacy-conscious defaults |

### 3. Agent and prompt operations

| When you need to... | Skill | Invocation | Notes |
| --- | --- | --- | --- |
| Get independent opinions from multiple CLIs with anonymous peer ranking | `council` | Auto or explicit | Enforces redaction gate and consent |
| Improve a skill or repeatable prompt with a frozen rubric and held-out cases | `prompt-tuner` | Auto or explicit | Bounded rounds; keeps only measured gains |
| Review a finished session/run and update rules, skills, or retro ledger | `retro` | Auto or explicit | Records outcomes in `.agents/retro.jsonl` or SQLite; notes on problems stay in a private SQLite file |

### 4. Content and media

| When you need to... | Skill | Invocation | Notes |
| --- | --- | --- | --- |
| Triage clipped Markdown articles into concise notes or checklists | `clipping-curator` | Manual (`/clipping-curator`) | `disable-model-invocation: true`; reads `~/.config/clipping-curator/` |
| Analyze website traffic, landing pages, SEO, and conversions | `plausible-insights` | Auto or explicit | Stats API or Plausible MCP |
| Write a one-page beat sheet for a one-take video or screencast | `video-script` | Auto or explicit | Hands off to `video-edit` after recording |
| Cut footage from a transcript, add subtitles/cards, fix loudness, export Shorts | `video-edit` | Auto or explicit | Requires `ffmpeg`, Node, git, and Rust (builds TinyASR) |
| Format a message cleanly for mobile WhatsApp reading | `whatsapp-formatter` | Auto or explicit | Plain mobile-first markup |

### 5. Personal utilities

| When you need to... | Skill | Invocation | Notes |
| --- | --- | --- | --- |
| Interpret Oura Ring sleep, readiness, activity, HRV, temperature, and trends | `oura` | Auto or explicit | Oura API v2, MCP, or pasted exports |
| Review and troubleshoot a UniFi network through a read-only controller | `ubiquiti-advisor` | Manual (`/ubiquiti-advisor`) | `disable-model-invocation: true`; read-only |

## Hook x Harness matrix

Hooks live under `hooks/` and are harness-specific. See [hooks/README.md](../hooks/README.md)
for full quiet-path rules and how these hooks sit alongside native harness
Auto Modes and sandboxes.

| Hook / capability | Event | Claude Code | Antigravity (`agy`) | Codex CLI | Why it exists |
| --- | --- | --- | --- | --- | --- |
| `block-dangerous.sh` | Pre-command | Yes (`onFailure: block`) | Via `command-guard.sh` (fails open) | No (native OS sandbox) | Pattern guard for destructive `rm`, `git push --force`, `docker` volume/prune |
| `confirm-external-impact.sh` | Pre-command | Yes (`onFailure: block`, supports `CLAUDE_HOOK_AUTO_DEFER`) | Via `command-guard.sh` (fails open, supports auto-defer) | No (native OS sandbox) | Confirmation gate for deploys, publishes, PR/release mutations |
| `guard-readonly-postgres.sh` | Pre-command | Yes (`onFailure: block`) | Via `command-guard.sh` (fails open) | No | Deterministic read-only `psql` check with explicit dev-target allowlist |
| `guard-dashes.sh` | Pre-edit/write | Yes (`Edit\|Write\|MultiEdit`) | Yes (`edit_file\|write_file`) | No | Hard block on newly added em/en dashes (`U+2014`, `U+2013`); no harness setting exists |
| `auto-lint.sh` / `auto-lint.mjs` | Post-edit/write | Yes (`Edit\|Write`) | Yes (`edit_file\|write_file`) | Yes (`apply_patch`) | Non-destructive lint/format feedback (`ruff`, `sqlfluff`, `shellcheck`) |

## Related docs

- [README.md](../README.md) - repository overview and install routes
- [docs/INSTALL.md](INSTALL.md) - full installer flags, sources file format, and rule overlays
- [hooks/README.md](../hooks/README.md) - hook behavior, native harness safety comparison, and quiet paths
- [docs/AGENT-SCRATCH.md](AGENT-SCRATCH.md) - disposable scratch-directory wrapper
- [SPEC.md](../SPEC.md) - public-by-default rules and validation commands
