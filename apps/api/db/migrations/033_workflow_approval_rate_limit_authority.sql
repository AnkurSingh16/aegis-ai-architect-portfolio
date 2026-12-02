-- P8 Phase B1.5: migration 033. Additive. Migrations 001-032 are not changed.
--
-- Replaces the tenant-only policies on the application workflow tables, tool approvals and rate-limit buckets with bound authority:
--  * six purposes, each usable only through the application login aegis_app: workflow_start, workflow_read, workflow_drive,
--    workflow_requeue, approval_decide, rate_limit_take. workflow_bookkeeping stays reserved for aegis_orchestrator.
--  * ownership by verified principal reference (issuer and subject, SHA-256 as in migration 029): an execution is drivable only by the
--    principal that started it, and recovery requires an operator and a current membership of that starter.
--  * database-derived identity, time and checkpoints: requester, decider, starter, actor and timestamps are written by triggers from the
--    bound grant and the database clock. Caller-supplied values that disagree are refused, not trusted.
--  * approval-to-execution binding: an approval belongs to one execution of one tenant (composite foreign key) and is consumed only by an
--    atomic statement that also checks the tool, the action digest, the expiry and the status.
--  * owner-controlled rate-limit configuration and registered buckets; the caller cannot create buckets or change capacity or refill.
-- Raw settings (aegis.tenant_id) grant nothing on the tables changed here.

-- 1. Purpose verifier: accepted purposes, login binding for the new purposes, and their scope and role rules.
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
                  'workflow_bookkeeping', 'workflow_start', 'workflow_read', 'workflow_drive', 'workflow_requeue', 'approval_decide',
                  'rate_limit_take') THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;

  IF k.key_class = 'fixture' THEN
    IF f[3] IS DISTINCT FROM 'urn:aegis:fixture' OR f[9] IS DISTINCT FROM 'aegis_app' OR f[7] NOT IN ('case_read', 'case_write') THEN
      RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM aegis_authority.fixture_grants g
                    WHERE g.key_id = f[2] AND g.issuer = f[3] AND g.subject = f[4] AND g.tenant_id = f[5]::uuid AND g.purpose = f[7]) THEN
      RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
    END IF;
  ELSIF f[3] = 'urn:aegis:fixture' THEN
    RAISE EXCEPTION '%', fail USING ERRCODE = '42501';
  END IF;

  IF f[8] IS DISTINCT FROM cfg.audience THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  IF f[9] IS DISTINCT FROM session_user::text THEN RAISE EXCEPTION '%', fail USING ERRCODE = '42501'; END IF;
  -- Login binding: each purpose is usable only through its own workload login.
  IF (f[7] LIKE 'investigation_%' AND f[9] IS DISTINCT FROM 'aegis_gateway')
     OR (f[7] IN ('case_read', 'case_write', 'embedding_write') AND f[9] IS DISTINCT FROM 'aegis_app')
     OR (f[7] IN ('workflow_start', 'workflow_read', 'workflow_drive', 'workflow_requeue', 'approval_decide', 'rate_limit_take')
         AND f[9] IS DISTINCT FROM 'aegis_app')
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

-- bound_grant: the same contract as migration 031, extended with the six new purposes. Each returns only its own purpose.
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
  IF p_purpose NOT IN ('case_read', 'case_write', 'record_read', 'review_own_read', 'embedding_write', 'investigation_read', 'investigation_create',
                       'investigation_cancel', 'workflow_start', 'workflow_read', 'workflow_drive', 'workflow_requeue', 'approval_decide',
                       'rate_limit_take') THEN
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
    WHEN 'workflow_start' THEN ARRAY['workflow_start']
    WHEN 'workflow_read' THEN ARRAY['workflow_read']
    WHEN 'workflow_drive' THEN ARRAY['workflow_drive']
    WHEN 'workflow_requeue' THEN ARRAY['workflow_requeue']
    WHEN 'approval_decide' THEN ARRAY['approval_decide']
    WHEN 'rate_limit_take' THEN ARRAY['rate_limit_take']
  END;
  IF NOT (v.purpose = ANY (accepts)) THEN RETURN; END IF;
  IF p_purpose IN ('record_read', 'review_own_read') AND v.issuer = 'urn:aegis:fixture' THEN RETURN; END IF;

  required_scope := CASE WHEN v.purpose IN ('case_write', 'embedding_write', 'workflow_requeue', 'approval_decide') THEN 'write:cases' ELSE 'read:cases' END;
  IF position(required_scope IN v.scope_ceiling) = 0 THEN RETURN; END IF;

  SELECT m.role INTO member_role FROM aegis.memberships m
   WHERE m.issuer = v.issuer AND m.subject = v.subject AND m.tenant_id = v.tenant_id::uuid;
  IF member_role IS NULL THEN RETURN; END IF;
  IF p_purpose IN ('case_write', 'embedding_write', 'review_own_read', 'workflow_requeue', 'approval_decide') AND member_role <> 'operator' THEN
    RETURN;
  END IF;

  IF position('|' IN v.issuer) > 0 THEN RETURN; END IF;
  ref := encode(aegis_crypto.digest(convert_to('principal-v1|' || v.issuer || '|' || v.subject, 'UTF8'), 'sha256'), 'hex');

  RETURN QUERY SELECT v.tenant_id::uuid, v.issuer, v.subject, ref, member_role, v.purpose, v.expires_at;
END;
$$;

-- 2. Schema additions (additive columns and constraints).
ALTER TABLE aegis.workflow_executions
  ADD COLUMN started_by_ref text CHECK (started_by_ref IS NULL OR started_by_ref ~ '^[0-9a-f]{64}$'),
  ADD COLUMN started_by_issuer text CHECK (started_by_issuer IS NULL OR length(started_by_issuer) BETWEEN 1 AND 255),
  ADD COLUMN started_by_subject text CHECK (started_by_subject IS NULL OR length(started_by_subject) BETWEEN 1 AND 255),
  ADD COLUMN cancel_requested_by_ref text CHECK (cancel_requested_by_ref IS NULL OR cancel_requested_by_ref ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT workflow_executions_tenant_execution_key UNIQUE (tenant_id, execution_id);

ALTER TABLE aegis.workflow_checkpoints
  ADD COLUMN actor_ref text CHECK (actor_ref IS NULL OR actor_ref ~ '^[0-9a-f]{64}$');

ALTER TABLE aegis.tool_approvals
  ADD COLUMN execution_id uuid,
  ADD COLUMN requested_by_ref text CHECK (requested_by_ref IS NULL OR requested_by_ref ~ '^[0-9a-f]{64}$'),
  ADD COLUMN decided_by_ref text CHECK (decided_by_ref IS NULL OR decided_by_ref ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT tool_approvals_execution_fk FOREIGN KEY (tenant_id, execution_id)
    REFERENCES aegis.workflow_executions (tenant_id, execution_id),
  -- An approval is bound to an execution and a requester together, or it is a historical record with neither.
  ADD CONSTRAINT tool_approvals_binding_pair CHECK ((execution_id IS NULL) = (requested_by_ref IS NULL)),
  ADD CONSTRAINT tool_approvals_no_self_decision CHECK (decided_by_ref IS NULL OR requested_by_ref IS NULL OR decided_by_ref <> requested_by_ref),
  ADD CONSTRAINT tool_approvals_decision_ref_state CHECK (decided_by_ref IS NULL OR status IN ('approved', 'rejected', 'consumed')),
  -- Not validated against historical rows; enforced for every new or changed row.
  ADD CONSTRAINT tool_approvals_decider_recorded CHECK (status NOT IN ('approved', 'rejected', 'consumed') OR execution_id IS NULL
    OR decided_by_ref IS NOT NULL) NOT VALID,
  ADD CONSTRAINT tool_approvals_consumed_bound CHECK (status <> 'consumed' OR execution_id IS NOT NULL) NOT VALID;

-- The subject-only check from migration 007 (approver subject must differ from requester subject) cannot express identity: the same subject
-- under another issuer is a different principal. Self-decision is enforced by principal reference (tool_approvals_no_self_decision).
-- The constraint is found by its definition, so its generated name is not assumed.
DO $$
DECLARE
  c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
   WHERE conrelid = 'aegis.tool_approvals'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%approved_by <> requested_by%';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE aegis.tool_approvals DROP CONSTRAINT %I', c);
  END IF;
END
$$;

-- Verifier-side reads of the owner (definer triggers and functions). The owner's policies are invisible to the application login.
CREATE POLICY wf_execution_verifier_read ON aegis.workflow_executions FOR SELECT TO aegis_authority_owner USING (true);
CREATE POLICY wf_checkpoint_verifier_read ON aegis.workflow_checkpoints FOR SELECT TO aegis_authority_owner USING (true);
CREATE POLICY tool_approval_verifier_read ON aegis.tool_approvals FOR SELECT TO aegis_authority_owner USING (true);
GRANT SELECT ON aegis.workflow_executions, aegis.workflow_checkpoints, aegis.tool_approvals TO aegis_authority_owner;

-- 3. Remove the tenant-setting policies. They are the only policies on these tables that read aegis.tenant_id.
DROP POLICY workflow_execution_tenant_read ON aegis.workflow_executions;
DROP POLICY workflow_execution_tenant_insert ON aegis.workflow_executions;
DROP POLICY workflow_execution_tenant_update ON aegis.workflow_executions;
DROP POLICY workflow_checkpoint_tenant_read ON aegis.workflow_checkpoints;
DROP POLICY workflow_checkpoint_tenant_insert ON aegis.workflow_checkpoints;
DROP POLICY tool_approval_tenant_read ON aegis.tool_approvals;
DROP POLICY tool_approval_tenant_insert ON aegis.tool_approvals;
DROP POLICY tool_approval_tenant_update ON aegis.tool_approvals;
DROP POLICY rate_limit_buckets_tenant ON aegis.rate_limit_buckets;

-- 4. Workflow executions. Reads are tenant-wide for the read purpose (intended status visibility). Drive and requeue are narrower.
CREATE POLICY wf_read_tenant ON aegis.workflow_executions FOR SELECT TO aegis_app
  USING (EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_read') g WHERE g.tenant_id = workflow_executions.tenant_id));
CREATE POLICY wf_read_starter ON aegis.workflow_executions FOR SELECT TO aegis_app
  USING (EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_drive') g
                  WHERE g.tenant_id = workflow_executions.tenant_id AND g.principal_ref = workflow_executions.started_by_ref));
CREATE POLICY wf_read_operator ON aegis.workflow_executions FOR SELECT TO aegis_app
  USING (EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_requeue') g WHERE g.tenant_id = workflow_executions.tenant_id));

CREATE POLICY wf_insert_start ON aegis.workflow_executions FOR INSERT TO aegis_app
  WITH CHECK (EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_start') g
                       WHERE g.tenant_id = workflow_executions.tenant_id AND g.principal_ref = workflow_executions.started_by_ref)
              AND state = 'pending' AND version = 0 AND attempts = 0 AND lease_owner IS NULL AND approval_id IS NULL
              AND NOT approval_granted AND NOT cancel_requested AND last_error_class IS NULL
              AND cancel_requested_by_ref IS NULL AND cancel_requested_by IS NULL AND cancel_reason IS NULL);

-- Drive: only the principal that started the execution, and never a row whose starter is unknown (legacy rows fail closed).
CREATE POLICY wf_update_starter ON aegis.workflow_executions FOR UPDATE TO aegis_app
  USING (EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_drive') g
                  WHERE g.tenant_id = workflow_executions.tenant_id AND g.principal_ref = workflow_executions.started_by_ref))
  WITH CHECK (EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_drive') g
                       WHERE g.tenant_id = workflow_executions.tenant_id AND g.principal_ref = workflow_executions.started_by_ref));
-- Recovery: an operator may move a failed execution to retry_wait. It never changes the starter (the column is not granted).
CREATE POLICY wf_update_recovery ON aegis.workflow_executions FOR UPDATE TO aegis_app
  USING (state = 'failed' AND EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_requeue') g
                                       WHERE g.tenant_id = workflow_executions.tenant_id))
  WITH CHECK (state = 'retry_wait' AND EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_requeue') g
                                                WHERE g.tenant_id = workflow_executions.tenant_id));

-- 5. Checkpoints: append-only (migration 008). Inserted by the starter's drive or by an operator recovery, never otherwise.
CREATE POLICY wfc_read ON aegis.workflow_checkpoints FOR SELECT TO aegis_app
  USING (EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_read') g WHERE g.tenant_id = workflow_checkpoints.tenant_id));
CREATE POLICY wfc_insert ON aegis.workflow_checkpoints FOR INSERT TO aegis_app
  WITH CHECK (EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_drive') g
                        JOIN aegis.workflow_executions e ON e.tenant_id = g.tenant_id AND e.started_by_ref = g.principal_ref
                       WHERE g.tenant_id = workflow_checkpoints.tenant_id AND e.execution_id = workflow_checkpoints.execution_id)
              OR EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_requeue') g WHERE g.tenant_id = workflow_checkpoints.tenant_id));

-- 6. Tool approvals. Reads are tenant-wide for the three roles that handle them. Writes are narrow.
CREATE POLICY ap_read ON aegis.tool_approvals FOR SELECT TO aegis_app
  USING (EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_read') g WHERE g.tenant_id = tool_approvals.tenant_id)
      OR EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_drive') g WHERE g.tenant_id = tool_approvals.tenant_id)
      OR EXISTS (SELECT 1 FROM aegis_authority.bound_grant('approval_decide') g WHERE g.tenant_id = tool_approvals.tenant_id));

-- A request is created by the execution's starter, for an execution that is running under it.
CREATE POLICY ap_insert_request ON aegis.tool_approvals FOR INSERT TO aegis_app
  WITH CHECK (status = 'pending' AND decided_by_ref IS NULL AND approved_by IS NULL AND decided_at IS NULL AND consumed_at IS NULL
              AND EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_drive') g
                            JOIN aegis.workflow_executions e ON e.tenant_id = g.tenant_id AND e.started_by_ref = g.principal_ref
                           WHERE g.tenant_id = tool_approvals.tenant_id AND e.execution_id = tool_approvals.execution_id
                             AND e.state = 'running'));

-- A decision is made by an operator who is not the requester, before expiry, on a bound pending request.
CREATE POLICY ap_decide ON aegis.tool_approvals FOR UPDATE TO aegis_app
  USING (status = 'pending' AND requested_by_ref IS NOT NULL AND expires_at > clock_timestamp()
         AND EXISTS (SELECT 1 FROM aegis_authority.bound_grant('approval_decide') g
                      WHERE g.tenant_id = tool_approvals.tenant_id AND g.principal_ref <> tool_approvals.requested_by_ref))
  WITH CHECK (status IN ('approved', 'rejected')
         AND EXISTS (SELECT 1 FROM aegis_authority.bound_grant('approval_decide') g
                      WHERE g.tenant_id = tool_approvals.tenant_id AND g.principal_ref <> tool_approvals.requested_by_ref));

-- Consumption is made by the requester's own drive, for the execution the approval is bound to, while that execution is still live.
CREATE POLICY ap_consume ON aegis.tool_approvals FOR UPDATE TO aegis_app
  USING (status = 'approved' AND execution_id IS NOT NULL AND expires_at > clock_timestamp()
         AND EXISTS (SELECT 1 FROM aegis_authority.bound_grant('workflow_drive') g
                       JOIN aegis.workflow_executions e ON e.tenant_id = g.tenant_id AND e.started_by_ref = g.principal_ref
                      WHERE g.tenant_id = tool_approvals.tenant_id AND g.principal_ref = tool_approvals.requested_by_ref
                        AND e.execution_id = tool_approvals.execution_id AND e.state IN ('pending', 'retry_wait', 'running')))
  WITH CHECK (status = 'consumed');

REVOKE ALL ON TABLE aegis.tool_approvals FROM PUBLIC, aegis_app;
GRANT SELECT ON aegis.tool_approvals TO aegis_app;
GRANT INSERT (tenant_id, tool_name, action_digest, status, requested_by, requested_by_ref, execution_id, expires_at)
  ON aegis.tool_approvals TO aegis_app;
GRANT UPDATE (status, approved_by, decided_by_ref, decided_at, consumed_at) ON aegis.tool_approvals TO aegis_app;

-- Workflow grants for the new columns. The starter and the cancellation actor are written only by the triggers below.
REVOKE ALL ON TABLE aegis.workflow_executions FROM PUBLIC, aegis_app;
REVOKE ALL ON TABLE aegis.workflow_checkpoints FROM PUBLIC, aegis_app;
GRANT SELECT ON aegis.workflow_executions TO aegis_app;
GRANT INSERT (tenant_id, idempotency_key, state, max_attempts, correlation_id, started_by_ref, started_by_issuer, started_by_subject)
  ON aegis.workflow_executions TO aegis_app;
GRANT UPDATE (state, attempts, next_attempt_at, lease_owner, lease_expires_at, version, last_error_class, updated_at, approval_id,
              cancel_requested, approval_granted, cancel_requested_by, cancel_requested_by_ref, cancel_reason)
  ON aegis.workflow_executions TO aegis_app;
GRANT SELECT ON aegis.workflow_checkpoints TO aegis_app;
GRANT INSERT (execution_id, tenant_id, seq, state, attempts, actor, actor_ref, reason) ON aegis.workflow_checkpoints TO aegis_app;

-- 7. Database-derived identity, time and transition rules for workflow executions.
CREATE FUNCTION aegis.workflow_execution_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  approval record;
  legal boolean;
  requeue boolean := OLD.state = 'failed';
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO g FROM aegis_authority.bound_grant('workflow_start') x WHERE x.tenant_id = NEW.tenant_id LIMIT 1;
    IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'workflow authority refused' USING ERRCODE = '42501'; END IF;
    IF NEW.started_by_ref IS NOT NULL AND NEW.started_by_ref IS DISTINCT FROM g.principal_ref THEN
      RAISE EXCEPTION 'workflow authority refused' USING ERRCODE = '42501';
    END IF;
    NEW.started_by_ref := g.principal_ref;
    NEW.started_by_issuer := g.issuer;
    NEW.started_by_subject := g.subject;
    NEW.created_at := clock_timestamp();
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
  END IF;

  -- Identity and creation fields never change.
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.execution_id IS DISTINCT FROM OLD.execution_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.max_attempts IS DISTINCT FROM OLD.max_attempts
     OR NEW.started_by_ref IS DISTINCT FROM OLD.started_by_ref OR NEW.started_by_issuer IS DISTINCT FROM OLD.started_by_issuer
     OR NEW.started_by_subject IS DISTINCT FROM OLD.started_by_subject OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'workflow execution identity is immutable' USING ERRCODE = '42501';
  END IF;
  IF OLD.state IN ('succeeded', 'cancelled') THEN
    RAISE EXCEPTION 'workflow execution is terminal' USING ERRCODE = '42501';
  END IF;

  -- Authority for the path: recovery of a failed execution, otherwise the starter's own drive.
  IF requeue THEN
    SELECT * INTO g FROM aegis_authority.bound_grant('workflow_requeue') x WHERE x.tenant_id = OLD.tenant_id LIMIT 1;
    IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'workflow authority refused' USING ERRCODE = '42501'; END IF;
    -- Recovery never mints the starter's identity and never assigns the execution to the operator. The starter must still be a member.
    IF OLD.started_by_ref IS NULL OR NOT EXISTS (SELECT 1 FROM aegis.memberships m WHERE m.tenant_id = OLD.tenant_id
         AND m.issuer = OLD.started_by_issuer AND m.subject = OLD.started_by_subject) THEN
      RAISE EXCEPTION 'workflow recovery is not available for this execution' USING ERRCODE = '42501';
    END IF;
    IF NEW.state <> 'retry_wait' OR NEW.cancel_requested IS DISTINCT FROM OLD.cancel_requested
       OR NEW.attempts IS DISTINCT FROM OLD.attempts OR NEW.approval_granted IS DISTINCT FROM OLD.approval_granted THEN
      RAISE EXCEPTION 'recovery may only requeue a failed execution' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT * INTO g FROM aegis_authority.bound_grant('workflow_drive') x
     WHERE x.tenant_id = OLD.tenant_id AND x.principal_ref = OLD.started_by_ref LIMIT 1;
    IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'workflow authority refused' USING ERRCODE = '42501'; END IF;
  END IF;

  -- Legal state transitions (the table of execution-state.ts, with recovery as the only way out of failed).
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    legal := (OLD.state, NEW.state) IN (('pending', 'running'), ('pending', 'cancelled'), ('running', 'awaiting_approval'),
      ('running', 'succeeded'), ('running', 'retry_wait'), ('running', 'failed'), ('running', 'cancelled'),
      ('awaiting_approval', 'retry_wait'), ('awaiting_approval', 'cancelled'), ('retry_wait', 'running'), ('retry_wait', 'cancelled'),
      ('failed', 'retry_wait'));
    IF NOT legal THEN RAISE EXCEPTION 'illegal workflow transition' USING ERRCODE = '42501'; END IF;
    -- Version advances by exactly one on every state change, and by none otherwise.
    IF NEW.version IS DISTINCT FROM OLD.version + 1 THEN RAISE EXCEPTION 'stale workflow version' USING ERRCODE = '42501'; END IF;
  ELSIF NEW.version IS DISTINCT FROM OLD.version THEN
    RAISE EXCEPTION 'workflow version changes only with a state change' USING ERRCODE = '42501';
  END IF;

  -- Attempts only move forward by at most one and never past the stored budget.
  IF NEW.attempts < OLD.attempts OR NEW.attempts > OLD.attempts + 1 OR NEW.attempts > NEW.max_attempts THEN
    RAISE EXCEPTION 'workflow attempt count is out of bounds' USING ERRCODE = '42501';
  END IF;

  -- Approval wait: a request is bound to a pending approval of this execution; a grant needs an approved one; a rejection needs a
  -- rejected one or one that has expired.
  IF NEW.approval_id IS DISTINCT FROM OLD.approval_id THEN
    IF NEW.approval_id IS NULL OR OLD.state <> 'running' OR NEW.state <> 'awaiting_approval' THEN
      RAISE EXCEPTION 'approval reference may only be set by an approval request' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM aegis.tool_approvals a WHERE a.approval_id = NEW.approval_id AND a.tenant_id = NEW.tenant_id
                    AND a.execution_id = NEW.execution_id AND a.status = 'pending') THEN
      RAISE EXCEPTION 'approval reference is not a pending approval of this execution' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.approval_granted AND NOT OLD.approval_granted THEN
    SELECT * INTO approval FROM aegis.tool_approvals a WHERE a.approval_id = NEW.approval_id AND a.execution_id = NEW.execution_id
      AND a.tenant_id = NEW.tenant_id;
    IF NOT FOUND OR approval.status <> 'approved' OR OLD.state <> 'awaiting_approval' THEN
      RAISE EXCEPTION 'approval grant is not backed by an approved approval' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.state = 'cancelled' AND OLD.state = 'awaiting_approval' THEN
    SELECT * INTO approval FROM aegis.tool_approvals a WHERE a.approval_id = OLD.approval_id AND a.execution_id = NEW.execution_id;
    IF NOT FOUND OR NOT (approval.status = 'rejected' OR (approval.status = 'pending' AND approval.expires_at <= clock_timestamp())) THEN
      RAISE EXCEPTION 'approval cancellation is not backed by a rejection or expiry' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Cancellation: the flag only goes from false to true, once; the first requester's identity is derived and kept.
  IF NEW.cancel_requested IS DISTINCT FROM OLD.cancel_requested AND (OLD.cancel_requested OR NOT NEW.cancel_requested) THEN
    RAISE EXCEPTION 'cancellation flag changes only from false to true' USING ERRCODE = '42501';
  END IF;
  IF OLD.cancel_requested_by_ref IS NOT NULL AND NEW.cancel_requested_by_ref IS DISTINCT FROM OLD.cancel_requested_by_ref THEN
    RAISE EXCEPTION 'cancellation requester is immutable' USING ERRCODE = '42501';
  END IF;
  IF OLD.cancel_requested_by_ref IS NULL AND NEW.cancel_requested_by_ref IS NOT NULL THEN
    IF NEW.cancel_requested_by_ref IS DISTINCT FROM g.principal_ref OR NOT NEW.cancel_requested THEN
      RAISE EXCEPTION 'cancellation requester must be the verified starter' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.cancel_requested AND NOT OLD.cancel_requested AND NEW.cancel_requested_by_ref IS NULL THEN
    NEW.cancel_requested_by_ref := g.principal_ref;
    NEW.cancel_requested_by := g.subject;
  END IF;

  -- Lease holder binding. A change to a held lease, or a claim, must be made by the holder that names itself in this transaction
  -- (aegis.lease_owner, set by the driver to its own per-attempt owner value). A principal's direct statement that does not name the holder
  -- cannot move an attempt, even with a valid drive assertion.
  IF (OLD.lease_owner IS NOT NULL AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.lease_owner IS DISTINCT FROM OLD.lease_owner
        OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at))
     OR (OLD.lease_owner IS NULL AND NEW.lease_owner IS NOT NULL) THEN
    IF NULLIF(current_setting('aegis.lease_owner', true), '') IS DISTINCT FROM COALESCE(OLD.lease_owner, NEW.lease_owner) THEN
      RAISE EXCEPTION 'workflow lease holder is not asserted' USING ERRCODE = '42501';
    END IF;
  END IF;
  -- An attempt starts or completes only under a valid lease. Cancellation and approval resolution need no lease.
  IF NEW.state IS DISTINCT FROM OLD.state AND (
       (OLD.state IN ('pending', 'retry_wait') AND NEW.state = 'running')
    OR (OLD.state = 'running' AND NEW.state IN ('succeeded', 'failed', 'retry_wait', 'awaiting_approval'))) THEN
    IF OLD.lease_owner IS NULL OR OLD.lease_expires_at IS NULL OR OLD.lease_expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'workflow attempt requires a valid lease' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Leases are held in database time. A claim needs a free lease; a holder may release or extend only while its lease is valid.
  IF NEW.lease_owner IS DISTINCT FROM OLD.lease_owner THEN
    IF NEW.lease_owner IS NOT NULL THEN
      IF OLD.lease_owner IS NOT NULL AND (OLD.lease_expires_at IS NULL OR OLD.lease_expires_at > clock_timestamp()) THEN
        RAISE EXCEPTION 'workflow lease is held' USING ERRCODE = '42501';
      END IF;
      IF OLD.state NOT IN ('pending', 'retry_wait', 'running') OR NEW.lease_expires_at IS NULL OR NEW.lease_expires_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'workflow lease is not claimable' USING ERRCODE = '42501';
      END IF;
    ELSE
      IF OLD.lease_expires_at IS NULL OR OLD.lease_expires_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'workflow lease is not held' USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSIF OLD.lease_owner IS NOT NULL AND NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at THEN
    IF OLD.lease_expires_at <= clock_timestamp() OR NEW.lease_expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'workflow lease is not valid' USING ERRCODE = '42501';
    END IF;
  END IF;

  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
ALTER FUNCTION aegis.workflow_execution_guard() OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis.workflow_execution_guard() FROM PUBLIC;
CREATE TRIGGER workflow_execution_guard_insert BEFORE INSERT ON aegis.workflow_executions
  FOR EACH ROW EXECUTE FUNCTION aegis.workflow_execution_guard();
CREATE TRIGGER workflow_execution_guard_update BEFORE UPDATE ON aegis.workflow_executions
  FOR EACH ROW EXECUTE FUNCTION aegis.workflow_execution_guard();

-- 8. Checkpoints: written only for the execution's current state, version and attempt count, so a checkpoint cannot be fabricated.
CREATE FUNCTION aegis.workflow_checkpoint_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
  g aegis_authority.grant_t;
BEGIN
  SELECT * INTO e FROM aegis.workflow_executions x WHERE x.execution_id = NEW.execution_id AND x.tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'workflow checkpoint refused' USING ERRCODE = '42501'; END IF;
  IF NEW.state IS DISTINCT FROM e.state OR NEW.seq IS DISTINCT FROM e.version OR NEW.attempts IS DISTINCT FROM e.attempts THEN
    RAISE EXCEPTION 'workflow checkpoint does not match the execution' USING ERRCODE = '42501';
  END IF;
  IF e.state = 'cancelled' AND NEW.actor IS NOT NULL THEN
    -- The cancellation checkpoint names the requester recorded on the execution, never a value from the caller.
    IF NEW.actor IS DISTINCT FROM e.cancel_requested_by THEN RAISE EXCEPTION 'workflow checkpoint actor refused' USING ERRCODE = '42501'; END IF;
    NEW.actor_ref := e.cancel_requested_by_ref;
  ELSIF NEW.actor IS NOT NULL THEN
    -- An operator recovery names the verified operator.
    SELECT * INTO g FROM aegis_authority.bound_grant('workflow_requeue') x WHERE x.tenant_id = NEW.tenant_id LIMIT 1;
    IF g.tenant_id IS NULL OR NEW.actor IS DISTINCT FROM g.subject THEN
      RAISE EXCEPTION 'workflow checkpoint actor refused' USING ERRCODE = '42501';
    END IF;
    NEW.actor_ref := g.principal_ref;
  ELSIF NEW.actor_ref IS NOT NULL OR NEW.reason IS NOT NULL THEN
    RAISE EXCEPTION 'workflow checkpoint actor refused' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION aegis.workflow_checkpoint_guard() OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis.workflow_checkpoint_guard() FROM PUBLIC;
CREATE TRIGGER workflow_checkpoint_guard_insert BEFORE INSERT ON aegis.workflow_checkpoints
  FOR EACH ROW EXECUTE FUNCTION aegis.workflow_checkpoint_guard();

-- 9. Idempotent start lookup. It reveals an execution only to the principal that started it; any other principal gets a conflict.
CREATE FUNCTION aegis_authority.workflow_find_start(p_key text)
RETURNS TABLE (execution_id uuid, owned boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
BEGIN
  SELECT * INTO g FROM aegis_authority.bound_grant('workflow_start') x LIMIT 1;
  IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501'; END IF;
  RETURN QUERY SELECT e.execution_id, true FROM aegis.workflow_executions e
    WHERE e.tenant_id = g.tenant_id AND e.idempotency_key = p_key AND e.started_by_ref = g.principal_ref;
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::uuid, false;
  END IF;
END;
$$;
ALTER FUNCTION aegis_authority.workflow_find_start(text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.workflow_find_start(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.workflow_find_start(text) TO aegis_app;

-- Recovery eligibility: the starter must still be a current member of the tenant. Otherwise recovery is refused (fail closed).
CREATE FUNCTION aegis_authority.workflow_recoverable(p_execution uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
BEGIN
  SELECT * INTO g FROM aegis_authority.bound_grant('workflow_requeue') x LIMIT 1;
  IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501'; END IF;
  RETURN EXISTS (
    SELECT 1 FROM aegis.workflow_executions e
     JOIN aegis.memberships m ON m.tenant_id = e.tenant_id AND m.issuer = e.started_by_issuer AND m.subject = e.started_by_subject
    WHERE e.execution_id = p_execution AND e.tenant_id = g.tenant_id AND e.state = 'failed' AND e.started_by_ref IS NOT NULL
      AND e.cancel_requested = false);
END;
$$;
ALTER FUNCTION aegis_authority.workflow_recoverable(uuid) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.workflow_recoverable(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.workflow_recoverable(uuid) TO aegis_app;

-- 10. Approval integrity: identity, decision and consumption are derived from the database, and transitions are checked.
CREATE OR REPLACE FUNCTION aegis.enforce_tool_approval_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO g FROM aegis_authority.bound_grant('workflow_drive') x WHERE x.tenant_id = NEW.tenant_id LIMIT 1;
    IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'tool approval authority refused' USING ERRCODE = '42501'; END IF;
    IF NEW.requested_by_ref IS NOT NULL AND NEW.requested_by_ref IS DISTINCT FROM g.principal_ref THEN
      RAISE EXCEPTION 'tool approval authority refused' USING ERRCODE = '42501';
    END IF;
    IF NEW.requested_by IS DISTINCT FROM g.subject THEN RAISE EXCEPTION 'tool approval authority refused' USING ERRCODE = '42501'; END IF;
    NEW.requested_by_ref := g.principal_ref;
    NEW.created_at := clock_timestamp();
    -- Bounded lifetime, measured by the database clock: at most one hour from creation.
    IF NEW.expires_at <= clock_timestamp() OR NEW.expires_at > clock_timestamp() + interval '1 hour' THEN
      RAISE EXCEPTION 'tool approval lifetime is out of bounds' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- Identity is immutable after creation.
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.tool_name IS DISTINCT FROM OLD.tool_name
     OR NEW.action_digest IS DISTINCT FROM OLD.action_digest OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.requested_by_ref IS DISTINCT FROM OLD.requested_by_ref OR NEW.execution_id IS DISTINCT FROM OLD.execution_id
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'tool approval identity is immutable' USING ERRCODE = '42501';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF (OLD.status, NEW.status) NOT IN (('pending', 'approved'), ('pending', 'rejected'), ('approved', 'consumed')) THEN
      RAISE EXCEPTION 'illegal tool approval transition' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') THEN
    -- Decision: the decider is the verified operator, not the requester, and the approval is still in time (database clock).
    IF OLD.requested_by_ref IS NULL OR OLD.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'tool approval cannot be decided' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO g FROM aegis_authority.bound_grant('approval_decide') x WHERE x.tenant_id = OLD.tenant_id LIMIT 1;
    IF g.tenant_id IS NULL OR g.principal_ref = OLD.requested_by_ref THEN
      RAISE EXCEPTION 'tool approval decider refused' USING ERRCODE = '42501';
    END IF;
    NEW.decided_by_ref := g.principal_ref;
    NEW.decided_at := clock_timestamp();
    NEW.approved_by := CASE WHEN NEW.status = 'approved' THEN g.subject ELSE NULL END;
    RETURN NEW;
  END IF;

  IF OLD.status = 'approved' AND NEW.status = 'consumed' THEN
    -- Consumption: the requester's live execution; the approval was not consumed before and is still in time.
    IF OLD.expires_at <= clock_timestamp() OR OLD.execution_id IS NULL OR OLD.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'tool approval cannot be consumed' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM aegis.workflow_executions e WHERE e.execution_id = OLD.execution_id AND e.tenant_id = OLD.tenant_id
                    AND e.started_by_ref = OLD.requested_by_ref AND e.state IN ('pending', 'retry_wait', 'running')) THEN
      RAISE EXCEPTION 'tool approval execution is not live for its requester' USING ERRCODE = '42501';
    END IF;
    NEW.consumed_at := clock_timestamp();
    RETURN NEW;
  END IF;

  -- No other change is permitted, and decision or consumption metadata never changes once recorded.
  IF NEW.decided_by_ref IS DISTINCT FROM OLD.decided_by_ref OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
    RAISE EXCEPTION 'tool approval decision is immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION aegis.enforce_tool_approval_transition() OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis.enforce_tool_approval_transition() FROM PUBLIC;
DROP TRIGGER tool_approval_transition ON aegis.tool_approvals;
CREATE TRIGGER tool_approval_transition BEFORE INSERT OR UPDATE ON aegis.tool_approvals
  FOR EACH ROW EXECUTE FUNCTION aegis.enforce_tool_approval_transition();

-- 11. Rate limiting. Owner-controlled configuration and registered buckets. The application login has no table privilege at all.
CREATE TABLE aegis_authority.rate_limit_policy (
  policy_id smallint PRIMARY KEY CHECK (policy_id = 1),
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 10000),
  refill_per_second double precision NOT NULL CHECK (refill_per_second > 0 AND refill_per_second <= 10000)
);
INSERT INTO aegis_authority.rate_limit_policy (policy_id, capacity, refill_per_second) VALUES (1, 60, 20);
ALTER TABLE aegis_authority.rate_limit_policy OWNER TO aegis_authority_owner;

CREATE TABLE aegis_authority.rate_limit_bucket_keys (
  bucket_key text PRIMARY KEY CHECK (bucket_key ~ '^[a-z][a-z0-9_-]{0,127}$'),
  active boolean NOT NULL DEFAULT true
);
INSERT INTO aegis_authority.rate_limit_bucket_keys (bucket_key) VALUES ('triage-agent');
ALTER TABLE aegis_authority.rate_limit_bucket_keys OWNER TO aegis_authority_owner;
GRANT SELECT ON aegis_authority.rate_limit_policy, aegis_authority.rate_limit_bucket_keys TO aegis_authority_owner;

REVOKE ALL ON TABLE aegis.rate_limit_buckets FROM PUBLIC, aegis_app;
CREATE POLICY rate_limit_buckets_verifier ON aegis.rate_limit_buckets FOR ALL TO aegis_authority_owner USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON aegis.rate_limit_buckets TO aegis_authority_owner;

CREATE FUNCTION aegis_authority.take_rate_token(p_bucket text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  pol record;
  allowed boolean;
BEGIN
  SELECT * INTO g FROM aegis_authority.bound_grant('rate_limit_take') x LIMIT 1;
  IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501'; END IF;
  IF p_bucket IS NULL OR NOT EXISTS (SELECT 1 FROM aegis_authority.rate_limit_bucket_keys k WHERE k.bucket_key = p_bucket AND k.active) THEN
    RAISE EXCEPTION 'rate limit bucket is not registered' USING ERRCODE = '42501';
  END IF;
  SELECT p.capacity, p.refill_per_second INTO pol FROM aegis_authority.rate_limit_policy p WHERE p.policy_id = 1;
  -- One conditional upsert per take, in database time. Refill is bounded by capacity. Concurrent takes serialise on the row.
  WITH upserted AS (
    INSERT INTO aegis.rate_limit_buckets AS b (tenant_id, bucket_key, tokens, updated_at)
    VALUES (g.tenant_id, p_bucket, pol.capacity - 1, clock_timestamp())
    ON CONFLICT (tenant_id, bucket_key) DO UPDATE
      SET tokens = LEAST(pol.capacity, b.tokens + GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - b.updated_at))) * pol.refill_per_second) - 1,
          updated_at = clock_timestamp()
      WHERE LEAST(pol.capacity, b.tokens + GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - b.updated_at))) * pol.refill_per_second) >= 1
    RETURNING 1
  )
  SELECT count(*) > 0 INTO allowed FROM upserted;
  RETURN allowed;
END;
$$;
ALTER FUNCTION aegis_authority.take_rate_token(text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.take_rate_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.take_rate_token(text) TO aegis_app;

