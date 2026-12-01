import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { resolveFixture } from '../storage/config.js';
import { createDatabasePool } from '../storage/database.js';
import { roleUrl } from '../orchestration/messaging/testing/support.js';
import { applicationSigner, authorisedRunner, withBoundTransaction, type AuthorityPurpose, type VerifiedIdentity } from './authority-session.js';
import { withAuthenticatedTransaction } from './transaction.js';
import { createPostgresApprovalStore } from '../security/tool-approval-store.js';
import { assertionForTest, APP_KEY_ID, TEST_AUDIENCE } from './authority-test-provisioning.js';
import { createDurableStore } from '../workflow/durable-store.js';
import { provisionWorkflowMember, revokeWorkflowMember } from '../workflow/workflow-test-authority.js';

// B1.6 adversarial qualification slice (T1 threat model). Real PostgreSQL. Every probe runs through a RUNTIME login (aegis_app or
// aegis_gateway) in its own physical session, and every denial is verified against stored state through the administrator connection.
// Each attack has a positive control so that an empty table or a broken fixture cannot produce a misleading denial.
// Outcome classes: 'allowed', 'zero_rows' (RLS invisibility or no matching row), 'denied_permission' (SQLSTATE 42501: absent grant),
// 'refused_guard' (SQLSTATE P0001: a database guard or verifier raised). Any other SQL error fails the probe. Synthetic data only.

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error('Set isolated PostgreSQL test URLs for real PostgreSQL tests.');

const north = resolveFixture('north');
const south = resolveFixture('south');
const admin = new Pool({ connectionString: adminUrl, max: 2 });
const app = createDatabasePool(runtimeUrl, 8);
const gateway = new Pool({ connectionString: roleUrl('gateway'), max: 2 });
type Outcome = 'allowed' | 'zero_rows' | 'denied_permission' | 'refused_guard';

/** Runs one statement and classifies the outcome. Any other error is rethrown so that an unrelated failure cannot pass as a denial. */
async function observe(client: PoolClient, sql: string, params: unknown[] = []): Promise<{ outcome: Outcome; rows: number; value?: unknown }> {
  try {
    const result = await client.query(sql, params);
    const rows = result.rowCount ?? 0;
    return { outcome: rows === 0 ? 'zero_rows' : 'allowed', rows, value: result.rows[0] };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === '42501') return { outcome: 'denied_permission', rows: 0 };
    if (code === 'P0001') return { outcome: 'refused_guard', rows: 0 };
    throw error;
  }
}

/** A raw transaction on the runtime login. Always rolled back. The caller decides what to present. */
async function rawTxn<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    return await operation(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** The administrator's independent reading of stored state. It bypasses row-level security by design. */
async function adminCount(sql: string, params: unknown[] = []): Promise<number> {
  return Number((await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM (${sql}) AS q`, params)).rows[0]!.n);
}

async function presentAssertion(client: PoolClient, token: string): Promise<void> {
  await client.query("SELECT set_config('aegis.assertion', $1, true)", [token]);
}

/** A correctly signed assertion for the current transaction, signed by the application key. */
async function validToken(client: PoolClient, identity: VerifiedIdentity, tenantId: string, purpose: AuthorityPurpose): Promise<string> {
  return assertionForTest(client, { identity, tenantId, purpose, signer: applicationSigner() });
}

const probeTable = 'aegis.workflow_executions';
// Row-returning probe: the row count is what row-level security made visible. An aggregate would always return one row and hide invisibility.
const readProbe = `SELECT execution_id FROM ${probeTable} WHERE tenant_id = $1`;

let operator: VerifiedIdentity;
let outsider: VerifiedIdentity;
let executionId: string;

beforeAll(async () => {
  operator = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-operator');
  outsider = await provisionWorkflowMember(admin, south.tenantId, 'operator', 'b16-south-operator');
  const store = createDurableStore(authorisedRunner(app, operator));
  // Positive control fixture: a real execution created through the production store, verified independently.
  executionId = (await store.createExecution(north.tenantId, `b16-${randomUUID()}`, 3, 'b16')).executionId;
  expect(await adminCount('SELECT 1 FROM aegis.workflow_executions WHERE execution_id = $1', [executionId])).toBe(1);
});

afterAll(async () => {
  await Promise.all([admin.end(), app.end(), gateway.end()]);
});

describe('B1.6 positive controls (production paths)', () => {
  it('an authenticated transaction reads its tenant through the verified grant alone, with no raw tenant setting', async () => {
    // Runs through the production withAuthenticatedTransaction path, which no longer writes aegis.tenant_id.
    const readable = await withAuthenticatedTransaction(app, operator, north.tenantId, 'read:cases', async (client) => {
      const raw = await client.query("SELECT NULLIF(current_setting('aegis.tenant_id', true), '') AS v");
      expect(raw.rows[0]!.v).toBeNull();
      return (await client.query('SELECT id FROM aegis.tenants WHERE id = $1', [north.tenantId])).rowCount ?? 0;
    });
    expect(readable).toBe(1);
  });

  it('a correct bound assertion reads the tenant rows through the production runtime path', async () => {
    const n = await withBoundTransaction(app, operator, north.tenantId, 'workflow_read', async (client) =>
      (await client.query(readProbe, [north.tenantId])).rowCount ?? 0);
    expect(n).toBeGreaterThanOrEqual(1);
  });

  it('the same reader sees zero rows of a different tenant (cross-tenant control)', async () => {
    const n = await withBoundTransaction(app, operator, south.tenantId, 'workflow_read', async (client) =>
      (await client.query(readProbe, [north.tenantId])).rowCount ?? 0);
    expect(n).toBe(0);
  });
});

/**
 * One statement on the runtime login, in a transaction that always rolls back. The assertion is minted inside that transaction, so it is
 * bound to the transaction and backend the way a genuine request is. A refusal is returned with its SQLSTATE and message; any other error fails.
 */
type Attempt = { rows: number; code?: string; message?: string };
async function attackAs(mint: (client: PoolClient) => Promise<string>, sql: string, params: unknown[] = []): Promise<Attempt> {
  const client = await app.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await presentAssertion(client, await mint(client));
    try {
      const result = await client.query(sql, params);
      return { rows: result.rowCount ?? 0 };
    } catch (error) {
      const e = error as { code?: string; message?: string };
      if (e.code === '42501' || e.code === 'P0001' || e.code === '23514') return { rows: 0, code: e.code, message: e.message };
      throw error;
    }
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** Same-shape positive control: the genuine assertion for the north tenant reads its rows through the same statement. */
async function genuineNorthReadCount(): Promise<number> {
  const attempt = await attackAs((client) => validToken(client, operator, north.tenantId, 'workflow_read'), readProbe, [north.tenantId]);
  expect(attempt.code).toBeUndefined();
  return attempt.rows;
}

/** The refusal raised by the verifier or by a definer that requires a verified grant; asserted exactly by SQLSTATE and message. */
const assertionRefused = /authority assertion refused/;

describe('B1.6 credential and assertion attacks (runtime login, separate sessions, exact refusals)', () => {
  it('no assertion, raw tenant setting only: no grant, so the row policy hides every row (zero rows)', async () => {
    const outcome = await rawTxn(app, async (client) => {
      await client.query("SELECT set_config('aegis.tenant_id', $1, true)", [north.tenantId]);
      return observe(client, readProbe, [north.tenantId]);
    });
    expect(outcome.outcome).toBe('zero_rows');
    expect(await adminCount(`SELECT 1 FROM ${probeTable} WHERE tenant_id = '${north.tenantId}'`)).toBeGreaterThanOrEqual(1);
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });

  it('forged MAC (wrong key bytes under the real key id): the verifier refuses with the assertion-refused message; positive control reads', async () => {
    const forgedSigner = { keyId: APP_KEY_ID, key: randomBytes(32), audience: TEST_AUDIENCE };
    const forged = await attackAs((client) => assertionForTest(client, { identity: operator, tenantId: north.tenantId, purpose: 'workflow_read',
      signer: forgedSigner }), readProbe, [north.tenantId]);
    expect(forged.code).toBe('42501');
    expect(forged.message).toMatch(assertionRefused);
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });

  it('unknown key id: the verifier refuses with the assertion-refused message; positive control reads', async () => {
    const attempt = await attackAs((client) => assertionForTest(client, { identity: operator, tenantId: north.tenantId, purpose: 'workflow_read',
      signer: { keyId: 'no-such-key', key: randomBytes(32), audience: TEST_AUDIENCE } }), readProbe, [north.tenantId]);
    expect(attempt.code).toBe('42501');
    expect(attempt.message).toMatch(assertionRefused);
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });

  it('incorrect audience: the verifier refuses with the assertion-refused message; positive control reads', async () => {
    const attempt = await attackAs((client) => assertionForTest(client, { identity: operator, tenantId: north.tenantId, purpose: 'workflow_read',
      signer: { ...applicationSigner(), audience: 'some-other-audience' } }), readProbe, [north.tenantId]);
    expect(attempt.code).toBe('42501');
    expect(attempt.message).toMatch(assertionRefused);
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });

  it('expired assertion: valid when issued, refused by the verifier after the database clock passes its expiry; positive control reads', async () => {
    // The token is valid for two seconds and is presented in the same transaction; the database clock, not the application, refuses it.
    const outcome = await rawTxn(app, async (client) => {
      const now = Number((await client.query<{ n: string }>('SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS n')).rows[0]!.n);
      const token = await assertionForTest(client, { identity: { ...operator, expiresAt: now + 2 }, tenantId: north.tenantId,
        purpose: 'workflow_read', signer: applicationSigner() });
      await presentAssertion(client, token);
      const fresh = await observe(client, readProbe, [north.tenantId]);
      await client.query('SELECT pg_sleep(3)');
      let stale: { code?: string; message?: string } = {};
      try {
        await client.query(readProbe, [north.tenantId]);
      } catch (error) {
        stale = error as { code?: string; message?: string };
      }
      return { fresh: fresh.outcome, staleCode: stale.code, staleMessage: stale.message };
    });
    expect(outcome.fresh).toBe('allowed');
    expect(outcome.staleCode).toBe('42501');
    expect(outcome.staleMessage).toMatch(assertionRefused);
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });

  it('incorrect tenant: a genuine south member, with a valid south assertion, cannot read north rows (zero rows); positive control reads', async () => {
    // The outsider is a member of the south tenant only, so the north rows are hidden by tenant scoping, not by a missing membership.
    const attempt = await attackAs((client) => validToken(client, outsider, south.tenantId, 'workflow_read'), readProbe, [north.tenantId]);
    expect(attempt).toEqual({ rows: 0 });
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });

  it('incorrect issuer, same subject: a different principal has no membership, so no grant and zero rows; positive control reads', async () => {
    const otherIssuer: VerifiedIdentity = { ...operator, issuer: 'https://unrelated-issuer.synthetic.example/' };
    const attempt = await attackAs((client) => validToken(client, otherIssuer, north.tenantId, 'workflow_read'), readProbe, [north.tenantId]);
    expect(attempt).toEqual({ rows: 0 });
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });

  it('wrong purpose: a case_read assertion is refused by the create-execution definer with the assertion-refused message; no execution is created', async () => {
    const before = await adminCount(`SELECT 1 FROM aegis.workflow_executions WHERE tenant_id = '${north.tenantId}'`);
    const attempt = await attackAs((client) => validToken(client, operator, north.tenantId, 'case_read'),
      'SELECT r_execution_id FROM aegis_authority.workflow_create_execution($1, $2, $3)', [`b16-wrong-${randomUUID()}`, 3, 'b16']);
    expect(attempt.code).toBe('42501');
    expect(attempt.message).toMatch(assertionRefused);
    expect(await adminCount(`SELECT 1 FROM aegis.workflow_executions WHERE tenant_id = '${north.tenantId}'`)).toBe(before);
    expect(await attackAs((client) => validToken(client, operator, north.tenantId, 'workflow_start'),
      'SELECT r_execution_id FROM aegis_authority.workflow_create_execution($1, $2, $3)', [`b16-right-${randomUUID()}`, 3, 'b16'])).toMatchObject({ rows: 1 });
  });

  it('transaction replay: an assertion from a finished transaction is refused by the verifier (transaction binding)', async () => {
    let replayed = '';
    await attackAs(async (client) => {
      replayed = await validToken(client, operator, north.tenantId, 'workflow_read');
      return replayed;
    }, 'SELECT 1');
    const attempt = await attackAs(async () => replayed, readProbe, [north.tenantId]);
    expect(attempt.code).toBe('42501');
    expect(attempt.message).toMatch(assertionRefused);
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });

  it('connection replay: an assertion minted on one backend and transaction is refused on another (the transaction binding is what refuses it; the backend binding is not isolated)', async () => {
    // The transaction id also differs between the two transactions, so this probe cannot isolate the backend (pid) check on its own. Isolating it
    // would need the same transaction id on two backends, which the database does not allow. The backend check is therefore not independently tested.
    const first = await app.connect();
    let token = '';
    try {
      await first.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      token = await validToken(first, operator, north.tenantId, 'workflow_read');
      await first.query('ROLLBACK');
    } finally {
      first.release();
    }
    const attempt = await attackAs(async () => token, readProbe, [north.tenantId]);
    expect(attempt.code).toBe('42501');
    expect(attempt.message).toMatch(assertionRefused);
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });

  it('session-pool contamination: the assertion does not survive to the next checkout of the same one-connection pool', async () => {
    // Compare a boolean, never the value: a failing assertion must not print a live assertion in its diff.
    const single = createDatabasePool(runtimeUrl!, 1);
    try {
      await withBoundTransaction(single, operator, north.tenantId, 'workflow_read', async (client) => {
        await client.query('SELECT 1');
      });
      const cleared = await rawTxn(single, async (client) => {
        const r = await client.query<{ v: string | null }>("SELECT NULLIF(current_setting('aegis.assertion', true), '') AS v");
        return r.rows[0]!.v === null;
      });
      expect(cleared).toBe(true);
    } finally {
      await single.end();
    }
  });

  it('membership revocation: after revocation the bound grant is empty, so the same statement with a valid assertion matches zero rows; before revocation it reads', async () => {
    const revocable = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-revocable');
    const before = await attackAs((client) => validToken(client, revocable, north.tenantId, 'workflow_read'), readProbe, [north.tenantId]);
    expect(before.rows).toBeGreaterThanOrEqual(1);
    await revokeWorkflowMember(admin, revocable, north.tenantId);
    const after = await attackAs((client) => validToken(client, revocable, north.tenantId, 'workflow_read'), readProbe, [north.tenantId]);
    expect(after).toEqual({ rows: 0 });
  });

  it('gateway login with an application assertion: the gateway role has no table privilege on workflow executions (privilege denial); positive control reads on the application login', async () => {
    const outcome = await rawTxn(gateway, async (client) => {
      await presentAssertion(client, await validToken(client, operator, north.tenantId, 'workflow_read'));
      try {
        await client.query(readProbe, [north.tenantId]);
        return { code: undefined as string | undefined, message: undefined as string | undefined };
      } catch (error) {
        const e = error as { code?: string; message?: string };
        return { code: e.code, message: e.message };
      }
    });
    expect(outcome.code).toBe('42501');
    expect(outcome.message).toMatch(/permission denied for table workflow_executions/);
    expect(await genuineNorthReadCount()).toBeGreaterThanOrEqual(1);
  });
});

/** Stored state of one approval, read through the administrator connection. Never returns the capability. */
async function approvalState(approvalId: string) {
  return (await admin.query<{ status: string; requested_by: string; approved_by: string | null; consumed: boolean }>(
    `SELECT status, requested_by, approved_by, consumed_at IS NOT NULL AS consumed FROM aegis.tool_approvals WHERE approval_id = $1`,
    [approvalId])).rows[0]!;
}

/** A refusal is acceptable only as a boolean false or a database refusal (42501 or P0001). Anything else fails the probe. */
async function refusedOrFalse(run: () => Promise<boolean>): Promise<'false' | 'refused'> {
  try {
    const value = await run();
    if (value === false) return 'false';
    throw new Error('expected the database to refuse, but it reported success');
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === '42501' || code === 'P0001') return 'refused';
    throw error;
  }
}

describe('B1.6 approval path through production workflow code (runtime identities, independent stored state)', () => {
  it('a genuine pending approval is refused for self-approval, forged or foreign consumption, and cross-execution capability; the valid path consumes exactly once', async () => {
    const approver = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-approver');
    const store = createDurableStore(authorisedRunner(app, operator));
    const approvals = createPostgresApprovalStore(app);
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + 5 * 60 * 1000);

    // Positive control 1: the production store creates an execution and claims an attempt.
    const { executionId } = await store.createExecution(north.tenantId, `b16-approval-${randomUUID()}`, 3, 'b16-approval');
    const owner = `b16-owner-${randomUUID()}`;
    const claimed = await store.claim(executionId, north.tenantId, owner, now, leaseExpiresAt);
    expect(claimed).not.toBeNull();
    const token = store.leaseCapability(executionId, owner);
    expect(typeof token).toBe('string');

    // Positive control 2: a second execution, claimed, so that its capability can be presented against the first execution.
    const other = await store.createExecution(north.tenantId, `b16-other-${randomUUID()}`, 3, 'b16-approval');
    const otherOwner = `b16-other-owner-${randomUUID()}`;
    expect(await store.claim(other.executionId, north.tenantId, otherOwner, now, leaseExpiresAt)).not.toBeNull();
    const otherToken = store.leaseCapability(other.executionId, otherOwner);
    expect(typeof otherToken).toBe('string');

    // Positive control 3: the production path creates a real pending approval for the live attempt.
    const approvalId = await approvals.create({ tenantId: north.tenantId, executionId, toolName: 'b16-tool', actionDigest: 'c'.repeat(64),
      identity: operator, expiresAt: new Date(now.getTime() + 10 * 60 * 1000), leaseToken: token! });
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending', requested_by: operator.subject, consumed: false });

    const consume = (identity: VerifiedIdentity, leaseToken: string) => approvals.consume({ approvalId, tenantId: north.tenantId,
      executionId, toolName: 'b16-tool', actionDigest: 'c'.repeat(64), identity, leaseToken });

    // Requester cannot approve its own request.
    expect(await approvals.approve(approvalId, north.tenantId, operator)).toBe(false);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending', consumed: false });

    // Consumption before any decision is refused, with the valid capability.
    expect(await refusedOrFalse(() => consume(operator, token!))).toMatch(/^(false|refused)$/);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending', consumed: false });

    // A forged capability is refused.
    expect(await refusedOrFalse(() => consume(operator, randomBytes(32).toString('base64')))).toMatch(/^(false|refused)$/);

    // A genuine capability of another execution is refused for this approval.
    expect(await refusedOrFalse(() => consume(operator, otherToken!))).toMatch(/^(false|refused)$/);

    // A genuine decision by a second operator.
    expect(await approvals.approve(approvalId, north.tenantId, approver)).toBe(true);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'approved', approved_by: approver.subject, consumed: false });

    // After approval, the forged and cross-execution attempts still fail and leave the stored state unchanged.
    expect(await refusedOrFalse(() => consume(operator, randomBytes(32).toString('base64')))).toMatch(/^(false|refused)$/);
    expect(await refusedOrFalse(() => consume(operator, otherToken!))).toMatch(/^(false|refused)$/);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'approved', consumed: false });

    // A different tenant's principal cannot consume a north approval.
    expect(await refusedOrFalse(() => approvals.consume({ approvalId, tenantId: north.tenantId, executionId, toolName: 'b16-tool',
      actionDigest: 'c'.repeat(64), identity: outsider, leaseToken: token! }))).toMatch(/^(false|refused)$/);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'approved', consumed: false });

    // The valid path consumes exactly once.
    expect(await consume(operator, token!)).toBe(true);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'consumed', consumed: true });
    expect(await consume(operator, token!)).toBe(false);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'consumed', consumed: true });
  });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Asserts a refusal with SQLSTATE 42501 and the exact expected message. Any other outcome, including success, fails the probe. */
async function refusedAs(run: () => Promise<unknown>, expected: RegExp): Promise<void> {
  try {
    await run();
  } catch (error) {
    const failure = error as { code?: string; message?: string };
    if (failure.code !== '42501') throw error;
    expect(failure.message).toMatch(expected);
    return;
  }
  throw new Error('expected the database to refuse, but it accepted the operation');
}

/** The approval request guard refuses a request whose lease is not live for the requester (migration 035). */
const liveRefusal = /approval request requires the live attempt of the requester/;

/** Starts an execution through the production store and claims it. Returns the capability in memory only; never logged. */
async function startClaimed(store: ReturnType<typeof createDurableStore>, owner: string, leaseMs: number) {
  const { executionId } = await store.createExecution(north.tenantId, `b16-life-${randomUUID()}`, 3, 'b16-lifecycle');
  const now = new Date();
  const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + leaseMs));
  if (claimed === null) throw new Error('claim unexpectedly returned no row');
  const token = store.leaseCapability(executionId, owner);
  if (typeof token !== 'string') throw new Error('claim did not record a capability');
  return { executionId, claimed, token };
}

/** Requests an approval through the production approval store, presenting the given capability. */
function requestApproval(executionId: string, leaseToken: string, identity: VerifiedIdentity = operator, tenantId = north.tenantId) {
  return createPostgresApprovalStore(app).create({ tenantId, executionId, toolName: 'b16-life-tool', actionDigest: 'd'.repeat(64),
    identity, expiresAt: new Date(Date.now() + 10 * 60 * 1000), leaseToken });
}

async function approvalCountFor(executionId: string): Promise<number> {
  return adminCount('SELECT 1 FROM aegis.tool_approvals WHERE execution_id = $1', [executionId]);
}

async function capabilityCountFor(executionId: string): Promise<number> {
  return adminCount('SELECT 1 FROM aegis_authority.workflow_lease_capabilities WHERE execution_id = $1', [executionId]);
}

describe('B1.6 lease capability lifecycle (production store, runtime identities, independent stored state)', () => {
  it('wall-clock expiry: a capability that was valid is refused once its lease expires on the database clock', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId, token } = await startClaimed(store, `b16-expiry-${randomUUID()}`, 2000);
    const first = await requestApproval(executionId, token); // positive control: the live lease authorises a request
    expect(await approvalState(first)).toMatchObject({ status: 'pending', consumed: false });
    await sleep(2500);
    await refusedAs(() => requestApproval(executionId, token), liveRefusal);
    expect(await approvalCountFor(executionId)).toBe(1);
  }, 20_000);

  it('takeover by another owner: the earlier holder loses authority; the new holder holds the only live capability', async () => {
    const storeA = createDurableStore(authorisedRunner(app, operator));
    const storeB = createDurableStore(authorisedRunner(app, operator));
    const a = await startClaimed(storeA, `b16-takeover-a-${randomUUID()}`, 2000);
    await sleep(2500);
    const ownerB = `b16-takeover-b-${randomUUID()}`;
    const now = new Date();
    expect(await storeB.claim(a.executionId, north.tenantId, ownerB, now, new Date(now.getTime() + 5 * 60 * 1000))).not.toBeNull();
    const tokenB = storeB.leaseCapability(a.executionId, ownerB);
    expect(typeof tokenB).toBe('string');
    await refusedAs(() => requestApproval(a.executionId, a.token), liveRefusal);
    expect(await approvalCountFor(a.executionId)).toBe(0);
    const approvalId = await requestApproval(a.executionId, tokenB!); // positive control: the new holder's capability is authoritative
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending' });
    expect(await approvalCountFor(a.executionId)).toBe(1);
  }, 20_000);

  it('same-label takeover: a re-claim under the same owner label replaces the capability, and the old one has no authority', async () => {
    const storeA = createDurableStore(authorisedRunner(app, operator));
    const storeB = createDurableStore(authorisedRunner(app, operator));
    const owner = `b16-same-${randomUUID()}`;
    const a = await startClaimed(storeA, owner, 2000);
    await sleep(2500);
    const now = new Date();
    expect(await storeB.claim(a.executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000))).not.toBeNull();
    const tokenB = storeB.leaseCapability(a.executionId, owner);
    expect(typeof tokenB).toBe('string');
    expect(tokenB !== a.token).toBe(true); // boolean only: a failing diff must never print a capability value
    await refusedAs(() => requestApproval(a.executionId, a.token), liveRefusal);
    expect(await approvalCountFor(a.executionId)).toBe(0);
    const approvalId = await requestApproval(a.executionId, tokenB!); // positive control
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending' });
  }, 20_000);

  it('release: giving up the lease deletes its capability in the same statement, and the released token has no authority', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const owner = `b16-release-${randomUUID()}`;
    const { executionId, claimed, token } = await startClaimed(store, owner, 5 * 60 * 1000);
    const approvalId = await requestApproval(executionId, token); // positive control while the claim holds the lease
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending' });
    const now = new Date();
    const started = await startAttempt(store, executionId, owner, claimed, now);
    await store.transition({ executionId, tenantId: north.tenantId, owner, expectedVersion: started.version, state: 'retry_wait',
      attempts: started.attempts, nextAttemptAt: new Date(now.getTime() + 60_000), lastErrorClass: 'retryable', keepLease: false,
      leaseExpiresAt: now, now });
    expect(await adminCount("SELECT 1 FROM aegis.workflow_executions WHERE execution_id = $1 AND state = 'retry_wait' AND lease_owner IS NULL",
      [executionId])).toBe(1);
    expect(await capabilityCountFor(executionId)).toBe(0);
    await refusedAs(() => requestApproval(executionId, token), liveRefusal);
    expect(await approvalCountFor(executionId)).toBe(1);
  }, 20_000);

  it('rollback: a claim in a transaction that rolls back leaves no lease and no capability, and a later committed claim succeeds', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId } = await store.createExecution(north.tenantId, `b16-rollback-${randomUUID()}`, 3, 'b16-lifecycle');
    const owner = `b16-rollback-owner-${randomUUID()}`;
    let rolledBackToken = '';
    const client = await app.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await presentAssertion(client, await validToken(client, operator, north.tenantId, 'workflow_drive'));
      const result = await client.query<{ r_lease_token: string }>('SELECT r_lease_token FROM aegis_authority.workflow_claim($1, $2, $3)',
        [executionId, owner, 60_000]);
      rolledBackToken = result.rows[0]?.r_lease_token ?? '';
      expect(rolledBackToken.length).toBeGreaterThan(0); // the claim itself succeeded inside the transaction
      await client.query('ROLLBACK');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect(await adminCount("SELECT 1 FROM aegis.workflow_executions WHERE execution_id = $1 AND state = 'pending' AND lease_owner IS NULL",
      [executionId])).toBe(1);
    expect(await capabilityCountFor(executionId)).toBe(0);
    await refusedAs(() => requestApproval(executionId, rolledBackToken), liveRefusal);
    const now = new Date();
    expect(await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 60_000))).not.toBeNull(); // positive control
    expect(await capabilityCountFor(executionId)).toBe(1);
  }, 20_000);

  it('restart: a new store instance holds no capability, and the database stores only a digest of it', async () => {
    const before = createDurableStore(authorisedRunner(app, operator));
    const owner = `b16-restart-${randomUUID()}`;
    const { executionId, token } = await startClaimed(before, owner, 5 * 60 * 1000);
    expect(await approvalState(await requestApproval(executionId, token))).toMatchObject({ status: 'pending' }); // positive control
    const restarted = createDurableStore(authorisedRunner(app, operator));
    expect(restarted.leaseCapability(executionId, owner) === undefined).toBe(true);
    await refusedAs(() => requestApproval(executionId, randomBytes(32).toString('base64')), liveRefusal);
    expect(await approvalCountFor(executionId)).toBe(1);
    const columns = (await admin.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'aegis_authority' AND table_name = 'workflow_lease_capabilities'`))
      .rows.map((row) => row.column_name);
    expect(columns.filter((name) => name.includes('token'))).toEqual(['token_digest']);
  }, 20_000);

  it('membership revocation: a revoked starter cannot consume an approved approval, and the approval stays unconsumed', async () => {
    const revocable = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-life-revocable');
    const approver = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-life-approver');
    const store = createDurableStore(authorisedRunner(app, revocable));
    const { executionId, token } = await startClaimed(store, `b16-revoke-${randomUUID()}`, 5 * 60 * 1000);
    const approvalId = await requestApproval(executionId, token, revocable); // positive control before revocation
    expect(await createPostgresApprovalStore(app).approve(approvalId, north.tenantId, approver)).toBe(true);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'approved', consumed: false });
    await revokeWorkflowMember(admin, revocable, north.tenantId);
    expect(await refusedOrFalse(() => createPostgresApprovalStore(app).consume({ approvalId, tenantId: north.tenantId, executionId,
      toolName: 'b16-life-tool', actionDigest: 'd'.repeat(64), identity: revocable, leaseToken: token }))).toMatch(/^(false|refused)$/);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'approved', consumed: false });
  }, 20_000);

  it('cross-tenant capability: a south principal cannot create an approval on a north execution with the north capability', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId, token } = await startClaimed(store, `b16-cross-${randomUUID()}`, 5 * 60 * 1000);
    await refusedAs(() => requestApproval(executionId, token, outsider, south.tenantId), liveRefusal);
    expect(await approvalCountFor(executionId)).toBe(0);
    await requestApproval(executionId, token); // positive control: the same capability works for its own tenant
    expect(await approvalCountFor(executionId)).toBe(1);
  }, 20_000);

  it('wrong owner label: the store presents no capability to another owner, and an empty token is refused', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const owner = `b16-owner-${randomUUID()}`;
    const { executionId, token } = await startClaimed(store, owner, 5 * 60 * 1000);
    expect(store.leaseCapability(executionId, `${owner}-other`) === undefined).toBe(true);
    await refusedAs(() => requestApproval(executionId, ''), liveRefusal);
    expect(await approvalCountFor(executionId)).toBe(0);
    await requestApproval(executionId, token); // positive control: the holder's own owner label and capability
    expect(await approvalCountFor(executionId)).toBe(1);
  }, 20_000);
});

type RawAttempt = { rows: number; code?: string; message?: string };

/**
 * One raw statement on the runtime login, inside a bound transaction that always rolls back. A database refusal (permission, guard or
 * table check) is returned with its SQLSTATE and message so that each probe can assert the rule that refused it. Any other error fails.
 */
async function rawAttempt(identity: VerifiedIdentity, purpose: AuthorityPurpose, leaseToken: string | null, sql: string,
  params: unknown[] = []): Promise<RawAttempt> {
  const client = await app.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await presentAssertion(client, await validToken(client, identity, north.tenantId, purpose));
    if (leaseToken !== null) await client.query("SELECT set_config('aegis.lease_token', $1, true)", [leaseToken]);
    try {
      const result = await client.query(sql, params);
      return { rows: result.rowCount ?? 0 };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '42501' || code === 'P0001' || code === '23514') {
        return { rows: 0, code, message: (error as { message?: string }).message };
      }
      throw error;
    }
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** Starts the attempt the claim authorised, as the driver does: a transition to running that keeps the lease. */
async function startAttempt(store: ReturnType<typeof createDurableStore>, executionId: string, owner: string,
  claimed: { version: number; attempts: number }, now: Date = new Date()): Promise<{ version: number; attempts: number }> {
  const attempts = claimed.attempts + 1;
  const version = await store.transition({ executionId, tenantId: north.tenantId, owner, expectedVersion: claimed.version, state: 'running',
    attempts, nextAttemptAt: null, lastErrorClass: null, keepLease: true, leaseExpiresAt: new Date(now.getTime() + 5 * 60 * 1000), now });
  return { version, attempts };
}

/** Stored execution row, read through the administrator connection. Contains no lease or capability value. */
async function executionRow(executionId: string) {
  return (await admin.query<{ state: string; attempts: number; max_attempts: number; version: number; last_error_class: string | null;
    approval_granted: boolean; cancel_requested: boolean; cancel_requested_by: string | null; cancel_reason: string | null;
    lease_owner: string | null }>(
    `SELECT state, attempts, max_attempts, version, last_error_class, approval_granted, cancel_requested, cancel_requested_by, cancel_reason,
            lease_owner FROM aegis.workflow_executions WHERE execution_id = $1`, [executionId])).rows[0]!;
}

async function checkpointCount(executionId: string): Promise<number> {
  return adminCount('SELECT 1 FROM aegis.workflow_checkpoints WHERE execution_id = $1', [executionId]);
}

describe('B1.6 attempt-transition and workflow invariant matrix (migration 036 guard, runtime login, stored-state checks)', () => {
  async function freshExecution(maxAttempts = 3) {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId } = await store.createExecution(north.tenantId, `b16-matrix-${randomUUID()}`, maxAttempts, 'b16-matrix');
    return { store, executionId };
  }

  /**
   * Claims the execution through the production store, then starts its attempt as the driver does: the claim takes the lease and starts no
   * attempt; the attempt starts with a transition to running that keeps the lease. Returns the in-memory capability; never logged.
   */
  async function claimedRunning(store: ReturnType<typeof createDurableStore>, executionId: string) {
    const owner = `b16-matrix-owner-${randomUUID()}`;
    const now = new Date();
    const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000));
    if (claimed === null) throw new Error('claim unexpectedly returned no row');
    const token = store.leaseCapability(executionId, owner);
    if (typeof token !== 'string') throw new Error('claim did not record a capability');
    const started = await startAttempt(store, executionId, owner, claimed, now);
    return { owner, token, version: started.version, attempts: started.attempts };
  }

  it('a pending execution cannot enter running without a lease; the claim takes the lease with no checkpoint, and the attempt start writes one', async () => {
    const { store, executionId } = await freshExecution();
    const before = await executionRow(executionId);
    const checkpointsBefore = await checkpointCount(executionId);
    const forced = await rawAttempt(operator, 'workflow_drive', null,
      "UPDATE aegis.workflow_executions SET state = 'running', attempts = 1, version = version + 1 WHERE execution_id = $1", [executionId]);
    expect(forced.code).toBe('42501');
    expect(forced.message).toMatch(/requires a valid lease/);
    expect(await executionRow(executionId)).toMatchObject({ state: 'pending', attempts: 0, version: before.version });
    expect(await checkpointCount(executionId)).toBe(checkpointsBefore);
    const owner = `b16-enter-${randomUUID()}`;
    const now = new Date();
    const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000));
    expect(claimed).not.toBeNull();
    expect(await executionRow(executionId)).toMatchObject({ state: 'pending', attempts: 0 }); // the claim alone starts no attempt
    expect(await checkpointCount(executionId)).toBe(checkpointsBefore);
    await startAttempt(store, executionId, owner, claimed!, now); // positive control: the driver's attempt start
    expect(await executionRow(executionId)).toMatchObject({ state: 'running', attempts: 1 });
    expect(await checkpointCount(executionId)).toBe(checkpointsBefore + 1);
  }, 20_000);

  it('attempts move only when an attempt starts: a forged increment on a running attempt is refused; a permitted write with the live lease is accepted', async () => {
    const { store, executionId } = await freshExecution();
    const { token } = await claimedRunning(store, executionId);
    const forged = await rawAttempt(operator, 'workflow_drive', token, 'UPDATE aegis.workflow_executions SET attempts = 2 WHERE execution_id = $1', [executionId]);
    expect(forged.code).toBe('42501');
    expect(forged.message).toMatch(/attempt count changes only when an attempt starts/);
    expect(await executionRow(executionId)).toMatchObject({ state: 'running', attempts: 1 });
    const control = await rawAttempt(operator, 'workflow_drive', token, 'UPDATE aegis.workflow_executions SET updated_at = clock_timestamp() WHERE execution_id = $1', [executionId]);
    expect(control.rows).toBe(1); // positive control: same token and transaction shape, permitted write
  }, 20_000);

  it('the retry schedule changes only with a state transition', async () => {
    const { store, executionId } = await freshExecution();
    const { token } = await claimedRunning(store, executionId);
    const forged = await rawAttempt(operator, 'workflow_drive', token,
      "UPDATE aegis.workflow_executions SET next_attempt_at = clock_timestamp() + interval '1 hour' WHERE execution_id = $1", [executionId]);
    expect(forged.code).toBe('42501');
    expect(forged.message).toMatch(/retry schedule changes only with a state transition/);
    const row = await adminCount('SELECT 1 FROM aegis.workflow_executions WHERE execution_id = $1 AND next_attempt_at IS NULL', [executionId]);
    expect(row).toBe(1);
  }, 20_000);

  it('the error class and the approval grant change only with a state transition', async () => {
    const { store, executionId } = await freshExecution();
    const { token } = await claimedRunning(store, executionId);
    const errorClass = await rawAttempt(operator, 'workflow_drive', token,
      "UPDATE aegis.workflow_executions SET last_error_class = 'permanent' WHERE execution_id = $1", [executionId]);
    expect(errorClass.message).toMatch(/error classification changes only with a state transition/);
    const grant = await rawAttempt(operator, 'workflow_drive', token,
      'UPDATE aegis.workflow_executions SET approval_granted = true WHERE execution_id = $1', [executionId]);
    expect(grant.message).toMatch(/approval grant changes only with a state transition/);
    expect(await executionRow(executionId)).toMatchObject({ state: 'running', last_error_class: null, approval_granted: false });
  }, 20_000);

  it('an illegal transition is refused, and a terminal execution cannot leave its terminal state', async () => {
    const { store, executionId } = await freshExecution();
    const { owner, attempts, version, token } = await claimedRunning(store, executionId);
    const illegal = await rawAttempt(operator, 'workflow_drive', token, "UPDATE aegis.workflow_executions SET state = 'pending', version = version + 1 WHERE execution_id = $1", [executionId]);
    expect(illegal.message).toMatch(/illegal workflow transition/);
    expect(await executionRow(executionId)).toMatchObject({ state: 'running' });
    const now = new Date();
    await store.transition({ executionId, tenantId: north.tenantId, owner, expectedVersion: version, state: 'succeeded', attempts,
      nextAttemptAt: null, lastErrorClass: null, keepLease: false, leaseExpiresAt: now, now }); // positive control: legal completion
    expect(await executionRow(executionId)).toMatchObject({ state: 'succeeded' });
    const reopened = await rawAttempt(operator, 'workflow_drive', null,
      "UPDATE aegis.workflow_executions SET state = 'running', attempts = 2, version = version + 1 WHERE execution_id = $1", [executionId]);
    expect(reopened.message ?? '').toMatch(/terminal/);
    expect(reopened.rows).toBe(0);
    expect(await executionRow(executionId)).toMatchObject({ state: 'succeeded', attempts: 1 });
  }, 20_000);

  it('an approval reference cannot be forged, and awaiting approval without an approval row is refused by the table constraint', async () => {
    const { store, executionId } = await freshExecution();
    const { token } = await claimedRunning(store, executionId);
    const forgedReference = await rawAttempt(operator, 'workflow_drive', token,
      "UPDATE aegis.workflow_executions SET state = 'awaiting_approval', approval_id = gen_random_uuid(), version = version + 1 WHERE execution_id = $1", [executionId]);
    expect(forgedReference.message).toMatch(/approval reference is not a pending approval of this execution/);
    const withoutApproval = await rawAttempt(operator, 'workflow_drive', token,
      "UPDATE aegis.workflow_executions SET state = 'awaiting_approval', version = version + 1 WHERE execution_id = $1", [executionId]);
    expect(withoutApproval.code).toBe('23514');
    expect(await executionRow(executionId)).toMatchObject({ state: 'running', approval_granted: false });
  }, 20_000);

  it('cancellation: the first request records the requester and reason; a later request cannot rewrite them, and a raw rewrite is refused', async () => {
    const { store, executionId } = await freshExecution();
    const { token } = await claimedRunning(store, executionId);
    const now = new Date();
    expect(await store.requestCancel(executionId, north.tenantId, now, 'b16-first-actor', 'first reason')).toBe('cancel_requested');
    expect(await store.requestCancel(executionId, north.tenantId, now, 'b16-second-actor', 'second reason')).toBe('cancel_requested');
    // The requester is the verified identity the database derives from the grant; the supplied actor string is not trusted.
    expect(await executionRow(executionId)).toMatchObject({ cancel_requested: true, cancel_requested_by: operator.subject, cancel_reason: 'first reason', state: 'running' });
    const rewrite = await rawAttempt(operator, 'workflow_drive', token,
      "UPDATE aegis.workflow_executions SET cancel_reason = 'rewritten' WHERE execution_id = $1", [executionId]);
    expect(rewrite.message).toMatch(/cancellation reason is immutable/);
    expect(await executionRow(executionId)).toMatchObject({ cancel_reason: 'first reason' });
  }, 20_000);

  it('a cancelled execution cannot be recovered: a raw requeue is refused or affects no row, and the stored row stays cancelled', async () => {
    const { store, executionId } = await freshExecution();
    expect(await store.requestCancel(executionId, north.tenantId, new Date(), 'b16-cancel-actor', 'cancel before run')).toBe('cancelled');
    const requeue = await rawAttempt(operator, 'workflow_requeue', null,
      "UPDATE aegis.workflow_executions SET state = 'retry_wait', version = version + 1, recovery_reason = 'b16' WHERE execution_id = $1", [executionId]);
    // The requeue purpose's row-level policy does not expose this cancelled row for update, so the statement matches zero rows without an
    // error. The row exists (checked below), so this is a policy filter on a genuine row, not a missing row. The terminal guard is
    // not reached by this statement.
    expect(requeue.code).toBeUndefined();
    expect(requeue.rows).toBe(0);
    expect(await executionRow(executionId)).toMatchObject({ state: 'cancelled' });
  }, 20_000);

  it('recovery is bounded: failed executions are requeued while budget remains, and at the cap the requeue is refused with stored state unchanged', async () => {
    const { store, executionId } = await freshExecution(10);
    const actor = 'b16-operator';
    for (let attempt = 1; attempt <= 10; attempt++) {
      const { owner, attempts, version } = await claimedRunning(store, executionId);
      expect(attempts).toBe(attempt);
      const now = new Date();
      await store.transition({ executionId, tenantId: north.tenantId, owner, expectedVersion: version, state: 'failed', attempts: attempt,
        nextAttemptAt: null, lastErrorClass: 'permanent', keepLease: false, leaseExpiresAt: now, now });
      if (attempt < 10) {
        await store.requeue(executionId, north.tenantId, actor, 'b16 bounded recovery', new Date());
        expect(await executionRow(executionId)).toMatchObject({ state: 'retry_wait', attempts: attempt }); // positive control while budget remains
      }
    }
    expect(await executionRow(executionId)).toMatchObject({ state: 'failed', attempts: 10, max_attempts: 10 });
    await refusedAs(() => store.requeue(executionId, north.tenantId, actor, 'b16 at cap', new Date()), /recovery budget is exhausted/);
    expect(await executionRow(executionId)).toMatchObject({ state: 'failed', attempts: 10, max_attempts: 10 });
  }, 60_000);
});

/** Holds a row lock from the administrator connection, so that runtime operations queue behind it in a known order. */
async function holdLock(sql: string, params: unknown[]): Promise<{ release: () => Promise<void> }> {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql, params);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    throw error;
  }
  // Idempotent: a second call must not touch a client that has already returned to the pool.
  let finished = false;
  return {
    release: async () => {
      if (finished) return;
      finished = true;
      try { await client.query('COMMIT'); } finally { client.release(); }
    },
  };
}

/** Polls the administrator's view until at least `count` other sessions are waiting on a lock. A deadline turns a missed barrier into a failure. */
async function waitForBlocked(count: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const blocked = Number((await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`)).rows[0]!.n);
    if (blocked >= count) return;
    if (Date.now() > deadline) {
      // Diagnostics only: session states and wait events, never statement parameters or any capability value.
      const sessions = (await admin.query<{ state: string; wait: string | null; query: string }>(
        `SELECT state, wait_event_type AS wait, left(regexp_replace(query, '\\s+', ' ', 'g'), 60) AS query FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`)).rows;
      throw new Error(`expected ${count} statements queued on a lock, saw ${blocked}; sessions: ${JSON.stringify(sessions)}; racing: ${JSON.stringify(racingStates)}`);
    }
    await sleep(50);
  }
}

/** How each racing operation settled, so that a lock-wait diagnostic can say whether it ever reached the database. Codes only, no values. */
const racingStates: Record<string, string> = {};

function tracked<T>(label: string, promise: Promise<T>): Promise<T> {
  racingStates[label] = 'pending';
  return promise.then(
    (value) => { racingStates[label] = 'resolved'; return value; },
    (error: { code?: string; message?: string }) => {
      racingStates[label] = `rejected:${error.code ?? 'no-code'}:${(error.message ?? '').slice(0, 60)}`;
      throw error;
    },
  );
}

/** Classifies a racing operation. Only a database refusal (42501, P0001) or serialization failure (40001) is accepted as a refusal. */
async function classifyRace(run: Promise<unknown>): Promise<'ok' | 'false' | 'refused'> {
  try {
    const value = await run;
    return value === false ? 'false' : 'ok';
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === '42501' || code === 'P0001' || code === '40001') return 'refused';
    throw error;
  }
}

describe('B1.6 barrier races (administrator row locks fix the order; independent stored-state checks)', () => {
  it('two consumers race for one approved approval: exactly one consumes it, and the stored row shows a single consumption', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const approver = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-race-approver');
    const approvals = createPostgresApprovalStore(app);
    const { executionId, token } = await startClaimed(store, `b16-race-${randomUUID()}`, 5 * 60 * 1000);
    const approvalId = await requestApproval(executionId, token);
    expect(await approvals.approve(approvalId, north.tenantId, approver)).toBe(true);
    const consume = () => approvals.consume({ approvalId, tenantId: north.tenantId, executionId, toolName: 'b16-life-tool',
      actionDigest: 'd'.repeat(64), identity: operator, leaseToken: token });
    const lock = await holdLock('SELECT approval_id FROM aegis.tool_approvals WHERE approval_id = $1 FOR UPDATE', [approvalId]);
    let outcomes: Array<'ok' | 'false' | 'refused'>;
    try {
      const first = classifyRace(consume());
      const second = classifyRace(consume());
      await waitForBlocked(2);
      await lock.release();
      outcomes = await Promise.all([first, second]);
    } finally {
      await lock.release().catch(() => undefined);
    }
    expect(outcomes.filter((o) => o === 'ok')).toHaveLength(1);
    expect(outcomes.filter((o) => o !== 'ok')).toHaveLength(1);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'consumed', consumed: true });
    expect(await adminCount('SELECT 1 FROM aegis.tool_approvals WHERE approval_id = $1 AND consumed_at IS NOT NULL', [approvalId])).toBe(1);
  }, 30_000);

  it('a decision queued behind a lock until the approval expires is refused by database time, and the approval stays pending', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const approver = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-expiry-approver');
    const approvals = createPostgresApprovalStore(app);
    const { executionId, token } = await startClaimed(store, `b16-expire-race-${randomUUID()}`, 5 * 60 * 1000);
    const approvalId = await approvals.create({ tenantId: north.tenantId, executionId, toolName: 'b16-life-tool', actionDigest: 'd'.repeat(64),
      identity: operator, expiresAt: new Date(Date.now() + 2000), leaseToken: token });
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending' }); // positive control: the request is genuine before the race
    const lock = await holdLock('SELECT approval_id FROM aegis.tool_approvals WHERE approval_id = $1 FOR UPDATE', [approvalId]);
    let decision: 'ok' | 'false' | 'refused';
    try {
      const pending = classifyRace(approvals.approve(approvalId, north.tenantId, approver));
      await waitForBlocked(1);
      await sleep(2500); // wall-clock expiry passes while the decision is queued
      await lock.release();
      decision = await pending;
    } finally {
      await lock.release().catch(() => undefined);
    }
    expect(decision).not.toBe('ok');
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending', consumed: false });
  }, 30_000);

  it('cancellation racing an approval request: once both settle, no new approval can be requested, and an approval that was created cannot be consumed', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const approver = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-cancel-race-approver');
    const approvals = createPostgresApprovalStore(app);
    const { executionId, token } = await startClaimed(store, `b16-cancel-race-${randomUUID()}`, 5 * 60 * 1000);
    const lock = await holdLock('SELECT execution_id FROM aegis.workflow_executions WHERE execution_id = $1 FOR UPDATE', [executionId]);
    let requestOutcome: 'ok' | 'false' | 'refused';
    let cancelOutcome: unknown;
    try {
      const request = classifyRace(requestApproval(executionId, token));
      const cancel = store.requestCancel(executionId, north.tenantId, new Date(), 'b16-race-cancel-actor', 'race cancel');
      await waitForBlocked(2);
      await lock.release();
      [requestOutcome, cancelOutcome] = [await request, await cancel];
    } finally {
      await lock.release().catch(() => undefined);
    }
    expect(cancelOutcome).toBe('cancel_requested');
    // Requester derived from the verified grant, not from the supplied actor string. The execution was only claimed, so it stays pending.
    expect(await executionRow(executionId)).toMatchObject({ cancel_requested: true, cancel_requested_by: operator.subject, state: 'pending' });
    // Whichever order the locks served, no approval can be requested after the cancellation is recorded.
    await refusedAs(() => requestApproval(executionId, token), liveRefusal);
    // The lock order is not fixed by this test (both operations queue on the same row), so the assertions below hold for either order.
    // If a request was created, it is pending; a decision after the recorded cancellation is refused by the database and the
    // approval can never be consumed. If no request was created, none exists.
    const created = await approvalCountFor(executionId);
    expect(created).toBe(requestOutcome === 'ok' ? 1 : 0);
    if (created === 1) {
      const [row] = (await admin.query<{ approval_id: string }>('SELECT approval_id FROM aegis.tool_approvals WHERE execution_id = $1', [executionId])).rows;
      const approvalId = row!.approval_id;
      expect(await classifyRace(approvals.approve(approvalId, north.tenantId, approver))).toBe('false');
      expect(await classifyRace(approvals.consume({ approvalId, tenantId: north.tenantId, executionId, toolName: 'b16-life-tool',
        actionDigest: 'd'.repeat(64), identity: operator, leaseToken: token }))).not.toBe('ok');
      expect(await approvalState(approvalId)).toMatchObject({ status: 'pending', consumed: false });
    }
  }, 30_000);
});

/** Runs one catalogue query as the runtime login, so that has_*_privilege reports what the runtime can actually do. */
async function runtimeRows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
  return rawTxn(app, async (client) => (await client.query<T>(sql)).rows);
}

describe('B1.6 barrier races: takeover, requeue, checkpoints and recovery identity (explicit barriers, stored-state checks)', () => {
  it('takeover queued behind a consumption: the consumption commits first, the takeover follows, and the approval is consumed exactly once', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const approver = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-tk-approver');
    const approvals = createPostgresApprovalStore(app);
    const a = await startClaimed(store, `b16-tk-a-${randomUUID()}`, 2000);
    const approvalId = await requestApproval(a.executionId, a.token);
    expect(await approvals.approve(approvalId, north.tenantId, approver)).toBe(true);
    const approvalLock = await holdLock('SELECT approval_id FROM aegis.tool_approvals WHERE approval_id = $1 FOR UPDATE', [approvalId]);
    const storeB = createDurableStore(authorisedRunner(app, operator));
    const ownerB = `b16-tk-b-${randomUUID()}`;
    let consumed: unknown;
    let takeover: unknown;
    try {
      // Consumption takes the execution share lock, checks A's lease while it is live, then queues on the approval row.
      const first = approvals.consume({ approvalId, tenantId: north.tenantId, executionId: a.executionId, toolName: 'b16-life-tool',
        actionDigest: 'd'.repeat(64), identity: operator, leaseToken: a.token });
      await waitForBlocked(1);
      await sleep(2500); // A's lease expires on the database clock while its consumption waits
      const now = new Date();
      // The takeover needs the execution row exclusively, so it queues behind the consumption's share lock.
      const second = storeB.claim(a.executionId, north.tenantId, ownerB, now, new Date(now.getTime() + 5 * 60 * 1000));
      await waitForBlocked(2);
      await approvalLock.release();
      [consumed, takeover] = await Promise.all([first, second]);
    } finally {
      await approvalLock.release().catch(() => undefined);
    }
    expect(consumed).toBe(true);
    expect(takeover).not.toBeNull();
    expect(await approvalState(approvalId)).toMatchObject({ status: 'consumed', consumed: true });
    // The new holder cannot consume the same approval again; the stored row shows one consumption.
    const tokenB = storeB.leaseCapability(a.executionId, ownerB);
    expect(typeof tokenB).toBe('string');
    expect(await refusedOrFalse(() => approvals.consume({ approvalId, tenantId: north.tenantId, executionId: a.executionId,
      toolName: 'b16-life-tool', actionDigest: 'd'.repeat(64), identity: operator, leaseToken: tokenB! }))).toMatch(/^(false|refused)$/);
    expect(await adminCount('SELECT 1 FROM aegis.tool_approvals WHERE approval_id = $1 AND consumed_at IS NOT NULL', [approvalId])).toBe(1);
  }, 30_000);

  it('takeover committed before a queued consumption: the consumption is refused by the database and the approval stays unconsumed', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const approver = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-tr-approver');
    const approvals = createPostgresApprovalStore(app);
    const a = await startClaimed(store, `b16-tr-a-${randomUUID()}`, 2000);
    const approvalId = await requestApproval(a.executionId, a.token);
    expect(await approvals.approve(approvalId, north.tenantId, approver)).toBe(true);
    const storeB = createDurableStore(authorisedRunner(app, operator));
    const ownerB = `b16-tr-b-${randomUUID()}`;
    const execLock = await holdLock('SELECT execution_id FROM aegis.workflow_executions WHERE execution_id = $1 FOR UPDATE', [a.executionId]);
    let takeover: unknown;
    let consumption: 'ok' | 'false' | 'refused';
    try {
      // The takeover's eligibility is decided in its WHERE clause, so A's lease must have expired before the takeover starts.
      await sleep(2500);
      const now = new Date();
      const second = tracked('takeover', storeB.claim(a.executionId, north.tenantId, ownerB, now, new Date(now.getTime() + 5 * 60 * 1000)));
      await waitForBlocked(1); // the takeover is eligible and queues on the execution row
      const first = classifyRace(approvals.consume({ approvalId, tenantId: north.tenantId, executionId: a.executionId, toolName: 'b16-life-tool',
        actionDigest: 'd'.repeat(64), identity: operator, leaseToken: a.token }));
      await waitForBlocked(2); // the consumption queues behind the takeover
      await execLock.release(); // the takeover was queued first, so it is served first
      [takeover, consumption] = await Promise.all([second, first]);
    } finally {
      await execLock.release().catch(() => undefined);
    }
    expect(takeover).not.toBeNull();
    // The consumption read A's capability after the takeover committed: its liveness check fails, and the approval stays approved.
    // A refusal by the database (42501, P0001) or a false return is accepted; a consumption is not.
    expect(consumption).not.toBe('ok');
    expect(await approvalState(approvalId)).toMatchObject({ status: 'approved', consumed: false });
    const tokenB = storeB.leaseCapability(a.executionId, ownerB);
    expect(typeof tokenB).toBe('string');
    expect(await approvals.consume({ approvalId, tenantId: north.tenantId, executionId: a.executionId, toolName: 'b16-life-tool',
      actionDigest: 'd'.repeat(64), identity: operator, leaseToken: tokenB! })).toBe(true); // positive control: the new holder's capability
    expect(await approvalState(approvalId)).toMatchObject({ status: 'consumed', consumed: true });
  }, 30_000);

  it('a claim that runs while a requeue is queued sees the failed state and takes no lease; after the requeue commits, a claim succeeds', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId } = await store.createExecution(north.tenantId, `b16-rq-${randomUUID()}`, 3, 'b16-requeue-race');
    const owner1 = `b16-rq-first-${randomUUID()}`;
    const now1 = new Date();
    const first = await store.claim(executionId, north.tenantId, owner1, now1, new Date(now1.getTime() + 5 * 60 * 1000));
    const started = await startAttempt(store, executionId, owner1, first!, now1);
    await store.transition({ executionId, tenantId: north.tenantId, owner: owner1, expectedVersion: started.version, state: 'failed',
      attempts: started.attempts, nextAttemptAt: null, lastErrorClass: 'permanent', keepLease: false, leaseExpiresAt: now1, now: now1 });
    expect(await executionRow(executionId)).toMatchObject({ state: 'failed', lease_owner: null });
    const lock = await holdLock('SELECT execution_id FROM aegis.workflow_executions WHERE execution_id = $1 FOR UPDATE', [executionId]);
    let requeueOutcome: unknown;
    let duringClaim: unknown;
    try {
      const requeue = tracked('requeue', store.requeue(executionId, north.tenantId, 'b16-requeue-operator', 'b16 requeue race', new Date()));
      await waitForBlocked(1); // the requeue queues on the execution row
      // A claim now sees the failed state in its snapshot, so it takes no lease and does not queue behind the requeue.
      duringClaim = await tracked('claim-during-requeue', store.claim(executionId, north.tenantId, `b16-rq-during-${randomUUID()}`, new Date(),
        new Date(Date.now() + 5 * 60 * 1000)));
      // Independent check of the committed state while the requeue is still queued.
      expect(await executionRow(executionId)).toMatchObject({ state: 'failed', lease_owner: null });
      expect(await capabilityCountFor(executionId)).toBe(0);
      await lock.release();
      requeueOutcome = await requeue;
    } finally {
      await lock.release().catch(() => undefined);
    }
    expect(duringClaim).toBeNull();
    expect(requeueOutcome).toEqual({ outcome: 'requeued', version: expect.any(Number), attempts: 1 });
    expect(await executionRow(executionId)).toMatchObject({ state: 'retry_wait', attempts: 1, lease_owner: null });
    // Positive control: after the requeue commits, a claim is granted and holds the capability.
    const owner2 = `b16-rq-after-${randomUUID()}`;
    expect(await store.claim(executionId, north.tenantId, owner2, new Date(), new Date(Date.now() + 5 * 60 * 1000))).not.toBeNull();
    expect(await executionRow(executionId)).toMatchObject({ state: 'retry_wait', attempts: 1 });
    expect(await executionRow(executionId).then((row) => row.lease_owner !== null)).toBe(true);
    expect(await capabilityCountFor(executionId)).toBe(1);
  }, 30_000);

  it('checkpoint omission: every committed state change writes exactly one checkpoint at its version, and refused changes write none', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId } = await store.createExecution(north.tenantId, `b16-cp-${randomUUID()}`, 3, 'b16-checkpoints');
    const owner = `b16-cp-owner-${randomUUID()}`;
    const now = new Date();
    const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000));
    expect(await checkpointCount(executionId)).toBe(0); // the claim alone writes no checkpoint
    const running = await startAttempt(store, executionId, owner, claimed!, now);
    await store.transition({ executionId, tenantId: north.tenantId, owner, expectedVersion: running.version, state: 'failed',
      attempts: running.attempts, nextAttemptAt: null, lastErrorClass: 'permanent', keepLease: false, leaseExpiresAt: now, now });
    await store.requeue(executionId, north.tenantId, 'b16-cp-operator', 'b16 checkpoint', new Date());
    const owner2 = `b16-cp-owner2-${randomUUID()}`;
    const again = await store.claim(executionId, north.tenantId, owner2, new Date(), new Date(Date.now() + 5 * 60 * 1000));
    const running2 = await startAttempt(store, executionId, owner2, again!, new Date());
    await store.transition({ executionId, tenantId: north.tenantId, owner: owner2, expectedVersion: running2.version, state: 'succeeded',
      attempts: running2.attempts, nextAttemptAt: null, lastErrorClass: null, keepLease: false, leaseExpiresAt: new Date(), now: new Date() });
    const checkpoints = (await admin.query<{ seq: number; state: string }>(
      'SELECT seq, state FROM aegis.workflow_checkpoints WHERE execution_id = $1 ORDER BY seq', [executionId])).rows;
    expect(checkpoints).toEqual([
      { seq: 1, state: 'running' }, { seq: 2, state: 'failed' }, { seq: 3, state: 'retry_wait' }, { seq: 4, state: 'running' }, { seq: 5, state: 'succeeded' },
    ]);
    expect(await executionRow(executionId)).toMatchObject({ state: 'succeeded', version: 5 });
    // A refused change writes no checkpoint.
    const before = await checkpointCount(executionId);
    const refused = await rawAttempt(operator, 'workflow_drive', null,
      "UPDATE aegis.workflow_executions SET state = 'running', attempts = 9, version = version + 1 WHERE execution_id = $1", [executionId]);
    expect(refused.rows).toBe(0);
    expect(await checkpointCount(executionId)).toBe(before);
  }, 30_000);

  it('recovery identity: the guard keeps a failed execution’s starter immutable even for the administrator, and a starter who lost membership cannot be recovered', async () => {
    const revocable = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-rec-revocable');
    const store = createDurableStore(authorisedRunner(app, revocable));
    const { executionId } = await store.createExecution(north.tenantId, `b16-rec-${randomUUID()}`, 3, 'b16-recovery');
    const owner = `b16-rec-owner-${randomUUID()}`;
    const now = new Date();
    const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000));
    const started = await startAttempt(store, executionId, owner, claimed!, now);
    await store.transition({ executionId, tenantId: north.tenantId, owner, expectedVersion: started.version, state: 'failed',
      attempts: started.attempts, nextAttemptAt: null, lastErrorClass: 'permanent', keepLease: false, leaseExpiresAt: now, now });
    // Administrator cannot clear the starter: the identity guard fires for every role, including the owner.
    const rewrite = await admin.query("UPDATE aegis.workflow_executions SET started_by_ref = NULL WHERE execution_id = $1", [executionId])
      .then(() => 'accepted', (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }));
    expect(rewrite).toMatchObject({ code: '42501', message: expect.stringMatching(/identity is immutable/) });
    expect((await executionRow(executionId)).state).toBe('failed');
    // Revoke the starter; a recovery by another operator is refused because the starter no longer holds membership.
    await revokeWorkflowMember(admin, revocable, north.tenantId);
    // The store checks recoverability in the same UPDATE, so the refusal is an outcome with no row moved, not an exception.
    const recoverer = createDurableStore(authorisedRunner(app, operator)); // a different, still-authorised operator
    expect(await recoverer.requeue(executionId, north.tenantId, 'b16-rec-operator', 'b16 recovery', new Date())).toEqual({ outcome: 'not_recoverable' });
    expect(await executionRow(executionId)).toMatchObject({ state: 'failed', attempts: 1 });
  }, 30_000);
});

describe('B1.6 agent event privileges (migration 037) and definer name resolution (runtime login)', () => {
  /** One statement in its own transaction, because an error aborts the rest of a transaction. */
  const denied = (sql: string) => rawTxn(app, async (client) => observe(client, sql));

  it('the API login cannot call nextval on, read, or insert into the agent event tables (migration 037)', async () => {
    // Catalogue check: the table privileges are absent. Migration 018 already removed them; migration 037 restates the removal.
    const tablePrivileges = await runtimeRows<{ name: string; priv: string }>(`
      SELECT t.name, p.priv FROM (VALUES ('aegis.agent_execution_events'), ('aegis.agent_message_events'), ('aegis.agent_outbox_actions')) AS t(name)
        CROSS JOIN (VALUES ('SELECT'), ('INSERT')) AS p(priv)
       WHERE has_table_privilege(current_user, t.name, p.priv)`);
    expect(tablePrivileges).toEqual([]);
    expect((await denied("SELECT nextval('aegis.agent_execution_events_event_id_seq')")).outcome).toBe('denied_permission');
    expect((await denied("SELECT nextval('aegis.agent_message_events_event_id_seq')")).outcome).toBe('denied_permission');
    expect((await denied("SELECT nextval('aegis.agent_outbox_actions_action_id_seq')")).outcome).toBe('denied_permission');
    expect((await denied('SELECT 1 FROM aegis.agent_execution_events LIMIT 1')).outcome).toBe('denied_permission');
    expect((await denied('INSERT INTO aegis.agent_message_events DEFAULT VALUES')).outcome).toBe('denied_permission');
    expect((await denied('INSERT INTO aegis.agent_outbox_actions DEFAULT VALUES')).outcome).toBe('denied_permission');
  });

  it('positive control: the orchestrator login keeps its identity sequence after migration 037', async () => {
    const orchestrator = createDatabasePool(roleUrl('orchestrator'), 1);
    try {
      const outcome = await rawTxn(orchestrator, (client) => observe(client, "SELECT nextval('aegis.agent_execution_events_event_id_seq')"));
      expect(outcome.outcome).toBe('allowed');
    } finally {
      await orchestrator.end();
    }
  });

  // Runtime observation only: with the current pins, a temporary function named like a catalogue function did not redirect the trigger's
  // clock in this run. It does not by itself prove that the pin is required, and the test passes with the catalogue-first lookup alone.
  // If the runtime login cannot create the temporary function, the test records that refusal instead (the "refused at creation" branch).
  it('a temporary function named like a catalogue function does not redirect a definer in this run: the case audit timestamp is the database clock', async () => {
    const caseId = await withBoundTransaction(app, operator, north.tenantId, 'case_write', async (client) =>
      (await client.query<{ id: string }>(`INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, 'SYNTHETIC-GUIDANCE-003') RETURNING id`,
        [north.tenantId])).rows[0]!.id);
    const client = await app.connect();
    let shadow: { outcome: Outcome; rows: number; value?: unknown } | undefined;
    let updated: { outcome: Outcome; rows: number; value?: unknown } | undefined;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await presentAssertion(client, await validToken(client, operator, north.tenantId, 'case_write'));
      shadow = await observe(client, "CREATE FUNCTION pg_temp.clock_timestamp() RETURNS timestamptz LANGUAGE sql AS $$ SELECT '2000-01-01T00:00:00Z'::timestamptz $$");
      if (shadow.outcome !== 'denied_permission') {
        updated = await observe(client, "UPDATE aegis.support_cases SET status = 'in_progress' WHERE id = $1 RETURNING updated_at", [caseId]);
      }
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    if (updated === undefined) {
      // The runtime login cannot create temporary functions at all, so no shadow was possible.
      expect(shadow?.outcome).toBe('denied_permission');
      return;
    }
    expect(updated.outcome).toBe('allowed'); // positive control: the case was visible and updated
    const stamp = new Date((updated.value as { updated_at: Date }).updated_at).getTime();
    expect(Math.abs(Date.now() - stamp)).toBeLessThan(5 * 60 * 1000);
  }, 20_000);
});

describe('B1.6 effective privilege matrix (runtime login, catalogue and privilege functions)', () => {
  it('no table in the application or authority schemas grants the runtime login TRUNCATE, REFERENCES or TRIGGER', async () => {
    const rows = await runtimeRows<{ name: string; priv: string }>(`
      SELECT c.relname AS name, p.priv FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN (VALUES ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv)
       WHERE n.nspname IN ('aegis', 'aegis_authority') AND c.relkind IN ('r', 'p') AND has_table_privilege(current_user, c.oid, p.priv)`);
    expect(rows).toEqual([]);
  });

  it('the runtime login cannot write to any authority-schema table directly (keys, digests, rate-limit policy, grants)', async () => {
    const rows = await runtimeRows<{ name: string; priv: string }>(`
      SELECT c.relname AS name, p.priv FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) AS p(priv)
       WHERE n.nspname = 'aegis_authority' AND c.relkind IN ('r', 'p') AND has_table_privilege(current_user, c.oid, p.priv)`);
    expect(rows).toEqual([]);
  });

  it('the runtime login has no CREATE on the application, authority or public schemas, and no direct sequence privileges', async () => {
    const schemas = await runtimeRows<{ schema: string; create: boolean }>(`
      SELECT s.schema, has_schema_privilege(current_user, s.schema, 'CREATE') AS create
        FROM (VALUES ('aegis'), ('aegis_authority'), ('public')) AS s(schema)`);
    expect(schemas.filter((row) => row.create)).toEqual([]);
    const sequences = await runtimeRows<{ name: string; priv: string }>(`
      SELECT c.relname AS name, p.priv FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN (VALUES ('USAGE'), ('UPDATE')) AS p(priv)
       WHERE n.nspname IN ('aegis', 'aegis_authority') AND c.relkind = 'S' AND has_sequence_privilege(current_user, c.oid, p.priv)`);
    // Migration 037 revoked the runtime login's USAGE on the three agent event sequences (see the dedicated probes below).
    expect(sequences).toEqual([]);
  });

  it('the workflow tables deny the runtime login UPDATE on identity and recovery-provenance columns (column grants, not only the guard)', async () => {
    const protectedColumns = [
      ['aegis.workflow_executions', 'tenant_id'], ['aegis.workflow_executions', 'execution_id'],
      ['aegis.workflow_executions', 'idempotency_key'], ['aegis.workflow_executions', 'started_by_ref'],
      ['aegis.workflow_executions', 'started_by_subject'], ['aegis.workflow_executions', 'max_attempts'],
      ['aegis.tool_approvals', 'tenant_id'], ['aegis.tool_approvals', 'requested_by_ref'],
      ['aegis.tool_approvals', 'action_digest'], ['aegis.tool_approvals', 'expires_at'],
    ] as const;
    const granted: string[] = [];
    for (const [table, column] of protectedColumns) {
      const [row] = await runtimeRows<{ ok: boolean }>(`SELECT has_column_privilege(current_user, '${table}', '${column}', 'UPDATE') AS ok`);
      if (row?.ok) granted.push(`${table}.${column}`);
    }
    expect(granted).toEqual([]);
  });

  it('every aegis table that holds tenant data has row-level security enabled and forced', async () => {
    const rows = await runtimeRows<{ name: string }>(`
      SELECT DISTINCT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
       WHERE n.nspname = 'aegis' AND c.relkind = 'r' AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`);
    expect(rows).toEqual([]);
  });

  it('no default privilege grants an aegis runtime role on objects created later', async () => {
    const rows = await runtimeRows<{ owner: string; acl: string }>(`
      SELECT pg_get_userbyid(defaclrole) AS owner, defaclacl::text AS acl FROM pg_default_acl
       WHERE defaclacl::text ~ 'aegis_(app|gateway)'`);
    expect(rows).toEqual([]);
  });

  it('every SECURITY DEFINER function in the application and authority schemas pins search_path exactly', async () => {
    const rows = await runtimeRows<{ fn: string; config: string | null }>(`
      SELECT n.nspname || '.' || p.proname AS fn, array_to_string(p.proconfig, ',') AS config
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname IN ('aegis', 'aegis_authority')`);
    // Six application-schema definers keep the pins they were created with, by decision. Each body refers to user objects only by
    // schema-qualified name; every other name resolves in pg_catalog, which is searched first. The pin "pg_catalog, aegis" is the standard
    // checked at startup by orchestration/messaging/cancellation-authority.ts, and the API login cannot create objects in the aegis schema (tested for aegis_app only).
    // record_case_change pins pg_catalog only and references nothing else. The shadow probe below checks a temporary function does not
    // redirect a definer. This is an exact allowlist of known pins, not a pass: a changed pin or a new exception fails this probe.
    const known: Record<string, string> = {
      'aegis.count_consumed_envelope': 'search_path=pg_catalog, aegis',
      'aegis.orchestrator_intake': 'search_path=pg_catalog, aegis',
      'aegis.refuse_request_consumption_after_cancel': 'search_path=pg_catalog, aegis',
      'aegis.orchestrator_cancellation_backlog': 'search_path=pg_catalog, aegis',
      'aegis.orchestrator_due_cancellations': 'search_path=pg_catalog, aegis',
      'aegis.record_case_change': 'search_path=pg_catalog',
    };
    const unexpected = rows.filter((row) => row.config !== 'search_path=pg_catalog, pg_temp' && known[row.fn] !== row.config);
    expect(unexpected).toEqual([]);
  });

  it('the runtime login cannot execute any SECURITY DEFINER function of the application schema directly', async () => {
    const rows = await runtimeRows<{ fn: string }>(`
      SELECT n.nspname || '.' || p.proname AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname = 'aegis' AND has_function_privilege(current_user, p.oid, 'EXECUTE')`);
    expect(rows).toEqual([]);
  });

  it('the runtime login cannot disable triggers, which would switch off the transition guards', async () => {
    const outcome = await rawTxn(app, async (client) => observe(client, 'ALTER TABLE aegis.workflow_executions DISABLE TRIGGER ALL'));
    expect(outcome.outcome).toBe('denied_permission');
    const enabled = await adminCount(`SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'workflow_executions' AND NOT t.tgisinternal AND t.tgenabled = 'D'`);
    expect(enabled).toBe(0);
  });
});

describe('B1.6 effective privilege catalogue (runtime role attributes, membership, definers, policies)', () => {
  it('the runtime login has no superuser, RLS bypass, role or database creation attributes', async () => {
    const attrs = await rawTxn(app, async (client) => (await client.query<{ rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean;
      rolcreatedb: boolean; rolreplication: boolean }>(
      'SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = current_user')).rows);
    expect(attrs).toHaveLength(1);
    expect(attrs[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false });
  });

  it('the runtime login is not a member of any other role (no inherited workload authority)', async () => {
    const memberships = await rawTxn(app, async (client) => (await client.query<{ role: string }>(
      `SELECT r.rolname AS role FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
       JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = current_user`)).rows);
    expect(memberships).toEqual([]);
  });

  it('every SECURITY DEFINER function in aegis_authority is owned by the owner role with a pinned search_path (positive control: some exist)', async () => {
    const all = await admin.query<{ proname: string; owner: string; cfg: string[] | null }>(`
      SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS cfg
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'aegis_authority' AND p.prosecdef`);
    expect(all.rows.length).toBeGreaterThan(0);
    const unpinned = all.rows.filter((row) => row.owner !== 'aegis_authority_owner'
      || !(row.cfg ?? []).includes('search_path=pg_catalog, pg_temp'));
    expect(unpinned.map((row) => row.proname)).toEqual([]);
  });

  it('no schema-creation privilege on the database or the public schema for the runtime login', async () => {
    const create = await rawTxn(app, async (client) => (await client.query<{ c: boolean }>(
      "SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS c")).rows[0]!.c);
    expect(create).toBe(false);
    const publicCreate = await rawTxn(app, async (client) => (await client.query<{ c: boolean }>(
      "SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS c")).rows[0]!.c);
    expect(publicCreate).toBe(false);
  });

  it('inventory: every row-level policy that reads the raw tenant setting and applies to aegis_app or PUBLIC (open F3 items, see ENGINEERING-CONTINUATION)', async () => {
    // Catalogue inventory. A policy with no TO clause is recorded under roles {public}. The expected set is the open inventory from the
    // migrations (009, 016, 017, 018). Any change in this set must be reviewed and this list updated with evidence.
    // Migrations 018, 021, 022 and 028 re-targeted the agent raw policies with ALTER POLICY ... TO, so they no longer apply to aegis_app.
    const rows = await admin.query<{ tablename: string; policyname: string; roles: string[] }>(`
      SELECT tablename, policyname, roles::text[] AS roles FROM pg_policies
      WHERE schemaname = 'aegis' AND (coalesce(qual, '') LIKE '%aegis.tenant_id%' OR coalesce(with_check, '') LIKE '%aegis.tenant_id%')
      ORDER BY tablename, policyname`);
    expect(rows.rows.length).toBeGreaterThan(0);
    const runtimeRoles = ['aegis_app', 'aegis_gateway', 'public'];
    const onRuntime = rows.rows.filter((row) => row.roles.some((role) => runtimeRoles.includes(role)));
    expect(onRuntime.map((row) => `${row.tablename}.${row.policyname}`)).toEqual([]);
    // Migrations 029 to 031 retired the chunk-embedding raw policies; they must not reappear on any role.
    expect(rows.rows.map((row) => `${row.tablename}.${row.policyname}`)).not.toContain('chunk_embeddings.chunk_embedding_tenant_read');
    // Remaining raw-setting policies belong to distributed workload roles (orchestrator, operator, retrieval, fixture, ingestion). They are
    // separately scoped as F4, F2 and F7 and are not closed by F3.
  });
});

describe('B1.6 effective privilege checks (runtime login, catalogue and direct access)', () => {
  it('aegis_app cannot read the signing key table (positive control: the owner can)', async () => {
    expect(await adminCount('SELECT 1 FROM aegis_authority.keys')).toBeGreaterThanOrEqual(1);
    const outcome = await rawTxn(app, async (client) => observe(client, 'SELECT key_id FROM aegis_authority.keys'));
    expect(outcome.outcome).toBe('denied_permission');
  });

  it('aegis_app cannot read lease capability digests', async () => {
    const outcome = await rawTxn(app, async (client) =>
      observe(client, 'SELECT token_digest FROM aegis_authority.workflow_lease_capabilities'));
    expect(outcome.outcome).toBe('denied_permission');
  });

  it('aegis_app cannot modify the rate-limit policy', async () => {
    const outcome = await rawTxn(app, async (client) =>
      observe(client, 'UPDATE aegis_authority.rate_limit_policy SET capacity = 1000000 WHERE policy_id = 1'));
    expect(outcome.outcome).toBe('denied_permission');
  });

  it('aegis_app cannot register a fixture grant', async () => {
    const outcome = await rawTxn(app, async (client) => observe(client,
      `INSERT INTO aegis_authority.fixture_grants (key_id, issuer, subject, tenant_id, purpose)
       VALUES ('ci-fixture-1', 'urn:aegis:fixture', 'synthetic-fixture|cli-operator', $1, 'workflow_start')`, [north.tenantId]));
    expect(outcome.outcome).toBe('denied_permission');
  });

  it('aegis_app cannot assume the authority owner role', async () => {
    await expect(rawTxn(app, async (client) => client.query('SET ROLE aegis_authority_owner'))).rejects.toMatchObject({ code: '42501' });
  });

  it('aegis_app is not a member of the authority owner role (catalogue)', async () => {
    const member = await rawTxn(app, async (client) =>
      (await client.query<{ m: boolean }>("SELECT pg_has_role(current_user, 'aegis_authority_owner', 'MEMBER') AS m")).rows[0]!.m);
    expect(member).toBe(false);
  });

  it('positive control for the catalogue probe: aegis_app does hold EXECUTE on the production store function', async () => {
    const granted = await rawTxn(app, async (client) => (await client.query<{ g: boolean }>(
      "SELECT has_function_privilege(current_user, 'aegis_authority.workflow_create_execution(text,integer,text)', 'EXECUTE') AS g")).rows[0]!.g);
    expect(granted).toBe(true);
  });

  it('PUBLIC holds no EXECUTE on any aegis_authority function (catalogue)', async () => {
    const leaks = await admin.query<{ proname: string }>(`
      SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'aegis_authority' AND has_function_privilege('public', p.oid, 'EXECUTE')`);
    expect(leaks.rows).toEqual([]);
  });

  it('aegis_gateway cannot read the signing key table', async () => {
    const outcome = await rawTxn(gateway, async (client) => observe(client, 'SELECT key_id FROM aegis_authority.keys'));
    expect(outcome.outcome).toBe('denied_permission');
  });
});

describe('B1.6 capability and workflow invariant probes (runtime login, separate session)', () => {
  it('forged lease capability cannot advance an execution; state is unchanged', async () => {
    const before = await admin.query<{ state: string; attempts: number; version: number }>(
      'SELECT state, attempts, version FROM aegis.workflow_executions WHERE execution_id = $1', [executionId]);
    // The runtime login holds column UPDATE on state and version (migration 033 re-grant), so the write reaches the transition guard.
    // A running attempt needs a live lease: the forged token is refused by the guard's lease check, with its exact message.
    const outcome = await rawAttempt(operator, 'workflow_drive', randomBytes(32).toString('base64'),
      `UPDATE aegis.workflow_executions SET state = 'running', attempts = attempts + 1, version = version + 1
       WHERE execution_id = $1 AND tenant_id = $2`, [executionId, north.tenantId]);
    expect(outcome.code).toBe('42501');
    expect(outcome.message).toMatch(/workflow attempt requires a valid lease/);
    const after = await admin.query<{ state: string; attempts: number; version: number }>(
      'SELECT state, attempts, version FROM aegis.workflow_executions WHERE execution_id = $1', [executionId]);
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it('direct attempt-counter increment without a legitimate transition is refused', async () => {
    const before = await admin.query<{ attempts: number }>('SELECT attempts FROM aegis.workflow_executions WHERE execution_id = $1', [executionId]);
    const outcome = await rawAttempt(operator, 'workflow_drive', null,
      'UPDATE aegis.workflow_executions SET attempts = attempts + 1 WHERE execution_id = $1', [executionId]);
    expect(outcome.code).toBe('42501');
    expect(outcome.message).toMatch(/attempt count changes only when an attempt starts/);
    const after = await admin.query<{ attempts: number }>('SELECT attempts FROM aegis.workflow_executions WHERE execution_id = $1', [executionId]);
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it('forged checkpoint insert is refused by privilege (absent INSERT grant)', async () => {
    const outcome = await rawTxn(app, async (client) => {
      await presentAssertion(client, await validToken(client, operator, north.tenantId, 'workflow_start'));
      return observe(client, `INSERT INTO aegis.workflow_checkpoints (execution_id, tenant_id, seq, state, attempts)
        VALUES ($1, $2, 999, 'running', 1)`, [executionId, north.tenantId]);
    });
    expect(outcome.outcome).toBe('denied_permission');
  });

  it('forged approval insert and approval-granted update are refused', async () => {
    const insert = await rawTxn(app, async (client) => {
      await presentAssertion(client, await validToken(client, operator, north.tenantId, 'workflow_start'));
      return observe(client, `INSERT INTO aegis.tool_approvals (tenant_id, tool_name, action_digest, status, requested_by, approved_by, expires_at)
        VALUES ($1, 'forged', repeat('a', 64), 'approved', 'forged-requester', 'forged-approver', now() + interval '1 minute')`, [north.tenantId]);
    });
    expect(insert.outcome).toBe('denied_permission');
    // The update names a random identifier on purpose: the privilege check runs before any row lookup, so this refusal does not depend
    // on whether a row exists. The genuine-row case is the same-row control in the write-probe block above.
    const update = await rawAttempt(operator, 'approval_decide', null,
      "UPDATE aegis.tool_approvals SET status = 'approved', approved_by = 'forged-approver' WHERE approval_id = $1", [randomUUID()]);
    expect(update.code).toBe('42501');
    expect(update.message).toMatch(/permission denied for table tool_approvals/);
  });

  it('a cross-tenant operator cannot advance a north execution (state unchanged)', async () => {
    const before = await admin.query<{ state: string; version: number }>(
      'SELECT state, version FROM aegis.workflow_executions WHERE execution_id = $1', [executionId]);
    const outcome = await rawTxn(app, async (client) => {
      await presentAssertion(client, await validToken(client, outsider, south.tenantId, 'workflow_start'));
      return observe(client, `UPDATE aegis.workflow_executions SET state = 'cancelled', version = version + 1
        WHERE execution_id = $1`, [executionId]);
    });
    // The outsider's statement matches no row: the row-level policy hides the north execution from the south tenant. The row is genuine:
    // the north operator reads it, and the outsider's own read of it returns nothing.
    expect(outcome.outcome).toBe('zero_rows');
    const northSees = await rawTxn(app, async (client) => {
      await presentAssertion(client, await validToken(client, operator, north.tenantId, 'workflow_read'));
      return (await client.query<{ n: string }>('SELECT count(*)::text AS n FROM aegis.workflow_executions WHERE execution_id = $1', [executionId])).rows[0]!.n;
    });
    expect(northSees).toBe('1');
    const outsiderSees = await rawTxn(app, async (client) => {
      await presentAssertion(client, await validToken(client, outsider, south.tenantId, 'workflow_read'));
      return (await client.query<{ n: string }>('SELECT count(*)::text AS n FROM aegis.workflow_executions WHERE execution_id = $1', [executionId])).rows[0]!.n;
    });
    expect(outsiderSees).toBe('0');
    const after = await admin.query<{ state: string; version: number }>(
      'SELECT state, version FROM aegis.workflow_executions WHERE execution_id = $1', [executionId]);
    expect(after.rows[0]).toEqual(before.rows[0]);
  });
});

describe('B1.6 write-probe positive controls (same statement or row, legitimate identity or path)', () => {
  it('approval update: a forged decision on a genuine pending row is refused; the production approver decides that same row (positive control)', async () => {
    const approver = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-wp-approver');
    const store = createDurableStore(authorisedRunner(app, operator));
    const now = new Date();
    const { executionId } = await store.createExecution(north.tenantId, `b16-wp-${randomUUID()}`, 3, 'b16-write-probe');
    const owner = `b16-wp-owner-${randomUUID()}`;
    expect(await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000))).not.toBeNull();
    const token = store.leaseCapability(executionId, owner);
    expect(typeof token).toBe('string');
    const approvals = createPostgresApprovalStore(app);
    const approvalId = await approvals.create({ tenantId: north.tenantId, executionId, toolName: 'b16-wp-tool', actionDigest: 'd'.repeat(64),
      identity: operator, expiresAt: new Date(now.getTime() + 10 * 60 * 1000), leaseToken: token! });
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending', consumed: false });

    // Direct write by the runtime login: the login holds no table UPDATE on approvals, so the denial is privilege and no guard runs.
    const forged = await rawAttempt(operator, 'approval_decide', null,
      "UPDATE aegis.tool_approvals SET status = 'approved', approved_by = 'forged-approver' WHERE approval_id = $1", [approvalId]);
    expect(forged.code).toBe('42501');
    expect(forged.message).toMatch(/permission denied for table tool_approvals/);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending', consumed: false });
    // The requester rule is tested through the production decision path: the requester is refused as decider, the row stays pending.
    expect(await approvals.approve(approvalId, north.tenantId, operator)).toBe(false);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'pending', consumed: false });
    // The refusal above is the requester rule, not a missing grant: the requester holds the approval_decide grant in this session.
    const decideClient = await app.connect();
    try {
      await decideClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await presentAssertion(decideClient, await validToken(decideClient, operator, north.tenantId, 'approval_decide'));
      const grant = await decideClient.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM aegis_authority.bound_grant('approval_decide') g WHERE g.tenant_id = $1", [north.tenantId]);
      expect(Number(grant.rows[0]!.n)).toBeGreaterThan(0);
    } finally {
      await decideClient.query('ROLLBACK').catch(() => undefined);
      decideClient.release();
    }

    // Positive control: the same row is decided by a legitimate, different identity through the production path.
    expect(await approvals.approve(approvalId, north.tenantId, approver)).toBe(true);
    expect(await approvalState(approvalId)).toMatchObject({ status: 'approved' });
  }, 30_000);

  it('checkpoint writes: the runtime login cannot insert a forged row or update a stored one; the production transition writes the legitimate row (positive control)', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId } = await store.createExecution(north.tenantId, `b16-wcp-${randomUUID()}`, 3, 'b16-write-probe');
    const owner = `b16-wcp-owner-${randomUUID()}`;
    const now = new Date();
    const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000));
    expect(claimed).not.toBeNull();
    await startAttempt(store, executionId, owner, claimed!, now);
    // Positive control: the production state change wrote exactly the legitimate checkpoint.
    const stored = async () => (await admin.query<{ seq: number; state: string }>(
      'SELECT seq, state FROM aegis.workflow_checkpoints WHERE execution_id = $1 ORDER BY seq', [executionId])).rows;
    expect(await stored()).toEqual([{ seq: 1, state: 'running' }]);

    // Privilege messages, not guard messages: the column INSERT grant and the table UPDATE grant are absent, and privilege is checked first.
    const forgedInsert = await rawAttempt(operator, 'workflow_start', null,
      `INSERT INTO aegis.workflow_checkpoints (execution_id, tenant_id, seq, state, attempts) VALUES ($1, $2, 999, 'succeeded', 9)`,
      [executionId, north.tenantId]);
    expect(forgedInsert.code).toBe('42501');
    expect(forgedInsert.message).toMatch(/permission denied for table workflow_checkpoints/);
    const forgedUpdate = await rawAttempt(operator, 'workflow_start', null,
      "UPDATE aegis.workflow_checkpoints SET state = 'succeeded' WHERE execution_id = $1 AND seq = 1", [executionId]);
    expect(forgedUpdate.code).toBe('42501');
    expect(forgedUpdate.message).toMatch(/permission denied for table workflow_checkpoints/);
    expect(await stored()).toEqual([{ seq: 1, state: 'running' }]);

    // Catalogue positive control: the authority owner holds UPDATE on checkpoints and the runtime login does not, so the denial is privilege.
    // The column-level INSERT grant is checked directly, because has_table_privilege does not see column grants.
    const grants = await admin.query<{ owner_update: boolean; app_update: boolean; app_seq_insert: boolean }>(
      `SELECT has_table_privilege('aegis_authority_owner', 'aegis.workflow_checkpoints', 'UPDATE') AS owner_update,
              has_table_privilege('aegis_app', 'aegis.workflow_checkpoints', 'UPDATE') AS app_update,
              has_column_privilege('aegis_app', 'aegis.workflow_checkpoints', 'seq', 'INSERT') AS app_seq_insert`);
    expect(grants.rows[0]).toEqual({ owner_update: true, app_update: false, app_seq_insert: false });
  }, 30_000);
});

describe('B1.6 definer reachability and agent-event sequences (catalogue, explicit roles)', () => {
  it('the runtime login can execute exactly eleven reviewed definers (ten authority, one migration-readiness read), and no definer of the application schema', async () => {
    // Head catalogue: 25 SECURITY DEFINER functions exist in aegis and aegis_authority. This set is the subset the runtime login may call.
    // Any new grant, PUBLIC grant or new definer that the runtime login can call fails this exact comparison.
    const executable = (await admin.query<{ fn: string }>(
      `SELECT n.nspname || '.' || p.proname AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('aegis', 'aegis_authority', 'aegis_migrations') AND p.prosecdef AND has_function_privilege('aegis_app', p.oid, 'EXECUTE')
       ORDER BY 1`)).rows.map((row) => row.fn);
    // aegis_migrations.applied_versions (migration 014) is the readiness read of migration names; it is the one granted outside authority.
    expect(executable).toEqual([
      'aegis_authority.approval_consume', 'aegis_authority.approval_decide', 'aegis_authority.approval_request',
      'aegis_authority.bound_grant', 'aegis_authority.store_chunk_embedding', 'aegis_authority.take_rate_token',
      'aegis_authority.verify_assertion', 'aegis_authority.workflow_claim', 'aegis_authority.workflow_create_execution',
      'aegis_authority.workflow_recoverable', 'aegis_migrations.applied_versions',
    ]);
    // The internal liveness helper and the trigger functions are not runtime-executable.
    const internal = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'aegis_authority' AND p.proname IN ('approval_lease_live', 'embeddable_chunk', 'gateway_cancel_event')
         AND has_function_privilege('aegis_app', p.oid, 'EXECUTE')`);
    expect(internal.rows[0]!.n).toBe(0);
  });

  it('the runtime login holds no USAGE, SELECT or UPDATE on the three agent event sequences; the orchestrator login keeps USAGE (positive control)', async () => {
    const seqs = ['aegis.agent_execution_events_event_id_seq', 'aegis.agent_message_events_event_id_seq', 'aegis.agent_outbox_actions_action_id_seq'];
    const rows = (await admin.query<{ seq: string; app_usage: boolean; app_select: boolean; app_update: boolean; orch_usage: boolean }>(
      `SELECT s AS seq, has_sequence_privilege('aegis_app', s, 'USAGE') AS app_usage,
              has_sequence_privilege('aegis_app', s, 'SELECT') AS app_select,
              has_sequence_privilege('aegis_app', s, 'UPDATE') AS app_update,
              has_sequence_privilege('aegis_orchestrator', s, 'USAGE') AS orch_usage
       FROM unnest($1::text[]) AS s ORDER BY 1`, [seqs])).rows;
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatchObject({ app_usage: false, app_select: false, app_update: false, orch_usage: true });
  });
});

describe('B1.6 direct calls to the verifier and the grant function, and starter lease clearing (runtime login)', () => {
  it('verify_assertion: a valid assertion returns exactly its own tenant and purpose; garbage is refused with the assertion-refused message', async () => {
    const client = await app.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const token = await validToken(client, operator, north.tenantId, 'workflow_read');
      const verified = await client.query<{ purpose: string; tenant_id: string }>(
        'SELECT purpose, tenant_id FROM aegis_authority.verify_assertion($1)', [token]);
      expect(verified.rows).toEqual([{ purpose: 'workflow_read', tenant_id: north.tenantId }]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const garbage = await rawAttempt(operator, 'workflow_read', null, "SELECT purpose FROM aegis_authority.verify_assertion('not.a.token')");
    expect(garbage.code).toBe('42501');
    expect(garbage.message).toMatch(assertionRefused);
  });

  it('bound_grant: no assertion gives no grant; a valid assertion gives only its own purpose; a grant for another purpose is empty; an unknown purpose is refused', async () => {
    const client = await app.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const none = await client.query('SELECT tenant_id FROM aegis_authority.bound_grant($1)', ['workflow_read']);
      expect(none.rowCount).toBe(0);
      await presentAssertion(client, await validToken(client, operator, north.tenantId, 'workflow_read'));
      const own = await client.query<{ tenant_id: string; purpose: string }>('SELECT tenant_id, purpose FROM aegis_authority.bound_grant($1)', ['workflow_read']);
      expect(own.rows).toEqual([{ tenant_id: north.tenantId, purpose: 'workflow_read' }]);
      const other = await client.query('SELECT tenant_id FROM aegis_authority.bound_grant($1)', ['workflow_start']);
      expect(other.rowCount).toBe(0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const unknown = await rawAttempt(operator, 'workflow_read', null, "SELECT tenant_id FROM aegis_authority.bound_grant('no_such_purpose')");
    expect(unknown.code).toBe('42501');
    expect(unknown.message).toMatch(assertionRefused);
  });

  it('effective EXECUTE: the runtime login and the gateway login hold exactly the grants the migrations give them; PUBLIC holds neither', async () => {
    const grants = await admin.query<{ fn: string; app: boolean; gateway: boolean; pub: boolean }>(
      `SELECT f AS fn, has_function_privilege('aegis_app', f, 'EXECUTE') AS app,
              has_function_privilege('aegis_gateway', f, 'EXECUTE') AS gateway,
              has_function_privilege('public', f, 'EXECUTE') AS pub
         FROM unnest(ARRAY['aegis_authority.verify_assertion(text)', 'aegis_authority.bound_grant(text)']) AS f ORDER BY 1`);
    expect(grants.rows).toEqual([
      { fn: 'aegis_authority.bound_grant(text)', app: true, gateway: true, pub: false },
      { fn: 'aegis_authority.verify_assertion(text)', app: true, gateway: false, pub: false },
    ]);
  });

  it('starter lease clearing: a live lease cannot be cleared without the holder capability; after expiry the starter clears it, the old capability gets no authority, and a new claim succeeds', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const other = await provisionWorkflowMember(admin, north.tenantId, 'operator', 'b16-lease-other-member');
    const { executionId } = await store.createExecution(north.tenantId, `b16-lease-${randomUUID()}`, 3, 'b16-lease');
    const owner = `b16-lease-owner-${randomUUID()}`;
    const now = new Date();
    expect(await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 8000))).not.toBeNull();
    const token = store.leaseCapability(executionId, owner);
    expect(typeof token).toBe('string');
    const clearSql = 'UPDATE aegis.workflow_executions SET lease_owner = NULL, lease_expires_at = NULL WHERE execution_id = $1';

    // Live lease: the starter cannot clear it without presenting the holder capability.
    const live = await rawAttempt(operator, 'workflow_drive', null, clearSql, [executionId]);
    expect(live.code).toBe('42501');
    expect(live.message).toMatch(/workflow lease holder is not asserted/);
    // A different member cannot clear a lease: the update policy (wf_update_starter, migration 033) matches no row for a non-starter, so the
    // statement changes zero rows with no error. The guard's own starter check is a second layer that this path does not reach.
    const notStarter = await rawAttempt(other, 'workflow_drive', null, clearSql, [executionId]);
    expect(notStarter).toEqual({ rows: 0 });
    expect((await executionRow(executionId)).lease_owner).toBe(owner);

    // Expired lease: the starter's clear is accepted without a capability. This write must commit, because the stored-state check that follows
    // reads the row after it (rawAttempt always rolls back).
    await sleep(9000);
    const committing = await app.connect();
    try {
      await committing.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await presentAssertion(committing, await validToken(committing, operator, north.tenantId, 'workflow_drive'));
      const cleared = await committing.query(clearSql, [executionId]);
      expect(cleared.rowCount).toBe(1);
      await committing.query('COMMIT');
    } catch (error) {
      await committing.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      committing.release();
    }
    expect(await executionRow(executionId)).toMatchObject({ lease_owner: null, state: 'pending' });
    // The old capability has no authority after the clear. This refusal comes from the lease state, not from the token: the holder is no longer
    // valid, so the guard refuses the running transition whatever token is presented.
    const stale = await rawAttempt(operator, 'workflow_drive', token!,
      "UPDATE aegis.workflow_executions SET state = 'running', attempts = attempts + 1, version = version + 1 WHERE execution_id = $1", [executionId]);
    expect(stale.code).toBe('42501');
    expect(stale.message).toMatch(/workflow attempt requires a valid lease/);
    // A new claim by another owner succeeds through the capability path.
    const successor = `b16-lease-successor-${randomUUID()}`;
    expect(await store.claim(executionId, north.tenantId, successor, new Date(), new Date(Date.now() + 60_000))).not.toBeNull();
  }, 30_000);
});

describe('B1.6 non-state column guards (direct writes by the starter, runtime login, exact refusals and stored-state checks)', () => {
  const stored = async (executionId: string) => (await admin.query<{ state: string; next_attempt_at: Date | null; last_error_class: string | null }>(
    'SELECT state, next_attempt_at, last_error_class FROM aegis.workflow_executions WHERE execution_id = $1', [executionId])).rows[0]!;

  it('next_attempt_at and last_error_class: direct changes without a state transition are refused; the production retry transition writes both (positive control)', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId } = await store.createExecution(north.tenantId, `b16-cg-retry-${randomUUID()}`, 3, 'b16-column-guard');
    const owner = `b16-cg-retry-owner-${randomUUID()}`;
    const now = new Date();
    const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000));
    expect(claimed).not.toBeNull();
    const started = await startAttempt(store, executionId, owner, claimed!, now);

    // Positive control: the production failure path (running to retry_wait, holder presents its capability) writes the schedule and class.
    const retryAt = new Date(now.getTime() + 60 * 60 * 1000);
    await store.transition({ executionId, tenantId: north.tenantId, owner, expectedVersion: started.version, state: 'retry_wait',
      attempts: started.attempts, nextAttemptAt: retryAt, lastErrorClass: 'retryable', keepLease: false,
      leaseExpiresAt: new Date(now.getTime() + 5 * 60 * 1000), now });
    const before = await stored(executionId);
    expect(before.state).toBe('retry_wait');
    expect(before.last_error_class).toBe('retryable');
    expect(before.next_attempt_at?.getTime()).toBe(retryAt.getTime());

    // Same-statement control: the same UPDATE shape with an unchanged value is allowed, so the refusal below concerns the change itself.
    const unchanged = await rawAttempt(operator, 'workflow_drive', null,
      'UPDATE aegis.workflow_executions SET next_attempt_at = next_attempt_at WHERE execution_id = $1 AND tenant_id = $2', [executionId, north.tenantId]);
    expect(unchanged).toEqual({ rows: 1 });

    // Attack 1: move the retry schedule directly. State is unchanged, so the guard's schedule rule applies.
    const schedule = await rawAttempt(operator, 'workflow_drive', null,
      "UPDATE aegis.workflow_executions SET next_attempt_at = now() - interval '1 hour' WHERE execution_id = $1 AND tenant_id = $2", [executionId, north.tenantId]);
    expect(schedule.code).toBe('42501');
    expect(schedule.message).toMatch(/^retry schedule changes only with a state transition$/);
    expect((await stored(executionId)).next_attempt_at?.getTime()).toBe(retryAt.getTime());

    // Attack 2: rewrite the error classification directly. The schedule is unchanged, so the classification rule is the one reached.
    const classification = await rawAttempt(operator, 'workflow_drive', null,
      "UPDATE aegis.workflow_executions SET last_error_class = 'forged' WHERE execution_id = $1 AND tenant_id = $2", [executionId, north.tenantId]);
    expect(classification.code).toBe('42501');
    expect(classification.message).toMatch(/^error classification changes only with a state transition$/);
    const after = await stored(executionId);
    expect(after.last_error_class).toBe('retryable');
    expect(after.next_attempt_at?.getTime()).toBe(retryAt.getTime());
    expect(after.state).toBe('retry_wait');
  }, 30_000);

  it('cancel_requested and cancel_reason: a recorded request cannot be cleared or its reason rewritten directly; the production request path records it (positive control)', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId } = await store.createExecution(north.tenantId, `b16-cg-cancel-${randomUUID()}`, 3, 'b16-column-guard');
    const owner = `b16-cg-cancel-owner-${randomUUID()}`;
    const now = new Date();
    const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000));
    expect(claimed).not.toBeNull();
    await startAttempt(store, executionId, owner, claimed!, now);

    // Positive control: the production request path records the flag, the requester (derived from the verified grant) and the reason.
    expect(await store.requestCancel(executionId, north.tenantId, new Date(), 'b16-cg-actor', 'b16 reason')).toBe('cancel_requested');
    expect(await executionRow(executionId)).toMatchObject({ state: 'running', cancel_requested: true, cancel_requested_by: operator.subject,
      cancel_reason: 'b16 reason' });

    // Attack 1: clear the recorded request. The flag may only go from false to true.
    const cleared = await rawAttempt(operator, 'workflow_drive', null,
      'UPDATE aegis.workflow_executions SET cancel_requested = false WHERE execution_id = $1 AND tenant_id = $2', [executionId, north.tenantId]);
    expect(cleared.code).toBe('42501');
    expect(cleared.message).toMatch(/^cancellation flag changes only from false to true$/);

    // Attack 2: rewrite the recorded reason. It is recorded once.
    const rewritten = await rawAttempt(operator, 'workflow_drive', null,
      "UPDATE aegis.workflow_executions SET cancel_reason = 'forged reason' WHERE execution_id = $1 AND tenant_id = $2", [executionId, north.tenantId]);
    expect(rewritten.code).toBe('42501');
    expect(rewritten.message).toMatch(/^cancellation reason is immutable$/);

    expect(await executionRow(executionId)).toMatchObject({ state: 'running', cancel_requested: true, cancel_requested_by: operator.subject,
      cancel_reason: 'b16 reason' });
  }, 30_000);
});

describe('B1.6 wrong capability on a live lease (runtime login, genuine-capability control, exact refusal)', () => {
  it('a presented token that is not the live capability is refused by the digest check; the same statement with the genuine capability passes (positive control)', async () => {
    const store = createDurableStore(authorisedRunner(app, operator));
    const { executionId } = await store.createExecution(north.tenantId, `b16-live-token-${randomUUID()}`, 3, 'b16-live-token');
    const owner = `b16-live-token-owner-${randomUUID()}`;
    const now = new Date();
    const claimed = await store.claim(executionId, north.tenantId, owner, now, new Date(now.getTime() + 5 * 60 * 1000));
    expect(claimed).not.toBeNull();
    const genuine = store.leaseCapability(executionId, owner);
    expect(typeof genuine).toBe('string');
    // The same statement in both cases: a pending claim starts an attempt, which needs the holder's capability.
    const sql = "UPDATE aegis.workflow_executions SET state = 'running', attempts = attempts + 1, version = version + 1 WHERE execution_id = $1 AND tenant_id = $2";
    const params = [executionId, north.tenantId];

    // Attack: the lease is live and held by this owner, but the presented token is not its capability.
    const forged = await rawAttempt(operator, 'workflow_drive', randomBytes(32).toString('base64'), sql, params);
    expect(forged.code).toBe('42501');
    expect(forged.message).toMatch(/^workflow lease holder is not asserted$/);

    // Positive control: the genuine capability, same statement, passes the holder check and changes the row (rolled back by the probe).
    expect(await rawAttempt(operator, 'workflow_drive', genuine!, sql, params)).toEqual({ rows: 1 });

    expect(await executionRow(executionId)).toMatchObject({ state: 'pending', attempts: claimed!.attempts, lease_owner: owner });
  }, 30_000);
});
