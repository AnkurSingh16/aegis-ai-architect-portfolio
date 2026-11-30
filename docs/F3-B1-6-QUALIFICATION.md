# F3 B1.6 adversarial qualification (in progress)

Status: IN PROGRESS. B1.6 is not closed. F3 is not technically closed. No PASS is claimed for F3.

This document records only what has been run in CI on an exact head. Items marked OPEN are not passed and must not be read as passed.

## Evidence base

| Item | Value |
| --- | --- |
| Qualified B1.5 implementation | `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (run 46359804680, job 141652170755, success) |
| B1.5 documentation | `f603208ed273641d149340836765419a1df5ddfa` (run 46360436880, success) |
| Latest exact-head B1.6 evidence | `9f5e16b3d2c8ccc2ede43295224a340b1f886d6c` (run 46412441060, success) |
| PostgreSQL step at `9f5e16b` | 615 passed, 11 skipped (the original environment-gated skips), 0 failed |
| Adversarial file at `9f5e16b` | `apps/api/src/auth/authority-adversarial.integration.test.ts`: 74 tests, all passing |
| Unit and web at `9f5e16b` | API 122 files and 1,187 tests passed; web 6 files and 75 tests passed; CI job success (includes the coverage step) |

Exact-head runs at B1.6, with their results (none of the failed ones is evidence):

| Head | Run | Result | Note |
| --- | --- | --- | --- |
| `e8775b1` | 46381573107 | success | 576 PostgreSQL passed; 35 adversarial tests |
| `2656dab` | 46387900983 | success | 577 PostgreSQL passed; 36 adversarial tests (approval-path probe) |
| `166a3a2` | 46405900320 | success | 607 PostgreSQL passed; 66 adversarial tests |
| `ff7c4f1` | 46406795666 | success | docs-only on top of `166a3a2` |
| `114ed2c` | 46404207985 | failure | probes assumed the claim starts the attempt; corrected in `013d0b9` |
| `013d0b9` | 46405055875 | failure | race post-condition assumed one lock order; catalogue exceptions |
| `9b2c9f9` | 46407521956 | failure | stale migration count (36) in a unit test |
| `abf0831` | 46407847152 | failure | stale migration counts in two integration tests; race setup |
| `f2a97f8` | 46408963450 | failure | racing claims were never eligible when started; recovery used a revoked store |
| `4f6f059` | (not run) | broken | a malformed line committed by mistake; repaired in `f2a97f8`. Not a qualification head |
| `69f64a4` | 46409940305 | failure | settle-tracking added; takeover ordering still wrong |
| `600ec6d` | 46410877542 | success | 615 PostgreSQL passed; 74 adversarial tests |
| `eda3664` | 46411685258 | success | credential matrix exact outcomes and genuine-read controls |
| `9f5e16b` | 46412441060 | success | exact head with migration-037 scope corrected and catalogue table check |

Superseded and not evidence: `1518ead`, `a655d42`, `c1c51ef`, `937ed43`, and every failed head above.

Local PostgreSQL is unavailable (Colima is stopped and must not be restarted). Every runtime result above comes from the GitHub Actions PostgreSQL step.

## Passed at `9f5e16b` (runtime logins, separate sessions, stored-state checks)

- **Assertion attacks**: no assertion, forged MAC, unknown key id, wrong audience, expired assertion (refused after the database clock passes expiry), wrong tenant, wrong issuer, wrong purpose, transaction replay, connection replay, session-pool cleanup, membership revocation, gateway login with an application assertion. Denials are exact outcomes (zero rows, permission denied, guard refused); a same-tenant genuine read is the positive control in each test that has one.
- **Approval path through the production store**: a real execution is created and claimed; the capability is obtained through the store accessor; a real pending approval is created. Self-approval, consumption before a decision, forged, foreign and cross-execution capabilities, and a foreign tenant are refused. The valid path consumes exactly once.
- **Lease capability lifecycle**: wall-clock expiry; takeover by another owner; same-label takeover; release (capability row deleted); rollback (no lease or capability survives a rolled-back claim); restart (a new store holds no capability, and the table stores only `token_digest`); membership revocation; cross-tenant capability; wrong owner label and empty token.
- **Attempt-transition and workflow invariants**: entering running without a lease; attempts change only when an attempt starts; retry schedule and error class change only with a transition; illegal and terminal transitions; forged approval reference; the awaiting-approval table check; cancellation immutability; cancelled execution not recoverable; bounded recovery at the cap of ten.
- **Barrier races** (administrator row locks fix the order; each release waits until the expected sessions are observed in `pg_stat_activity`):
  - two consumers for one approval (exactly one consumes);
  - a decision queued past wall-clock expiry (refused by database time; approval stays pending);
  - cancellation racing an approval request (no decision or consumption after a recorded cancellation, for either order);
  - takeover queued behind a consumption (consumption first, one consumption, takeover follows);
  - takeover committed before a queued consumption (consumption refused by its liveness check; positive control for the new holder);
  - a claim that runs while a requeue is queued sees the failed state and takes no lease; the committed state is checked while the requeue is still queued; a claim after the commit succeeds.
- **Checkpoint omission**: one checkpoint per committed state change at its version (seq 1 to 5 in the probe); a refused change writes none.
- **Recovery identity**: the starter is immutable even for the administrator (the guard refuses the rewrite); a starter who loses membership cannot be recovered (store outcome `not_recoverable`, row unchanged).
- **Effective privilege catalogue** (runtime login): no TRUNCATE, REFERENCES or TRIGGER on application and authority tables; no INSERT, UPDATE or DELETE on authority tables; no CREATE on the application, authority or public schemas; no UPDATE column privilege on identity and provenance columns; forced RLS on every table with `tenant_id`; no default ACL grants to runtime roles; no direct EXECUTE on application definers; no trigger disabling; the API login holds no table privilege on the three agent event tables (catalogue check) and cannot call nextval on their sequences.
- **Sequence grants (migration 037)**: the API login held `USAGE` on the three agent event identity sequences (16/17) and `SELECT, INSERT` on the tables. Migration 018 had already revoked the table privileges. The effective change is the sequence revoke. Workload-role grants from 018 are unchanged, and the orchestrator login keeps its `nextval` (positive control in CI). The API process imports no writer of these tables.
- **Definer search paths** (six exceptions, retained by decision, not remediated): see the next section.

## Definer search-path decisions

Each of the six exceptions is a `SECURITY DEFINER` function that keeps the pin it was created with. The probe holds an exact allowlist of those pins. The allowlist is not a pass: a changed pin or a new exception fails the probe. Reasons, from reading each body:

- `aegis.count_consumed_envelope` (018), `aegis.orchestrator_intake` (019, the latest definition), `aegis.refuse_request_consumption_after_cancel` (025, the latest), `aegis.orchestrator_cancellation_backlog` (025), `aegis.orchestrator_due_cancellations` (026, the latest): each refers to user objects only by schema-qualified name (`aegis.agent_executions`, `aegis.agent_database_roles`, `aegis.agent_grants`). Every other name is a catalogue function or keyword (`clock_timestamp`, `session_user`, `EXTRACT`, `COALESCE`, `GREATEST`, `LEAST`, `EXISTS`). The pin `pg_catalog, aegis` is the project standard checked at startup by `orchestration/messaging/cancellation-authority.ts`, so changing it is a coordinated code change, not a migration.
- `aegis.record_case_change` (001, replaced in 028): pins `pg_catalog` only. Its body refers to `aegis.audit_events` by qualified name and to `aegis_authority.bound_grant` by qualified name; `current_setting`, `NULLIF`, `clock_timestamp` and `IS DISTINCT FROM` resolve in `pg_catalog`.
- The temporary-function probe (see caveat) observed no redirection in this run. It does not by itself prove the pin is required. The argument for safety is name resolution, plus the fact that the aegis schema cannot be written by aegis_app (tested for aegis_app only).

## Caveats recorded from the review of `eda3664`

- The temporary-function probe is runtime observation, not proof of a pin. Its early return when the runtime login cannot create a temporary function records that refusal, not a shadow result.
- Four write probes (forged insert and update of approvals and checkpoints, and the refused checkpoint update) keep the exact-set denial check without a same-shape positive control. Their positive controls are elsewhere in the file.
- `waitForBlocked` counts any lock waiter in the database. The integration config sets `fileParallelism: false`, so that is acceptable here, and the lock-order assertions are checked through final state.
- Error messages in the lock-wait diagnostic are truncated to 60 characters and are not filtered. No parameter or capability value is in that text (parameters are bound), but a message is not a guarantee.
- Refusal classes are broad in the races (42501, P0001, 40001). The matrix tests match guard messages; the races match only the class.

## OPEN (not passed)

1. **Indirect access through every reachable definer**: not exhaustively probed. The direct-execute and search-path checks are done; a full reachability walk of definer-reachable objects is not.
2. **Same-shape positive controls for the four write probes** (listed above).
3. **Repository security review of the final head**: a read-only review ran on `eda3664` (findings addressed in `9f5e16b`, except the doc update and the broad-class note). A review of `9f5e16b` itself has not been run.
4. **Documents not yet updated in this pass**: `docs/F3-AUTHORITY-INVENTORY.md`, `docs/F3-B1-5-ENFORCEMENT.md`, and the PR #84 description. They must be updated with the exact SHAs and run IDs above before any acceptance claim. They have not been edited here.
5. **Coverage thresholds and the build, whitespace and Auth0 Terraform checks**: the CI job passed at `9f5e16b`. The individual gates were not re-run locally in this pass.

## Residual scope owned by later phases (not part of B1.6 acceptance)

- F4: distributed participant, orchestrator, sender and dispatcher authority, including raw-setting policies on orchestrator, operator and retrieval roles.
- F2: fixture role, including migration 020 fixture policies that read the raw setting and the fixture credentials.
- F7: ingestion role, including catalogue access-mode policies.
- T2: trusted-process and signing-key compromise, separately scoped and not closed by F3.

## Acceptance status

F3 technical PASS: NOT CLAIMED. B1.6 is not closed while items 1 to 5 above are open. F2, F4 and F7 have not been started in this pass.
