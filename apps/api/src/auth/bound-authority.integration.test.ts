import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { resolveFixture } from '../storage/config.js';
import { createDatabasePool, withSignedFixtureTransaction, FIXTURE_ISSUER, FIXTURE_SUBJECT } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { roleUrl } from '../orchestration/messaging/testing/support.js';
import { submitInvestigation, readInvestigation, requestCancellation, GatewayError, type Principal } from '../investigation/gateway.js';
import { applicationSigner, bindAuthority, boundRole, boundRunner, fixtureSigner, withBoundTransaction, type AuthorityPurpose,
  type VerifiedIdentity } from './authority-session.js';
import { assertionForTest, provisionFixtureAuthority } from './authority-test-provisioning.js';
import { AuthorizationError } from './token.js';

// B1.4 acceptance on real PostgreSQL. Every refusal here is decided by the DATABASE (migration 028), not by the signer. Runtime logins
// only: aegis_app and aegis_gateway. No administrator credential is used by any assertion path. Synthetic fixtures only.

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
const password = process.env.DATABASE_APP_PASSWORD;
const ingestionPassword = process.env.DATABASE_INGEST_PASSWORD;
if (!adminUrl || !runtimeUrl || !password || !ingestionPassword) throw new Error('Set isolated PostgreSQL test URLs and role passwords for real PostgreSQL tests.');

const north = resolveFixture('north');
const south = resolveFixture('south');
const issuer = 'https://bound-authority.synthetic.example/';
const suffix = randomUUID();
const reader = `bound|reader-${suffix}`;
const otherReader = `bound|other-reader-${suffix}`;
const operator = `bound|operator-${suffix}`;
const admin = new Pool({ connectionString: adminUrl, max: 2 });
const app = createDatabasePool(runtimeUrl, 4);
const gateway = createDatabasePool(roleUrl('gateway'), 2);
const createdSubjects = [reader, otherReader, operator];

const identity = (subject: string, overrides: Partial<VerifiedIdentity> = {}): VerifiedIdentity =>
  ({ issuer, subject, scopes: new Set(['read:cases', 'write:cases']), expiresAt: 4102444800, ...overrides });
const fixtureIdentity = (overrides: Partial<VerifiedIdentity> = {}): VerifiedIdentity =>
  ({ issuer: FIXTURE_ISSUER, subject: FIXTURE_SUBJECT, scopes: new Set(['read:cases', 'write:cases']), expiresAt: 4102444800, ...overrides });

/** Binds with the FIXTURE signing key directly, then asks the database to grant. Used to prove the database refuses fixture keys misused. */
async function underFixtureKey(pool: Pool, who: VerifiedIdentity, tenantId: string, purpose: AuthorityPurpose): Promise<string | undefined> {
  // The assertion is built directly (no signer login check) so that the DATABASE decides the refusal.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const token = await assertionForTest(client, { identity: who, tenantId, purpose, signer: fixtureSigner() });
    await client.query("SELECT set_config('aegis.assertion', $1, true)", [token]);
    const role = await boundRole(client, purpose);
    await client.query('COMMIT');
    return role;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

/** Binds with the APPLICATION signing key for an arbitrary identity. */
async function underApplicationKey(pool: Pool, who: VerifiedIdentity, tenantId: string, purpose: AuthorityPurpose): Promise<string | undefined> {
  return withBoundTransaction(pool, who, tenantId, purpose, (client) => boundRole(client, purpose));
}

async function insertCase(tenantId: string, syntheticCaseId: 'SYNTHETIC-LOGIN-001' | 'SYNTHETIC-GUIDANCE-003'): Promise<string> {
  return withBoundTransaction(app, identity(operator), tenantId, 'case_write', async (client) =>
    (await client.query<{ id: string }>('INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2) RETURNING id',
      [tenantId, syntheticCaseId])).rows[0].id);
}

beforeAll(async () => {
  await migrateDatabase(adminUrl, password, ingestionPassword);
  await provisionFixtureAuthority(adminUrl, [north.tenantId, south.tenantId]);
  await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES
    ($1, $2, $3, 'reader'), ($1, $4, $3, 'reader'), ($1, $5, $3, 'operator')`,
  [issuer, reader, north.tenantId, otherReader, operator]);
});

afterAll(async () => {
  try {
    await admin.query('DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = ANY($2)', [issuer, createdSubjects]);
  } finally { await Promise.all([app.end(), gateway.end(), admin.end()]); }
});

describe('fixture authority: positive operations through signed authority', () => {
  it('a properly signed NORTH fixture operation creates and reads a NORTH case', async () => {
    const id = await withSignedFixtureTransaction(app, north, 'case_write', async (client) =>
      (await client.query<{ id: string }>('INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2) RETURNING id',
        [north.tenantId, 'SYNTHETIC-LOGIN-001'])).rows[0].id);
    const read = await withSignedFixtureTransaction(app, north, 'case_read', (client) =>
      client.query<{ id: string; tenant_id: string }>('SELECT id, tenant_id FROM aegis.support_cases WHERE id = $1', [id]).then((r) => r.rows));
    expect(read).toEqual([{ id, tenant_id: north.tenantId }]);
  });

  it('a properly signed SOUTH fixture operation creates and reads a SOUTH case, and the audit row is recorded for the same tenant', async () => {
    const id = await withSignedFixtureTransaction(app, south, 'case_write', async (client) =>
      (await client.query<{ id: string }>('INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2) RETURNING id',
        [south.tenantId, 'SYNTHETIC-GUIDANCE-003'])).rows[0].id);
    const audit = await withSignedFixtureTransaction(app, south, 'case_read', (client) =>
      client.query<{ tenant_id: string; action: string }>('SELECT tenant_id, action FROM aegis.audit_events WHERE case_id = $1', [id]).then((r) => r.rows));
    expect(audit).toEqual([{ tenant_id: south.tenantId, action: 'case.created' }]);
  });
});

describe('fixture authority: negatives decided by the database', () => {
  it('NORTH fixture authority cannot read or write SOUTH data', async () => {
    const visible = await withSignedFixtureTransaction(app, north, 'case_read', (client) =>
      client.query('SELECT id FROM aegis.support_cases WHERE tenant_id = $1', [south.tenantId]).then((r) => r.rows));
    expect(visible).toEqual([]);
    await expect(withSignedFixtureTransaction(app, north, 'case_write', (client) =>
      client.query('INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2)', [south.tenantId, 'SYNTHETIC-LOGIN-001']))).rejects.toMatchObject({ code: '42501' });
  });

  it('raw fixture settings on the application login establish no authority', async () => {
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('aegis.access_mode', 'fixture', true), set_config('aegis.tenant_id', $1, true)", [north.tenantId]);
      expect((await client.query('SELECT id FROM aegis.support_cases')).rows).toEqual([]);
      await client.query('COMMIT');
    } finally { client.release(); }
  });

  it('a fixture key cannot sign usable authority for a normal authenticated principal', async () => {
    await expect(underFixtureKey(app, identity(reader, { issuer: 'https://normal.example/' }), north.tenantId, 'case_read'))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('a fixture key cannot sign usable authority for an unregistered fixture subject', async () => {
    await expect(underFixtureKey(app, fixtureIdentity({ subject: 'synthetic-fixture|intruder' }), north.tenantId, 'case_read'))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('a fixture key cannot sign usable authority for a tenant the fixture identity is not registered for', async () => {
    await expect(underFixtureKey(app, fixtureIdentity(), '99999999-9999-4999-8999-999999999999', 'case_read'))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('a fixture key cannot establish gateway authority (the gateway login is refused)', async () => {
    await expect(underFixtureKey(gateway, fixtureIdentity(), north.tenantId, 'investigation_read'))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('a fixture key cannot authorise an unapproved workflow or investigation purpose', async () => {
    await expect(underFixtureKey(app, fixtureIdentity(), north.tenantId, 'investigation_create')).rejects.toMatchObject({ code: '42501' });
  });

  it('an application key cannot mint an authority for the reserved fixture identity', async () => {
    await expect(underApplicationKey(app, fixtureIdentity(), north.tenantId, 'case_read')).rejects.toMatchObject({ code: '42501' });
  });

  it('fixture credentials cannot bypass membership: a registered fixture identity without a membership is granted nothing', async () => {
    await admin.query(`DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = $2 AND tenant_id = $3`, [FIXTURE_ISSUER, FIXTURE_SUBJECT, north.tenantId]);
    try {
      await expect(withSignedFixtureTransaction(app, north, 'case_read', async () => 'unexpected')).rejects.toThrow('Fixture authority is not granted.');
    } finally {
      await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'operator')
        ON CONFLICT (issuer, subject, tenant_id) DO UPDATE SET role = 'operator'`, [FIXTURE_ISSUER, FIXTURE_SUBJECT, north.tenantId]);
    }
  });

  it('the application and gateway logins cannot assume the privileged fixture role', async () => {
    for (const pool of [app, gateway]) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await expect(client.query('SET ROLE aegis_fixture')).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK');
      } finally { client.release(); }
    }
  });

  it('missing fixture signing configuration fails closed before any statement runs', async () => {
    const saved = process.env.AEGIS_FIXTURE_AUTHORITY_KEY;
    delete process.env.AEGIS_FIXTURE_AUTHORITY_KEY;
    try {
      await expect(withSignedFixtureTransaction(app, north, 'case_read', async () => 'unexpected')).rejects.toThrow('authority signer unavailable');
    } finally { process.env.AEGIS_FIXTURE_AUTHORITY_KEY = saved; }
  });

  it('missing application signing configuration fails closed', async () => {
    const saved = process.env.AEGIS_AUTHORITY_KEY;
    delete process.env.AEGIS_AUTHORITY_KEY;
    try {
      expect(() => applicationSigner()).toThrow('authority signer unavailable');
    } finally { process.env.AEGIS_AUTHORITY_KEY = saved; }
  });
});

describe('verified application authority: binding, expiry, replay and revocation', () => {
  it('an expired verified identity is refused before any statement runs', async () => {
    await expect(withBoundTransaction(app, identity(reader, { expiresAt: Math.floor(Date.now() / 1000) - 1 }), north.tenantId, 'case_read',
      async () => 'unexpected')).rejects.toBeInstanceOf(AuthorizationError);
  });

  it('a successful transaction does not leave authority for the next use of the connection', async () => {
    await withBoundTransaction(app, identity(reader), north.tenantId, 'case_read', async (client) => {
      await client.query('SELECT id FROM aegis.support_cases');
    });
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      expect((await client.query('SELECT id FROM aegis.support_cases')).rows).toEqual([]);
      await client.query('COMMIT');
    } finally { client.release(); }
  });

  it('a rolled-back transaction leaves no authority for another principal on the same connection', async () => {
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await bindAuthority(client, { identity: identity(reader), tenantId: north.tenantId, purpose: 'case_read', signer: applicationSigner() });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await bindAuthority(client, { identity: identity(otherReader), tenantId: north.tenantId, purpose: 'case_read', signer: applicationSigner() });
      expect(await boundRole(client, 'case_read')).toBe('reader');
      await client.query('COMMIT');
    } finally { client.release(); }
  });

  it('a token copied from one transaction is refused in another transaction (replay across commit)', async () => {
    let token = '';
    await withBoundTransaction(app, identity(reader), north.tenantId, 'case_read', async (client) => {
      token = (await client.query<{ t: string }>("SELECT current_setting('aegis.assertion') AS t")).rows[0].t;
    });
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('aegis.assertion', $1, true)", [token]);
      await expect(client.query('SELECT id FROM aegis.support_cases')).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });

  it('removing a membership takes effect on the next statement of an open transaction (no cached grant)', async () => {
    await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader')
      ON CONFLICT (issuer, subject, tenant_id) DO UPDATE SET role = 'reader'`, [issuer, `bound|revocable-${suffix}`, north.tenantId]);
    createdSubjects.push(`bound|revocable-${suffix}`);
    await withBoundTransaction(app, identity(`bound|revocable-${suffix}`), north.tenantId, 'case_read', async (client) => {
      expect(await boundRole(client, 'case_read')).toBe('reader');
      await admin.query('DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = $2', [issuer, `bound|revocable-${suffix}`]);
      expect(await boundRole(client, 'case_read')).toBeUndefined();
    });
  });

  it('a reader cannot manufacture operator authority: a case_write grant is refused for a reader membership', async () => {
    await withBoundTransaction(app, identity(reader), north.tenantId, 'case_write', async (client) => {
      expect(await boundRole(client, 'case_write')).toBeUndefined();
      await expect(client.query('INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2)',
        [north.tenantId, 'SYNTHETIC-LOGIN-001'])).rejects.toMatchObject({ code: '42501' });
    });
  });

  it('a dual-scope identity still needs an authority for each tenant: the NORTH grant does not open SOUTH', async () => {
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_read', async (client) => {
      const rows = (await client.query('SELECT id FROM aegis.support_cases WHERE tenant_id = $1', [south.tenantId])).rows;
      expect(rows).toEqual([]);
    });
  });
});

describe('audit attribution and gateway ownership', () => {
  it('case review actor is derived from the verified grant; a forged actor column is refused by privilege', async () => {
    const caseId = await insertCase(north.tenantId, 'SYNTHETIC-LOGIN-001');
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', async (client) => {
      await expect(client.query(
        `INSERT INTO aegis.case_reviews (tenant_id, case_id, decision, actor_issuer, actor_subject, idempotency_key)
         VALUES ($1, $2, 'approve', 'forged', 'forged', $3)`, [north.tenantId, caseId, randomUUID()])).rejects.toMatchObject({ code: '42501' });
    });
    const key = randomUUID();
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', async (client) => {
      await client.query(`INSERT INTO aegis.case_reviews (tenant_id, case_id, decision, idempotency_key) VALUES ($1, $2, 'approve', $3)`,
        [north.tenantId, caseId, key]);
    });
    const row = (await admin.query<{ actor_issuer: string; actor_subject: string }>(
      'SELECT actor_issuer, actor_subject FROM aegis.case_reviews WHERE case_id = $1 AND idempotency_key = $2', [caseId, key])).rows[0];
    expect(row).toEqual({ actor_issuer: issuer, actor_subject: operator });
  });

  it('a reader cannot record a review: the insert is refused by the database', async () => {
    const caseId = await insertCase(north.tenantId, 'SYNTHETIC-GUIDANCE-003');
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await bindAuthority(client, { identity: identity(reader), tenantId: north.tenantId, purpose: 'case_write', signer: applicationSigner() });
      await expect(client.query(`INSERT INTO aegis.case_reviews (tenant_id, case_id, decision, idempotency_key) VALUES ($1, $2, 'approve', $3)`,
        [north.tenantId, caseId, randomUUID()])).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });

  it('gateway: a principal reads and cancels its own execution, and a same-tenant other principal sees not_found and changes nothing', async () => {
    const owner: Principal = identity(reader);
    const stranger: Principal = identity(otherReader);
    const runner = boundRunner(gateway, owner) as never;
    const key = randomUUID();
    const submitted = await submitInvestigation(runner, owner, { tenantId: north.tenantId, idempotencyKey: key, question: 'synthetic question' });
    expect(submitted.created).toBe(true);
    expect(await readInvestigation(boundRunner(gateway, owner) as never, owner, { tenantId: north.tenantId, executionId: submitted.executionId }))
      .toMatchObject({ executionId: submitted.executionId });
    await expect(readInvestigation(boundRunner(gateway, stranger) as never, stranger, { tenantId: north.tenantId, executionId: submitted.executionId }))
      .rejects.toMatchObject({ code: 'not_found' });
    await expect(requestCancellation(boundRunner(gateway, stranger) as never, stranger, { tenantId: north.tenantId, executionId: submitted.executionId, reason: 'user_request' }))
      .rejects.toMatchObject({ code: 'not_found' });
    const flag = (await admin.query<{ cancel_requested: boolean }>('SELECT cancel_requested FROM aegis.agent_executions WHERE execution_id = $1',
      [submitted.executionId])).rows[0];
    expect(flag.cancel_requested).toBe(false);
    await expect(submitInvestigation(boundRunner(gateway, stranger) as never, stranger, { tenantId: north.tenantId, idempotencyKey: key, question: 'synthetic question' }))
      .rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('gateway: a principal with no membership in SOUTH cannot submit there, and receives a forbidden error', async () => {
    const stranger: Principal = identity(otherReader);
    await expect(submitInvestigation(boundRunner(gateway, stranger) as never, stranger, { tenantId: south.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' }))
      .rejects.toBeInstanceOf(GatewayError);
  });
});
