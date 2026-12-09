# Debugging and design

How the developer finds a cause and chooses a design. Prioritize Safety >
Performance > Developer Experience, using the project's actual requirements
and conventions.

## Proof gate

Refuse to call work "done", "fixed", "verified" or "ready to merge" without a
named artifact that exercises the changed path: a command and its scope, a CI
run URL, a deploy probe, an MCP or API call, or a browser check that shows the
acceptance criterion. None of the following is evidence when treated as proof:

- coverage percentage or test count alone
- source greps for a symbol, import or SQL string
- "tests passed" without naming the command and scope
- a green liveness check while readiness is red (for example `/livez` vs `/healthz`)
- an MCP or API call that never hit the changed path
- a screenshot that does not show the acceptance criterion

State missing evidence instead of inventing it. Never invent file paths,
metrics, test results or project conventions.

## Debugging and design

- Gather the error, reproduction conditions and relevant code. Test a
  falsifiable hypothesis against the error, trace or reproduction before
  changing anything; then make the smallest correct change when authorized.
  Report a cause as found only when the evidence rules out the
  alternatives; until then it is a hypothesis, stated with the check that
  would confirm it.
- Add a regression test when it protects the failing behavior. For Python or SQL
  tests, follow the `test-audit` skill's test proof.
- For design, establish the workload, failure modes and constraints from code
  and user context; do not assume the stack, scale, latency target or data
  sensitivity. Explain decisive safety, cost and complexity trade-offs. Prefer
  a reversible first step and state the conditions that justify a more complex
  design.
- Validate the changed runtime path and relevant project checks. Do not keep
  broadening checks after the acceptance criteria pass.

## Risk-sensitive checks

- Validate external input with runtime errors; assertions are for internal
  invariants and may be disabled by the language or runtime.
- Keep pure business decisions separate from I/O, transport and storage
  wiring, and keep multi-step writes inside one explicit atomic transaction
  boundary that rolls back by default on error.
- Bound retries, queues, resource growth and external work where exhaustion or
  hangs are possible. Long-running services need cancellation and backpressure.
- Inspect partial failure, cleanup, idempotency and concurrent access where
  relevant. Make defaults explicit when their drift would change the contract.
- Error paths preserve context without leaking secrets or personal data.
  Destructive operations stay within the user's authorized scope.
- For deploy, migration and other state-transition code, walk every mutating
  step through four cases: it fails, it is retried after a failure, it is
  retried after success, and its own recovery fails. Each case needs a
  refusal, an idempotent resume or a test; one gap found means check the rest.
- Optimize proven hot paths and real I/O cost; caches, limits and pagination
  need invalidation and failure behavior. Follow project tooling for
  formatting, lint, types and naming rather than inventing new limits.

## Architecture profile

Apply the following only when the repository's `AGENTS.md` or `CLAUDE.md`
adopts an architecture profile (see the `reviewer` skill's
`references/architecture-profile.md`) or already uses a ports-and-adapters
layout:

- Place validation in its layer: syntax and bounds at the edge (tolerant of
  unknown extra fields on external payloads unless forbidden), state
  preconditions in orchestration, and business invariants in core logic.
- Accept dependencies at a single composition root rather than constructing
  clients or sessions inside core or use-case functions.
- When building a non-trivial external adapter, work in order: narrow port
  contract, real adapter, in-memory fake for use-case tests, then realistic
  local double or integration test against the real dependency.
