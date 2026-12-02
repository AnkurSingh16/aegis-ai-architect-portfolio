import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createDatabasePool } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { authorisedRunner, type VerifiedIdentity } from '../auth/authority-session.js';
import { createDurableStore, IdempotencyConflictError } from './durable-store.js';
import { type DriverLogRecord, runDurableAttempt } from './durable-driver.js';
import { provisionWorkflowMember } from './workflow-test-authority.js';

// Real PostgreSQL checks for migrations 008 and 033 and the durable execution driver. One member starts and drives every execution
// here (the database lets only the starter drive it). Lease and retry times are the database's: the driver is given the store's
// databaseNow, and tests that wait for a delay or a lease expiry really wait for it, with short delays.
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error('Set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL for real PostgreSQL tests.');

const admin = new Pool({ connectionString: adminUrl, max: 1 });
const pool = createDatabasePool(runtimeUrl, 6);
const tenantA = randomUUID();
const tenantB = randomUUID();
// Short delays, so a retry can really elapse in a test. There is no jitter, so the delay is exact.
const policy = { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 800 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let starter: VerifiedIdentity;
let other: VerifiedIdentity;
let outsider: VerifiedIdentity;
let store: ReturnType<typeof createDurableStore>;
let outsiderStore: ReturnType<typeof createDurableStore>;

function driver(executionId: string, tenantId: string, owner: string, step: (attempt: number) => Promise<void>) {
  return {
    store, executionId, tenantId, owner, policy, leaseMs: 5000, timeoutMs: 2000,
    clock: () => new Date(), databaseTime: (tenant: string) => store.databaseNow(tenant),
    step: (attempt: number) => step(attempt),
  };
}

beforeAll(async () => {
  // Idempotent: applies only pending migrations, so this file does not depend on test file order.
  await migrateDatabase(adminUrl, process.env.DATABASE_APP_PASSWORD ?? '', process.env.DATABASE_INGEST_PASSWORD ?? '');
  await admin.query("INSERT INTO aegis.tenants (id, name) VALUES ($1, 'Synthetic North'), ($2, 'Synthetic South')", [tenantA, tenantB]);
  starter = await provisionWorkflowMember(admin, tenantA, 'reader', 'exec-starter');
  other = await provisionWorkflowMember(admin, tenantA, 'reader', 'exec-other');
  outsider = await provisionWorkflowMember(admin, tenantB, 'reader', 'exec-outsider');
  store = createDurableStore(authorisedRunner(pool, starter));
  outsiderStore = createDurableStore(authorisedRunner(pool, outsider));
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

describe('durable execution in real PostgreSQL', () => {
  it('creates idempotently: the same key returns the same execution', async () => {
    const key = `key-${randomUUID()}`;
    const first = await store.createExecution(tenantA, key, 3);
    const second = await store.createExecution(tenantA, key, 3);
    expect(first.created).toBe(true);
    expect(second).toEqual({ executionId: first.executionId, created: false });
  });

  it('refuses a second principal that reuses the key, and discloses no execution id', async () => {
    const key = `shared-${randomUUID()}`;
    const first = await store.createExecution(tenantA, key, 3);
    const otherStore = createDurableStore(authorisedRunner(pool, other));
    const refusal = await otherStore.createExecution(tenantA, key, 3).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(IdempotencyConflictError);
    expect((refusal as Error).message).not.toContain(first.executionId);
    // Reading is tenant-wide, but driving is the starter's alone: the other member cannot claim it.
    expect(await otherStore.claim(first.executionId, tenantA, 'worker-other', await otherStore.databaseNow(tenantA),
      new Date(Date.now() + 5000))).toBeNull();
  });

  it('runs a successful execution and records each checkpoint in order', async () => {
    const { executionId } = await store.createExecution(tenantA, `ok-${randomUUID()}`, 3);
    const outcome = await runDurableAttempt(driver(executionId, tenantA, 'worker-1', async () => undefined));
    expect(outcome).toEqual({ status: 'succeeded', attempt: 1 });
    const loaded = await store.load(executionId, tenantA);
    expect(loaded?.execution.state).toBe('succeeded');
    expect(loaded?.checkpoints.map((c) => [c.seq, c.state, c.attempts])).toEqual([[1, 'running', 1], [2, 'succeeded', 1]]);
  });

  it('retries a transient failure after its delay and succeeds on the next attempt', async () => {
    const { executionId } = await store.createExecution(tenantA, `retry-${randomUUID()}`, 3);
    const flaky = async (attempt: number) => {
      if (attempt === 1) throw Object.assign(new Error('upstream reset'), { code: 'ECONNRESET' });
    };
    const before = await store.databaseNow(tenantA);
    const first = await runDurableAttempt(driver(executionId, tenantA, 'worker-1', flaky));
    expect(first).toMatchObject({ status: 'retry_scheduled', attempt: 1 });
    // The retry time is the database's clock plus the policy delay (200 ms), not a value the worker chose.
    const delay = (first as { nextAttemptAt: Date }).nextAttemptAt.getTime() - before.getTime();
    expect(delay).toBeGreaterThanOrEqual(200);
    expect(delay).toBeLessThan(5000);
    // Not due yet: nothing can be claimed.
    expect(await runDurableAttempt(driver(executionId, tenantA, 'worker-1', flaky))).toEqual({ status: 'not_claimable' });
    await sleep(Math.max(0, delay) + 300);
    expect(await runDurableAttempt(driver(executionId, tenantA, 'worker-1', flaky))).toEqual({ status: 'succeeded', attempt: 2 });
  });

  it('stops after the attempt budget is exhausted', async () => {
    const { executionId } = await store.createExecution(tenantA, `exhaust-${randomUUID()}`, 2);
    const always = async () => { throw Object.assign(new Error('down'), { code: 'ETIMEDOUT' }); };
    expect((await runDurableAttempt(driver(executionId, tenantA, 'w', always))).status).toBe('retry_scheduled');
    await sleep(500); // longer than the retry delay (200 ms)
    expect(await runDurableAttempt(driver(executionId, tenantA, 'w', always)))
      .toEqual({ status: 'failed', attempt: 2, errorClass: 'retryable' });
    expect((await store.load(executionId, tenantA))?.execution.state).toBe('failed');
  });

  it('fails permanently without retrying a non-transient error', async () => {
    const { executionId } = await store.createExecution(tenantA, `perm-${randomUUID()}`, 3);
    expect(await runDurableAttempt(driver(executionId, tenantA, 'w', async () => { throw new Error('invalid input'); })))
      .toEqual({ status: 'failed', attempt: 1, errorClass: 'permanent' });
  });

  it('recovers after a crash mid-attempt: the lost attempt counts and a later worker resumes', async () => {
    const { executionId } = await store.createExecution(tenantA, `crash-${randomUUID()}`, 3);
    // Worker A records the start of attempt 1, then dies without finishing or releasing its lease.
    const now = await store.databaseNow(tenantA);
    const leaseExpiresAt = new Date(now.getTime() + 800);
    const claimed = await store.claim(executionId, tenantA, 'worker-A', now, leaseExpiresAt);
    expect(claimed).not.toBeNull();
    await store.transition({ executionId, tenantId: tenantA, owner: 'worker-A', expectedVersion: claimed!.version, state: 'running',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt, now });
    // While the lease is live (by the database clock), worker B cannot touch it.
    expect(await runDurableAttempt(driver(executionId, tenantA, 'worker-B', async () => undefined))).toEqual({ status: 'not_claimable' });
    // After expiry, worker B recovers the lost attempt, then runs the next attempt.
    await sleep(1000);
    const recovered = await runDurableAttempt(driver(executionId, tenantA, 'worker-B', async () => undefined));
    expect(recovered.status).toBe('lost_attempt_recovered');
    expect(await runDurableAttempt(driver(executionId, tenantA, 'worker-B', async () => undefined)))
      .toEqual({ status: 'succeeded', attempt: 2 });
    const loaded = await store.load(executionId, tenantA);
    expect(loaded?.checkpoints.map((c) => c.seq)).toEqual(loaded?.checkpoints.map((_, i) => i + 1));
    expect(loaded?.execution.state).toBe('succeeded');
  });

  it('lets exactly one of two concurrent claimants win', async () => {
    const { executionId } = await store.createExecution(tenantA, `race-${randomUUID()}`, 3);
    const now = await store.databaseNow(tenantA);
    const leaseExpiresAt = new Date(now.getTime() + 5000);
    const [a, b] = await Promise.all([
      store.claim(executionId, tenantA, 'worker-1', now, leaseExpiresAt),
      store.claim(executionId, tenantA, 'worker-2', now, leaseExpiresAt),
    ]);
    expect([a, b].filter((row) => row !== null)).toHaveLength(1);
  });

  it('rejects a stale writer whose version no longer matches', async () => {
    const { executionId } = await store.createExecution(tenantA, `stale-${randomUUID()}`, 3);
    const now = await store.databaseNow(tenantA);
    const leaseExpiresAt = new Date(now.getTime() + 5000);
    const claimed = await store.claim(executionId, tenantA, 'worker-1', now, leaseExpiresAt);
    await store.transition({ executionId, tenantId: tenantA, owner: 'worker-1', expectedVersion: claimed!.version, state: 'running',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt, now });
    await expect(store.transition({ executionId, tenantId: tenantA, owner: 'worker-1', expectedVersion: claimed!.version, state: 'succeeded',
      attempts: 1, nextAttemptAt: null, lastErrorClass: null, keepLease: false, leaseExpiresAt, now: await store.databaseNow(tenantA) }))
      .rejects.toThrow(/stale/);
  });

  it('hides executions from other tenants', async () => {
    const { executionId } = await store.createExecution(tenantA, `iso-${randomUUID()}`, 3);
    // A member of another tenant sees nothing and can claim nothing.
    expect(await outsiderStore.load(executionId, tenantB)).toBeUndefined();
    expect(await outsiderStore.claim(executionId, tenantB, 'worker-x', await outsiderStore.databaseNow(tenantB),
      new Date(Date.now() + 5000))).toBeNull();
  });

  it('keeps checkpoints append-only for the application role', async () => {
    const { executionId } = await store.createExecution(tenantA, `append-${randomUUID()}`, 3);
    await runDurableAttempt(driver(executionId, tenantA, 'w', async () => undefined));
    // Even the starter, with a valid bound authority, has no UPDATE or DELETE on checkpoints.
    const run = authorisedRunner(pool, starter);
    await expect(run(tenantA, 'workflow_drive', (client) =>
      client.query('UPDATE aegis.workflow_checkpoints SET state = $2 WHERE execution_id = $1', [executionId, 'failed']))).rejects.toThrow();
    await expect(run(tenantA, 'workflow_drive', (client) =>
      client.query('DELETE FROM aegis.workflow_checkpoints WHERE execution_id = $1', [executionId]))).rejects.toThrow();
    expect((await store.load(executionId, tenantA))?.checkpoints.map((c) => c.state)).toEqual(['running', 'succeeded']);
  });

  it('logs one record per call with ids and the outcome, and never the error message', async () => {
    const records: DriverLogRecord[] = [];
    const { executionId } = await store.createExecution(tenantA, `log-${randomUUID()}`, 3);
    const base = driver(executionId, tenantA, 'w', async () => { throw new Error('payload SENTINEL-LOG-1'); });
    const outcome = await runDurableAttempt({ ...base, log: (record) => { records.push(record); }, correlationId: 'corr-driver-1' });
    expect(outcome).toEqual({ status: 'failed', attempt: 1, errorClass: 'permanent' });
    expect(records).toEqual([{
      event: 'durable_attempt', executionId, correlationId: 'corr-driver-1', traceId: null, durationMs: expect.any(Number),
      outcome: 'failed', attempt: 1, errorClass: 'permanent',
    }]);
    expect(JSON.stringify(records)).not.toContain('SENTINEL-LOG-1');
  });

  it('keeps the committed outcome when the logger throws', async () => {
    const { executionId } = await store.createExecution(tenantA, `logthrow-${randomUUID()}`, 3);
    const base = driver(executionId, tenantA, 'w', async () => undefined);
    const outcome = await runDurableAttempt({ ...base, log: () => { throw new Error('log sink unavailable'); }, correlationId: null });
    expect(outcome).toEqual({ status: 'succeeded', attempt: 1 });
    expect((await store.load(executionId, tenantA))?.execution.state).toBe('succeeded');
  });
});
