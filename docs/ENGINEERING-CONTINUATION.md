# Engineering continuation record

Concise state for recovering the work after compaction or a new session. No secrets, keys or capability values are recorded here.

## Current milestone
B1.6 adversarial F3 qualification (in progress). B1.6 and F3 are not closed. Exact head with passing CI for the implementation: `f80c9172f24641cba1ba0b1e6aa8ca165ad579cc` (run 46480901428, success; PostgreSQL 619 passed, 11 skipped; adversarial 78). See [docs/F3-B1-6-QUALIFICATION.md](F3-B1-6-QUALIFICATION.md) for the evidence table, the definer walk and the open list.

## SHAs (key)
- Qualified B1.5 implementation: `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (CI run 46359804680, job 141652170755, success).
- B1.5 documentation: `f603208ed273641d149340836765419a1df5ddfa` (CI run 46360436880, success).
- Exact-head B1.6 implementation with passing CI: `f80c9172f24641cba1ba0b1e6aa8ca165ad579cc` (run 46480901428).
- Documentation head with passing CI: `df464ffe5a5514a5a205f2c7cbe94e45effdfa68` (run 46470912195, success). Later documentation commits are recorded in the qualification record.
- Failed or broken heads that are not evidence: `4f6f059` (broken intermediate commit, not rewritten from history), `c106850` (run 46466645694), `003731c` (run 46477354688), `36db4f4` (run 46479725445).

## Migrations added in B1.6
- `037_api_login_agent_event_privileges.sql`: revokes the API login's `USAGE` on the three agent event identity sequences (the effective change). Its table revokes restate migration 018. Migrations 001 to 036 are unchanged and migration 037 is not edited after being pushed.

## Open items (B1.6)
1. Indirect access through every reachable definer: the walk covers all 25 head definers and asserts the exact eleven runtime-executable ones. Not yet probed at runtime: direct calls to `bound_grant` and `verify_assertion` by the runtime login with no or a forged assertion; `record_case_change` and the gateway and rate-limit definers rely on earlier phases; the owner's `BYPASSRLS` status in deployment is unverified.
2. Credential-matrix probes that accept three refusal classes at once (the lines in the assertion-attack block) are not tightened. Each needs an exact SQLSTATE and message, verified by CI.
3. Lease-clearing residual (pre-existing, no authority gain): the starter can clear an expired `lease_owner` or change `lease_expires_at` without the capability. No runtime probe yet.
4. Re-review of `f80c917`: the final read-only review covered `049569d`. Changes since are test-only and are verified by CI, but not re-reviewed.
5. Coverage and build gates: CI passed at `f80c917`; individual gates were not re-run locally (PostgreSQL is unavailable locally).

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
Re-run the read-only security review on `f80c917` (or on the next head if one is pushed) and record its scope and findings in the qualification record. Then work the open items above; close B1.6 only when every open item is resolved and CI has passed at the exact head. F2, F4 and F7 remain not started.
