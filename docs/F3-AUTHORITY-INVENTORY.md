# F3 authority inventory (Phase B1, step 2, evidence-first)

> **Superseded in part by B1.4 (migration 028).** The statements about `aegis_app` and `aegis_gateway` below describe the state at migration
> 026. Migration 028 replaces the authority predicates for the named tables with `aegis_authority.bound_grant`, and removes the gateway's
> membership enumeration. Migrations 029 and 030 correct and extend that state (fixture grants, record reads, gateway events written by the
> database). The remaining raw-setting paths are listed in `docs/F3-B1-4-ENFORCEMENT.md` section 8. Its Class A wording is corrected
> by the runtime evidence cited there: the nested membership policy made the case, tenant and audit predicates principal-bound only through a
> caller-controlled session value, so they were forgeable (B2), not safely principal-bound.

> **B1.4 closure (qualified implementation `04d72bbb56e5dbba59cf190a0ad9a0f171270239`).** Technical PASS for B1.4 is recorded in section
> "B1.4 closure and post-032 status" at the end of this document. The historical statements below are preserved as the pre-B1.4 record;
> the current effective state is in that section and in `docs/F3-B1-4-ENFORCEMENT.md`. F3 remains **open** until B1.5 and B1.6.

Status: **static inventory from the migration sources at `0cb778a`**. It is not a live catalogue dump. No PostgreSQL was reachable locally,
so it does not establish what the database holds. The CI baseline (`apps/api/src/security/f3-baseline.integration.test.ts`) and a catalogue
dump in a later step are the runtime evidence. Read this as a map of where to look, plus one confirmed finding.

Method: every `CREATE POLICY` and `ALTER POLICY` statement in `apps/api/db/migrations/001`–`026` was parsed. The 80 statements that read
`aegis.access_mode`, `aegis.principal_issuer`, `aegis.principal_subject` or `aegis.tenant_id` are listed. Later `ALTER`s on a policy are
included in file order, so the list reflects the statements in order, not necessarily the final `USING` text of each policy. Confirm any
single policy against `pg_policies` before relying on it.

## Trust classes of the predicates

| Class | Predicate basis | Meaning under T1 |
|---|---|---|
| A. Tenant existence | `tenant_id = aegis.tenant_id` AND `access_mode = 'authenticated'` AND `EXISTS (membership in that tenant)` | Appears tenant-only, but the `memberships` subquery is filtered by its own policy to the session principal, so it is **effectively principal-bound** (runtime-confirmed, run 46130642730). No class in this inventory is tenant-only. |
| B. Principal-bound | membership join on `issuer`/`subject` taken from `aegis.principal_*` | Bound to a session value, which is caller-controlled. Forgeable under T1. |
| C. Tenant only | `tenant_id = aegis.tenant_id` with no membership at all | Caller-controlled tenant with no authority check. |
| D. Mode gate | `access_mode` alone selects the branch | Caller-controlled. |
| E. Workload roles | policies `TO` a workload role, using `aegis.tenant_id` | The login identifies the workload; the tenant is a session value. |

## aegis_app (application runtime login), effective after migration 020

| Table | Policy | Class | Settings read |
|---|---|---|---|
| `aegis.support_cases` | `case_scope` (020) | B (via nested `memberships` policy) | access_mode, tenant_id |
| `aegis.tenants` | `tenant_scope` (020) | B (via nested `memberships` policy) | access_mode, tenant_id |
| `aegis.audit_events` | `audit_scope` (020) | B (via nested `memberships` policy) | access_mode, tenant_id |
| `aegis.memberships` | `principal_memberships` (002) | B | access_mode, principal_issuer, principal_subject |
| `aegis.documents` | `document_membership_read` (003) | B | access_mode, principal, tenant_id |
| `aegis.document_chunks` | `document_chunk_membership_read` (003) | B | access_mode, principal, tenant_id |
| `aegis.case_reviews` | `case_review_read`, `case_review_operator_write` (006) | B | access_mode, principal, tenant_id |
| `aegis.tool_approvals` | `tool_approval_tenant_read/insert/update` (007) | C | tenant_id |
| `aegis.workflow_executions`, `aegis.workflow_checkpoints` | `workflow_*_tenant_*` (008) | C | tenant_id |
| `aegis.chunk_embeddings` | `chunk_embedding_tenant_read/insert` (009) | C | tenant_id |
| `aegis.rate_limit_buckets` | `rate_limit_buckets_tenant` (013) | C (no TO clause: all roles) | tenant_id |

**Correction (runtime evidence, run 46130642730).** An earlier reading of this inventory concluded that `support_cases`, `tenants` and
`audit_events` were tenant-only. That was **wrong**. Their `EXISTS (SELECT 1 FROM aegis.memberships ...)` subquery is itself subject to the
row-level policy `principal_memberships` (migration 002), which shows only rows matching the session principal. So those predicates are
principal-bound through the nested policy. Baseline B1 (tenant change only), B4 (mode and tenant, no principal) and B5 (attacker with no
membership) each returned no case. The fixture-boundary control was valid.

The confirmed exposure is **principal forgery** (B2): a session that sets the principal of a real member reads that member's tenant. The
member's subject is needed, and the gateway can enumerate it (B3). Lesson for the review: a predicate that reads a table is only as strong as
that table's own policy, and only runtime evidence shows the effective result.

## aegis_gateway (investigation gateway login)

| Table | Policy | Class | Notes |
|---|---|---|---|
| `aegis.memberships` | `membership_gateway_read` (018) | **unconditional** `USING (true)` | Every membership row, every tenant. Baseline B3. |
| `aegis.investigation_requests` | `investigation_request_tenant_read`, `..._gateway_insert` (018) | E | tenant_id session value |
| `aegis.investigation_results` | `investigation_result_tenant_read` (018) | E | tenant_id session value |
| `aegis.agent_executions` | `agent_execution_gateway_cancel` (018), column grant on `cancel_requested`, `cancel_reason`, `version`, `updated_at` | E | the gateway may set the cancellation flag only |

Gateway access to the execution row is tenant-scoped by a session value. The principal check that makes the gateway safe is an
application-side `principal_ref` comparison (`src/investigation/gateway.ts`), not a database predicate.

## aegis_fixture, aegis_ingest, aegis_operator, participant roles

- `aegis_fixture` (020): `fixture_*_scope` policies, class D (`access_mode = 'fixture'`). Development persistence only. It must not be an
  alternative route to authenticated customer data. Under T1 the mode is caller-controlled, so the role itself must be what is protected,
  not the mode value.
- `aegis_ingest` (004): `document_catalog_ingest_*` and `document_chunk_catalog_ingest_*`, class D (`access_mode = 'catalog_ingestion'`). This
  is open finding F7. The login sets its own mode.
- `aegis_operator` (018): outbox requeue, read and purge, and message events, all on `tenant_id` (class E).
- Participants (`aegis_orchestrator`, `aegis_triage`, `aegis_retrieval`, `aegis_reviewer`): agent, grant and inbox policies on `tenant_id`
  (classes E), plus `document_retrieval_participant` (018) for `aegis_retrieval`. This is open finding F4 and section 5 item 1 of the
  boundaries document: the tenant is application-trusted.

## Other settings that gate behaviour

- `aegis.tenant_id` is read by every class A, C and E predicate. Workflow tenant runners (`src/workflow/workflow-routes.ts`, `tenantRunner`)
  set `aegis.tenant_id` **without** setting `access_mode` or a principal. Which login those routes use, and what they can reach, is an open
  inspection item for step 10 of Phase B1.
- Triggers that read session values: `aegis.principal_*` and `aegis.access_mode` in migration 006 (case review audit trigger) take the
  actor from the session. Those values are caller-controlled, so the audit actor is forgeable under T1.

## Items inspected, not yet mapped

- Exact effective `USING` text after every `ALTER POLICY` (requires `pg_policies` dump).
- Other tables created after migration 026 (none at this commit).
- Rate-limit enforcement (`rate_limit_buckets`) as a separate authority path.
- Durable workflow checkpoints as a privileged write path (`workflow_checkpoints`, class C).

## B1.4 closure and post-032 status

### Qualification evidence (reported by the independent verifier; CI log parsed)

- Qualified implementation SHA: `04d72bbb56e5dbba59cf190a0ad9a0f171270239`.
- CI run `46339295649`, job `141586875025`, conclusion SUCCESS. All substantive stages passed: infrastructure, API unit, web unit, PostgreSQL,
  build, whitespace (`git diff --check`) and Auth0 Terraform validation.
- Executed tests: infrastructure 258 passed; API unit 122 files and 1,186 passed; web unit six files and 75 passed; PostgreSQL 37 files passed
  and nine files skipped; PostgreSQL tests 471 passed, zero failed, 11 skipped. Total executed: 1,990 passed.
- Focused suites: authority corrections 47/47; cryptographic verifier 37/37; bound authority 25/25; F3 denial regressions 11/11; fixture
  boundary 8/8; Phase A cancellation regressions 60/60; storage integration 26/26; migration compatibility and privileges 7/7.
- Coverage (thresholds unchanged): API 61.45% statements, 65.43% branches, 61.94% functions, 63.34% lines. Web 70.41% statements, 65.60%
  branches, 69.23% functions, 80.63% lines.
- The last commit before qualification (`04d72bb`) changed only `migration-upgrade.integration.test.ts`. Migrations 001–032 are unchanged.

### The 11 environment-gated skips, accounted for

| Gate | Test | Count |
|---|---|---|
| `AEGIS_LIVE_OLLAMA=1` not set | `rag/abstention-vector-evaluation`, `rag/retrieval-set-v2-rank-check`, `rag/retrieval-set-v3-rank-check`, `rag/retrieval-rerank`, `rag/floor-calibration`, `rag/floor-calibration-v4`, `rag/generator-evaluation`, `rag/ollama-generator`, `rag/answer-routes.live` (one test each) | 9 |
| `AEGIS_LIVE_OLLAMA=1` not set | `documents.integration.test.ts`: "embeds the corpus with the local model and measures each approach" | 1 |
| `P5_TEST_CONTAINER` not set | `orchestration/messaging/messaging-multiprocess`: database restart test (`it.skip`) | 1 |
| | **Total** | **11** |

None of these 11 tests is a B1.4 authority test. The live tests need a local model and are development evidence only; they do not establish
live RAG quality. The container test needs a restartable Docker container and is not run in CI.

### Effective catalogue after migration 032 (independently parsed from the CI log)

- 32 applied migrations; 11 roles; 29 tables; 85 policies; 24 triggers; 65 functions; pgcrypto 1.3 installed in `aegis_crypto`.
- Explicit ACL entries: 355 table grant entries, 208 column grant entries, 39 function EXECUTE grant entries.

Explicit ACL entries (`aclexplode`) are **not** effective privileges. Effective access also depends on owner privileges, PUBLIC grants and
default ACLs. The qualified effective-privilege claims are limited to what the CI tests check directly: the runtime role cannot insert or
update `chunk_embeddings` directly, cannot execute `embeddable_chunk`, cannot take the owner role, and `store_chunk_embedding` is not granted
to PUBLIC; `decode_fields` has no PUBLIC execution (027, reinforced by 031). A full effective-privilege analysis of every object is not claimed.

### Post-B1.4 status of the authority paths

| Path | Status after B1.4 | Owner |
|---|---|---|
| Embedding read and write (`chunk_embeddings`, `store_chunk_embedding`) | Qualified. Reads need `record_read` from `case_read`; direct runtime writes denied; `store_chunk_embedding` is the only write route. | B1.4 (migrations 028–032) |
| Case, review, membership and document reads | Qualified under `case_read` and `record_read`. | B1.4 |
| Gateway investigation requests, executions and events | Qualified; events produced by database triggers. | B1.4 (030) |
| Workflow executions and checkpoints (`workflow_*` policies, migration 008) | Tenant GUC only; open. Multi-transaction `tenantRunner` in `workflow-routes.ts` sets only the tenant setting. | B1.5 |
| Tool approvals (`tool_approvals`, migration 007) | Tenant GUC only; open. | B1.5 |
| Rate-limit buckets (`rate_limit_buckets`, migration 013) | Policy has no `TO` clause and applies to PUBLIC; tenant GUC only; open. | B1.5 |
| Raw tenant-setting writers in application code (`auth/transaction.ts`, `orchestration/messaging/context.ts`) | Open; to be inventoried and removed or bound in B1.5. | B1.5 |
| Orchestrator, triage, retrieval, reviewer and operator policies on agent tables | Open (F4). | Later step |
| Ingestion login (`aegis_ingest`) | Open (F7). | Later step |
| Fixture role (`aegis_fixture`) | Open (F2). | Later step |

## B1.5 qualification pointer

Application workflow, approval and rate-limit authority is qualified on `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (CI run 46359804680,
job 141652170755, success). The purpose matrix, the migration history 033–036, the residual limitations and the catalogue are in
`docs/F3-B1-5-ENFORCEMENT.md`. The `workflow_*`, `tool_approvals` and `rate_limit_buckets` rows of "Post-B1.4 status" are superseded by that
record. The orchestrator, ingestion and fixture rows stay open.

## B1.6 status pointer (in progress)

B1.6 is not closed. Its latest exact-head implementation evidence is `52be382cb3f82e641f22e9cc37c9182ca17996de` (CI run 46467543770,
success): PostgreSQL 617 passed and 11 skipped; adversarial file 76 tests. Migration 037 revokes the API login's `USAGE` on three agent event
identity sequences; its table revokes restate migration 018, which had already removed those table privileges. The six `SECURITY DEFINER`
search-path exceptions and the reasons for retaining them are in `docs/F3-B1-6-QUALIFICATION.md`. The authority rows above that concern
orchestrator, ingestion and fixture policies remain open. Nothing in this section is a technical PASS for F3.
