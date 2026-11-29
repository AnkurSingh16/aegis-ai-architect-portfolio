# F3 verified authority enforcement (Phase B1.4): design, scope and status

Status: implementation and CI verification in progress on PR #84. **F3 is not remediated.** This document records what migration 028 changes,
what it does not change, and what the exact-head CI run must confirm.

## Mechanism

1. The application derives one assertion from a verified identity (token issuer, subject, scopes and expiry) and one approved purpose. It
   reads the transaction ID, backend PID and login from the database itself, signs the assertion with a key from its environment, and stores
   it in the transaction-local setting `aegis.assertion`. Missing signing configuration fails closed.
2. Every protected policy calls `aegis_authority.bound_grant(purpose)`. The function verifies the assertion (MAC, audience, transaction,
   backend, login, clock and expiry), then reads actual membership, derives the principal reference, and returns zero or one row.
3. Nothing is cached. The grant is recomputed on each statement, so a removed membership or an expired assertion takes effect at the next
   statement.
4. Raw settings (`aegis.access_mode`, `aegis.principal_*`, `aegis.tenant_id`) grant nothing in the policies that migration 028 replaces.

## Purposes and grants

| Purpose | Accepted assertion purposes | Scope required | Membership rule |
|---|---|---|---|
| `case_read` | `case_read`, `case_write` | `read:cases` | any membership |
| `case_write` | `case_write` | `write:cases` | `operator` only |
| `investigation_read` | `investigation_read`, `investigation_create`, `investigation_cancel` | `read:cases` | any membership |
| `investigation_create` | `investigation_create` | `read:cases` | any membership |
| `investigation_cancel` | `investigation_cancel` | `read:cases` | any membership |

## Fixture authority (development and CI only)

- A separate fixture key (`key_class = 'fixture'`) can authorise only the reserved issuer `urn:aegis:fixture`, a subject registered in
  `aegis_authority.fixture_principals` for that tenant, the `aegis_app` login, and the `case_read` or `case_write` purposes. The verifier enforces
  each of these.
- An application key cannot authorise the fixture issuer.
- A fixture identity still needs an administrator-provisioned membership. The registry alone grants nothing.
- The CLI runs as `aegis_app` with signed fixture authority. The raw fixture helper is restricted to the `aegis_fixture` role, which remains an
  open F2 item and is not granted to any application login.

## Replaced policies

- `aegis_app`: memberships (self only), tenants, support cases (read, insert, update), audit reads, documents, document chunks, case reviews
  (read and insert). Case audit and case review attribution triggers take their values from the verified grant.
- `aegis_gateway`: membership enumeration removed (policy dropped, SELECT revoked). Executions (read, insert, cancel), investigation requests
  (read, insert), investigation results (read, through the gateway's own executions) and execution events (insert, for its own executions) are
  bound to the verified principal and tenant.

## Not replaced in this milestone (B1.5 remainder, insecure under T1 until cut over)

These policies still read `aegis.tenant_id` (and some `aegis.access_mode`) and are NOT closed by migration 028. The list below is derived from
the migration sources; the CI catalogue run must confirm it against `pg_policies` before this list is relied on.

- `aegis_app`: `workflow_executions` (read, insert, update), `workflow_checkpoints` (read, insert), `tool_approvals` (read, insert, update),
  `chunk_embeddings` (read, insert), `rate_limit_buckets` (`rate_limit_buckets_tenant` has no `TO`, so it applies to every role).
- Orchestrator, triage, retrieval, reviewer and operator policies on `agent_*`, `agent_outbox*`, `agent_inbox`, `investigation_candidates`, and
  the operator and participant policies that use the tenant setting.
- Ingestion (`aegis_ingest`) policies on `documents` and `document_chunks`.
- Fixture role (`aegis_fixture`) policies, unchanged (F2).

The tenant-only workflow runner (`apps/api/src/workflow/workflow-routes.ts`, `tenantRunner`) still sets `aegis.tenant_id` and depends on these
policies. It is part of B1.5.

## Revocation and expiry semantics (corrected in B1.4 remediation)

The application uses REPEATABLE READ for authenticated reads (`withAuthenticatedTransaction`). The gateway and its cancellation ordering use
READ COMMITTED (`withBoundTransaction`). The boundaries differ, and each is stated and tested separately:

| Boundary | Behaviour | Evidence |
|---|---|---|
| Membership removed, subsequent statement, READ COMMITTED | The next statement of an open transaction is refused (no grant). | `authority-corrections` (READ COMMITTED revocation); `bound-authority` |
| Membership removed, existing REPEATABLE READ transaction | That transaction keeps the grant it saw at its snapshot. It is NOT immediately revoked. | `authority-corrections` (REPEATABLE READ snapshot) |
| New transaction after the removal | No grant. | `authority-corrections` (REPEATABLE READ snapshot, second transaction) |
| Assertion expiry | Measured by database time (`clock_timestamp()`), at most 300 seconds from issue. A statement after expiry is refused. | `authority-corrections` (`pg_sleep` past the lifetime) |
| Key expiry (`not_after` in the past) | The next verification of that key in any transaction is refused. | `authority-corrections` (READ COMMITTED key revocation) |
| Key rotation | A new `key_id` is added. Old assertions expire by their own lifetime. | design only; not tested in this milestone |
| Role change (operator to reader) | Read as membership; a reader cannot obtain a write grant. A change inside an existing REPEATABLE READ transaction is not seen until it ends. | same as membership removal |

Not claimed: immediate revocation of a REPEATABLE READ transaction that has already taken its snapshot, and immediate revocation of an
in-flight statement. A transaction that must observe revocation at once has to use READ COMMITTED, or end and begin again.

## Verification status

- Typecheck, lint and the API unit suite pass locally for the commit that adds migration 028 (122 files, 1,186 tests).
- The PostgreSQL integration suite (verifier, catalogue, F3 regression, bound-authority acceptance, gateway, Phase A) has NOT run locally. It is
  verified only by exact-head CI, and the result is recorded in the PR description.
- The effective catalogue after migration 028 is captured by `authority-catalogue.integration.test.ts` in CI. That run is the evidence for the
  policy map above. No catalogue numbers are claimed here.
