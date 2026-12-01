# F3 Phase B1.5: application workflow, approval and rate-limit authority (enforcement record)

Status: **B1.5 technical PASS for the scope below**, on qualified implementation `cadec797d98d1d70af4e5ef5363aa262c9ee11b7`.
F3 remains **open**: B1.6 (adversarial qualification) is not complete, and the residual authority paths in section 6 are not closed by B1.5.
This is a technical qualification from CI evidence and self-review. It is not an independent human security approval, and it is not a
production-readiness claim.

## 1. Qualified evidence

- Implementation SHA: `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (branch `security-authority-b1`).
- CI run `46359804680`, job `141652170755`, conclusion **success**. Stages: lint, typecheck, automated tests, mocked browser workflows,
  PostgreSQL preparation and integration tests, build (`✓ built in`), Auth0 Terraform validation (`Success! The configuration is valid.`),
  coverage thresholds met.
- Tests: API unit 122 files, 1,187 passed. Web unit 6 files, 75 passed. PostgreSQL integration: 38 files passed, 9 skipped (47 files),
  541 tests passed, 11 skipped (552 total).
- Coverage (API, from the CI log): 61.43% statements, 65.24% branches, 61.82% functions, 63.34% lines. Thresholds unchanged.
- The skips are the original eleven environment-gated tests (section 5). None is an authority test.

## 2. Migrations (additive; 001–033 unchanged)

- 033: six application purposes (`workflow_start`, `workflow_read`, `workflow_drive`, `workflow_requeue`, `approval_decide`, `rate_limit_take`),
  bound to `aegis_app`; policies that replace tenant-setting authority on workflow executions, checkpoints, tool approvals and rate-limit buckets;
  owner-controlled rate-limit configuration and registered buckets.
- 034: creation as one definer operation; owner-only lease capability; approval operations as definer functions; checkpoints written by an
  AFTER UPDATE trigger in the same statement; removal of direct application writes to approvals and checkpoints.
- 035: approval operations require the current attempt's capability; cancellation withdraws side-effect authority; takeover by claim capability
  (same or different owner label); non-state fields change only with their owning transition; derived recovery budget; claim lease 100 ms–300 s.
- 036: a claimed attempt (pending, retry_wait or running) may request and wait for an approval and consume it as the capability holder.

Explicit upgrades in CI: from 027, 028, 029, 030, 031, 032, 033, 034 and 035 to the head (036), plus fresh installation. Each upgrade keeps
the historical case, audit, membership and execution evidence, and verifies the runtime role after upgrade.

## 3. Purpose matrix (application login `aegis_app` only)

| Purpose | Scope | Role | Authorises |
|---|---|---|---|
| `workflow_start` | read | reader or operator | creation of one pending execution, attributed to the verified starter (idempotent; a key held by another principal is a non-disclosing conflict) |
| `workflow_read` | read | any member | tenant-wide status, checkpoints and dead-letter listing (intended visibility) |
| `workflow_drive` | read | any member | claim, transitions, cancellation request, approval request and consumption, for the starter's own executions only |
| `workflow_requeue` | write | operator | bounded recovery of a failed execution whose starter is still a member; never reassigns ownership |
| `approval_decide` | write | operator | approve or reject a pending approval; never the requester; returns false when refused |
| `rate_limit_take` | read | any member | one token from a registered bucket of the bound tenant |

`workflow_bookkeeping` remains reserved for `aegis_orchestrator`. Fixture identities cannot use any of the six. The verifier refuses them through any other login.

## 4. Guarantees

Runtime-qualified by the CI run above (exercised through the runtime login, with independent stored-state checks):
- Raw tenant settings grant nothing on the changed tables; a raw setting cannot consume an approval or take a token.
- Ownership: only the starter drives, cancels or requests approvals for its executions; a same-subject identity under another issuer is a different principal.
- Idempotency: the same key returns the same execution to the starter; another principal gets a conflict with no execution identifier.
- Lease: a concurrent claim has one winner; a guessed owner label, a substituted setting, a stale holder and a rolled-back claim are refused;
  an expired lease is taken over with either a different or the same owner label, and the previous capability then has no authority.
- Non-state fields: attempts, retry schedule, error classification, approval grant, lease expiry and cancellation metadata cannot be changed
  directly without their owning transition; cancellation reason and requester are recorded once.
- Approval: a consumption without the live capability, with a stale or foreign capability, or after a cancellation request is refused; the
  live capability consumes exactly once; an approval cannot be reused across executions with the same tool and digest; a consumption cannot
  rewrite the recorded decision metadata (database trigger, applied to superuser statements too).
- Recovery: a non-exhausted failed execution keeps its budget; an exhausted one gains exactly one attempt, within the cap of ten; attempts are
  never reset; a reader, a cancelled execution, a running one and a historical unowned failed row are refused and left unchanged.
- Rate limit: the application login has no table privilege on buckets or policy; an unregistered bucket is refused; concurrent takes spend
  exactly the configured capacity; a limiter call without a verified identity fails closed.

Source-confirmed only: the exact definer-function grant list and the absence of PUBLIC execution on the B1.5 operations, as asserted by the
upgrade test's head-privilege check and the runtime verifier.

## 5. The eleven environment-gated skips (unchanged from B1.4)

- Nine RAG live-model test files (`AEGIS_LIVE_OLLAMA=1`): abstention-vector-evaluation, retrieval-set-v2-rank-check, retrieval-set-v3-rank-check,
  retrieval-rerank, floor-calibration, floor-calibration-v4, generator-evaluation, ollama-generator, answer-routes.live.
- One documents live test within `documents.integration.test.ts` (`AEGIS_LIVE_OLLAMA=1`).
- One messaging restart test within `messaging-multiprocess.integration.test.ts` (`P5_TEST_CONTAINER` unset).

## 6. Residual limitations (not closed by B1.5)

- The orchestrator and agent tables, their raw-setting writers (`orchestration/persistence/execution-store.ts` through `TenantRunner`,
  `orchestration/messaging/context.ts`, `persistence/testing/worker-child.ts`), the outbox and inbox, and `auth/transaction.ts` remain outside
  B1.5. They are findings for B1.6 or a later step.
- `aegis_ingest` (F7), `aegis_fixture` (F2) and the participant roles (F4) remain open and unaccepted. T2 remains open.
- Approval consumption is a database authorisation of one approval for one live attempt. It does not make an external side effect
  exactly-once: a crash between consumption and the external call is not closed by this milestone.
- The attempt capability is held in memory by the store that claimed it. A process restart loses it and the attempt must be re-claimed.
- Recovery is bounded by the attempt cap of ten. Each recovery is an operator action; there is no delegated recovery authority, so an
  execution whose starter has left the tenant stays failed until an administrator acts outside this API.
- Rate-limit capacity 60 and refill 20 per second are provisional and not production-calibrated.
- Web coverage was not re-extracted from this run's log for this record; the web unit stage passed.

## 7. Catalogue (from CI `AEGIS_CATALOGUE_ROW` rows, run 46359804680)

Applied migrations 36; roles 11; schemas 4; tables 32; policies 92; functions 76; triggers 28; extensions 3 (pgcrypto in `aegis_crypto`).
The explicit ACL entries and effective-privilege evidence are those asserted by the migration-upgrade head-privilege checks; this is not a
full effective-privilege analysis of every object.

## 8. Not claimed

No production readiness, no independent human approval, no live model quality, no constant-time MAC comparison, and no exactly-once external
side effect. F2, F4, F7 and T2 remain open and unaccepted.

## 9. Later status (B1.6, not closed)

The B1.5 technical PASS above stands for its stated scope on `cadec797`. It is not changed by B1.6. Migration 037 (B1.6) revokes the
API login's sequence `USAGE` on the three agent event identity sequences; its table revokes restate migration 018. Current B1.6 status and
open items are in `docs/F3-B1-6-QUALIFICATION.md`, with exact-head evidence at `7a06b3e` (run 46659572378, success; see the current-head section of that record).
