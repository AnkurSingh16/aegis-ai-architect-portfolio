# Engineering continuation record

Concise state for recovering the work after compaction or a new session. No secrets, keys or capability values are recorded here.

## Current milestone
B1.6 adversarial F3 qualification (in progress). B1.6 and F3 are not closed. Exact head with passing CI for the implementation: `58b4ca5f5dd62e08872f86cf532b034dddf67560` (run 46555367620, success; PostgreSQL 623 passed, 11 skipped; adversarial 82). The final review is not complete: the fixes at this head are not re-reviewed. See [docs/F3-B1-6-QUALIFICATION.md](F3-B1-6-QUALIFICATION.md) for the evidence table, the definer walk and the open list.

## SHAs (key)
- Qualified B1.5 implementation: `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (CI run 46359804680, job 141652170755, success).
- B1.5 documentation: `f603208ed273641d149340836765419a1df5ddfa` (CI run 46360436880, success).
- Exact-head B1.6 implementation with passing CI: `58b4ca5f5dd62e08872f86cf532b034dddf67560` (run 46555367620).
- Documentation head with passing CI: `df464ffe5a5514a5a205f2c7cbe94e45effdfa68` (run 46470912195, success). Later documentation commits are recorded in the qualification record.
- Failed or broken heads that are not evidence: `4f6f059` (broken intermediate commit, not rewritten from history), `c106850` (run 46466645694), `003731c` (run 46477354688), `36db4f4` (run 46479725445).

## Migrations added in B1.6
- `037_api_login_agent_event_privileges.sql`: revokes the API login's `USAGE` on the three agent event identity sequences (the effective change). Its table revokes restate migration 018. Migrations 001 to 036 are unchanged and migration 037 is not edited after being pushed.

## Open items (B1.6)
1. Re-review of `58b4ca5` (test-only fixes after the second review) has not been run.
2. Definer reachability: the trigger-driven writes have no complete walk; the rate-limit, embedding and gateway definers and `record_case_change` rely on the B1.4 and B1.5 qualified runs (cited in the qualification record).
3. Deployed role attributes: CI establishes them only for the CI roles. `aegis_ci_admin` is superuser and BYPASSRLS and owns the aegis definers. A deployed environment is not observed.
4. Column guards without a direct probe: `next_attempt_at`, `last_error_class`, `cancel_requested`.
5. Coverage and build gates: CI passed at `58b4ca5`; local gates were not re-run.

## Decided, not remediated (B1.6)
- Five definer pins keep `pg_catalog, aegis`. The `aegis` entry is redundant for name resolution but required by the startup invariant in `apps/api/src/orchestration/messaging/cancellation-authority.ts` (`PINNED_SEARCH_PATH`). Changing it is a coordinated code and invariant change.
- `aegis.record_case_change` keeps `pg_catalog` only; its body qualifies every user object.

## Known blockers
- No local PostgreSQL: Colima is stopped and must not be restarted. Integration tests run only in GitHub Actions.

## Owner approval boundaries
- No merge of PR #84. The PR stays a draft. Frozen PRs #82 and #83 are not modified.
- No force-push, history rewrite or edits to earlier migrations (001 to 036 are preserved; 037 is not edited after push).
- No persistent credentials, deployment, live inference, Daybreak, Phase D, or changes to Colima or aegis_local.
- No attribution trailers in commits.

## Next executable action
Run the read-only review on `58b4ca5` (or the next code head) and record its scope and findings. Then close the open items above that the review leaves. B1.6 closes only when every item is resolved and CI has passed at the exact head. F2, F4 and F7 are not started.
