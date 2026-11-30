# Engineering continuation record

Concise state for recovering the work after compaction or a new session. No secrets, keys or capability values are recorded here.

## Current milestone
B1.6 adversarial F3 qualification (in progress). F3 is not technically closed. Exact head with passing CI: `166a3a2175da776130676491582fea234606791a` (run 46405900320, success). See [docs/F3-B1-6-QUALIFICATION.md](F3-B1-6-QUALIFICATION.md) for the full evidence and open items.

## SHAs
- Qualified B1.5 implementation: `cadec797d98d1d70af4e5ef5363aa262c9ee11b7` (CI run 46359804680, job 141652170755, success).
- B1.5 documentation: `f603208ed273641d149340836765419a1df5ddfa` (CI run 46360436880, success).
- B1.6 approval-path probe: `2656dab36e9e6585d7cd4d279d63aee180e2760a` (CI run 46387900983, success).
- B1.6 lifecycle, matrix and race probes, then corrections: `9fe249a`, `1527cc5`, `114ed2c` (CI run 46404207985, failure), `013d0b9` (CI run 46405055875, failure), `166a3a2175da776130676491582fea234606791a` (CI run 46405900320, success, exact head).

## Latest CI
- 46405900320 (`166a3a2`, exact head): success. PostgreSQL 607 passed, 11 skipped (the original environment-gated skips); adversarial 66 tests passed; API unit 1,187 passed; web 75 passed.
- 46405055875 (`013d0b9`): failure. Three probes: the cancellation race assumed one lock order; the catalogue found six `search_path` exceptions and three sequence grants. Corrected in `166a3a2` (exact allowlists for the known findings, and an order-independent race post-condition).
- 46404207985 (`114ed2c`): failure. Nine probes assumed the claim starts the attempt; it does not (the driver's transition to running does). Corrected in `013d0b9`.

## Active tasks
- Takeover racing consumption, and requeue racing a transition: barrier probes not yet written.
- Checkpoint omission and unowned-execution recovery: not yet probed.
- Decide the three runtime sequence grants (identity defaults on agent tables; revoking is functional) and the six `search_path` pins (a remediation migration must be checked against each body's unqualified references). Both are recorded as exact allowlists in the adversarial probe file until decided.
- Add positive controls to the `not.toBe('allowed')` probes in the credential matrix.
- Repository-required security review of the final head (the last review ran on `013d0b9`).
- Update `docs/F3-AUTHORITY-INVENTORY.md`, `docs/F3-B1-5-ENFORCEMENT.md` and the PR #84 description with the SHAs and run IDs above.

## Raw tenant-setting policies (corrected)
- Retired: migrations 029 to 031 replaced the `chunk_embeddings` raw policies with bound-grant policies.
- Removed in `a655d42`: `auth/transaction.ts` no longer writes `aegis.tenant_id`. CI confirmed this at `e8775b1` and later heads.
- The agent and messaging raw policies from 016 and 017 were retargeted by `ALTER POLICY ... TO` in migrations 018, 021, 022 and 028. No raw-setting policy applies to `aegis_app`, `aegis_gateway` or PUBLIC. The earlier "open bypass" claim was wrong and is withdrawn.
- Remaining raw-setting policies belong to distributed and fixture workloads (orchestrator, operator, retrieval, fixture from migration 020, and ingestion). They are F4, F2 and F7 scope.

## Remaining acceptance criteria (B1.6)
- All B1.6 tests pass in exact-head CI, with the eleven environment-gated skips unchanged. (Met at `166a3a2`, but the open items below remain.)
- B1.4, B1.5 and the 60 Phase A cancellation regressions pass. (Met at `166a3a2` through the full PostgreSQL step.)
- Fresh install and every upgrade baseline pass, including any new migration. (Met at `166a3a2`; no new migration added.)
- Coverage thresholds unchanged. Production build, whitespace and Auth0 Terraform validation pass. (Coverage not re-run in this pass; verify before any acceptance claim.)
- No unresolved in-scope F3 bypass. The residual sequence and `search_path` findings must be resolved or explicitly re-scoped by the owner.

## Known blockers
- No local PostgreSQL: Colima is stopped and must not be restarted. Integration tests run only in GitHub Actions.

## Owner approval boundaries
- No merge of PR #84. Frozen PRs #82 and #83 are not modified.
- No force-push, history rewrite or edits to earlier migrations (001–036 are preserved).
- No persistent credentials, deployment, live inference, or changes to aegis_local.
- No attribution trailers in commits.

## Next executable action
Write the takeover-versus-consumption and requeue-versus-transition barrier probes, then the checkpoint-omission probe. Run them in CI on an exact head, and read the raw log before changing any open item. Owner decision needed before any change to the sequence grants or `search_path` pins.
