import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createDatabasePool } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { authorisedRunner, type VerifiedIdentity } from '../auth/authority-session.js';
import { actionDigest } from '../security/tool-policy-gateway.js';
import { createPostgresApprovalStore } from '../security/tool-approval-store.js';
import { createDurableStore } from './durable-store.js';
import { type ApprovalGate, resumeApprovalWait, runDurableAttempt } from './durable-driver.js';
import { createWorkflowMetrics } from './workflow-metrics.js';
import { provisionWorkflowMember } from './workflow-test-authority.js';

// Real PostgreSQL checks for approval waits, cancellation, and the approval gate in the durable driver. The execution is started, driven
// and cancelled by one member (the starter); approvals are decided by a different operator. Lease, retry and approval times are the
// database's: the driver is given the store's databaseNow, and tests that wait for a delay really wait for it.
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error('Set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL for real PostgreSQL tests.');

const admin = new Pool({ connectionString: adminUrl, max: 1 });
const pool = createDatabasePool(runtimeUrl, 8);
const tenantA = randomUUID();
const tenantB = randomUUID();
// Short delays, so a retry can really elapse in a test. There is no jitter, so the delay is exact.
const policy = { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 800 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const realClock = () => new Date();
const TOOL = 'case.close';
const DIGEST = actionDigest(tenantA, TOOL, { caseId: 'CASE-1' });

let starter: VerifiedIdentity;
let approver: VerifiedIdentity;
let outsider: VerifiedIdentity;
let store: ReturnType<typeof createDurableStore>;
let outsiderStore: ReturnType<typeof createDurableStore>;
const approvals = createPostgresApprovalStore(pool);

/** Gate backed by the tool approval store, for one execution, as the starter. Expiry is judged by the database clock. */
function gateFor(tenantId: string, executionId: string): ApprovalGate {
  return {
    createApproval: async (leaseToken) => approvals.create({
      tenantId, executionId, toolName: TOOL, actionDigest: DIGEST, identity: starter, leaseToken,
      expiresAt: new Date((await store.databaseNow(tenantId)).getTime() + 600_000),
    }),
    status: async (approvalId) => {
      const record = await approvals.get(approvalId, tenantId, starter);
      if (!record) return 'rejected';
      if (record.status === 'approved') return record.expiresAt.getTime() <= (await store.databaseNow(tenantId)).getTime() ? 'expired' : 'approved';
      if (record.status === 'pending') return 'pending';
      if (record.status === 'consumed') return 'consumed';
      return 'rejected';
    },
    consume: (approvalId, leaseToken) => approvals.consume({ approvalId, tenantId, executionId, toolName: TOOL, actionDigest: DIGEST, identity: starter, leaseToken }),
  };
}

function drive(executionId: string, tenantId: string, step: (attempt: number, signal: AbortSignal) => Promise<void>, gate?: ApprovalGate) {
  return {
    store, executionId, tenantId, owner: 'worker-1', policy, leaseMs: 5000, timeoutMs: 2000,
    clock: realClock, databaseTime: (tenant: string) => store.databaseNow(tenant), step, approvalGate: gate,
  };
}

const dbNow = (tenantId: string) => store.databaseNow(tenantId);

beforeAll(async () => {
  // Idempotent: applies only pending migrations, so this file does not depend on test file order.
  await migrateDatabase(adminUrl, process.env.DATABASE_APP_PASSWORD ?? '', process.env.DATABASE_INGEST_PASSWORD ?? '');
  await admin.query("INSERT INTO aegis.tenants (id, name) VALUES ($1, 'Synthetic North'), ($2, 'Synthetic South')", [tenantA, tenantB]);
  starter = await provisionWorkflowMember(admin, tenantA, 'reader', 'approval-starter');
  approver = await provisionWorkflowMember(admin, tenantA, 'operator', 'approval-approver');
  outsider = await provisionWorkflowMember(admin, tenantB, 'reader', 'approval-outsider');
  store = createDurableStore(authorisedRunner(pool, starter));
  outsiderStore = createDurableStore(authorisedRunner(pool, outsider));
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

describe('approval waits in real PostgreSQL', () => {
  it('waits for a human decision, then runs exactly one attempt and consumes the approval', async () => {
    const { executionId } = await store.createExecution(tenantA, `appr-${randomUUID()}`, 3);
    const gate = gateFor(tenantA, executionId);
    let steps = 0;
    const step = async () => { steps += 1; };
    const requested = await runDurableAttempt(drive(executionId, tenantA, step, gate));
    expect(requested.status).toBe('approval_requested');
    if (requested.status !== 'approval_requested') return;
    // While waiting, nothing can be claimed and nothing runs.
    expect(await runDurableAttempt(drive(executionId, tenantA, step, gate))).toEqual({ status: 'not_claimable' });
    expect(await resumeApprovalWait({ store, executionId, tenantId: tenantA, gate, clock: realClock })).toBe('waiting');
    expect(steps).toBe(0);
    // A reviewer other than the requester approves.
    expect(await approvals.approve(requested.approvalId, tenantA, approver)).toBe(true);
    expect(await resumeApprovalWait({ store, executionId, tenantId: tenantA, gate, clock: realClock })).toBe('granted');
    expect(await runDurableAttempt(drive(executionId, tenantA, step, gate))).toEqual({ status: 'succeeded', attempt: 1 });
    expect(steps).toBe(1);
    expect((await approvals.get(requested.approvalId, tenantA, starter))?.status).toBe('consumed');
    const loaded = await store.load(executionId, tenantA);
    expect(loaded?.checkpoints.map((c) => c.state)).toEqual(['awaiting_approval', 'retry_wait', 'running', 'succeeded']);
  });

  it('cancels when a reviewer rejects, and never runs the side effect', async () => {
    const { executionId } = await store.createExecution(tenantA, `rej-${randomUUID()}`, 3);
    const gate = gateFor(tenantA, executionId);
    let steps = 0;
    const requested = await runDurableAttempt(drive(executionId, tenantA, async () => { steps += 1; }, gate));
    if (requested.status !== 'approval_requested') throw new Error('expected an approval request');
    expect(await approvals.reject(requested.approvalId, tenantA, approver)).toBe(true);
    expect(await resumeApprovalWait({ store, executionId, tenantId: tenantA, gate, clock: realClock })).toBe('rejected');
    expect((await store.load(executionId, tenantA))?.execution.state).toBe('cancelled');
    expect(steps).toBe(0);
  });

  it('requires a new approval for every attempt, including retries', async () => {
    const { executionId } = await store.createExecution(tenantA, `each-${randomUUID()}`, 3);
    const gate = gateFor(tenantA, executionId);
    const first = await runDurableAttempt(drive(executionId, tenantA, async () => undefined, gate));
    if (first.status !== 'approval_requested') throw new Error('expected an approval request');
    await approvals.approve(first.approvalId, tenantA, approver);
    await resumeApprovalWait({ store, executionId, tenantId: tenantA, gate, clock: realClock });
    const failing = async () => { throw Object.assign(new Error('upstream reset'), { code: 'ECONNRESET' }); };
    expect((await runDurableAttempt(drive(executionId, tenantA, failing, gate))).status).toBe('retry_scheduled');
    await sleep(400); // the retry delay (200 ms) elapses by the database clock
    const second = await runDurableAttempt(drive(executionId, tenantA, failing, gate));
    expect(second.status).toBe('approval_requested');
    if (second.status === 'approval_requested') expect(second.approvalId).not.toBe(first.approvalId);
  });

  it('cancels instead of running when an approval was already consumed elsewhere', async () => {
    const { executionId } = await store.createExecution(tenantA, `race-appr-${randomUUID()}`, 3);
    const gate = gateFor(tenantA, executionId);
    const requested = await runDurableAttempt(drive(executionId, tenantA, async () => undefined, gate));
    if (requested.status !== 'approval_requested') throw new Error('expected an approval request');
    await approvals.approve(requested.approvalId, tenantA, approver);
    await resumeApprovalWait({ store, executionId, tenantId: tenantA, gate, clock: realClock });
    await gate.consume(requested.approvalId, ''); // another consumer presents no capability
    let steps = 0;
    expect(await runDurableAttempt(drive(executionId, tenantA, async () => { steps += 1; }, gate)))
      .toEqual({ status: 'cancelled', reason: 'approval_already_consumed' });
    expect(steps).toBe(0);
  });
});

describe('cancellation in real PostgreSQL', () => {
  it('cancels a pending execution immediately', async () => {
    const { executionId } = await store.createExecution(tenantA, `cpend-${randomUUID()}`, 3);
    expect(await store.requestCancel(executionId, tenantA, await dbNow(tenantA), starter.subject, 'customer withdrew')).toBe('cancelled');
    expect(await runDurableAttempt(drive(executionId, tenantA, async () => undefined))).toEqual({ status: 'not_claimable' });
  });

  it('cancels while waiting for approval', async () => {
    const { executionId } = await store.createExecution(tenantA, `cwait-${randomUUID()}`, 3);
    const gate = gateFor(tenantA, executionId);
    const requested = await runDurableAttempt(drive(executionId, tenantA, async () => undefined, gate));
    if (requested.status !== 'approval_requested') throw new Error('expected an approval request');
    // The database backs a cancellation out of an approval wait only with a rejection or an expiry of that approval. While the request
    // is pending and in time, the cancellation is refused and the execution keeps waiting.
    await expect(store.requestCancel(executionId, tenantA, await dbNow(tenantA), starter.subject, 'customer withdrew')).rejects.toMatchObject({ code: '42501' });
    expect((await store.load(executionId, tenantA))?.execution.state).toBe('awaiting_approval');
    // Once the approval is rejected, the same cancellation is backed by that rejection and succeeds.
    expect(await approvals.reject(requested.approvalId, tenantA, approver)).toBe(true);
    expect(await store.requestCancel(executionId, tenantA, await dbNow(tenantA), starter.subject, 'customer withdrew')).toBe('cancelled');
    expect((await store.load(executionId, tenantA))?.execution.state).toBe('cancelled');
  });

  it('honours a cancellation requested during an attempt that then fails', async () => {
    const { executionId } = await store.createExecution(tenantA, `cfail-${randomUUID()}`, 3);
    const outcome = await runDurableAttempt(drive(executionId, tenantA, async () => {
      expect(await store.requestCancel(executionId, tenantA, await dbNow(tenantA), starter.subject, 'customer withdrew')).toBe('cancel_requested');
      throw Object.assign(new Error('upstream reset'), { code: 'ECONNRESET' });
    }));
    expect(outcome).toEqual({ status: 'cancelled', reason: 'requested' });
    expect((await store.load(executionId, tenantA))?.execution.state).toBe('cancelled');
  });

  it('keeps a successful side effect as succeeded even if cancellation arrived during it', async () => {
    const { executionId } = await store.createExecution(tenantA, `csucc-${randomUUID()}`, 3);
    const outcome = await runDurableAttempt(drive(executionId, tenantA, async () => {
      await store.requestCancel(executionId, tenantA, await dbNow(tenantA), starter.subject, 'customer withdrew');
    }));
    expect(outcome).toEqual({ status: 'succeeded', attempt: 1 });
  });

  it('does not reveal executions to other tenants', async () => {
    const { executionId } = await store.createExecution(tenantA, `ctenant-${randomUUID()}`, 3);
    expect(await outsiderStore.requestCancel(executionId, tenantB, await dbNow(tenantB), outsider.subject, 'customer withdrew')).toBe('not_found');
  });
});

describe('cancellation audit and driver observability in real PostgreSQL', () => {
  it('records who asked and why on the execution and on the cancelled checkpoint', async () => {
    const { executionId } = await store.createExecution(tenantA, `caudit-${randomUUID()}`, 3);
    expect(await store.requestCancel(executionId, tenantA, await dbNow(tenantA), starter.subject, 'customer withdrew')).toBe('cancelled');
    const loaded = await store.load(executionId, tenantA);
    expect(loaded?.execution).toMatchObject({ state: 'cancelled', cancelRequestedBy: starter.subject, cancelReason: 'customer withdrew' });
    expect(loaded?.checkpoints.at(-1)).toMatchObject({ state: 'cancelled', actor: starter.subject, reason: 'customer withdrew' });
  });

  it('keeps the first actor and reason when a cancellation is requested again during an attempt', async () => {
    const { executionId } = await store.createExecution(tenantA, `cfirst-${randomUUID()}`, 3);
    const outcome = await runDurableAttempt(drive(executionId, tenantA, async () => {
      expect(await store.requestCancel(executionId, tenantA, await dbNow(tenantA), starter.subject, 'first reason')).toBe('cancel_requested');
      expect(await store.requestCancel(executionId, tenantA, await dbNow(tenantA), 'later-requester', 'second reason')).toBe('cancel_requested');
    }));
    expect(outcome).toEqual({ status: 'succeeded', attempt: 1 });
    const loaded = await store.load(executionId, tenantA);
    expect(loaded?.execution).toMatchObject({ cancelRequestedBy: starter.subject, cancelReason: 'first reason' });
  });

  it('rejects a blank actor and an over-long reason before anything is written', async () => {
    const { executionId } = await store.createExecution(tenantA, `cvalid-${randomUUID()}`, 3);
    await expect(store.requestCancel(executionId, tenantA, await dbNow(tenantA), '  ', 'reason')).rejects.toThrow(RangeError);
    await expect(store.requestCancel(executionId, tenantA, await dbNow(tenantA), starter.subject, 'x'.repeat(501))).rejects.toThrow(RangeError);
    expect((await store.load(executionId, tenantA))?.execution.state).toBe('pending');
  });
});

describe('driver logs and metrics in real PostgreSQL', () => {
  it('logs the trace id, a duration and the outcome, and counts the attempt', async () => {
    const metrics = createWorkflowMetrics();
    const records: Record<string, unknown>[] = [];
    const { executionId } = await store.createExecution(tenantA, `cobs-${randomUUID()}`, 3);
    const outcome = await runDurableAttempt({
      ...drive(executionId, tenantA, async () => undefined),
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736', metrics, log: (record) => records.push({ ...record }),
    });
    expect(outcome).toEqual({ status: 'succeeded', attempt: 1 });
    expect(records).toEqual([expect.objectContaining({ event: 'durable_attempt', outcome: 'succeeded', attempt: 1,
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736' })]);
    expect(typeof records[0]!.durationMs).toBe('number');
    expect(metrics.snapshot().attempts.succeeded).toBe(1);
  });

  it('keeps the outcome when the metrics sink throws', async () => {
    const broken = { recordAttempt: () => { throw new Error('sink down'); } };
    const { executionId } = await store.createExecution(tenantA, `cbroken-${randomUUID()}`, 3);
    expect(await runDurableAttempt({ ...drive(executionId, tenantA, async () => undefined), metrics: broken }))
      .toEqual({ status: 'succeeded', attempt: 1 });
  });
});

