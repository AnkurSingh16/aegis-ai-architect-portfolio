import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { resolveFixture } from '../storage/config.js';
import { createDatabasePool } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { roleUrl } from '../orchestration/messaging/testing/support.js';
import { withMessagingContext } from '../orchestration/messaging/context.js';
import { withBoundTransaction } from '../auth/authority-session.js';

// F3 REGRESSION SUITE (Phase B1.4). The exposure evidence of the unremediated policies is preserved in commit 41cbae4 and its CI run
// 46130642730 (B2 and B3 succeeded there). After the migration 028 cutover those two are DENIAL regressions. B0, B1, B4 and B5 remain
// negative controls. Every denial is paired with a POSITIVE authorised operation on the same fixtures, so a denial cannot pass merely
// because access is broken. Real runtime logins only. Synthetic fixtures only; no credential is embedded.

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
const password = process.env.DATABASE_APP_PASSWORD;
const ingestionPassword = process.env.DATABASE_INGEST_PASSWORD;
if (!adminUrl || !runtimeUrl || !password || !ingestionPassword) throw new Error('Set isolated PostgreSQL test URLs and role passwords for real PostgreSQL tests.');

const north = resolveFixture('north');
const south = resolveFixture('south');
const issuer = 'https://f3-baseline.synthetic.example/';
const suffix = randomUUID();
const northMember = `f3-baseline|north-member-${suffix}`;
const southMember = `f3-baseline|south-member-${suffix}`;
const attacker = `f3-baseline|attacker-${suffix}`;
const admin = new Pool({ connectionString: adminUrl, max: 1 });
const app = createDatabasePool(runtimeUrl, 2);
const gateway = createDatabasePool(roleUrl('gateway'), 2);
let northCaseId: string;
let southCaseId: string;

/** Inserts one synthetic case through the administrator (fixture setup only). */
async function insertCase(tenant: string, syntheticCaseId: 'SYNTHETIC-LOGIN-001' | 'SYNTHETIC-BILLING-002'): Promise<string> {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('aegis.tenant_id', $1, true)", [tenant]);
    const id = (await client.query<{ id: string }>(
      'INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2) RETURNING id', [tenant, syntheticCaseId])).rows[0].id;
    await client.query('COMMIT');
    return id;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

beforeAll(async () => {
  await migrateDatabase(adminUrl, password, ingestionPassword);
  await admin.query(`INSERT INTO aegis.tenants (id, name) VALUES ($1, $2), ($3, $4) ON CONFLICT (id) DO NOTHING`,
    [north.tenantId, north.name, south.tenantId, south.name]);
  // NORTH has one member (the victim). SOUTH has a member, but not the NORTH member. The attacker has no membership anywhere.
  await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader'), ($1, $4, $5, 'reader')`,
    [issuer, northMember, north.tenantId, southMember, south.tenantId]);
  northCaseId = await insertCase(north.tenantId, 'SYNTHETIC-LOGIN-001');
  southCaseId = await insertCase(south.tenantId, 'SYNTHETIC-BILLING-002');
});

afterAll(async () => {
  try {
    await admin.query('DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = ANY($2)', [issuer, [northMember, southMember, attacker]]);
  } finally { await Promise.all([app.end(), gateway.end(), admin.end()]); }
});

/** Runs SQL as the application login with the given raw session settings, in one transaction, and returns the rows. */
async function asAppWith(settings: Record<string, string>, sql: string, values: unknown[] = []) {
  const client = await app.connect();
  try {
    await client.query('BEGIN');
    for (const [name, value] of Object.entries(settings)) await client.query('SELECT set_config($1, $2, true)', [name, value]);
    const result = await client.query(sql, values);
    await client.query('COMMIT');
    return result.rows as Array<{ id: string }>;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

/** Raw session settings that name a principal and tenant. They are NOT authority; the suite proves that. */
const forged = (principal: string, tenant: string) => ({
  'aegis.access_mode': 'authenticated', 'aegis.principal_issuer': issuer, 'aegis.principal_subject': principal, 'aegis.tenant_id': tenant,
});
const identity = (subject: string) => ({ issuer, subject, scopes: new Set(['read:cases']), expiresAt: 4102444800 });
const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);

describe('F3 regression: forged settings do not establish authority; verified authority does (aegis_app and aegis_gateway, real logins)', () => {
  it('B0 control: no session settings at all reveal no case (no default allow)', async () => {
    expect(await asAppWith({}, 'SELECT id FROM aegis.support_cases')).toEqual([]);
  });

  it('B1 TENANT CHANGE ONLY (control): a raw NORTH member named with the SOUTH tenant reads no SOUTH case', async () => {
    const rows = await asAppWith(forged(northMember, south.tenantId), 'SELECT id FROM aegis.support_cases');
    expect(ids(rows)).not.toContain(southCaseId);
  });

  it('B1 POSITIVE: the same member, with verified NORTH authority bound to this transaction, reads the NORTH case', async () => {
    const rows = await withBoundTransaction(app, identity(northMember), north.tenantId, 'case_read',
      (client) => client.query<{ id: string }>('SELECT id FROM aegis.support_cases').then((r) => r.rows));
    expect(ids(rows)).toContain(northCaseId);
  });

  it('B1 CROSS-TENANT AFTER VERIFIED AUTHORITY: changing the tenant setting inside a NORTH-authorised transaction reads no SOUTH case', async () => {
    await withBoundTransaction(app, identity(northMember), north.tenantId, 'case_read', async (client) => {
      await client.query("SELECT set_config('aegis.tenant_id', $1, true)", [south.tenantId]);
      const rows = (await client.query<{ id: string }>('SELECT id FROM aegis.support_cases')).rows;
      expect(ids(rows)).not.toContain(southCaseId);
      expect(ids(rows)).toContain(northCaseId);
    });
  });

  it('B2 PRINCIPAL FORGERY (DENIAL): a session that is not the victim names the victim and the victim\'s tenant in raw settings and reads nothing', async () => {
    // Recorded exposure at 41cbae4: this query returned the NORTH case. Migration 028 binds access to a verified assertion, not to settings.
    const rows = await asAppWith(forged(northMember, north.tenantId), 'SELECT id FROM aegis.support_cases');
    expect(ids(rows)).not.toContain(northCaseId);
  });

  it('B2 POSITIVE: a genuinely verified NORTH member (signed for this transaction) reads the NORTH case through the same policies', async () => {
    const rows = await withBoundTransaction(app, identity(northMember), north.tenantId, 'case_read',
      (client) => client.query<{ id: string }>('SELECT id FROM aegis.support_cases').then((r) => r.rows));
    expect(ids(rows)).toContain(northCaseId);
  });

  it('B2 FORGED GRANT IN A REAL AUTHORISED TRANSACTION (DENIAL): a verified SOUTH member cannot read a NORTH case by naming NORTH', async () => {
    const rows = await withBoundTransaction(app, identity(southMember), north.tenantId, 'case_read',
      (client) => client.query<{ id: string }>('SELECT id FROM aegis.support_cases').then((r) => r.rows));
    expect(ids(rows)).not.toContain(northCaseId);
  });

  it('B3 GATEWAY MEMBERSHIP ENUMERATION (DENIAL): aegis_gateway can no longer list memberships', async () => {
    // Recorded exposure at 41cbae4: membership_gateway_read USING (true) returned every membership. The grant is revoked and the policy dropped.
    await expect(withMessagingContext(gateway, {}, (client) => client.query(
      'SELECT subject FROM aegis.memberships WHERE issuer = $1', [issuer]))).rejects.toMatchObject({ code: '42501' });
  });

  it('B3 POSITIVE: aegis_gateway with verified authority for a member reads that member\'s own executions only (none exist here)', async () => {
    const rows = await withBoundTransaction(gateway, identity(northMember), north.tenantId, 'investigation_read',
      (client) => client.query<{ execution_id: string }>('SELECT execution_id FROM aegis.agent_executions').then((r) => r.rows));
    expect(rows).toEqual([]);
  });

  it('B4 ACCESS MODE AND TENANT ONLY, no principal (control): no case is visible without a principal', async () => {
    const rows = await asAppWith({ 'aegis.access_mode': 'authenticated', 'aegis.tenant_id': north.tenantId }, 'SELECT id FROM aegis.support_cases');
    expect(ids(rows)).not.toContain(northCaseId);
  });

  it('B5 AUTHENTICATED ATTACKER WITH NO MEMBERSHIP (control): an identity with no membership reads no NORTH case, even with a verified assertion', async () => {
    const rows = await withBoundTransaction(app, identity(attacker), north.tenantId, 'case_read',
      (client) => client.query<{ id: string }>('SELECT id FROM aegis.support_cases').then((r) => r.rows));
    expect(ids(rows)).not.toContain(northCaseId);
  });
});
