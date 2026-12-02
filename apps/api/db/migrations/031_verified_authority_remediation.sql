-- P8 Phase B1.4 final targeted corrections: migration 031. Additive. Migrations 001-030 are not changed.
--
--  C16 Gateway cancellation metadata boundary. Migration 030's guard was attached to UPDATE OF cancel_requested, and the gateway still held
--      UPDATE on version, updated_at and cancel_reason. A statement that changed only metadata of an already cancelled execution therefore
--      bypassed the guard. The gateway's UPDATE privilege on version and updated_at is revoked, and the guard now runs on EVERY gateway
--      UPDATE of agent_executions: only the false-to-true transition of an eligible execution is accepted, and version and updated_at are set
--      by the database.
--  C17 Case reviews: a write-scoped assertion may read its OWN review rows (review_own_read). This is the SELECT visibility that INSERT ...
--      RETURNING and the idempotency replay require. It is not a tenant-wide record read, and fixture identities cannot use it.
--  C18 Chunk embeddings are written through one narrowly scoped definer operation, store_chunk_embedding, that performs the same INSERT with
--      the same arbiter (chunk_id, model) ON CONFLICT DO NOTHING. The application login loses direct INSERT on chunk_embeddings. The operation
--      requires an embedding_write grant and the chunk's tenant membership check. It grants no record read.

CREATE OR REPLACE FUNCTION aegis_authority.bound_grant(p_purpose text)
RETURNS SETOF aegis_authority.grant_t
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  token text := NULLIF(current_setting('aegis.assertion', true), '');
  v record;
  accepts text[];
  required_scope text;
  member_role text;
  ref text;
BEGIN
  IF p_purpose NOT IN ('case_read', 'case_write', 'record_read', 'review_own_read', 'embedding_write', 'investigation_read', 'investigation_create', 'investigation_cancel') THEN
    RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501';
  END IF;
  IF token IS NULL THEN
    RETURN;
  END IF;
  SELECT * INTO v FROM aegis_authority.verify_assertion(token);

  accepts := CASE p_purpose
    WHEN 'case_read' THEN ARRAY['case_read', 'case_write']
    WHEN 'case_write' THEN ARRAY['case_write']
    WHEN 'record_read' THEN ARRAY['case_read']
    WHEN 'review_own_read' THEN ARRAY['case_write']
    WHEN 'embedding_write' THEN ARRAY['embedding_write']
    WHEN 'investigation_read' THEN ARRAY['investigation_read', 'investigation_create', 'investigation_cancel']
    WHEN 'investigation_create' THEN ARRAY['investigation_create']
    WHEN 'investigation_cancel' THEN ARRAY['investigation_cancel']
  END;
  IF NOT (v.purpose = ANY (accepts)) THEN RETURN; END IF;
  -- C12: fixture identities never read record data (documents, chunks, embeddings, case reviews, memberships).
  IF p_purpose IN ('record_read', 'review_own_read') AND v.issuer = 'urn:aegis:fixture' THEN RETURN; END IF;

  -- C8: the scope needed is set by the ASSERTION's purpose. A write-scoped assertion carries the reads that its write needs (INSERT ...
  -- RETURNING), and a read-only assertion cannot be used for a write purpose (refused by the accepts list above).
  required_scope := CASE WHEN v.purpose IN ('case_write', 'embedding_write') THEN 'write:cases' ELSE 'read:cases' END;
  IF position(required_scope IN v.scope_ceiling) = 0 THEN RETURN; END IF;

  SELECT m.role INTO member_role FROM aegis.memberships m
   WHERE m.issuer = v.issuer AND m.subject = v.subject AND m.tenant_id = v.tenant_id::uuid;
  IF member_role IS NULL THEN RETURN; END IF;
  IF p_purpose IN ('case_write', 'embedding_write', 'review_own_read') AND member_role <> 'operator' THEN RETURN; END IF;

  -- C7: the reference is injective only if the issuer contains no separator. Such an issuer is refused, not normalised.
  IF position('|' IN v.issuer) > 0 THEN RETURN; END IF;
  ref := encode(aegis_crypto.digest(convert_to('principal-v1|' || v.issuer || '|' || v.subject, 'UTF8'), 'sha256'), 'hex');

  RETURN QUERY SELECT v.tenant_id::uuid, v.issuer, v.subject, ref, member_role, v.purpose, v.expires_at;
END;
$$;


-- C16. Metadata boundary.
REVOKE UPDATE (version, updated_at) ON aegis.agent_executions FROM aegis_gateway;
DROP TRIGGER agent_execution_gateway_cancel_guard ON aegis.agent_executions;
CREATE TRIGGER agent_execution_gateway_cancel_guard BEFORE UPDATE ON aegis.agent_executions
  FOR EACH ROW EXECUTE FUNCTION aegis_authority.gateway_cancel_guard();

-- C17. Own review visibility for write-scoped assertions.
CREATE POLICY case_review_own_read ON aegis.case_reviews FOR SELECT TO aegis_app
  USING ((tenant_id, actor_issuer, actor_subject) IN (SELECT g.tenant_id, g.issuer, g.subject FROM aegis_authority.bound_grant('review_own_read') g));

-- C18. Narrow embedding operation. The definer owns the insert; the application login may call only this function.
CREATE FUNCTION aegis_authority.store_chunk_embedding(p_chunk uuid, p_tenant uuid, p_model text, p_digest text, p_embedding text)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  stored integer;
BEGIN
  IF NOT aegis_authority.embeddable_chunk(p_chunk, p_tenant) THEN
    RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501';
  END IF;
  -- The conflict target is the table's primary key (chunk_id, model): a duplicate is a no-op, and every CHECK constraint still applies.
  INSERT INTO aegis.chunk_embeddings (chunk_id, tenant_id, model, model_digest, embedding)
  VALUES (p_chunk, p_tenant, p_model, p_digest, p_embedding::public.vector)
  ON CONFLICT (chunk_id, model) DO NOTHING;
  GET DIAGNOSTICS stored = ROW_COUNT;
  RETURN stored;
END;
$$;
ALTER FUNCTION aegis_authority.store_chunk_embedding(uuid, uuid, text, text, text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.store_chunk_embedding(uuid, uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.store_chunk_embedding(uuid, uuid, text, text, text) TO aegis_app;

-- The owner needs the table privileges and the policies that its own operation requires; it has no login and no membership.
GRANT SELECT, INSERT ON aegis.chunk_embeddings TO aegis_authority_owner;
CREATE POLICY embedding_verifier_read ON aegis.chunk_embeddings FOR SELECT TO aegis_authority_owner USING (true);
CREATE POLICY embedding_definer_insert ON aegis.chunk_embeddings FOR INSERT TO aegis_authority_owner WITH CHECK (true);

-- The application login loses direct embedding writes and the embedding insert policy: the only write path is the function above.
DROP POLICY chunk_embedding_bound_insert ON aegis.chunk_embeddings;
REVOKE INSERT (chunk_id, tenant_id, model, model_digest, embedding) ON aegis.chunk_embeddings FROM aegis_app;

-- C19. Effective PUBLIC execution. Migration 027 did not revoke PUBLIC execution on the canonical field decoder, so the default (PUBLIC)
-- privilege remained. The decoder is a pure helper that authorises nothing, but no role other than the verifier owner should reach it.
REVOKE ALL ON FUNCTION aegis_authority.decode_fields(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.decode_fields(bytea) TO aegis_authority_owner;
