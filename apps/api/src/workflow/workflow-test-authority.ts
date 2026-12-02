import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { VerifiedIdentity } from '../auth/authority-session.js';

// TEST ONLY. Synthetic identities for workflow, approval and rate-limit integration tests. Memberships are provisioned through the
// administrator connection in the disposable test database; every authority decision made for these identities is taken by the database.

export const WORKFLOW_TEST_ISSUER = 'https://workflow-authority.synthetic.example/';
const FAR_FUTURE = 4102444800;

/** A synthetic member of a tenant. The subject is unique per call, so files cannot collide. */
export async function provisionWorkflowMember(admin: Pool, tenantId: string, role: 'reader' | 'operator', label: string,
  scopes: readonly string[] = ['read:cases', 'write:cases']): Promise<VerifiedIdentity> {
  const subject = `wf|${label}-${randomUUID()}`;
  await admin.query('INSERT INTO aegis.memberships (issuer, subject, tenant_id, role) VALUES ($1, $2, $3, $4)',
    [WORKFLOW_TEST_ISSUER, subject, tenantId, role]);
  return { issuer: WORKFLOW_TEST_ISSUER, subject, scopes: new Set(scopes), expiresAt: FAR_FUTURE };
}

/** The same subject under a different supported issuer. The database must treat it as a different principal. */
export function sameSubjectOtherIssuer(identity: VerifiedIdentity, issuer: string): VerifiedIdentity {
  return { ...identity, issuer };
}

/** Removes a membership (an administrator action, used to test revocation between transactions). */
export async function revokeWorkflowMember(admin: Pool, identity: VerifiedIdentity, tenantId: string): Promise<void> {
  await admin.query('DELETE FROM aegis.memberships WHERE issuer = $1 AND subject = $2 AND tenant_id = $3',
    [identity.issuer, identity.subject, tenantId]);
}

/** Owner-controlled rate-limit configuration, changed only through the administrator connection in tests. Returns a restore function. */
export async function setRateLimitPolicy(admin: Pool, capacity: number, refillPerSecond: number): Promise<() => Promise<void>> {
  const before = (await admin.query<{ capacity: number; refill_per_second: number }>(
    'SELECT capacity, refill_per_second FROM aegis_authority.rate_limit_policy WHERE policy_id = 1')).rows[0]!;
  await admin.query('UPDATE aegis_authority.rate_limit_policy SET capacity = $1, refill_per_second = $2 WHERE policy_id = 1',
    [capacity, refillPerSecond]);
  return async () => {
    await admin.query('UPDATE aegis_authority.rate_limit_policy SET capacity = $1, refill_per_second = $2 WHERE policy_id = 1',
      [before.capacity, before.refill_per_second]);
  };
}

/** Registers a synthetic rate-limit bucket key (test provisioning in the disposable database). */
export async function registerRateLimitBucket(admin: Pool, bucketKey: string): Promise<void> {
  await admin.query('INSERT INTO aegis_authority.rate_limit_bucket_keys (bucket_key) VALUES ($1) ON CONFLICT (bucket_key) DO NOTHING', [bucketKey]);
}
