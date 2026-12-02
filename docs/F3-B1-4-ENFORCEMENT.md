# F3 verified authority enforcement (Phase B1.4): effective state, tested guarantees and limits

Status: **B1.4 technical PASS** for qualified implementation `04d72bbb56e5dbba59cf190a0ad9a0f171270239` (CI run `46339295649`, SUCCESS; see
section 11). F3 is **not** remediated: B1.5 and B1.6 remain. Remaining work is listed in section 8.

Migrations: 001–027 are the frozen base. 028 introduced the enforcement, 029 corrected it, 030 moved gateway event writes into the database.
Each later migration is additive and was not written into an earlier one.

## 1. Mechanism

1. The application derives one assertion from a verified identity (token issuer, subject, scopes and expiry) and one approved purpose. It reads
   the transaction ID, backend PID and login from PostgreSQL, signs with a key from its environment, and stores the assertion in the
   transaction-local setting `aegis.assertion`. The signer refuses a purpose presented through the wrong workload login, and fails closed when
   its configuration is missing.
2. Protected policies call `aegis_authority.bound_grant(purpose)`. It re-verifies the assertion on every call (MAC, audience, transaction,
   backend, login, clock and expiry), reads actual membership, derives the principal reference in the database, and returns zero or one row.
3. Nothing is cached in a session setting or a table. The grant is recomputed per statement.
4. Raw settings (`aegis.access_mode`, `aegis.principal_*`, `aegis.tenant_id`) grant nothing in the policies replaced by 028–030.

## 2. Purposes, logins and grants (effective after 030)

| Assertion purpose | Login that may establish it | Scope required | Grants (`bound_grant` purpose) |
|---|---|---|---|
| `case_read` | `aegis_app` | `read:cases` | `case_read` (tenants, support cases, audit); `record_read` (documents, chunks, case reviews, memberships, embeddings) |
| `case_write` | `aegis_app` | `write:cases`, role `operator` | `case_write` (support case insert and update); `case_read` (read visibility of cases and audit only, for INSERT ... RETURNING) |
| `embedding_write` | `aegis_app` | `write:cases`, role `operator` | `embedding_write` (chunk embedding insert, only for a chunk of the same tenant) |
| `investigation_read`, `investigation_create`, `investigation_cancel` | `aegis_gateway` | `read:cases` | the gateway policies named in section 4 |
| `workflow_bookkeeping` | `aegis_orchestrator` | (not granted to any policy in B1.4) | none |

`record_read` is accepted only from `case_read` assertions. A write-scoped assertion therefore cannot read documents, chunks, embeddings, case
reviews or memberships. Fixture identities can never obtain `record_read`.

## 3. Fixture authority (development and CI only)

- A fixture key (`key_class = 'fixture'`) authorises only the reserved issuer `urn:aegis:fixture`, the `aegis_app` login, and the purposes
  `case_read` and `case_write`.
- A fixture key is bound to explicit grants in `aegis_authority.fixture_grants` (key, identity, tenant and purpose). A registered fixture identity
  is not usable through a key unless that exact grant exists. The fixture identity also needs an administrator-provisioned membership.
- The CI key is granted the case purposes for the NORTH and SOUTH synthetic tenants, and nothing else. An unassigned registered identity is refused.
- Fixture identities cannot record authenticated case reviews (030 policy condition), cannot read record data (030 `record_read` refusal), and cannot
  present embedding or gateway purposes.
- The CLI runs as `aegis_app` with signed fixture authority. The raw fixture helper is limited to the `aegis_fixture` role. That role
  remains an **open F2 item**, unchanged in B1.4, and no application or gateway login is a member of it.

## 4. Gateway events and execution state (migration 030, tested)

The gateway has **no INSERT privilege on `agent_execution_events`**. Gateway events are produced by database triggers on the actual state
transition, in the same statement and transaction:

| Event | Produced by | Exactly-once basis | Actor |
|---|---|---|---|
| `execution_created` (accepted, fencing 0) | `AFTER INSERT` on `agent_executions`, only when the session login is `aegis_gateway` | an execution row is inserted once; an idempotent resubmission inserts none | none (the row is attributed to the verified principal by `principal_ref`) |
| `cancel_requested` (accepted, reason `requested`) | `AFTER UPDATE OF cancel_requested`, only on the false-to-true transition | the transition happens once; a repeated request matches no row | `actor_instance` = the row's `principal_ref` |

Other gateway updates are constrained by `BEFORE UPDATE OF cancel_requested` (`gateway_cancel_guard`): the transition must be false to true,
the execution must be non-terminal, the reason must match `^[a-z_]{1,40}$`, `version` is advanced by the database, and `updated_at` is set by the
database. The gateway's column privilege is limited to `cancel_requested`, `cancel_reason`, `version` and `updated_at`.

The `exec_gateway_cancel` policy also requires a non-terminal execution. The orchestrator's events and the Phase A cancellation protocol (migrations
023–026) are unchanged; the orchestrator keeps its own policies and event insert path.

## 5. Investigation requests and executions (tested)

- `exec_gateway_insert` requires the verified principal and tenant, the initial state (`pending`, version 0, fencing 0, zero counters, no lease,
  no cancellation request, no cancel reason), `root_agent = 'orchestrator'`, `principal_scopes` exactly `case:read` and `document:read`, and
  the fixed limits (depth 2, delegations 3, steps 12, grant TTL 300 s, attempts 10).
- `req_gateway_insert` attaches a request only to an execution owned by the verified principal in the same tenant.

## 6. Chunk embeddings and records (tested)

- `chunk_embedding_bound_read`: tenant of a `record_read` grant.
- `chunk_embedding_bound_insert`: tenant of an `embedding_write` grant, and the chunk must belong to that tenant (`embeddable_chunk`, a definer
  helper that returns a boolean only).
- Documents, chunks, case reviews and memberships: `record_read` grants only.

## 7. Revocation and expiry: exactly what is and is not claimed

These statements apply to the isolation level named. The application uses REPEATABLE READ for authenticated reads (`withAuthenticatedTransaction`).
The gateway and its cancellation ordering use READ COMMITTED (`withBoundTransaction`).

| Boundary | Behaviour | Status |
|---|---|---|
| Membership removed by another transaction, **next statement of an open READ COMMITTED transaction** | Refused: the grant is recomputed. | Tested (`authority-corrections`, `bound-authority`). |
| Membership removed after the snapshot of an **open REPEATABLE READ transaction** | That transaction keeps its snapshot's grant. It is **not** revoked immediately. | Tested (`authority-corrections`, snapshot test). |
| A new transaction after the removal | No grant. | Tested. |
| Assertion expiry (database time, at most 300 s from issue) | A statement after the expiry is refused, in READ COMMITTED. | Tested with `pg_sleep` past the lifetime. |
| Key expiry by schedule (`not_after` in the past) | Refused at the next verification. | Tested for an administrative `not_after` change in READ COMMITTED. |
| Administrative key-record change after a REPEATABLE READ snapshot | Not claimed. The snapshot continues to see the earlier key record. | Not tested; not claimed. |
| Key rotation | Add a new `key_id`; old assertions expire by their own lifetime. | Design only; not tested. |
| Role change | Read as membership. A change inside an open REPEATABLE READ transaction is not seen until it ends. | Same as membership. |

No claim of immediate revocation for an already-established REPEATABLE READ snapshot is made.

## 8. Remaining authority paths (B1.5, not closed by B1.4)

These paths still depend on `aegis.tenant_id` or another raw setting, or run multiple transactions without a single bound authority:

- Workflow executions, workflow checkpoints, tool approvals, and `rate_limit_buckets` (`rate_limit_buckets_tenant` has no `TO` clause and applies
  to every role).
- The orchestrator, triage, retrieval, reviewer and operator policies on `agent_*` tables, `agent_outbox*`, `agent_inbox` and
  `investigation_candidates`.
- The ingestion login (`aegis_ingest`) policies on `documents` and `document_chunks`.
- The multi-transaction workflow runner (`apps/api/src/workflow/workflow-routes.ts`, `tenantRunner`), which sets the tenant setting and does not
  bind authority per transaction.
- The `aegis_fixture` role policies (F2, open).

The list above is derived from migration source. The effective catalogue from CI (section 9) is the evidence to confirm it.

## 9. Evidence and catalogue

- The pre-cutover catalogue (run 46251092556, job 141309262978) is the frozen baseline. Its counts were reported as verified; the JSON body was not
  present in the job log, so the per-row capture format was introduced.
- Later catalogues (post-028, post-029, post-030) are captured by `authority-catalogue.integration.test.ts` in CI. They are not mislabelled as the
  frozen pre-cutover catalogue.
- Explicit ACL entries (`aclexplode`) are not the same as effective privileges. The catalogue records explicit entries; the effective analysis
  additionally accounts for owner privileges, PUBLIC execution and default ACLs. No effective-privilege claim beyond the recorded catalogue is made.
- Runtime-confirmed exposure (B2, B3 before and after) is recorded in `security/f3-baseline.integration.test.ts` and CI. Static source findings
  are labelled as such in the inventory.
- Correction (decoder provenance): migration 027 does revoke PUBLIC execution on `aegis_authority.decode_fields(bytea)` (`REVOKE ALL ... FROM PUBLIC`,
  line 201). An earlier report stated that 027 left it executable; that statement is wrong. Migration 031 repeats the revocation as defence in
  depth and grants EXECUTE to the owner only. The C19 comment in migration 031 incorrectly describes 027 as not revoking it. That comment cannot be
  corrected in place because the runner refuses a modified applied migration (checksum), so this document is the authoritative correction.
- Migration 032 (least privilege) revokes the application login's EXECUTE on `aegis_authority.embeddable_chunk(uuid, uuid)`. The production
  embedding path calls only `store_chunk_embedding`, which runs as the owner and calls the gate internally.

## 10. Design-only or not yet qualified

- Full effective-privilege analysis of PUBLIC and owner grants on every object (the catalogue records explicit entries).
- Key rotation procedure, end to end.
- Migration fresh and upgrade paths beyond the counts and version assertions already in the suites, unless CI confirms them.
- Constant-time behaviour of the MAC comparison: not claimed (see `docs/F3-CRYPTOGRAPHIC-COMPARISON.md`).

## 11. B1.4 qualification (closure)

**Result: B1.4 technical PASS** for the qualified implementation `04d72bbb56e5dbba59cf190a0ad9a0f171270239`, CI run `46339295649`, job
`141586875025`, conclusion SUCCESS. This is a technical qualification from the CI evidence above. It is not an independent human security
approval, and it does not close F3: B1.5 and B1.6 remain.

The historical vulnerability reproductions (B2 principal forgery, B3 gateway membership enumeration, and the pre-cutover baseline) are preserved in
`security/f3-baseline.integration.test.ts` and in the pre-cutover catalogue. They are the **historical reproduction** of the exposure. The corrected
denial evidence is the B1.4 suite listed below. The two are reported separately and must not be read as one another.

### 11.1 Scope of the qualification

- Migration upgrades: five historical upgrades from baselines 027 to 031 reach migration 032 with the runtime-role verifier passing after upgrade
  and case provenance preserved (fixture role at 027; signed `case_write` from 028 onward).
- Fresh installation: the latest migration (032) on an empty database. The authority signer is refused when missing (`authority signer
  unavailable`). With a deliberately configured signer, the database refuses the bound grant with `42501` when the database key or
  configuration is missing. After provisioning, the grant returns `reader` and the case is readable. Each removed row is restored.
- Missing key or configuration: distinct refusals for a missing signer, missing database key and missing configuration. A missing signer
  is refused before any database call.
- Effective privileges: the runtime role cannot insert or update `chunk_embeddings` directly, cannot execute `embeddable_chunk`, cannot
  take the owner role, and `store_chunk_embedding` is not granted to PUBLIC. Explicit ACL entries and effective privileges are distinguished
  as described in `docs/F3-AUTHORITY-INVENTORY.md`.
- Fixture restrictions: a fixture key authorises only the reserved issuer, the `aegis_app` login, and `case_read` / `case_write`, and only
  through an explicit `fixture_grants` row. Fixture identities cannot record authenticated case reviews, read record data, or use embedding
  or gateway purposes.
- Embedding authority: reads need `record_read` derived from `case_read`; direct runtime writes are denied; `store_chunk_embedding` is the
  only write route. Migration 032 removes the application login's EXECUTE on `embeddable_chunk`. The production write path is
  `storeChunkEmbeddings` in `apps/api/src/retrieval/vector-retrieval.ts`. The test helper `storeEmbeddingsAsOperator` in
  `apps/api/src/retrieval/embedding-test-authority.ts` calls the same operation under a signed `embedding_write` assertion on the runtime
  login, and it is test-only.
- Gateway event integrity: gateway events are written by database triggers (030), not by gateway INSERT privilege.
- Cancellation metadata boundary: the gateway may set the cancellation flag and reason only through the guarded update (`gateway_cancel_guard`).
  Phase A cancellation regressions pass 60/60.

### 11.2 Environment-gated skips

Eleven tests were skipped in CI, each accounted for in `docs/F3-AUTHORITY-INVENTORY.md` ("The 11 environment-gated skips"): nine RAG live tests
and one documents live test gated by `AEGIS_LIVE_OLLAMA=1`, and one messaging restart test gated by `P5_TEST_CONTAINER`. None is an authority
test.

### 11.3 Corrections recorded during qualification

- Migration 027 does revoke PUBLIC EXECUTE on `decode_fields` (section 9). The C19 comment in migration 031 is wrong and cannot be changed in
  place (checksum).
- The pre-qualification CI runs that failed (for example run 46257980318, with the runtime-role verifier still requiring the column INSERT
  removed by 031) are historical; the verifier was corrected in `9d4bb2c`.

### 11.4 Not claimed

- B1.5 authority (workflow executions and checkpoints, tool approvals, rate-limit buckets, raw tenant-setting writers) remains open. See the
  inventory section "Post-B1.4 status of the authority paths".
- F2 (fixture role), F4 (agent-table participant roles), F7 (ingestion login) and T2 remain open and unaccepted.
- No production readiness is claimed, and no live model quality is claimed.
- Constant-time MAC comparison is not claimed.
