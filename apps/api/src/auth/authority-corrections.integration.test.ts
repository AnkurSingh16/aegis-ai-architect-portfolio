import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { resolveFixture } from '../storage/config.js';
import { createDatabasePool, withSignedFixtureTransaction, FIXTURE_ISSUER, FIXTURE_SUBJECT } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { roleUrl } from '../orchestration/messaging/testing/support.js';
import { principalDigest, INVESTIGATION_LIMITS, INVESTIGATION_SCOPES, requestCancellation, submitInvestigation, type Principal } from '../investigation/gateway.js';
import { applicationSigner, boundRunner, bindAuthority, boundRole, fixtureSigner, withBoundTransaction, type VerifiedIdentity } from './authority-session.js';
import { APP_KEY_ID, assertionForTest, provisionFixtureAuthority } from './authority-test-provisioning.js';
import { AuthorizationError } from './token.js';
import { createCaseReview } from '../storage/queries.js';
import { CaseReviewConflictError } from '../storage/models.js';

// B1.4 remediation acceptance on real PostgreSQL (migration 029). Each prohibited operation is isolated: it is attempted in a savepoint, with
// the rest of the authority valid, and a legitimate control in the same transaction shows that only the prohibited part is refused.
// Runtime logins only (aegis_app and aegis_gateway). Synthetic fixtures only.

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
const password = process.env.DATABASE_APP_PASSWORD;
const ingestionPassword = process.env.DATABASE_INGEST_PASSWORD;
if (!adminUrl || !runtimeUrl || !password || !ingestionPassword) throw new Error('Set isolated PostgreSQL test URLs and role passwords for real PostgreSQL tests.');

const north = resolveFixture('north');
const south = resolveFixture('south');
const issuer = 'https://authority-corrections.synthetic.example/';
const suffix = randomUUID();
const reader = `corr|reader-${suffix}`;
const otherReader = `corr|other-${suffix}`;
const operator = `corr|operator-${suffix}`;
const otherOperator = `corr|operator2-${suffix}`;
const pipeIssuer = 'https://pipe|issuer.synthetic.example/';
const admin = new Pool({ connectionString: adminUrl, max: 2 });
const app = createDatabasePool(runtimeUrl, 4);
const gateway = createDatabasePool(roleUrl('gateway'), 2);
let northChunk = '';
let southChunk = '';

const identity = (subject: string, scopes = ['read:cases', 'write:cases'], expiresAt = 4102444800, who = issuer): VerifiedIdentity =>
  ({ issuer: who, subject, scopes: new Set(scopes), expiresAt });
const code = (error: unknown) => (error as { code?: string }).code;

/** Runs one statement in a savepoint and returns the SQLSTATE if refused, or 'accepted'. The transaction stays usable. */
async function probe(client: PoolClient, sql: string, values: unknown[] = []): Promise<string> {
  await client.query('SAVEPOINT probe');
  try {
    await client.query(sql, values);
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT probe');
    await client.query('RELEASE SAVEPOINT probe');
    return code(error) ?? 'error';
  }
  await client.query('RELEASE SAVEPOINT probe');
  return 'accepted';
}

/** A valid investigation execution row for the gateway login, with optional overrides. Every column the contract fixes is set here. */
function executionValues(tenant: string, principalRef: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant_id: tenant, idempotency_key: randomUUID(), principal_ref: principalRef, principal_scopes: [...INVESTIGATION_SCOPES],
    root_agent: 'orchestrator', max_depth: INVESTIGATION_LIMITS.maxDepth, max_delegations: INVESTIGATION_LIMITS.maxDelegations,
    max_steps: INVESTIGATION_LIMITS.maxSteps, grant_ttl_seconds: INVESTIGATION_LIMITS.grantTtlSeconds, max_attempts: INVESTIGATION_LIMITS.maxAttempts,
    ...overrides,
  };
}
function executionInsert(values: Record<string, unknown>): { sql: string; params: unknown[] } {
  const cols = Object.keys(values);
  return { sql: `INSERT INTO aegis.agent_executions (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING execution_id`,
    params: Object.values(values) };
}

/** Inserts one synthetic case through the operator's signed case-write authority. */
async function insertCase(tenantId: string, syntheticCaseId: string): Promise<string> {
  return withBoundTransaction(app, identity(operator), tenantId, 'case_write', async (client) =>
    (await client.query<{ id: string }>('INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2) RETURNING id',
      [tenantId, syntheticCaseId])).rows[0].id);
}

beforeAll(async () => {
  await migrateDatabase(adminUrl, password, ingestionPassword);
  await provisionFixtureAuthority(adminUrl, [north.tenantId, south.tenantId]);
  await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES
    ($1, $2, $3, 'reader'), ($1, $4, $3, 'reader'), ($1, $5, $3, 'operator'), ($6, $2, $3, 'reader'), ($1, $7, $3, 'operator')`,
  [issuer, reader, north.tenantId, otherReader, operator, pipeIssuer, otherOperator]);
  // One document and one chunk per synthetic tenant, seeded by the administrator as synthetic fixture data for the embedding checks.
  for (const tenant of [north.tenantId, south.tenantId]) {
    const document = (await admin.query<{ id: string }>(`INSERT INTO aegis.documents (tenant_id, source_identity, version, source_owner,
        ingestion_source, ingestion_revision, content_sha256)
      VALUES ($1, $2, 1, 'synthetic-owner', 'source-controlled-synthetic-catalog', 'synthetic-rev-1', repeat('a', 64))
      RETURNING id`, [tenant, `SYNTHETIC-CORR-${suffix.replace(/-/g, '').toUpperCase()}`])).rows[0].id;
    const content = `synthetic corrections chunk for ${tenant}`;
    const chunk = (await admin.query<{ id: string }>(`INSERT INTO aegis.document_chunks (tenant_id, document_id, document_version, source_identity,
        position, content, content_sha256)
      VALUES ($1, $2, 1, $4, 0, $3, encode(sha256(convert_to($3, 'UTF8')), 'hex')) RETURNING id`, [tenant, document, content, `SYNTHETIC-CORR-${suffix.replace(/-/g, '').toUpperCase()}`])).rows[0].id;
    if (tenant === north.tenantId) northChunk = chunk; else southChunk = chunk;
  }
  if (!northChunk || !southChunk) throw new Error('synthetic chunk seeding produced no chunk');
});

afterAll(async () => {
  try {
    await admin.query('DELETE FROM aegis.memberships WHERE subject = ANY($1)', [[reader, otherReader, operator]]);
  } finally { await Promise.all([app.end(), gateway.end(), admin.end()]); }
});

describe('S1 gateway execution creation: the database enforces the investigation contract (gateway login, verified assertion)', () => {
  it('a valid investigation_create execution is accepted (positive control)', async () => {
    const ref = principalDigest(issuer, reader);
    const id = await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_create', async (client) => {
      const values = executionValues(north.tenantId, ref);
      const { sql, params } = executionInsert(values);
      return (await client.query<{ execution_id: string }>(sql, params)).rows[0].execution_id;
    });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([
    ['status', { status: 'running' }], ['version', { version: 1 }], ['fencing_token', { fencing_token: 1 }],
    ['steps_taken', { steps_taken: 1 }], ['delegations_issued', { delegations_issued: 1 }], ['attempts', { attempts: 1 }],
    ['cancel_requested', { cancel_requested: true }], ['cancel_reason', { cancel_reason: 'user_request' }],
    ['lease', { lease_agent_id: 'orchestrator', lease_instance: 'i-1', lease_expires_at: new Date(Date.now() + 60_000) }],
    ['principal_scopes', { principal_scopes: ['case:write'] }], ['max_steps', { max_steps: 400 }], ['grant_ttl_seconds', { grant_ttl_seconds: 3600 }],
    ['max_attempts', { max_attempts: 9 }], ['max_depth', { max_depth: 3 }],
  ])('refuses an execution whose %s departs from the contract, and the control in the same transaction is accepted', async (_name, change) => {
    const ref = principalDigest(issuer, reader);
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_create', async (client) => {
      const bad = executionInsert(executionValues(north.tenantId, ref, change));
      expect(await probe(client, bad.sql, bad.params)).toBe('42501');
      const good = executionInsert(executionValues(north.tenantId, ref));
      expect(await probe(client, good.sql, good.params)).toBe('accepted');
    });
  });

  it('refuses an execution owned by another principal in the same tenant, even with a valid contract', async () => {
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_create', async (client) => {
      const foreign = executionInsert(executionValues(north.tenantId, principalDigest(issuer, otherReader)));
      expect(await probe(client, foreign.sql, foreign.params)).toBe('42501');
    });
  });
});

describe('S2 gateway events are written by the database on the actual state transition (migration 030)', () => {
  const eventCount = async (executionId: string, type: string) => (await admin.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM aegis.agent_execution_events WHERE execution_id = $1 AND event_type = $2', [executionId, type])).rows[0].n;

  it('the gateway cannot write any execution event directly, under any purpose; only the real creation event exists', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    for (const purpose of ['investigation_read', 'investigation_create', 'investigation_cancel'] as const) {
      await withBoundTransaction(gateway, identity(reader), north.tenantId, purpose, async (client) => {
        expect(await probe(client, `INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, fencing_token)
          VALUES ($1, $2, 'execution_created', 'accepted', NULL, 0)`, [north.tenantId, created.executionId])).toBe('42501');
        expect(await probe(client, `INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, actor_instance)
          VALUES ($1, $2, 'cancel_requested', 'accepted', 'requested', $3)`, [north.tenantId, created.executionId, principalDigest(issuer, reader)])).toBe('42501');
      });
    }
    expect(await eventCount(created.executionId, 'execution_created')).toBe(1);
    expect(await eventCount(created.executionId, 'cancel_requested')).toBe(0);
  });

  it('actual creation records exactly one creation event; an idempotent resubmission creates no duplicate', async () => {
    const key = randomUUID();
    const first = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: key, question: 'synthetic question' });
    const again = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: key, question: 'synthetic question' });
    expect(again.created).toBe(false);
    expect(await eventCount(first.executionId, 'execution_created')).toBe(1);
  });

  it('actual cancellation records exactly one cancel_requested event with the verified actor; a repeated cancellation creates none', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    const first = await requestCancellation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, executionId: created.executionId, reason: 'user_request' });
    expect(first).toEqual({ accepted: true, state: 'cancel_requested' });
    const again = await requestCancellation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, executionId: created.executionId, reason: 'user_request' });
    expect(again.accepted).toBe(true);
    expect(await eventCount(created.executionId, 'cancel_requested')).toBe(1);
    const actor = (await admin.query<{ actor_instance: string; actor_agent: string | null }>(
      `SELECT actor_instance, actor_agent FROM aegis.agent_execution_events WHERE execution_id = $1 AND event_type = 'cancel_requested'`,
      [created.executionId])).rows[0];
    expect(actor).toEqual({ actor_instance: principalDigest(issuer, reader), actor_agent: null });
  });

  it('a terminal execution cannot be cancelled through the gateway: the update matches nothing and no event is written', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    await admin.query(`UPDATE aegis.agent_executions SET status = 'failed', workflow_stage = 'failed' WHERE execution_id = $1`, [created.executionId])
      .catch(async () => admin.query(`UPDATE aegis.agent_executions SET status = 'failed' WHERE execution_id = $1`, [created.executionId]));
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_cancel', async (client) => {
      const res = await client.query(`UPDATE aegis.agent_executions SET cancel_requested = true, cancel_reason = 'user_request'
        WHERE execution_id = $1 AND tenant_id = $2 AND NOT cancel_requested`,
      [created.executionId, north.tenantId]);
      expect(res.rowCount).toBe(0);
    });
    expect(await eventCount(created.executionId, 'cancel_requested')).toBe(0);
    expect((await admin.query<{ cancel_requested: boolean }>('SELECT cancel_requested FROM aegis.agent_executions WHERE execution_id = $1',
      [created.executionId])).rows[0].cancel_requested).toBe(false);
  });

  it('metadata-only UPDATEs by the gateway are denied before and after cancellation, and the stored state never changes', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    const id = created.executionId;
    const snapshot = async () => (await admin.query<{ cancel_requested: boolean; cancel_reason: string | null; version: number; updated_at: string; status: string }>(
      `SELECT cancel_requested, cancel_reason, version, updated_at::text AS updated_at, status FROM aegis.agent_executions WHERE execution_id = $1`, [id])).rows[0];
    const events = async () => (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM aegis.agent_execution_events WHERE execution_id = $1 AND event_type = 'cancel_requested'`, [id])).rows[0].n;
    const start = await snapshot();
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_cancel', async (client) => {
      // Before cancellation: version-only, timestamp-only and combined metadata updates are denied (column privilege removed).
      expect(await probe(client, 'UPDATE aegis.agent_executions SET version = version + 1 WHERE execution_id = $1', [id])).toBe('42501');
      expect(await probe(client, 'UPDATE aegis.agent_executions SET updated_at = clock_timestamp() WHERE execution_id = $1', [id])).toBe('42501');
      expect(await probe(client, "UPDATE aegis.agent_executions SET cancel_reason = 'user_request' WHERE execution_id = $1", [id])).toBe('42501');
      // The reason is validated on the first transition: an invalid reason on an otherwise eligible transition is denied.
      expect(await probe(client, "UPDATE aegis.agent_executions SET cancel_requested = true, cancel_reason = 'Not A Reason' WHERE execution_id = $1", [id])).toBe('42501');
      // Legitimate first cancellation (positive control, through the gateway's own statement shape).
      const first = await client.query(`UPDATE aegis.agent_executions SET cancel_requested = true, cancel_reason = 'user_request'
        WHERE execution_id = $1 AND tenant_id = $2 AND principal_ref = $3 AND NOT cancel_requested AND status NOT IN ('succeeded', 'failed', 'cancelled')`,
      [id, north.tenantId, principalDigest(issuer, reader)]);
      expect(first.rowCount).toBe(1);
    });
    const afterFirst = await snapshot();
    expect(afterFirst.cancel_requested).toBe(true);
    expect(afterFirst.version).toBe(start.version + 1);
    expect(afterFirst.updated_at).not.toBe(start.updated_at);
    expect(await events()).toBe(1);
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_cancel', async (client) => {
      // After cancellation: version-only, reason-only, timestamp-only, combined, and flag reset are each denied.
      expect(await probe(client, 'UPDATE aegis.agent_executions SET version = version + 1 WHERE execution_id = $1', [id])).toBe('42501');
      expect(await probe(client, "UPDATE aegis.agent_executions SET cancel_reason = 'other_reason' WHERE execution_id = $1", [id])).toBe('42501');
      expect(await probe(client, 'UPDATE aegis.agent_executions SET updated_at = clock_timestamp() WHERE execution_id = $1', [id])).toBe('42501');
      expect(await probe(client, "UPDATE aegis.agent_executions SET cancel_reason = 'other_reason', version = version + 1, updated_at = clock_timestamp() WHERE execution_id = $1", [id])).toBe('42501');
      expect(await probe(client, 'UPDATE aegis.agent_executions SET cancel_requested = false WHERE execution_id = $1', [id])).toBe('42501');
      // Terminal-state mutation: the statement matches nothing for a terminal execution, and a status write is not granted.
      expect(await probe(client, "UPDATE aegis.agent_executions SET status = 'failed' WHERE execution_id = $1", [id])).toBe('42501');
    });
    // Repeated API cancellation is idempotent: no second event and no version change.
    await requestCancellation(boundRunner(gateway, identity(reader)), identity(reader), { tenantId: north.tenantId, executionId: id, reason: 'user_request' });
    const end = await snapshot();
    expect(end).toEqual(afterFirst);
    expect(await events()).toBe(1);
  });

  it('a terminal execution, another principal and another tenant cannot perform the transition; the state is unchanged', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    const id = created.executionId;
    const before = (await admin.query('SELECT cancel_requested, version, updated_at::text AS u, status FROM aegis.agent_executions WHERE execution_id = $1', [id])).rows[0];
    await withBoundTransaction(gateway, identity(otherReader), north.tenantId, 'investigation_cancel', async (client) => {
      expect((await client.query(`UPDATE aegis.agent_executions SET cancel_requested = true, cancel_reason = 'user_request' WHERE execution_id = $1`, [id])).rowCount).toBe(0);
    });
    await withBoundTransaction(gateway, identity(reader), south.tenantId, 'investigation_cancel', async (client) => {
      expect((await client.query(`UPDATE aegis.agent_executions SET cancel_requested = true, cancel_reason = 'user_request' WHERE execution_id = $1`, [id])).rowCount).toBe(0);
    });
    expect((await admin.query('SELECT cancel_requested, version, updated_at::text AS u, status FROM aegis.agent_executions WHERE execution_id = $1', [id])).rows[0]).toEqual(before);
    await admin.query(`UPDATE aegis.agent_executions SET status = 'failed' WHERE execution_id = $1`, [id]);
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_cancel', async (client) => {
      expect((await client.query(`UPDATE aegis.agent_executions SET cancel_requested = true, cancel_reason = 'user_request' WHERE execution_id = $1`, [id])).rowCount).toBe(0);
    });
    expect((await admin.query<{ cancel_requested: boolean }>('SELECT cancel_requested FROM aegis.agent_executions WHERE execution_id = $1', [id])).rows[0].cancel_requested).toBe(false);
  });

  it('another principal cannot cancel or write an event for this execution, and nothing changes', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    await withBoundTransaction(gateway, identity(otherReader), north.tenantId, 'investigation_cancel', async (client) => {
      const res = await client.query(`UPDATE aegis.agent_executions SET cancel_requested = true, cancel_reason = 'user_request'
        WHERE execution_id = $1 AND tenant_id = $2`, [created.executionId, north.tenantId]);
      expect(res.rowCount).toBe(0);
    });
    expect(await eventCount(created.executionId, 'cancel_requested')).toBe(0);
  });
});

describe('S5 investigation requests attach only to the verified principal\'s own execution', () => {
  it('a same-tenant other principal cannot attach a request to another principal\'s execution, and the owner can', async () => {
    const owned = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    const attach = (ref: string) => [
      `INSERT INTO aegis.investigation_requests (execution_id, tenant_id, question, question_digest, principal_ref)
       VALUES ($1, $2, 'forged', repeat('b', 64), $3)`, [owned.executionId, north.tenantId, ref]] as const;
    await withBoundTransaction(gateway, identity(otherReader), north.tenantId, 'investigation_create', async (client) => {
      const [sql, params] = attach(principalDigest(issuer, otherReader));
      expect(await probe(client, sql, [...params])).toBe('42501');
    });
    // The owner's own execution (created without a request) accepts its request: the positive control.
    const own = await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_create', async (client) => {
      const ins = executionInsert(executionValues(north.tenantId, principalDigest(issuer, reader)));
      return (await client.query<{ execution_id: string }>(ins.sql, ins.params)).rows[0].execution_id;
    });
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_create', async (client) => {
      const [sql, params] = attach(principalDigest(issuer, reader));
      expect(await probe(client, sql, [own, ...params.slice(1)])).toBe('accepted');
    });
  });
});

describe('S4 fixture authority: explicit key, identity, tenant and purpose grants; no authenticated attribution', () => {
  it('the CI fixture key is accepted for its granted NORTH and SOUTH case purposes (positive), and refused for an unassigned identity', async () => {
    const unassigned = 'synthetic-fixture|unassigned';
    await admin.query(`INSERT INTO aegis_authority.fixture_principals (issuer, subject, tenant_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [FIXTURE_ISSUER, unassigned, north.tenantId]);
    await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'operator') ON CONFLICT DO NOTHING`,
      [FIXTURE_ISSUER, unassigned, north.tenantId]);
    try {
      const fixtureKeyRole = async (who: VerifiedIdentity, tenant: string) => {
        const client = await app.connect();
        try {
          await client.query('BEGIN');
          await bindAuthority(client, { identity: who, tenantId: tenant, purpose: 'case_read', signer: fixtureSigner() });
          const role = await boundRole(client, 'case_read');
          await client.query('COMMIT');
          return role;
        } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
      };
      const fixtureWho = { issuer: FIXTURE_ISSUER, subject: FIXTURE_SUBJECT, scopes: new Set(['read:cases']), expiresAt: 4102444800 };
      expect(await fixtureKeyRole(fixtureWho, north.tenantId)).toBe('operator');
      expect(await fixtureKeyRole(fixtureWho, south.tenantId)).toBe('operator');
      await expect(fixtureKeyRole({ ...fixtureWho, subject: unassigned }, north.tenantId)).rejects.toMatchObject({ code: '42501' });
    } finally {
      await admin.query(`DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = $2`, [FIXTURE_ISSUER, unassigned]);
      await admin.query(`DELETE FROM aegis_authority.fixture_principals WHERE issuer = $1 AND subject = $2`, [FIXTURE_ISSUER, unassigned]);
    }
  });

  it('a fixture case_write cannot record an authenticated case review; an operator still can (positive control)', async () => {
    const caseId = await withSignedFixtureTransaction(app, north, 'case_write', async (client) =>
      (await client.query<{ id: string }>(`INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, 'SYNTHETIC-LOGIN-001') RETURNING id`,
        [north.tenantId])).rows[0].id);
    await expect(withSignedFixtureTransaction(app, north, 'case_write', async (client) => {
      await client.query(`INSERT INTO aegis.case_reviews (tenant_id, case_id, decision, idempotency_key) VALUES ($1, $2, 'approve', $3)`,
        [north.tenantId, caseId, randomUUID()]);
    })).rejects.toMatchObject({ code: '42501' });
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', async (client) => {
      await client.query(`INSERT INTO aegis.case_reviews (tenant_id, case_id, decision, idempotency_key) VALUES ($1, $2, 'approve', $3)`,
        [north.tenantId, caseId, randomUUID()]);
    });
    const attributed = (await admin.query<{ actor_subject: string }>('SELECT actor_subject FROM aegis.case_reviews WHERE case_id = $1', [caseId])).rows;
    expect(attributed).toEqual([{ actor_subject: operator }]);
  });
});

describe('S6 attribution, principal reference and token scope', () => {
  it('a review whose tenant differs from the verified grant is refused and nothing is written', async () => {
    const caseId = await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', async (client) =>
      (await client.query<{ id: string }>(`INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, 'SYNTHETIC-LOGIN-001') RETURNING id`,
        [north.tenantId])).rows[0].id);
    const before = (await admin.query('SELECT count(*)::int AS n FROM aegis.case_reviews WHERE case_id = $1', [caseId])).rows[0].n;
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', async (client) => {
      expect(await probe(client, `INSERT INTO aegis.case_reviews (tenant_id, case_id, decision, idempotency_key) VALUES ($1, $2, 'approve', $3)`,
        [south.tenantId, caseId, randomUUID()])).toBe('42501');
    });
    expect((await admin.query('SELECT count(*)::int AS n FROM aegis.case_reviews WHERE case_id = $1', [caseId])).rows[0].n).toBe(before);
  });

  it('an issuer containing the principal-reference separator is refused; a normal issuer in the same tenant is granted (control)', async () => {
    await withBoundTransaction(app, identity(reader), north.tenantId, 'case_read', async (client) => {
      expect(await boundRole(client, 'case_read')).toBe('reader');
    });
    await withBoundTransaction(app, identity(reader, ['read:cases'], 4102444800, pipeIssuer), north.tenantId, 'case_read', async (client) => {
      expect(await boundRole(client, 'case_read')).toBeUndefined();
    });
  });

  it('a write-only token can write a case and read back the row it wrote (INSERT ... RETURNING), and cannot use a read purpose', async () => {
    const writeOnly = identity(operator, ['write:cases']);
    const id = await withBoundTransaction(app, writeOnly, north.tenantId, 'case_write', async (client) =>
      (await client.query<{ id: string }>(`INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, 'SYNTHETIC-LOGIN-001') RETURNING id`,
        [north.tenantId])).rows[0].id);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await expect(withBoundTransaction(app, writeOnly, north.tenantId, 'case_read', async () => 'unexpected')).rejects.toBeInstanceOf(AuthorizationError);
  });

  it('historical supported principals keep their reference: an Auth0-style subject containing a separator is unchanged and still owned', async () => {
    const historicalIssuer = 'https://tenant.auth0.example/';
    const historicalSubject = 'auth0|64f1c2d3e4b5a6978f012345';
    const dbRef = (await admin.query<{ ref: string }>(`SELECT encode(aegis_crypto.digest(convert_to($1, 'UTF8'), 'sha256'), 'hex') AS ref`,
      [`principal-v1|${historicalIssuer}|${historicalSubject}`])).rows[0].ref;
    expect(principalDigest(historicalIssuer, historicalSubject)).toBe(dbRef);
  });

  it('the principal reference is the digest of the verified issuer and subject, and the database and gateway agree', async () => {
    const dbRef = (await admin.query<{ ref: string }>(`SELECT encode(aegis_crypto.digest(convert_to($1, 'UTF8'), 'sha256'), 'hex') AS ref`,
      [`principal-v1|${issuer}|${reader}`])).rows[0].ref;
    expect(dbRef).toBe(principalDigest(issuer, reader));
  });
});

describe('least privilege: fixture and write-only authority reach only their intended capabilities', () => {
  it('a valid fixture case assertion reads its synthetic cases but no authenticated case review, document, chunk or embedding', async () => {
    const caseId = await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', async (client) =>
      (await client.query<{ id: string }>(`INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, 'SYNTHETIC-LOGIN-001') RETURNING id`,
        [north.tenantId])).rows[0].id);
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', async (client) => {
      await client.query(`INSERT INTO aegis.case_reviews (tenant_id, case_id, decision, idempotency_key) VALUES ($1, $2, 'approve', $3)`,
        [north.tenantId, caseId, randomUUID()]);
    });
    await withSignedFixtureTransaction(app, north, 'case_read', async (client) => {
      expect((await client.query('SELECT id FROM aegis.support_cases WHERE id = $1', [caseId])).rowCount).toBe(1);
      expect((await client.query('SELECT review_id FROM aegis.case_reviews')).rowCount).toBe(0);
      expect((await client.query('SELECT id FROM aegis.documents')).rowCount).toBe(0);
      expect((await client.query('SELECT id FROM aegis.document_chunks')).rowCount).toBe(0);
      expect((await client.query('SELECT chunk_id FROM aegis.chunk_embeddings')).rowCount).toBe(0);
    });
    // Positive control: the same records are visible to an authenticated operator in the same tenant.
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_read', async (client) => {
      expect((await client.query('SELECT review_id FROM aegis.case_reviews')).rowCount).toBeGreaterThanOrEqual(1);
      expect((await client.query('SELECT id FROM aegis.document_chunks')).rowCount).toBeGreaterThanOrEqual(1);
    });
  });

  it('a write-only assertion writes and reads back its own case, reads no document or chunk, and sees only its own reviews', async () => {
    const writeOnly = identity(operator, ['write:cases']);
    const id = await withBoundTransaction(app, writeOnly, north.tenantId, 'case_write', async (client) => {
      const inserted = (await client.query<{ id: string }>(`INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, 'SYNTHETIC-LOGIN-001')
        RETURNING id`, [north.tenantId])).rows[0].id;
      expect((await client.query('SELECT id FROM aegis.document_chunks')).rowCount).toBe(0);
      // Migration 031 (review_own_read): the write-scoped operator sees only the reviews it authored. The expected count is the administrator's
      // count of that operator's reviews in this tenant, so other operators' reviews are proven excluded.
      const visible = (await client.query<{ actor_subject: string }>('SELECT actor_subject FROM aegis.case_reviews')).rows;
      const owned = (await admin.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM aegis.case_reviews WHERE tenant_id=$1 AND actor_issuer=$2 AND actor_subject=$3',
        [north.tenantId, issuer, operator])).rows[0].n;
      expect(visible.every((row) => row.actor_subject === operator)).toBe(true);
      expect(visible.length).toBe(owned);
      return inserted;
    });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a purpose is established only through its own login: the signer fails closed, and the database refuses a misrouted token', async () => {
    await expect(withBoundTransaction(gateway, identity(reader), north.tenantId, 'case_read', async () => 'unexpected'))
      .rejects.toThrow('authority signer unavailable');
    await expect(withBoundTransaction(app, identity(reader), north.tenantId, 'investigation_create', async () => 'unexpected'))
      .rejects.toThrow('authority signer unavailable');
    for (const [pool, purpose] of [[gateway, 'case_read'], [app, 'investigation_create']] as const) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const token = await assertionForTest(client, { identity: identity(reader), tenantId: north.tenantId, purpose, signer: applicationSigner() });
        await client.query("SELECT set_config('aegis.assertion', $1, true)", [token]);
        await expect(boundRole(client, purpose)).rejects.toMatchObject({ code: '42501' });
      } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
    }
  });
});

describe('embedding authority: one narrow operation, the same conflict semantics, no record read (migration 031)', () => {
  const vector = `[${Array.from({ length: 768 }, () => 0.5).join(',')}]`;
  const store = (client: PoolClient, chunk: string, tenant: string, model = 'nomic-embed-text', digest = 'c'.repeat(64)) => client.query<{ stored: number }>(
    'SELECT aegis_authority.store_chunk_embedding($1::uuid, $2::uuid, $3, $4, $5) AS stored', [chunk, tenant, model, digest, vector]);
  const count = async (chunk: string) => (await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM aegis.chunk_embeddings WHERE chunk_id = $1',
    [chunk])).rows[0].n;

  it('an operator stores its own tenant chunk once; the duplicate is a no-op and changes nothing; the legitimate insert is the positive control', async () => {
    await withBoundTransaction(app, identity(operator), north.tenantId, 'embedding_write', async (client) => {
      expect((await store(client, northChunk, north.tenantId)).rows[0].stored).toBe(1);
      expect((await store(client, northChunk, north.tenantId)).rows[0].stored).toBe(0);
    });
    expect(await count(northChunk)).toBe(1);
  });

  it('a foreign-tenant chunk, a reader, a case-write assertion and direct INSERT are each refused, and the stored state is unchanged', async () => {
    const before = await count(southChunk);
    await withBoundTransaction(app, identity(operator), north.tenantId, 'embedding_write', async (client) => {
      expect(await probe(client, 'SELECT aegis_authority.store_chunk_embedding($1::uuid, $2::uuid, $3, $4, $5)',
        [southChunk, north.tenantId, 'nomic-embed-text', 'c'.repeat(64), vector])).toBe('42501');
    });
    await withBoundTransaction(app, identity(reader), north.tenantId, 'embedding_write', async (client) => {
      expect(await probe(client, 'SELECT aegis_authority.store_chunk_embedding($1::uuid, $2::uuid, $3, $4, $5)',
        [northChunk, north.tenantId, 'nomic-embed-text', 'c'.repeat(64), vector])).toBe('42501');
    });
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', async (client) => {
      expect(await probe(client, 'SELECT aegis_authority.store_chunk_embedding($1::uuid, $2::uuid, $3, $4, $5)',
        [northChunk, north.tenantId, 'nomic-embed-text', 'c'.repeat(64), vector])).toBe('42501');
    });
    await withBoundTransaction(app, identity(operator), north.tenantId, 'embedding_write', async (client) => {
      expect(await probe(client, `INSERT INTO aegis.chunk_embeddings (chunk_id, tenant_id, model, model_digest, embedding)
        VALUES ($1, $2, 'nomic-embed-text', $3, $4::public.vector)`, [southChunk, north.tenantId, 'c'.repeat(64), vector])).toBe('42501');
    });
    expect(await count(southChunk)).toBe(before);
  });

  it('the model, the digest and the dimensionality are still validated by the table constraints', async () => {
    await withBoundTransaction(app, identity(operator), north.tenantId, 'embedding_write', async (client) => {
      expect(await probe(client, 'SELECT aegis_authority.store_chunk_embedding($1::uuid, $2::uuid, $3, $4, $5)',
        [northChunk, north.tenantId, 'unapproved-model', 'c'.repeat(64), vector])).toBe('23514');
      expect(await probe(client, 'SELECT aegis_authority.store_chunk_embedding($1::uuid, $2::uuid, $3, $4, $5)',
        [northChunk, north.tenantId, 'nomic-embed-text', 'not-a-digest', vector])).toBe('23514');
    });
  });

  it('a missing assertion, a wrong purpose (case_read) and a fixture-signed embedding_write are each refused, and the stored state is unchanged', async () => {
    const before = await count(northChunk);
    const store = 'SELECT aegis_authority.store_chunk_embedding($1::uuid, $2::uuid, $3, $4, $5)';
    const values = [northChunk, north.tenantId, 'nomic-embed-text', 'c'.repeat(64), vector];
    // No aegis.assertion setting at all: the verified grant is empty, so the gate refuses.
    const bare = await app.connect();
    try {
      await bare.query('BEGIN');
      expect(await probe(bare, store, values)).toBe('42501');
    } finally { await bare.query('ROLLBACK').catch(() => undefined); bare.release(); }
    // A verified case_read assertion does not carry the embedding_write purpose.
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_read', async (client) => {
      expect(await probe(client, store, values)).toBe('42501');
    });
    // A fixture-signed embedding_write assertion: fixture keys are restricted to case purposes, so the database refuses it.
    const fixture = await app.connect();
    try {
      await fixture.query('BEGIN');
      const token = await assertionForTest(fixture, { identity: identity(operator), tenantId: north.tenantId, purpose: 'embedding_write', signer: fixtureSigner() });
      await fixture.query("SELECT set_config('aegis.assertion', $1, true)", [token]);
      expect(await probe(fixture, store, values)).toBe('42501');
    } finally { await fixture.query('ROLLBACK').catch(() => undefined); fixture.release(); }
    expect(await count(northChunk)).toBe(before);
  });

  it('an invalid vector dimensionality is refused by the database, and nothing is stored', async () => {
    const before = await count(northChunk);
    const shortVector = `[${Array.from({ length: 767 }, () => 0.5).join(',')}]`;
    await withBoundTransaction(app, identity(operator), north.tenantId, 'embedding_write', async (client) => {
      const state = await probe(client, 'SELECT aegis_authority.store_chunk_embedding($1::uuid, $2::uuid, $3, $4, $5)',
        [northChunk, north.tenantId, 'nomic-embed-text', 'c'.repeat(64), shortVector]);
      expect(state).toMatch(/^(22000|23514)$/);
    });
    expect(await count(northChunk)).toBe(before);
  });

  it('effective privileges: the application login may execute only the store operation, cannot execute the helper gate, and has no direct INSERT', async () => {
    const row = (await admin.query<{ store: boolean; gate: boolean; public_store: boolean; table_insert: boolean; column_insert: boolean }>(
      `SELECT has_function_privilege('aegis_app', 'aegis_authority.store_chunk_embedding(uuid,uuid,text,text,text)', 'EXECUTE') AS store,
              has_function_privilege('aegis_app', 'aegis_authority.embeddable_chunk(uuid,uuid)', 'EXECUTE') AS gate,
              has_function_privilege('public', 'aegis_authority.store_chunk_embedding(uuid,uuid,text,text,text)', 'EXECUTE') AS public_store,
              has_table_privilege('aegis_app', 'aegis.chunk_embeddings', 'INSERT') AS table_insert,
              has_any_column_privilege('aegis_app', 'aegis.chunk_embeddings', 'INSERT') AS column_insert`)).rows[0];
    expect(row).toEqual({ store: true, gate: false, public_store: false, table_insert: false, column_insert: false });
  });
});

describe('revocation and expiry: each boundary is tested on its own (no claim beyond the tested boundary)', () => {
  it('READ COMMITTED: a membership removed by another transaction is refused at the next statement of an open transaction', async () => {
    const subject = `corr|revocable-${suffix}`;
    await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader')`, [issuer, subject, north.tenantId]);
    try {
      await withBoundTransaction(app, identity(subject), north.tenantId, 'case_read', async (client) => {
        expect(await boundRole(client, 'case_read')).toBe('reader');
        await admin.query('DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = $2', [issuer, subject]);
        expect(await boundRole(client, 'case_read')).toBeUndefined();
      });
    } finally { await admin.query('DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = $2', [issuer, subject]); }
  });

  it('REPEATABLE READ: a membership removed after the transaction\'s snapshot is still seen by THAT transaction, and not by the next one', async () => {
    const subject = `corr|snapshot-${suffix}`;
    await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader')`, [issuer, subject, north.tenantId]);
    const client = await app.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await bindAuthority(client, { identity: identity(subject), tenantId: north.tenantId, purpose: 'case_read', signer: applicationSigner() });
      await client.query('SELECT 1 FROM aegis.support_cases LIMIT 1');
      await admin.query('DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = $2', [issuer, subject]);
      expect(await boundRole(client, 'case_read')).toBe('reader');
      await client.query('COMMIT');
      await withBoundTransaction(app, identity(subject), north.tenantId, 'case_read', async (next) => {
        expect(await boundRole(next, 'case_read')).toBeUndefined();
      });
    } finally { client.release(); await admin.query('DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = $2', [issuer, subject]); }
  });

  it('key revocation (not_after in the past) is refused at the next statement of an open READ COMMITTED transaction, and restored afterwards', async () => {
    const kid = APP_KEY_ID;
    await withBoundTransaction(app, identity(reader), north.tenantId, 'case_read', async (client) => {
      expect(await boundRole(client, 'case_read')).toBe('reader');
      await admin.query(`UPDATE aegis_authority.keys SET not_after = clock_timestamp() - interval '1 second' WHERE key_id = $1`, [kid]);
      try {
        await expect(boundRole(client, 'case_read')).rejects.toMatchObject({ code: '42501' });
      } finally {
        await admin.query(`UPDATE aegis_authority.keys SET not_after = NULL WHERE key_id = $1`, [kid]);
      }
    });
    await withBoundTransaction(app, identity(reader), north.tenantId, 'case_read', async (client) => {
      expect(await boundRole(client, 'case_read')).toBe('reader');
    });
  });

  it('assertion expiry is measured by database time: after the assertion\'s own lifetime passes, the next statement is refused', async () => {
    const short = identity(reader, ['read:cases'], Math.floor(Date.now() / 1000) + 4);
    await withBoundTransaction(app, short, north.tenantId, 'case_read', async (client) => {
      expect(await boundRole(client, 'case_read')).toBe('reader');
      await client.query("SET LOCAL statement_timeout = '60s'");
      await client.query('SELECT pg_sleep(6)');
      await expect(boundRole(client, 'case_read')).rejects.toMatchObject({ code: '42501' });
    });
  });
});

// The gateway's submit path is exercised end to end as well (it is also covered by the investigation suites).
describe('case reviews under write-scoped authority: RETURNING, idempotency and own-row visibility (migration 031)', () => {
  it('an operator creates a review through the production repository, a replay returns the same review, and another operator\'s replay is a conflict', async () => {
    const caseId = await insertCase(north.tenantId, 'SYNTHETIC-LOGIN-001');
    const key = randomUUID();
    const first = await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', (client) =>
      createCaseReview(client, north.tenantId, caseId, 'approve', null, key, issuer, operator));
    expect(first.created).toBe(true);
    const replay = await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', (client) =>
      createCaseReview(client, north.tenantId, caseId, 'approve', null, key, issuer, operator));
    expect(replay).toMatchObject({ created: false, review: { review_id: first.review.review_id } });
    await expect(withBoundTransaction(app, identity(otherOperator), north.tenantId, 'case_write', (client) =>
      createCaseReview(client, north.tenantId, caseId, 'approve', null, key, issuer, otherOperator))).rejects.toBeInstanceOf(CaseReviewConflictError);
    expect((await admin.query('SELECT count(*)::int AS n FROM aegis.case_reviews WHERE case_id = $1', [caseId])).rows[0].n).toBe(1);
  });

  it('a write-scoped assertion reads only its own reviews, and a reader cannot create one', async () => {
    const caseId = await insertCase(north.tenantId, 'SYNTHETIC-GUIDANCE-003');
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', (client) =>
      createCaseReview(client, north.tenantId, caseId, 'defer', null, randomUUID(), issuer, operator));
    await withBoundTransaction(app, identity(otherOperator), north.tenantId, 'case_write', (client) =>
      createCaseReview(client, north.tenantId, caseId, 'reject', null, randomUUID(), issuer, otherOperator));
    await withBoundTransaction(app, identity(operator, ['write:cases']), north.tenantId, 'case_write', async (client) => {
      const own = (await client.query<{ actor_subject: string }>('SELECT actor_subject FROM aegis.case_reviews WHERE case_id = $1', [caseId])).rows;
      expect(own.map((r) => r.actor_subject)).toEqual([operator]);
    });
    await withBoundTransaction(app, identity(reader), north.tenantId, 'case_write', (client) =>
      expect(createCaseReview(client, north.tenantId, caseId, 'approve', null, randomUUID(), issuer, reader)).rejects.toThrow());
  });
});

describe('gateway submit path under the corrected policies', () => {
  it('an investigation is submitted, is idempotent for its owner, and conflicts for another principal (no disclosure)', async () => {
    const key = randomUUID();
    const owner: Principal = identity(reader, ['read:cases']);
    const first = await submitInvestigation(boundRunner(gateway, owner), owner, { tenantId: north.tenantId, idempotencyKey: key, question: 'synthetic question' });
    const again = await submitInvestigation(boundRunner(gateway, owner), owner, { tenantId: north.tenantId, idempotencyKey: key, question: 'synthetic question' });
    expect(again).toEqual({ executionId: first.executionId, created: false });
    const stranger: Principal = identity(otherReader, ['read:cases']);
    await expect(submitInvestigation(boundRunner(gateway, stranger), stranger, { tenantId: north.tenantId, idempotencyKey: key, question: 'synthetic question' }))
      .rejects.toMatchObject({ code: 'idempotency_conflict' });
  });
});
