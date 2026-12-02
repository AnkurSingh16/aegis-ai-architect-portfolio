import { randomBytes, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { signAssertion, type AssertionFields } from './db-authority-assertion.js';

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


/**
 * TEST ONLY. Builds an assertion for the CURRENT transaction WITHOUT the signer's login check, so that tests can prove the database refuses a
 * misused assertion on its own. It uses the same canonical encoding and the given key. Never used by application code.
 */
export async function assertionForTest(client: PoolClient, options: {
  identity: { issuer: string; subject: string; scopes: ReadonlySet<string>; expiresAt: number };
  tenantId: string;
  purpose: AssertionFields['purpose'];
  signer: { keyId: string; key: Buffer; audience: string };
}): Promise<string> {
  const bound = (await client.query<{ txid: string; pid: number; now: string; login: string }>(
    `SELECT pg_current_xact_id()::text AS txid, pg_backend_pid() AS pid,
            floor(extract(epoch FROM clock_timestamp()))::bigint::text AS now, session_user::text AS login`)).rows[0];
  const now = Number(bound.now);
  const scopes = ['read:cases', 'write:cases'].filter((scope) => options.identity.scopes.has(scope));
  const fields: AssertionFields = {
    keyId: options.signer.keyId, issuer: options.identity.issuer, subject: options.identity.subject, tenantId: options.tenantId,
    scopeCeiling: scopes.sort(), purpose: options.purpose, audience: options.signer.audience, runtimeLogin: bound.login,
    transactionId: bound.txid, backendPid: bound.pid, issuedAt: now, expiresAt: Math.min(now + 300, options.identity.expiresAt),
    assertionId: randomUUID(),
  };
  return signAssertion(fields, options.signer.key);
}
