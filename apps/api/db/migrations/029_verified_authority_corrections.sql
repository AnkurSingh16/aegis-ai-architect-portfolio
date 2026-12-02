-- P8 Phase B1.4 remediation: additive corrections to the migration 028 authority enforcement. Migrations 001-028 are not changed.
--
-- Why this is a new migration and not an edit of 028: 028 was pushed to the PR head and its CI result is recorded. Corrections are applied
-- here so that every database that has applied 028 reaches the same state as a fresh installation. Each correction is listed below with the
-- source finding it addresses.
--
-- Corrections:
--  C1 Gateway execution creation restores every initial-state and contract invariant that the tenant-only policy enforced, plus the fixed
--     investigation scopes, root agent and limits (review S1).
--  C2 Gateway event insertion is limited to the one event each purpose may create, for an execution the verified principal owns (S2).
--  C3 Investigation requests may attach only to an execution the verified principal owns in the same tenant (S5).
--  C4 Fixture authority is bound to explicit key, identity, tenant and purpose grants, not to the whole registry (S4).
--  C5 Fixture identities cannot record authenticated case reviews (S4).
--  C6 Case review attribution refuses a tenant that differs from the verified grant, instead of rewriting it (S6).
--  C7 The principal reference is injective: an issuer containing the separator is refused (S6).
--  C8 Read visibility under a write grant uses the write scope (S6). A write-only token can read the row it has just written.
--  C9 Embedding storage gets a narrow purpose, embedding_write. It is not a case-write permission (vector retrieval finding).
--  C10 Chunk embedding reads move from the raw tenant setting to the verified grant (B1.5 dependency of C9).

-- C4. Key-bound fixture grants. A registered fixture principal is usable only through an explicit grant for a fixture key, tenant and purpose.
CREATE TABLE aegis_authority.fixture_grants (
  key_id text NOT NULL REFERENCES aegis_authority.keys (key_id),
  issuer text NOT NULL,
  subject text NOT NULL,
  tenant_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('case_read', 'case_write')),
  PRIMARY KEY (key_id, issuer, subject, tenant_id, purpose),
  FOREIGN KEY (issuer, subject, tenant_id) REFERENCES aegis_authority.fixture_principals (issuer, subject, tenant_id)
);
ALTER TABLE aegis_authority.fixture_grants OWNER TO aegis_authority_owner;
REVOKE ALL ON TABLE aegis_authority.fixture_grants FROM PUBLIC;

-- C9/C10 and the chunk-visibility check: the verifier owner reads chunks only inside the definer helper below.
GRANT SELECT ON aegis.document_chunks TO aegis_authority_owner;
CREATE POLICY chunk_verifier_read ON aegis.document_chunks FOR SELECT TO aegis_authority_owner USING (true);

-- Verifier (same signature as 027 and 028). Changes: the embedding_write purpose is accepted, and fixture keys are bound to fixture_grants.
CREATE OR REPLACE FUNCTION aegis_authority.verify_assertion(p_token text)
RETURNS TABLE (issuer text, subject text, tenant_id text, scope_ceiling text, purpose text, assertion_id text, expires_at bigint)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  parts text[];
  payload bytea;
  f text[];
  k record;
  cfg record;
  blind bytea;
  now_s bigint := floor(extract(epoch FROM clock_timestamp()))::bigint;
  issued bigint;
  expires bigint;
  bound_txid text := pg_current_xact_id()::text;
  bound_pid integer := pg_backend_pid();
  fail constant text := 'authority assertion refused';
BEGIN
  IF p_token IS NULL OR octet_length(p_token) > 4096 THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  parts := string_to_array(p_token, '.');
  IF array_length(parts, 1) IS DISTINCT FROM 3 OR parts[1] IS DISTINCT FROM 'aegis-auth-v1' THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;
  IF parts[2] !~ '^([0-9a-f][0-9a-f])+$' OR octet_length(parts[2]) > 4096 OR parts[3] !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;
  payload := decode(parts[2], 'hex');
  f := aegis_authority.decode_fields(payload);
  IF array_length(f, 1) IS DISTINCT FROM 14 OR f[1] IS DISTINCT FROM 'aegis-auth-v1' THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;

  SELECT key_material, key_class INTO k FROM aegis_authority.keys
   WHERE key_id = f[2] AND (not_after IS NULL OR not_after > clock_timestamp());
  IF NOT FOUND THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  SELECT audience, max_clock_skew_seconds INTO cfg FROM aegis_authority.config;
  IF NOT FOUND THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;

  blind := aegis_crypto.gen_random_bytes(32);
  IF aegis_crypto.hmac(aegis_crypto.hmac(payload, k.key_material, 'sha256'), blind, 'sha256')
     IS DISTINCT FROM aegis_crypto.hmac(decode(parts[3], 'hex'), blind, 'sha256') THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;

  IF f[3] ~ '[\x01-\x1f\x7f]' OR f[4] ~ '[\x01-\x1f\x7f]' OR octet_length(f[3]) > 255 OR octet_length(f[4]) > 255 THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;
  IF f[5] !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF f[6] NOT IN ('read:cases', 'write:cases', 'read:cases,write:cases') THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF f[7] NOT IN ('case_read', 'case_write', 'embedding_write', 'investigation_create', 'investigation_read', 'investigation_cancel',
                  'workflow_bookkeeping') THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;

  IF k.key_class = 'fixture' THEN
    IF f[3] IS DISTINCT FROM 'urn:aegis:fixture' OR f[9] IS DISTINCT FROM 'aegis_app' OR f[7] NOT IN ('case_read', 'case_write') THEN
      RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
    END IF;
    -- C4: the key must be bound to this exact identity, tenant and purpose.
    IF NOT EXISTS (SELECT 1 FROM aegis_authority.fixture_grants g
                    WHERE g.key_id = f[2] AND g.issuer = f[3] AND g.subject = f[4] AND g.tenant_id = f[5]::uuid AND g.purpose = f[7]) THEN
      RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
    END IF;
  ELSIF f[3] = 'urn:aegis:fixture' THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;

  IF f[8] IS DISTINCT FROM cfg.audience THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF f[9] IS DISTINCT FROM session_user::text THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF f[10] IS DISTINCT FROM bound_txid THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF f[11] !~ '^[1-9][0-9]{0,9}$' OR f[11]::bigint IS DISTINCT FROM bound_pid::bigint THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF f[12] !~ '^(0|[1-9][0-9]{0,15})$' OR f[13] !~ '^(0|[1-9][0-9]{0,15})$' THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  issued := f[12]::bigint;
  expires := f[13]::bigint;
  IF issued > 253402300799 OR expires > 253402300799 THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF expires <= issued OR expires - issued > 300 THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF issued > now_s + cfg.max_clock_skew_seconds OR expires <= now_s THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF f[14] !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;

  RETURN QUERY SELECT f[3], f[4], f[5], f[6], f[7], f[14], expires;
END;
$$;
ALTER FUNCTION aegis_authority.verify_assertion(text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.verify_assertion(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.verify_assertion(text) TO aegis_app;

-- The grant (C3 uses it; C7, C8 and C9 change it). Same signature as 028.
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
  IF p_purpose NOT IN ('case_read', 'case_write', 'embedding_write', 'investigation_read', 'investigation_create', 'investigation_cancel') THEN
    RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501';
  END IF;
  IF token IS NULL THEN
    RETURN;
  END IF;
  SELECT * INTO v FROM aegis_authority.verify_assertion(token);

  accepts := CASE p_purpose
    WHEN 'case_read' THEN ARRAY['case_read', 'case_write']
    WHEN 'case_write' THEN ARRAY['case_write']
    WHEN 'embedding_write' THEN ARRAY['embedding_write']
    WHEN 'investigation_read' THEN ARRAY['investigation_read', 'investigation_create', 'investigation_cancel']
    WHEN 'investigation_create' THEN ARRAY['investigation_create']
    WHEN 'investigation_cancel' THEN ARRAY['investigation_cancel']
  END;
  IF NOT (v.purpose = ANY (accepts)) THEN RETURN; END IF;

  -- C8: the scope needed is set by the ASSERTION's purpose. A write-scoped assertion carries the reads that its write needs (INSERT ...
  -- RETURNING), and a read-only assertion cannot be used for a write purpose (refused by the accepts list above).
  required_scope := CASE WHEN v.purpose IN ('case_write', 'embedding_write') THEN 'write:cases' ELSE 'read:cases' END;
  IF position(required_scope IN v.scope_ceiling) = 0 THEN RETURN; END IF;

  SELECT m.role INTO member_role FROM aegis.memberships m
   WHERE m.issuer = v.issuer AND m.subject = v.subject AND m.tenant_id = v.tenant_id::uuid;
  IF member_role IS NULL THEN RETURN; END IF;
  IF p_purpose IN ('case_write', 'embedding_write') AND member_role <> 'operator' THEN RETURN; END IF;

  -- C7: the reference is injective only if the issuer contains no separator. Such an issuer is refused, not normalised.
  IF position('|' IN v.issuer) > 0 THEN RETURN; END IF;
  ref := encode(aegis_crypto.digest(convert_to('principal-v1|' || v.issuer || '|' || v.subject, 'UTF8'), 'sha256'), 'hex');

  RETURN QUERY SELECT v.tenant_id::uuid, v.issuer, v.subject, ref, member_role, v.purpose, v.expires_at;
END;
$$;
ALTER FUNCTION aegis_authority.bound_grant(text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.bound_grant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.bound_grant(text) TO aegis_app, aegis_gateway;

-- C9. Embedding authority: the chunk must belong to the verified tenant, and the verified grant must be for embedding_write. The definer
-- helper returns only a boolean; it never exposes chunk content.
CREATE FUNCTION aegis_authority.embeddable_chunk(p_chunk uuid, p_tenant uuid)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM aegis.document_chunks c WHERE c.id = p_chunk AND c.tenant_id = p_tenant)
     AND EXISTS (SELECT 1 FROM aegis_authority.bound_grant('embedding_write') g WHERE g.tenant_id = p_tenant);
$$;
ALTER FUNCTION aegis_authority.embeddable_chunk(uuid, uuid) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.embeddable_chunk(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.embeddable_chunk(uuid, uuid) TO aegis_app;

DROP POLICY chunk_embedding_tenant_read ON aegis.chunk_embeddings;
DROP POLICY chunk_embedding_tenant_insert ON aegis.chunk_embeddings;
CREATE POLICY chunk_embedding_bound_read ON aegis.chunk_embeddings FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_read') g));
CREATE POLICY chunk_embedding_bound_insert ON aegis.chunk_embeddings FOR INSERT TO aegis_app
  WITH CHECK (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('embedding_write') g)
    AND aegis_authority.embeddable_chunk(chunk_id, tenant_id));

-- C6. Attribution refuses a tenant that differs from the verified grant. It never rewrites the tenant.
CREATE OR REPLACE FUNCTION aegis.attribute_case_review() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  g aegis_authority.grant_t;
BEGIN
  IF session_user <> 'aegis_app' THEN
    RAISE EXCEPTION 'Authenticated review context required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO g FROM aegis_authority.bound_grant('case_write');
  IF g IS NULL OR g.tenant_id IS NULL THEN
    RAISE EXCEPTION 'Authenticated review context required' USING ERRCODE = '42501';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM g.tenant_id THEN
    RAISE EXCEPTION 'Authenticated review context required' USING ERRCODE = '42501';
  END IF;
  NEW.actor_issuer := g.issuer;
  NEW.actor_subject := g.subject;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;

-- C5. Fixture identities cannot record authenticated case reviews. Authenticated reviews are user attributions.
DROP POLICY case_review_bound_insert ON aegis.case_reviews;
CREATE POLICY case_review_bound_insert ON aegis.case_reviews FOR INSERT TO aegis_app
  WITH CHECK ((tenant_id, actor_issuer, actor_subject) IN
    (SELECT g.tenant_id, g.issuer, g.subject FROM aegis_authority.bound_grant('case_write') g)
    AND actor_issuer <> 'urn:aegis:fixture');

-- C1. Gateway execution creation: the verified principal and tenant, the fixed investigation contract, and the initial state.
DROP POLICY exec_gateway_insert ON aegis.agent_executions;
CREATE POLICY exec_gateway_insert ON aegis.agent_executions FOR INSERT TO aegis_gateway
  WITH CHECK ((tenant_id, principal_ref) IN (SELECT g.tenant_id, g.principal_ref FROM aegis_authority.bound_grant('investigation_create') g)
    AND status = 'pending' AND version = 0 AND fencing_token = 0 AND steps_taken = 0 AND delegations_issued = 0 AND attempts = 0
    AND lease_agent_id IS NULL AND lease_instance IS NULL AND lease_expires_at IS NULL AND NOT cancel_requested AND cancel_reason IS NULL
    AND root_agent = 'orchestrator'
    AND principal_scopes = ARRAY['case:read', 'document:read']::text[]
    AND max_depth = 2 AND max_delegations = 3 AND max_steps = 12 AND grant_ttl_seconds = 300 AND max_attempts = 10);

-- C2. Gateway events: each purpose may create exactly one event type, for an execution the verified principal owns.
DROP POLICY event_gateway_insert ON aegis.agent_execution_events;
CREATE POLICY event_gateway_insert ON aegis.agent_execution_events FOR INSERT TO aegis_gateway
  WITH CHECK (
    (event_type = 'execution_created' AND outcome = 'accepted' AND reason IS NULL AND fencing_token = 0
      AND actor_agent IS NULL AND actor_instance IS NULL
      AND (tenant_id, execution_id) IN (SELECT g.tenant_id, e.execution_id
            FROM aegis_authority.bound_grant('investigation_create') g
            JOIN aegis.agent_executions e ON e.tenant_id = g.tenant_id AND e.principal_ref = g.principal_ref))
    OR
    (event_type = 'cancel_requested' AND outcome = 'accepted' AND reason = 'requested'
      AND actor_agent IS NULL AND actor_instance IS NOT NULL
      AND (tenant_id, execution_id, actor_instance) IN (SELECT g.tenant_id, e.execution_id, g.principal_ref
            FROM aegis_authority.bound_grant('investigation_cancel') g
            JOIN aegis.agent_executions e ON e.tenant_id = g.tenant_id AND e.principal_ref = g.principal_ref))
  );

-- C3. Investigation requests attach only to the verified principal's own execution in the same tenant.
DROP POLICY req_gateway_insert ON aegis.investigation_requests;
CREATE POLICY req_gateway_insert ON aegis.investigation_requests FOR INSERT TO aegis_gateway
  WITH CHECK ((tenant_id, execution_id, principal_ref) IN (
    SELECT g.tenant_id, e.execution_id, e.principal_ref
      FROM aegis_authority.bound_grant('investigation_create') g
      JOIN aegis.agent_executions e ON e.tenant_id = g.tenant_id AND e.principal_ref = g.principal_ref));
