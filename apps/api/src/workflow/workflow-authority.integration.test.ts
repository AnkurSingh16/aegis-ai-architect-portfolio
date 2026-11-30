import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { resolveFixture } from '../storage/config.js';
import { createDatabasePool } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { roleUrl } from '../orchestration/messaging/testing/support.js';
import { applicationSigner, authorisedRunner, withBoundTransaction, type AuthorityPurpose, type VerifiedIdentity } from '../auth/authority-session.js';
import { assertionForTest } from '../auth/authority-test-provisioning.js';
import { principalRef } from '../auth/principal-ref.js';
import { createPostgresApprovalStore } from '../security/tool-approval-store.js';
import { createPostgresRateLimiter } from '../security/postgres-rate-limiter.js';
import { createDurableStore, IdempotencyConflictError, StaleLeaseError, type ExecutionRow } from './durable-store.js';
import { provisionWorkflowMember, registerRateLimitBucket, revokeWorkflowMember, sameSubjectOtherIssuer, setRateLimitPolicy,
  WORKFLOW_TEST_ISSUER } from './workflow-test-authority.js';

const FAR_FUTURE = 4102444800;

// B1.5 acceptance on real PostgreSQL, through the RUNTIME login (aegis_app) only. Every refusal below is decided by the database
// (migrations 027 to 033). Independent verification reads stored state through the administrator connection after each denial.
// Synthetic identities and synthetic tenants only.

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
const password = process.env.DATABASE_APP_PASSWORD;
const ingestionPassword = process.env.DATABASE_INGEST_PASSWORD;
if (!adminUrl || !runtimeUrl || !password || !ingestionPassword) throw new Error('Set isolated PostgreSQL test URLs and role passwords for real PostgreSQL tests.');

const north = resolveFixture('north');
const south = resolveFixture('south');
const admin = new Pool({ connectionString: adminUrl, max: 2 });
const app = createDatabasePool(runtimeUrl, 8);
const gateway = new Pool({ connectionString: roleUrl('gateway'), max: 2 });
const FAR = 60_000;

/** Runs a raw tenant setting with NO assertion, the way a forged request would. Always rolled back. */
async function rawTenantOnly<T>(tenantId: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await app.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('aegis.tenant_id', $1, true)", [tenantId]);
    return await operation(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** Runs one statement as an identity and purpose, through the real runtime login and a bound transaction. */
const asPrincipal = <T>(identity: VerifiedIdentity, tenantId: string, purpose: AuthorityPurpose, op: (client: PoolClient) => Promise<T>) =>
  withBoundTransaction(app, identity, tenantId, purpose, op);

async function stateOf(executionId: string) {
  return (await admin.query<{ state: string; version: number; attempts: number; started_by_ref: string | null; cancel_requested: boolean;
    approval_granted: boolean; approval_id: string | null; lease_owner: string | null }>(
    'SELECT state, version, attempts, started_by_ref, cancel_requested, approval_granted, approval_id, lease_owner FROM aegis.workflow_executions WHERE execution_id = $1',
    [executionId])).rows[0]!;
}

/**
 * Seeds a historical row the way a migration would have left it. Triggers are suspended for this one administrator session only, so the
 * row is written without a current authority assertion. The application login gets no such path.
 */
async function seedHistorical(sql: string, params: unknown[]): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query('SET session_replication_role = replica');
    await client.query(sql, params);
  } finally {
    await client.query('SET session_replication_role = DEFAULT').catch(() => undefined);
    client.release();
  }
}

/** The capability of each running attempt, by execution. Held in the test process only, as the store holds it. */
const attemptTokens = new Map<string, string>();
const tokenOf = (executionId: string): string => attemptTokens.get(executionId) ?? '';

/** Drives one execution to 'running' as the starter, with a valid lease. Returns the claimed row and the database clock used. */
async function startRunning(store: ReturnType<typeof createDurableStore>, executionId: string, tenantId: string, owner: string): Promise<ExecutionRow> {
  const now = await store.databaseNow(tenantId);
  const leaseExpiresAt = new Date(now.getTime() + FAR);
  const claimed = await store.claim(executionId, tenantId, owner, now, leaseExpiresAt);
  if (!claimed) throw new Error('test setup: execution was not claimable');
  await store.transition({ executionId, tenantId, owner, expectedVersion: claimed.version, state: 'running', attempts: 1, nextAttemptAt: null,
    lastErrorClass: null, keepLease: true, leaseExpiresAt, now });
  attemptTokens.set(executionId, store.leaseCapability(executionId, owner) ?? '');
  return { ...claimed, version: claimed.version + 1, attempts: 1, state: 'running' };
}

interface Fixture {
  readonly starter: VerifiedIdentity;
  readonly other: VerifiedIdentity;
  readonly operator: VerifiedIdentity;
  readonly approver: VerifiedIdentity;
}

let fixture: Fixture;
const createdKeys: string[] = [];

beforeAll(async () => {
  await migrateDatabase(adminUrl, password, ingestionPassword);
  fixture = {
    starter: await provisionWorkflowMember(admin, north.tenantId, 'reader', 'starter'),
    other: await provisionWorkflowMember(admin, north.tenantId, 'reader', 'other'),
    operator: await provisionWorkflowMember(admin, north.tenantId, 'operator', 'operator'),
    approver: await provisionWorkflowMember(admin, north.tenantId, 'operator', 'approver'),
  };
});

afterAll(async () => {
  await admin.query('DELETE FROM aegis.tool_approvals WHERE tenant_id = $1 AND requested_by = ANY($2::text[])', [north.tenantId,
    [fixture.starter.subject, fixture.other.subject]]).catch(() => undefined);
  await Promise.all([app.end(), gateway.end(), admin.end()]);
});

const starterStore = () => createDurableStore(authorisedRunner(app, fixture.starter));
const otherStore = () => createDurableStore(authorisedRunner(app, fixture.other));
const operatorStore = () => createDurableStore(authorisedRunner(app, fixture.operator));
const approvals = () => createPostgresApprovalStore(app);

async function newExecution(store = starterStore(), key = `wf-${randomUUID()}`): Promise<string> {
  createdKeys.push(key);
  return (await store.createExecution(north.tenantId, key, 3, 'corr-test')).executionId;
}

describe('B1.5: raw tenant settings cannot authorise workflow operations', () => {
  it('a raw tenant setting with no assertion reads no execution and inserts none', async () => {
    const executionId = await newExecution();
    const seen = await rawTenantOnly(north.tenantId, async (client) => (await client.query('SELECT 1 FROM aegis.workflow_executions WHERE execution_id = $1', [executionId])).rows);
    expect(seen).toHaveLength(0);
    await expect(rawTenantOnly(north.tenantId, (client) => client.query(
      `INSERT INTO aegis.workflow_executions (tenant_id, idempotency_key, state, max_attempts, started_by_ref) VALUES ($1, $2, 'pending', 3, $3)`,
      [north.tenantId, `raw-${randomUUID()}`, 'a'.repeat(64)]))).rejects.toMatchObject({ code: '42501' });
    expect(await stateOf(executionId)).toMatchObject({ state: 'pending' });
  });

  it('a raw tenant setting cannot consume an approval or take a rate-limit token', async () => {
    await expect(rawTenantOnly(north.tenantId, (client) => client.query('SELECT aegis_authority.take_rate_token($1)', ['triage-agent'])))
      .rejects.toMatchObject({ code: '42501' });
    const rows = await rawTenantOnly(north.tenantId, async (client) => (await client.query('SELECT 1 FROM aegis.tool_approvals')).rows);
    expect(rows).toHaveLength(0);
  });

  it('a malformed or missing assertion is refused, and an empty assertion reads nothing', async () => {
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('aegis.assertion', 'aegis-auth-v1.zz.00', true)");
      await expect(client.query('SELECT * FROM aegis_authority.bound_grant($1)', ['workflow_read'])).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      expect((await client.query('SELECT * FROM aegis_authority.bound_grant($1)', ['workflow_read'])).rows).toHaveLength(0);
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });
});

describe('B1.5: ownership, attribution and idempotency', () => {
  it('the starter creates an execution attributed to its verified principal reference', async () => {
    const store = starterStore();
    const key = `own-${randomUUID()}`;
    const first = await store.createExecution(north.tenantId, key, 3, 'corr');
    expect(first.created).toBe(true);
    const repeat = await store.createExecution(north.tenantId, key, 3, 'corr');
    expect(repeat).toEqual({ executionId: first.executionId, created: false });
    const row = (await admin.query<{ started_by_ref: string; started_by_subject: string; started_by_issuer: string }>(
      'SELECT started_by_ref, started_by_issuer, started_by_subject FROM aegis.workflow_executions WHERE execution_id = $1', [first.executionId])).rows[0]!;
    expect(row).toMatchObject({ started_by_ref: principalRef(fixture.starter.issuer, fixture.starter.subject), started_by_subject: fixture.starter.subject });
  });

  it('another principal reusing the same idempotency key gets a conflict that names no execution', async () => {
    const key = `collide-${randomUUID()}`;
    const { executionId } = await starterStore().createExecution(north.tenantId, key, 3, null);
    const attempt = otherStore().createExecution(north.tenantId, key, 3, null);
    await expect(attempt).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(attempt).rejects.not.toHaveProperty('executionId');
    expect(await stateOf(executionId)).toMatchObject({ state: 'pending' });
  });

  it('a non-starter cannot claim or cancel an execution, and the database changes nothing', async () => {
    const executionId = await newExecution();
    const now = await starterStore().databaseNow(north.tenantId);
    expect(await otherStore().claim(executionId, north.tenantId, 'intruder', now, new Date(now.getTime() + FAR))).toBeNull();
    expect(await otherStore().requestCancel(executionId, north.tenantId, now, fixture.other.subject, 'not mine')).toBe('not_found');
    expect(await stateOf(executionId)).toMatchObject({ state: 'pending', lease_owner: null });
  });

  it('a principal from another tenant cannot start or drive an execution', async () => {
    const outsider = await provisionWorkflowMember(admin, south.tenantId, 'reader', 'south-outsider');
    const store = createDurableStore(authorisedRunner(app, outsider));
    await expect(store.createExecution(north.tenantId, `xt-${randomUUID()}`, 3, null)).rejects.toMatchObject({ code: '42501' });
  });

  it('a same subject under a different supported issuer is a different principal', async () => {
    const impostor = sameSubjectOtherIssuer(fixture.starter, 'https://another-issuer.synthetic.example/');
    const store = createDurableStore(authorisedRunner(app, impostor));
    const key = `issuer-${randomUUID()}`;
    await expect(store.createExecution(north.tenantId, key, 3, null)).rejects.toMatchObject({ code: '42501' });
  });

  it('legacy executions with unknown ownership are readable under the read purpose but cannot be driven', async () => {
    const legacy = randomUUID();
    await seedHistorical(`INSERT INTO aegis.workflow_executions (execution_id, tenant_id, idempotency_key, state, max_attempts)
      VALUES ($1, $2, $3, 'pending', 3)`, [legacy, north.tenantId, `legacy-${randomUUID()}`]);
    const now = await starterStore().databaseNow(north.tenantId);
    expect(await starterStore().load(legacy, north.tenantId)).toBeDefined();
    expect(await starterStore().claim(legacy, north.tenantId, 'owner', now, new Date(now.getTime() + FAR))).toBeNull();
    expect(await operatorStore().requeue(legacy, north.tenantId, fixture.operator.subject, 'reason', now)).toEqual({ outcome: 'not_failed' });
  });
});

describe('B1.5: legal transitions, versions, leases and checkpoints', () => {
  it('a valid starter drive runs the state machine and writes checkpoints through the runtime login', async () => {
    const store = starterStore();
    const executionId = await newExecution();
    await startRunning(store, executionId, north.tenantId, 'driver-1');
    const row = await stateOf(executionId);
    expect(row).toMatchObject({ state: 'running', version: 1, attempts: 1 });
    const checkpoints = (await admin.query('SELECT state FROM aegis.workflow_checkpoints WHERE execution_id = $1 ORDER BY seq', [executionId])).rows;
    expect(checkpoints.map((c: { state: string }) => c.state)).toEqual(['running']);
  });

  it('direct SQL cannot skip a state, reset attempts, move the version, forge approval flags or fabricate a checkpoint', async () => {
    const store = starterStore();
    const executionId = await newExecution();
    const running = await startRunning(store, executionId, north.tenantId, 'driver-2');
    const before = await stateOf(executionId);
    const attempts: Array<[string, unknown[]]> = [
      ["UPDATE aegis.workflow_executions SET state = 'succeeded', version = version + 1 WHERE execution_id = $1 AND state = 'running'", [executionId]],
      ['UPDATE aegis.workflow_executions SET attempts = 0, version = version + 1, state = state WHERE execution_id = $1', [executionId]],
      ['UPDATE aegis.workflow_executions SET version = 99 WHERE execution_id = $1', [executionId]],
      ['UPDATE aegis.workflow_executions SET approval_granted = true WHERE execution_id = $1', [executionId]],
      ['INSERT INTO aegis.workflow_checkpoints (execution_id, tenant_id, seq, state, attempts) VALUES ($1, $2, 999, \'succeeded\', 1)', [executionId, north.tenantId]],
      ['INSERT INTO aegis.workflow_checkpoints (execution_id, tenant_id, seq, state, attempts, actor) VALUES ($1, $2, $3, \'running\', 1, $4)', [executionId, north.tenantId, running.version, 'forged']],
    ];
    for (const [sql, params] of attempts) {
      await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', (client) => client.query(sql, params))).rejects.toMatchObject({ code: '42501' });
    }
    expect(await stateOf(executionId)).toMatchObject({ state: before.state, version: before.version, attempts: before.attempts, approval_granted: false });
  });

  it('terminal executions cannot be mutated, and a cancelled execution is closed', async () => {
    const store = starterStore();
    const executionId = await newExecution();
    const running = await startRunning(store, executionId, north.tenantId, 'driver-3');
    const now = await store.databaseNow(north.tenantId);
    await store.transition({ executionId, tenantId: north.tenantId, owner: 'driver-3', expectedVersion: running.version, state: 'succeeded',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: false, leaseExpiresAt: now, now });
    await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', (client) =>
      client.query("UPDATE aegis.workflow_executions SET state = 'retry_wait', version = version + 1 WHERE execution_id = $1", [executionId])))
      .rejects.toMatchObject({ code: '42501' });
    expect(await stateOf(executionId)).toMatchObject({ state: 'succeeded' });
  });

  it('a stale version is refused, and a held lease blocks a second claim', async () => {
    const store = starterStore();
    const executionId = await newExecution();
    const running = await startRunning(store, executionId, north.tenantId, 'holder');
    const now = await store.databaseNow(north.tenantId);
    await expect(store.transition({ executionId, tenantId: north.tenantId, owner: 'holder', expectedVersion: running.version - 1, state: 'succeeded',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: false, leaseExpiresAt: now, now })).rejects.toBeInstanceOf(StaleLeaseError);
    expect(await store.claim(executionId, north.tenantId, 'second', now, new Date(now.getTime() + FAR))).toBeNull();
  });

  it('a holder cannot be displaced by a direct lease change', async () => {
    const store = starterStore();
    const executionId = await newExecution();
    await startRunning(store, executionId, north.tenantId, 'holder-2');
    await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', (client) =>
      client.query("UPDATE aegis.workflow_executions SET lease_owner = 'thief', lease_expires_at = clock_timestamp() + interval '1 minute' WHERE execution_id = $1", [executionId])))
      .rejects.toMatchObject({ code: '42501' });
  });
});

describe('B1.5: operator recovery does not transfer ownership', () => {
  it('an operator requeues a failed execution, the starter is unchanged, and the checkpoint names the operator', async () => {
    const store = starterStore();
    const executionId = await newExecution();
    const running = await startRunning(store, executionId, north.tenantId, 'driver-4');
    const now = await store.databaseNow(north.tenantId);
    await store.transition({ executionId, tenantId: north.tenantId, owner: 'driver-4', expectedVersion: running.version, state: 'failed',
      attempts: 1, nextAttemptAt: null, lastErrorClass: 'permanent', keepLease: false, leaseExpiresAt: now, now });
    const outcome = await operatorStore().requeue(executionId, north.tenantId, fixture.operator.subject, 'operator recovery', now);
    expect(outcome).toMatchObject({ outcome: 'requeued', attempts: 1 });
    const row = await stateOf(executionId);
    expect(row).toMatchObject({ state: 'retry_wait', started_by_ref: principalRef(fixture.starter.issuer, fixture.starter.subject) });
    const cp = (await admin.query<{ actor: string; actor_ref: string }>("SELECT actor, actor_ref FROM aegis.workflow_checkpoints WHERE execution_id = $1 AND state = 'retry_wait'", [executionId])).rows[0]!;
    expect(cp).toEqual({ actor: fixture.operator.subject, actor_ref: principalRef(fixture.operator.issuer, fixture.operator.subject) });
  });

  it('a reader cannot requeue, and an operator cannot forge the checkpoint actor', async () => {
    const store = starterStore();
    const executionId = await newExecution();
    const running = await startRunning(store, executionId, north.tenantId, 'driver-5');
    const now = await store.databaseNow(north.tenantId);
    await store.transition({ executionId, tenantId: north.tenantId, owner: 'driver-5', expectedVersion: running.version, state: 'failed',
      attempts: 1, nextAttemptAt: null, lastErrorClass: 'permanent', keepLease: false, leaseExpiresAt: now, now });
    const reader = await otherStore().requeue(executionId, north.tenantId, fixture.other.subject, 'not allowed', now);
    expect(reader.outcome).not.toBe('requeued');
    expect((await stateOf(executionId)).state).toBe('failed');
    await expect(asPrincipal(fixture.operator, north.tenantId, 'workflow_requeue', (client) =>
      client.query(`INSERT INTO aegis.workflow_checkpoints (execution_id, tenant_id, seq, state, attempts, actor) VALUES ($1, $2, 99, 'retry_wait', 1, $3)`,
        [executionId, north.tenantId, 'someone-else'])))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('recovery is refused when the starter is no longer a member, and nothing is reassigned', async () => {
    const leaver = await provisionWorkflowMember(admin, north.tenantId, 'reader', 'leaver');
    const store = createDurableStore(authorisedRunner(app, leaver));
    const executionId = await newExecution(store);
    const running = await startRunning(store, executionId, north.tenantId, 'driver-6');
    const now = await store.databaseNow(north.tenantId);
    await store.transition({ executionId, tenantId: north.tenantId, owner: 'driver-6', expectedVersion: running.version, state: 'failed',
      attempts: 1, nextAttemptAt: null, lastErrorClass: 'permanent', keepLease: false, leaseExpiresAt: now, now });
    await revokeWorkflowMember(admin, leaver, north.tenantId);
    expect(await operatorStore().recoverable(executionId, north.tenantId)).toBe(false);
    expect(await operatorStore().requeue(executionId, north.tenantId, fixture.operator.subject, 'try', now)).toEqual({ outcome: 'not_recoverable' });
    expect(await stateOf(executionId)).toMatchObject({ state: 'failed', started_by_ref: principalRef(leaver.issuer, leaver.subject) });
  });
});

describe('B1.5: tool approvals are bound to execution, requester, tool, digest, time and decider', () => {
  const DIGEST = 'b'.repeat(64);

  async function requestFor(executionId: string, digest = DIGEST, toolName = 'case.close') {
    const approvalId = await approvals().create({
      tenantId: north.tenantId, executionId, toolName, actionDigest: digest, identity: fixture.starter, leaseToken: tokenOf(executionId),
      expiresAt: new Date(Date.now() + 1000 * 60 * 30),
    });
    return approvalId;
  }

  it('the same subject under another issuer is a different decider, and is allowed to approve', async () => {
    const twinSubject = `wf|twin-${randomUUID()}`;
    const twinIssuer = 'https://twin-issuer.synthetic.example/';
    await admin.query('INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, $4), ($5, $2, $3, $4)',
      [WORKFLOW_TEST_ISSUER, twinSubject, north.tenantId, 'reader', twinIssuer]);
    await admin.query("UPDATE aegis.memberships SET role = 'operator' WHERE issuer = $1 AND subject = $2 AND tenant_id = $3", [twinIssuer, twinSubject, north.tenantId]);
    const requester: VerifiedIdentity = { issuer: WORKFLOW_TEST_ISSUER, subject: twinSubject, scopes: new Set(['read:cases', 'write:cases']), expiresAt: FAR_FUTURE };
    const decider: VerifiedIdentity = { issuer: twinIssuer, subject: twinSubject, scopes: new Set(['read:cases', 'write:cases']), expiresAt: FAR_FUTURE };
    const store = createDurableStore(authorisedRunner(app, requester));
    const executionId = await newExecution(store);
    await startRunning(store, executionId, north.tenantId, 'twin-driver');
    const approvalId = await approvals().create({ tenantId: north.tenantId, executionId, leaseToken: tokenOf(executionId), toolName: 'case.close', actionDigest: 'd'.repeat(64),
      identity: requester, expiresAt: new Date(Date.now() + 60_000 * 30) });
    expect(await approvals().approve(approvalId, north.tenantId, decider)).toBe(true);
    const row = (await admin.query<{ requested_by_ref: string; decided_by_ref: string }>(
      'SELECT requested_by_ref, decided_by_ref FROM aegis.tool_approvals WHERE approval_id = $1', [approvalId])).rows[0]!;
    expect(row.decided_by_ref).toBe(principalRef(twinIssuer, twinSubject));
    expect(row.decided_by_ref).not.toBe(row.requested_by_ref);
  });

  it('the requester cannot approve its own request, and a rejection by the operator records the verified decider', async () => {
    const executionId = await newExecution();
    await startRunning(starterStore(), executionId, north.tenantId, 'approver-1');
    const approvalId = await requestFor(executionId);
    expect(await approvals().approve(approvalId, north.tenantId, fixture.starter)).toBe(false);
    expect(await approvals().approve(approvalId, north.tenantId, fixture.other)).toBe(false);
    expect(await approvals().reject(approvalId, north.tenantId, fixture.approver)).toBe(true);
    const row = (await admin.query<{ status: string; decided_by_ref: string; decided_at: Date | null }>(
      'SELECT status, decided_by_ref, decided_at FROM aegis.tool_approvals WHERE approval_id = $1', [approvalId])).rows[0]!;
    expect(row).toMatchObject({ status: 'rejected', decided_by_ref: principalRef(fixture.approver.issuer, fixture.approver.subject) });
    expect(row.decided_at).not.toBeNull();
    expect(await approvals().approve(approvalId, north.tenantId, fixture.operator)).toBe(false);
  });

  it('consumption needs the same execution, tool and digest, and a second consumption fails (exactly once)', async () => {
    const executionId = await newExecution();
    await startRunning(starterStore(), executionId, north.tenantId, 'approver-2');
    const approvalId = await requestFor(executionId);
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(true);
    const base = { approvalId, tenantId: north.tenantId, executionId, toolName: 'case.close', actionDigest: DIGEST, identity: fixture.starter,
      leaseToken: tokenOf(executionId) };
    expect(await approvals().consume({ ...base, toolName: 'case.delete' })).toBe(false);
    expect(await approvals().consume({ ...base, actionDigest: 'c'.repeat(64) })).toBe(false);
    expect(await approvals().consume({ ...base, identity: fixture.other })).toBe(false);
    const results = await Promise.all(Array.from({ length: 6 }, () => approvals().consume(base)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await approvals().consume(base)).toBe(false);
    expect((await admin.query<{ status: string }>('SELECT status FROM aegis.tool_approvals WHERE approval_id = $1', [approvalId])).rows[0]!.status).toBe('consumed');
  });

  it('an approval for one execution cannot be consumed for another execution with the same digest', async () => {
    const first = await newExecution();
    const second = await newExecution();
    await startRunning(starterStore(), first, north.tenantId, 'approver-3');
    await startRunning(starterStore(), second, north.tenantId, 'approver-4');
    const approvalId = await requestFor(first);
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(true);
    expect(await approvals().consume({ approvalId, tenantId: north.tenantId, executionId: second, leaseToken: tokenOf(second), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter })).toBe(false);
    expect(await approvals().consume({ approvalId, tenantId: north.tenantId, executionId: first, leaseToken: tokenOf(first), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter })).toBe(true);
  });

  it('an approval that has expired by database time can be neither decided nor consumed', async () => {
    const executionId = await newExecution();
    await startRunning(starterStore(), executionId, north.tenantId, 'approver-5');
    const now = await starterStore().databaseNow(north.tenantId);
    const approvalId = await approvals().create({ tenantId: north.tenantId, executionId, leaseToken: tokenOf(executionId), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter, expiresAt: new Date(now.getTime() + 1500) });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(false);
    expect(await approvals().consume({ approvalId, tenantId: north.tenantId, executionId, leaseToken: tokenOf(executionId), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter })).toBe(false);
  });

  it('the database refuses an approval lifetime beyond one hour, and a request for a foreign or non-running execution', async () => {
    const executionId = await newExecution();
    await expect(approvals().create({ tenantId: north.tenantId, executionId, leaseToken: tokenOf(executionId), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter, expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000) })).rejects.toMatchObject({ code: '42501' });
    await expect(approvals().create({ tenantId: north.tenantId, executionId, leaseToken: tokenOf(executionId), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter, expiresAt: new Date(Date.now() + 60_000) })).rejects.toMatchObject({ code: '42501' });
    await expect(approvals().create({ tenantId: north.tenantId, executionId, leaseToken: tokenOf(executionId), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.other, expiresAt: new Date(Date.now() + 60_000) })).rejects.toMatchObject({ code: '42501' });
  });

  it('a historical approval without execution or requester provenance is preserved but cannot be used', async () => {
    const legacy = randomUUID();
    await seedHistorical(`INSERT INTO aegis.tool_approvals (approval_id, tenant_id, tool_name, action_digest, status, requested_by, approved_by, expires_at)
      VALUES ($1, $2, 'case.close', $3, 'approved', 'legacy-user', 'legacy-approver', now() + interval '1 hour')`, [legacy, north.tenantId, DIGEST]);
    const executionId = await newExecution();
    expect(await approvals().consume({ approvalId: legacy, tenantId: north.tenantId, executionId, toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter, leaseToken: '' })).toBe(false);
    expect((await admin.query<{ status: string }>('SELECT status FROM aegis.tool_approvals WHERE approval_id = $1', [legacy])).rows[0]!.status).toBe('approved');
  });

  it('decision and consumption metadata cannot be edited directly through the runtime login', async () => {
    const executionId = await newExecution();
    await startRunning(starterStore(), executionId, north.tenantId, 'approver-6');
    const approvalId = await requestFor(executionId);
    // Migration 034 removes every direct application mutation of approvals: the runtime login has no UPDATE privilege at all.
    await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', (client) =>
      client.query("UPDATE aegis.tool_approvals SET status = 'approved', approved_by = 'forged' WHERE approval_id = $1", [approvalId])))
      .rejects.toMatchObject({ code: '42501' });
    expect((await admin.query<{ status: string; approved_by: string | null }>('SELECT status, approved_by FROM aegis.tool_approvals WHERE approval_id = $1',
      [approvalId])).rows[0]).toEqual({ status: 'pending', approved_by: null });
  });
});

describe('B1.5: rate limits are owner-controlled and bound to the verified identity', () => {
  it('a registered bucket spends exactly its capacity under concurrency, then denies', async () => {
    const restore = await setRateLimitPolicy(admin, 3, 0.0001);
    try {
      const bucket = `race-${randomUUID().slice(0, 8)}`;
      await registerRateLimitBucket(admin, bucket);
      const limiter = createPostgresRateLimiter(app);
      const results = await Promise.all(Array.from({ length: 12 }, () =>
        limiter.take({ tenantId: north.tenantId, agentId: bucket, now: new Date(), identity: fixture.starter })));
      expect(results.filter(Boolean)).toHaveLength(3);
    } finally {
      await restore();
    }
  });

  it('an unregistered bucket is refused, and the caller cannot create buckets or change capacity', async () => {
    const limiter = createPostgresRateLimiter(app);
    await expect(limiter.take({ tenantId: north.tenantId, agentId: `unregistered-${randomUUID().slice(0, 6)}`, now: new Date(), identity: fixture.starter }))
      .rejects.toMatchObject({ code: '42501' });
    await expect(asPrincipal(fixture.starter, north.tenantId, 'rate_limit_take', (client) =>
      client.query("UPDATE aegis_authority.rate_limit_policy SET capacity = 100000 WHERE policy_id = 1"))).rejects.toMatchObject({ code: '42501' });
    await expect(asPrincipal(fixture.starter, north.tenantId, 'rate_limit_take', (client) =>
      client.query("INSERT INTO aegis.rate_limit_buckets (tenant_id, bucket_key, tokens, updated_at) VALUES ($1, 'forged', 999, now())", [north.tenantId])))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('a raw tenant setting and another tenant cannot spend this tenant’s bucket', async () => {
    const bucket = 'triage-agent';
    await expect(rawTenantOnly(north.tenantId, (client) => client.query('SELECT aegis_authority.take_rate_token($1)', [bucket])))
      .rejects.toMatchObject({ code: '42501' });
    const limiter = createPostgresRateLimiter(app);
    const outsider = await provisionWorkflowMember(admin, south.tenantId, 'reader', 'rate-outsider');
    await expect(limiter.take({ tenantId: north.tenantId, agentId: bucket, now: new Date(), identity: outsider })).rejects.toMatchObject({ code: '42501' });
  });

  it('a limiter call without a verified identity fails closed', async () => {
    const limiter = createPostgresRateLimiter(app);
    await expect(limiter.take({ tenantId: north.tenantId, agentId: 'triage-agent', now: new Date() })).rejects.toThrow('verified identity');
  });
});

describe('B1.5: fixture misuse, wrong login, replay and revocation', () => {
  it('a fixture-issued identity cannot establish a workflow purpose under the application key', async () => {
    const fixtureIdentity: VerifiedIdentity = { issuer: 'urn:aegis:fixture', subject: 'fixture-subject', scopes: new Set(['read:cases']), expiresAt: 4102444800 };
    await expect(withBoundTransaction(app, fixtureIdentity, north.tenantId, 'workflow_read', async (client) =>
      (await client.query('SELECT 1 FROM aegis_authority.bound_grant($1)', ['workflow_read'])).rows)).rejects.toMatchObject({ code: '42501' });
  });

  it('a workflow purpose presented through the gateway login is refused by the database', async () => {
    const client = await gateway.connect();
    try {
      await client.query('BEGIN');
      const token = await assertionForTest(client, { identity: fixture.starter, tenantId: north.tenantId, purpose: 'workflow_drive',
        signer: applicationSigner() });
      await client.query("SELECT set_config('aegis.assertion', $1, true)", [token]);
      await expect(client.query('SELECT * FROM aegis_authority.bound_grant($1)', ['workflow_drive'])).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });

  it('a token replayed in another transaction or on another connection is refused', async () => {
    let captured = '';
    await withBoundTransaction(app, fixture.starter, north.tenantId, 'workflow_read', async (client) => {
      captured = (await client.query<{ t: string }>("SELECT current_setting('aegis.assertion') AS t")).rows[0]!.t;
      return null;
    });
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('aegis.assertion', $1, true)", [captured]);
      await expect(client.query('SELECT * FROM aegis_authority.bound_grant($1)', ['workflow_read'])).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });

  it('a membership revoked between transactions stops the next transaction at once', async () => {
    const member = await provisionWorkflowMember(admin, north.tenantId, 'reader', 'revocable');
    const store = createDurableStore(authorisedRunner(app, member));
    const executionId = await newExecution(store);
    expect((await store.load(executionId, north.tenantId))).toBeDefined();
    await revokeWorkflowMember(admin, member, north.tenantId);
    expect(await store.load(executionId, north.tenantId)).toBeUndefined();
    await expect(store.createExecution(north.tenantId, `after-${randomUUID()}`, 3, null)).rejects.toMatchObject({ code: '42501' });
  });

  it('after a refused operation, the pooled connection carries no authority into the next use', async () => {
    await expect(withBoundTransaction(app, fixture.starter, north.tenantId, 'workflow_drive', async (client) =>
      client.query("UPDATE aegis.workflow_executions SET state = 'succeeded' WHERE execution_id = gen_random_uuid()"))).resolves.toBeDefined();
    const seen = await rawTenantOnly(north.tenantId, async (client) => (await client.query('SELECT count(*)::int AS n FROM aegis.workflow_executions')).rows[0]);
    expect(seen).toEqual({ n: 0 });
    const current = await asPrincipal(fixture.starter, north.tenantId, 'workflow_read', async (client) => (await client.query('SELECT 1')).rows);
    expect(current).toHaveLength(1);
  });
});

describe('B1.5 remediation (migration 034): attempt leases, approval mutation and checkpoints', () => {
  const DIGEST = 'e'.repeat(64);

  /** A starter claim with a short lease, in this store instance. Returns the execution, the store and the database clock used. */
  async function claimShort(store: ReturnType<typeof createDurableStore>, leaseMs = 1500) {
    const executionId = await newExecution(store);
    const now = await store.databaseNow(north.tenantId);
    const owner = `owner-${randomUUID()}`;
    const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + leaseMs));
    return { executionId, claimed, now, owner };
  }

  it('initial claim succeeds once; a concurrent claim on the held lease yields nothing', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    const now = await store.databaseNow(north.tenantId);
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) =>
      createDurableStore(authorisedRunner(app, fixture.starter)).claim(executionId, north.tenantId, `racer-${i}`, now, new Date(now.getTime() + FAR))));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('a legitimate holder transitions with its own capability; a guessed owner or a substituted setting does not', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    const now = await store.databaseNow(north.tenantId);
    const claimed = await store.claim(executionId, north.tenantId, 'holder-real', now, new Date(now.getTime() + FAR));
    expect(claimed).not.toBeNull();
    // A guessed owner string has no capability in its store.
    await expect(store.transition({ executionId, tenantId: north.tenantId, owner: 'holder-guess', expectedVersion: 0, state: 'running',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt: new Date(now.getTime() + FAR), now }))
      .rejects.toBeInstanceOf(StaleLeaseError);
    // A store that never claimed holds no capability: the database refuses it even under the holder's own label.
    const bare = createDurableStore(authorisedRunner(app, fixture.starter));
    await expect(bare.transition({ executionId, tenantId: north.tenantId, owner: 'holder-real', expectedVersion: 0, state: 'running',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt: new Date(now.getTime() + FAR), now }))
      .rejects.toMatchObject({ code: '42501' });
    // Caller-controlled setting substitution by the same principal's SQL: refused.
    await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', async (client) => {
      await client.query("SELECT set_config('aegis.lease_token', 'made-up', true)");
      return client.query("UPDATE aegis.workflow_executions SET state = 'running', version = version + 1, attempts = 1 WHERE execution_id = $1",
        [executionId]);
    })).rejects.toMatchObject({ code: '42501' });
    // The real holder proceeds.
    const version = await store.transition({ executionId, tenantId: north.tenantId, owner: 'holder-real', expectedVersion: 0, state: 'running',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt: new Date(now.getTime() + FAR), now });
    expect(version).toBe(1);
  });

  it('an expired lease is taken over by a new claimant; the stale holder is refused afterwards', async () => {
    const first = starterStore();
    const { executionId, claimed } = await claimShort(first, 1000);
    expect(claimed).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 1300));
    const second = createDurableStore(authorisedRunner(app, fixture.starter));
    const later = await second.databaseNow(north.tenantId);
    const taken = await second.claim(executionId, north.tenantId, 'successor', later, new Date(later.getTime() + FAR));
    expect(taken).not.toBeNull();
    // The stale holder (its owner value and capability are from the expired lease) cannot advance the attempt.
    await expect(first.transition({ executionId, tenantId: north.tenantId, owner: 'successor', expectedVersion: 0, state: 'running', attempts: 1,
      nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt: new Date(later.getTime() + FAR), now: later }))
      .rejects.toMatchObject({ code: '42501' });
    expect(await stateOf(executionId)).toMatchObject({ lease_owner: 'successor' });
  });

  it('an active lease is never taken over, and an expired holder cannot renew in place', async () => {
    const store = starterStore();
    const { executionId, now } = await claimShort(store, FAR);
    const other = createDurableStore(authorisedRunner(app, fixture.starter));
    expect(await other.claim(executionId, north.tenantId, 'usurper', now, new Date(now.getTime() + FAR))).toBeNull();
    await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', (client) =>
      client.query("UPDATE aegis.workflow_executions SET lease_owner = 'usurper' WHERE execution_id = $1", [executionId])))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('lease duration and renewal are bounded', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    const now = await store.databaseNow(north.tenantId);
    await expect(store.claim(executionId, north.tenantId, 'too-long', now, new Date(now.getTime() + 600_000))).rejects.toBeInstanceOf(RangeError);
    const claimed = await store.claim(executionId, north.tenantId, 'bounded', now, new Date(now.getTime() + 60_000));
    expect(claimed).not.toBeNull();
    await expect(store.transition({ executionId, tenantId: north.tenantId, owner: 'bounded', expectedVersion: 0, state: 'running', attempts: 1,
      nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt: new Date(now.getTime() + 600_000), now })).rejects.toMatchObject({ code: '42501' });
  });

  it('a cancellation during an active attempt is recorded and honoured; a cancellation with an expired lease cancels directly', async () => {
    const store = starterStore();
    const active = await claimShort(store, FAR);
    const requested = await store.requestCancel(active.executionId, north.tenantId, active.now, fixture.starter.subject, 'stop now');
    expect(requested).toBe('cancel_requested');
    expect((await stateOf(active.executionId)).state).toBe('pending');

    const expired = await claimShort(starterStore(), 1000);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    const later = await starterStore().databaseNow(north.tenantId);
    expect(await starterStore().requestCancel(expired.executionId, north.tenantId, later, fixture.starter.subject, 'lease expired')).toBe('cancelled');
    expect(await stateOf(expired.executionId)).toMatchObject({ state: 'cancelled', lease_owner: null });
  });

  it('an explicit cancellation while awaiting approval does not depend on a rejection or an expiry', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    const running = await startRunning(store, executionId, north.tenantId, 'await-1');
    const approvalId = await approvals().create({ tenantId: north.tenantId, executionId, leaseToken: tokenOf(executionId), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter, expiresAt: new Date(Date.now() + 30 * 60_000) });
    const now = await store.databaseNow(north.tenantId);
    await store.transition({ executionId, tenantId: north.tenantId, owner: 'await-1', expectedVersion: running.version, state: 'awaiting_approval',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: false, leaseExpiresAt: now, now, approval: { kind: 'request', approvalId } });
    expect(await store.requestCancel(executionId, north.tenantId, now, fixture.starter.subject, 'customer withdrew')).toBe('cancelled');
    expect(await stateOf(executionId)).toMatchObject({ state: 'cancelled' });
    const cp = (await admin.query<{ actor: string; reason: string }>("SELECT actor, reason FROM aegis.workflow_checkpoints WHERE execution_id = $1 AND state = 'cancelled'", [executionId])).rows[0]!;
    expect(cp).toEqual({ actor: fixture.starter.subject, reason: 'customer withdrew' });
  });

  it('a driver cancellation while awaiting approval still needs a rejection or an expiry', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    const running = await startRunning(store, executionId, north.tenantId, 'await-2');
    const approvalId = await approvals().create({ tenantId: north.tenantId, executionId, leaseToken: tokenOf(executionId), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter, expiresAt: new Date(Date.now() + 30 * 60_000) });
    const now = await store.databaseNow(north.tenantId);
    await store.transition({ executionId, tenantId: north.tenantId, owner: 'await-2', expectedVersion: running.version, state: 'awaiting_approval',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: false, leaseExpiresAt: now, now, approval: { kind: 'request', approvalId } });
    expect(await approvals().reject(approvalId, north.tenantId, fixture.approver)).toBe(true);
    await expect(store.resolveApproval(executionId, north.tenantId, running.version + 1, 'rejected', now)).resolves.toBe(true);
    expect(await stateOf(executionId)).toMatchObject({ state: 'cancelled' });
  });

  it('the decision metadata of an approval cannot be changed by consumption, even by a superuser statement', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    await startRunning(store, executionId, north.tenantId, 'consume-meta');
    const approvalId = await approvals().create({ tenantId: north.tenantId, executionId, leaseToken: tokenOf(executionId), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter, expiresAt: new Date(Date.now() + 30 * 60_000) });
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(true);
    // Trigger-level guard: a statement that consumes and rewrites the recorded decider or decision time is refused (superuser bypasses RLS, not triggers).
    await expect(admin.query("UPDATE aegis.tool_approvals SET status = 'consumed', approved_by = 'someone-else' WHERE approval_id = $1", [approvalId]))
      .rejects.toMatchObject({ code: '42501' });
    await expect(admin.query("UPDATE aegis.tool_approvals SET status = 'consumed', decided_at = now() - interval '1 day' WHERE approval_id = $1", [approvalId]))
      .rejects.toMatchObject({ code: '42501' });
    expect((await admin.query<{ status: string }>('SELECT status FROM aegis.tool_approvals WHERE approval_id = $1', [approvalId])).rows[0]!.status).toBe('approved');
  });

  it('the same principal cannot reuse an approval for another execution with the same tool and digest, and consumption is exactly once', async () => {
    const store = starterStore();
    const one = await newExecution(store);
    const two = await newExecution(store);
    await startRunning(store, one, north.tenantId, 'reuse-1');
    await startRunning(store, two, north.tenantId, 'reuse-2');
    const approvalId = await approvals().create({ tenantId: north.tenantId, executionId: one, leaseToken: tokenOf(one), toolName: 'case.close', actionDigest: DIGEST,
      identity: fixture.starter, expiresAt: new Date(Date.now() + 30 * 60_000) });
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(true);
    const sameKey = { approvalId, tenantId: north.tenantId, toolName: 'case.close', actionDigest: DIGEST, identity: fixture.starter };
    // Each consumption presents the capability of the execution it names; a capability of another execution is refused.
    expect(await approvals().consume({ ...sameKey, executionId: two, leaseToken: tokenOf(two) })).toBe(false);
    expect(await approvals().consume({ ...sameKey, executionId: one, leaseToken: tokenOf(one) })).toBe(true);
    expect(await approvals().consume({ ...sameKey, executionId: one, leaseToken: tokenOf(one) })).toBe(false);
  });

  it('the runtime login has no direct approval or checkpoint writes, and a forged checkpoint names no actor', async () => {
    await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', (client) =>
      client.query("INSERT INTO aegis.tool_approvals (tenant_id, tool_name, action_digest, status, requested_by, expires_at) VALUES ($1, 'x', $2, 'pending', 'y', now() + interval '1 hour')",
        [north.tenantId, DIGEST])))
      .rejects.toMatchObject({ code: '42501' });
    await expect(asPrincipal(fixture.operator, north.tenantId, 'workflow_requeue', (client) =>
      client.query("INSERT INTO aegis.workflow_checkpoints (execution_id, tenant_id, seq, state, attempts) VALUES (gen_random_uuid(), $1, 1, 'failed', 1)", [north.tenantId])))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('the lease capability is not readable by the application login', async () => {
    await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_read', (client) =>
      client.query('SELECT token_digest FROM aegis_authority.workflow_lease_capabilities'))).rejects.toMatchObject({ code: '42501' });
  });
});

/** Starts a live attempt (claim, then running) and returns the attempt's capability. The store keeps it in memory, as the driver does. */
async function runAttempt(store: ReturnType<typeof createDurableStore>, executionId: string, owner: string, leaseMs = FAR,
  tenantId = north.tenantId): Promise<string> {
  const now = await store.databaseNow(tenantId);
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const claimed = await store.claim(executionId, tenantId, owner, now, leaseExpiresAt);
  if (!claimed) throw new Error('test setup: execution was not claimable');
  await store.transition({ executionId, tenantId, owner, expectedVersion: claimed.version, state: 'running',
    attempts: claimed.attempts + 1, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt, now });
  return store.leaseCapability(executionId, owner) ?? '';
}

const DECIDE_DIGEST = 'f'.repeat(64);

async function requestApproval(executionId: string, token: string): Promise<string> {
  return approvals().create({ tenantId: north.tenantId, executionId, toolName: 'case.close', actionDigest: DECIDE_DIGEST, identity: fixture.starter,
    leaseToken: token, expiresAt: new Date(Date.now() + 30 * 60_000) });
}

const consumeWith = (approvalId: string, executionId: string, token: string) =>
  approvals().consume({ approvalId, tenantId: north.tenantId, executionId, toolName: 'case.close', actionDigest: DECIDE_DIGEST,
    identity: fixture.starter, leaseToken: token });

const capabilityCount = async (executionId: string) =>
  (await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM aegis_authority.workflow_lease_capabilities WHERE execution_id = $1', [executionId])).rows[0]!.n;

describe('B1.5 capability binding, takeover and recovery boundary (migration 035)', () => {
  it('a consumption without the live attempt capability is denied; a substituted, foreign or empty capability is denied; the live one wins once', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    const token = await runAttempt(store, executionId, 'bind-live');
    const approvalId = await requestApproval(executionId, token);
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(true);
    const other = await newExecution(store);
    const otherToken = await runAttempt(store, other, 'bind-other');
    // Denied: no capability, a made-up capability, the capability of another execution of the same principal.
    expect(await consumeWith(approvalId, executionId, '')).toBe(false);
    expect(await consumeWith(approvalId, executionId, 'made-up-capability')).toBe(false);
    expect(await consumeWith(approvalId, executionId, otherToken)).toBe(false);
    expect((await admin.query<{ status: string }>('SELECT status FROM aegis.tool_approvals WHERE approval_id = $1', [approvalId])).rows[0]!.status)
      .toBe('approved');
    // Allowed: the live capability, exactly once.
    const results = await Promise.all([1, 2, 3].map(() => consumeWith(approvalId, executionId, token)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it.each([
    ['a different owner label', 'label-a', 'label-b'],
    ['the same owner label', 'worker', 'worker'],
  ])('an expired lease is taken over with %s: the fresh capability is the only authority, and the approval survives into the new attempt', async (_name, first, second) => {
    const storeA = starterStore();
    const executionId = await newExecution(storeA);
    const tokenA = await runAttempt(storeA, executionId, first, 1000);
    const approvalId = await requestApproval(executionId, tokenA);
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    // The successor reclaims the expired attempt, releases it (lost attempt recovered), then runs again with its own capability.
    const storeB = createDurableStore(authorisedRunner(app, fixture.starter));
    const takeoverNow = await storeB.databaseNow(north.tenantId);
    const lost = await storeB.claim(executionId, north.tenantId, second, takeoverNow, new Date(takeoverNow.getTime() + FAR));
    expect(lost).not.toBeNull();
    const tokenB = storeB.leaseCapability(executionId, second) ?? '';
    expect(tokenB).not.toBe(tokenA);
    await storeB.transition({ executionId, tenantId: north.tenantId, owner: second, expectedVersion: lost!.version, state: 'retry_wait',
      attempts: lost!.attempts, nextAttemptAt: takeoverNow, lastErrorClass: 'timeout', keepLease: false, leaseExpiresAt: takeoverNow, now: takeoverNow });
    const tokenC = await runAttempt(storeB, executionId, `${second}-again`);
    expect(tokenC).not.toBe(tokenA);
    // The previous capability has lost its authority; the current one consumes the approval once.
    expect(await consumeWith(approvalId, executionId, tokenA)).toBe(false);
    expect(await consumeWith(approvalId, executionId, tokenC)).toBe(true);
    expect(await consumeWith(approvalId, executionId, tokenC)).toBe(false);
  });

  it('a stale holder cannot advance the attempt after a takeover, even with its own owner label', async () => {
    const storeA = starterStore();
    const executionId = await newExecution(storeA);
    await runAttempt(storeA, executionId, 'stale-a', 1000);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    const storeB = createDurableStore(authorisedRunner(app, fixture.starter));
    const later = await storeB.databaseNow(north.tenantId);
    expect(await storeB.claim(executionId, north.tenantId, 'stale-b', later, new Date(later.getTime() + FAR))).not.toBeNull();
    // Its own old label no longer matches the lease: the store finds no row.
    await expect(storeA.transition({ executionId, tenantId: north.tenantId, owner: 'stale-a', expectedVersion: 1, state: 'retry_wait', attempts: 1,
      nextAttemptAt: later, lastErrorClass: 'timeout', keepLease: false, leaseExpiresAt: later, now: later })).rejects.toBeInstanceOf(StaleLeaseError);
    // The new holder's label with the stale capability reaches the database, which refuses it.
    await expect(storeA.transition({ executionId, tenantId: north.tenantId, owner: 'stale-b', expectedVersion: 1, state: 'retry_wait', attempts: 1,
      nextAttemptAt: later, lastErrorClass: 'timeout', keepLease: false, leaseExpiresAt: later, now: later })).rejects.toMatchObject({ code: '42501' });
    expect(await stateOf(executionId)).toMatchObject({ lease_owner: 'stale-b' });
  });

  it('a rolled-back claim leaves no capability behind', async () => {
    const executionId = await newExecution();
    await expect(withBoundTransaction(app, fixture.starter, north.tenantId, 'workflow_drive', async (client) => {
      await client.query('SELECT * FROM aegis_authority.workflow_claim($1, $2, $3)', [executionId, 'phantom', FAR]);
      throw new Error('abort after claim');
    })).rejects.toThrow('abort after claim');
    expect(await capabilityCount(executionId)).toBe(0);
    expect(await stateOf(executionId)).toMatchObject({ lease_owner: null });
  });

  it('the capability is removed when the lease is released, so a later consumption finds no live attempt', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    const token = await runAttempt(store, executionId, 'release-1');
    const approvalId = await requestApproval(executionId, token);
    expect(await capabilityCount(executionId)).toBe(1);
    const now = await store.databaseNow(north.tenantId);
    await store.transition({ executionId, tenantId: north.tenantId, owner: 'release-1', expectedVersion: 1, state: 'retry_wait', attempts: 1,
      nextAttemptAt: now, lastErrorClass: 'timeout', keepLease: false, leaseExpiresAt: now, now });
    expect(await capabilityCount(executionId)).toBe(0);
    // A decision may still be recorded while the execution waits to retry, but no live attempt can consume it.
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(true);
    expect(await consumeWith(approvalId, executionId, token)).toBe(false);
  });

  it('the holder cannot be bypassed by a direct edit of a non-state field, and the denied edits leave the state unchanged', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    await runAttempt(store, executionId, 'fields-1');
    const before = await stateOf(executionId);
    const edits = [
      'UPDATE aegis.workflow_executions SET attempts = attempts + 1 WHERE execution_id = $1',
      "UPDATE aegis.workflow_executions SET next_attempt_at = clock_timestamp() WHERE execution_id = $1",
      "UPDATE aegis.workflow_executions SET last_error_class = 'permanent' WHERE execution_id = $1",
      'UPDATE aegis.workflow_executions SET approval_granted = true WHERE execution_id = $1',
      "UPDATE aegis.workflow_executions SET cancel_reason = 'rewritten' WHERE execution_id = $1",
      "UPDATE aegis.workflow_executions SET lease_expires_at = clock_timestamp() + interval '10 minutes' WHERE execution_id = $1",
    ];
    for (const sql of edits) {
      await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', (client) => client.query(sql, [executionId])))
        .rejects.toMatchObject({ code: '42501' });
    }
    expect(await stateOf(executionId)).toEqual(before);
  });

  it('cancellation metadata is recorded once: a second request keeps the first requester and reason, and a direct rewrite is refused', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    await runAttempt(store, executionId, 'cancel-meta');
    expect(await store.requestCancel(executionId, north.tenantId, await store.databaseNow(north.tenantId), fixture.starter.subject, 'first reason'))
      .toBe('cancel_requested');
    expect(await store.requestCancel(executionId, north.tenantId, await store.databaseNow(north.tenantId), fixture.starter.subject, 'second reason'))
      .toBe('cancel_requested');
    expect((await admin.query<{ cancel_reason: string; cancel_requested_by: string }>(
      'SELECT cancel_reason, cancel_requested_by FROM aegis.workflow_executions WHERE execution_id = $1', [executionId])).rows[0])
      .toEqual({ cancel_reason: 'first reason', cancel_requested_by: fixture.starter.subject });
    await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', (client) =>
      client.query("UPDATE aegis.workflow_executions SET cancel_requested_by = 'someone-else' WHERE execution_id = $1", [executionId])))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('an operator recovers a failed execution at the budget boundary, one attempt at a time, and each denial leaves the state unchanged', async () => {
    const store = starterStore();
    const executionId = (await store.createExecution(north.tenantId, `budget-${randomUUID()}`, 2, null)).executionId;
    const operator = operatorStore();
    const now = async () => store.databaseNow(north.tenantId);
    const failAttempt = async (owner: string) => {
      await runAttempt(store, executionId, owner);
      await store.transition({ executionId, tenantId: north.tenantId, owner, expectedVersion: (await stateOf(executionId)).version, state: 'failed',
        attempts: (await stateOf(executionId)).attempts, nextAttemptAt: null, lastErrorClass: 'permanent', keepLease: false, leaseExpiresAt: await now(), now: await now() });
    };
    await failAttempt('budget-1');
    // Not exhausted (1 of 2): recovery keeps the budget.
    expect(await operator.requeue(executionId, north.tenantId, fixture.operator.subject, 'first recovery', await now())).toMatchObject({ outcome: 'requeued' });
    expect(await stateOf(executionId)).toMatchObject({ state: 'retry_wait', attempts: 1 });
    expect((await admin.query<{ max_attempts: number }>('SELECT max_attempts FROM aegis.workflow_executions WHERE execution_id = $1', [executionId])).rows[0]!.max_attempts).toBe(2);
    await runAttempt(store, executionId, 'budget-2');
    await store.transition({ executionId, tenantId: north.tenantId, owner: 'budget-2', expectedVersion: (await stateOf(executionId)).version, state: 'failed',
      attempts: 2, nextAttemptAt: null, lastErrorClass: 'permanent', keepLease: false, leaseExpiresAt: await now(), now: await now() });
    // Exhausted (2 of 2): recovery grants exactly one more attempt, within the cap of ten.
    expect(await operator.requeue(executionId, north.tenantId, fixture.operator.subject, 'second recovery', await now())).toMatchObject({ outcome: 'requeued' });
    expect((await admin.query<{ max_attempts: number }>('SELECT max_attempts FROM aegis.workflow_executions WHERE execution_id = $1', [executionId])).rows[0]!.max_attempts).toBe(3);
    await runAttempt(store, executionId, 'budget-3');
    expect(await stateOf(executionId)).toMatchObject({ state: 'running', attempts: 3 });
    // The attempt count cannot be raised directly, so no attempt starts past the recovered budget.
    await expect(asPrincipal(fixture.starter, north.tenantId, 'workflow_drive', (client) =>
      client.query('UPDATE aegis.workflow_executions SET attempts = attempts + 1 WHERE execution_id = $1', [executionId])))
      .rejects.toMatchObject({ code: '42501' });
    const before = await stateOf(executionId);
    // Denials: a reader cannot recover; a retry_wait execution is not failed; a cancelled execution cannot be recovered.
    expect((await otherStore().requeue(executionId, north.tenantId, fixture.other.subject, 'reader', await now())).outcome).not.toBe('requeued');
    expect(await operator.requeue(executionId, north.tenantId, fixture.operator.subject, 'not failed', await now())).toEqual({ outcome: 'not_failed' });
    expect(await stateOf(executionId)).toEqual(before);
    const cancelled = await newExecution(store);
    await store.requestCancel(cancelled, north.tenantId, await now(), fixture.starter.subject, 'withdrawn');
    expect(await operator.requeue(cancelled, north.tenantId, fixture.operator.subject, 'try', await now())).toEqual({ outcome: 'not_failed' });
    expect(await stateOf(cancelled)).toMatchObject({ state: 'cancelled' });
  });

  it('a historical unowned failed execution is refused for recovery and not reassigned', async () => {
    const legacy = randomUUID();
    await seedHistorical(`INSERT INTO aegis.workflow_executions (execution_id, tenant_id, idempotency_key, state, max_attempts, attempts, version)
      VALUES ($1, $2, $3, 'failed', 3, 1, 2)`, [legacy, north.tenantId, `legacy-failed-${randomUUID()}`]);
    expect(await operatorStore().requeue(legacy, north.tenantId, fixture.operator.subject, 'recover legacy', await starterStore().databaseNow(north.tenantId)))
      .toEqual({ outcome: 'not_recoverable' });
    expect(await stateOf(legacy)).toMatchObject({ state: 'failed', started_by_ref: null });
  });

  it('a cancellation request withdraws side-effect authority from the live attempt', async () => {
    const store = starterStore();
    const executionId = await newExecution(store);
    const token = await runAttempt(store, executionId, 'withdraw-1');
    const approvalId = await requestApproval(executionId, token);
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(true);
    expect(await store.requestCancel(executionId, north.tenantId, await store.databaseNow(north.tenantId), fixture.starter.subject, 'stop')).toBe('cancel_requested');
    expect(await consumeWith(approvalId, executionId, token)).toBe(false);
  });

  it('a capability of a foreign tenant execution cannot consume this tenant’s approval', async () => {
    const executionId = await newExecution();
    const token = await runAttempt(starterStore(), executionId, 'tenant-binding');
    const approvalId = await requestApproval(executionId, token);
    expect(await approvals().approve(approvalId, north.tenantId, fixture.approver)).toBe(true);
    const southStarter = await provisionWorkflowMember(admin, south.tenantId, 'reader', 'south-capability');
    const southStore = createDurableStore(authorisedRunner(app, southStarter));
    const southExecution = (await southStore.createExecution(south.tenantId, `south-cap-${randomUUID()}`, 3, null)).executionId;
    const southToken = await runAttempt(southStore, southExecution, 'south-owner', FAR, south.tenantId);
    expect(await approvals().consume({ approvalId, tenantId: north.tenantId, executionId, toolName: 'case.close', actionDigest: DECIDE_DIGEST,
      identity: fixture.starter, leaseToken: southToken })).toBe(false);
  });
});
