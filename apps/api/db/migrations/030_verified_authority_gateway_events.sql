-- P8 Phase B1.4 final remediation: migration 030. Additive. Migrations 001-029 are not changed.
--
-- Corrections:
--  C11 Login binding in the verifier: each purpose is usable only through its own workload login (gateway purposes through aegis_gateway,
--      application purposes through aegis_app, the workflow bookkeeping purpose through aegis_orchestrator).
--  C12 Record reads use the distinct purpose record_read (accepted only from case_read assertions), so a write-scoped assertion cannot read
--      documents, chunks, embeddings, case reviews or memberships, and fixture identities cannot read them at all.
--  C13 Gateway execution events are created by DATABASE TRIGGERS on the actual state transition, not by the gateway. The gateway loses its
--      INSERT privilege on agent_execution_events. The creation event is written by the same statement that creates the execution; the
--      cancellation event by the statement that first sets cancel_requested. Both are atomic with the state change and exactly once.
--  C14 The gateway's cancellation UPDATE is validated by a trigger: only the false-to-true transition of an eligible (non-terminal) execution,
--      version advanced by one, updated_at set by the database, and a bounded reason.
--  C15 Gateway cancellation policy also requires a non-terminal execution.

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
  -- C11 login binding: each purpose is usable only through its own workload login.
  IF (f[7] LIKE 'investigation_%' AND f[9] IS DISTINCT FROM 'aegis_gateway')
     OR (f[7] IN ('case_read', 'case_write', 'embedding_write') AND f[9] IS DISTINCT FROM 'aegis_app')
     OR (f[7] = 'workflow_bookkeeping' AND f[9] IS DISTINCT FROM 'aegis_orchestrator') THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;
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
  IF p_purpose NOT IN ('case_read', 'case_write', 'record_read', 'embedding_write', 'investigation_read', 'investigation_create', 'investigation_cancel') THEN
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
    WHEN 'embedding_write' THEN ARRAY['embedding_write']
    WHEN 'investigation_read' THEN ARRAY['investigation_read', 'investigation_create', 'investigation_cancel']
    WHEN 'investigation_create' THEN ARRAY['investigation_create']
    WHEN 'investigation_cancel' THEN ARRAY['investigation_cancel']
  END;
  IF NOT (v.purpose = ANY (accepts)) THEN RETURN; END IF;
  -- C12: fixture identities never read record data (documents, chunks, embeddings, case reviews, memberships).
  IF p_purpose = 'record_read' AND v.issuer = 'urn:aegis:fixture' THEN RETURN; END IF;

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


-- C13. Owner for the event triggers. It has no login and no membership; it is reachable only through the trigger functions below.
GRANT INSERT ON aegis.agent_execution_events TO aegis_authority_owner;
GRANT USAGE ON SEQUENCE aegis.agent_execution_events_event_id_seq TO aegis_authority_owner;
CREATE POLICY event_definer_insert ON aegis.agent_execution_events FOR INSERT TO aegis_authority_owner WITH CHECK (true);
REVOKE INSERT ON aegis.agent_execution_events FROM aegis_gateway;

CREATE FUNCTION aegis_authority.gateway_execution_created() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Only the gateway's own creation writes this event. Its row already passed the gateway's investigation_create policy.
  IF session_user = 'aegis_gateway' THEN
    INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, fencing_token)
    VALUES (NEW.tenant_id, NEW.execution_id, 'execution_created', 'accepted', NULL, 0);
  END IF;
  RETURN NULL;
END;
$$;
ALTER FUNCTION aegis_authority.gateway_execution_created() OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.gateway_execution_created() FROM PUBLIC;
CREATE TRIGGER agent_execution_gateway_created AFTER INSERT ON aegis.agent_executions
  FOR EACH ROW EXECUTE FUNCTION aegis_authority.gateway_execution_created();

CREATE FUNCTION aegis_authority.gateway_cancel_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF session_user <> 'aegis_gateway' THEN
    RETURN NEW;
  END IF;
  -- C14: exactly the false-to-true transition of a non-terminal execution. Anything else is refused, not repaired.
  IF OLD.cancel_requested OR NOT NEW.cancel_requested THEN
    RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501';
  END IF;
  IF OLD.status IN ('succeeded', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501';
  END IF;
  IF NEW.cancel_reason IS NULL OR NEW.cancel_reason !~ '^[a-z_]{1,40}$' THEN
    RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
ALTER FUNCTION aegis_authority.gateway_cancel_guard() OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.gateway_cancel_guard() FROM PUBLIC;
CREATE TRIGGER agent_execution_gateway_cancel_guard BEFORE UPDATE OF cancel_requested ON aegis.agent_executions
  FOR EACH ROW EXECUTE FUNCTION aegis_authority.gateway_cancel_guard();

CREATE FUNCTION aegis_authority.gateway_cancel_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF session_user = 'aegis_gateway' AND NEW.cancel_requested AND NOT OLD.cancel_requested THEN
    INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, actor_agent, actor_instance)
    VALUES (NEW.tenant_id, NEW.execution_id, 'cancel_requested', 'accepted', 'requested', NULL, NEW.principal_ref);
  END IF;
  RETURN NULL;
END;
$$;
ALTER FUNCTION aegis_authority.gateway_cancel_event() OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.gateway_cancel_event() FROM PUBLIC;
CREATE TRIGGER agent_execution_gateway_cancel_event AFTER UPDATE OF cancel_requested ON aegis.agent_executions
  FOR EACH ROW EXECUTE FUNCTION aegis_authority.gateway_cancel_event();

-- C15. The gateway may request cancellation only of a non-terminal execution of the verified principal.
DROP POLICY exec_gateway_cancel ON aegis.agent_executions;
CREATE POLICY exec_gateway_cancel ON aegis.agent_executions FOR UPDATE TO aegis_gateway
  USING ((tenant_id, principal_ref) IN (SELECT g.tenant_id, g.principal_ref FROM aegis_authority.bound_grant('investigation_cancel') g)
    AND status NOT IN ('succeeded', 'failed', 'cancelled'))
  WITH CHECK ((tenant_id, principal_ref) IN (SELECT g.tenant_id, g.principal_ref FROM aegis_authority.bound_grant('investigation_cancel') g)
    AND cancel_requested);

-- C12. Record reads move to the record_read purpose (the policies were created in 028 and 029 against case_read).
DROP POLICY membership_bound_read ON aegis.memberships;
CREATE POLICY membership_bound_read ON aegis.memberships FOR SELECT TO aegis_app
  USING ((issuer, subject, tenant_id) IN (SELECT g.issuer, g.subject, g.tenant_id FROM aegis_authority.bound_grant('record_read') g));
DROP POLICY document_bound_read ON aegis.documents;
CREATE POLICY document_bound_read ON aegis.documents FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('record_read') g));
DROP POLICY document_chunk_bound_read ON aegis.document_chunks;
CREATE POLICY document_chunk_bound_read ON aegis.document_chunks FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('record_read') g));
DROP POLICY case_review_bound_read ON aegis.case_reviews;
CREATE POLICY case_review_bound_read ON aegis.case_reviews FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('record_read') g));
DROP POLICY chunk_embedding_bound_read ON aegis.chunk_embeddings;
CREATE POLICY chunk_embedding_bound_read ON aegis.chunk_embeddings FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('record_read') g));
