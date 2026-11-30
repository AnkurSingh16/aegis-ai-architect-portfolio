import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createDatabasePool } from '../storage/database.js';
import { authorisedRunner, type VerifiedIdentity } from '../auth/authority-session.js';
import { createDurableStore } from '../workflow/durable-store.js';
import { provisionWorkflowMember } from '../workflow/workflow-test-authority.js';
import { createPostgresApprovalStore } from './tool-approval-store.js';

// Real PostgreSQL checks for approvals (migrations 007 and 033). Requires the same isolated URLs as the storage integration suite.
// Every approval is bound to a running execution that its requester started. Decisions, expiry and consumption are decided by the
// database, with its own clock and the verified identities below.
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error('Set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL for real PostgreSQL tests.');

const admin = new Pool({ connectionString: adminUrl, max: 2 });
const pool = createDatabasePool(runtimeUrl, 6);
const tenantA = randomUUID();
const tenantB = randomUUID();
const LEASE_MS = 60_000;

let requester: VerifiedIdentity;
let reviewer: VerifiedIdentity;
let reviewerB: VerifiedIdentity;
const store = createPostgresApprovalStore(pool);
const requesterExecutions = () => createDurableStore(authorisedRunner(pool, requester));

/** The capability of each running attempt, by execution (migration 035: approval operations require the live attempt's capability). */
const liveTokens = new Map<string, string>();

/** A running execution started by the requester, with a valid database-time lease. */
async function runningExecution(): Promise<string> {
  const executions = requesterExecutions();
  const { executionId } = await executions.createExecution(tenantA, `approval-${randomUUID()}`, 3);
  const now = await executions.databaseNow(tenantA);
  const leaseExpiresAt = new Date(now.getTime() + LEASE_MS);
  const claimed = await executions.claim(executionId, tenantA, 'approval-worker', now, leaseExpiresAt);
  if (!claimed) throw new Error('test setup: execution was not claimable');
  await executions.transition({ executionId, tenantId: tenantA, owner: 'approval-worker', expectedVersion: claimed.version, state: 'running',
    attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt, now });
  liveTokens.set(executionId, executions.leaseCapability(executionId, 'approval-worker') ?? '');
  return executionId;
}

/** Expiry is measured by the database clock, so it is computed from the database's time and never from this process's clock. */
async function expiryIn(ms: number): Promise<Date> {
  return new Date((await requesterExecutions().databaseNow(tenantA)).getTime() + ms);
}

async function request(executionId: string, digest: string, ttlMs = 60_000): Promise<string> {
  return store.create({ tenantId: tenantA, executionId, toolName: 'case.close', actionDigest: digest, identity: requester, expiresAt: await expiryIn(ttlMs),
    leaseToken: liveTokens.get(executionId) ?? '' });
}

const consumption = (approvalId: string, executionId: string, digest: string) =>
  ({ approvalId, tenantId: tenantA, executionId, toolName: 'case.close', actionDigest: digest, identity: requester,
    leaseToken: liveTokens.get(executionId) ?? '' });

beforeAll(async () => {
  await admin.query("INSERT INTO aegis.tenants (id, name) VALUES ($1, 'Synthetic North'), ($2, 'Synthetic South')", [tenantA, tenantB]);
  // The requester is an operator so that self-approval is refused because of identity, not because of missing role.
  requester = await provisionWorkflowMember(admin, tenantA, 'operator', 'requester');
  reviewer = await provisionWorkflowMember(admin, tenantA, 'operator', 'reviewer');
  reviewerB = await provisionWorkflowMember(admin, tenantB, 'operator', 'reviewer-b');
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

describe('tool approvals in real PostgreSQL', () => {
  it('creates, approves by another person, and consumes exactly once under concurrency', async () => {
    const executionId = await runningExecution();
    const digest = 'c'.repeat(64);
    const id = await request(executionId, digest);
    expect(await store.approve(id, tenantA, requester)).toBe(false); // self-approval refused by the database
    expect(await store.approve(id, tenantA, reviewer)).toBe(true);
    const results = await Promise.all([1, 2, 3].map(() => store.consume(consumption(id, executionId, digest))));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await store.get(id, tenantA, requester))?.status).toBe('consumed');
  });

  it('hides approvals from other tenants', async () => {
    const executionId = await runningExecution();
    const id = await request(executionId, 'd'.repeat(64));
    // A member of another tenant sees nothing and decides nothing, even when naming this tenant's approval under their own tenant.
    expect(await store.get(id, tenantB, reviewerB)).toBeUndefined();
    expect(await store.approve(id, tenantB, reviewerB)).toBe(false);
    expect((await store.get(id, tenantA, requester))?.status).toBe('pending');
  });

  it('does not consume an expired approval, by the database clock', async () => {
    const executionId = await runningExecution();
    const digest = 'e'.repeat(64);
    const id = await request(executionId, digest, 1500);
    expect(await store.approve(id, tenantA, reviewer)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(await store.consume(consumption(id, executionId, digest))).toBe(false);
    expect((await store.get(id, tenantA, requester))?.status).toBe('approved');
  });

  it('refuses an approval lifetime that is already past or longer than one hour by the database clock', async () => {
    const executionId = await runningExecution();
    const base = { tenantId: tenantA, executionId, toolName: 'case.close', actionDigest: 'a'.repeat(64), identity: requester,
      leaseToken: liveTokens.get(executionId) ?? '' };
    // A simulated clock in the past is in the past for the database too.
    await expect(store.create({ ...base, expiresAt: new Date(Date.UTC(2026, 10, 19, 10, 0, 0)) })).rejects.toMatchObject({ code: '42501' });
    await expect(store.create({ ...base, expiresAt: await expiryIn(2 * 3_600_000) })).rejects.toMatchObject({ code: '42501' });
  });

  it('rejects illegal transitions and identity changes at the database level', async () => {
    const executionId = await runningExecution();
    const digest = 'f'.repeat(64);
    const id = await request(executionId, digest);
    await store.approve(id, tenantA, reviewer);
    expect(await store.consume(consumption(id, executionId, digest))).toBe(true);
    // Moving consumed back to approved is refused by the transition trigger, whichever role attempts it.
    await expect(admin.query("UPDATE aegis.tool_approvals SET status = 'approved' WHERE approval_id = $1", [id]))
      .rejects.toThrow(/illegal tool approval transition/);
    // Through the application role the consumed row is not even updatable: no row matches, and the stored status is unchanged.
    const updated = await authorisedRunner(pool, requester)(tenantA, 'workflow_drive', (client) =>
      client.query("UPDATE aegis.tool_approvals SET status = 'approved' WHERE approval_id = $1", [id]));
    expect(updated.rowCount).toBe(0);
    expect((await admin.query<{ status: string }>('SELECT status FROM aegis.tool_approvals WHERE approval_id = $1', [id])).rows[0]!.status).toBe('consumed');
  });
});
