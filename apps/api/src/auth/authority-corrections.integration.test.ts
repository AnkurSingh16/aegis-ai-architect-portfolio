import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { resolveFixture } from '../storage/config.js';
import { createDatabasePool, withSignedFixtureTransaction, FIXTURE_ISSUER, FIXTURE_SUBJECT } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { roleUrl } from '../orchestration/messaging/testing/support.js';
import { principalDigest, INVESTIGATION_LIMITS, INVESTIGATION_SCOPES, submitInvestigation, type Principal } from '../investigation/gateway.js';
import { applicationSigner, boundRunner, bindAuthority, boundRole, fixtureSigner, withBoundTransaction, type VerifiedIdentity } from './authority-session.js';
import { APP_KEY_ID, provisionFixtureAuthority } from './authority-test-provisioning.js';
import { AuthorizationError } from './token.js';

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

beforeAll(async () => {
  await migrateDatabase(adminUrl, password, ingestionPassword);
  await provisionFixtureAuthority(adminUrl, [north.tenantId, south.tenantId]);
  await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES
    ($1, $2, $3, 'reader'), ($1, $4, $3, 'reader'), ($1, $5, $3, 'operator'), ($6, $2, $3, 'reader')`,
  [issuer, reader, north.tenantId, otherReader, operator, pipeIssuer]);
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

describe('S2 gateway events: a purpose creates only its own event, for the verified principal\'s execution', () => {
  it('a read-purpose assertion cannot insert any execution event', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_read', async (client) => {
      expect(await probe(client, `INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, fencing_token)
        VALUES ($1, $2, 'execution_created', 'accepted', NULL, 0)`, [north.tenantId, created.executionId])).toBe('42501');
    });
  });

  it('a create-purpose assertion cannot fabricate a cancellation or an unrelated event; the legitimate creation event is accepted', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_create', async (client) => {
      expect(await probe(client, `INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, actor_instance)
        VALUES ($1, $2, 'cancel_requested', 'accepted', 'requested', $3)`, [north.tenantId, created.executionId, principalDigest(issuer, reader)])).toBe('42501');
      expect(await probe(client, `INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, fencing_token)
        VALUES ($1, $2, 'succeeded', 'accepted', NULL, 0)`, [north.tenantId, created.executionId])).toBe('42501');
      expect(await probe(client, `INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, fencing_token)
        VALUES ($1, $2, 'execution_created', 'accepted', NULL, 0)`, [north.tenantId, created.executionId])).toBe('accepted');
    });
  });

  it('a cancellation-purpose assertion cannot manufacture an unrelated event, and its legitimate cancellation event is accepted', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    await withBoundTransaction(gateway, identity(reader), north.tenantId, 'investigation_cancel', async (client) => {
      expect(await probe(client, `INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, fencing_token)
        VALUES ($1, $2, 'execution_created', 'accepted', NULL, 0)`, [north.tenantId, created.executionId])).toBe('42501');
      expect(await probe(client, `INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, actor_instance)
        VALUES ($1, $2, 'cancel_requested', 'accepted', 'requested', $3)`, [north.tenantId, created.executionId, principalDigest(issuer, reader)])).toBe('accepted');
    });
  });

  it('a principal cannot attribute a cancellation event to another principal', async () => {
    const created = await submitInvestigation(boundRunner(gateway, identity(reader)), identity(reader), {
      tenantId: north.tenantId, idempotencyKey: randomUUID(), question: 'synthetic question' });
    await withBoundTransaction(gateway, identity(otherReader), north.tenantId, 'investigation_cancel', async (client) => {
      expect(await probe(client, `INSERT INTO aegis.agent_execution_events (tenant_id, execution_id, event_type, outcome, reason, actor_instance)
        VALUES ($1, $2, 'cancel_requested', 'accepted', 'requested', $3)`, [north.tenantId, created.executionId, principalDigest(issuer, reader)])).toBe('42501');
    });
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

  it('the principal reference is the digest of the verified issuer and subject, and the database and gateway agree', async () => {
    const dbRef = (await admin.query<{ ref: string }>(`SELECT encode(aegis_crypto.digest(convert_to($1, 'UTF8'), 'sha256'), 'hex') AS ref`,
      [`principal-v1|${issuer}|${reader}`])).rows[0].ref;
    expect(dbRef).toBe(principalDigest(issuer, reader));
  });
});

describe('embedding authority (embedding_write is narrow and never grants case writes)', () => {
  it('an operator embeds its own tenant chunk; a reader, a case-write assertion and a foreign-tenant chunk are each refused', async () => {
    const vector = `[${Array.from({ length: 768 }, () => 0.5).join(',')}]`;
    const embed = (client: PoolClient, chunk: string, tenant: string) => probe(client,
      `INSERT INTO aegis.chunk_embeddings (chunk_id, tenant_id, model, model_digest, embedding) VALUES ($1, $2, 'synthetic-model', repeat('c', 64), $3::vector)`,
      [chunk, tenant, vector]);
    await withBoundTransaction(app, identity(operator), north.tenantId, 'embedding_write', async (client) => {
      expect(await embed(client, northChunk, north.tenantId)).toBe('accepted');
      expect(await embed(client, southChunk, north.tenantId)).toBe('42501');
    });
    await withBoundTransaction(app, identity(reader), north.tenantId, 'embedding_write', async (client) => {
      expect(await embed(client, northChunk, north.tenantId)).toBe('42501');
    });
    await withBoundTransaction(app, identity(operator), north.tenantId, 'case_write', async (client) => {
      expect(await embed(client, northChunk, north.tenantId)).toBe('42501');
    });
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
      await client.query('SELECT pg_sleep(6)');
      await expect(boundRole(client, 'case_read')).rejects.toMatchObject({ code: '42501' });
    });
  });
});

// The gateway's submit path is exercised end to end as well (it is also covered by the investigation suites).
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
