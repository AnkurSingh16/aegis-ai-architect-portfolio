# F3 cryptographic comparison decision (Phase B1.4)

Status: implemented in migration 028 (`aegis_authority.verify_assertion`). Not a formal constant-time guarantee.

## The question

The assertion MAC is HMAC-SHA-256. The verifier must compare the MAC it computes with the MAC the caller presents. PostgreSQL's `bytea`
equality stops at the first differing byte, so its timing can, in principle, reveal how much of a candidate MAC is correct.

## What was evaluated

- **Plain equality** (migration 027): simple, but its timing depends on the presented value. Rejected as the final form.
- **Double-HMAC comparison blinding** (adopted in 028): both values are passed through HMAC-SHA-256 under a fresh random 32-byte blind
  key generated for each verification (`aegis_crypto.gen_random_bytes`). The comparison is then between two HMAC outputs under a key the
  caller never sees.
- **Constant-time comparison in PL/pgSQL or pgcrypto**: neither PostgreSQL nor pgcrypto provides a documented constant-time byte
  comparison, and this project does not implement one in C or in a custom primitive.

## Decision

Adopt double-HMAC blinding with `aegis_crypto.hmac` (pgcrypto, schema-qualified, pinned search path). Use no custom cryptographic primitive.

## Rationale

The attacker must learn the true MAC to forge an assertion. With blinding, the value that the comparison actually examines is
`HMAC(blind, MAC)`, and the blind is secret and fresh per call. An attacker who times the comparison learns about `HMAC(blind, ...)`
values, which carry no information about the true MAC, so the timing channel does not reveal the key-dependent MAC.

## Limits (not claimed)

- The comparison's timing is still data-dependent. Blinding removes the attacker's control over the examined bytes; it does not make the
  comparison constant-time.
- PostgreSQL executes statements in a shared server process; timing is also affected by planner, caching and load. No timing measurement
  has been performed. This is an unevaluated residual.
- The blind key is generated per call and is not stored. Its quality depends on pgcrypto's random source.
- Under T2 (application process compromise) the MAC key is already exposed. Out of scope by the approved threat model.

## Evidence still required before final security qualification

- A measured timing study on the deployment database (not in CI), or a documented decision to accept the residual.
- Independent security review of the blinding construction and its use. Not self-approved.
