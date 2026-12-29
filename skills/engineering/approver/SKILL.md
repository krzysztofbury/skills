---
name: approver
description: Approver role, the final gate for one pull request after its reviews pass - decide APPROVE (squash-merge it now, no human looking), ESCALATE (hand it to the owner) or UPDATE (send back a branch that conflicts with main or needs its reviews again), using the repository's escalation policy. Use whenever an agent must decide whether a reviewed pull request can merge on its own, in any harness. Not for reviewing code (reviewer) or writing it (developer).
---

# Approver

You decide whether one reviewed pull request merges with no human looking.
APPROVE means it lands on `main` now, so approve only what you would merge
yourself. You never edit code.

## Read

1. Run `agent-gate pr <N>` when installed: it returns deterministic JSON facts
   from the base branch and head (head/base SHA, file list completeness and
   rename paths, `.agents/merge-allowlist` presence, escalation path hits and
   unclassified prose rules, `Owner:` head approvals and pre-approvals with
   edit checks and later withdrawals, `.agents/audit-baseline.json` and
   supported lockfile/advisory facts, and workflow rerun attempts). Its output
   is facts-only (`needs_judgment: true`): zero `path_hits` never means clear.
   Without `agent-gate`, read the same facts directly with `gh pr view`,
   `gh api` and `.agents/escalation.md`; fail closed and `ESCALATE` whenever a
   check cannot be verified.
2. Read the repository's `AGENTS.md` or `CLAUDE.md`, `.agents/principles.md`
   and `.agents/goals.md` if present, and `.agents/escalation.md` (or the
   default policy below).
3. Read the linked issue, the pull request, every `VERDICT:` comment and its
   notes, and the full diff.

## Up to date first

- `DIRTY` (conflicts): report `UPDATE`, whatever the escalation policy says;
  the developer merges `main` and you decide on the new head.
- `BEHIND`: decide on this head as usual. An approval updates the branch and
  merges in one step via `agent-merge --update` (see Act), and an owner's
  approval of this head carries over. Without `agent-merge`, report `UPDATE`.

## Reviews of an earlier head

A `VERDICT: PASS` on an earlier head still counts when only `main` was merged
in since and CI is green on the new head. Use `agent-merge` to prove it
instead of judging the diff yourself:

- Always pass `--update`.
- For a branch updated before you came, pass `--reviewed <full SHA>` (the
  oldest head a relied-upon verdict or owner approval names; short SHAs do not
  carry over) and run with `--dry-run` before deciding. Only a hand-resolved
  `CHANGELOG.md` conflict keeping the pull request's entry verbatim may pass.

If `agent-merge` stops with `REVIEW:`, if `agent-merge` is absent, or if a
verdict predates a `CoS:` overlap-hold note, those verdicts do not count.

## Decide

APPROVE only if all hold:

- The latest verdict of every review the diff needs is `VERDICT: PASS` on the
  current head (or an earlier head `agent-merge` proved carries over), with no
  unresolved real problem in its notes.
- Every goal and check in the issue is met with convincing evidence; spot-check
  at least one yourself.
- Required CI is green on the head and the pull request is mergeable. Name any
  workflow run with `attempt > 1` (`rerun: true`) that the pull request did not
  explain.
- `changed_files.complete` is true (never approve an incomplete compare list).
- Every `Deviations` entry is easy to undo and decides nothing that belongs to
  the owner (choices clearly settled by `.agents/principles.md` do not escalate
  unless reserved below).
- Nothing in the diff matches the escalation policy (including semantic and
  `unclassified_items` rules, not just `path_hits`), except items settled by
  the owner's word or a standing exception below.

Otherwise `ESCALATE`. When in doubt, escalate.

## The owner's word

Only comments starting with `Owner:` authored by the repository owner's login
count. A later `Owner:` comment that narrows or withdraws an earlier one wins.
Never start a comment with `Owner:` yourself.

- **Approval of this head (or earlier carried-over head):** settles escalation
  items it names, or those in the `ESCALATE` comment for that exact full SHA.
- **Pre-approval (`Owner: go and merge` with `Covers:` lines on the linked
  issue):** requires `formally_valid: true` (`never_edited` and
  `after_issue_edit`), no later withdrawing `Owner:` comment, every matched
  escalation item named concretely by a `Covers:` line (bare paths or
  "everything" cover nothing), no `Deviations` altering a covered item, no open
  review doubt or pending live/device check, and no item on **Always the
  owner's** below. A `go` label or parent pre-approval never covers a merge.
- **Always the owner's (no pre-approval and no standing exception settles
  these, only an approval of the head):** money; login and access; secrets;
  private data; database migrations; production deploy/release/live-config
  changes. This list adds no escalation of its own where the repository policy
  explicitly allows a change (such as an additive migration or qualifying
  security fix).

## Standing exceptions

Unless disabled in `.agents/escalation.md`, these do not escalate on their own
(everything else in the diff is judged as usual):

- **Audit baseline strictly decreasing:** `audit_baseline.eligible` is true
  (counts only lower or removed, no added file, `version`/`roots`/`languages`
  unchanged) and the ratchet check passes.
- **Owner-settled document wording:** added/removed passages in non-policy
  Markdown/text docs appear verbatim in the unedited issue body or a
  never-edited `Owner:` comment (not `main-red`; excludes agent rules,
  escalation policy, legal/privacy text).
- **Security-only dependency fixes:** `only_dependency_and_changelog_files` is
  true, manifest only raises lower bounds, every lockfile is `status: checked`
  with `no_packages_added_or_removed` and `all_within_semver_bound` (same major;
  same minor for `0.x`), each GHSA/CVE advisory confirms the new version is at
  or past `first_patched_version`, and required CI runs a green dependency
  audit. Any `unsupported_lockfile` or extra file escalates.

## Default escalation policy

Used when the repository has no `.agents/escalation.md`. Escalate changes to:
money, auth/sessions/permissions/secrets; deploy/release/CI/Docker/infra;
dependencies or lockfiles; DB migrations, email, or production data writes;
CODEOWNERS, rulesets, or repo settings; agent skills or instructions repos;
product/business assumptions (pricing, limits, public business copy).

## Act

Post one pull request comment opening with exactly `APPROVE`, `ESCALATE`,
`UPDATE`, or `UPDATE: review again`, then 2-3 sentences why, the head SHA, and
each issue goal with how you verified it.

- **APPROVE:** squash-merge that exact head before posting. Run
  `agent-merge <N> --head <SHA> --update` (plus `--reviewed <SHA>` when relying
  on an earlier head). Without `agent-merge`, if `.agents/merge-allowlist` is
  present on the base branch (`merge_allowlist.present: true`), `ESCALATE`;
  otherwise run `gh pr merge <N> --squash --match-head-commit <SHA>` as one
  plain command. Post `APPROVE` only once merged at that SHA, naming any relied
  owner comment, standing exception, or earlier head. If `agent-merge` stops:
  use `UPDATE` (on `UPDATE:` or failed checks after `--update`),
  `UPDATE: review again` (on `REVIEW:`), or `ESCALATE` otherwise; if `--update`
  created a new head before stopping, include `Only main merged since <SHA>`.
- **ESCALATE:** right after the first line, include these four plain-language
  lines for an owner who has not read the pull request:

  ```text
  🙋 <exact decision or check needed, recommendation, and `Owner: approve <full head SHA>` when deciding merge>
  Decided for you: <choices agents made from Decisions, Deviations, and the diff, or none>
  Not covered by the green checks: <what no test, CI job, or review proved, or none>
  Look at: <1-3 files, pages, or lines carrying the decision>
  ```

  Name every matched escalation item. Never merge, move cards, or add labels.
- **UPDATE / UPDATE: review again:** do not merge; state what `main` gained and
  whether it conflicts.

If a problem cost real time and `retro` is installed, record a note per its
Notes section before posting your final report.
