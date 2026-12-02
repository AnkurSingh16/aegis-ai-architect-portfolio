import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { Pool, type QueryResultRow } from 'pg';
import { migrateDatabase } from '../storage/migrations.js';

// B1.4 effective catalogue capture. Runs against the disposable CI database after all migrations. It prints one sanitised JSON document
// between markers so that the exact-head CI log is the evidence. It reads catalogue metadata only: no key material, no passwords, no
// connection strings and no row data are queried.

const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const password = process.env.DATABASE_APP_PASSWORD;
const ingestionPassword = process.env.DATABASE_INGEST_PASSWORD;
if (!adminUrl || !password || !ingestionPassword) throw new Error('Set isolated PostgreSQL test URLs and role passwords for real PostgreSQL tests.');

const SCHEMAS = ['aegis', 'aegis_authority', 'aegis_crypto'];
const admin = new Pool({ connectionString: adminUrl, max: 1 });

beforeAll(async () => { await migrateDatabase(adminUrl, password, ingestionPassword); });
afterAll(async () => { await admin.end(); });

async function rows<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await admin.query<T>(sql, params)).rows;
}

describe('effective catalogue (sanitised, CI-retrieved)', () => {
  it('captures roles, memberships, RLS, policies, grants, functions, schemas, triggers and extensions', async () => {
    const roles = await rows(`SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolinherit, rolcreaterole, rolcreatedb, rolreplication
      FROM pg_roles WHERE rolname LIKE 'aegis%' ORDER BY rolname`);
    const memberships = await rows(`SELECT r.rolname AS role, m.rolname AS member, am.admin_option, am.inherit_option, am.set_option
      FROM pg_auth_members am JOIN pg_roles r ON r.oid = am.roleid JOIN pg_roles m ON m.oid = am.member
      WHERE r.rolname LIKE 'aegis%' OR m.rolname LIKE 'aegis%' ORDER BY 1, 2`);
    const tables = await rows(`SELECT n.nspname AS schema, c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
      pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p') ORDER BY 1, 2`, [SCHEMAS]);
    const policies = await rows(`SELECT schemaname AS schema, tablename AS table, policyname AS policy, permissive, roles, cmd, qual AS using_predicate,
      with_check AS with_check_predicate FROM pg_policies WHERE schemaname = ANY($1::text[]) ORDER BY 1, 2, 3`, [SCHEMAS]);
    const tableGrants = await rows(`SELECT n.nspname AS schema, c.relname AS table,
        CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type, a.is_grantable
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
      WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p', 'v', 'S') ORDER BY 1, 2, 3, 4`, [SCHEMAS]);
    const columnGrants = await rows(`SELECT n.nspname AS schema, c.relname AS table, att.attname AS column,
        CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type
      FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace,
        aclexplode(att.attacl) a
      WHERE n.nspname = ANY($1::text[]) AND att.attnum > 0 AND NOT att.attisdropped ORDER BY 1, 2, 3, 4, 5`, [SCHEMAS]);
    const functions = await rows<{ schema: string; signature: string; owner: string; security_definer: boolean; volatility: string; config: string[] | null }>(`SELECT n.nspname AS schema, p.oid::regprocedure::text AS signature, pg_get_userbyid(p.proowner) AS owner,
        p.prosecdef AS security_definer, p.provolatile AS volatility, p.proconfig AS config
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ANY($1::text[]) ORDER BY 1, 2`, [SCHEMAS]);
    const executeGrants = await rows(`SELECT n.nspname AS schema, p.oid::regprocedure::text AS signature,
        CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace, aclexplode(p.proacl) a
      WHERE n.nspname = ANY($1::text[]) AND a.privilege_type = 'EXECUTE' ORDER BY 1, 2, 3`, [SCHEMAS]);
    const schemas = await rows(`SELECT n.nspname AS schema, pg_get_userbyid(n.nspowner) AS owner FROM pg_namespace n
      WHERE n.nspname = ANY($1::text[]) OR n.nspname = 'public' ORDER BY 1`, [[...SCHEMAS, 'public']]);
    const schemaGrants = await rows(`SELECT n.nspname AS schema, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
        a.privilege_type FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = ANY($1::text[]) ORDER BY 1, 2, 3`, [[...SCHEMAS, 'public']]);
    const triggers = await rows(`SELECT n.nspname AS schema, c.relname AS table, t.tgname AS trigger, t.tgenabled AS enabled,
        p.oid::regprocedure::text AS function FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid WHERE NOT t.tgisinternal AND n.nspname = ANY($1::text[]) ORDER BY 1, 2, 3`, [SCHEMAS]);
    const extensions = await rows(`SELECT e.extname AS name, e.extversion AS version, n.nspname AS schema FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY 1`);
    const configuration = await rows<{ key_rows: number }>(`SELECT count(*)::int AS key_rows FROM aegis_authority.keys`);
    const applied = await rows<{ version: string }>('SELECT version FROM aegis_migrations.versions ORDER BY version');
    const sections: Record<string, unknown[]> = { roles, memberships, tables, policies, tableGrants, columnGrants, functions, executeGrants,
      schemas, schemaGrants, triggers, extensions, applied: applied.map((r) => ({ version: r.version })),
      authorityKeyRowCount: [{ rows: configuration[0].key_rows }] };
    // One short line per row. A single very long console line was dropped from the CI log, so each row is emitted on its own line.
    console.log('AEGIS_CATALOGUE_BEGIN');
    for (const [section, list] of Object.entries(sections)) {
      for (const row of list) console.log(`AEGIS_CATALOGUE_ROW ${JSON.stringify({ section, row })}`);
    }
    console.log('AEGIS_CATALOGUE_END');
    expect(policies.length).toBeGreaterThan(0);
    expect(functions.some((f) => /verify_assertion/.test(f.signature))).toBe(true);
  });
});
