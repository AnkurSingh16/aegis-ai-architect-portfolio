# F3 B1.6 adversarial qualification (in progress)

Status: IN PROGRESS. B1.6 is not closed. F3 is not technically closed. No PASS is claimed for F3.

This document records only what has been run in CI on an exact head. Items marked OPEN are not passed and must not be read as passed.

## Evidence base

| Item | Value |
| --- | --- |
| Qualified B1.5 implementation | `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (run 46359804680, job 141652170755, success) |
| B1.5 documentation | `f603208ed273641d149340836765419a1df5ddfa` (run 46360436880, success) |
| Latest exact-head B1.6 implementation evidence | `6c33ce24be8169150e0c70e1bdcc0cf7e5356599` (run 46469899885, success) |
| PostgreSQL step at `6c33ce2` | 617 passed, 11 skipped (the original environment-gated skips), 0 failed |
| Adversarial file at `6c33ce2` | `apps/api/src/auth/authority-adversarial.integration.test.ts`: 76 tests, all passing |
| Unit and web at `52be382` | API 122 files and 1,187 tests passed; web 6 files and 75 tests passed |
| Build, whitespace, Terraform at `52be382` | `npm run build` passed; `git diff --check` passed; `terraform fmt -check` and `terraform validate` ("Success! The configuration is valid.") passed; the coverage step is part of the passing job |
| Documentation head | `fa64a4f` (run 46413209136, success; docs-only on top of `9f5e16b`, with the same PostgreSQL totals at that head) |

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
| `4f6f059` | (not run) | broken | a malformed line committed by mistake; repaired in `f2a97f8`. Not a qualification head. Kept in history; history is not rewritten |
| `69f64a4` | 46409940305 | failure | settle-tracking added; takeover ordering still wrong |
| `600ec6d` | 46410877542 | success | 615 PostgreSQL passed; 74 adversarial tests |
| `eda3664` | 46411685258 | success | credential matrix exact outcomes and genuine-read controls |
| `9f5e16b` | 46412441060 | success | migration-037 scope corrected; catalogue table check |
| `fa64a4f` | 46413209136 | success | docs-only on top of `9f5e16b` |
| `fd42b15` | 46465710704 | success | same-row positive controls for the approval and checkpoint write probes |
| `c106850` | 46466645694 | failure | forged approval probe asserted under the wrong purpose; the denial was privilege, not the guard. Not evidence |
| `52be382` | 46467543770 | success | requester rule tested through the production decision path; direct write asserted as privilege denial |
| `6c33ce2` | 46469899885 | success | review-driven test fixes: requester decider grant shown; checkpoint denials pinned to privilege messages; column INSERT grant checked; capability absence asserted as a boolean. Current exact head with passing CI |

Superseded and not evidence: `1518ead`, `a655d42`, `c1c51ef`, `937ed43`, and every failed head above.

Local PostgreSQL is unavailable (Colima is stopped and must not be restarted). Every runtime result above comes from the GitHub Actions PostgreSQL step.

## Passed at `52be382` (runtime logins, separate sessions, stored-state checks)

- **Assertion attacks**: no assertion, forged MAC, unknown key id, wrong audience, expired assertion (refused after the database clock passes expiry), wrong tenant, wrong issuer, wrong purpose, transaction replay, connection replay, session-pool cleanup, membership revocation, gateway login with an application assertion. Denials are exact outcomes (zero rows, permission denied, guard refused); a same-tenant genuine read is the positive control in each test that has one.
- **Approval path through the production store**: a real execution is created and claimed; the capability is obtained through the store accessor; a real pending approval is created. Self-approval, consumption before a decision, forged, foreign and cross-execution capabilities, and a foreign tenant are refused. The valid path consumes exactly once.
- **Lease capability lifecycle**: wall-clock expiry; takeover by another owner; same-label takeover; release; rollback; restart (the table stores only `token_digest`); membership revocation; cross-tenant capability; wrong owner label and empty token.
- **Attempt-transition and workflow invariants**: entering running without a lease; attempts change only when an attempt starts; retry schedule and error class change only with a transition; illegal and terminal transitions; forged approval reference; the awaiting-approval table check; cancellation immutability; cancelled execution not recoverable; bounded recovery at the cap of ten.
- **Barrier races** (administrator row locks fix the order; each release waits until the expected sessions are observed in `pg_stat_activity`):
  - two consumers for one approval (exactly one consumes);
  - a decision queued past wall-clock expiry (refused by database time; approval stays pending);
  - cancellation racing an approval request (no decision or consumption after a recorded cancellation, for either order);
  - takeover queued behind a consumption (consumption first, one consumption, takeover follows);
  - takeover committed before a queued consumption (consumption refused by its liveness check);
  - a claim that runs while a requeue is queued sees the failed state and takes no lease.
- **Checkpoint omission**: one checkpoint per committed state change at its version (seq 1 to 5 in the probe); a refused change writes none.
- **Recovery identity**: the starter is immutable even for the administrator; a starter who loses membership cannot be recovered (store outcome `not_recoverable`, row unchanged).
- **Write-probe positive controls (new in `fd42b15` and `52be382`)**:
  - *Approval*: the runtime login's direct UPDATE on the genuine pending approval is refused by privilege (`permission denied for table tool_approvals`; the login holds no direct table UPDATE, and decisions go through the definer function). The requester rule is tested through `approvals.approve` as the requester, which returns false and leaves the row pending. The same row is then decided by a different, verified operator through the production path, which returns true. This is the positive control for the row.
  - *Checkpoint*: the runtime login's forged insert (seq 999) is refused by privilege, and its UPDATE of the stored checkpoint is refused by privilege. The production state change wrote exactly the legitimate checkpoint (seq 1, running), and a catalogue check shows the authority owner holds UPDATE on checkpoints and the runtime login does not. A raw same-shape insert by a privileged role cannot serve as a control, because checkpoints are written only by the state-change definer.
- **Effective privilege catalogue** (runtime login): no TRUNCATE, REFERENCES or TRIGGER on application and authority tables; no INSERT, UPDATE or DELETE on authority tables; no CREATE on the application, authority or public schemas; no UPDATE column privilege on identity and provenance columns; forced RLS on every table with `tenant_id`; no default ACL grants to runtime roles; no direct EXECUTE on application definers; no trigger disabling; the API login holds no table privilege on the three agent event tables and cannot call nextval on their sequences.
- **Sequence grants (migration 037)**: the API login held `USAGE` on the three agent event identity sequences and `SELECT, INSERT` on the tables. Migration 018 had already revoked the table privileges. The effective change of 037 is the sequence revoke. The table revoke restates 018. The orchestrator login keeps its `nextval` (positive control in CI).
- **Definer search paths** (six exceptions, retained by decision): see the next section.

## Definer search-path decisions

Each of the six exceptions is a `SECURITY DEFINER` function that keeps the pin it was created with. The probe holds an exact allowlist of those pins. The allowlist is not a pass: a changed pin or a new exception fails the probe.

- `aegis.count_consumed_envelope` (018), `aegis.orchestrator_intake` (019, latest), `aegis.refuse_request_consumption_after_cancel` (025, latest), `aegis.orchestrator_cancellation_backlog` (025), `aegis.orchestrator_due_cancellations` (026, latest): each refers to user objects only by schema-qualified name. The pin `pg_catalog, aegis` is the project standard checked at startup by `orchestration/messaging/cancellation-authority.ts`, so changing it is a coordinated code change, not a migration. The reviewer of `fd42b15` agreed the reasons hold from the bodies and noted that `, aegis` in the pin is not needed because every reference is qualified. That is a cleanup, not a B1.6 requirement.
- `aegis.record_case_change` (001, replaced in 028): pins `pg_catalog` only. Its body qualifies `aegis.audit_events` and `aegis_authority.bound_grant`; `current_setting`, `NULLIF`, `clock_timestamp` and `IS DISTINCT FROM` resolve in `pg_catalog`.
- The temporary-function probe observed no redirection in this run. It does not by itself prove the pin is required; it is observation only. The argument for safety is name resolution, plus the fact that the aegis schema cannot be written by aegis_app (tested for aegis_app only).

## Caveats

- The temporary-function probe is runtime observation, not proof of a pin.
- `waitForBlocked` counts any lock waiter in the database. The integration config sets `fileParallelism: false`, so that is acceptable here.
- Error messages in the lock-wait diagnostic are truncated to 60 characters and are not filtered. No parameter or capability value is in that text (parameters are bound), but a message is not a guarantee.
- Refusal classes are broad in the races (42501, P0001, 40001). The matrix tests match guard messages; the races match only the class.
- Some earlier probes still accept more than one outcome or update a row that does not exist (see OPEN item 2).

## OPEN (not passed)

1. **Indirect access through every reachable definer**: not exhaustively probed. There are 29 `SECURITY DEFINER` functions in the migrations (inventory by parsing; see the search-path section). The direct-execute, search-path and privilege checks cover them, but a full reachability walk from each runtime role through each definer's callers, including indirect writes through definer-owned triggers, is not done.
2. **Weak probes in the earlier write and invariant block**: the forged-insert probe that updates a random UUID accepts `zero_rows` (it proves no row was changed, not that the rule refused a real row); the forged-lease and attempt-counter probes accept any of three outcomes. They need the same tightening as the approval probe: exact SQLSTATE and message, and a genuine row.
3. **Repository security review of the final head**: read-only reviews ran on `fd42b15` (partial: no git access) and on the full B1.6 diff `cadec797..52be382` (`aegis-security-reviewer`, with the diff file). The second review's findings were fixed in `6c33ce2`: the requester's decider grant is now shown in the same session; the checkpoint denials assert the privilege message and the column-level INSERT grant is checked directly; capability absence is asserted as a boolean, so a failure cannot print a live capability. These are test-only changes, verified by exact-head CI at `6c33ce2`. A re-review of `6c33ce2` has not been run. Review-noted nits not yet fixed: migration 037 revokes sequence `USAGE` only, and no SELECT check on the sequences is present in the catalogue matrix; the five pins keep a redundant `aegis` schema entry.
4. **Documents**: `docs/F3-AUTHORITY-INVENTORY.md`, `docs/F3-B1-5-ENFORCEMENT.md` and the PR #84 description are updated in this pass to cite `52be382`. Their statements are limited to the evidence above.
5. **Gates**: the CI job at `52be382` passed the lint, typecheck, unit, web, PostgreSQL, build, whitespace, Terraform and coverage steps. Coverage percentages for this head are in its raw log, not restated here. Local individual gates were not re-run in this pass.
6. **Strengthen the search-path pin wording** (optional): dropping `, aegis` from the five pins is a coordinated code change and is not required for B1.6.

## Residual scope owned by later phases (not part of B1.6 acceptance)

- F4: distributed participant, orchestrator, sender and dispatcher authority, including raw-setting policies on orchestrator, operator and retrieval roles.
- F2: fixture role, including migration 020 fixture policies that read the raw setting and the fixture credentials.
- F7: ingestion role, including catalogue access-mode policies.
- T2: trusted-process and signing-key compromise, separately scoped and not closed by F3.

F2, F4 and F7 have not been started in this pass. The task instruction to proceed to them is conditional on B1.6 qualifying, and B1.6 has open items 1 to 3, so they are not started.

## Acceptance status

F3 technical PASS: NOT CLAIMED. B1.6 is not closed while items 1 to 3 above are open.
