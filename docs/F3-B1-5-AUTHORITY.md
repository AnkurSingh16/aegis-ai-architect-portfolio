# F3 Phase B1.5: remaining application authority (design and call-site inventory)

Status: **implementation in progress (migration 033 and production code written; exact-head CI not yet verified).** B1.5 is not PASS. F3 remains open until B1.5 and B1.6 are complete.
Baseline: qualified B1.4 implementation `04d72bbb56e5dbba59cf190a0ad9a0f171270239` (see `docs/F3-B1-4-ENFORCEMENT.md` section 11).

## 1. Scope of B1.5

B1.5 covers the tables and code paths that still authorise on the raw tenant setting `aegis.tenant_id` under the application login
(`aegis_app`):

- `aegis.workflow_executions`, `aegis.workflow_checkpoints` (migration 008, column grants 011, 012).
- `aegis.tool_approvals` (migration 007).
- `aegis.rate_limit_buckets` (migration 013; policy has no `TO` clause, so it applies to PUBLIC).

Not in B1.5 and recorded as residual (section 7): the orchestrator and agent tables and their raw writers, the outbox and inbox, the
ingestion login, and the fixture role. These keep their current behaviour and remain open findings.

## 2. Call-site inventory (application code, production paths)

| Location | What it does today | Authority after B1.5 |
|---|---|---|
| `apps/api/src/workflow/workflow-routes.ts` `tenantRunner` (lines 26–40) | One transaction per call; `set_config('aegis.tenant_id')` only. Used by the durable store, the approval store and the rate limiter. | Replaced by a purpose-bound runner (section 4). |
| `apps/api/src/workflow/workflow-routes.ts` `authorise` (line 82) | Membership and scope check through `withAuthenticatedTransaction`. | Unchanged in B1.5 (it checks membership only, through the bound case tables). |
| `apps/api/src/workflow/durable-store.ts` (all 12 methods) | Inserts, claims, transitions, cancels, resolves approvals, requeues, reads and lists. | Each method runs under a named purpose (section 4). |
| `apps/api/src/workflow/durable-driver.ts` | Calls the store for each attempt and for approval resolution. | Unchanged call shape; the store supplies the purpose. |
| `apps/api/src/workflow/triage-workflow.ts` | Creates the execution and drives it through the store. | Unchanged call shape. |
| `apps/api/src/security/tool-approval-store.ts` (`createPostgresApprovalStore`, five methods) | Create, get, approve, reject, consume. Approver and time are caller-supplied. | Purpose-bound; approver from the bound identity; expiry from database time (section 5). |
| `apps/api/src/security/tool-policy-gateway.ts` (lines 193, 229) | Calls `limiter.take` and `approvals.consume` with caller-supplied `now`. | Behaviour unchanged; `now` is no longer trusted for expiry. |
| `apps/api/src/security/postgres-rate-limiter.ts` | Upsert on `aegis.rate_limit_buckets` with tenant GUC. | Replaced by a definer function (section 6). |
| `apps/api/src/agents/default-tools.ts` | Builds the dispatcher from the approval store and rate limiter. | Unchanged. |
| `apps/api/src/storage/database.ts` `verifyRuntimeRole` (lines ~35–95) | Asserts the runtime role's privileges on these tables. | Updated to the 033 grants, so the runtime role check stays meaningful. |

Test call sites that construct the store with a raw tenant runner and must be migrated: `workflow/durable-execution`, `durable-approval`,
`durable-clock-race`, `triage-workflow`, `workflow-routes` (integration), `security/tool-approval-store`, `security/postgres-rate-limiter`,
`agents/synthetic-side-effect`, and the probes in `storage/storage.integration.test.ts`.

Raw tenant-setting writers outside B1.5 (residual): `auth/transaction.ts:28`, `orchestration/messaging/context.ts:14`,
`orchestration/persistence/testing/worker-child.ts:48`, `documents/ingestion.ts:33,123`, `storage/database.ts:156-157` (fixture helper).

## 3. Authority purposes (human-authorised operations versus bookkeeping)

The paste asks for separation of human operations, internal bookkeeping, approval decisions, approval consumption and rate limiting. The
smallest coherent set, all established through the **existing** application login so that no new workload is introduced:

| Purpose (new) | Scope required | Role | Who it represents | Permits |
|---|---|---|---|---|
| `workflow_start` | `read:cases` | reader or operator | a human starting a triage request | insert one `pending`, version 0 execution attributed to the verified principal |
| `workflow_read` | `read:cases` | reader or operator | a human reading status, checkpoints, dead letters | select, tenant-wide, as today |
| `workflow_drive` | `read:cases` | reader or operator | driver bookkeeping for an execution the same principal started | claim, transition, cancel request, resolve approval wait, append checkpoint, create and consume approvals requested by the same principal |
| `workflow_requeue` | `write:cases` | operator | an operator recovering a dead letter | failed to retry_wait only, with an audited checkpoint whose actor is the verified subject |
| `approval_decide` | `write:cases` | operator | a human approver | approve or reject a pending approval; approver must be the verified subject and not the requester |
| `rate_limit_take` | `read:cases` | reader or operator | the application's own rate limit | spend one token from the tenant's bucket for a bucket key |

`workflow_bookkeeping` stays reserved for `aegis_orchestrator`. It is not reused for the application workflow path, because the
application path is human-initiated and has a different login-to-purpose binding. The orchestrator path is residual.

## 4. Workflow execution rules (migration 033, database-enforced)

- `workflow_executions` gains `started_by_ref text` (nullable, 64 hex characters). `workflow_start` inserts require
  `started_by_ref` to equal the bound grant's principal reference. Legacy rows (NULL) stay readable under `workflow_read` but are not
  drivable, which fails closed.
- `workflow_drive` may select, update and insert only executions whose `started_by_ref` equals the bound principal reference.
  **Behaviour change:** before B1.5, any reader in the tenant could drive any execution. Afterwards, only the principal that started it can.
  The reader-initiated triage path still works, because the starter drives its own execution.
- `workflow_requeue` may update only `failed` executions in the tenant (operator role), and may insert only checkpoints whose `actor`
  equals the bound subject.
- `workflow_checkpoints` inserts are allowed under `workflow_drive` for an execution the principal started, and under `workflow_requeue`
  with the bound subject as actor. Checkpoints stay append-only (existing trigger).
- Every operation is a separate short transaction on its own connection. No transaction is held open across model inference, network calls
  or tool execution. Existing optimistic concurrency (`version`), lease checks and state transitions are unchanged.

## 5. Tool approval rules (migration 033, database-enforced)

- Create: `workflow_drive`. `requested_by` must equal the bound subject. `expires_at` must be after database time.
- Decide: `approval_decide` (operator). `approved_by` must equal the bound subject. The existing CHECK `approved_by <> requested_by` is kept,
  and the decision must be in time by database time.
- Consume: `workflow_drive`. Only `approved`, unexpired by database time, and `action_digest` equal to the digest supplied. Exactly once
  is kept by the status transition and the trigger that already exists (migration 007).
- Expiry uses `clock_timestamp()` in SQL, not the caller's `now`. **Behaviour change:** tests that use simulated timestamps must use database
  time, and their expectations are rewritten accordingly.
- Known gap, recorded and not closed by B1.5: an approval is not yet bound to one execution. `ApprovalStore.consume` takes no execution
  identifier, so a valid approval for the same digest and tool could be consumed by another execution of the same principal. Closing this
  needs an execution column on the approval and an interface change in the gateway. It is listed for B1.6.

## 6. Rate-limit rules (migration 033, database-enforced)

- Remove the `PUBLIC` policy and the table grants to `aegis_app` for DML. Add a table `aegis_authority.rate_limit_policy` (owner-only) that
  holds the capacity and refill values, seeded with the current provisional values (60 and 20 per second).
- Add `aegis_authority.take_rate_token(p_bucket text)` as a SECURITY DEFINER function owned by `aegis_authority_owner`, with pinned
  `search_path`. It takes the tenant from the bound `rate_limit_take` grant, never from an argument. It uses database time for refill and
  performs one conditional upsert, as today.
- Callers cannot change capacity, refill, the tenant, or other buckets. The application passes only the bucket key, which is validated to
  1–128 characters.

## 7. Residual items (not closed by B1.5)

- Orchestrator and agent tables (`agent_*`, `investigation_candidates`, outbox and inbox) and their raw writers (`messaging/context.ts`,
  `persistence/testing/worker-child.ts`, `execution-store.ts` via `TenantRunner`): B1.6 or a later step.
- `aegis_ingest` (F7) and `aegis_fixture` (F2): open, unchanged.
- Approval consumption bound to one execution (section 5): gap, for B1.6.
- `auth/transaction.ts` raw tenant setting: remains for the paths listed in section 2 that are not in B1.5.

## 8. Required regression evidence (before B1.5 PASS)

Each item needs a positive control, a negative control, and independent verification of stored state through the admin connection:

1. Raw tenant-setting forgery: setting `aegis.tenant_id` alone reads no execution, approval or bucket, and inserts nothing.
2. Missing, malformed and wrong-purpose assertions are refused on each new purpose.
3. Wrong workload login refused (purposes are bound to `aegis_app`).
4. Foreign tenant refused on every table.
5. Unauthorised principal (no membership, reader asking for an operator purpose) refused.
6. Scope mismatch refused (`workflow_requeue` with `read:cases` only).
7. Forged actor attribution refused (checkpoint actor, `requested_by`, `approved_by`, `started_by_ref`).
8. Self-approval refused.
9. Expired and repeated approval consumption refused; a consumed approval cannot be consumed again.
10. Stale version and stale lease refused; concurrent transitions give exactly one winner.
11. Invalid workflow transitions refused.
12. Cross-tenant rate-limit manipulation refused; capacity and refill cannot be changed by the caller.
13. Membership revocation across transactions takes effect on the next transaction.
14. Pool reuse: an assertion bound to one transaction is refused in another, including on a reused connection.
15. Existing B1.4 and Phase A suites still pass, and no test is removed or weakened.

## 9. Compatibility

- Migration 033 is additive. Migrations 001–032 are unchanged.
- `verifyRuntimeRole` and migration-count assertions (`storage.test.ts`, `agent-migration.integration.test.ts`, `migration-upgrade.integration.test.ts`)
  are updated to 033 in the same change.
- The rate-limit configuration moves into the database. Existing tests that vary capacity must change the policy through the administrator
  connection, and restore it afterwards.

## 10. Owner corrections incorporated (implementation)

These decisions replace the corresponding parts of sections 3 to 6 where they differ.

- **Approval-to-execution binding is implemented, not deferred.** `aegis.tool_approvals` gains `execution_id`, with a composite foreign key
  `(tenant_id, execution_id)` to `workflow_executions`, so an approval cannot name another tenant's execution. Requester and decider are
  principal references (SHA-256 of `principal-v1|issuer|subject`, the same derivation as `bound_grant`). Consumption is one `UPDATE` whose
  `WHERE` clause carries the approval id, tenant, execution, tool name, action digest, `approved` status and database-clock expiry. No
  application-side pre-check decides consumption. Historical approvals (no execution, no requester reference) are kept and cannot be consumed
  or decided.
- **Identity is issuer plus subject.** The subject-only CHECK (`approved_by <> requested_by`) is removed, because the same subject under another
  issuer is a different principal. Self-decision is refused by `tool_approvals_no_self_decision` on the references.
- **Recorded decider for rejection as well as approval.** `decided_by_ref` is set by the trigger for both outcomes. `decided_at` and
  `consumed_at` are set by `clock_timestamp()`, and cannot be changed afterwards.
- **Lifetime.** A new approval must expire in the future and at most one hour ahead, by the database clock.
- **Workflow state is guarded by the database, not only by the store.** Triggers enforce: creation defaults; the legal transition table;
  version advancing by exactly one per state change; attempts moving forward by at most one and never past the stored budget; approval
  references and approval grants backed by a real approval of the same execution; cancellation flag set once, with the requester derived; lease
  holder named in the transaction (`aegis.lease_owner`, a random per-attempt owner) for any change to a held lease, and a valid lease for an
  attempt to start or finish; terminal states immutable; checkpoints accepted only for the execution's current state, version and attempt
  count, with the actor derived from the bound grant.
- **Ownership and recovery.** Driving and cancellation are restricted to the starter. `started_by_ref` is derived by the trigger and is not
  writable by the caller. Legacy executions (no starter reference) are readable under `workflow_read` but not drivable. Recovery (`workflow_requeue`,
  operator role) moves a failed execution to `retry_wait` only while its starter is still a tenant member; otherwise it returns
  `not_recoverable` (HTTP 409). Recovery never changes the starter and never mints the starter's identity. The retry runs when the initiating
  principal re-submits the same Idempotency-Key (the response says `resumeBy: initiating_principal`). **Limitation:** there is no separately
  trusted delegated-recovery authority; if the starter has left the tenant, the execution stays `failed` until an administrator acts outside this
  API.
- **Idempotency across principals.** A key used by another principal in the same tenant returns `409` and names no execution. The store
  lookup (`workflow_find_start`) reveals an id only to the principal that started it.
- **Rate limits.** Capacity 60 and refill 20 per second are retained as provisional values, held in `aegis_authority.rate_limit_policy`
  (owner-controlled). Buckets must be registered in `aegis_authority.rate_limit_bucket_keys`; an unregistered bucket is refused. The application
  login has no privilege on `aegis.rate_limit_buckets`. The tenant comes from the bound grant and time from the database clock. The values are
  not production-calibrated.
- **Purpose-to-login mapping.** All six new purposes are established only through `aegis_app`. The verifier refuses them through any other login.
  `workflow_bookkeeping` remains reserved for `aegis_orchestrator`. Fixture identities cannot use any of the six.
- **Known residuals after B1.5.** The orchestrator and agent tables and their raw writers (section 7) are not changed. The execution store used by
  the orchestrator path still runs under `TenantRunner`.
