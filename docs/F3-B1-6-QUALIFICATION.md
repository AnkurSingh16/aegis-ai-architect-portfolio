# F3 B1.6 adversarial qualification (in progress)

Status: IN PROGRESS. B1.6 is not closed. F3 is not technically closed. No PASS is claimed for F3.

This document records only what has been run in CI on an exact head. Items marked OPEN are not passed and must not be read as passed.

## Evidence base

| Item | Value |
| --- | --- |
| Qualified B1.5 implementation | `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (run 46359804680, job 141652170755, success) |
| B1.5 documentation | `f603208ed273641d149340836765419a1df5ddfa` (run 46360436880, success) |
| Latest exact-head B1.6 implementation evidence | `f80c9172f24641cba1ba0b1e6aa8ca165ad579cc` (run 46480901428, success) |
| PostgreSQL step at `f80c917` | 619 passed, 11 skipped (the original environment-gated skips), 0 failed (raw log, PostgreSQL `Tests` line) |
| Adversarial file at `f80c917` | `apps/api/src/auth/authority-adversarial.integration.test.ts`: 78 tests, all passing |
| API unit and web at `f80c917` | API 122 files and 1,187 tests passed; web 6 files and 75 tests passed |
| Final review scope | read-only `aegis-security-reviewer` on the whole B1.6 diff at `049569d` (see the review section). Changes after `049569d` are test-only and are verified by CI at `f80c917`; they are not yet re-reviewed |
| Build, whitespace, Terraform at `049569d` | `npm run build` ran; `git diff --check` passed; `terraform validate` reported "Success! The configuration is valid."; the coverage step is part of the passing job |
| Documentation head | `df464ff` (run 46470912195, success) |

Exact-head runs at B1.6 (none of the failed ones is evidence):

| Head | Run | Result | Note |
| --- | --- | --- | --- |
| `e8775b1` | 46381573107 | success | 576 PostgreSQL passed; 35 adversarial tests |
| `2656dab` | 46387900983 | success | 577 PostgreSQL passed; 36 adversarial tests |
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
| `c106850` | 46466645694 | failure | forged approval probe asserted under the wrong purpose; the denial was privilege. Not evidence |
| `52be382` | 46467543770 | success | requester rule through the production decision path; direct write asserted as privilege denial |
| `bccd1de` | 46468585627 | success | docs-only |
| `6c33ce2` | 46469899885 | success | review-driven test fixes (requester decider grant shown; checkpoint denials pinned; capability absence as a boolean) |
| `df464ff` | 46470912195 | success | docs-only |
| `003731c` | 46477354688 | failure | exact expectations for the invariant probes: three assumed a privilege denial that the runtime login does not get; corrected in `049569d`. Not evidence |
| `049569d` | 46478359881 | success | exact guard messages (lease check, attempt-count guard); cross-tenant write matches no row, shown by reads as north and south |
| `36db4f4` | 46479725445 | failure | included the migration-readiness definer in the executable list; the requeue expectation assumed the terminal guard. Not evidence |
| `f80c917` | 46480901428 | success | the readiness definer is asserted; the cancelled-row requeue is asserted as a zero-row policy filter on an existing row. Current exact head with passing CI |

Superseded and not evidence: `1518ead`, `a655d42`, `c1c51ef`, `937ed43`, and every failed head above.

Local PostgreSQL is unavailable (Colima is stopped and must not be restarted). Every runtime result above comes from the GitHub Actions PostgreSQL step.

## Correction to the earlier definer count

Earlier records said "29 definers". That figure came from parsing migration text and included functions that later migrations dropped (for example `aegis_authority.workflow_find_start(text)`, dropped by 034 and checked absent at startup by `storage/database.ts`). The head catalogue, printed by the CI run at `6c33ce2`, lists **25 `SECURITY DEFINER` functions** across `aegis` and `aegis_authority`. The walk below uses those 25.

## Definer walk (25 functions, head catalogue)

Columns: owner and search_path are from the head catalogue. "Runtime EXEC" is the `aegis_app` EXECUTE check (`has_function_privilege`) asserted by the probe that holds the exact list of ten. Callers are non-test source files that name the function. "Probe" names the B1.6 coverage; "F4"/"F2"/"F7" marks paths owned by later phases.

| Function | Owner | search_path | Runtime EXEC (aegis_app) | Callers (non-test source) | Probe / status |
| --- | --- | --- | --- | --- | --- |
| `aegis.count_consumed_envelope()` | aegis_ci_admin | pg_catalog, aegis (pin kept) | no | none in API source (SQL) | not executable by aegis_app; orchestrator login is F4 |
| `aegis.orchestrator_cancellation_backlog()` | aegis_ci_admin | pg_catalog, aegis (kept) | no | orchestration/messaging/cancellation-authority.ts, cancellation.ts | F4 (orchestrator login) |
| `aegis.orchestrator_due_cancellations(integer)` | aegis_ci_admin | pg_catalog, aegis (kept) | no | orchestration/messaging/cancellation-authority.ts, cancellation.ts | F4 |
| `aegis.orchestrator_intake(integer)` | aegis_ci_admin | pg_catalog, aegis (kept) | no | orchestration/messaging/runtime.ts | F4 |
| `aegis.refuse_request_consumption_after_cancel()` | aegis_ci_admin | pg_catalog, aegis (kept) | no | orchestration/messaging/cancellation-authority.ts | trigger; cancellation path, F4 |
| `aegis.record_case_change()` | aegis_ci_admin | pg_catalog (kept) | no | trigger (SQL) | audit trigger; B1.4 coverage, not re-probed in B1.6 |
| `aegis.enforce_tool_approval_transition()` | aegis_authority_owner | pg_catalog, pg_temp | no | trigger on tool_approvals | covered: approval probes (direct write refused by privilege; decision through production path) |
| `aegis.workflow_checkpoint_guard()` | aegis_authority_owner | pg_catalog, pg_temp | no | trigger on checkpoints | covered: checkpoint probes |
| `aegis.workflow_execution_checkpoint()` | aegis_authority_owner | pg_catalog, pg_temp | no | trigger on executions | covered: checkpoint omission probe |
| `aegis.workflow_execution_guard()` | aegis_authority_owner | pg_catalog, pg_temp | no | trigger on executions | covered: attempt-transition matrix and invariant probes (guard messages) |
| `aegis_authority.approval_request(uuid,text,text,timestamptz,text)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** | security/tool-approval-store.ts; storage/database.ts | covered: approval path and same-row controls |
| `aegis_authority.approval_consume(uuid,uuid,text,text,text)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** | security/tool-approval-store.ts | covered: approval path, barrier races |
| `aegis_authority.approval_decide(uuid,text)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** | security/tool-approval-store.ts; auth/authority-session.ts | covered: requester rule through production path; decision by a different identity |
| `aegis_authority.approval_lease_live(uuid,uuid,text,text)` | aegis_authority_owner | pg_catalog, pg_temp | no (internal helper; startup check asserts it) | called from the approval definers | covered indirectly: lease capability lifecycle |
| `aegis_authority.bound_grant(text)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** (aegis_app, aegis_gateway) | auth/authority-session.ts; investigation/gateway.ts; every policy | covered indirectly: assertion attacks. **OPEN**: no direct-call probe (what a runtime caller gets from it without an assertion) |
| `aegis_authority.verify_assertion(text)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** | SQL only (bound grant); not called directly by source | covered indirectly: assertion attacks. **OPEN**: no direct-call probe with a forged or malformed token |
| `aegis_authority.workflow_create_execution(text,integer,text)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** | storage/database.ts; workflow/durable-store.ts | covered: store creation and recovery identity |
| `aegis_authority.workflow_claim(uuid,text,integer)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** | storage/database.ts; workflow/durable-store.ts | covered: lease lifecycle, takeover and requeue races |
| `aegis_authority.workflow_recoverable(uuid)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** | storage/database.ts; workflow/durable-store.ts | covered: recovery identity and bounded recovery |
| `aegis_authority.take_rate_token(text)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** | security/postgres-rate-limiter.ts; storage/database.ts | B1.5 coverage (rate limit); not re-probed in B1.6 |
| `aegis_authority.store_chunk_embedding(uuid,uuid,text,text,text)` | aegis_authority_owner | pg_catalog, pg_temp | **yes** | retrieval/vector-retrieval.ts; storage/database.ts | B1.4 coverage; not re-probed in B1.6 |
| `aegis_authority.embeddable_chunk(uuid,uuid)` | aegis_authority_owner | pg_catalog, pg_temp | no (EXECUTE revoked from aegis_app by 032) | called inside store_chunk_embedding | covered by the exact ten-function probe |
| `aegis_authority.gateway_cancel_event()` | aegis_authority_owner | pg_catalog, pg_temp | no | trigger on gateway events | B1.4 coverage (gateway events); not re-probed in B1.6 |
| `aegis_authority.gateway_cancel_guard()` | aegis_authority_owner | pg_catalog, pg_temp | no | trigger | B1.4 coverage; not re-probed in B1.6 |
| `aegis_authority.gateway_execution_created()` | aegis_authority_owner | pg_catalog, pg_temp | no | trigger | B1.4 coverage; not re-probed in B1.6 |
| `aegis_migrations.applied_versions()` | (migration owner) | pg_catalog, aegis_migrations | **yes** (granted by migration 014; the readiness read of migration names only) | readiness.ts | covered by the executable-list probe (eleven entries) |

Summary of the walk:
- Runtime-executable by `aegis_app`: exactly eleven functions, the ten in `aegis_authority` marked **yes** above plus `aegis_migrations.applied_versions()`. The catalogue probe asserts this exact set (ordered name list), and that no `aegis` definer and no `embeddable_chunk`, `approval_lease_live` or gateway trigger is executable by the runtime login.
- Triggers and internal helpers are reached only through the definers above or through table writes. Table writes by `aegis_app` are constrained by column grants and by the guards (next section).
- Owner: every `aegis_authority` definer is owned by `aegis_authority_owner`. The `aegis` definers are owned by the migration role used in CI (`aegis_ci_admin`). Whether that role has `BYPASSRLS` in a deployed environment has not been verified in this record. This is OPEN, and it bears on F4.
- Indirect reads and writes through definers: the approval, lease, checkpoint and attempt paths are probed at runtime through the production store and through raw statements. `bound_grant` and `verify_assertion` have no direct-call probe (OPEN). `record_case_change`, the gateway triggers and the rate-limit and embedding definers rely on earlier-phase coverage and are not re-probed in B1.6 (OPEN for an exhaustive B1.6 walk).

## Column privileges and guard-protected writes (new finding, runtime-confirmed at `003731c`)

Migration 033 re-grants `UPDATE` on `aegis.workflow_executions` to `aegis_app` for `state`, `attempts`, `next_attempt_at`, `lease_owner`, `lease_expires_at`, `version`, `last_error_class`, `updated_at`, `approval_id`, `cancel_requested` and `approval_granted`. Migration 034 does not revoke them. So for these columns the **guard**, not the privilege, is the control. The runtime probes confirm this: a direct transition to `running` with a forged lease is refused by the lease check (`workflow attempt requires a valid lease`), and a direct attempt-count change is refused by the attempt guard (`attempt count changes only when an attempt starts`). Both are asserted with their exact SQLSTATE and message at `049569d`.

The guard in migration 036 (`aegis.workflow_execution_guard`, lines 36 to 206) was read in full for this record. Findings:

- **Ownership gate (all direct updates, not only some).** For every non-requeue update the guard takes the `workflow_drive` grant whose principal is the execution's starter (036:75-76). A tenant member who is not the starter cannot change any of these columns, including `cancel_requested`. Cancellation of one's own execution is the documented starter action (B1.5 purpose matrix).
- `attempts`: changes only with a pending or retry_wait to running step, by exactly one, and that step needs a valid lease (036:97-101, 205).
- `version`: changes only with a state change, by exactly one (036:91-93).
- `state`: only the listed legal transitions; the running, succeeded, failed and retry_wait steps need a valid lease (036:90, 200-205).
- `cancel_requested`: false to true once (036:145-146); the requester is derived from the starter grant (036:157-166).
- `approval_granted`: refused without a state change (036:115); with one it needs an approved approval of this execution (036:127-133).
- `next_attempt_at` and `last_error_class`: refused without a state change (036:107-112).
- `lease_owner` and `lease_expires_at`: a new claim needs the capability issued in the same transaction (036:174-183); a held lease changes only for its holder with the current token (036:185-198). **Residual, no authority gain:** clearing `lease_owner` or changing `lease_expires_at` while the holder has expired falls through all three branches, so the starter can do it without the capability. It gives no authority: `approval_lease_live` requires a live lease and a matching token, and a new claim needs a capability issued in that transaction. It is recorded as a pre-existing nit (migrations 033 and 036), not as a B1.6 defect. A runtime probe for it is OPEN.

The guard refuses every direct case of these columns except the lease-clearing residual above.

## Sequence privileges (migrations 016, 017, 018, 037)

- 016 and 017 granted `aegis_app` `USAGE` only, on the three agent event identity sequences. 018 revoked the table privileges and granted `USAGE` only to the workload roles.
- Migration 037 (immutable) revokes `USAGE` from `aegis_app` on those sequences, and restates the table revoke.
- The catalogue probe at `049569d` asserts that `aegis_app` holds no `USAGE`, `SELECT` or `UPDATE` on the three sequences, and that `aegis_orchestrator` keeps `USAGE` (positive control).
- Column default: the event tables take their identity from these sequences. A default is evaluated with the privileges of the role that inserts, and `aegis_app` holds no `INSERT` on those tables, so the default is never evaluated for it. No extra privilege is needed for the API login. This is an inference from the grants; no runtime test inserts as `aegis_app`, which the probe `the API login cannot ... insert into the agent event tables` covers as a denial.
- The API source does not import the orchestration writers (`orchestration/messaging/outbox.ts`, `workflow.ts`, `persistence/execution-store.ts`). Those modules run under the orchestration CLI or runtime, with their own database URL. This is a static import check, not a runtime test.

## Definer search-path decisions

Each of the six exceptions is a `SECURITY DEFINER` function that keeps the pin it was created with. The probe holds an exact allowlist of those pins. The allowlist is not a pass: a changed pin or a new exception fails the probe.

- Five pins are `pg_catalog, aegis`: `count_consumed_envelope`, `orchestrator_intake`, `refuse_request_consumption_after_cancel`, `orchestrator_cancellation_backlog`, `orchestrator_due_cancellations`. Each body refers to user objects only by schema-qualified name (`aegis.agent_executions`, `aegis.agent_database_roles`, `aegis.agent_grants`). Unqualified names are catalogue functions or keywords (`clock_timestamp`, `session_user`, `EXTRACT`, `COALESCE`, `GREATEST`, `LEAST`, `EXISTS`, `count`, `max`).
- The `aegis` entry in those five pins is **redundant for name resolution**, because every reference is qualified. It is **required by the startup invariant**: `orchestration/messaging/cancellation-authority.ts` defines `PINNED_SEARCH_PATH = 'search_path=pg_catalog, aegis'` and fails startup when a definer does not carry exactly that value (line 49, check at line 82). Changing the pin is a coordinated code and migration change, so it is not made in B1.6. Decision: keep the pin and document it. A future change that removes `aegis` must change the invariant and this record together.
- `aegis.record_case_change` pins `pg_catalog` only. Its body qualifies `aegis.audit_events` and `aegis_authority.bound_grant`; `current_setting`, `NULLIF`, `clock_timestamp` and `IS DISTINCT FROM` resolve in `pg_catalog`. Decision: keep.
- The temporary-function probe observed no redirection in this run. It is observation only. The safety argument is name resolution, plus the fact that `aegis_app` cannot write the `aegis` schema (tested for `aegis_app` only).

## Passed at `049569d` (runtime logins, separate sessions, stored-state checks)

- **Assertion attacks**: no assertion, forged MAC, unknown key id, wrong audience, expired assertion, wrong tenant, wrong issuer, wrong purpose, transaction replay, connection replay, session-pool cleanup, membership revocation, gateway login with an application assertion. Denials are exact outcomes, with a same-tenant genuine read as the positive control where the test has one. **OPEN (not tightened in this pass)**: the credential-matrix tests at the lines that accept `zero_rows`, `denied_permission` or `refused_guard` together still accept three classes; see the OPEN list.
- **Approval path through the production store**: a real execution is created and claimed; the capability is obtained through the store accessor; a real pending approval is created. Self-approval, consumption before a decision, forged, foreign and cross-execution capabilities, and a foreign tenant are refused. The valid path consumes exactly once.
- **Lease capability lifecycle**: wall-clock expiry; takeover by another owner; same-label takeover; release; rollback; restart (the table stores only `token_digest`); membership revocation; cross-tenant capability; wrong owner label and empty token.
- **Attempt-transition and workflow invariants**: entering running without a lease; attempts change only when an attempt starts; retry schedule and error class change only with a transition; illegal and terminal transitions; forged approval reference; the awaiting-approval table check; cancellation immutability; cancelled execution not recoverable; bounded recovery at the cap of ten. The invariant probes now assert the exact guard message for each write (see the column section).
- **Barrier races** (administrator row locks fix the order; each release waits until the expected sessions are observed in `pg_stat_activity`): two consumers for one approval; a decision queued past expiry; cancellation racing an approval request; takeover queued behind a consumption; takeover committed before a queued consumption; a claim that runs while a requeue is queued.
- **Checkpoint omission**: one checkpoint per committed state change at its version (seq 1 to 5); a refused change writes none.
- **Recovery identity**: the starter is immutable even for the administrator; a starter who loses membership cannot be recovered (store outcome `not_recoverable`, row unchanged).
- **Write-probe positive controls**: the approval direct write is refused by privilege (the login holds no direct table UPDATE on approvals); the requester rule is tested through `approvals.approve` (false), the requester's decider grant is shown in the same session, and the same row is decided by a different identity (true). The forged checkpoint insert and update are refused by privilege with exact messages; the production transition wrote the legitimate checkpoint; the catalogue shows the owner holds UPDATE on checkpoints and the runtime login does not, and holds no column INSERT on `seq`.
- **Cross-tenant write**: the north execution is hidden from the south tenant (`zero_rows`), while the north operator reads it (1 row) and the south operator reads nothing (0 rows). The probe therefore separates tenant isolation from a missing row.
- **Effective privilege catalogue** (runtime login): no TRUNCATE, REFERENCES or TRIGGER on application and authority tables; no INSERT, UPDATE or DELETE on authority tables; no CREATE on the application, authority or public schemas; forced RLS on every table with `tenant_id`; no default ACL grants to runtime roles; no direct EXECUTE on application definers; no trigger disabling; the exact ten-definer executable list; the sequence privileges above.

## Caveats

- The temporary-function probe is runtime observation, not proof of a pin.
- `waitForBlocked` counts any lock waiter in the database. The integration config sets `fileParallelism: false`, so that is acceptable here.
- Error messages in the lock-wait diagnostic are truncated to 60 characters and are not filtered. No parameter or capability value is in that text (parameters are bound), but a message is not a guarantee.
- Refusal classes are broad in the races (42501, P0001, 40001). The matrix tests match guard messages; the races match only the class.

## OPEN (not passed)

1. **Indirect access through every reachable definer**: the walk above covers the 25 definers and the ten runtime-executable functions, and probes the approval, lease, checkpoint, attempt and recovery paths at runtime. Not yet probed: direct calls to `bound_grant` and `verify_assertion` by `aegis_app` with no or a forged assertion; the rate-limit, embedding and gateway definers are covered only by earlier phases; `record_case_change` is not re-probed; the owner's `BYPASSRLS` status in deployment is not verified.
2. **Loose probes not yet tightened**: the credential-matrix tests (assertion attacks, lines that accept `zero_rows`, `denied_permission` or `refused_guard` together) still accept three classes. Each needs its own exact SQLSTATE and message, which requires one CI run per attack. Those probes stay open until replaced. The invariant and cross-tenant probes have been tightened.
3. **Column guards**: for the workflow columns `aegis_app` can update directly (see the column section), the record names the guard for each state, attempt and lease change. Not every column has a runtime probe: `next_attempt_at`, `last_error_class` and `cancel_requested` have no direct-write probe with an exact message.
4. **Review**: completed for the diff `cadec797..049569d` (see the review section). Its findings are addressed or recorded there. Not yet re-reviewed: the test-only changes at `36db4f4` and `f80c917`. A re-review of `f80c917` is OPEN.
5. **Documents**: `docs/F3-AUTHORITY-INVENTORY.md`, `docs/F3-B1-5-ENFORCEMENT.md`, `docs/ENGINEERING-CONTINUATION.md` and the PR #84 description cite the head verified above.
6. **Gates**: the CI job at `049569d` passed lint, typecheck, unit, web, PostgreSQL, build, whitespace, Terraform and coverage. Coverage percentages are in the raw log, not restated here.

## Final review of `cadec797..049569d` (read-only, `aegis-security-reviewer`)

- Scope read: the whole B1.6 diff (migration 037, the adversarial test file, `transaction.ts`, the test-count updates and the docs), with the migrations named in each claim (014, 016, 017, 018, 032, 033, 034, 035, 036). The reviewer had no git access and worked from the diff file. The execution guard was read in full by the reviewer for lines 82 to 206 and by the record author for lines 1 to 260. This is a read-only review, not a pass.
- Findings and their disposition:
  1. **Column guards (reported as important, partly incorrect).** The report said a tenant member could cancel a pending execution or drop an expired lease without the capability. The guard's starter gate (036:75-76) limits every direct update to the starter, so a non-starter member cannot. The remaining case, a starter clearing an expired lease, gives no authority (see the column section). Disposition: recorded as a residual nit; a probe is OPEN.
  2. **Migration 037 claim (confirmed).** 037 revokes SELECT and INSERT on the three tables (restating 018) and USAGE on the three sequences (the effective change). No migration 001 to 036 is in the diff.
  3. **Definer list (confirmed, with one gap).** The ten authority definers match the grants. The probe omitted `aegis_migrations.applied_versions`, which the runtime login can execute (migration 014). Disposition: fixed in `f80c917`; the list has eleven entries.
  4. **Sequences (confirmed).** 016 and 017 granted USAGE only; 037 revokes it; no SELECT or UPDATE grant was found. The identity default needs the inserter's INSERT privilege, which `aegis_app` never had.
  5. **Loose attribution (important, OPEN).** The credential-matrix tests (lines 180 to 322) accept `zero_rows`, `denied_permission` or `refused_guard` together. A genuine-read control is a separate session, so it does not show which rule refused the attack. Disposition: OPEN; each attack needs its own exact SQLSTATE and message, verified by CI.
  6. **Requeue against a cancelled row (nit).** The assertion accepted either a zero-row result or a message match. Disposition: fixed in `36db4f4` and `f80c917`. The statement returns zero rows without an error because the requeue purpose's row policy does not expose the row for update; the terminal guard is not reached by this statement. The probe asserts exactly that, and checks that the row exists and stays cancelled.
  7. **Shadow probe (nit).** It passes if the runtime login cannot create a temporary function, so it does not prove the pin. The comment says so. Disposition: kept as observation only.
  8. **Secret printing (nit, no leak found).** Capability values are compared as booleans; the lock diagnostic truncates messages to 60 characters and does not include parameters.
  9. **Not checked by the reviewer:** the RLS policy text, `authority-session.ts`, `authority-test-provisioning.ts`, and the test-run output. Those are not covered by this review.

## Residual scope owned by later phases (not part of B1.6 acceptance)

- F4: distributed participant, orchestrator, sender and dispatcher authority, including the orchestrator definers (`count_consumed_envelope`, `orchestrator_intake`, `orchestrator_due_cancellations`, `orchestrator_cancellation_backlog`, `refuse_request_consumption_after_cancel`) and raw-setting policies on orchestrator, operator and retrieval roles.
- F2: fixture role, including migration 020 fixture policies that read the raw setting and the fixture credentials.
- F7: ingestion role, including catalogue access-mode policies.
- T2: trusted-process and signing-key compromise, separately scoped and not closed by F3.

F2, F4 and F7 have not been started in this pass. The instruction to proceed to them depends on B1.6 qualifying, and B1.6 has open items 1 to 4, so they are not started.

## Acceptance status

F3 technical PASS: NOT CLAIMED. B1.6 is not closed while items 1 to 4 above are open.
