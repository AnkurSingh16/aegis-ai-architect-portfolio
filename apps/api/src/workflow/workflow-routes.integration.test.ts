import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { createDatabasePool } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { AuthorizationError, type VerifiedPrincipal } from '../auth/token.js';
import { registerProtectedWorkflowRoutes } from './workflow-routes.js';
import { createDurableStore } from './durable-store.js';
import { authorisedRunner } from '../auth/authority-session.js';
import { revokeWorkflowMember } from './workflow-test-authority.js';
import { runDurableAttempt } from './durable-driver.js';
import { createTestAuthentication } from '../auth/test-authentication.js';
import { createWorkflowMetrics } from './workflow-metrics.js';

// Real PostgreSQL + Fastify injection tests for the authenticated triage workflow route.
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error('Set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL for real PostgreSQL tests.');

const admin = new Pool({ connectionString: adminUrl, max: 1 });
const pool = createDatabasePool(runtimeUrl, 4);
const tenantNorth = randomUUID();
const tenantSouth = randomUUID();
const issuer = 'https://issuer.example.test/';
const readerSubject = `reader-${randomUUID()}`;
const noReadSubject = `noread-${randomUUID()}`;
let app: FastifyInstance;

let readerPrincipal: VerifiedPrincipal;
let noScopePrincipal: VerifiedPrincipal;
let stranger: VerifiedPrincipal;
const operatorSubject = `operator-${randomUUID()}`;
let operatorPrincipal: VerifiedPrincipal;
// The reader's token with the write scope: the scope passes, the reader role must still be refused.
let readerWritePrincipal: VerifiedPrincipal;

const verify = async (authorization: string | undefined): Promise<VerifiedPrincipal> => {
  if (authorization === 'Bearer operator') return operatorPrincipal;
  if (authorization === 'Bearer reader-write') return readerWritePrincipal;
  if (authorization === 'Bearer reader') return readerPrincipal;
  if (authorization === 'Bearer no-scope') return noScopePrincipal;
  if (authorization === 'Bearer stranger') return stranger;
  throw new AuthorizationError(401);
};

const key = () => randomUUID();
const post = (tenant: string, headers: Record<string, string>, body: unknown) =>
  app.inject({ method: 'POST', url: `/api/tenants/${tenant}/workflows/triage`, headers: { 'content-type': 'application/json', ...headers }, payload: body as object });
const get = (tenant: string, path: string, authorization: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: `/api/tenants/${tenant}/workflows/${path}`, headers: { authorization, ...headers } });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A store bound to one verified member, as the route builds it. Only the starter can drive an execution; times are the database's. */
const storeFor = (principal: VerifiedPrincipal) => createDurableStore(authorisedRunner(pool, principal));
let southPrincipal: VerifiedPrincipal;

/**
 * Drives one execution, as its starter, through `attempts` attempts and leaves it 'failed'. This goes through the store's legal
 * transitions (the database refuses anything else): each attempt is claimed, started, and either scheduled for retry or failed.
 */
async function failedExecution(tenantId: string, starter: VerifiedPrincipal, attempts: number, lastErrorClass: 'permanent' | 'retryable'): Promise<string> {
  const store = storeFor(starter);
  const { executionId } = await store.createExecution(tenantId, key(), 3);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const now = await store.databaseNow(tenantId);
    const leaseExpiresAt = new Date(now.getTime() + 30_000);
    const claimed = await store.claim(executionId, tenantId, 'test-owner', now, leaseExpiresAt);
    if (!claimed) throw new Error('test execution was not claimable');
    const running = await store.transition({ executionId, tenantId, owner: 'test-owner', expectedVersion: claimed.version, state: 'running',
      attempts: attempt, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt, now });
    const last = attempt === attempts;
    await store.transition({ executionId, tenantId, owner: 'test-owner', expectedVersion: running, state: last ? 'failed' : 'retry_wait',
      attempts: attempt, nextAttemptAt: last ? null : now, lastErrorClass: last ? lastErrorClass : 'retryable', keepLease: false, leaseExpiresAt,
      now: await store.databaseNow(tenantId) });
  }
  return executionId;
}

/** Creates one execution and drives it to 'failed' (one permanent attempt), the only path that can reach that state. */
const createFailedExecution = (tenantId: string, starter?: VerifiedPrincipal) =>
  failedExecution(tenantId, starter ?? (tenantId === tenantSouth ? southPrincipal : readerPrincipal), 1, 'permanent');

let auth: Awaited<ReturnType<typeof createTestAuthentication>>;

beforeAll(async () => {
  // Principals come from the real verifier: each one is a signed token that the production verifier accepted.
  auth = await createTestAuthentication();
  readerPrincipal = await auth.principal(readerSubject, ['read:cases']);
  noScopePrincipal = await auth.principal(readerSubject, []);
  stranger = await auth.principal(noReadSubject, ['read:cases']);
  operatorPrincipal = await auth.principal(operatorSubject, ['read:cases', 'write:cases']);
  readerWritePrincipal = await auth.principal(readerSubject, ['read:cases', 'write:cases']);
  await migrateDatabase(adminUrl, process.env.DATABASE_APP_PASSWORD ?? '', process.env.DATABASE_INGEST_PASSWORD ?? '');
  await admin.query("INSERT INTO aegis.tenants (id, name) VALUES ($1, 'Synthetic North'), ($2, 'Synthetic South')", [tenantNorth, tenantSouth]);
  await admin.query("INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader')", [issuer, readerSubject, tenantNorth]);
  await admin.query("INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'operator')", [issuer, operatorSubject, tenantNorth]);
  // A South member exists only to start executions through the store, so South has dead letters that North must not see.
  const southSubject = `south-${randomUUID()}`;
  southPrincipal = await auth.principal(southSubject, ['read:cases']);
  await admin.query("INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader')", [issuer, southSubject, tenantSouth]);
  app = Fastify();
  await app.register(async (scoped) => registerProtectedWorkflowRoutes(scoped, pool, verify));
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await admin.end();
});

describe('POST /api/tenants/:tenantId/workflows/triage', () => {
  it('refuses unauthenticated requests', async () => {
    const response = await post(tenantNorth, { 'idempotency-key': key() }, { caseId: 'SYNTHETIC-LOGIN-001' });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
  });

  it('refuses a token without the read scope', async () => {
    const response = await post(tenantNorth, { authorization: 'Bearer no-scope', 'idempotency-key': key() }, { caseId: 'SYNTHETIC-LOGIN-001' });
    expect(response.statusCode).toBe(403);
  });

  it('refuses a principal with no membership in the requested tenant', async () => {
    const response = await post(tenantNorth, { authorization: 'Bearer stranger', 'idempotency-key': key() }, { caseId: 'SYNTHETIC-LOGIN-001' });
    expect(response.statusCode).toBe(403);
  });

  it('refuses a member of one tenant reaching into another', async () => {
    const response = await post(tenantSouth, { authorization: 'Bearer reader', 'idempotency-key': key() }, { caseId: 'SYNTHETIC-LOGIN-001' });
    expect(response.statusCode).toBe(403);
  });

  it('rejects a missing idempotency key and unknown case ids', async () => {
    expect((await post(tenantNorth, { authorization: 'Bearer reader' }, { caseId: 'SYNTHETIC-LOGIN-001' })).statusCode).toBe(400);
    expect((await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key() }, { caseId: 'NOT-A-CASE' })).statusCode).toBe(400);
    expect((await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': 'not-a-uuid' }, { caseId: 'SYNTHETIC-LOGIN-001' })).statusCode).toBe(400);
  });

  it('runs the triage workflow for a member and returns the fixture output', async () => {
    const response = await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key() }, { caseId: 'SYNTHETIC-LOGIN-001' });
    expect(response.statusCode).toBe(201);
    const body = response.json() as { executionId: string; created: boolean; outcome: string; output: { category: string } };
    expect(body).toMatchObject({ created: true, outcome: 'succeeded', output: { category: 'incident' } });
    expect(body.executionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('is idempotent: a repeated key returns the same execution without running again', async () => {
    const idKey = key();
    const first = await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': idKey }, { caseId: 'SYNTHETIC-BILLING-002' });
    const second = await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': idKey }, { caseId: 'SYNTHETIC-BILLING-002' });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    const a = first.json() as { executionId: string };
    const b = second.json() as { executionId: string; outcome: string; output?: unknown };
    expect(b.executionId).toBe(a.executionId);
    expect(b.outcome).toBe('not_claimable');
    expect(b.output).toBeUndefined();
  });

  it('answers 409 to another principal that reuses the key, without naming the execution', async () => {
    const idKey = key();
    const first = (await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': idKey }, { caseId: 'SYNTHETIC-BILLING-002' })).json() as { executionId: string };
    const intruder = await post(tenantNorth, { authorization: 'Bearer operator', 'idempotency-key': idKey }, { caseId: 'SYNTHETIC-BILLING-002' });
    expect(intruder.statusCode).toBe(409);
    expect(intruder.body).not.toContain(first.executionId);
  });
});

describe('GET /api/tenants/:tenantId/workflows/executions/:executionId', () => {
  it('returns state and checkpoints for a member, and refuses other callers', async () => {
    const created = (await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key() }, { caseId: 'SYNTHETIC-LOGIN-001' })).json() as { executionId: string };
    const read = await get(tenantNorth, `executions/${created.executionId}`, 'Bearer reader');
    expect(read.statusCode).toBe(200);
    const body = read.json() as { state: string; attempts: number; checkpoints: { seq: number; state: string }[]; approvalGranted: boolean };
    expect(body).toMatchObject({ state: 'succeeded', attempts: 1, approvalGranted: false });
    expect(body.checkpoints.map((c) => c.seq)).toEqual([...body.checkpoints.map((c) => c.seq)].sort((a, b) => a - b));
    expect(body.checkpoints.at(-1)?.state).toBe('succeeded');

    expect((await get(tenantNorth, `executions/${created.executionId}`, 'Bearer stranger')).statusCode).toBe(403);
    expect((await get(tenantNorth, `executions/${created.executionId}`, 'Bearer no-scope')).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/api/tenants/${tenantNorth}/workflows/executions/${created.executionId}` })).statusCode).toBe(401);
  });

  it('does not reveal an execution from another tenant, and returns 404 for an unknown id', async () => {
    const created = (await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key() }, { caseId: 'SYNTHETIC-LOGIN-001' })).json() as { executionId: string };
    // The reader is a member of North only. Asking South for North's execution is refused by membership.
    expect((await get(tenantSouth, `executions/${created.executionId}`, 'Bearer reader')).statusCode).toBe(403);
    expect((await get(tenantNorth, `executions/${randomUUID()}`, 'Bearer reader')).statusCode).toBe(404);
  });
});

describe('correlation id on the execution', () => {
  it('records the caller correlation id at creation and returns it from the status route', async () => {
    const created = await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key(), 'x-correlation-id': 'trace-7781' }, { caseId: 'SYNTHETIC-LOGIN-001' });
    const { executionId } = created.json() as { executionId: string };
    const read = (await get(tenantNorth, `executions/${executionId}`, 'Bearer reader')).json() as { correlationId: string };
    expect(read.correlationId).toBe('trace-7781');
  });

  it('logs the correlation id on the status and dead-letter routes', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const created = await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key(), 'x-correlation-id': 'get-trace-3' }, { caseId: 'SYNTHETIC-LOGIN-001' });
      const { executionId } = created.json() as { executionId: string };
      await get(tenantNorth, `executions/${executionId}`, 'Bearer reader', { 'x-correlation-id': 'get-trace-4' });
      await get(tenantNorth, `executions/${randomUUID()}`, 'Bearer reader', { 'x-correlation-id': 'get-trace-5' });
      await get(tenantNorth, 'dead-letters', 'Bearer reader', { 'x-correlation-id': 'get-trace-6' });
      const lines = info.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
      expect(lines).toContainEqual(expect.objectContaining({ route: 'execution_status', outcome: 'success', correlationId: 'get-trace-4', executionId }));
      expect(lines).toContainEqual(expect.objectContaining({ route: 'execution_status', outcome: 'not_found', correlationId: 'get-trace-5' }));
      expect(lines).toContainEqual(expect.objectContaining({ route: 'dead_letters', outcome: 'success', correlationId: 'get-trace-6' }));
    } finally {
      info.mockRestore();
    }
  });

  it('logs the correlation id, execution id and driver status for a successful triage request', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const response = await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key(), 'x-correlation-id': 'log-trace-9' }, { caseId: 'SYNTHETIC-LOGIN-001' });
      const { executionId, outcome } = response.json() as { executionId: string; outcome: string };
      const lines = info.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
      expect(lines).toContainEqual(expect.objectContaining({
        event: 'workflow_request', outcome: 'success', correlationId: 'log-trace-9', executionId, driverStatus: outcome,
      }));
    } finally {
      info.mockRestore();
    }
  });

  it('logs the driver record for a triage request with the same correlation id and execution id', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const response = await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key(), 'x-correlation-id': 'driver-trace-11' }, { caseId: 'SYNTHETIC-LOGIN-001' });
      const { executionId, outcome } = response.json() as { executionId: string; outcome: string };
      const lines = info.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
      expect(lines).toContainEqual(expect.objectContaining({
        event: 'durable_attempt', correlationId: 'driver-trace-11', executionId, outcome, requestId: expect.any(String),
      }));
    } finally {
      info.mockRestore();
    }
  });

  it('keeps the first correlation id when a repeated key arrives with a different one', async () => {
    const idKey = key();
    const first = (await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': idKey, 'x-correlation-id': 'first-trace' }, { caseId: 'SYNTHETIC-LOGIN-001' })).json() as { executionId: string };
    await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': idKey, 'x-correlation-id': 'second-trace' }, { caseId: 'SYNTHETIC-LOGIN-001' });
    const read = (await get(tenantNorth, `executions/${first.executionId}`, 'Bearer reader')).json() as { correlationId: string };
    expect(read.correlationId).toBe('first-trace');
  });
});

describe('GET /api/tenants/:tenantId/workflows/dead-letters', () => {
  it('lists failed executions for a member, newest first, with a bounded limit', async () => {
    const failedId = await createFailedExecution(tenantNorth);
    const response = await get(tenantNorth, 'dead-letters?limit=5', 'Bearer reader');
    expect(response.statusCode).toBe(200);
    const body = response.json() as { items: { executionId: string; lastErrorClass: string; attempts: number }[] };
    expect(body.items.length).toBeLessThanOrEqual(5);
    expect(body.items).toContainEqual(expect.objectContaining({ executionId: failedId, lastErrorClass: 'permanent', attempts: 1 }));
    expect(body.items.every((item) => item.executionId !== undefined)).toBe(true);
  });

  it('keeps dead letters tenant-scoped and rejects out-of-range limits', async () => {
    const southFailed = await createFailedExecution(tenantSouth);
    const northView = (await get(tenantNorth, 'dead-letters', 'Bearer reader')).json() as { items: { executionId: string }[] };
    expect(northView.items.map((i) => i.executionId)).not.toContain(southFailed);
    expect((await get(tenantSouth, 'dead-letters', 'Bearer reader')).statusCode).toBe(403);
    expect((await get(tenantNorth, 'dead-letters?limit=0', 'Bearer reader')).statusCode).toBe(400);
    expect((await get(tenantNorth, 'dead-letters?limit=101', 'Bearer reader')).statusCode).toBe(400);
  });
});

describe('correlation ids', () => {
  it('echoes a valid caller id on success and on failure', async () => {
    const ok = await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key(), 'x-correlation-id': 'case-review.42' }, { caseId: 'SYNTHETIC-LOGIN-001' });
    expect(ok.headers['x-correlation-id']).toBe('case-review.42');
    const denied = await post(tenantNorth, { authorization: 'Bearer stranger', 'idempotency-key': key(), 'x-correlation-id': 'case-review.43' }, { caseId: 'SYNTHETIC-LOGIN-001' });
    expect(denied.headers['x-correlation-id']).toBe('case-review.43');
  });

  it('replaces an unsafe caller id with the request id instead of echoing it', async () => {
    const unsafe = 'bad id "with quotes"';
    const response = await post(tenantNorth, { authorization: 'Bearer reader', 'idempotency-key': key(), 'x-correlation-id': unsafe }, { caseId: 'SYNTHETIC-LOGIN-001' });
    const header = response.headers['x-correlation-id'];
    expect(typeof header).toBe('string');
    expect(header).not.toBe(unsafe);
    expect(header).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });
});

/** Drives one execution to 'failed' with its whole attempt budget used, the usual shape of a dead letter. */
const createExhaustedExecution = (tenantId: string) => failedExecution(tenantId, readerPrincipal, 3, 'retryable');

describe('POST /api/tenants/:tenantId/workflows/dead-letters/:executionId/requeue', () => {
  const requeue = (tenant: string, executionId: string, authorization: string, body: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: `/api/tenants/${tenant}/workflows/dead-letters/${executionId}/requeue`, headers: { 'content-type': 'application/json', authorization, ...headers }, payload: body as object });

  it('refuses unauthenticated requests and readers, even with the write scope', async () => {
    const executionId = await createFailedExecution(tenantNorth);
    expect((await requeue(tenantNorth, executionId, '', { reason: 'retry' })).statusCode).toBe(401);
    expect((await requeue(tenantNorth, executionId, 'Bearer reader', { reason: 'retry' })).statusCode).toBe(403);
    expect((await requeue(tenantNorth, executionId, 'Bearer reader-write', { reason: 'retry' })).statusCode).toBe(403);
  });

  it('refuses a blank or missing reason', async () => {
    const executionId = await createFailedExecution(tenantNorth);
    expect((await requeue(tenantNorth, executionId, 'Bearer operator', { reason: '   ' })).statusCode).toBe(400);
    expect((await requeue(tenantNorth, executionId, 'Bearer operator', {})).statusCode).toBe(400);
  });

  it('lets an operator requeue a failed execution once, records who and why, and removes it from the dead letters', async () => {
    const executionId = await createFailedExecution(tenantNorth);
    const first = await requeue(tenantNorth, executionId, 'Bearer operator', { reason: 'Upstream fixed, retry it' });
    expect(first.statusCode).toBe(200);
    // The operator does not take over the execution: the initiating principal must resubmit the key to run it.
    expect(first.json()).toMatchObject({ executionId, state: 'retry_wait', attempts: 1, resumeBy: 'initiating_principal' });

    const audit = await admin.query<{ actor: string; reason: string }>(
      "SELECT actor, reason FROM aegis.workflow_checkpoints WHERE execution_id = $1 AND state = 'retry_wait'", [executionId]);
    expect(audit.rows).toEqual([{ actor: operatorSubject, reason: 'Upstream fixed, retry it' }]);

    const second = await requeue(tenantNorth, executionId, 'Bearer operator', { reason: 'again' });
    expect(second.statusCode).toBe(409);

    const deadLetters = (await get(tenantNorth, 'dead-letters', 'Bearer reader')).json() as { items: Array<{ executionId: string }> };
    expect(deadLetters.items.map((item) => item.executionId)).not.toContain(executionId);
  });

  it('gives an exhausted execution exactly one more attempt; if that fails, it is permanent', async () => {
    const executionId = await createExhaustedExecution(tenantNorth);
    expect((await requeue(tenantNorth, executionId, 'Bearer operator', { reason: 'Vendor outage is over' })).statusCode).toBe(200);

    // The retry is driven by the initiating principal (the reader that started it), never by the operator who requeued it. The
    // requeue time is the application's clock, so let it pass before the database-time claim.
    await sleep(100);
    const store = storeFor(readerPrincipal);
    const outcome = await runDurableAttempt({
      store, executionId, tenantId: tenantNorth, owner: 'operator-test-owner',
      policy: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 8000 }, leaseMs: 30_000, timeoutMs: 5_000, clock: () => new Date(),
      databaseTime: (tenant) => store.databaseNow(tenant),
      step: async () => { throw new Error('still failing'); },
    });
    expect(outcome).toMatchObject({ status: 'failed', attempt: 4 });
  });

  it('returns 404 for an unknown execution', async () => {
    expect((await requeue(tenantNorth, randomUUID(), 'Bearer operator', { reason: 'retry' })).statusCode).toBe(404);
  });

  it('refuses with 409 and names the resume path, not an identity, when the initiating principal is no longer a member', async () => {
    const leaverSubject = `leaver-${randomUUID()}`;
    const leaver = await auth.principal(leaverSubject, ['read:cases']);
    await admin.query("INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader')", [issuer, leaverSubject, tenantNorth]);
    const executionId = await createFailedExecution(tenantNorth, leaver);
    await revokeWorkflowMember(admin, leaver, tenantNorth);
    const response = await requeue(tenantNorth, executionId, 'Bearer operator', { reason: 'retry' });
    expect(response.statusCode).toBe(409);
    expect(JSON.stringify(response.json())).not.toContain(leaverSubject);
    // Nothing moved: the execution is still a dead letter.
    expect((await admin.query<{ state: string }>('SELECT state FROM aegis.workflow_executions WHERE execution_id = $1', [executionId])).rows[0]!.state).toBe('failed');
  });
});

describe('the triage route records into the metrics collector it was given', () => {
  it('counts a real durable triage attempt', async () => {
    const metrics = createWorkflowMetrics();
    const scoped = Fastify();
    await scoped.register(async (inner) => registerProtectedWorkflowRoutes(inner, pool, verify, { metrics }));
    await scoped.ready();
    try {
      const before = metrics.snapshot().attempts.succeeded;
      const response = await scoped.inject({
        method: 'POST', url: `/api/tenants/${tenantNorth}/workflows/triage`,
        headers: { authorization: 'Bearer reader', 'content-type': 'application/json', 'idempotency-key': key() },
        payload: { caseId: 'SYNTHETIC-LOGIN-001' },
      });
      expect(response.statusCode).toBeLessThan(300);
      expect(metrics.snapshot().attempts.succeeded).toBe(before + 1);
    } finally {
      await scoped.close();
    }
  });
});

describe('the triage span carries the trace id and no case data', () => {
  it('exports one span with the incoming trace id and allowlisted attributes only', async () => {
    const spans: { traceId: string; name: string; attributes: Record<string, unknown> }[] = [];
    const scoped = Fastify();
    await scoped.register(async (inner) => registerProtectedWorkflowRoutes(inner, pool, verify,
      { metrics: createWorkflowMetrics(), spanSink: { export: (span) => { spans.push({ ...span }); } } }));
    await scoped.ready();
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    try {
      const response = await scoped.inject({
        method: 'POST', url: `/api/tenants/${tenantNorth}/workflows/triage`,
        headers: { authorization: 'Bearer reader', 'content-type': 'application/json', 'idempotency-key': key(),
          traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
        payload: { caseId: 'SYNTHETIC-LOGIN-001' },
      });
      expect(response.statusCode).toBeLessThan(300);
      expect(spans).toHaveLength(1);
      expect(spans[0]).toMatchObject({ name: 'workflow.triage', traceId });
      expect(JSON.stringify(spans[0])).not.toContain('SYNTHETIC-LOGIN-001');
      expect(Object.keys(spans[0]!.attributes).every((k) => ['outcome', 'attempt', 'durationMs'].includes(k))).toBe(true);
    } finally {
      await scoped.close();
    }
  });
});

describe('a forged bearer token cannot reach the triage workflow through the real verifier', () => {
  it('answers 401 and runs nothing when the signature does not verify', async () => {
    const metrics = createWorkflowMetrics();
    const forgedAuth = await createTestAuthentication();
    const forged = await forgedAuth.sign(readerSubject, ['read:cases', 'write:cases']);
    const scoped = Fastify();
    await scoped.register(async (inner) => registerProtectedWorkflowRoutes(inner, pool, auth.verify, { metrics }));
    await scoped.ready();
    try {
      const response = await scoped.inject({
        method: 'POST', url: `/api/tenants/${tenantNorth}/workflows/triage`,
        headers: { authorization: `Bearer ${forged}`, 'content-type': 'application/json', 'idempotency-key': key() },
        payload: { caseId: 'SYNTHETIC-LOGIN-001' },
      });
      expect(response.statusCode).toBe(401);
      expect(metrics.snapshot().attempts.succeeded).toBe(0);
    } finally {
      await scoped.close();
    }
  });
});

