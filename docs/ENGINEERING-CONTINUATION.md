# Engineering continuation record

Concise state for recovering the work after compaction or a new session. No secrets, keys or capability values are recorded here.

## Current milestone
B1.6 adversarial F3 qualification (in progress). F3 is not technically closed.

## SHAs
- Qualified B1.5 implementation: `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (CI run 46359804680, job 141652170755, success).
- B1.5 documentation: `f603208ed273641d149340836765419a1df5ddfa` (CI run 46360436880, success).
- B1.6 slice 1: `1518ead9b85b24d79f898c79340c920186e41024`. CI run 46372383429 failed (5 probe defects, no production defect).
- B1.6 slice 1 correction: `7ff29353d3858a8e4f8255453c5946d2b30c961b`. CI run 46378604392 in progress at time of writing.

## Latest CI
- 46372383429 (1518ead): failure in PostgreSQL integration. 565 passed, 11 skipped, 5 failed, all in the new B1.6 file. Root causes:
  1. Aggregate `count(*)` probes always return one row, so a row-count classifier reported "allowed" for invisible rows.
  2. The expired-assertion probe could not construct an already-expired token (the signer refuses it). Corrected to a token that expires on the database clock.
  3. Checkpoint and approval INSERT probes used column names that do not exist.

## Active tasks
- Verify CI for 7ff2935 and fix any remaining probe defects.
- Complete remaining probes: membership role downgrade, same-tenant unauthorised principal, capability lifecycle (takeover, release, stale, restart), attempt-transition matrix, race matrix with barriers.
- Effective privilege matrix from the catalogue, with runtime checks.
- Migrated-test diff audit.
- Security review by a fresh reviewer (`aegis-security-reviewer`), not self-approval.

## Raw tenant-setting policies (corrected)
- Retired: migrations 029 to 031 replaced the `chunk_embeddings` raw policies with bound-grant policies. An earlier reading wrongly listed them as open. The inventory test now asserts they do not reappear.
- Removed in `a655d42`: `auth/transaction.ts` no longer writes `aegis.tenant_id`. No authenticated route reads the agent, outbox or inbox tables, so no legitimate authenticated path depended on the setting. CI must confirm this.
- Corrected again: the agent and messaging raw policies from 016 and 017 were re-targeted by `ALTER POLICY ... TO` in migrations 018, 021, 022 and 028 to orchestrator, operator and gateway-free workload roles. No raw-setting policy applies to `aegis_app`, `aegis_gateway` or PUBLIC after 028 to 031. The earlier "open bypass" claim was wrong and is withdrawn. Direct grants on agent tables to `aegis_app` remain, but with no policy the row-level default is deny. Verify in CI with the inventory test.
- Remaining raw-setting policies belong to distributed and fixture workloads (orchestrator, operator, retrieval, fixture from 020, and ingestion). They are F4, F2 and F7 scope. They are not closed by F3, and each needs a real replacement in its phase.

## Remaining acceptance criteria (B1.6)
- All B1.6 tests pass in exact-head CI, with the eleven environment-gated skips unchanged.
- B1.4, B1.5 and the 60 Phase A cancellation regressions pass.
- Fresh install and every upgrade baseline pass, including any new migration.
- Coverage thresholds unchanged. Production build, whitespace and Auth0 Terraform validation pass.
- No unresolved in-scope F3 bypass. The finding above is resolved or explicitly re-scoped by the owner.

## Known blockers
- No local PostgreSQL: Colima is stopped and must not be restarted. Integration tests run only in GitHub Actions.

## Owner approval boundaries
- No merge of PR #84. Frozen PRs #82 and #83 are not modified.
- No force-push, history rewrite or edits to earlier migrations (001–036 are preserved).
- No persistent credentials, deployment, live inference, or changes to aegis_local.

## Next executable action
Read the CI result for 7ff2935. Fix probe defects it shows. Then implement the bound-authority replacement for the embedding read and insert policies as migration 037, with a positive control on the retrieval path.
