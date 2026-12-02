import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';

// Runs the operator-owned, read-only role checker against the CI database. This proves the checker runs, stays SELECT-only,
// and prints only catalogue metadata. It does NOT establish any deployed database state; an authorized operator runs the file
// against deployed databases.
const checkerPath = new URL('../../db/operator-checks/deployed-role-attributes.sql', import.meta.url);
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;

/** The checker's statements, without psql meta-commands, SQL comments or blank lines. */
function checkerStatements(): string[] {
  const text = readFileSync(checkerPath, 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') && !line.trim().startsWith('\\'))
    .join('\n');
  return text.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
}

describe('operator deployed-role checker (read-only, metadata only)', () => {
  let admin: Pool;
  beforeAll(() => { admin = new Pool({ connectionString: adminUrl, max: 1 }); });
  afterAll(async () => { await admin.end(); });

  it('contains only SELECT, BEGIN READ ONLY and ROLLBACK statements, and no password, secret or write token', () => {
    const statements = checkerStatements();
    for (const statement of statements) {
      expect(statement).toMatch(/^(SELECT|BEGIN READ ONLY|ROLLBACK)\b/);
      expect(statement).not.toMatch(/\b(insert|update|delete|create|alter|drop|grant|revoke|truncate|copy)\b/i);
      expect(statement).not.toMatch(/pg_authid|pg_shadow|rolpassword|password|conninfo|dbname|user_mapping/i);
    }
  });

  it('runs read-only: the transaction refuses a write (SQLSTATE 25006), and the checker returns only metadata columns', async () => {
    const client = await admin.connect();
    try {
      const rows: Record<string, unknown>[] = [];
      for (const statement of checkerStatements()) {
        const result = await client.query(statement);
        rows.push(...result.rows);
      }
      // Positive controls from the CI catalogue: aegis_app is not a superuser and has no RLS bypass (migration 018 and the runtime role check).
      const app = rows.find((r) => r.kind === 'role' && r.name === 'aegis_app');
      expect(app).toMatchObject({ kind: 'role', name: 'aegis_app', superuser: false, bypass_rls: false });
      // The authority owner owns the aegis_authority definers and is NOBYPASSRLS (migration 027).
      const owner = rows.find((r) => r.kind === 'definer_owner' && r.owner === 'aegis_authority_owner');
      expect(owner).toMatchObject({ owner_superuser: false, owner_bypass_rls: false });
      // Output is metadata only: no password fields and no application columns.
      for (const row of rows) {
        expect(Object.keys(row).some((key) => /password|hash|secret|conn|dsn|url/i.test(key))).toBe(false);
      }

      // Discriminating control: the same read-only mode refuses a write, so the checker's guarantee is enforced by the database.
      await client.query('BEGIN READ ONLY');
      let code: string | undefined;
      try {
        await client.query('UPDATE aegis.workflow_executions SET state = state WHERE false');
      } catch (error) {
        code = (error as { code?: string }).code;
      } finally {
        await client.query('ROLLBACK');
      }
      expect(code).toBe('25006');
    } finally {
      client.release();
    }
  }, 30_000);
});
