import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createDatabasePool } from '../storage/database.js';
import { migrateDatabase } from '../storage/migrations.js';
import { authorisedRunner, type VerifiedIdentity } from '../auth/authority-session.js';
import { provisionWorkflowMember, registerRateLimitBucket, setRateLimitPolicy } from '../workflow/workflow-test-authority.js';
import { createPostgresRateLimiter } from './postgres-rate-limiter.js';

// Real PostgreSQL checks for the shared rate limiter: atomicity across concurrent takes, refill, tenant isolation (including
// authorisation), bounded rows, and failure handling. Capacity and refill live in the database policy; tests that need other values set
// the policy through the administrator connection and restore it. The limits here are test values, not production values.
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl || !runtimeUrl) throw new Error('Set TEST_DATABASE_ADMIN_URL and TEST_DATABASE_URL for real PostgreSQL tests.');

const admin = new Pool({ connectionString: adminUrl, max: 2 });
const pool = createDatabasePool(runtimeUrl, 12);
const tenantA = randomUUID();
const tenantB = randomUUID();
let memberA: VerifiedIdentity;
let memberB: VerifiedIdentity;

/** A fresh registered bucket key. Keys are provisioned by the administrator; the runtime role cannot create one. */
async function bucket(prefix: string): Promise<string> {
  const key = `${prefix}-${randomUUID().slice(0, 8)}`;
  await registerRateLimitBucket(admin, key);
  return key;
}

const rowCount = async (tenantId: string, key: string): Promise<string> =>
  (await admin.query<{ n: string }>('SELECT count(*)::text AS n FROM aegis.rate_limit_buckets WHERE tenant_id = $1 AND bucket_key = $2', [tenantId, key])).rows[0]!.n;

beforeAll(async () => {
  await migrateDatabase(adminUrl, process.env.DATABASE_APP_PASSWORD ?? '', process.env.DATABASE_INGEST_PASSWORD ?? '');
  await admin.query("INSERT INTO aegis.tenants (id, name) VALUES ($1, 'Synthetic North'), ($2, 'Synthetic South')", [tenantA, tenantB]);
  memberA = await provisionWorkflowMember(admin, tenantA, 'reader', 'limiter-a');
  memberB = await provisionWorkflowMember(admin, tenantB, 'reader', 'limiter-b');
});

afterAll(async () => {
  await admin.query('DELETE FROM aegis.rate_limit_buckets WHERE tenant_id = ANY($1::uuid[])', [[tenantA, tenantB]]).catch(() => undefined);
  await Promise.all([pool.end(), admin.end()]);
});

describe('shared rate limiter in PostgreSQL', () => {
  it('spends exactly the burst when many workers race for it at once', async () => {
    const restore = await setRateLimitPolicy(admin, 5, 0.0001);
    try {
      const limiter = createPostgresRateLimiter(pool);
      const agent = await bucket('race');
      const results = await Promise.all(Array.from({ length: 20 }, () => limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA })));
      expect(results.filter(Boolean)).toHaveLength(5);
    } finally { await restore(); }
  });

  it('refills from the database clock, so a denied caller succeeds after enough time', async () => {
    const restore = await setRateLimitPolicy(admin, 1, 0.5);
    try {
      const limiter = createPostgresRateLimiter(pool);
      const agent = await bucket('refill');
      expect(await limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA })).toBe(true);
      expect(await limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA })).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 2100));
      expect(await limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA })).toBe(true);
    } finally { await restore(); }
  });

  it('ignores a caller-supplied time: the database clock decides the refill', async () => {
    const restore = await setRateLimitPolicy(admin, 1, 0.0001);
    try {
      const limiter = createPostgresRateLimiter(pool);
      const agent = await bucket('clock');
      expect(await limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA })).toBe(true);
      const farFuture = new Date(Date.now() + 365 * 24 * 3600 * 1000);
      expect(await limiter.take({ tenantId: tenantA, agentId: agent, now: farFuture, identity: memberA })).toBe(false);
    } finally { await restore(); }
  });

  it('isolates tenants: one tenant exhausting an agent does not limit another tenant', async () => {
    const restore = await setRateLimitPolicy(admin, 1, 0.0001);
    try {
      const limiter = createPostgresRateLimiter(pool);
      const agent = await bucket('iso');
      expect(await limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA })).toBe(true);
      expect(await limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA })).toBe(false);
      expect(await limiter.take({ tenantId: tenantB, agentId: agent, now: new Date(), identity: memberB })).toBe(true);
    } finally { await restore(); }
  });

  it('keeps one row per tenant and agent, however many calls arrive', async () => {
    const restore = await setRateLimitPolicy(admin, 3, 0.0001);
    try {
      const limiter = createPostgresRateLimiter(pool);
      const agent = await bucket('rows');
      for (let i = 0; i < 10; i += 1) await limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA });
      expect(await rowCount(tenantA, agent)).toBe('1');
    } finally { await restore(); }
  });

  it('keeps buckets apart across tenants, and the runtime role cannot read or write the table at all', async () => {
    const limiter = createPostgresRateLimiter(pool);
    const agent = await bucket('rls');
    await limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA });
    expect(await rowCount(tenantA, agent)).toBe('1');
    expect(await rowCount(tenantB, agent)).toBe('0');
    // Even a member of the owning tenant has no table privilege under the application login.
    await expect(authorisedRunner(pool, memberA)(tenantA, 'workflow_read', (client) =>
      client.query('SELECT count(*) FROM aegis.rate_limit_buckets WHERE bucket_key = $1', [agent]))).rejects.toMatchObject({ code: '42501' });
    await expect(authorisedRunner(pool, memberB)(tenantB, 'workflow_read', (client) =>
      client.query("INSERT INTO aegis.rate_limit_buckets (tenant_id, bucket_key, tokens, updated_at) VALUES ($1, $2, 100, now())", [tenantB, agent]))).rejects.toMatchObject({ code: '42501' });
  });

  it('refuses a bucket key the administrator has not registered, and creates no row for it', async () => {
    const limiter = createPostgresRateLimiter(pool);
    const agent = `unregistered-${randomUUID().slice(0, 8)}`;
    await expect(limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberA })).rejects.toMatchObject({ code: '42501' });
    expect(await rowCount(tenantA, agent)).toBe('0');
  });

  it('refuses an identity that is not a member of the tenant it names', async () => {
    const limiter = createPostgresRateLimiter(pool);
    const agent = await bucket('foreign');
    await expect(limiter.take({ tenantId: tenantA, agentId: agent, now: new Date(), identity: memberB })).rejects.toMatchObject({ code: '42501' });
    expect(await rowCount(tenantA, agent)).toBe('0');
  });

  it('requires a verified identity, so a caller cannot take a token anonymously', async () => {
    const limiter = createPostgresRateLimiter(pool);
    await expect(limiter.take({ tenantId: tenantA, agentId: 'triage-agent', now: new Date() })).rejects.toThrow('rate limit requires a verified identity');
  });

  it('rejects an oversized agent id before any database work, so no row can be created with it', async () => {
    const limiter = createPostgresRateLimiter(pool);
    await expect(limiter.take({ tenantId: tenantA, agentId: 'x'.repeat(129), now: new Date(), identity: memberA })).rejects.toThrow(RangeError);
  });

  it('propagates a database failure, so the caller can fail closed', async () => {
    const failing = createPostgresRateLimiter({ connect: async () => { throw new Error('database unavailable'); } } as unknown as Pool);
    await expect(failing.take({ tenantId: tenantA, agentId: 'agent', now: new Date(), identity: memberA })).rejects.toThrow('database unavailable');
  });
});
