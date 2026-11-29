-- Migration 032: least-privilege cleanup after migration 031. Additive only; migrations 001-031 are unchanged.
--
--  D1 embeddable_chunk(uuid, uuid) is the gate used inside the store_chunk_embedding definer operation (migration 031). That operation runs
--     as aegis_authority_owner, so it does not need EXECUTE from the application login. The application login loses that helper privilege.
--     PUBLIC execution was already revoked in migration 029. The runtime role verifier now requires this revocation.

REVOKE EXECUTE ON FUNCTION aegis_authority.embeddable_chunk(uuid, uuid) FROM aegis_app;
