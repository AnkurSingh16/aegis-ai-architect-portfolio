-- P8 Phase B1.5 remediation: migration 034. Additive. Migrations 001-033 are not changed.
--
-- Corrections to migration 033 after the first B1.5 CI run:
--  R2  Workflow creation is one narrowly scoped definer operation (workflow_create_execution). The application login loses direct INSERT.
--      It derives tenant and starter from the bound workflow_start grant, applies the creation defaults, and resolves an idempotency
--      collision without disclosing another principal's execution.
--  R3  Lease authority. A claim is a definer operation (workflow_claim) that issues a random capability; only its SHA-256 digest is stored, in
--      an owner-only table that the application login cannot read. Changing a held lease, renewing it, or taking over an expired one requires
--      the capability token in this transaction. A principal's drive assertion alone, a guessed owner string, or a substituted setting does not
--      authorise an attempt.
--  R4  Approval mutation. The application login loses direct INSERT and UPDATE on tool_approvals. Request, decision and consumption are
--      definer operations with exact checks. The consumption branch of the trigger now also keeps the recorded decision metadata immutable.
--  R5  Checkpoints are written by an AFTER UPDATE trigger in the same statement as the state change, with actor and reason derived from the
--      execution row. The application login loses direct INSERT on checkpoints. Explicit cancellation of an awaiting execution no longer depends
--      on a rejection or an expiry.
--  Recovery writes only its own fields (state, version, next attempt, recovery reason and derived recovery actor).

-- 1. Columns.
ALTER TABLE aegis.workflow_executions
  ADD COLUMN recovery_reason text CHECK (recovery_reason IS NULL OR length(recovery_reason) BETWEEN 1 AND 500),
  ADD COLUMN recovery_by_ref text CHECK (recovery_by_ref IS NULL OR recovery_by_ref ~ '^[0-9a-f]{64}$'),
  ADD COLUMN recovery_by_subject text CHECK (recovery_by_subject IS NULL OR length(recovery_by_subject) BETWEEN 1 AND 255);

-- Owner-only lease capability. No application privilege at all.
CREATE TABLE aegis_authority.workflow_lease_capabilities (
  execution_id uuid PRIMARY KEY REFERENCES aegis.workflow_executions (execution_id),
  tenant_id uuid NOT NULL,
  token_digest text NOT NULL CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  issued_txid text NOT NULL,
  issued_at timestamptz NOT NULL
);
ALTER TABLE aegis_authority.workflow_lease_capabilities OWNER TO aegis_authority_owner;
REVOKE ALL ON TABLE aegis_authority.workflow_lease_capabilities FROM PUBLIC;

-- 2. Owner access for the definer operations (the owner is subject to row level security like any other role).
GRANT INSERT, UPDATE ON aegis.workflow_executions, aegis.workflow_checkpoints, aegis.tool_approvals TO aegis_authority_owner;
CREATE POLICY wf_insert_verifier ON aegis.workflow_executions FOR INSERT TO aegis_authority_owner WITH CHECK (true);
CREATE POLICY wf_update_verifier ON aegis.workflow_executions FOR UPDATE TO aegis_authority_owner USING (true) WITH CHECK (true);
CREATE POLICY wfc_insert_verifier ON aegis.workflow_checkpoints FOR INSERT TO aegis_authority_owner WITH CHECK (true);
CREATE POLICY tool_approval_insert_verifier ON aegis.tool_approvals FOR INSERT TO aegis_authority_owner WITH CHECK (true);
CREATE POLICY tool_approval_update_verifier ON aegis.tool_approvals FOR UPDATE TO aegis_authority_owner USING (true) WITH CHECK (true);

-- 3. Remove the direct application mutation paths that 033 left in place.
DROP POLICY wf_insert_start ON aegis.workflow_executions;
DROP POLICY wfc_insert ON aegis.workflow_checkpoints;
DROP POLICY ap_insert_request ON aegis.tool_approvals;
DROP POLICY ap_decide ON aegis.tool_approvals;
DROP POLICY ap_consume ON aegis.tool_approvals;
-- Table-level and column-level privileges are revoked separately; both must go.
REVOKE INSERT (tenant_id, idempotency_key, state, max_attempts, correlation_id, started_by_ref, started_by_issuer, started_by_subject)
  ON aegis.workflow_executions FROM aegis_app;
REVOKE UPDATE (cancel_requested_by_ref) ON aegis.workflow_executions FROM aegis_app;
REVOKE INSERT (execution_id, tenant_id, seq, state, attempts, actor, actor_ref, reason) ON aegis.workflow_checkpoints FROM aegis_app;
REVOKE INSERT (tenant_id, tool_name, action_digest, status, requested_by, requested_by_ref, execution_id, expires_at)
  ON aegis.tool_approvals FROM aegis_app;
REVOKE UPDATE (status, approved_by, decided_by_ref, decided_at, consumed_at) ON aegis.tool_approvals FROM aegis_app;
-- Recovery may set its own reason; nothing else is added to the application's update privileges.
GRANT UPDATE (recovery_reason) ON aegis.workflow_executions TO aegis_app;
DROP FUNCTION aegis_authority.workflow_find_start(text);

-- 4. Creation (R2). The owner inserts with ON CONFLICT DO NOTHING; the guard derives the starter from the bound grant.
CREATE FUNCTION aegis_authority.workflow_create_execution(p_key text, p_max_attempts integer, p_correlation text)
RETURNS TABLE (r_execution_id uuid, r_created boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  new_id uuid;
BEGIN
  SELECT * INTO g FROM aegis_authority.bound_grant('workflow_start') x LIMIT 1;
  IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'authority assertion refused' USING ERRCODE = '42501'; END IF;
  IF p_key IS NULL OR length(p_key) NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023'; END IF;
  IF p_max_attempts IS NULL OR p_max_attempts NOT BETWEEN 1 AND 10 THEN RAISE EXCEPTION 'invalid attempt budget' USING ERRCODE = '22023'; END IF;
  IF p_correlation IS NOT NULL AND length(p_correlation) > 128 THEN RAISE EXCEPTION 'invalid correlation id' USING ERRCODE = '22023'; END IF;

  INSERT INTO aegis.workflow_executions (tenant_id, idempotency_key, state, max_attempts, correlation_id)
  VALUES (g.tenant_id, p_key, 'pending', p_max_attempts, p_correlation)
  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
  RETURNING workflow_executions.execution_id INTO new_id;
  IF new_id IS NOT NULL THEN
    RETURN QUERY SELECT new_id, true;
    RETURN;
  END IF;

  -- Same key: the existing execution is returned only to the principal that started it. Any other holder of the key (including a historical
  -- unowned row) gets a non-disclosing conflict: no id.
  RETURN QUERY SELECT e.execution_id, false FROM aegis.workflow_executions e
    WHERE e.tenant_id = g.tenant_id AND e.idempotency_key = p_key AND e.started_by_ref = g.principal_ref;
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::uuid, false;
  END IF;
END;
$$;
ALTER FUNCTION aegis_authority.workflow_create_execution(text, integer, text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.workflow_create_execution(text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.workflow_create_execution(text, integer, text) TO aegis_app;

-- 5. Claim (R3). Locks the row, checks eligibility in database time, records the capability for this transaction, then updates the lease.
CREATE FUNCTION aegis_authority.workflow_claim(p_execution uuid, p_owner text, p_lease_ms integer)
RETURNS TABLE (r_lease_token text, r_state text, r_attempts integer, r_max_attempts integer, r_version integer,
  r_next_attempt_at timestamptz, r_cancel_requested boolean, r_approval_id uuid, r_approval_granted boolean,
  r_last_error_class text, r_correlation_id text, r_cancel_requested_by text, r_cancel_reason text, r_lease_expires_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  tok text;
  v_now timestamptz := clock_timestamp();
  v_exp timestamptz;
BEGIN
  SELECT * INTO g FROM aegis_authority.bound_grant('workflow_drive') x LIMIT 1;
  IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'workflow authority refused' USING ERRCODE = '42501'; END IF;
  IF p_lease_ms IS NULL OR p_lease_ms NOT BETWEEN 1000 AND 300000 THEN RAISE EXCEPTION 'lease duration out of bounds' USING ERRCODE = '22023'; END IF;
  IF p_owner IS NULL OR length(p_owner) NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'invalid lease owner' USING ERRCODE = '22023'; END IF;

  -- Eligibility under a row lock. A held, unexpired lease, a terminal state, a future retry or another starter yields no row.
  PERFORM 1 FROM aegis.workflow_executions e
   WHERE e.execution_id = p_execution AND e.tenant_id = g.tenant_id AND e.started_by_ref = g.principal_ref
     AND e.state IN ('pending', 'retry_wait', 'running')
     AND (e.lease_expires_at IS NULL OR e.lease_expires_at <= v_now)
     AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= v_now)
   FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  tok := encode(aegis_crypto.gen_random_bytes(32), 'hex');
  INSERT INTO aegis_authority.workflow_lease_capabilities (execution_id, tenant_id, token_digest, issued_txid, issued_at)
  VALUES (p_execution, g.tenant_id, encode(aegis_crypto.digest(convert_to(tok, 'UTF8'), 'sha256'), 'hex'), pg_current_xact_id()::text, v_now)
  ON CONFLICT (execution_id) DO UPDATE SET token_digest = EXCLUDED.token_digest, issued_txid = EXCLUDED.issued_txid, issued_at = EXCLUDED.issued_at;

  v_exp := v_now + make_interval(secs => p_lease_ms / 1000.0);
  UPDATE aegis.workflow_executions AS e SET lease_owner = p_owner, lease_expires_at = v_exp, updated_at = v_now
   WHERE e.execution_id = p_execution;

  RETURN QUERY SELECT tok, e.state, e.attempts, e.max_attempts, e.version, e.next_attempt_at, e.cancel_requested, e.approval_id,
    e.approval_granted, e.last_error_class, e.correlation_id, e.cancel_requested_by, e.cancel_reason, e.lease_expires_at
    FROM aegis.workflow_executions e WHERE e.execution_id = p_execution;
END;
$$;
ALTER FUNCTION aegis_authority.workflow_claim(uuid, text, integer) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.workflow_claim(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.workflow_claim(uuid, text, integer) TO aegis_app;

-- 6. Approval operations (R4).
-- Request: by the starter of a running execution, while the attempt holds a valid lease.
CREATE FUNCTION aegis_authority.approval_request(p_execution uuid, p_tool text, p_digest text, p_expires_at timestamptz)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  new_id uuid;
BEGIN
  SELECT * INTO g FROM aegis_authority.bound_grant('workflow_drive') x LIMIT 1;
  IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'approval authority refused' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM aegis.workflow_executions e WHERE e.execution_id = p_execution AND e.tenant_id = g.tenant_id
                  AND e.started_by_ref = g.principal_ref AND e.state = 'running' AND e.lease_expires_at > clock_timestamp()) THEN
    RAISE EXCEPTION 'approval request requires a live attempt of the requester' USING ERRCODE = '42501';
  END IF;
  INSERT INTO aegis.tool_approvals (tenant_id, execution_id, tool_name, action_digest, status, requested_by, requested_by_ref, expires_at)
  VALUES (g.tenant_id, p_execution, p_tool, p_digest, 'pending', g.subject, g.principal_ref, p_expires_at)
  RETURNING tool_approvals.approval_id INTO new_id;
  RETURN new_id;
END;
$$;
ALTER FUNCTION aegis_authority.approval_request(uuid, text, text, timestamptz) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.approval_request(uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.approval_request(uuid, text, text, timestamptz) TO aegis_app;

-- Decision: an operator who is not the requester, on a pending approval in time, for a non-terminal execution. Returns false otherwise.
CREATE FUNCTION aegis_authority.approval_decide(p_approval uuid, p_decision text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  done uuid;
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') THEN RAISE EXCEPTION 'invalid decision' USING ERRCODE = '22023'; END IF;
  SELECT * INTO g FROM aegis_authority.bound_grant('approval_decide') x LIMIT 1;
  IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'approval authority refused' USING ERRCODE = '42501'; END IF;
  UPDATE aegis.tool_approvals AS a SET status = p_decision
   WHERE a.approval_id = p_approval AND a.tenant_id = g.tenant_id AND a.status = 'pending'
     AND a.requested_by_ref IS NOT NULL AND a.requested_by_ref <> g.principal_ref AND a.expires_at > clock_timestamp()
     AND EXISTS (SELECT 1 FROM aegis.workflow_executions e WHERE e.execution_id = a.execution_id AND e.tenant_id = a.tenant_id
                  AND e.state IN ('running', 'awaiting_approval'))
  RETURNING a.approval_id INTO done;
  RETURN done IS NOT NULL;
END;
$$;
ALTER FUNCTION aegis_authority.approval_decide(uuid, text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.approval_decide(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.approval_decide(uuid, text) TO aegis_app;

-- Consumption: the requester's own live attempt, with the exact execution, tool and digest. Exactly once by the status condition.
CREATE FUNCTION aegis_authority.approval_consume(p_approval uuid, p_execution uuid, p_tool text, p_digest text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  done uuid;
BEGIN
  SELECT * INTO g FROM aegis_authority.bound_grant('workflow_drive') x LIMIT 1;
  IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'approval authority refused' USING ERRCODE = '42501'; END IF;
  UPDATE aegis.tool_approvals AS a SET status = 'consumed'
   WHERE a.approval_id = p_approval AND a.tenant_id = g.tenant_id AND a.execution_id = p_execution
     AND a.tool_name = p_tool AND a.action_digest = p_digest AND a.status = 'approved'
     AND a.requested_by_ref = g.principal_ref AND a.expires_at > clock_timestamp()
     AND EXISTS (SELECT 1 FROM aegis.workflow_executions e WHERE e.execution_id = a.execution_id AND e.tenant_id = a.tenant_id
                  AND e.started_by_ref = g.principal_ref AND e.state = 'running' AND e.lease_expires_at > clock_timestamp())
  RETURNING a.approval_id INTO done;
  RETURN done IS NOT NULL;
END;
$$;
ALTER FUNCTION aegis_authority.approval_consume(uuid, uuid, text, text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.approval_consume(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_authority.approval_consume(uuid, uuid, text, text) TO aegis_app;

-- 7. Approval trigger (R4): identity, decision and consumption metadata are all immutable once recorded, in every branch.
CREATE OR REPLACE FUNCTION aegis.enforce_tool_approval_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO g FROM aegis_authority.bound_grant('workflow_drive') x WHERE x.tenant_id = NEW.tenant_id LIMIT 1;
    IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'tool approval authority refused' USING ERRCODE = '42501'; END IF;
    IF NEW.requested_by_ref IS DISTINCT FROM g.principal_ref OR NEW.requested_by IS DISTINCT FROM g.subject THEN
      RAISE EXCEPTION 'tool approval authority refused' USING ERRCODE = '42501';
    END IF;
    NEW.created_at := clock_timestamp();
    IF NEW.expires_at <= clock_timestamp() OR NEW.expires_at > clock_timestamp() + interval '1 hour' THEN
      RAISE EXCEPTION 'tool approval lifetime is out of bounds' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.tool_name IS DISTINCT FROM OLD.tool_name
     OR NEW.action_digest IS DISTINCT FROM OLD.action_digest OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.requested_by_ref IS DISTINCT FROM OLD.requested_by_ref OR NEW.execution_id IS DISTINCT FROM OLD.execution_id
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'tool approval identity is immutable' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') THEN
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
    IF OLD.expires_at <= clock_timestamp() OR OLD.execution_id IS NULL OR OLD.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'tool approval cannot be consumed' USING ERRCODE = '42501';
    END IF;
    -- The decision metadata is the one recorded at the decision. Consumption may set only its own timestamp.
    IF NEW.decided_by_ref IS DISTINCT FROM OLD.decided_by_ref OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by THEN
      RAISE EXCEPTION 'tool approval decision is immutable' USING ERRCODE = '42501';
    END IF;
    NEW.consumed_at := clock_timestamp();
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'illegal tool approval transition' USING ERRCODE = '42501';
  END IF;
  IF NEW.decided_by_ref IS DISTINCT FROM OLD.decided_by_ref OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
    RAISE EXCEPTION 'tool approval decision is immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- 8. Execution guard (R3, R5). Replaces the 033 guard. Adds the capability-based lease rules, the explicit-cancel rule for awaiting
--    approval, and the recovery fields.
CREATE OR REPLACE FUNCTION aegis.workflow_execution_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  approval record;
  cap record;
  legal boolean;
  requeue boolean;
  holder_valid boolean;
  presented text := NULLIF(current_setting('aegis.lease_token', true), '');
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

  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.execution_id IS DISTINCT FROM OLD.execution_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.max_attempts IS DISTINCT FROM OLD.max_attempts
     OR NEW.started_by_ref IS DISTINCT FROM OLD.started_by_ref OR NEW.started_by_issuer IS DISTINCT FROM OLD.started_by_issuer
     OR NEW.started_by_subject IS DISTINCT FROM OLD.started_by_subject OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id THEN
    RAISE EXCEPTION 'workflow execution identity is immutable' USING ERRCODE = '42501';
  END IF;
  IF OLD.state IN ('succeeded', 'cancelled') THEN
    RAISE EXCEPTION 'workflow execution is terminal' USING ERRCODE = '42501';
  END IF;

  requeue := OLD.state = 'failed';
  IF requeue THEN
    SELECT * INTO g FROM aegis_authority.bound_grant('workflow_requeue') x WHERE x.tenant_id = OLD.tenant_id LIMIT 1;
    IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'workflow authority refused' USING ERRCODE = '42501'; END IF;
    -- Recovery needs a recorded starter who is still a member. It never mints the starter's identity and never assigns the execution.
    IF OLD.started_by_ref IS NULL OR NOT EXISTS (SELECT 1 FROM aegis.memberships m WHERE m.tenant_id = OLD.tenant_id
         AND m.issuer = OLD.started_by_issuer AND m.subject = OLD.started_by_subject) THEN
      RAISE EXCEPTION 'workflow recovery is not available for this execution' USING ERRCODE = '42501';
    END IF;
    IF NEW.state <> 'retry_wait' OR NEW.cancel_requested IS DISTINCT FROM OLD.cancel_requested
       OR NEW.attempts IS DISTINCT FROM OLD.attempts OR NEW.approval_granted IS DISTINCT FROM OLD.approval_granted
       OR NEW.approval_id IS DISTINCT FROM OLD.approval_id OR NEW.cancel_requested_by_ref IS DISTINCT FROM OLD.cancel_requested_by_ref
       OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason OR NEW.last_error_class IS DISTINCT FROM OLD.last_error_class THEN
      RAISE EXCEPTION 'recovery may only requeue a failed execution' USING ERRCODE = '42501';
    END IF;
    IF NEW.recovery_reason IS NULL THEN RAISE EXCEPTION 'recovery needs a reason' USING ERRCODE = '42501'; END IF;
    NEW.recovery_by_ref := g.principal_ref;
    NEW.recovery_by_subject := g.subject;
  ELSE
    SELECT * INTO g FROM aegis_authority.bound_grant('workflow_drive') x
     WHERE x.tenant_id = OLD.tenant_id AND x.principal_ref = OLD.started_by_ref LIMIT 1;
    IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'workflow authority refused' USING ERRCODE = '42501'; END IF;
    IF NEW.recovery_reason IS DISTINCT FROM OLD.recovery_reason THEN
      RAISE EXCEPTION 'recovery fields change only on recovery' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.state IS DISTINCT FROM OLD.state THEN
    legal := (OLD.state, NEW.state) IN (('pending', 'running'), ('pending', 'cancelled'), ('running', 'awaiting_approval'),
      ('running', 'succeeded'), ('running', 'retry_wait'), ('running', 'failed'), ('running', 'cancelled'),
      ('awaiting_approval', 'retry_wait'), ('awaiting_approval', 'cancelled'), ('retry_wait', 'running'), ('retry_wait', 'cancelled'),
      ('failed', 'retry_wait'));
    IF NOT legal THEN RAISE EXCEPTION 'illegal workflow transition' USING ERRCODE = '42501'; END IF;
    IF NEW.version IS DISTINCT FROM OLD.version + 1 THEN RAISE EXCEPTION 'stale workflow version' USING ERRCODE = '42501'; END IF;
  ELSIF NEW.version IS DISTINCT FROM OLD.version THEN
    RAISE EXCEPTION 'workflow version changes only with a state change' USING ERRCODE = '42501';
  END IF;

  IF NEW.attempts < OLD.attempts OR NEW.attempts > OLD.attempts + 1 OR NEW.attempts > NEW.max_attempts THEN
    RAISE EXCEPTION 'workflow attempt count is out of bounds' USING ERRCODE = '42501';
  END IF;

  -- Approval references and grants are backed by a real approval of this execution.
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
  -- Cancellation while awaiting approval: an explicit request is always honoured; a driver cancellation needs a rejection or an expiry.
  IF NEW.state = 'cancelled' AND OLD.state = 'awaiting_approval' AND NOT (NEW.cancel_requested AND NOT OLD.cancel_requested) THEN
    SELECT * INTO approval FROM aegis.tool_approvals a WHERE a.approval_id = OLD.approval_id AND a.execution_id = NEW.execution_id;
    IF NOT FOUND OR NOT (approval.status = 'rejected' OR (approval.status = 'pending' AND approval.expires_at <= clock_timestamp())) THEN
      RAISE EXCEPTION 'approval cancellation is not backed by a rejection or expiry' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.cancel_requested IS DISTINCT FROM OLD.cancel_requested AND (OLD.cancel_requested OR NOT NEW.cancel_requested) THEN
    RAISE EXCEPTION 'cancellation flag changes only from false to true' USING ERRCODE = '42501';
  END IF;
  IF OLD.cancel_requested_by_ref IS NOT NULL AND NEW.cancel_requested_by_ref IS DISTINCT FROM OLD.cancel_requested_by_ref THEN
    RAISE EXCEPTION 'cancellation requester is immutable' USING ERRCODE = '42501';
  END IF;
  IF OLD.cancel_requested_by_ref IS NULL AND NEW.cancel_requested_by_ref IS NOT NULL
     AND NOT (NEW.cancel_requested AND NOT OLD.cancel_requested) THEN
    RAISE EXCEPTION 'cancellation requester is derived' USING ERRCODE = '42501';
  END IF;
  IF NEW.cancel_requested AND NOT OLD.cancel_requested THEN
    IF NOT requeue THEN
      NEW.cancel_requested_by_ref := g.principal_ref;
      NEW.cancel_requested_by := g.subject;
    END IF;
  END IF;
  IF NEW.cancel_requested_by IS DISTINCT FROM OLD.cancel_requested_by AND NOT (NEW.cancel_requested AND NOT OLD.cancel_requested) THEN
    RAISE EXCEPTION 'cancellation requester is derived' USING ERRCODE = '42501';
  END IF;

  -- Lease authority (R3). A lease is changed only with its capability. A claim is recorded by the claim operation in this transaction.
  holder_valid := OLD.lease_owner IS NOT NULL AND OLD.lease_expires_at > clock_timestamp();
  IF NEW.lease_owner IS NOT NULL AND NEW.lease_owner IS DISTINCT FROM OLD.lease_owner THEN
    -- Claim or takeover. Never while the current lease is valid.
    IF holder_valid THEN RAISE EXCEPTION 'workflow lease is held' USING ERRCODE = '42501'; END IF;
    SELECT * INTO cap FROM aegis_authority.workflow_lease_capabilities c WHERE c.execution_id = NEW.execution_id;
    IF NOT FOUND OR cap.issued_txid IS DISTINCT FROM pg_current_xact_id()::text THEN
      RAISE EXCEPTION 'workflow lease claim is not authorised' USING ERRCODE = '42501';
    END IF;
    IF OLD.state NOT IN ('pending', 'retry_wait', 'running') OR NEW.lease_expires_at IS NULL OR NEW.lease_expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'workflow lease is not claimable' USING ERRCODE = '42501';
    END IF;
  ELSIF holder_valid AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.lease_owner IS DISTINCT FROM OLD.lease_owner
        OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at) THEN
    -- A held lease changes only for its holder, who presents the capability token of this lease.
    SELECT * INTO cap FROM aegis_authority.workflow_lease_capabilities c WHERE c.execution_id = OLD.execution_id;
    IF NOT FOUND OR presented IS NULL
       OR encode(aegis_crypto.digest(convert_to(presented, 'UTF8'), 'sha256'), 'hex') IS DISTINCT FROM cap.token_digest THEN
      RAISE EXCEPTION 'workflow lease holder is not asserted' USING ERRCODE = '42501';
    END IF;
    IF NEW.lease_owner IS NOT NULL THEN
      IF NEW.lease_expires_at < OLD.lease_expires_at OR NEW.lease_expires_at > clock_timestamp() + interval '300 seconds' THEN
        RAISE EXCEPTION 'workflow lease renewal is out of bounds' USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSIF OLD.lease_owner IS NOT NULL AND NOT holder_valid AND NEW.lease_owner IS NOT NULL
        AND NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at THEN
    -- An expired lease is renewed only through the claim operation (above), never in place.
    RAISE EXCEPTION 'expired workflow lease cannot be renewed' USING ERRCODE = '42501';
  END IF;
  -- An attempt starts or completes only under a valid lease. Cancellation and approval resolution need none.
  IF NEW.state IS DISTINCT FROM OLD.state AND (
       (OLD.state IN ('pending', 'retry_wait') AND NEW.state = 'running')
    OR (OLD.state = 'running' AND NEW.state IN ('succeeded', 'failed', 'retry_wait', 'awaiting_approval'))) THEN
    IF NOT holder_valid THEN RAISE EXCEPTION 'workflow attempt requires a valid lease' USING ERRCODE = '42501'; END IF;
  END IF;

  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

-- 9. Checkpoints (R5): written by the same statement that changes the state. The application cannot insert one.
CREATE OR REPLACE FUNCTION aegis.workflow_execution_checkpoint() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.state IS NOT DISTINCT FROM OLD.state THEN
    RETURN NULL;
  END IF;
  INSERT INTO aegis.workflow_checkpoints (execution_id, tenant_id, seq, state, attempts, actor, actor_ref, reason)
  VALUES (NEW.execution_id, NEW.tenant_id, NEW.version, NEW.state, NEW.attempts,
    CASE WHEN NEW.state = 'cancelled' THEN NEW.cancel_requested_by
         WHEN OLD.state = 'failed' AND NEW.state = 'retry_wait' THEN NEW.recovery_by_subject END,
    CASE WHEN NEW.state = 'cancelled' THEN NEW.cancel_requested_by_ref
         WHEN OLD.state = 'failed' AND NEW.state = 'retry_wait' THEN NEW.recovery_by_ref END,
    CASE WHEN NEW.state = 'cancelled' THEN NEW.cancel_reason
         WHEN OLD.state = 'failed' AND NEW.state = 'retry_wait' THEN NEW.recovery_reason END);
  RETURN NULL;
END;
$$;
ALTER FUNCTION aegis.workflow_execution_checkpoint() OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis.workflow_execution_checkpoint() FROM PUBLIC;
CREATE TRIGGER workflow_execution_checkpoint_after AFTER UPDATE ON aegis.workflow_executions
  FOR EACH ROW EXECUTE FUNCTION aegis.workflow_execution_checkpoint();

-- 10. Verifier-side visibility of the capability table is the owner only; the application has no privilege on it (checked in the verifier).
