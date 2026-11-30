import type { AuthorisedRunner } from '../auth/authority-session.js';
import { type ExecutionState, nextState as transitionTo } from './execution-state.js';

/** Postgres-backed execution state. Every lease-holding write is conditional on the lease owner and the expected version. */

export class StaleLeaseError extends Error {
  readonly name = 'StaleLeaseError';
}

/**
 * The idempotency key is already used by another principal in this tenant. The response names no execution, so the key holder cannot
 * learn or drive another principal's execution through a collision.
 */
export class IdempotencyConflictError extends Error {
  readonly name = 'IdempotencyConflictError';
}

export interface ExecutionRow {
  readonly executionId: string;
  readonly state: ExecutionState;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly version: number;
  readonly nextAttemptAt: Date | null;
  readonly cancelRequested: boolean;
  readonly approvalId: string | null;
  readonly approvalGranted: boolean;
  readonly lastErrorClass: 'retryable' | 'permanent' | 'timeout' | 'cancelled' | null;
  /** Set once, when the execution is created by the first request. Later requests with the same key do not change it. */
  readonly correlationId: string | null;
  /** Who requested cancellation, and why. Set once, by the first request. Null if no cancellation was requested. */
  readonly cancelRequestedBy: string | null;
  readonly cancelReason: string | null;
}

export interface DeadLetterRow {
  readonly executionId: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly lastErrorClass: 'retryable' | 'permanent' | 'timeout' | 'cancelled' | null;
  readonly updatedAt: Date;
}

export interface CheckpointRow {
  readonly seq: number;
  readonly state: ExecutionState;
  readonly attempts: number;
  /** Set on a cancelled checkpoint (who asked) and on an operator requeue (who asked). Null otherwise. */
  readonly actor: string | null;
  readonly reason: string | null;
}

export type ApprovalChange =
  | { readonly kind: 'keep' }
  | { readonly kind: 'request'; readonly approvalId: string }
  | { readonly kind: 'grant' }
  | { readonly kind: 'consume' };

export interface TransitionInput {
  readonly executionId: string;
  readonly tenantId: string;
  readonly owner: string;
  readonly expectedVersion: number;
  readonly state: ExecutionState;
  readonly attempts: number;
  readonly nextAttemptAt: Date | null;
  readonly lastErrorClass: 'retryable' | 'permanent' | 'timeout' | 'cancelled' | null;
  /** Keep the lease while the attempt is running; release it at every other transition. */
  readonly keepLease: boolean;
  readonly leaseExpiresAt: Date;
  readonly now: Date;
  readonly approval?: ApprovalChange;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const assertUuid = (value: string, label: string): void => {
  if (!UUID.test(value)) throw new RangeError(`${label} must be a UUID`);
};

interface ExecutionDbRow extends Record<string, unknown> {
  execution_id: string; state: ExecutionState; attempts: number; max_attempts: number; version: number;
  next_attempt_at: Date | null; cancel_requested: boolean; approval_id: string | null; approval_granted: boolean;
  last_error_class: ExecutionRow['lastErrorClass']; updated_at: Date; correlation_id: string | null;
  cancel_requested_by: string | null; cancel_reason: string | null;
}

const SELECT_EXECUTION = `execution_id, state, attempts, max_attempts, version, next_attempt_at,
  cancel_requested, approval_id, approval_granted, last_error_class, correlation_id, cancel_requested_by, cancel_reason`;

interface ClaimDbRow extends Record<string, unknown> {
  r_lease_token: string; r_state: ExecutionState; r_attempts: number; r_max_attempts: number; r_version: number;
  r_next_attempt_at: Date | null; r_cancel_requested: boolean; r_approval_id: string | null; r_approval_granted: boolean;
  r_last_error_class: ExecutionRow['lastErrorClass']; r_correlation_id: string | null; r_cancel_requested_by: string | null;
  r_cancel_reason: string | null; r_lease_expires_at: Date;
}

const toRow = (row: ExecutionDbRow): ExecutionRow => ({
  executionId: row.execution_id, state: row.state, attempts: row.attempts, maxAttempts: row.max_attempts,
  version: row.version, nextAttemptAt: row.next_attempt_at, cancelRequested: row.cancel_requested,
  approvalId: row.approval_id, approvalGranted: row.approval_granted, lastErrorClass: row.last_error_class,
  correlationId: row.correlation_id, cancelRequestedBy: row.cancel_requested_by, cancelReason: row.cancel_reason,
});

/** Approval column values for a transition. Keeps the current value unless the change says otherwise. */
function approvalColumns(change: ApprovalChange | undefined): { setId: boolean; id: string | null; setGranted: boolean; granted: boolean } {
  switch (change?.kind) {
    case 'request': return { setId: true, id: change.approvalId, setGranted: true, granted: false };
    case 'grant': return { setId: false, id: null, setGranted: true, granted: true };
    case 'consume': return { setId: false, id: null, setGranted: true, granted: false };
    default: return { setId: false, id: null, setGranted: false, granted: false };
  }
}

export type RequeueOutcome =
  | { readonly outcome: 'requeued'; readonly version: number; readonly attempts: number }
  | { readonly outcome: 'not_found' }
  | { readonly outcome: 'not_failed' }
  /** Failed, but the initiating principal is no longer a tenant member, or the execution has no recorded initiator. Fails closed. */
  | { readonly outcome: 'not_recoverable' };

/**
 * Test seams. Production passes none. afterCancelRead runs after the cancellation reads the execution and before it writes,
 * which is where a concurrent writer can change the row. The regression test uses it to reproduce the race deterministically.
 */
export interface DurableStoreHooks {
  readonly afterCancelRead?: () => Promise<void>;
}

/**
 * Execution state. Every operation runs in its own transaction, under the purpose that names it, as the verified identity the store was
 * built for. The database checks ownership, legal transitions, versions, leases and checkpoint integrity (migration 033). Times are the
 * database's: a caller-supplied time never grants a lease or an expiry.
 */
export function createDurableStore(run: AuthorisedRunner, hooks: DurableStoreHooks = {}) {
  /** Capability tokens this store instance obtained from claims, by execution. Held in memory only; never persisted or returned. */
  const leases = new Map<string, { owner: string; token: string }>();

  /**
   * The capability of this store's current attempt on an execution, for the attempt's own internal operations (approval request and
   * consumption). Undefined when the owner label does not match the claim that issued it. Never persisted, logged or returned to a client.
   */
  const leaseCapability = (executionId: string, owner: string): string | undefined => {
    const held = leases.get(executionId);
    return held !== undefined && held.owner === owner ? held.token : undefined;
  };
  return {
    /** Idempotent on (tenant, key): a repeated request returns the existing execution with created = false. */
    /**
     * Idempotent creation through one definer operation (migration 034). It returns the existing execution only to the principal that started
     * it. Any other holder of the key, including a historical unowned row, gets IdempotencyConflictError and no identifier.
     */
    async createExecution(tenantId: string, idempotencyKey: string, maxAttempts: number, correlationId: string | null = null): Promise<{ executionId: string; created: boolean }> {
      assertUuid(tenantId, 'tenantId');
      if (idempotencyKey.length === 0 || idempotencyKey.length > 200) throw new RangeError('idempotency key must be 1 to 200 characters');
      return run(tenantId, 'workflow_start', async (client) => {
        const result = await client.query<{ r_execution_id: string | null; r_created: boolean }>(
          'SELECT r_execution_id, r_created FROM aegis_authority.workflow_create_execution($1, $2, $3)',
          [idempotencyKey, maxAttempts, correlationId],
        );
        const row = result.rows[0];
        if (!row || row.r_execution_id === null) throw new IdempotencyConflictError('idempotency key is in use');
        return { executionId: row.r_execution_id, created: row.r_created };
      });
    },

    /**
     * Takes the lease through the claim operation (migration 034). The database decides eligibility in its own clock, under a row lock, and
     * returns a capability token that only this process holds. The token is kept in memory for this store instance and presented on the
     * attempt's transitions. A takeover of an expired lease yields a new token, so the earlier holder cannot continue.
     */
    leaseCapability,

    async claim(executionId: string, tenantId: string, owner: string, now: Date, leaseExpiresAt: Date): Promise<ExecutionRow | null> {
      assertUuid(executionId, 'executionId');
      assertUuid(tenantId, 'tenantId');
      const leaseMs = leaseExpiresAt.getTime() - now.getTime();
      if (!Number.isInteger(leaseMs) || leaseMs < 100 || leaseMs > 300_000) throw new RangeError('lease duration must be 100 milliseconds to 300 seconds');
      return run(tenantId, 'workflow_drive', async (client) => {
        const result = await client.query<ClaimDbRow>('SELECT * FROM aegis_authority.workflow_claim($1, $2, $3)', [executionId, owner, leaseMs]);
        const row = result.rows[0];
        if (!row) return null;
        leases.set(executionId, { owner, token: row.r_lease_token });
        return {
          executionId, state: row.r_state, attempts: row.r_attempts, maxAttempts: row.r_max_attempts, version: row.r_version,
          nextAttemptAt: row.r_next_attempt_at, cancelRequested: row.r_cancel_requested, approvalId: row.r_approval_id,
          approvalGranted: row.r_approval_granted, lastErrorClass: row.r_last_error_class, correlationId: row.r_correlation_id,
          cancelRequestedBy: row.r_cancel_requested_by, cancelReason: row.r_cancel_reason,
        };
      });
    },

    /** Moves state, bumps the version and appends a checkpoint, all in one transaction. Fails if the lease or version is stale. */
    async transition(input: TransitionInput): Promise<number> {
      assertUuid(input.executionId, 'executionId');
      assertUuid(input.tenantId, 'tenantId');
      const approval = approvalColumns(input.approval);
      return run(input.tenantId, 'workflow_drive', async (client) => {
        // The lease capability is presented only by the holder that obtained it. Anything else presents an empty value.
        const held = leases.get(input.executionId);
        await client.query("SELECT set_config('aegis.lease_token', $1, true)", [held && held.owner === input.owner ? held.token : '']);
        const updated = await client.query<{ version: number }>(
          `UPDATE aegis.workflow_executions
              SET state = $4, attempts = $5, next_attempt_at = $6, last_error_class = $7,
                  lease_owner = CASE WHEN $8::boolean THEN lease_owner ELSE NULL END,
                  lease_expires_at = CASE WHEN $8::boolean THEN $9::timestamptz ELSE NULL END,
                  approval_id = CASE WHEN $12::boolean THEN $13::uuid ELSE approval_id END,
                  approval_granted = CASE WHEN $14::boolean THEN $15::boolean ELSE approval_granted END,
                  version = version + 1, updated_at = $10
            WHERE execution_id = $1 AND tenant_id = $2 AND version = $3
              AND lease_owner = $11 AND lease_expires_at > $10
            RETURNING version`,
          [input.executionId, input.tenantId, input.expectedVersion, input.state, input.attempts, input.nextAttemptAt,
            input.lastErrorClass, input.keepLease, input.leaseExpiresAt, input.now, input.owner,
            approval.setId, approval.id, approval.setGranted, approval.granted],
        );
        const version = updated.rows[0]?.version;
        if (version === undefined) throw new StaleLeaseError('execution lease or version is stale');
        // The checkpoint for this state change is written by the same statement (database trigger, migration 034).
        if (!input.keepLease) leases.delete(input.executionId);
        return version;
      });
    },

    /**
     * Cancels without a lease when nothing is running. If an attempt holds the lease, only the request is recorded
     * and the driver honours it when that attempt finishes. The actor and reason are recorded once, by the first request.
     */
    async requestCancel(executionId: string, tenantId: string, now: Date, actor: string, reason: string):
      Promise<'cancelled' | 'cancel_requested' | 'not_found' | 'terminal'> {
      assertUuid(executionId, 'executionId');
      assertUuid(tenantId, 'tenantId');
      if (actor.trim().length === 0 || actor.length > 256) throw new RangeError('actor must be 1 to 256 characters');
      if (reason.trim().length === 0 || reason.length > 500) throw new RangeError('reason must be 1 to 500 characters');
      return run(tenantId, 'workflow_drive', async (client) => {
        const current = await client.query<ExecutionDbRow & { lease_held: boolean }>(
          `SELECT ${SELECT_EXECUTION}, (lease_owner IS NOT NULL AND lease_expires_at > $3) AS lease_held
             FROM aegis.workflow_executions WHERE execution_id = $1 AND tenant_id = $2`,
          [executionId, tenantId, now],
        );
        const row = current.rows[0];
        if (!row) return 'not_found';
        if (['succeeded', 'failed', 'cancelled'].includes(row.state)) return 'terminal';
        await hooks.afterCancelRead?.();
        const recordRequest = () => client.query(
          `UPDATE aegis.workflow_executions
              SET cancel_requested = true,
                  cancel_requested_by = COALESCE(cancel_requested_by, $3),
                  cancel_reason = COALESCE(cancel_reason, $4),
                  updated_at = $5
            WHERE execution_id = $1 AND tenant_id = $2 AND state NOT IN ('succeeded', 'failed', 'cancelled')`,
          [executionId, tenantId, actor, reason, now],
        );
        if (row.lease_held) {
          // An attempt is in flight. Record the request; the driver honours it when the attempt finishes.
          await recordRequest();
          return 'cancel_requested';
        }
        const cancelled = await client.query<{ version: number }>(
          `UPDATE aegis.workflow_executions
              SET state = 'cancelled', cancel_requested = true, next_attempt_at = NULL, last_error_class = 'cancelled',
                  lease_owner = NULL, lease_expires_at = NULL, approval_granted = false, version = version + 1, updated_at = $4,
                  cancel_requested_by = COALESCE(cancel_requested_by, $6), cancel_reason = COALESCE(cancel_reason, $7)
            WHERE execution_id = $1 AND tenant_id = $2 AND version = $3 AND state = $5
            RETURNING version`,
          [executionId, tenantId, row.version, now, row.state, actor, reason],
        );
        const version = cancelled.rows[0]?.version;
        if (version === undefined) {
          // Another writer moved the execution between the read and the write. The request must still be recorded,
          // so the driver honours it. Nothing was changed by the failed conditional update.
          await recordRequest();
          return 'cancel_requested';
        }
        // The cancelled checkpoint is written by the database in the same statement.
        return 'cancelled';
      });
    },

    /**
     * PostgreSQL's clock for this tenant's connection. Lease expiry and retry times are set from this value, so a worker
     * whose own clock is skewed cannot take or keep a lease that the database considers held.
     */
    async databaseNow(tenantId: string): Promise<Date> {
      assertUuid(tenantId, 'tenantId');
      return run(tenantId, 'workflow_read', async (client) => {
        const result = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now', []);
        return result.rows[0]!.now;
      });
    },

    async isCancelRequested(executionId: string, tenantId: string): Promise<boolean> {
      assertUuid(executionId, 'executionId');
      assertUuid(tenantId, 'tenantId');
      return run(tenantId, 'workflow_drive', async (client) => {
        const result = await client.query<{ cancel_requested: boolean }>(
          'SELECT cancel_requested FROM aegis.workflow_executions WHERE execution_id = $1 AND tenant_id = $2',
          [executionId, tenantId],
        );
        return result.rows[0]?.cancel_requested === true;
      });
    },

    /** Resolves an approval wait without a lease. Only an awaiting execution at the expected version can move. */
    async resolveApproval(executionId: string, tenantId: string, expectedVersion: number, outcome: 'granted' | 'rejected', now: Date): Promise<boolean> {
      assertUuid(executionId, 'executionId');
      assertUuid(tenantId, 'tenantId');
      const nextState: ExecutionState = outcome === 'granted' ? 'retry_wait' : 'cancelled';
      return run(tenantId, 'workflow_drive', async (client) => {
        const updated = await client.query<{ version: number; attempts: number }>(
          `UPDATE aegis.workflow_executions
              SET state = $4, approval_granted = $5, next_attempt_at = $6,
                  last_error_class = CASE WHEN $4 = 'cancelled' THEN 'cancelled' ELSE last_error_class END,
                  version = version + 1, updated_at = $6
            WHERE execution_id = $1 AND tenant_id = $2 AND version = $3 AND state = 'awaiting_approval'
            RETURNING version, attempts`,
          [executionId, tenantId, expectedVersion, nextState, outcome === 'granted', now],
        );
        // The checkpoint for this transition is written by the database in the same statement.
        return updated.rows[0] !== undefined;
      });
    },

    /**
     * Read-only view of failed executions for one tenant, newest first. There is no replay or requeue here:
     * a dead letter is a record for an operator to inspect.
     */
    async listDeadLetters(tenantId: string, limit: number): Promise<DeadLetterRow[]> {
      assertUuid(tenantId, 'tenantId');
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('limit must be an integer from 1 to 100');
      return run(tenantId, 'workflow_read', async (client) => {
        const result = await client.query<ExecutionDbRow>(
          `SELECT ${SELECT_EXECUTION}, updated_at FROM aegis.workflow_executions
            WHERE tenant_id = $1 AND state = 'failed'
            ORDER BY updated_at DESC, execution_id
            LIMIT $2`,
          [tenantId, limit],
        );
        return result.rows.map((row) => ({
          executionId: row.execution_id, attempts: row.attempts, maxAttempts: row.max_attempts,
          lastErrorClass: row.last_error_class, updatedAt: row.updated_at,
        }));
      });
    },

    /**
     * Operator requeue: moves a failed execution to retry_wait for one more attempt and writes an audited checkpoint in
     * the same transaction. Refused unless the execution is failed and no cancellation was requested. The attempt count
     * is kept. An execution that used its whole budget therefore gets exactly one more attempt, because a failure at or
     * past the budget is permanent (decideAfterFailure). One that failed permanently keeps its remaining budget, but its
     * next permanent failure ends it as before.
     */
    async requeue(executionId: string, tenantId: string, actor: string, reason: string, now: Date): Promise<RequeueOutcome> {
      // The actor is the verified operator, derived by the database from the bound grant; the parameter is kept for callers and is not trusted.
      void actor;
      assertUuid(executionId, 'executionId');
      assertUuid(tenantId, 'tenantId');
      if (actor.length === 0 || actor.length > 256) throw new RangeError('actor must be 1 to 256 characters');
      if (reason.trim().length === 0 || reason.length > 500) throw new RangeError('reason must be 1 to 500 characters');
      // The state machine is the single source of truth for this move: only 'failed' may requeue.
      if (transitionTo('failed', 'operator_requeue') !== 'retry_wait') throw new Error('operator requeue must lead to retry_wait');
      return run(tenantId, 'workflow_requeue', async (client): Promise<RequeueOutcome> => {
        const moved = await client.query<{ version: number; attempts: number }>(
          `UPDATE aegis.workflow_executions
              SET state = 'retry_wait', next_attempt_at = $3, lease_owner = NULL, lease_expires_at = NULL,
                  version = version + 1, updated_at = $3, recovery_reason = $4
            WHERE execution_id = $1 AND tenant_id = $2 AND state = 'failed' AND cancel_requested = false
              AND aegis_authority.workflow_recoverable(execution_id)
            RETURNING version, attempts`,
          [executionId, tenantId, now, reason],
        );
        const row = moved.rows[0];
        if (!row) {
          const present = await client.query<{ state: string; recoverable: boolean }>(
            `SELECT state, aegis_authority.workflow_recoverable(execution_id) AS recoverable
               FROM aegis.workflow_executions WHERE execution_id = $1 AND tenant_id = $2`,
            [executionId, tenantId],
          );
          const current = present.rows[0];
          if (!current) return { outcome: 'not_found' };
          if (current.state !== 'failed') return { outcome: 'not_failed' };
          return { outcome: 'not_recoverable' };
        }
        // The recovery checkpoint names the verified operator and the reason, written by the database in the same statement.
        return { outcome: 'requeued', version: row.version, attempts: row.attempts };
      });
    },

    /** Whether an execution can be recovered now: failed, not cancelled, and its initiating principal is still a member. */
    async recoverable(executionId: string, tenantId: string): Promise<boolean> {
      assertUuid(executionId, 'executionId');
      assertUuid(tenantId, 'tenantId');
      return run(tenantId, 'workflow_requeue', async (client) => {
        const result = await client.query<{ ok: boolean }>('SELECT aegis_authority.workflow_recoverable($1) AS ok', [executionId]);
        return result.rows[0]?.ok === true;
      });
    },

    async load(executionId: string, tenantId: string): Promise<{ execution: ExecutionRow; checkpoints: CheckpointRow[] } | undefined> {
      assertUuid(executionId, 'executionId');
      assertUuid(tenantId, 'tenantId');
      return run(tenantId, 'workflow_read', async (client) => {
        const execution = await client.query<ExecutionDbRow>(
          `SELECT ${SELECT_EXECUTION} FROM aegis.workflow_executions WHERE execution_id = $1 AND tenant_id = $2`,
          [executionId, tenantId],
        );
        const row = execution.rows[0];
        if (!row) return undefined;
        const checkpoints = await client.query<{ seq: number; state: ExecutionState; attempts: number; actor: string | null; reason: string | null }>(
          'SELECT seq, state, attempts, actor, reason FROM aegis.workflow_checkpoints WHERE execution_id = $1 AND tenant_id = $2 ORDER BY seq',
          [executionId, tenantId],
        );
        return { execution: toRow(row), checkpoints: checkpoints.rows.map((c) => ({ seq: c.seq, state: c.state, attempts: c.attempts, actor: c.actor, reason: c.reason })) };
      });
    },
  };
}
