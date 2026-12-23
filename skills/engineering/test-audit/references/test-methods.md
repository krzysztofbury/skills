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
| Breaking changed conditions | a change adds or edits a condition: a comparison, a boundary, a guard, a filter |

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
- A property that already holds on `main` cannot go red there. Show it red
  against a version broken on purpose, and say what you broke.
- When a property fails, keep the smallest failing input as an ordinary test
  next to it. Keep the seed in the failure output so that the run can be
  repeated, and bound the number of cases so that the suite stays fast.

## Breaking changed conditions

A test that goes red without the change can still miss half of a condition the
change adds. Break the conditions yourself before a reviewer does.

1. **Work in a scratch copy** with its own install of the dependencies, so that
   no broken line can reach a commit. Delete the copy at the end.
2. **Prove the setup first.** The unbroken tests pass there: with one test
   already failing, every break looks caught. Then raise an error at the
   top of a changed function that a test calls. If the tests still pass, they
   load the code from somewhere else (an editable install of the original, a
   cached build), and every later break would look unnoticed. This one only
   proves the setup; it does not count as a break. When you cannot get both, do not count any break; say
   why in the pull request.
3. **Keep a break harmless.** A scratch copy isolates the files, not a database,
   the network, your home directory or an account. Run breaks only against
   fakes and disposable data, without live credentials, and with a time limit
   on every run. Do not run a break that could delete, send or pay for
   something real (a path check before a delete, a dry-run or production
   check); name it in the pull request instead.
4. **Break one condition at a time**: `<` for `<=`, "and" for "or", a guard
   removed, a boundary moved by one, a filter that lets everything through. A
   condition with several parts gets one break for each part. Conditions in SQL
   and in configuration count too. Restore each one before the next.
5. **Read why the tests fail.** Caught means that a test saw the wrong behavior:
   an assertion failed, the error came that the removed guard was there to
   prevent, or the run hit its time limit because the broken line was the one
   that ends a loop or a wait. Broken syntax or a failed import is not a catch.
6. **When the tests that cover the condition all pass**, add the missing test
   and repeat that break. Its proof is the failing line from the broken
   version, since it may pass on `main`. Add none when the broken version
   behaves the same for every input, or when the only possible test would be a
   Coverage Assert (see the audit's categories); say which in the pull request.

Stay with the conditions the change adds or edits; code it only moves or passes
through is not in scope. When there are too many to break each one, start with
those where a mistake costs most, and say how many you left out and which kind.
After a review, break only the conditions that changed since the last time.
Use a mutation testing tool where the project already has one; otherwise edit by
hand or with a throwaway script, and add no dependency for it. When no test can
reach a condition (another platform, a device), name it in the pull request.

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
- A flaky test that your change neither touches nor affects gets its own issue:
  find it or file it, and link it and the failing run in your pull request. Then
  rerun the failed job once. If it fails again, first check once more that your
  change does not cause it; if it does not, your work is blocked by that issue. Do not skip the test in your change.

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

Not weakened: a stale test that a `test-audit` deletes with its category and
reason, the planned end of an old-against-new comparison, and the expected
failures in the change that adds protected acceptance tests.

When behavior changes on purpose, the test changes with it, and the pull
request names each such test, the old and the new expectation, and the line in
the issue that asks for it.

## Protected acceptance tests

They fix what "done" means before anyone writes the code, from the outside, as
a user or a caller would see it. Keep the set small enough to read in full.

1. One change adds only these tests, in a folder of their own (for example
   `tests/acceptance/`), marked as a strict expected failure that names the
   issue whose implementation will satisfy them (the parent issue when several
   children do). Strict means that the run fails as soon as the test passes. The
   pull request shows each one failing for the intended reason; that failure
   and the green run with the marks are its proof.
2. That change is reviewed and merged before the implementation starts.
3. The implementing pull request lists the tests its issue must satisfy and
   removes all their marks, with an import only the mark used. It edits nothing
   else in them. A mark that stays means the work is not done, however green the
   run is. When a test itself is wrong, stop and say so: it is corrected in a
   change of its own, with its own review.
4. The reviewer reads `git diff <base>...<head> -- <that folder>`: only those
   removals may show, and no listed test may still carry its mark. The list must
   fit the issue: a pull request that closes the issue the marks name leaves
   none of them.

The file names that issue in a comment at its top (`# Why: protected until #42
is done`), so that the protection stays visible after a mark is gone. It ends
when that issue is closed, or when all its children are. From then on they are
ordinary tests, and a later issue that changes the behavior changes them
like any other.

In pytest: `@pytest.mark.xfail(strict=True, raises=AssertionError,
reason="#42")`. Name the expected exception, or a typo counts as the expected
failure too. Import code that does not exist yet inside the test and turn the
`ImportError` into a failed assertion, since a missing import at the top of the
file breaks the whole run. Never use `run=False`: the test then never runs.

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
4. **Follow up each counterexample.** When the code exists, reproduce it there
   with a failing test before you fix anything; it may show a mistake in the
   model instead. Before the code exists, correct the design and record the
   counterexample in the pull request.
5. **Carry the rules into the code.** A passing model says nothing about the
   code. Put the same rules into property-based tests or assertions.
6. **Keep them together.** A change to a modelled protocol changes its model in
   the same pull request, and the check runs in CI. The issue that asks for the
   first model names that CI step and the script.

Run the checker through one script in the project: a pinned version, its
checksum verified before every run, a memory limit, and a non-zero exit when a
model fails or no model is found.
