import type { Pool } from 'pg';
import type { ApprovalConsumption, ApprovalRecord, ApprovalStore } from './tool-policy-gateway.js';
import { authorisedRunner, type VerifiedIdentity } from '../auth/authority-session.js';

/** Minimal query surface, so the store can run inside a transaction supplied by the caller. */
export interface TenantQueryable {
  query<R extends Record<string, unknown>>(text: string, values: readonly unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

/**
 * Runs an operation in one transaction with the tenant context set for row-level security. Used by the execution store (orchestrator
 * path, outside B1.5). The approval and workflow paths use purpose-bound runners instead (authorisedRunner).
 */
export type TenantRunner = <T>(tenantId: string, operation: (client: TenantQueryable) => Promise<T>) => Promise<T>;

export interface NewApproval {
  readonly tenantId: string;
  /** The workflow execution this approval is for. The database refuses a request for another tenant's or another principal's execution. */
  readonly executionId: string;
  readonly toolName: string;
  readonly actionDigest: string;
  /** The verified requester. Its issuer and subject become the requester reference; a caller cannot name another requester. */
  readonly identity: VerifiedIdentity;
  /** Lifetime end. The database accepts only a time in the future and at most one hour ahead, by its own clock. */
  readonly expiresAt: Date;
}

export interface ApprovalAdministration {
  /** Creates a pending request. Returns the approval id. */
  create(input: NewApproval): Promise<string>;
  /** Records an approval by a verified operator who is not the requester. Returns false when the database refuses (including self-approval). */
  approve(approvalId: string, tenantId: string, decider: VerifiedIdentity): Promise<boolean>;
  /** Records a rejection by a verified operator who is not the requester. Returns false when the database refuses. */
  reject(approvalId: string, tenantId: string, decider: VerifiedIdentity): Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, label: string): void {
  if (!UUID.test(value)) throw new RangeError(`${label} must be a UUID`);
}

interface ApprovalRow extends Record<string, unknown> {
  approval_id: string; tenant_id: string; action_digest: string; tool_name: string; status: ApprovalRecord['status'];
  approved_by: string | null; requested_by_ref: string | null; decided_by_ref: string | null; execution_id: string | null;
  expires_at: Date;
}

/**
 * Postgres-backed approvals. Every state change is one statement, run as the verified identity on the application login. The database
 * decides requester, decider, expiry (database clock), execution binding and exactly-once consumption (migration 033).
 */
export function createPostgresApprovalStore(pool: Pool): ApprovalStore & ApprovalAdministration {
  return {
    async get(approvalId, tenantId, identity) {
      assertUuid(approvalId, 'approvalId');
      assertUuid(tenantId, 'tenantId');
      return authorisedRunner(pool, identity)(tenantId, 'workflow_read', async (client) => {
        const result = await client.query<ApprovalRow>(
          `SELECT approval_id, tenant_id, action_digest, tool_name, status, approved_by, requested_by_ref, decided_by_ref, execution_id, expires_at
             FROM aegis.tool_approvals WHERE approval_id = $1 AND tenant_id = $2`,
          [approvalId, tenantId],
        );
        const row = result.rows[0];
        if (!row) return undefined;
        return {
          approvalId: row.approval_id,
          tenantId: row.tenant_id,
          actionDigest: row.action_digest,
          toolName: row.tool_name,
          status: row.status,
          approvedBy: row.approved_by ?? '',
          requestedByRef: row.requested_by_ref,
          decidedByRef: row.decided_by_ref,
          executionId: row.execution_id,
          expiresAt: row.expires_at,
        };
      });
    },

    async consume(request: ApprovalConsumption) {
      assertUuid(request.approvalId, 'approvalId');
      assertUuid(request.tenantId, 'tenantId');
      assertUuid(request.executionId, 'executionId');
      if (request.toolName.length === 0 || request.toolName.length > 120) throw new RangeError('toolName must be 1 to 120 characters');
      if (!/^[0-9a-f]{64}$/.test(request.actionDigest)) throw new RangeError('actionDigest must be a SHA-256 hex digest');
      return authorisedRunner(pool, request.identity)(request.tenantId, 'workflow_drive', async (client) => {
        // One statement: the approval, the execution, the tool, the digest, the requester, the status and the database-clock expiry are
        // all checked together. A second consumer finds no row (exactly once).
        const result = await client.query<{ approval_id: string }>(
          `UPDATE aegis.tool_approvals SET status = 'consumed'
            WHERE approval_id = $1 AND tenant_id = $2 AND execution_id = $3 AND tool_name = $4 AND action_digest = $5
              AND status = 'approved' AND expires_at > clock_timestamp()
            RETURNING approval_id`,
          [request.approvalId, request.tenantId, request.executionId, request.toolName, request.actionDigest],
        );
        return (result.rowCount ?? 0) === 1;
      });
    },

    async create(input) {
      assertUuid(input.tenantId, 'tenantId');
      assertUuid(input.executionId, 'executionId');
      return authorisedRunner(pool, input.identity)(input.tenantId, 'workflow_drive', async (client) => {
        const result = await client.query<{ approval_id: string }>(
          `INSERT INTO aegis.tool_approvals (tenant_id, execution_id, tool_name, action_digest, status, requested_by, expires_at)
           VALUES ($1, $2, $3, $4, 'pending', $5, $6) RETURNING approval_id`,
          [input.tenantId, input.executionId, input.toolName, input.actionDigest, input.identity.subject, input.expiresAt],
        );
        const id = result.rows[0]?.approval_id;
        if (!id) throw new Error('approval was not created');
        return id;
      });
    },

    async approve(approvalId, tenantId, decider) {
      assertUuid(approvalId, 'approvalId');
      assertUuid(tenantId, 'tenantId');
      return authorisedRunner(pool, decider)(tenantId, 'approval_decide', async (client) => {
        const result = await client.query<{ approval_id: string }>(
          `UPDATE aegis.tool_approvals SET status = 'approved'
            WHERE approval_id = $1 AND tenant_id = $2 AND status = 'pending' RETURNING approval_id`,
          [approvalId, tenantId],
        );
        return (result.rowCount ?? 0) === 1;
      });
    },

    async reject(approvalId, tenantId, decider) {
      assertUuid(approvalId, 'approvalId');
      assertUuid(tenantId, 'tenantId');
      return authorisedRunner(pool, decider)(tenantId, 'approval_decide', async (client) => {
        const result = await client.query<{ approval_id: string }>(
          `UPDATE aegis.tool_approvals SET status = 'rejected'
            WHERE approval_id = $1 AND tenant_id = $2 AND status = 'pending' RETURNING approval_id`,
          [approvalId, tenantId],
        );
        return (result.rowCount ?? 0) === 1;
      });
    },
  };
}
