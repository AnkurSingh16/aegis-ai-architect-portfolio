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
    await store.consume({ approvalId: APPROVAL, tenantId: TENANT, executionId: EXECUTION, toolName: 'case.close', actionDigest: 'a'.repeat(64), identity: REQUESTER });
    expect(events).toEqual(['BEGIN', 'assertion', 'COMMIT', 'BEGIN', 'assertion', 'COMMIT']);
    expect(calls.map((c) => c.values[1])).toEqual([TENANT, TENANT]);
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

  it('consumes atomically: true only when exactly one row changed, with every binding condition in the one statement', async () => {
    const request = { approvalId: APPROVAL, tenantId: TENANT, executionId: EXECUTION, toolName: 'case.close', actionDigest: 'a'.repeat(64), identity: REQUESTER };
    const won = fakePool(() => ({ rows: [{ approval_id: APPROVAL }], rowCount: 1 }));
    expect(await createPostgresApprovalStore(won.pool).consume(request)).toBe(true);
    expect(won.calls).toHaveLength(1);
    expect(won.calls[0]!.text).toMatch(/SET status = 'consumed'/);
    expect(won.calls[0]!.text).toMatch(/execution_id = \$3 AND tool_name = \$4 AND action_digest = \$5/);
    // Expiry is decided by the database clock, not by a value the caller supplies.
    expect(won.calls[0]!.text).toMatch(/status = 'approved' AND expires_at > clock_timestamp\(\)/);
    expect(won.calls[0]!.values).toEqual([APPROVAL, TENANT, EXECUTION, 'case.close', 'a'.repeat(64)]);

    const lost = fakePool(() => ({ rows: [], rowCount: 0 }));
    expect(await createPostgresApprovalStore(lost.pool).consume(request)).toBe(false);
  });

  it('approves only pending requests, and the database decides who may decide', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [], rowCount: 1 }));
    expect(await createPostgresApprovalStore(pool).approve(APPROVAL, TENANT, REVIEWER)).toBe(true);
    expect(calls[0]!.text).toMatch(/status = 'pending'/);
    expect(calls[0]!.values).toEqual([APPROVAL, TENANT]);
  });

  it('reports a refused decision (for example self-approval) as false', async () => {
    const { pool } = fakePool(() => ({ rows: [], rowCount: 0 }));
    expect(await createPostgresApprovalStore(pool).approve(APPROVAL, TENANT, REQUESTER)).toBe(false);
    expect(await createPostgresApprovalStore(pool).reject(APPROVAL, TENANT, REQUESTER)).toBe(false);
  });

  it('creates pending approvals only, with the requester taken from the verified identity', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [{ approval_id: APPROVAL }], rowCount: 1 }));
    const id = await createPostgresApprovalStore(pool).create({
      tenantId: TENANT, executionId: EXECUTION, toolName: 'case.close', actionDigest: 'b'.repeat(64), identity: REQUESTER, expiresAt: NOW,
    });
    expect(id).toBe(APPROVAL);
    expect(calls[0]!.text).toMatch(/'pending'/);
    expect(calls[0]!.values).toEqual([TENANT, EXECUTION, 'case.close', 'b'.repeat(64), 'user-1', NOW]);
  });

  it('rejects malformed identifiers and digests before any connection is used', async () => {
    const { pool, calls, events } = fakePool(() => ({ rows: [], rowCount: 0 }));
    const store = createPostgresApprovalStore(pool);
    await expect(store.get('not-a-uuid', TENANT, REQUESTER)).rejects.toThrow(RangeError);
    await expect(store.consume({ approvalId: APPROVAL, tenantId: 'tenant-a', executionId: EXECUTION, toolName: 'case.close', actionDigest: 'a'.repeat(64), identity: REQUESTER }))
      .rejects.toThrow(RangeError);
    await expect(store.consume({ approvalId: APPROVAL, tenantId: TENANT, executionId: EXECUTION, toolName: 'case.close', actionDigest: 'short', identity: REQUESTER }))
      .rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});
