---
name: empirical-research
description: "Research a proposed feature, refactor, or idea against project design principles, measurable goals, and primary evidence before planning or building - run a bounded empirical check and return a KILL, RESHAPE, or BUILD verdict. Use when evaluating a new ask, testing whether an idea earns its complexity, or settling a technical assumption with evidence before an interview or architecture plan. Not for interviewing the user (grilling), implementing a change (developer), or debugging an existing bug (diagnosing-bugs)."
---

# Empirical Research

Test whether a proposed ask or idea earns its place before anyone writes a
spec, files tickets, or writes production code. Ground every claim in primary
sources and a real check; no vibes and no invented numbers.

## 1. Read the project frame

Read what exists in the repository before judging the ask:

- `.agents/principles.md` (durable trade-off rules) and `.agents/goals.md`
  (overall and subsystem success metrics), if present;
- `SPEC.md`, `AGENTS.md` or `CLAUDE.md`, and the modules the ask touches.

If `.agents/principles.md` or `.agents/goals.md` is missing, say so in one line
and fall back to the repository's existing docs rather than inventing rules.

## 2. State a falsifiable premise

Reduce the ask to one concrete claim:

- **Target:** what changes and which subsystem goal or metric it aims to move.
- **Falsifier:** what observation or measurement would show the ask is
  unnecessary, wrong-shaped, or too costly.

## 3. Check primary sources

Investigate the decisive facts directly against primary sources: the actual
code paths and call sites, official specifications, upstream source code, or
recorded metrics and logs. Cite exact paths, symbols, or primary URLs. Do not
rely on secondary summaries when the source is reachable.

## 4. Run one bounded empirical check

When a decisive unknown can be measured or reproduced locally, test it instead
of guessing:

- run a read-only query, codebase count, micro-benchmark, or minimal throwaway
  spike in `$TMPDIR` (never leave scratch files in the repository);
- record the exact command, inputs, and raw result.

If an empirical check requires live access, credentials, external telemetry, or
tools you do not have (such as production load or user traffic claims), mark
each unreachable claim explicitly with the label `unverified:` and name the
exact check that would settle it. Never extrapolate or fabricate measurements.

## 5. Deliver one verdict

The first line of the report is **only** `VERDICT: KILL`, `VERDICT: RESHAPE`,
or `VERDICT: BUILD` and nothing else (no trailing summary on line 1), so a
coordinator can parse it directly:

- `VERDICT: KILL`: conflicts with a durable principle, moves no real goal, or
  the empirical check disproved the premise. Name the evidence and the simpler
  alternative, including doing nothing.
- `VERDICT: RESHAPE`: the goal holds, but the proposed shape does not. Name
  the narrower or better-fitting shape, the evidence, and the exact open
  decisions to settle next (for example with `grilling` or `architect`).
- `VERDICT: BUILD`: aligns with principles, moves a named goal, and the
  empirical check held up. Give the bounded scope, the check that proves done,
  and any remaining owner decisions.

Structure the body under five short headings: **Premise**, **Principles and
goals** (naming `.agents/principles.md` and `.agents/goals.md` when present),
**Primary-source findings**, **Empirical check**, and **Next step**.

## Boundaries

- Read-only against the repository: never edit tracked files, open branches or
  pull requests, or file issues.
- Delete any scratch spike created in `$TMPDIR` before finishing.
- Never claim a measurement you did not run or a file you did not read.
