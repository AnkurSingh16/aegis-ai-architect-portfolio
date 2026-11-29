import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';

/**
 * TEST ONLY. Provisions the disposable test database with authority keys, the verifier configuration and reserved fixture principals.
 * Key material is random per call, lives only in this process's environment and in the disposable database, and is never printed.
 */
export const TEST_AUDIENCE = 'aegis-ci-database';
export const APP_KEY_ID = 'ci-app-1';
export const FIXTURE_KEY_ID = 'ci-fixture-1';

export async function provisionAuthorityKeys(adminUrl: string): Promise<void> {
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  try {
    const appKey = randomBytes(32);
    const fixtureKey = randomBytes(32);
    await admin.query(`INSERT INTO aegis_authority.keys (key_id, key_material, key_class) VALUES ($1, $2, 'application')
      ON CONFLICT (key_id) DO UPDATE SET key_material = EXCLUDED.key_material, key_class = EXCLUDED.key_class, not_after = NULL`, [APP_KEY_ID, appKey]);
    await admin.query(`INSERT INTO aegis_authority.keys (key_id, key_material, key_class) VALUES ($1, $2, 'fixture')
      ON CONFLICT (key_id) DO UPDATE SET key_material = EXCLUDED.key_material, key_class = EXCLUDED.key_class, not_after = NULL`, [FIXTURE_KEY_ID, fixtureKey]);
    await admin.query(`INSERT INTO aegis_authority.config (singleton, audience, max_clock_skew_seconds) VALUES (true, $1, 5)
      ON CONFLICT (singleton) DO UPDATE SET audience = EXCLUDED.audience, max_clock_skew_seconds = EXCLUDED.max_clock_skew_seconds`, [TEST_AUDIENCE]);
    process.env.AEGIS_AUTHORITY_KEY_ID = APP_KEY_ID;
    process.env.AEGIS_AUTHORITY_KEY = appKey.toString('base64');
    process.env.AEGIS_AUTHORITY_AUDIENCE = TEST_AUDIENCE;
    process.env.AEGIS_FIXTURE_AUTHORITY_KEY_ID = FIXTURE_KEY_ID;
    process.env.AEGIS_FIXTURE_AUTHORITY_KEY = fixtureKey.toString('base64');
    process.env.AEGIS_FIXTURE_AUTHORITY_AUDIENCE = TEST_AUDIENCE;
  } finally {
    await admin.end();
  }
}

/** Reserved synthetic fixture principals for the given synthetic tenants, each with an operator membership. Administrator-provisioned. */
export async function provisionFixtureAuthority(adminUrl: string, tenantIds: readonly string[]): Promise<void> {
  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  try {
    for (const tenantId of tenantIds) {
      await admin.query(`INSERT INTO aegis_authority.fixture_principals (issuer, subject, tenant_id) VALUES ('urn:aegis:fixture', 'synthetic-fixture|cli-operator', $1)
        ON CONFLICT DO NOTHING`, [tenantId]);
      await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ('urn:aegis:fixture', 'synthetic-fixture|cli-operator', $1, 'operator')
        ON CONFLICT (issuer, subject, tenant_id) DO UPDATE SET role = 'operator'`, [tenantId]);
      // C4: the CI fixture key is explicitly granted the case purposes for each provisioned synthetic tenant, and nothing else.
      for (const purpose of ['case_read', 'case_write']) {
        await admin.query(`INSERT INTO aegis_authority.fixture_grants (key_id, issuer, subject, tenant_id, purpose)
          VALUES ($1, 'urn:aegis:fixture', 'synthetic-fixture|cli-operator', $2, $3) ON CONFLICT DO NOTHING`, [FIXTURE_KEY_ID, tenantId, purpose]);
      }
    }
  } finally {
    await admin.end();
  }
}

