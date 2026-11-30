# F3 B1.6 adversarial qualification (in progress)

Status: IN PROGRESS. Not technically qualified. F3 is not technically closed.

This document records only what has been run in CI on an exact head. Items marked OPEN are not passed and must not be read as passed.

## Evidence base

| Item | Value |
| --- | --- |
| Qualified B1.5 implementation | `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (run 46359804680, job 141652170755, success) |
| B1.5 documentation | `f603208ed273641d149340836765419a1df5ddfa` (run 46360436880, success) |
| Latest exact-head B1.6 evidence | `e8775b1` (run 46381573107, job 141721676597, success) |
| Superseded, not evidence | `1518ead` (46372383429, failure), `a655d42` (46379567815, failure), `c1c51ef` (46379342798, failure), `937ed43` (46380373908, failure) |
| PostgreSQL step at `e8775b1` | 576 passed, 11 skipped (the original environment-gated skips), 0 failed |
| Adversarial file at `e8775b1` | 35 tests in `apps/api/src/auth/authority-adversarial.integration.test.ts`, all passing |
| Unit step at `e8775b1` | 122 files and 1,187 tests passed; web 6 files and 75 tests passed |

Local PostgreSQL is unavailable (Colima is stopped and must not be restarted), so every runtime result above comes from the GitHub Actions PostgreSQL step.

## What the passing adversarial file establishes (runtime, separate sessions)

- Assertion attacks through the runtime login: no assertion, forged MAC, unknown key id, incorrect audience, expired assertion (valid when issued, refused after the database clock passes expiry), incorrect tenant, incorrect issuer, incorrect purpose, transaction replay, connection replay, session-pool cleanup, membership revocation between transactions, and gateway login with an application assertion. Each has a positive control where one is meaningful. Denials are classified as permission denied (42501), guard refused (P0001) or zero rows, and any other SQL error fails the test.
- Authenticated transaction without the raw tenant setting: the production `withAuthenticatedTransaction` path reads its tenant through the verified grant with `aegis.tenant_id` unset.
- Catalogue checks from the runtime login: no superuser, RLS bypass, role or database creation attributes; no membership of another role; no PUBLIC execute on `aegis_authority` functions; every SECURITY DEFINER function in `aegis_authority` owned by `aegis_authority_owner` with `search_path = pg_catalog, pg_temp`.
- Privilege probes: no read of the signing-key table or of lease-capability digests, no write to the rate-limit policy, no fixture-grant insert, no `SET ROLE` to the owner, and no owner membership.
- Workflow invariant probes: forged lease token cannot advance an execution, direct attempt-counter increment is refused, forged checkpoint insert is refused by privilege, and a cross-tenant operator cannot change a north execution. Each checks the stored state through the administrator connection afterwards.

## Tenant-setting removal (withdrawal and correction)

- `auth/transaction.ts` no longer writes `aegis.tenant_id`. The unit test `auth.test.ts` now asserts that no authenticated transaction writes it. The PostgreSQL positive control for legitimate authenticated retrieval runs in CI at `e8775b1`.
- The earlier claim that the agent and messaging raw-setting policies were open to `aegis_app` is withdrawn. Migrations 018, 021, 022 and 028 retargeted those policies with `ALTER POLICY ... TO` to orchestrator, operator and gateway roles, and the inventory test checks that no runtime role (`aegis_app`, `aegis_gateway`, PUBLIC) has a raw-setting policy.
- Remaining raw-setting policies belong to distributed and fixture workloads (orchestrator, operator, retrieval, the fixture role from migration 020, and the ingestion role). They are F4, F2 and F7 scope. They are not closed by F3.

## Corrected findings from this work

- Aggregate count probes always return one row, so a row-count classifier reported invisible rows as allowed (fixed in `1518ead` to `7ff2935`).
- The signer refuses to build an already-expired assertion, so the expiry probe now issues a token that expires on the database clock (fixed in `7ff2935`).
- Checkpoint and approval INSERT probes used non-existent columns (fixed in `7ff2935`).
- The approval-row seed through the administrator was refused correctly by the `tool_approval_transition` trigger, which requires a bound `workflow_drive` grant. The seed was removed (`e8775b1`).

## OPEN (not passed)

1. Approval consumption and transition on a genuine pending approval. No probe currently creates one through the production approval path, so the existing approval-update probe only shows that an update naming a non-existent approval does not succeed. It is explicitly incomplete.
2. Lease-capability positive controls: a genuine capability must be shown to pass the guard before any forged, missing, expired, released, stale, cross-execution, cross-tenant, takeover, restart or rollback case can be read as meaningful.
3. Attempt-transition matrix from the migration-036 guard (entering running with and without the increment, budget, retry schedule, approval flags, terminal state, cancellation metadata, checkpoints, recovery at the cap).
4. Transaction-barrier races: two consumers, cancellation before and after consumption, cancellation racing approval creation, decision racing cancellation and expiry, lease takeover racing consumption, requeue racing a transition, and membership revocation between transactions. Each needs barrier coordination and an independent check of final stored state.
5. Effective privilege matrix not yet complete: default ACLs, column and sequence privileges, schema privileges, FORCE RLS on every protected table, trigger enforcement, and indirect access through every reachable definer.
6. Migrated-test review: the bounded review of the workflow, approval and rate-limit test changes is not yet recorded.
7. Repository-required security review: a read-only review was run on the first slice (`c1c51ef`) and its findings were addressed in `a655d42`. A review of the later changes has not been run.

## Residual scope owned by Phase B2 (not part of F3 acceptance)

- F4: distributed participant, orchestrator, sender and dispatcher authority, including the raw-setting policies on orchestrator, operator and retrieval roles.
- F2: fixture role, including the migration 020 fixture policies that read the raw setting and the fixture credentials.
- F7: ingestion role, including the catalogue access-mode policies.
- T2: trusted-process and signing-key compromise, separately scoped and not closed by F3.

## Acceptance status

F3 technical PASS: NOT CLAIMED. The B1.6 acceptance criteria in the master prompt are not met while items 1 to 7 are open.
