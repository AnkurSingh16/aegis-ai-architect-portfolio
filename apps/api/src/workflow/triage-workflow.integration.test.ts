import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createDefaultToolDispatcher } from '../agents/default-tools.js';
import { authorisedRunner } from '../auth/authority-session.js';
import { AuthorizationError, type VerifiedPrincipal } from '../auth/token.js';
import { createTestAuthentication, TEST_ISSUER } from '../auth/test-authentication.js';
import { createDatabasePool } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { createPostgresApprovalStore } from '../security/tool-approval-store.js';
import { createDurableStore, IdempotencyConflictError } from './durable-store.js';
import { runTriageWorkflow } from './triage-workflow.js';

// Real PostgreSQL checks: the triage tool running as a durable, authorised execution. The starting principal is a verified member of the
// tenant; the same principal starts and drives each execution, and the database derives authority from that identity. Lease and retry
// times are the database's.
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error('Set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL for real PostgreSQL tests.');

const admin = new Pool({ connectionString: adminUrl, max: 1 });
const pool = createDatabasePool(runtimeUrl, 4);
const tenantA = randomUUID();
const tenantB = randomUUID();
const policy = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 4000 };

const dispatcher = createDefaultToolDispatcher(createPostgresApprovalStore(pool));
const auth = await createTestAuthentication();
const storeFor = (principal: VerifiedPrincipal) => createDurableStore(authorisedRunner(pool, principal));

/** A principal produced by the verifier, with a membership row for the tenant (an administrator action). */
async function member(tenantId: string, label: string, scopes = ['read:cases']): Promise<VerifiedPrincipal> {
  const subject = `triage-${label}-${randomUUID()}`;
  await admin.query("INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader')", [TEST_ISSUER, subject, tenantId]);
  return auth.principal(subject, scopes);
}

let user: VerifiedPrincipal;

function input(principal: VerifiedPrincipal, tenantId: string, args: Record<string, unknown>, key = `triage-${randomUUID()}`) {
  const store = storeFor(principal);
  return {
    store, dispatcher, tenantId, idempotencyKey: key, args,
    principal, owner: 'worker-1', policy, leaseMs: 5000, timeoutMs: 2000, clock: () => new Date(),
    databaseTime: (tenant: string) => store.databaseNow(tenant),
  };
}

beforeAll(async () => {
  await migrateDatabase(adminUrl, process.env.DATABASE_APP_PASSWORD ?? '', process.env.DATABASE_INGEST_PASSWORD ?? '');
  await admin.query("INSERT INTO aegis.tenants (id, name) VALUES ($1, 'Synthetic North'), ($2, 'Synthetic South')", [tenantA, tenantB]);
  user = await member(tenantA, 'user');
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

describe('triage tool as a durable, authorised execution', () => {
  it('returns the fixture output and records a successful execution', async () => {
    const result = await runTriageWorkflow(await input(user, tenantA, { caseId: 'SYNTHETIC-LOGIN-001' }));
    expect(result.driver).toEqual({ status: 'succeeded', attempt: 1 });
    expect(result.output).toMatchObject({ caseId: 'SYNTHETIC-LOGIN-001', category: 'incident', priority: 'high' });
    const loaded = await storeFor(user).load(result.executionId, tenantA);
    expect(loaded?.checkpoints.map((c) => c.state)).toEqual(['running', 'succeeded']);
  });

  it('refuses a principal without the read scope before any execution exists, and returns no output', async () => {
    // The database purposes for starting and driving need the read scope. A token without it cannot even be bound to a transaction, so
    // no execution row is created (it can no longer reach a policy denial inside an execution).
    const unscoped = await member(tenantA, 'unscoped', []);
    const key = `unscoped-${randomUUID()}`;
    await expect(runTriageWorkflow(input(unscoped, tenantA, { caseId: 'SYNTHETIC-LOGIN-001' }, key))).rejects.toBeInstanceOf(AuthorizationError);
    const rows = await admin.query('SELECT 1 FROM aegis.workflow_executions WHERE tenant_id = $1 AND idempotency_key = $2', [tenantA, key]);
    expect(rows.rowCount).toBe(0);
  });

  it('refuses tenant crossing inside arguments without retrying', async () => {
    const result = await runTriageWorkflow(await input(user, tenantA, { caseId: 'SYNTHETIC-LOGIN-001', tenantId: tenantB }));
    expect(result.driver).toEqual({ status: 'failed', attempt: 1, errorClass: 'permanent' });
    expect(result.output).toBeUndefined();
  });

  it('fails permanently for an unknown case id', async () => {
    const result = await runTriageWorkflow(await input(user, tenantA, { caseId: 'NOT-A-CASE' }));
    expect(result.driver).toEqual({ status: 'failed', attempt: 1, errorClass: 'permanent' });
  });

  it('is idempotent: the same key returns the same execution, and a completed one is not run again', async () => {
    const key = `same-${randomUUID()}`;
    const first = await runTriageWorkflow(await input(user, tenantA, { caseId: 'SYNTHETIC-BILLING-002' }, key));
    const second = await runTriageWorkflow(await input(user, tenantA, { caseId: 'SYNTHETIC-BILLING-002' }, key));
    expect(second.executionId).toBe(first.executionId);
    expect(second.created).toBe(false);
    expect(second.driver).toEqual({ status: 'not_claimable' });
    expect(second.output).toBeUndefined();
  });

  it('refuses a second principal that reuses the key, so it can neither learn nor drive the first one\'s execution', async () => {
    const key = `owned-${randomUUID()}`;
    const first = await runTriageWorkflow(input(user, tenantA, { caseId: 'SYNTHETIC-BILLING-002' }, key));
    const intruder = await member(tenantA, 'intruder');
    await expect(runTriageWorkflow(input(intruder, tenantA, { caseId: 'SYNTHETIC-BILLING-002' }, key))).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect((await storeFor(user).load(first.executionId, tenantA))?.execution.state).toBe('succeeded');
  });

  it('does not expose another tenant\'s execution', async () => {
    const result = await runTriageWorkflow(input(user, tenantA, { caseId: 'SYNTHETIC-GUIDANCE-003' }));
    const outsider = await member(tenantB, 'outsider');
    expect(await storeFor(outsider).load(result.executionId, tenantB)).toBeUndefined();
  });
});
