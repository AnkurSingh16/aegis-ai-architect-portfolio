# Engineering continuation record

Concise state for recovering the work after compaction or a new session. No secrets, keys or capability values are recorded here.

## Current milestone
B1.6 adversarial F3 qualification (in progress). B1.6 and F3 are not closed. Exact head with passing CI: `9f5e16b3d2c8ccc2ede43295224a340b1f886d6c` (run 46412441060, success). See [docs/F3-B1-6-QUALIFICATION.md](F3-B1-6-QUALIFICATION.md) for the evidence table and the open list.

## SHAs (key)
- Qualified B1.5 implementation: `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (CI run 46359804680, job 141652170755, success).
- B1.5 documentation: `f603208ed273641d149340836765419a1df5ddfa` (CI run 46360436880, success).
- Exact-head B1.6 with passing CI: `9f5e16b3d2c8ccc2ede43295224a340b1f886d6c` (run 46412441060). PostgreSQL 615 passed, 11 skipped; adversarial 74 tests.
- Head `4f6f059` is a broken intermediate commit (malformed line) repaired by `f2a97f8`. It is not a qualification head.

## Migrations added in B1.6
- `037_api_login_agent_event_privileges.sql`: revokes the API login's sequence USAGE on the three agent event identity sequences (the table privileges were already removed by migration 018, so the table revoke is a restatement). Migrations 001 to 036 are unchanged.

## Open items (B1.6)
- Indirect access through every reachable definer: not exhaustively probed.
- Same-shape positive controls for four write probes in the credential matrix.
- Repository security review of `9f5e16b` (the last review ran on `eda3664`).
- Update `docs/F3-AUTHORITY-INVENTORY.md`, `docs/F3-B1-5-ENFORCEMENT.md` and the PR #84 description with the SHAs and run IDs above. Not done in this pass.
- Coverage and build gates: the CI job passed at `9f5e16b`; individual gates were not re-run locally.

## Decided, not remediated (B1.6)
- Six `SECURITY DEFINER` functions keep their search-path pins (`pg_catalog, aegis` for five; `pg_catalog` for `record_case_change`). Reasons are in the qualification record. The probe holds an exact allowlist.

## Known blockers
- No local PostgreSQL: Colima is stopped and must not be restarted. Integration tests run only in GitHub Actions.

## Owner approval boundaries
- No merge of PR #84. Frozen PRs #82 and #83 are not modified.
- No force-push, history rewrite or edits to earlier migrations (001 to 036 are preserved).
- No persistent credentials, deployment, live inference, or changes to aegis_local.
- No attribution trailers in commits.

## Next executable action
Update the authority inventory, the B1.5 enforcement record and the PR #84 description to `9f5e16b`, after reading their current content. Then run the final read-only security review on the head that carries those documents, and close B1.6 only if every open item above is resolved.
