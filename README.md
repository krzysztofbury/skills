# Skills

Portable, production-minded Agent Skills, the hooks and base rules that go
with them, and an installer that links them into Claude Code, Codex, OpenCode,
Gemini CLI, and Antigravity.

## Contents

- `skills/`: portable [Agent Skills](https://agentskills.io/).
- `hooks/`: optional guard and lint hooks for Claude Code and Antigravity, and
  the Codex patch lint hook. See [hooks/README.md](hooks/README.md).
- `rules/AGENTS.md`: single harness-agnostic base rules file, compiled into
  `CLAUDE.md` / `AGENTS.md` for each harness.
- `integrations/`: the Claude Code and Antigravity CLI status lines and the
  [OpenDeck Agents control surface](integrations/opendeck/README.md).
- `scripts/`: the installer, `agent-scratch`, a disposable scratch-directory
  helper for agents ([docs/AGENT-SCRATCH.md](docs/AGENT-SCRATCH.md)),
  `agent-merge`, which brings a pull request that is only behind up to date, waits on its CI runs
  (none in a repository without workflows), refuses paths outside a
  `.agents/merge-allowlist` on the base branch when the repository has one,
  keeps the reviews of an earlier head only when nothing but the base branch was
  merged in since, and squash-merges the head it waited on
  (`agent-merge --help`), `agent-gate`, a read-only deterministic fact
  collector for pull request and deploy approval checks (`agent-gate --help`), and
  model-free OpenCode checks for council isolation and skill discovery.

## Available Skills

Skills are grouped in folders under `skills/`. The installer links each one by
its own name, so the group does not change how a skill is invoked. For a
task-oriented decision guide, architecture diagram, and Hook x Harness matrix,
see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

| Group | Skill | Purpose |
| --- | --- | --- |
| `engineering` | `mcp-doctor` | Review, score and fix an existing MCP server's tool catalog against the specification and directory requirements. To build a server, use `mcp-builder`. |
| `engineering` | `pg-performance-advisor` | Diagnose PostgreSQL performance with read-only, redacted queries. |
| `engineering` | `sentry-observability` | Design and review Sentry observability with privacy controls. |
| `engineering` | `chief-of-staff` | Coordinate one project's GitHub board: intent-shaped issues, card moves, role runs on a model tier, and a short owner digest. |
| `engineering` | `developer` | Implement one queued issue on its own branch, with its edge cases and evidence, and report `STATUS: READY` or `BLOCKED`. |
| `engineering` | `reviewer` | Review one pull request against its issue and evidence and give `VERDICT: PASS` or `CHANGES`; never merges. |
| `engineering` | `test-audit` | Sort tests into Business, Stale, Coverage Assert or Failsafe, delete or mark them with an issue, and ratchet the rest; also the bar for writing a test. |
| `engineering` | `comment-audit` | Sort comments into Tautology, Excuse, Stale or Decision Record, delete or file them, keep decisions as `# Why:` or an ADR, and ratchet the count. |
| `engineering` | `architect` | Split a large or open-ended issue into a decision record and intent-shaped child issues with `Blocked by` edges: `PLAN: READY` or `BLOCKED`. |
| `engineering` | `empirical-research` | Test a proposed feature, refactor, or idea against project principles, measurable goals, and primary evidence with a bounded check: `VERDICT: KILL`, `RESHAPE`, or `BUILD`. |
| `engineering` | `devops` | CI, infrastructure and release changes as pull requests, and production deploys only after the owner approves the exact commit: `DEPLOY: DONE` or `BLOCKED`. |
| `engineering` | `security-auditor` | Security review of a pull request with an exploit scenario per finding and hypotheses kept separate: `VERDICT: PASS` or `CHANGES`. |
| `engineering` | `designer` | Design review of a UI pull request, checked in a real browser when possible and saying so when not: `VERDICT: PASS` or `CHANGES`. |
| `engineering` | `approver` | Final gate for a reviewed pull request: squash-merge it, or escalate to the owner by the repository's escalation policy. |
| `agent-ops` | `council` | Convene installed agent CLIs as a multi-model council with anonymized peer review and a redaction gate. |
| `agent-ops` | `prompt-tuner` | Improve a skill, prompt or repeatable task by bounded experiment: diagnosis, frozen rubric, held-out cases, budget and round caps. |
| `agent-ops` | `retro` | Run a session retrospective that improves the project's rules and skills, with a ledger kept in the repository (`.agents/retro.jsonl`) or in SQLite; role runs and unattended retros only take notes, in a private database outside every repository. |
| `content` | `clipping-curator` | Turn clipped web articles into concise, reusable notes in a configurable folder and format. |
| `content` | `plausible-insights` | Analyze Plausible Analytics traffic, content, and SEO for a configured site, through the Stats API or a Plausible MCP server. |
| `content` | `video-script` | Write a one-page beat sheet for a video recorded in one take: long-running demo steps start early, facts only from the source. |
| `content` | `video-edit` | Edit recorded footage from a word-level transcript: cuts, cards, subtitles, loudness, vertical Shorts, verified renders. |
| `content` | `whatsapp-formatter` | Format concise, mobile-first WhatsApp messages. |
| `personal` | `oura` | Summarize sleep, readiness, and activity from the Oura API or an Oura MCP server. |
| `personal` | `ubiquiti-advisor` | Review a UniFi network through a configured, read-only controller connection. |

Skills that need user-specific details, such as a site, a device, a brand, or a
data source, read them from documented configuration. Each skill's `SKILL.md`
has a Configuration section where that applies.

## Install

Pick one route per machine: both install the same skills, and using both
can give you every skill twice.

### Full kit (recommended)

Clone the repository and run the installer:

```bash
scripts/install.sh            # every harness
scripts/install.sh --claude   # Claude Code only
scripts/install.sh --dry-run  # show what would change
```

You get the skills, the hooks, the base rules, `agent-merge`, `agent-gate` and
`agent-scratch`. Skills are symlinked, never copied, so `git pull` updates
them. A sources file can add your own private skills and pinned skills from
other repositories next to these ones, without forking or copying them. See
[docs/INSTALL.md](docs/INSTALL.md).

### Skills only

With the [skills](https://skills.sh) CLI, choose skills in its picker:

```bash
npx skills@latest add krzysztofbury/skills
```

It installs each chosen skill's folder and nothing else: no hooks, base
rules or scripts. Run `npx skills@latest update` to update. The role skills
(`chief-of-staff`, `architect`, `developer`, `reviewer`, `approver` and the
rest) work alone, but they are written to work as a set. `approver` merges with
`agent-merge` when it is installed and with `gh` otherwise, except in a
repository with `.agents/merge-allowlist`, where it escalates instead.

Review a skill and its dependencies before linking it: some require an
authorized analytics, health-data, database, or network connection.
`video-edit` needs ffmpeg, Node, and local Whisper; see its Requirements
section.

## Safety And Privacy

- Never commit secrets, local permission files, network snapshots, or telemetry
  payloads.
- Skills default to analysis and recommendations. Actions with external impact
  require explicit user confirmation.
- Product APIs and SDKs change. Check the linked official documentation before
  applying integration examples to production.

## Scope

This is an independent community project, not affiliated with the services or
products named in individual skills.

## Project Docs

- [Architecture & Skill Guide](docs/ARCHITECTURE.md)
- [Specification](SPEC.md)
- [Installing](docs/INSTALL.md)
- [Releasing](RELEASE.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Changelog](CHANGELOG.md)
- [License](LICENSE)
