import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { migrateDatabase, migrationsDirectory } from './migrations.js';
import { createDatabasePool, verifyRuntimeRole } from './database.js';
import { principalDigest } from '../investigation/gateway.js';
import { withBoundTransaction, type VerifiedIdentity } from '../auth/authority-session.js';
import { provisionAuthorityKeys } from '../auth/authority-test-provisioning.js';

// Explicit upgrade evidence. Each case creates a disposable database, migrates it to a named baseline, seeds a case and its audit record
// through the path that was supported at that baseline, upgrades to the head, and then checks the preserved data, the runtime-role
// verification, the refusal before authority keys exist, authenticated access after provisioning, and the effective privileges.
// Synthetic data only. Every administrative operation here runs in a disposable database created by this file.

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (!adminUrl) throw new Error('Set TEST_DATABASE_ADMIN_URL for real PostgreSQL tests.');
const appPassword = process.env.DATABASE_APP_PASSWORD ?? '';
const ingestPassword = process.env.DATABASE_INGEST_PASSWORD ?? '';
const admin = new Pool({ connectionString: adminUrl, max: 1 });
const created: string[] = [];
const workDirs: string[] = [];
const pools: Pool[] = [];
const NORTH = '10000000-0000-4000-8000-000000000001';
const ISSUER = 'https://upgrade.synthetic.example/';
const READER: VerifiedIdentity = { issuer: ISSUER, subject: 'upgrade|reader-1', scopes: new Set(['read:cases']), expiresAt: 4102444800 };
const OPERATOR: VerifiedIdentity = { issuer: ISSUER, subject: 'upgrade|operator-1', scopes: new Set(['read:cases', 'write:cases']), expiresAt: 4102444800 };
const CASE_IDENTIFIER = 'SYNTHETIC-LOGIN-001';

// Authority provisioning writes key material into the process environment. Snapshot the authority variables and restore them afterwards,
// so the other suites in this worker keep the keys of their own disposable database.
const savedAuthorityEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('AEGIS_AUTHORITY')
  || name.startsWith('AEGIS_FIXTURE_AUTHORITY')));

function restoreAuthorityEnvironment(): void {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('AEGIS_AUTHORITY') || name.startsWith('AEGIS_FIXTURE_AUTHORITY')) delete process.env[name];
  }
  Object.assign(process.env, savedAuthorityEnvironment);
}

/** The application signer configuration as the process holds it now. Tests set and clear it deliberately and restore it. */
function snapshotAuthoritySigner(): { keyId?: string; key?: string; audience?: string } {
  return { keyId: process.env.AEGIS_AUTHORITY_KEY_ID, key: process.env.AEGIS_AUTHORITY_KEY, audience: process.env.AEGIS_AUTHORITY_AUDIENCE };
}

function clearAuthoritySigner(): void {
  delete process.env.AEGIS_AUTHORITY_KEY_ID;
  delete process.env.AEGIS_AUTHORITY_KEY;
  delete process.env.AEGIS_AUTHORITY_AUDIENCE;
}

function setAuthoritySigner(signer: { keyId: string; key: Buffer; audience: string }): void {
  process.env.AEGIS_AUTHORITY_KEY_ID = signer.keyId;
  process.env.AEGIS_AUTHORITY_KEY = signer.key.toString('base64');
  process.env.AEGIS_AUTHORITY_AUDIENCE = signer.audience;
}

function restoreAuthoritySigner(snapshot: { keyId?: string; key?: string; audience?: string }): void {
  const values: Record<string, string | undefined> = {
    AEGIS_AUTHORITY_KEY_ID: snapshot.keyId, AEGIS_AUTHORITY_KEY: snapshot.key, AEGIS_AUTHORITY_AUDIENCE: snapshot.audience,
  };
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function urlFor(database: string): string {
  const url = new URL(adminUrl!);
  url.pathname = `/${database}`;
  return url.toString();
}

/** The runtime application login (aegis_app) on the same disposable database. */
function appUrlFor(url: string): string {
  const parsed = new URL(url);
  parsed.username = 'aegis_app';
  parsed.password = appPassword;
  return parsed.toString();
}

async function freshDatabase(): Promise<{ url: string; pool: Pool }> {
  const name = `aegis_p8_upg_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  created.push(name);
  const url = urlFor(name);
  const pool = new Pool({ connectionString: url, max: 2 });
  pools.push(pool);
  return { url, pool };
}

/** The migration directory containing only the versions up to and including `lastFile`. */
async function directoryUpTo(lastFile: string): Promise<URL> {
  const dir = await mkdtemp(join(tmpdir(), 'aegis-upg-'));
  workDirs.push(dir);
  for (const file of (await readdir(migrationsDirectory.pathname)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort()) {
    if (file <= lastFile) await copyFile(join(migrationsDirectory.pathname, file), join(dir, file));
  }
  return pathToFileURL(`${dir}/`);
}

async function caseRow(pool: Pool, caseId: string) {
  return (await pool.query<{ tenant_id: string; synthetic_case_id: string; status: string }>(
    'SELECT tenant_id, synthetic_case_id, status FROM aegis.support_cases WHERE id = $1', [caseId])).rows;
}

async function auditActions(pool: Pool, caseId: string): Promise<string[]> {
  return (await pool.query<{ action: string }>('SELECT action FROM aegis.audit_events WHERE case_id = $1 ORDER BY action', [caseId]))
    .rows.map((row) => row.action);
}

/** Effective privileges of the application login at the head: exact function EXECUTE, column and table grants, and no PUBLIC path. */
async function expectHeadPrivileges(pool: Pool): Promise<void> {
  const row = (await pool.query<Record<string, boolean>>(`
    SELECT has_function_privilege('aegis_app', 'aegis_authority.store_chunk_embedding(uuid,uuid,text,text,text)', 'EXECUTE') AS store_execute,
           has_function_privilege('aegis_app', 'aegis_authority.embeddable_chunk(uuid,uuid)', 'EXECUTE') AS gate_execute,
           has_function_privilege('public', 'aegis_authority.store_chunk_embedding(uuid,uuid,text,text,text)', 'EXECUTE') AS public_store,
           has_function_privilege('public', 'aegis_authority.decode_fields(bytea)', 'EXECUTE') AS public_decoder,
           has_table_privilege('aegis_app', 'aegis.chunk_embeddings', 'INSERT') AS direct_insert,
           has_any_column_privilege('aegis_app', 'aegis.chunk_embeddings', 'INSERT') AS column_insert,
           has_table_privilege('aegis_app', 'aegis_authority.keys', 'SELECT') AS app_reads_keys`)).rows[0];
  expect(row).toEqual({ store_execute: true, gate_execute: false, public_store: false, public_decoder: false, direct_insert: false,
    column_insert: false, app_reads_keys: false });
}

/**
 * B1.5 head privileges (migrations 033 to 035) for the application login: the definer operations it may execute, and the direct writes and
 * protected reads it may not perform. Table and column privileges are checked separately, as the runtime verifier does.
 */
async function expectWorkflowHeadPrivileges(pool: Pool): Promise<void> {
  const workflow = (await pool.query<Record<string, boolean>>(`
    SELECT has_table_privilege('aegis_app', 'aegis.workflow_executions', 'INSERT') AS wf_insert,
           has_table_privilege('aegis_app', 'aegis.workflow_checkpoints', 'INSERT') AS checkpoint_insert,
           has_table_privilege('aegis_app', 'aegis.tool_approvals', 'INSERT') AS approval_insert,
           has_table_privilege('aegis_app', 'aegis.tool_approvals', 'UPDATE') AS approval_update,
           has_table_privilege('aegis_app', 'aegis.rate_limit_buckets', 'SELECT') AS bucket_select,
           has_table_privilege('aegis_app', 'aegis_authority.workflow_lease_capabilities', 'SELECT') AS capability_read,
           has_function_privilege('aegis_app', 'aegis_authority.workflow_create_execution(text,integer,text)', 'EXECUTE') AS create_execute,
           has_function_privilege('aegis_app', 'aegis_authority.workflow_claim(uuid,text,integer)', 'EXECUTE') AS claim_execute,
           has_function_privilege('aegis_app', 'aegis_authority.approval_consume(uuid,uuid,text,text,text)', 'EXECUTE') AS consume_execute,
           has_function_privilege('aegis_app', 'aegis_authority.approval_lease_live(uuid,uuid,text,text)', 'EXECUTE') AS lease_live_execute,
           has_function_privilege('aegis_app', 'aegis_authority.take_rate_token(text)', 'EXECUTE') AS take_execute`)).rows[0];
  expect(workflow).toEqual({ wf_insert: false, checkpoint_insert: false, approval_insert: false, approval_update: false, bucket_select: false,
    capability_read: false, create_execute: true, claim_execute: true, consume_execute: true, lease_live_execute: false, take_execute: true });
}


/**
 * Seeds one synthetic case and its audit record before the upgrade, through the path supported at the baseline.
 * - 027: the fixture role (SET ROLE aegis_fixture) with the fixture access mode and the tenant context. The audit trigger of that era
 *   records the case.
 * - 028 and later: a verified case_write assertion on the application login. The keys are provisioned in this disposable database only.
 * RLS and the audit trigger stay enabled throughout. No administrator bypass is introduced.
 */
async function seedCase(db: { url: string; pool: Pool }, baseline: string): Promise<string> {
  await db.pool.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'operator')`, [ISSUER, OPERATOR.subject, NORTH]);
  if (baseline === '027') {
    const client: PoolClient = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE aegis_fixture');
      await client.query(`SELECT set_config('aegis.access_mode', 'fixture', true), set_config('aegis.tenant_id', $1, true)`, [NORTH]);
      const id = (await client.query<{ id: string }>(
        'INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2) RETURNING id', [NORTH, CASE_IDENTIFIER])).rows[0].id;
      await client.query('COMMIT');
      return id;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
  await provisionAuthorityKeys(db.url);
  const app = createDatabasePool(appUrlFor(db.url), 1);
  try {
    return await withBoundTransaction(app, OPERATOR, NORTH, 'case_write', async (client) =>
      (await client.query<{ id: string }>('INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2) RETURNING id',
        [NORTH, CASE_IDENTIFIER])).rows[0].id);
  } finally { await app.end(); }
}

afterAll(async () => {
  for (const p of pools) await p.end().catch(() => undefined);
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
  for (const dir of workDirs) await rm(dir, { recursive: true, force: true });
  await admin.end();
  restoreAuthorityEnvironment();
});

const baselines = [
  ['027', '027_cryptographic_authority_foundation.sql'],
  ['028', '028_verified_authority_enforcement.sql'],
  ['029', '029_verified_authority_corrections.sql'],
  ['030', '030_verified_authority_gateway_events.sql'],
  ['031', '031_verified_authority_remediation.sql'],
  ['032', '032_verified_authority_least_privilege.sql'],
  ['033', '033_workflow_approval_rate_limit_authority.sql'],
  ['034', '034_workflow_authority_integrity.sql'],
  ['035', '035_workflow_capability_binding.sql'],
] as const;

describe.each(baselines)('explicit upgrade from migration %s to the head', (label, file) => {
  it('preserves the case, its audit record, memberships and historical execution ownership, and verifies the runtime role', async () => {
    const db = await freshDatabase();
    expect(await migrateDatabase(db.url, appPassword, ingestPassword, await directoryUpTo(file))).toBeGreaterThan(0);
    await db.pool.query(`INSERT INTO aegis.tenants (id, name) VALUES ($1, 'Synthetic North') ON CONFLICT (id) DO NOTHING`, [NORTH]);
    await db.pool.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader')`, [ISSUER, READER.subject, NORTH]);
    // A historical supported execution, created before the upgrade. Its owner is identified only by the principal reference.
    const historicalRef = principalDigest(ISSUER, READER.subject);
    const execution = await db.pool.query<{ execution_id: string }>(
      `INSERT INTO aegis.agent_executions (tenant_id, idempotency_key, principal_ref, principal_scopes, root_agent, max_depth, max_delegations,
         max_steps, grant_ttl_seconds, max_attempts) VALUES ($1, $2, $3, $4, 'orchestrator', 2, 3, 12, 300, 10) RETURNING execution_id`,
      [NORTH, `upgrade-${randomUUID()}`, historicalRef, ['case:read', 'document:read']]);
    const executionId = execution.rows[0].execution_id;

    const caseId = await seedCase(db, label);
    const caseBefore = await caseRow(db.pool, caseId);
    const auditBefore = await auditActions(db.pool, caseId);
    expect(caseBefore).toEqual([{ tenant_id: NORTH, synthetic_case_id: CASE_IDENTIFIER, status: 'open' }]);
    expect(auditBefore).toEqual(['case.created']);

    expect(await migrateDatabase(db.url, appPassword, ingestPassword)).toBeGreaterThan(0);

    // Preservation: the case and its audit record are unchanged, memberships and the historical execution survive.
    expect(await caseRow(db.pool, caseId)).toEqual(caseBefore);
    expect(await auditActions(db.pool, caseId)).toEqual(auditBefore);
    expect((await db.pool.query('SELECT subject, role FROM aegis.memberships WHERE issuer = $1 ORDER BY subject', [ISSUER])).rows)
      .toEqual([{ subject: OPERATOR.subject, role: 'operator' }, { subject: READER.subject, role: 'reader' }]);
    expect((await db.pool.query('SELECT principal_ref FROM aegis.agent_executions WHERE execution_id = $1', [executionId])).rows)
      .toEqual([{ principal_ref: historicalRef }]);
    expect((await db.pool.query<{ latest: string }>(
      'SELECT version AS latest FROM aegis_migrations.versions ORDER BY version DESC LIMIT 1')).rows[0].latest)
      .toBe('036_workflow_approval_wait_from_claim.sql');
    await expectHeadPrivileges(db.pool);
    await expectWorkflowHeadPrivileges(db.pool);

    const app = createDatabasePool(appUrlFor(db.url), 2);
    try {
      await expect(verifyRuntimeRole(app)).resolves.toBeUndefined();
      if (label === '027') {
        // Nothing provisioned the authority keys before this upgrade, so the database refuses a verified-looking assertion (the key is absent).
        // The client signer is configured deliberately for this check, not inherited from another test.
        const signer = snapshotAuthoritySigner();
        setAuthoritySigner({ keyId: 'ci-app-1', key: randomBytes(32), audience: 'aegis-ci-database' });
        try {
          await expect(withBoundTransaction(app, OPERATOR, NORTH, 'case_read', (client) => client.query('SELECT id FROM aegis.support_cases')))
            .rejects.toMatchObject({ code: '42501' });
        } finally { restoreAuthoritySigner(signer); }
        await provisionAuthorityKeys(db.url);
      }
      // Authenticated access after the upgrade, through the verified assertion of the application login.
      const seen = await withBoundTransaction(app, READER, NORTH, 'case_read',
        (client) => client.query<{ id: string }>('SELECT id FROM aegis.support_cases WHERE id = $1', [caseId]).then((r) => r.rows));
      expect(seen).toEqual([{ id: caseId }]);
    } finally { await app.end(); }
  }, 180000);
});

describe('fresh installation at the head', () => {
  it('installs every migration and distinguishes a missing signer, a missing database key and a missing database configuration', async () => {
    const db = await freshDatabase();
    expect(await migrateDatabase(db.url, appPassword, ingestPassword)).toBeGreaterThan(0);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM aegis_authority.keys')).rows[0].n).toBe(0);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM aegis_authority.config')).rows[0].n).toBe(0);
    await expectHeadPrivileges(db.pool);
    const app = createDatabasePool(appUrlFor(db.url), 2);
    // The grant the database computes for the application login: the same SQL the policies use, not a row count of a protected table.
    const boundGrant = (identity: VerifiedIdentity) => withBoundTransaction(app, identity, NORTH, 'case_read',
      (client) => client.query<{ role: string }>('SELECT g.role FROM aegis_authority.bound_grant($1) g', ['case_read']).then((r) => r.rows));
    const protectedCaseRead = (identity: VerifiedIdentity, caseId: string) => withBoundTransaction(app, identity, NORTH, 'case_read',
      (client) => client.query<{ id: string }>('SELECT id FROM aegis.support_cases WHERE id = $1', [caseId]).then((r) => r.rows));
    const signerSnapshot = snapshotAuthoritySigner();
    try {
      await expect(verifyRuntimeRole(app)).resolves.toBeUndefined();

      // 1. Missing application signer configuration: the client refuses to sign and never reaches the database.
      clearAuthoritySigner();
      await expect(boundGrant(READER)).rejects.toThrow('authority signer unavailable');
      // The signer is configured deliberately for the rest of this test with a random synthetic test key that matches no database row yet.
      setAuthoritySigner({ keyId: 'ci-app-1', key: randomBytes(32), audience: 'aegis-ci-database' });

      // 2. Missing database key and configuration: the database refuses the correctly formed, signed assertion (SQLSTATE 42501).
      await expect(boundGrant(READER)).rejects.toMatchObject({ code: '42501' });

      // 3. Provision the disposable test keys, configuration and memberships. The grant is now computed and returned.
      await provisionAuthorityKeys(db.url);
      await db.pool.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader'), ($1, $4, $3, 'operator')`,
        [ISSUER, READER.subject, NORTH, OPERATOR.subject]);
      await expect(boundGrant(READER)).resolves.toEqual([{ role: 'reader' }]);
      const caseId = await withBoundTransaction(app, OPERATOR, NORTH, 'case_write', (client) =>
        client.query<{ id: string }>('INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, $2) RETURNING id', [NORTH, CASE_IDENTIFIER])
          .then((r) => r.rows[0].id));
      await expect(protectedCaseRead(READER, caseId)).resolves.toEqual([{ id: caseId }]);

      // 4. Missing database configuration only (keys present): the database refuses, and the protected case is not readable.
      const configRow = (await db.pool.query<{ singleton: boolean; audience: string; max_clock_skew_seconds: number }>(
        'SELECT singleton, audience, max_clock_skew_seconds FROM aegis_authority.config')).rows[0];
      await db.pool.query('DELETE FROM aegis_authority.config');
      try {
        await expect(boundGrant(READER)).rejects.toMatchObject({ code: '42501' });
        await expect(protectedCaseRead(READER, caseId)).rejects.toMatchObject({ code: '42501' });
      } finally {
        await db.pool.query('INSERT INTO aegis_authority.config (singleton, audience, max_clock_skew_seconds) VALUES ($1, $2, $3)',
          [configRow.singleton, configRow.audience, configRow.max_clock_skew_seconds]);
      }
      await expect(boundGrant(READER)).resolves.toEqual([{ role: 'reader' }]);

      // 5. Missing database key only (configuration present): the database refuses, and the protected case is not readable.
      const keyRows = (await db.pool.query<{ key_id: string; key_material: Buffer; key_class: string; not_after: Date | null }>(
        'SELECT key_id, key_material, key_class, not_after FROM aegis_authority.keys')).rows;
      await db.pool.query('DELETE FROM aegis_authority.keys');
      try {
        await expect(boundGrant(READER)).rejects.toMatchObject({ code: '42501' });
        await expect(protectedCaseRead(READER, caseId)).rejects.toMatchObject({ code: '42501' });
      } finally {
        for (const row of keyRows) {
          await db.pool.query('INSERT INTO aegis_authority.keys (key_id, key_material, key_class, not_after) VALUES ($1, $2, $3, $4)',
            [row.key_id, row.key_material, row.key_class, row.not_after]);
        }
      }
      await expect(protectedCaseRead(READER, caseId)).resolves.toEqual([{ id: caseId }]);
      await expect(verifyRuntimeRole(app)).resolves.toBeUndefined();
    } finally {
      restoreAuthoritySigner(signerSnapshot);
      await app.end();
    }
  }, 180000);
});

describe('effective privileges at the head (role, function and PUBLIC checks, from the live database)', () => {
  it('the runtime logins have no path to the event definer, the key store, the chunk writes or the gateway membership read', async () => {
    const db = await freshDatabase();
    expect(await migrateDatabase(db.url, appPassword, ingestPassword)).toBeGreaterThan(0);
    const checks = await db.pool.query<{ check_name: string; allowed: boolean }>(`
      SELECT 'gateway_insert_events' AS check_name, has_table_privilege('aegis_gateway', 'aegis.agent_execution_events', 'INSERT') AS allowed
      UNION ALL SELECT 'gateway_select_memberships', has_table_privilege('aegis_gateway', 'aegis.memberships', 'SELECT')
      UNION ALL SELECT 'app_insert_chunk_embeddings', has_table_privilege('aegis_app', 'aegis.chunk_embeddings', 'INSERT')
      UNION ALL SELECT 'app_insert_embedding_column', has_any_column_privilege('aegis_app', 'aegis.chunk_embeddings', 'INSERT')
      UNION ALL SELECT 'app_execute_embeddable_chunk', has_function_privilege('aegis_app', 'aegis_authority.embeddable_chunk(uuid,uuid)', 'EXECUTE')
      UNION ALL SELECT 'app_execute_store_chunk_embedding', has_function_privilege('aegis_app', 'aegis_authority.store_chunk_embedding(uuid,uuid,text,text,text)', 'EXECUTE')
      UNION ALL SELECT 'app_read_keys', has_table_privilege('aegis_app', 'aegis_authority.keys', 'SELECT')
      UNION ALL SELECT 'gateway_read_keys', has_table_privilege('aegis_gateway', 'aegis_authority.keys', 'SELECT')
      UNION ALL SELECT 'app_read_config', has_table_privilege('aegis_app', 'aegis_authority.config', 'SELECT')
      UNION ALL SELECT 'app_member_of_fixture', pg_has_role('aegis_app', 'aegis_fixture', 'MEMBER')
      UNION ALL SELECT 'gateway_member_of_fixture', pg_has_role('aegis_gateway', 'aegis_fixture', 'MEMBER')
      UNION ALL SELECT 'owner_can_login', (SELECT rolcanlogin FROM pg_roles WHERE rolname = 'aegis_authority_owner')
      UNION ALL SELECT 'owner_superuser', (SELECT rolsuper FROM pg_roles WHERE rolname = 'aegis_authority_owner')
      UNION ALL SELECT 'owner_bypassrls', (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'aegis_authority_owner')`);
    const byName = Object.fromEntries(checks.rows.map((row) => [row.check_name, row.allowed]));
    expect(byName).toEqual({
      gateway_insert_events: false, gateway_select_memberships: false, app_insert_chunk_embeddings: false, app_read_keys: false,
      gateway_read_keys: false, app_read_config: false, app_member_of_fixture: false, gateway_member_of_fixture: false,
      owner_can_login: false, owner_superuser: false, owner_bypassrls: false,
      app_insert_embedding_column: false, app_execute_embeddable_chunk: false, app_execute_store_chunk_embedding: true,
    });
    const publicExec = await db.pool.query<{ signature: string }>(`
      SELECT p.oid::regprocedure::text AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('aegis_authority') AND has_function_privilege('public', p.oid, 'EXECUTE')`);
    expect(publicExec.rows).toEqual([]);
  }, 180000);
});
