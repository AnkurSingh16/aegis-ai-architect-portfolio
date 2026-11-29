-- P8 Phase B1.4: verified transaction authority enforcement. Additive. Migrations 001-027 are not changed.
--
-- Trust model (T1, approved): an attacker with arbitrary SQL under a runtime login. T2 (compromise of the application process including its
-- signing material) is out of scope and NOT accepted as a production residual.
--
-- Mechanism. The application signs a short-lived assertion bound to ONE top-level transaction, ONE backend and ONE login, and places it in
-- the transaction-local setting aegis.assertion. The setting is untrusted input. Every protected policy calls
-- aegis_authority.bound_grant(purpose), which re-verifies the assertion (HMAC, audience, transaction, backend, login, clock, expiry) and then
-- reads ACTUAL database membership. No claim is cached anywhere: the grant is recomputed per statement, so a membership removal or an expiry
-- takes effect at the next statement. Nothing in the database trusts aegis.principal_*, aegis.tenant_id or aegis.access_mode for the policies
-- replaced here.
--
-- Scope of this migration (explicit, not a claim of complete F3 remediation):
--   replaced for aegis_app: memberships, tenants, support cases, audit reads, documents, document chunks, case reviews, case audit trigger,
--                           case review attribution trigger.
--   replaced for aegis_gateway: membership enumeration removed; investigation requests, results, executions and execution events are bound
--                           to the verified principal and tenant.
--   NOT replaced (remaining authority paths, carried to B1.5): workflow, approval, checkpoint, chunk embedding, rate limit and the
--                           orchestrator, triage, retrieval, reviewer and operator policies. These still read the raw tenant setting. The
--                           policies that still read aegis.access_mode or aegis.principal_* after this migration are listed in the docs.
--   aegis_fixture (NOLOGIN, migration 020) is unchanged and remains an open F2 item.

-- 1. Key classes and the restricted fixture identity registry.
--    key_class 'application' is the production signer. key_class 'fixture' is development and CI only, and the verifier restricts it (section 3).
ALTER TABLE aegis_authority.keys
  ADD COLUMN key_class text NOT NULL DEFAULT 'application' CHECK (key_class IN ('application', 'fixture'));

-- Reserved synthetic fixture principals. The issuer is a fixed reserved value, never an OIDC issuer. A row must also have an administrator-
-- provisioned membership in aegis.memberships (checked by bound_grant), so the registry alone grants nothing.
CREATE TABLE aegis_authority.fixture_principals (
  issuer text NOT NULL CHECK (issuer = 'urn:aegis:fixture'),
  subject text NOT NULL CHECK (subject ~ '^synthetic-fixture\|[a-z0-9-]{1,64}$'),
  tenant_id uuid NOT NULL REFERENCES aegis.tenants (id),
  PRIMARY KEY (issuer, subject, tenant_id)
);
ALTER TABLE aegis_authority.fixture_principals OWNER TO aegis_authority_owner;
REVOKE ALL ON TABLE aegis_authority.fixture_principals FROM PUBLIC;

-- 2. Verifier owner needs to read memberships during the grant lookup only. The owner is NOLOGIN, has no membership in any role, and is
--    reachable only through the SECURITY DEFINER functions below with pinned search paths.
GRANT USAGE ON SCHEMA aegis TO aegis_authority_owner;
GRANT SELECT ON aegis.memberships TO aegis_authority_owner;
CREATE POLICY membership_verifier_read ON aegis.memberships FOR SELECT TO aegis_authority_owner USING (true);

-- 3. Verifier hardening. Same signature and return columns as 027. Changes:
--    a. The MAC comparison is blinded: both sides are HMAC-SHA-256 under a fresh random blind key per call. The attacker never learns the
--       comparison input (it is keyed by a secret blind), so the bytea comparison's timing does not expose the true MAC. This is a blinding
--       technique, not a formal constant-time guarantee (see docs/F3-CRYPTOGRAPHIC-COMPARISON.md).
--    b. Key class restrictions. A fixture key may authorise ONLY: issuer urn:aegis:fixture, a registered fixture principal for that tenant,
--       login aegis_app, and purposes case_read or case_write. An application key may NOT authorise the fixture issuer.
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

  -- Blinded MAC comparison. Both values are keyed by a fresh secret blind, so the comparison reveals nothing about the true MAC.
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
  IF f[7] NOT IN ('case_read', 'case_write', 'investigation_create', 'investigation_read', 'investigation_cancel', 'workflow_bookkeeping') THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;

  -- Key class restrictions (section 3b).
  IF k.key_class = 'fixture' THEN
    IF f[3] IS DISTINCT FROM 'urn:aegis:fixture' OR f[9] IS DISTINCT FROM 'aegis_app' OR f[7] NOT IN ('case_read', 'case_write') THEN
      RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM aegis_authority.fixture_principals fp
                    WHERE fp.issuer = f[3] AND fp.subject = f[4] AND fp.tenant_id = f[5]::uuid) THEN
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

-- 4. The grant. Returns zero rows (deny) or exactly one row. It is the only trusted source of tenant, principal, role and purpose for the
--    policies below. The caller supplies only the operation purpose, which must be one of the approved purposes. A purpose that the assertion
--    does not carry, a scope the assertion does not carry, or a membership that does not exist yields zero rows.
CREATE TYPE aegis_authority.grant_t AS (
  tenant_id uuid,
  issuer text,
  subject text,
  principal_ref text,
  role text,
  purpose text,
  expires_at bigint
);

CREATE FUNCTION aegis_authority.bound_grant(p_purpose text)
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
BEGIN
  IF p_purpose NOT IN ('case_read', 'case_write', 'investigation_read', 'investigation_create', 'investigation_cancel') THEN
    RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501';
  END IF;
  IF token IS NULL THEN
    RETURN;
  END IF;
  -- Any invalid binding raises here. A valid assertion returns exactly one row.
  SELECT * INTO v FROM aegis_authority.verify_assertion(token);

  accepts := CASE p_purpose
    WHEN 'case_read' THEN ARRAY['case_read', 'case_write']
    WHEN 'case_write' THEN ARRAY['case_write']
    WHEN 'investigation_read' THEN ARRAY['investigation_read', 'investigation_create', 'investigation_cancel']
    WHEN 'investigation_create' THEN ARRAY['investigation_create']
    WHEN 'investigation_cancel' THEN ARRAY['investigation_cancel']
  END;
  IF NOT (v.purpose = ANY (accepts)) THEN RETURN; END IF;

  required_scope := CASE WHEN p_purpose = 'case_write' THEN 'write:cases' ELSE 'read:cases' END;
  IF position(required_scope IN v.scope_ceiling) = 0 THEN RETURN; END IF;

  -- Actual database membership, read as the owner under its own narrow policy. No runtime role can read this path directly.
  SELECT m.role INTO member_role FROM aegis.memberships m
   WHERE m.issuer = v.issuer AND m.subject = v.subject AND m.tenant_id = v.tenant_id::uuid;
  IF member_role IS NULL THEN RETURN; END IF;
  IF p_purpose = 'case_write' AND member_role <> 'operator' THEN RETURN; END IF;

  RETURN QUERY SELECT v.tenant_id::uuid, v.issuer, v.subject,
    encode(aegis_crypto.digest(convert_to('principal-v1|' || v.issuer || '|' || v.subject, 'UTF8'), 'sha256'), 'hex'),
    member_role, v.purpose, v.expires_at;
END;
$$;
ALTER FUNCTION aegis_authority.bound_grant(text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.bound_grant(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA aegis_authority TO aegis_app, aegis_gateway;
GRANT EXECUTE ON FUNCTION aegis_authority.bound_grant(text) TO aegis_app, aegis_gateway;

-- 5. aegis_app policies. The raw-setting policies from 001, 002, 003, 006 and 020 for the tables below are removed and replaced.
--    Every replacement uses the bound grant. Uncorrelated subqueries are evaluated once per statement.
DROP POLICY principal_memberships ON aegis.memberships;
CREATE POLICY membership_bound_read ON aegis.memberships FOR SELECT TO aegis_app
  USING ((issuer, subject, tenant_id) IN (SELECT g.issuer, g.subject, g.tenant_id FROM aegis_authority.bound_grant('case_read') g));

DROP POLICY tenant_scope ON aegis.tenants;
CREATE POLICY tenant_bound_read ON aegis.tenants FOR SELECT TO aegis_app
  USING (id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_read') g));

DROP POLICY case_scope ON aegis.support_cases;
CREATE POLICY case_bound_read ON aegis.support_cases FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_read') g));
CREATE POLICY case_bound_insert ON aegis.support_cases FOR INSERT TO aegis_app
  WITH CHECK (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_write') g));
CREATE POLICY case_bound_update ON aegis.support_cases FOR UPDATE TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_write') g))
  WITH CHECK (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_write') g));

DROP POLICY audit_scope ON aegis.audit_events;
CREATE POLICY audit_bound_read ON aegis.audit_events FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_read') g));

DROP POLICY document_membership_read ON aegis.documents;
CREATE POLICY document_bound_read ON aegis.documents FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_read') g));

DROP POLICY document_chunk_membership_read ON aegis.document_chunks;
CREATE POLICY document_chunk_bound_read ON aegis.document_chunks FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_read') g));

DROP POLICY case_review_read ON aegis.case_reviews;
DROP POLICY case_review_operator_write ON aegis.case_reviews;
CREATE POLICY case_review_bound_read ON aegis.case_reviews FOR SELECT TO aegis_app
  USING (tenant_id IN (SELECT g.tenant_id FROM aegis_authority.bound_grant('case_read') g));
CREATE POLICY case_review_bound_insert ON aegis.case_reviews FOR INSERT TO aegis_app
  WITH CHECK ((tenant_id, actor_issuer, actor_subject) IN
    (SELECT g.tenant_id, g.issuer, g.subject FROM aegis_authority.bound_grant('case_write') g));

-- 6. Triggers that consult the setting now consult the bound grant instead. Same names and attachments as 001 and 006.
CREATE OR REPLACE FUNCTION aegis.record_case_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  bound_tenant uuid;
BEGIN
  SELECT g.tenant_id INTO bound_tenant FROM aegis_authority.bound_grant('case_write') g;
  IF NEW.tenant_id IS DISTINCT FROM bound_tenant THEN
    RAISE EXCEPTION 'Tenant context required' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := clock_timestamp();
  END IF;
  INSERT INTO aegis.audit_events (tenant_id, case_id, action, previous_status, new_status)
  VALUES (NEW.tenant_id, NEW.id,
    CASE WHEN TG_OP = 'INSERT' THEN 'case.created' ELSE 'case.updated' END,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.status ELSE NULL END, NEW.status);
  RETURN NEW;
END;
$$;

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
  -- Identity is taken from the verified grant only. The row cannot carry a caller-supplied actor.
  NEW.tenant_id := g.tenant_id;
  NEW.actor_issuer := g.issuer;
  NEW.actor_subject := g.subject;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;

-- 7. aegis_gateway: remove unconditional membership enumeration and bind every gateway table to the verified principal and tenant.
DROP POLICY membership_gateway_read ON aegis.memberships;
REVOKE SELECT ON aegis.memberships FROM aegis_gateway;

-- Raw-setting policies that named the gateway are narrowed to the orchestrator. The gateway receives only the bound policies below.
ALTER POLICY agent_execution_tenant_read ON aegis.agent_executions TO aegis_orchestrator;
ALTER POLICY agent_execution_tenant_insert ON aegis.agent_executions TO aegis_orchestrator;
ALTER POLICY agent_event_tenant_insert ON aegis.agent_execution_events TO aegis_orchestrator;
ALTER POLICY investigation_request_tenant_read ON aegis.investigation_requests TO aegis_orchestrator;
ALTER POLICY investigation_result_tenant_read ON aegis.investigation_results TO aegis_orchestrator;
DROP POLICY agent_execution_gateway_cancel ON aegis.agent_executions;

CREATE POLICY exec_gateway_read ON aegis.agent_executions FOR SELECT TO aegis_gateway
  USING ((tenant_id, principal_ref) IN (SELECT g.tenant_id, g.principal_ref FROM aegis_authority.bound_grant('investigation_read') g));
CREATE POLICY exec_gateway_insert ON aegis.agent_executions FOR INSERT TO aegis_gateway
  WITH CHECK ((tenant_id, principal_ref) IN (SELECT g.tenant_id, g.principal_ref FROM aegis_authority.bound_grant('investigation_create') g)
    AND NOT cancel_requested);
CREATE POLICY exec_gateway_cancel ON aegis.agent_executions FOR UPDATE TO aegis_gateway
  USING ((tenant_id, principal_ref) IN (SELECT g.tenant_id, g.principal_ref FROM aegis_authority.bound_grant('investigation_cancel') g))
  WITH CHECK ((tenant_id, principal_ref) IN (SELECT g.tenant_id, g.principal_ref FROM aegis_authority.bound_grant('investigation_cancel') g)
    AND cancel_requested);

CREATE POLICY req_gateway_read ON aegis.investigation_requests FOR SELECT TO aegis_gateway
  USING ((tenant_id, principal_ref) IN (SELECT g.tenant_id, g.principal_ref FROM aegis_authority.bound_grant('investigation_read') g));
DROP POLICY investigation_request_gateway_insert ON aegis.investigation_requests;
CREATE POLICY req_gateway_insert ON aegis.investigation_requests FOR INSERT TO aegis_gateway
  WITH CHECK ((tenant_id, principal_ref) IN (SELECT g.tenant_id, g.principal_ref FROM aegis_authority.bound_grant('investigation_create') g));

-- Results carry no principal column. Visibility follows the gateway's own execution visibility (exec_gateway_read).
CREATE POLICY result_gateway_read ON aegis.investigation_results FOR SELECT TO aegis_gateway
  USING ((tenant_id, execution_id) IN (SELECT e.tenant_id, e.execution_id FROM aegis.agent_executions e));

-- Gateway-generated events are accepted only for an execution the gateway can already see for the verified principal.
CREATE POLICY event_gateway_insert ON aegis.agent_execution_events FOR INSERT TO aegis_gateway
  WITH CHECK ((tenant_id, execution_id) IN (SELECT e.tenant_id, e.execution_id FROM aegis.agent_executions e));

-- 8. Privileges that the new policies need. Nothing is granted to aegis_fixture, and nothing grants aegis_app or aegis_gateway membership in
--    any other role.
GRANT SELECT ON aegis.investigation_results TO aegis_gateway;
