# Test methods: which one for which risk

[Test proof](test-proof.md) says what makes one test worth having. This file
says which kind of test fits a risk that a few examples miss. Use one when its
"When" holds, not on every change. The method is what counts; take the library
the project already has.

| Method | When |
|---|---|
| Property-based tests | a rule must hold for many inputs: parsers, calculations, encodings, sorting, merging, state changes |
| Old against new | a system, module or algorithm is replaced and its behavior should stay the same |
| Protected acceptance tests | the outcome can be fixed before the code, and a wrong result is costly |
| A formal model | several actors change the same state, the order can go wrong, and a mistake is costly |

## Property-based tests

Write down what must always be true and let the tool generate the inputs.

- Use at least two properties that rule out different wrong versions. One alone
  is easy to satisfy: a discount that always returns zero never goes negative.
  Add one that forces the real result.
- Common ones: a round trip gives the input back; a second run changes
  nothing; a total stays the same; a limit is never crossed; a fast version
  agrees with a simple slow one.
- Do not compute the expected value with the code under test, or with a copy of
  its logic.
- Generate the inputs that matter (empty, longest, duplicate, other scripts,
  boundary dates), and check that the filter does not throw most of them away.
- When a property fails, keep the smallest failing input as an ordinary test
  next to it. Keep the seed in the failure output so that the run can be
  repeated, and bound the number of cases so that the suite stays fast.

## Old against new

Send the same inputs to the old and the new version and compare the results,
before the old one goes.

- Take generated inputs and, where the project may use them, recorded or
  synthetic real shapes. Never copy production data into a repository.
- Compare everything a caller can see: the value, the error, the rows written,
  the order where it is promised.
- List every difference in the pull request as intended, with its reason, or
  as a bug. An old bug that callers rely on is a decision, not a detail.
- When the old version cannot run next to the new one, save its results first
  and compare against those.
- Remove the comparison together with the old version; keep the inputs that
  found something as ordinary tests.

## Flaky tests

A test that fails and then passes with no change is a bug in the test or in the
product. Do not rerun it until it is green, raise a timeout blindly, or skip it.

- Wait for the condition (the row exists, the message is shown, the task has
  ended), with an upper limit. A fixed sleep is too short on a slow machine and
  wasted on a fast one.
- The usual causes: shared state or order between tests, the real clock or
  time zone, the network, unseeded randomness, and a real race in the product.
  Rule out the race before you blame the test.
- Prove the fix by running the test many times, in parallel and under load, and
  say how many.
- A flaky test outside your change gets its own issue, with the failing run
  linked. It does not get skipped in yours.

## Weakened tests

An agent that can edit the tests can make any change pass. These are weakened
tests, unless the issue asks for the changed behavior:

- a test deleted, skipped, marked as expected to fail, or taken out of the run;
- an assertion removed or loosened: a wider tolerance, "contains" instead of
  "equals", a caught error, a regenerated snapshot nobody read;
- an input that showed the problem replaced by a harmless one, or a mock put in
  place of the part that failed;
- fewer generated cases, a removed property, a removed or relaxed rule in a
  model.

When behavior changes on purpose, the test changes with it, and the pull
request names each such test, the old and the new expectation, and the line in
the issue that asks for it.

## Protected acceptance tests

They fix what "done" means before anyone writes the code, from the outside, as
a user or a caller would see it. Keep the set small enough to read in full.

1. One change adds only these tests, in a folder of their own (for example
   `tests/acceptance/`), marked as a strict expected failure that names the
   issue. Strict means that the run fails as soon as the test passes. The pull
   request shows each one failing for the intended reason.
2. That change is reviewed and merged before the implementation starts.
3. The implementing change removes the expected-failure mark and edits nothing
   else in that folder. When a test itself is wrong, stop and say so: it is
   corrected in a change of its own, with its own review.
4. The reviewer reads `git diff <base>...<head> -- <that folder>`: only removed
   marks may show there.

A rule in a prompt can be missed. Where the project can enforce it (a deny rule
for the folder in the harness, a code owner, a CI check), prefer that.

## A formal model

A model checker such as TLC for TLA+ goes through the orders in which things
can happen and finds one that breaks a rule. It fits payments, locks, retries,
sync and queues; an ordinary feature does not need it.

1. **Rules first.** State in plain English what must always hold ("a payment is
   taken at most once") and what must happen in the end, before the model. The
   owner or a reviewer can check these sentences without reading the model.
2. **Keep it small.** Model the protocol, not the code: two or three actors, one
   or two items, and the failures that matter (a crash, a lost or repeated
   message, a timeout). Say which bounds you used and what is left out.
3. **Break it on purpose.** Remove a guard from the design and check that the
   checker reports a violation, once for each rule. A rule no broken design
   violates proves nothing. Record what you removed and what was reported.
4. **Reproduce a counterexample in the real code** with a failing test before
   you fix anything. It may show a mistake in the model instead.
5. **Carry the rules into the code.** A passing model says nothing about the
   code. Put the same rules into property-based tests or assertions.
6. **Keep them together.** A change to a modelled protocol changes its model in
   the same pull request, and the check runs in CI.

Run the checker through one script in the project: a pinned version, its
checksum verified before every run, a memory limit, and a non-zero exit when a
model fails or no model is found.
