-- P8 Phase B1.5 qualification: migration 036. Additive. Migrations 001-035 are not changed.
--
-- The driver requests an approval during a claimed attempt, before the attempt starts running (the claim is pending or retry_wait). 035
-- required running, so the first CI run refused every approval request. 036 allows the claimed attempt, in pending, retry_wait or running, to
-- request an approval and to wait for it, and to consume the approval as the current capability holder. Cancel-requested executions still lose
-- authority. A decision by a caller who is not an operator returns false rather than raising.

-- Migration 036 restates the execution guard with the approval-wait transitions from pending and retry_wait (see the header).
CREATE OR REPLACE FUNCTION aegis.workflow_execution_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  approval record;
  cap record;
  legal boolean;
  requeue boolean;
  holder_valid boolean;
  state_changed boolean;
  presented text := NULLIF(current_setting('aegis.lease_token', true), '');
  txid text := pg_current_xact_id()::text;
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
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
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
    IF OLD.started_by_ref IS NULL OR NOT EXISTS (SELECT 1 FROM aegis.memberships m WHERE m.tenant_id = OLD.tenant_id
         AND m.issuer = OLD.started_by_issuer AND m.subject = OLD.started_by_subject) THEN
      RAISE EXCEPTION 'workflow recovery is not available for this execution' USING ERRCODE = '42501';
    END IF;
    IF NEW.state <> 'retry_wait' OR NEW.cancel_requested IS DISTINCT FROM OLD.cancel_requested
       OR NEW.attempts IS DISTINCT FROM OLD.attempts OR NEW.approval_granted IS DISTINCT FROM OLD.approval_granted
       OR NEW.approval_id IS DISTINCT FROM OLD.approval_id OR NEW.cancel_requested_by_ref IS DISTINCT FROM OLD.cancel_requested_by_ref
       OR NEW.cancel_requested_by IS DISTINCT FROM OLD.cancel_requested_by
       OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason OR NEW.last_error_class IS DISTINCT FROM OLD.last_error_class
       OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id THEN
      RAISE EXCEPTION 'recovery may only requeue a failed execution' USING ERRCODE = '42501';
    END IF;
    IF NEW.recovery_reason IS NULL THEN RAISE EXCEPTION 'recovery needs a reason' USING ERRCODE = '42501'; END IF;
    -- Budget, derived here (the application cannot choose it): a recovery of an exhausted execution grants exactly one more attempt, within
    -- the absolute cap of ten. Otherwise the budget is kept. Attempts are never reset.
    IF OLD.attempts >= OLD.max_attempts THEN
      IF OLD.attempts >= 10 THEN RAISE EXCEPTION 'recovery budget is exhausted' USING ERRCODE = '42501'; END IF;
      NEW.max_attempts := OLD.attempts + 1;
    ELSE
      NEW.max_attempts := OLD.max_attempts;
    END IF;
    NEW.recovery_by_ref := g.principal_ref;
    NEW.recovery_by_subject := g.subject;
  ELSE
    SELECT * INTO g FROM aegis_authority.bound_grant('workflow_drive') x
     WHERE x.tenant_id = OLD.tenant_id AND x.principal_ref = OLD.started_by_ref LIMIT 1;
    IF g.tenant_id IS NULL THEN RAISE EXCEPTION 'workflow authority refused' USING ERRCODE = '42501'; END IF;
    IF NEW.recovery_reason IS DISTINCT FROM OLD.recovery_reason OR NEW.recovery_by_ref IS DISTINCT FROM OLD.recovery_by_ref
       OR NEW.recovery_by_subject IS DISTINCT FROM OLD.recovery_by_subject OR NEW.max_attempts IS DISTINCT FROM OLD.max_attempts THEN
      RAISE EXCEPTION 'recovery fields change only on recovery' USING ERRCODE = '42501';
    END IF;
  END IF;

  state_changed := NEW.state IS DISTINCT FROM OLD.state;
  IF state_changed THEN
    legal := (OLD.state, NEW.state) IN (('pending', 'running'), ('pending', 'cancelled'), ('running', 'awaiting_approval'), ('pending', 'awaiting_approval'), ('retry_wait', 'awaiting_approval'),
      ('running', 'succeeded'), ('running', 'retry_wait'), ('running', 'failed'), ('running', 'cancelled'),
      ('awaiting_approval', 'retry_wait'), ('awaiting_approval', 'cancelled'), ('retry_wait', 'running'), ('retry_wait', 'cancelled'),
      ('failed', 'retry_wait'));
    IF NOT legal THEN RAISE EXCEPTION 'illegal workflow transition' USING ERRCODE = '42501'; END IF;
    IF NEW.version IS DISTINCT FROM OLD.version + 1 THEN RAISE EXCEPTION 'stale workflow version' USING ERRCODE = '42501'; END IF;
  ELSIF NEW.version IS DISTINCT FROM OLD.version THEN
    RAISE EXCEPTION 'workflow version changes only with a state change' USING ERRCODE = '42501';
  END IF;

  -- Attempts move only when an attempt starts, by exactly one, within the stored budget.
  IF NEW.attempts IS DISTINCT FROM OLD.attempts THEN
    IF NOT (OLD.state IN ('pending', 'retry_wait') AND NEW.state = 'running' AND NEW.attempts = OLD.attempts + 1) THEN
      RAISE EXCEPTION 'attempt count changes only when an attempt starts' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.attempts > NEW.max_attempts THEN
    RAISE EXCEPTION 'workflow attempt count is out of bounds' USING ERRCODE = '42501';
  END IF;

  -- Fields owned by a transition change only with that transition (or with the explicit cancellation, recovery or approval rules below).
  IF NOT state_changed THEN
    IF NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at THEN
      RAISE EXCEPTION 'retry schedule changes only with a state transition' USING ERRCODE = '42501';
    END IF;
    IF NEW.last_error_class IS DISTINCT FROM OLD.last_error_class THEN
      RAISE EXCEPTION 'error classification changes only with a state transition' USING ERRCODE = '42501';
    END IF;
    IF NEW.approval_granted IS DISTINCT FROM OLD.approval_granted THEN
      RAISE EXCEPTION 'approval grant changes only with a state transition' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Approval references and grants are backed by a real approval of this execution.
  IF NEW.approval_id IS DISTINCT FROM OLD.approval_id THEN
    IF NEW.approval_id IS NULL OR OLD.state NOT IN ('pending', 'retry_wait', 'running') OR NEW.state <> 'awaiting_approval' THEN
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
  -- Cancellation while awaiting approval: an explicit request is honoured; a driver cancellation needs a rejection or an expiry.
  IF NEW.state = 'cancelled' AND OLD.state = 'awaiting_approval' AND NOT (NEW.cancel_requested AND NOT OLD.cancel_requested) THEN
    SELECT * INTO approval FROM aegis.tool_approvals a WHERE a.approval_id = OLD.approval_id AND a.execution_id = NEW.execution_id;
    IF NOT FOUND OR NOT (approval.status = 'rejected' OR (approval.status = 'pending' AND approval.expires_at <= clock_timestamp())) THEN
      RAISE EXCEPTION 'approval cancellation is not backed by a rejection or expiry' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Cancellation: the flag goes from false to true once. The requester and the reason are recorded then and never change.
  IF NEW.cancel_requested IS DISTINCT FROM OLD.cancel_requested AND (OLD.cancel_requested OR NOT NEW.cancel_requested) THEN
    RAISE EXCEPTION 'cancellation flag changes only from false to true' USING ERRCODE = '42501';
  END IF;
  IF NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason THEN
    IF OLD.cancel_reason IS NOT NULL OR NOT (NEW.cancel_requested AND NOT OLD.cancel_requested) THEN
      RAISE EXCEPTION 'cancellation reason is immutable' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF OLD.cancel_requested_by_ref IS NOT NULL AND NEW.cancel_requested_by_ref IS DISTINCT FROM OLD.cancel_requested_by_ref THEN
    RAISE EXCEPTION 'cancellation requester is immutable' USING ERRCODE = '42501';
  END IF;
  IF OLD.cancel_requested_by_ref IS NULL AND NEW.cancel_requested_by_ref IS NOT NULL
     AND NOT (NEW.cancel_requested AND NOT OLD.cancel_requested) THEN
    RAISE EXCEPTION 'cancellation requester is derived' USING ERRCODE = '42501';
  END IF;
  IF NEW.cancel_requested AND NOT OLD.cancel_requested AND NOT requeue THEN
    NEW.cancel_requested_by_ref := g.principal_ref;
    NEW.cancel_requested_by := g.subject;
  END IF;
  IF NEW.cancel_requested_by IS DISTINCT FROM OLD.cancel_requested_by
     AND NOT (NEW.cancel_requested AND NOT OLD.cancel_requested) THEN
    RAISE EXCEPTION 'cancellation requester is derived' USING ERRCODE = '42501';
  END IF;

  -- Lease authority. A claim (new owner, or a renewal of an expired lease) needs the capability this transaction recorded in the claim
  -- operation, which covers the same owner label and a different one alike.
  holder_valid := OLD.lease_owner IS NOT NULL AND OLD.lease_expires_at > clock_timestamp();
  IF NEW.lease_owner IS NOT NULL AND NOT holder_valid
     AND (NEW.lease_owner IS DISTINCT FROM OLD.lease_owner OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at
          OR OLD.lease_owner IS NULL) THEN
    SELECT * INTO cap FROM aegis_authority.workflow_lease_capabilities c WHERE c.execution_id = NEW.execution_id;
    IF NOT FOUND OR cap.issued_txid IS DISTINCT FROM txid THEN
      RAISE EXCEPTION 'workflow lease claim is not authorised' USING ERRCODE = '42501';
    END IF;
    IF OLD.state NOT IN ('pending', 'retry_wait', 'running') OR NEW.lease_expires_at IS NULL OR NEW.lease_expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'workflow lease is not claimable' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.lease_owner IS NOT NULL AND holder_valid AND NEW.lease_owner IS DISTINCT FROM OLD.lease_owner THEN
    RAISE EXCEPTION 'workflow lease is held' USING ERRCODE = '42501';
  ELSIF holder_valid AND (state_changed OR NEW.lease_owner IS DISTINCT FROM OLD.lease_owner
        OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at) THEN
    -- A held lease changes only for its holder, who presents the current capability token.
    SELECT * INTO cap FROM aegis_authority.workflow_lease_capabilities c WHERE c.execution_id = OLD.execution_id;
    IF NOT FOUND OR presented IS NULL
       OR encode(aegis_crypto.digest(convert_to(presented, 'UTF8'), 'sha256'), 'hex') IS DISTINCT FROM cap.token_digest THEN
      RAISE EXCEPTION 'workflow lease holder is not asserted' USING ERRCODE = '42501';
    END IF;
    IF NEW.lease_owner IS NOT NULL THEN
      -- The holder may set the expiry to any time from now, up to five minutes ahead. Refused otherwise.
      IF NEW.lease_expires_at <= clock_timestamp() OR NEW.lease_expires_at > clock_timestamp() + interval '300 seconds' THEN
        RAISE EXCEPTION 'workflow lease renewal is out of bounds' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  -- An attempt starts or completes only under a valid lease. Cancellation and approval resolution need none.
  IF state_changed AND (
       (OLD.state IN ('pending', 'retry_wait') AND NEW.state = 'running')
    OR (OLD.state = 'running' AND NEW.state IN ('succeeded', 'failed', 'retry_wait'))
    OR (OLD.state IN ('pending', 'retry_wait') AND NEW.state = 'awaiting_approval')) THEN
    IF NOT holder_valid THEN RAISE EXCEPTION 'workflow attempt requires a valid lease' USING ERRCODE = '42501'; END IF;
  END IF;

  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION aegis_authority.approval_lease_live(p_execution uuid, p_tenant uuid, p_starter_ref text, p_token text)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_token IS NOT NULL AND EXISTS (
    SELECT 1 FROM aegis.workflow_executions e
      JOIN aegis_authority.workflow_lease_capabilities c ON c.execution_id = e.execution_id
     WHERE e.execution_id = p_execution AND e.tenant_id = p_tenant AND e.started_by_ref = p_starter_ref
       AND c.tenant_id = p_tenant AND e.state IN ('pending', 'retry_wait', 'running') AND NOT e.cancel_requested
       AND e.lease_owner IS NOT NULL AND e.lease_expires_at > clock_timestamp()
       AND c.token_digest = encode(aegis_crypto.digest(convert_to(p_token, 'UTF8'), 'sha256'), 'hex'));
$$;
ALTER FUNCTION aegis_authority.approval_lease_live(uuid, uuid, text, text) OWNER TO aegis_authority_owner;
REVOKE ALL ON FUNCTION aegis_authority.approval_lease_live(uuid, uuid, text, text) FROM PUBLIC;

-- Decision: refused decisions (including a caller who is not an operator) return false, never an error.
CREATE OR REPLACE FUNCTION aegis_authority.approval_decide(p_approval uuid, p_decision text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  g aegis_authority.grant_t;
  v_exec uuid;
  done uuid;
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') THEN RAISE EXCEPTION 'invalid decision' USING ERRCODE = '22023'; END IF;
  SELECT * INTO g FROM aegis_authority.bound_grant('approval_decide') x LIMIT 1;
  IF g.tenant_id IS NULL THEN RETURN false; END IF;
  SELECT a.execution_id INTO v_exec FROM aegis.tool_approvals a WHERE a.approval_id = p_approval AND a.tenant_id = g.tenant_id;
  IF v_exec IS NULL THEN RETURN false; END IF;
  PERFORM 1 FROM aegis.workflow_executions e WHERE e.execution_id = v_exec FOR SHARE;
  UPDATE aegis.tool_approvals AS a SET status = p_decision
   WHERE a.approval_id = p_approval AND a.tenant_id = g.tenant_id AND a.status = 'pending'
     AND a.requested_by_ref IS NOT NULL AND a.requested_by_ref <> g.principal_ref AND a.expires_at > clock_timestamp()
     AND EXISTS (SELECT 1 FROM aegis.workflow_executions e WHERE e.execution_id = a.execution_id AND e.tenant_id = a.tenant_id
                  AND e.state IN ('pending', 'retry_wait', 'running', 'awaiting_approval') AND NOT e.cancel_requested)
  RETURNING a.approval_id INTO done;
  RETURN done IS NOT NULL;
END;
$$;
