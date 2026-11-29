import type { Pool } from 'pg';
import { withBoundTransaction, type VerifiedIdentity } from '../auth/authority-session.js';
import type { TenantQueryable } from '../security/tool-approval-store.js';
import { storeChunkEmbeddings } from './vector-retrieval.js';

/**
 * Test helper only. Stores embeddings through the production operation (storeChunkEmbeddings -> store_chunk_embedding) under a signed,
 * transaction-bound embedding_write assertion issued for the real application login. It never uses a raw tenant setting or the
 * administrator connection. The identity must hold an operator membership in the tenant (see provisionEmbeddingOperator) and the write scope.
 */
export async function storeEmbeddingsAsOperator(runtime: Pool, identity: VerifiedIdentity, tenantId: string,
  rows: readonly { chunkId: string; vector: readonly number[] }[]): Promise<number> {
  return withBoundTransaction(runtime, identity, tenantId, 'embedding_write',
    (client) => storeChunkEmbeddings(client as unknown as TenantQueryable, tenantId, rows));
}

/** Test provisioning in the disposable CI database: an operator membership for a synthetic identity, idempotent. */
export async function provisionEmbeddingOperator(admin: Pool, identity: VerifiedIdentity, tenantId: string): Promise<void> {
  await admin.query(`INSERT INTO aegis.memberships (issuer, subject, tenant_id, role)
    SELECT $1, $2, $3, 'operator' WHERE NOT EXISTS (SELECT 1 FROM aegis.memberships WHERE issuer = $1 AND subject = $2 AND tenant_id = $3)`,
  [identity.issuer, identity.subject, tenantId]);
}
