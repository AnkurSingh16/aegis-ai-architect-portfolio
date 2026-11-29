import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { migrateDatabase, migrationsDirectory } from './migrations.js';
import { principalDigest } from '../investigation/gateway.js';

// Explicit upgrade evidence (not a count assertion). Each case creates a disposable database, migrates it to a named baseline, seeds
// pre-existing data, upgrades to the head migration set, and checks the data and the effective privileges afterwards. Synthetic data only.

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
const SUBJECT = 'upgrade|reader-1';

function urlFor(database: string): string {
  const url = new URL(adminUrl!);
  url.pathname = `/${database}`;
  return url.toString();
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

afterAll(async () => {
  for (const p of pools) await p.end().catch(() => undefined);
  for (const name of created) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
  for (const dir of workDirs) await rm(dir, { recursive: true, force: true });
  await admin.end();
});

const baselines = [
  ['027', '027_cryptographic_authority_foundation.sql'],
  ['028', '028_verified_authority_enforcement.sql'],
  ['029', '029_verified_authority_corrections.sql'],
  ['030', '030_verified_authority_gateway_events.sql'],
] as const;

describe.each(baselines)('explicit upgrade from migration %s to the head', (_label, file) => {
  it('preserves existing memberships and historical execution ownership, and reaches the head with the intended privileges', async () => {
    const db = await freshDatabase();
    const before = await directoryUpTo(file);
    expect(await migrateDatabase(db.url, appPassword, ingestPassword, before)).toBeGreaterThan(0);
    await db.pool.query(`INSERT INTO aegis.tenants (id, name) VALUES ($1, 'Synthetic North') ON CONFLICT (id) DO NOTHING`, [NORTH]);
    await db.pool.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, 'reader')`, [ISSUER, SUBJECT, NORTH]);
    // A historical supported execution, created before the upgrade. Its owner is identified only by the principal reference.
    const historicalRef = principalDigest(ISSUER, SUBJECT);
    const execution = await db.pool.query<{ execution_id: string }>(
      `INSERT INTO aegis.agent_executions (tenant_id, idempotency_key, principal_ref, principal_scopes, root_agent, max_depth, max_delegations,
         max_steps, grant_ttl_seconds, max_attempts) VALUES ($1, $2, $3, $4, 'orchestrator', 2, 3, 12, 300, 10) RETURNING execution_id`,
      [NORTH, `upgrade-${randomUUID()}`, historicalRef, ['case:read', 'document:read']]);
    const executionId = execution.rows[0].execution_id;
    // A synthetic support case created before the upgrade must survive it unchanged.
    const caseId = (await db.pool.query<{ id: string }>(
      `INSERT INTO aegis.support_cases (tenant_id, synthetic_case_id) VALUES ($1, 'SYNTHETIC-UPGRADE-001') RETURNING id`, [NORTH])).rows[0].id;

    const head = await migrateDatabase(db.url, appPassword, ingestPassword);
    expect(head).toBeGreaterThan(0);

    // Existing data survives the upgrade unchanged.
    expect((await db.pool.query('SELECT synthetic_case_id FROM aegis.support_cases WHERE id = $1', [caseId])).rows)
      .toEqual([{ synthetic_case_id: 'SYNTHETIC-UPGRADE-001' }]);
    expect((await db.pool.query('SELECT subject, role FROM aegis.memberships WHERE issuer = $1', [ISSUER])).rows)
      .toEqual([{ subject: SUBJECT, role: 'reader' }]);
    expect((await db.pool.query('SELECT principal_ref FROM aegis.agent_executions WHERE execution_id = $1', [executionId])).rows)
      .toEqual([{ principal_ref: historicalRef }]);
    expect((await db.pool.query<{ latest: string }>(
      'SELECT version AS latest FROM aegis_migrations.versions ORDER BY version DESC LIMIT 1')).rows[0].latest)
      .toBe('032_verified_authority_least_privilege.sql');
    // Missing-key fail closed: a freshly upgraded database has no authority key rows and no trusted configuration.
    expect((await db.pool.query('SELECT count(*)::int AS n FROM aegis_authority.keys')).rows[0].n).toBe(0);
    expect((await db.pool.query('SELECT count(*)::int AS n FROM aegis_authority.config')).rows[0].n).toBe(0);
    // The historical principal reference is still the digest the database derives for that issuer and subject.
    expect((await db.pool.query<{ ref: string }>(
      `SELECT encode(aegis_crypto.digest(convert_to($1, 'UTF8'), 'sha256'), 'hex') AS ref`, [`principal-v1|${ISSUER}|${SUBJECT}`])).rows[0].ref)
      .toBe(historicalRef);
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
