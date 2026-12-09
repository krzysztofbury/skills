# Optional architecture profile

Use only when the repository's `AGENTS.md` or `CLAUDE.md` explicitly adopts
this profile, and apply only the tier and exceptions the repository names.
This reference gives language-agnostic guardrails for keeping business logic
decoupled from infrastructure; it does not replace the main review method or
force layers on simple projects.

## Tiers

A repository picks the lowest tier that fits its complexity:

- **Tier 0 (scripts, static sites, thin CRUD):** no architectural layers
  required. Keep pure calculations separate from I/O where trivial, and reject
  unneeded abstractions.
- **Tier 1 (application or service with non-trivial business rules):** inward
  dependency direction, thin entrypoints, narrow persistence ports, one atomic
  write boundary per use case, a single composition root, and high-gear
  use-case tests with fakes plus real-engine integration tests.
- **Tier 2 (concurrent, event-driven, or multi-context systems):** Tier 1 plus
  explicit consistency roots (aggregates), optimistic concurrency where writes
  race, fail-fast commands separated from fail-isolated events, and separate
  read queries or views (CQS/CQRS).

## Guardrails

### 1. Inward dependency direction (Tier 1+)

Core domain types, rules, and state transitions must not import transport,
persistence, ORM, queue, or external SDK modules. Infrastructure adapters sit
on the outside and depend inward on the core or on narrow ports defined for
the application.

- Flag domain or core code that imports HTTP frameworks, database drivers,
  ORM sessions, message brokers, cloud SDKs, or filesystem clients directly.
- When the repository has a static import-boundary test or linter in CI, rely
  on it for mechanical checks and review for semantic leaks (such as passing
  raw framework request or ORM session objects into core functions).

### 2. Thin entrypoints and a single composition root (Tier 1+)

Entrypoints (HTTP handlers, CLI commands, MCP tools, queue consumers, cron
jobs) translate external input into application calls and format results or
errors. They do not own business rules or coordinate multi-step storage
workflows directly.

Concrete adapters (database connections, HTTP clients, email/notification
senders, brokers) are instantiated and wired in one composition root at
startup (or in test setup), never constructed ad hoc inside use-case or core
functions.

### 3. Explicit atomic write boundaries (Tier 1+; consistency roots at Tier 2)

Every mutating use case runs inside one explicit transaction or unit-of-work
boundary that rolls back by default on exception or early return.

- Flag scattered commits across helper calls that can leave partial state on
  failure.
- At Tier 2, prefer modifying one consistency root (aggregate) per transaction
  and using explicit concurrency control (such as a version check or
  conditional update) where concurrent writers race on the same entity.

### 4. Three-layer validation (Tier 1+)

Keep defensive parsing out of core business logic by placing each check in its
layer:

1. **Syntax (edge/entrypoint):** validate shape, types, bounds, and encoding
   at the trust boundary. Prefer tolerant reading of unknown extra fields on
   external payloads unless the contract explicitly forbids them.
2. **Semantics (orchestration/use case):** verify preconditions against system
   state (existence, permissions, idempotent deduplication).
3. **Pragmatics (domain/core):** enforce business invariants in context.

### 5. Side-effect isolation (Tier 1+ smell check; Tier 2 explicit separation)

Watch for the "and then" smell: when a use case mutates core state *and then*
sends email, calls a webhook, updates a cache, or publishes telemetry inline.

- Distinguish primary intent (a command: one handler, fails loudly to the
  caller) from secondary side effects (an event or post-commit hook: zero or
  more handlers, fails independently with logging and bounded retries).
- Flag secondary I/O failures that break or roll back an otherwise valid
  primary write unless the issue explicitly requires synchronous coupling.

### 6. Read/write asymmetry (Tier 1+ where reads diverge; Tier 2)

Do not force read-heavy views, listings, or reports through write-side
aggregates or ORM object graphs when that bloats the domain model or triggers
N+1 queries. Direct read queries, SQL views, or dedicated read projections are
valid and preferred when read shapes diverge from write invariants.

### 7. Test gear and fakes over internal mocks (Tier 1+)

- Put the bulk of behavioral and edge-case tests at the use-case seam (high
  gear) using simple inputs and in-memory fakes of your own narrow ports, so
  refactoring internal domain structure does not break tests.
- Keep a small core of direct domain tests (low gear) for tricky invariants,
  and roughly one happy-path plus one uniform error-path end-to-end test per
  feature.
- Do not mock third-party client or ORM internals ("don't mock what you don't
  own"). Keep real-engine or real-app integration tests for SQL semantics,
  migrations, locking, and framework wiring (see `test-audit`'s test proof).

### 8. Proportionality and the deletion test (All tiers)

Patterns are tools, not a goal. Flag unnecessary indirection just as readily
as missing seams:

- If removing a wrapper, repository, or service layer leaves no complexity
  duplicated across callers and removes no real test or swap seam, it fails
  the deletion test and should not be added.
- Cite the adopted tier and rule when reporting an architecture finding.
