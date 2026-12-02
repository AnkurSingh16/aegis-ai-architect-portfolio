import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import type { VerifiedIdentity } from '../auth/authority-session.js';
import { createPostgresApprovalStore } from './tool-approval-store.js';

// TEST ONLY: a random signing environment, so the real signer can produce an assertion for the scripted connection.
process.env.AEGIS_AUTHORITY_KEY_ID = 'unit-app-1';
process.env.AEGIS_AUTHORITY_KEY = randomBytes(32).toString('base64');
process.env.AEGIS_AUTHORITY_AUDIENCE = 'aegis-unit-database';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const APPROVAL = '33333333-3333-4333-8333-333333333333';
const EXECUTION = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-11-19T10:00:00Z');
const identity = (subject: string): VerifiedIdentity =>
  ({ issuer: 'https://issuer.example.test/', subject, scopes: new Set(['read:cases', 'write:cases']), expiresAt: 4102444800 });
const REQUESTER = identity('user-1');
const REVIEWER = identity('reviewer-9');
const LEASE = 'unit-attempt-capability';

interface Call { text: string; values: readonly unknown[] }

/** Fake pool: answers the transaction-binding statements, records every other statement and returns scripted results. */
function fakePool(respond: (text: string) => { rows: Record<string, unknown>[]; rowCount: number | null }) {
  const calls: Call[] = [];
  const events: string[] = [];
  const client = {
    query: async (text: string, values: readonly unknown[] = []) => {
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') { events.push(text); return { rows: [], rowCount: null }; }
      if (text.includes('pg_current_xact_id')) {
        return { rows: [{ txid: '7', pid: 4242, now: String(Math.floor(Date.now() / 1000)), login: 'aegis_app' }], rowCount: 1 };
      }
      if (text.includes("'aegis.assertion'")) { events.push('assertion'); return { rows: [], rowCount: null }; }
      calls.push({ text, values });
      return respond(text);
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return { pool, calls, events };
}

describe('postgres approval store (unit, fake client)', () => {
  it('runs every operation in its own transaction with authority bound before the statement', async () => {
    const { pool, calls, events } = fakePool(() => ({ rows: [], rowCount: 0 }));
    const store = createPostgresApprovalStore(pool);
    await store.get(APPROVAL, TENANT, REQUESTER);
    await store.consume({ approvalId: APPROVAL, tenantId: TENANT, executionId: EXECUTION, toolName: 'case.close', actionDigest: 'a'.repeat(64), identity: REQUESTER, leaseToken: LEASE });
    expect(events).toEqual(['BEGIN', 'assertion', 'COMMIT', 'BEGIN', 'assertion', 'COMMIT']);
    expect(calls).toHaveLength(2);
  });

  it('maps a stored row to an approval record', async () => {
    const { pool } = fakePool(() => ({
      rows: [{
        approval_id: APPROVAL, tenant_id: TENANT, action_digest: 'a'.repeat(64), tool_name: 'case.close', status: 'approved', approved_by: 'reviewer-9',
        requested_by_ref: 'r'.repeat(64), decided_by_ref: 'd'.repeat(64), execution_id: EXECUTION, expires_at: NOW,
      }],
      rowCount: 1,
    }));
    expect(await createPostgresApprovalStore(pool).get(APPROVAL, TENANT, REQUESTER)).toEqual({
      approvalId: APPROVAL, tenantId: TENANT, actionDigest: 'a'.repeat(64), toolName: 'case.close', status: 'approved', approvedBy: 'reviewer-9',
      requestedByRef: 'r'.repeat(64), decidedByRef: 'd'.repeat(64), executionId: EXECUTION, expiresAt: NOW,
    });
  });

  it('returns undefined when no row matches the tenant', async () => {
    const { pool } = fakePool(() => ({ rows: [], rowCount: 0 }));
    expect(await createPostgresApprovalStore(pool).get(APPROVAL, OTHER, REQUESTER)).toBeUndefined();
  });

  it('consumes through one definer operation: the approval, execution, tool and digest are all bound in that call', async () => {
    const request = { approvalId: APPROVAL, tenantId: TENANT, executionId: EXECUTION, toolName: 'case.close', actionDigest: 'a'.repeat(64), identity: REQUESTER, leaseToken: LEASE };
    const won = fakePool(() => ({ rows: [{ ok: true }], rowCount: 1 }));
    expect(await createPostgresApprovalStore(won.pool).consume(request)).toBe(true);
    expect(won.calls).toHaveLength(1);
    expect(won.calls[0]!.text).toMatch(/aegis_authority\.approval_consume\(\$1, \$2, \$3, \$4, \$5\)/);
    expect(won.calls[0]!.values).toEqual([APPROVAL, EXECUTION, 'case.close', 'a'.repeat(64), LEASE]);

    const lost = fakePool(() => ({ rows: [{ ok: false }], rowCount: 1 }));
    expect(await createPostgresApprovalStore(lost.pool).consume(request)).toBe(false);
  });

  it('decides through the definer operation; the database decides who may decide', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [{ ok: true }], rowCount: 1 }));
    expect(await createPostgresApprovalStore(pool).approve(APPROVAL, TENANT, REVIEWER)).toBe(true);
    expect(calls[0]!.text).toMatch(/approval_decide/);
    expect(calls[0]!.values).toEqual([APPROVAL, 'approved']);
  });

  it('reports a refused decision (for example self-approval) as false', async () => {
    const { pool } = fakePool(() => ({ rows: [{ ok: false }], rowCount: 1 }));
    expect(await createPostgresApprovalStore(pool).approve(APPROVAL, TENANT, REQUESTER)).toBe(false);
    expect(await createPostgresApprovalStore(pool).reject(APPROVAL, TENANT, REQUESTER)).toBe(false);
  });

  it('creates pending approvals only, with the requester taken from the verified identity', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [{ approval_id: APPROVAL }], rowCount: 1 }));
    const id = await createPostgresApprovalStore(pool).create({
      tenantId: TENANT, executionId: EXECUTION, toolName: 'case.close', actionDigest: 'b'.repeat(64), identity: REQUESTER, expiresAt: NOW, leaseToken: LEASE,
    });
    expect(id).toBe(APPROVAL);
    expect(calls[0]!.text).toMatch(/aegis_authority\.approval_request/);
    expect(calls[0]!.values).toEqual([EXECUTION, 'case.close', 'b'.repeat(64), NOW, LEASE]);
  });

  it('rejects malformed identifiers and digests before any connection is used', async () => {
    const { pool, calls, events } = fakePool(() => ({ rows: [], rowCount: 0 }));
    const store = createPostgresApprovalStore(pool);
    await expect(store.get('not-a-uuid', TENANT, REQUESTER)).rejects.toThrow(RangeError);
    await expect(store.consume({ approvalId: APPROVAL, tenantId: 'tenant-a', executionId: EXECUTION, toolName: 'case.close', actionDigest: 'a'.repeat(64), identity: REQUESTER, leaseToken: LEASE }))
      .rejects.toThrow(RangeError);
    await expect(store.consume({ approvalId: APPROVAL, tenantId: TENANT, executionId: EXECUTION, toolName: 'case.close', actionDigest: 'short', identity: REQUESTER, leaseToken: LEASE }))
      .rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});
