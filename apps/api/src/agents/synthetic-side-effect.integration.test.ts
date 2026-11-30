import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createDatabasePool } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { createPostgresApprovalStore } from '../security/tool-approval-store.js';
import { authorisedRunner } from '../auth/authority-session.js';
import { createDurableStore } from '../workflow/durable-store.js';
import type { VerifiedPrincipal } from '../auth/token.js';
import { actionDigest, type AgentRegistration, type RequestContext, type ToolDefinition, ToolGateway, verifiedRequestContext } from '../security/tool-policy-gateway.js';
import { createToolDispatcher, type ToolHandler } from './tool-dispatcher.js';
import { createTestAuthentication, TEST_ISSUER } from '../auth/test-authentication.js';

// An ISOLATED SYNTHETIC side-effecting action, used only to prove the approval path end to end. The "sink" is an array that
// lives in this test file. Nothing here reaches an external system, a customer record or a production store. No real action
// is authorised or performed. The tool is not registered in production code.
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error('Set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL for real PostgreSQL tests.');

const admin = new Pool({ connectionString: adminUrl, max: 2 });
const pool = createDatabasePool(runtimeUrl, 6);
const tenantA = randomUUID();
const tenantB = randomUUID();
const TOOL = 'synthetic.note.write';
const LIFETIME_MS = 60_000;

const approvals = createPostgresApprovalStore(pool);
const sink: string[] = [];
let failNextRun = false;

const definitions: ToolDefinition[] = [{ name: TOOL, requiredScopes: ['write:cases'], sideEffect: 'write', requiresApproval: true }];
const agents: AgentRegistration[] = [{ agentId: 'synthetic-writer', active: true, scopes: ['write:cases'] }];
const handler: ToolHandler<{ note: string }, number> = {
  validate(args) {
    if (typeof args.note !== 'string' || args.note.length === 0 || args.note.length > 80) throw new Error('note must be 1 to 80 characters');
    return { note: args.note };
  },
  run({ note }) {
    if (failNextRun) { failNextRun = false; throw new Error('synthetic transient failure'); }
    sink.push(note);
    return sink.length;
  },
};
const gateway = new ToolGateway(new Map(definitions.map((d) => [d.name, d])), new Map(agents.map((a) => [a.agentId, a])), approvals);
const dispatcher = createToolDispatcher(gateway, new Map([[TOOL, handler as ToolHandler<unknown, unknown>]]));

const auth = await createTestAuthentication();

// Verified members of the synthetic tenants. The requester starts and drives the execution (so it alone may request and consume approvals
// for it) and is an operator, so that self-approval is refused because of identity and not for lack of a role. Both tokens carry the read
// and write scopes, because the database purposes for workflow and approval work need the read scope as well.
let requester: VerifiedPrincipal;
let reviewer: VerifiedPrincipal;
let executionId: string;
let liveToken: string | undefined;
const requesterStore = () => createDurableStore(authorisedRunner(pool, requester));
/** Time comes from the database: approval expiry is judged by it, so a simulated clock would already be in the past. */
const dbNow = (tenantId: string) => requesterStore().databaseNow(tenantId);

const context = async (tenantId: string, now: Date): Promise<RequestContext> =>
  verifiedRequestContext(requester, { tenantId, agentId: 'synthetic-writer', now, executionId, leaseToken: liveToken });

async function request(note: string, tenantId = tenantA, approvalId?: string) {
  return dispatcher.dispatch({ toolName: TOOL, arguments: { note }, ...(approvalId ? { approvalId } : {}) }, await context(tenantId, await dbNow(tenantId)));
}

async function approvalFor(note: string, tenantId = tenantA, lifetimeMs = LIFETIME_MS): Promise<string> {
  const expiresAt = new Date((await dbNow(tenantId)).getTime() + lifetimeMs);
  return approvals.create({ tenantId, executionId, toolName: TOOL, actionDigest: actionDigest(tenantId, TOOL, { note }), identity: requester, expiresAt,
    leaseToken: liveToken ?? '' });
}

beforeAll(async () => {
  await migrateDatabase(adminUrl, process.env.DATABASE_APP_PASSWORD ?? '', process.env.DATABASE_INGEST_PASSWORD ?? '');
  await admin.query("INSERT INTO aegis.tenants (id, name) VALUES ($1, 'Synthetic North'), ($2, 'Synthetic South')", [tenantA, tenantB]);
  const requesterSubject = `requester-${randomUUID()}`;
  const reviewerSubject = `reviewer-${randomUUID()}`;
  requester = await auth.principal(requesterSubject, ['read:cases', 'write:cases']);
  reviewer = await auth.principal(reviewerSubject, ['read:cases', 'write:cases']);
  await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES
    ($1, $2, $3, 'operator'), ($1, $2, $4, 'operator'), ($1, $5, $3, 'operator')`, [TEST_ISSUER, requesterSubject, tenantA, tenantB, reviewerSubject]);
  // The execution the approvals are bound to: started by the requester and running, under a valid database-time lease.
  const executions = requesterStore();
  executionId = (await executions.createExecution(tenantA, `synthetic-${randomUUID()}`, 3)).executionId;
  const now = await executions.databaseNow(tenantA);
  const leaseExpiresAt = new Date(now.getTime() + 4 * 60_000);
  const claimed = await executions.claim(executionId, tenantA, 'synthetic-worker', now, leaseExpiresAt);
  if (!claimed) throw new Error('test setup: execution was not claimable');
  await executions.transition({ executionId, tenantId: tenantA, owner: 'synthetic-worker', expectedVersion: claimed.version, state: 'running',
    attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt, now });
  // The attempt's capability: the approval operations require it (migration 035). Held in memory by the store that claimed it.
  liveToken = executions.leaseCapability(executionId, 'synthetic-worker');
});

afterAll(async () => {
  await Promise.all([pool.end(), admin.end()]);
});

describe('isolated synthetic side-effecting action through the approval system', () => {
  it('denies the action without an approval, and performs nothing', async () => {
    const result = await request('note-none');
    expect(result).toEqual({ status: 'denied', reasons: ['approval_required'] });
    expect(sink).not.toContain('note-none');
  });

  it('denies a pending approval, and performs nothing', async () => {
    const approvalId = await approvalFor('note-pending');
    expect(await request('note-pending', tenantA, approvalId)).toEqual({ status: 'denied', reasons: ['approval_not_approved'] });
    expect(sink).not.toContain('note-pending');
  });

  it('rejects self-approval: the requester cannot approve their own action', async () => {
    const approvalId = await approvalFor('note-self');
    expect(await approvals.approve(approvalId, tenantA, requester)).toBe(false);
    expect(await request('note-self', tenantA, approvalId)).toEqual({ status: 'denied', reasons: ['approval_not_approved'] });
  });

  it('performs the action once an independent reviewer approves it, and single use prevents a replay', async () => {
    const approvalId = await approvalFor('note-ok');
    expect(await approvals.approve(approvalId, tenantA, reviewer)).toBe(true);
    const first = await request('note-ok', tenantA, approvalId);
    expect(first.status).toBe('ok');
    expect(sink).toEqual(['note-ok']);
    expect(await request('note-ok', tenantA, approvalId)).toEqual({ status: 'denied', reasons: ['approval_consumed'] });
    expect(sink).toEqual(['note-ok']);
  });

  it('binds the approval to the exact action: the same approval cannot authorise different arguments', async () => {
    const approvalId = await approvalFor('note-bound');
    await approvals.approve(approvalId, tenantA, reviewer);
    expect(await request('note-other', tenantA, approvalId)).toEqual({ status: 'denied', reasons: ['approval_digest_mismatch'] });
    expect(sink).not.toContain('note-other');
    // The approval is still usable for the action it was issued for, because the mismatch consumed nothing.
    expect((await request('note-bound', tenantA, approvalId)).status).toBe('ok');
  });

  it('denies an approval that has expired by the time it is used', async () => {
    const approvalId = await approvalFor('note-late', tenantA, 1500);
    await approvals.approve(approvalId, tenantA, reviewer);
    await new Promise((resolve) => setTimeout(resolve, 2000)); // the database clock passes the expiry
    expect(await request('note-late', tenantA, approvalId)).toEqual({ status: 'denied', reasons: ['approval_expired'] });
    expect(sink).not.toContain('note-late');
  });

  it('keeps tenants apart: another tenant cannot use an approval issued to this tenant', async () => {
    const approvalId = await approvalFor('note-tenant');
    await approvals.approve(approvalId, tenantA, reviewer);
    const result = await request('note-tenant', tenantB, approvalId);
    expect(result.status).toBe('denied');
    expect(sink).not.toContain('note-tenant');
    expect((await request('note-tenant', tenantA, approvalId)).status).toBe('ok');
  });

  it('a failed run consumes its approval, so a retry needs a fresh approval (retry does not replay authority)', async () => {
    const approvalId = await approvalFor('note-retry');
    await approvals.approve(approvalId, tenantA, reviewer);
    failNextRun = true;
    expect((await request('note-retry', tenantA, approvalId)).status).toBe('error');
    expect(sink).not.toContain('note-retry');
    expect(await request('note-retry', tenantA, approvalId)).toEqual({ status: 'denied', reasons: ['approval_consumed'] });
    const fresh = await approvalFor('note-retry');
    await approvals.approve(fresh, tenantA, reviewer);
    expect((await request('note-retry', tenantA, fresh)).status).toBe('ok');
    expect(sink.filter((n) => n === 'note-retry')).toHaveLength(1);
  });

  it('a rejected (withdrawn) approval cannot authorise the action, as on cancellation', async () => {
    const approvalId = await approvalFor('note-cancel');
    expect(await approvals.reject(approvalId, tenantA, reviewer)).toBe(true);
    expect(await request('note-cancel', tenantA, approvalId)).toEqual({ status: 'denied', reasons: ['approval_not_approved'] });
    expect(sink).not.toContain('note-cancel');
  });
});
