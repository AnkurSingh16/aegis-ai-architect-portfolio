import type { Pool, PoolClient } from 'pg';
import { validateCaseId } from '../storage/models.js';
import { AuthorizationError, requireScope, type Permission, type VerifiedPrincipal } from './token.js';
import { applicationSigner, bindAuthority, boundRole, type AuthorityPurpose } from './authority-session.js';

/**
 * Authorization and case queries share one REPEATABLE READ transaction on one checked-out connection. Authority is established inside that
 * transaction: the application signs an assertion bound to this transaction, backend and login, and the database re-verifies it and reads
 * actual membership on every protected statement. No raw principal, tenant or access-mode setting grants access.
 * The transaction-local tenant setting below is kept only for remaining raw-setting policies outside this milestone's scope (B1.5). The
 * policies replaced in migration 028 do not read it.
 */
export async function withAuthenticatedTransaction<T>(pool: Pool, principal: VerifiedPrincipal,
  requestedTenant: string, permission: Permission, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  requireScope(principal, permission);
  const tenantId = validateCaseId(requestedTenant);
  const purpose: AuthorityPurpose = permission === 'write:cases' ? 'case_write' : 'case_read';
  // Fail closed: a missing or malformed signing configuration throws before any connection is used.
  const signer = applicationSigner();
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await bindAuthority(client, { identity: principal, tenantId, purpose, signer });
    const role = await boundRole(client, purpose);
    // The database grants case_write only to operators; the application repeats the rule so that a mismatch fails closed here too.
    if (role === undefined || (purpose === 'case_write' && role !== 'operator')) throw new AuthorizationError(403);
    await client.query("SELECT set_config('aegis.tenant_id', $1, true)", [tenantId]);
    const value = await operation(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}
