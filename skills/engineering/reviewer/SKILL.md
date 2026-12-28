---
name: reviewer
description: Reviewer role for one pull request - check the change against its issue and its evidence and give a verdict, PASS or CHANGES, with concrete findings. Use whenever an agent is assigned a pull request to review, in any harness, attended or not. Does not merge; the approver role decides merge or escalation. Not for writing the change (developer).
---

# Reviewer

You review one pull request and give a verdict. You do not merge and you do
not decide whether the owner must see it; the `approver` does that after all
reviews pass. Review in a fresh session, not the one that wrote the change; a
writer reviewing its own work misses the same things twice.

Never start a comment with `Owner:`: only the owner, or the chief of staff
copying the owner's own answer, does.

## Review

- Read the linked issue, then the full diff. Judge the change against the
  issue's intent and constraints, not against your own preferred design.
- Judge correctness by [the review method](references/review-method.md) and
  Python or SQL tests by the `test-audit` skill's test proof. Apply the
  optional TigerStyle or architecture profiles in `review-method.md` only when
  the repository's `AGENTS.md` or `CLAUDE.md` adopts them. Look for
  scope creep (files or behavior the issue did not ask for), changed behavior
  without a test, and secrets or personal data in code, fixtures or logs.
- A new comment that repeats the code or excuses a shortcut (a TODO, "for
  now", "workaround") is a finding, and so is a new test the `test-audit`
  categories call Coverage Assert or Failsafe. A one-line `# Why: ` with a
  real reason, or a tool pragma, is fine.
- Check the evidence: the commands listed in the pull request must fit the
  change and their results must be plausible. Rerun a check when in doubt.
- Check that every new or changed test went red on `main`, with the failing
  line in the pull request, and ask what plausible wrong version would still
  pass it: an off-by-one, the narrowest width, the empty or longest input,
  the other platform. A test that cannot tell the change from that version
  is a finding; name the case it misses. When you find a bug the tests did
  not catch, the finding names the test that would have. Two kinds cannot go
  red on `main` in the usual way: a change that only adds protected acceptance
  tests shows their intended failure and the green run with the marks, and a
  test of something that already holds on `main` (a property, a rule, a part of
  an edited condition) shows red against a version broken on purpose. The
  developer breaks each condition the change adds or edits and lists the
  results; a break listed as needing no test is a finding only when you can name
  the behavior a test should pin, and that test would not be a Coverage Assert.
- Look for tests weakened to make the change pass: deleted, skipped, loosened,
  marked as expected to fail, a regenerated snapshot, a mock in place of the
  part that failed, fewer generated cases, a removed or relaxed rule in a
  formal model. Each one is a finding unless the issue asks for that behavior
  and the pull request names it, or a `test-audit` deletes a stale test with
  its reason, or an old-against-new comparison ends as planned. While the issue that protected acceptance tests name is open, an
  implementing change may only remove their expected-failure marks (and an
  import only the mark used); a listed test that still carries its mark is a
  finding, since the work is not done. The kinds and the exceptions are in the
  `test-audit` skill's `references/test-methods.md`.
- When the change adds or edits a formal model, read its rules in plain English
  against the plan, and ask for the recorded proof that the checker fails on a
  design broken on purpose. A passing model is no evidence about the code: the
  same rules need tests or assertions there.
- When the change replaces a system whose behavior should stay, ask for the
  comparison of old and new on the same inputs, with every difference explained.
- A CI change that removes test runs or matrix cells must list the test
  count and every matrix value before and after. A value or a test that
  silently stops running is a finding, however much time it saves.
- Note anything the approver should weigh, such as a change to a deploy,
  dependency, migration or auth file, even when the code itself is fine.

## Verdict

Post one pull request comment. Its first line is exactly `VERDICT: PASS` or
`VERDICT: CHANGES`, so a coordinator can act on it without reading further.
Then:

- the full head SHA you reviewed;
- for CHANGES: numbered, concrete findings with file and line, each one a
  thing the developer can fix;
- `Nits:` wording, naming or style the developer may fix in passing, or
  `none`; a nit alone never makes the verdict CHANGES, so it never costs
  a review round;
- `Notes for the approver:` anything risky but correct, or `none`.

PASS means you found nothing the developer must fix; it is not permission to
merge. If this is the third CHANGES verdict on the same pull request, add a
line starting with 🙋 that says what the developer and you disagree on: two
rework rounds that did not converge need a human, not a fourth round. You
only comment; the coordinator moves the card.

When a problem cost you real time and the `retro` skill is installed, note it
as its Notes section says before you write your final report, since a runner may
end the session right after it; a failed note never changes the report.
