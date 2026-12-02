# Engineering continuation record

Concise state for recovering the work after compaction or a new session. No secrets, keys or capability values are recorded here.

## Current milestone
B1.6 adversarial F3 qualification: **OPEN**. B1.6 and F3 are not closed. The technical criteria in the qualification record are demonstrated at the exact head below. F3 residual scope (deployed role attributes) is not demonstrated and cannot be closed from CI evidence. See [docs/F3-B1-6-QUALIFICATION.md](F3-B1-6-QUALIFICATION.md) for the evidence table, the independent-review dispositions, the trigger walk, the race outcomes and the open list.

## SHAs (key)
- Qualified B1.5 implementation: `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (CI run 46359804680, job 141652170755, success).
- B1.5 documentation: `f603208ed273641d149340836765419a1df5ddfa` (CI run 46360436880, success).
- Exact PR head with passing CI for the implementation: `7a06b3ec656d7a1d45607dc35fcdd13f9f0d8bad` (CI run 46659572378, verify job 142685146170, success; PostgreSQL 625 passed, 11 skipped, 636 total; adversarial file 84 tests).
- Previous qualified head: `feb05e93f9d6cd2bf4e80e226e990625188a71a1` (CI run 46651187804, job 142655503665, success).
- PostgreSQL counts by head: `642f771` (run 46645909960, verify job 142636957084, owner-retrieved raw log) 626 passed, 11 skipped, 637 total; `58b4ca5` (run 46555367620) 623 passed, historical.
- Failed or superseded heads, not evidence: `1e03895` (run 46655451745, queued expired decision expected false; fixed in `7a06b3e`), `11b9442` (run 46648938009, statement timeout and lock-wait windows; fixed in `feb05e9`), `09a5ca2` (run 46648553498, superseded), `4f6f059` (broken intermediate commit, not rewritten), `c106850` (run 46466645694), `003731c` (run 46477354688), `36db4f4` (run 46479725445).

## Migrations
- 001 to 036: unchanged in the B1.6 work.
- `037_api_login_agent_event_privileges.sql`: additive; revokes the API login's `USAGE` on the three agent event identity sequences. Not edited after being pushed.

## Open items (B1.6)
1. Deployed role attributes are unobserved. CI establishes the CI roles only (`aegis_app` has no superuser or BYPASSRLS; `aegis_ci_admin` is superuser and BYPASSRLS and owns the aegis definers). This is F3 residual scope and cannot close on CI evidence.
2. Connection-replay backend (pid) check is not isolated (a structural limit: the same transaction id cannot exist on two backends).
3. Verifier branches share one refusal string, `authority assertion refused`.
4. Timing windows may limit slow runners (3 s lease and expiry windows; 5 s pool statement timeout). A failure is loud, not a false pass.

Done at `7a06b3e` (not open): direct calls to `bound_grant` and `verify_assertion`; exact SQLSTATE and message for the credential-matrix attacks; column guards for `next_attempt_at`, `last_error_class`, `cancel_requested` and `cancel_reason`; exact race outcomes; the trigger walk for the rate-limit, embedding, gateway and `record_case_change` paths; independent reviews of `feb05e9` (`af88fe2d`) and `feb05e9..7a06b3e` (`a76a1e1b`), with dispositions recorded.

## Decided, not remediated (B1.6)
- Five definer pins keep `pg_catalog, aegis` (or `pg_catalog, pg_temp`). The `aegis` entry is required by the startup invariant in `apps/api/src/orchestration/messaging/cancellation-authority.ts` (`PINNED_SEARCH_PATH`). Changing it is a coordinated code and invariant change.
- `aegis.record_case_change` keeps `pg_catalog` only; its body qualifies every user object.
- The runtime shadow-function probe was removed (`feb05e9`); the exact pin allowlist is the protection.

## Known blockers
- No local PostgreSQL: Colima is stopped and must not be restarted. Integration tests run only in GitHub Actions.

## Owner approval boundaries
- PR #84 stays a draft and is not merged. Frozen PRs #82 and #83 are not modified.
- No force-push, history rewrite, or edits to earlier migrations (001 to 036 are preserved; 037 is not edited after push).
- No persistent credentials, deployment, live inference, Daybreak, Phase D, or changes to Colima or aegis_local.
- No attribution trailers in commits.

## Next executable action
B1.6/F3 cannot be closed from repository or CI evidence under the stated restrictions: the deployed role attributes (residual scope) need a read-only catalogue query by an authorized operator against each deployed database, or a successful `verifyRuntimeRole` record from a deployed environment. Until that evidence exists, B1.6 and F3 stay open. F2, F4 and F7 are not started and depend on B1.6/F3 completion. The consolidated independent-review handover is not reached. T2 remains separately scoped.
