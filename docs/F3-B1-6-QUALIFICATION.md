# F3 B1.6 adversarial qualification (in progress)

Status: IN PROGRESS. B1.6 is not complete. F3 is not technically closed.

This document records only what has been run in CI on an exact head. Items marked OPEN are not passed and must not be read as passed.

## Evidence base

| Item | Value |
| --- | --- |
| Qualified B1.5 implementation | `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (run 46359804680, job 141652170755, success) |
| B1.5 documentation | `f603208ed273641d149340836765419a1df5ddfa` (run 46360436880, success) |
| Latest exact-head B1.6 evidence | `166a3a2175da776130676491582fea234606791a` (run 46405900320, success) |
| PostgreSQL step at `166a3a2` | 607 passed, 11 skipped (the original environment-gated skips), 0 failed |
| Adversarial file at `166a3a2` | `apps/api/src/auth/authority-adversarial.integration.test.ts`: 66 tests, all passing |
| Unit and web at `166a3a2` | API 122 files and 1,187 tests passed; web 6 files and 75 tests passed |

Earlier exact-head runs at B1.6 (not qualification):

| Head | Run | Result | Note |
| --- | --- | --- | --- |
| `e8775b1` | 46381573107 | success | 576 PostgreSQL passed, 35 adversarial tests |
| `2656dab` | 46387900983 | success | 577 PostgreSQL passed, 36 adversarial tests (approval-path probe) |
| `114ed2c` | 46404207985 | failure | nine lifecycle and matrix probes assumed the claim starts the attempt; corrected in `013d0b9` |
| `013d0b9` | 46405055875 | failure | race post-condition assumed one lock order; catalogue found six `search_path` exceptions and three sequence grants; corrected in `166a3a2` |

Superseded and not evidence: `1518ead`, `a655d42`, `c1c51ef`, `937ed43`, `114ed2c`, `013d0b9`. Runs for `15bc71c` (docs only, success) and `9fe249a` and `1527cc5` (partial probe sets, not reviewed as qualification) are not used as evidence.

Local PostgreSQL is unavailable (Colima is stopped and must not be restarted). Every runtime result above comes from the GitHub Actions PostgreSQL step.

## What the passing adversarial file establishes (runtime logins, separate sessions)

- **Assertion attacks**: no assertion, forged MAC, unknown key id, wrong audience, expired assertion (valid when issued, refused after the database clock passes expiry), wrong tenant, wrong issuer, wrong purpose, transaction replay, connection replay, session-pool cleanup, membership revocation between transactions, gateway login with an application assertion. Denials are classified as permission denied (42501), guard refused (P0001) or zero rows; other SQL errors fail the test.
- **Authenticated transaction without the raw tenant setting**: `withAuthenticatedTransaction` reads its tenant through the verified grant with `aegis.tenant_id` unset.
- **Approval path through the production store** (`2656dab`, passed at `166a3a2`): a real execution is created and claimed; the capability is obtained through `leaseCapability`; a real pending approval is created. Self-approval is refused; consumption before decision, with a forged token, with another execution's capability, and by a foreign tenant is refused; the valid path consumes exactly once. Each step is checked against stored state through the administrator.
- **Lease capability lifecycle** (passed at `166a3a2`): wall-clock expiry (a valid capability is refused once the database clock passes the lease); takeover by another owner (old capability refused, new one accepted); same-label takeover (old capability refused); release (capability row deleted, released token refused); rollback (a claim in a rolled-back transaction leaves no lease or capability, and a later committed claim succeeds); restart (a new store instance holds no capability and the table stores only `token_digest`); membership revocation (a revoked starter cannot consume an approved approval); cross-tenant capability (refused); wrong owner label and empty token (refused).
- **Attempt-transition and workflow invariants** (passed at `166a3a2`, runtime login, each refusal matched to its guard message): entering running without a lease; attempt count changes only when an attempt starts; retry schedule changes only with a state transition; error class and approval grant change only with a transition; illegal transition; terminal state cannot be reopened; forged approval reference refused; awaiting approval without an approval row refused by the table check (23514); cancellation reason and requester immutable after the first request; a cancelled execution cannot be recovered; recovery is bounded at the cap of ten attempts. The claim takes the lease but starts no attempt; the attempt start writes one checkpoint.
- **Barrier races** (passed at `166a3a2`; administrator row locks queue runtime operations, and each release waits until the blocked sessions are observed in `pg_stat_activity`): two consumers race for one approval (exactly one consumes); a decision queued past wall-clock expiry is refused by database time (the approval stays pending); cancellation racing an approval request (for either lock order, no decision or consumption can follow a recorded cancellation). Serialization failure (40001) is accepted only as a refusal, and final state is checked independently.
- **Effective privilege matrix** (runtime login catalogue, passed at `166a3a2`): no TRUNCATE, REFERENCES or TRIGGER on application or authority tables; no INSERT, UPDATE or DELETE on authority tables; no CREATE on the application, authority or public schemas; no UPDATE column privilege on identity and provenance columns of workflow and approval tables; every table with `tenant_id` has RLS enabled and forced; no default ACL grants to runtime roles; the runtime cannot execute application-schema definers directly; the runtime cannot disable triggers. Catalogue results for the role attributes, membership, definers in the authority schema, and policies are as listed in the earlier catalogue probes.
- **Bounded migrated-test audit**: since `cadec797`, the workflow and security test files have not changed except the B1.6 probe file and `auth.test.ts`. The one assertion change in `auth.test.ts` replaces a positional check that the tenant setting is written with a check that it is never written and that `COMMIT` is last. That is an intentional behaviour change matching the code, not a weakening.

## Corrected findings

- Aggregate count probes always return one row, so a row-count classifier reported invisible rows as allowed (fixed in `1518ead` to `7ff2935`).
- The signer refuses to build an already-expired assertion, so the expiry probe issues a token that expires on the database clock (fixed in `7ff2935`).
- Checkpoint and approval INSERT probes used non-existent columns (fixed in `7ff2935`).
- The administrator approval seed was refused correctly by the `tool_approval_transition` trigger; the seed was removed (`e8775b1`).
- The claim takes the lease and starts no attempt; the attempt starts with a transition to running that keeps the lease (`013d0b9` corrected nine probes that assumed otherwise).
- The cancellation requester is the verified identity derived from the grant, not the supplied actor string. Expectations were corrected in `013d0b9`.
- Migration 036 allows approval requests while a claim is pending (not only while running). Probes now use that model.
- The tenant setting is no longer written by the authenticated transaction (`a655d42`). The earlier claim that agent and messaging raw-setting policies were open to `aegis_app` is withdrawn: migrations 018, 021, 022 and 028 retargeted them to orchestrator, operator and workload roles, and the inventory test checks that no runtime role has a raw-setting policy.

## Read-only security review (fresh reviewer on `013d0b9`)

Scope: `transaction.ts`, the new probe file and the `auth.test.ts` change. No PostgreSQL was available to the reviewer, so database behaviour was not verified by it. In-scope findings were addressed in `166a3a2`:

- Conditional assertion in the cancellation race: replaced with a post-condition that holds for either lock order.
- A failing token inequality could print a capability value: compared as a boolean.
- `toBeDefined()` on refusal helpers was vacuous: replaced with explicit refusal classes.

Residual review points, not yet addressed:

- Several matrix probes assert `not.toBe('allowed')` without a same-shape positive control in the same test. Each is intended to be paired with a control or to assert the specific outcome.
- Refusal classes are broad (42501, P0001, and 40001 in races). Only the matrix and some races match a specific rule.

## OPEN (not passed)

1. **Takeover racing consumption** and **requeue racing a transition**: not yet probed with barriers.
2. **Checkpoint omission** and **recovery of an unowned historical execution**: not probed. An unowned row cannot be created through the production path, so this needs a justified approach rather than an administrator seed.
3. **Effective-privilege residuals found by CI and recorded as exact allowlists, not passed:**
   - The runtime login holds `USAGE` on three agent event-id sequences (`agent_execution_events_event_id_seq`, `agent_message_events_event_id_seq`, `agent_outbox_actions_action_id_seq`). They likely back identity defaults used by legitimate inserts, so revoking them is a functional change that needs its own review.
   - Six application-schema `SECURITY DEFINER` functions do not pin `search_path` to `pg_catalog, pg_temp`: `aegis.count_consumed_envelope`, `aegis.orchestrator_intake`, `aegis.refuse_request_consumption_after_cancel`, `aegis.orchestrator_cancellation_backlog`, `aegis.orchestrator_due_cancellations` (pinned to `pg_catalog, aegis`), and `aegis.record_case_change` (pinned to `pg_catalog` only). Remediation is a separate additive migration, to be checked against each body's unqualified references.
   - Indirect access through every reachable definer is not exhaustively probed.
4. **Weak-control pairing** noted in the residual review above.
5. **Repository-required security review of the final head** has not been run; the review above was on `013d0b9`.
6. **Documents not yet updated in this pass**: `docs/F3-AUTHORITY-INVENTORY.md`, `docs/F3-B1-5-ENFORCEMENT.md`, and the PR #84 description. They must be updated with the exact SHAs and run IDs above before any acceptance claim.

## Residual scope owned by Phase B2 (not part of F3 acceptance)

- F4: distributed participant, orchestrator, sender and dispatcher authority, including raw-setting policies on orchestrator, operator and retrieval roles.
- F2: fixture role, including the migration 020 fixture policies that read the raw setting and the fixture credentials.
- F7: ingestion role, including catalogue access-mode policies.
- T2: trusted-process and signing-key compromise, separately scoped and not closed by F3.

## Acceptance status

F3 technical PASS: NOT CLAIMED. The B1.6 acceptance criteria are not met while items 1 to 6 above are open.
