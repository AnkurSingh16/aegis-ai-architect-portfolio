import { bindAuthority, boundRole, fixtureSigner, type AuthorityPurpose, type VerifiedIdentity } from '../auth/authority-session.js';
import { Pool, type PoolClient } from 'pg';
import { localDatabaseUrl, type DevelopmentFixture } from './config.js';

export function createDatabasePool(url: string, max = 4): Pool {
  const pool = new Pool({ connectionString: localDatabaseUrl(url), max, connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000, statement_timeout: 5000, application_name: 'aegis-local-cases' });
  // Idle connection errors must not crash the process or print connection details.
  pool.on('error', () => console.error(JSON.stringify({ event: 'database.connection_error' })));
  return pool;
}

/** Fail closed if credentials accidentally point at an administrator or table owner. */
export async function verifyRuntimeRole(pool: Pool): Promise<void> {
  const result = await pool.query<{ safe: boolean }>(`
    WITH expected_tables(name) AS (VALUES
      ('tenants'), ('support_cases'), ('audit_events'), ('memberships'), ('documents'), ('document_chunks'), ('case_reviews'), ('tool_approvals'), ('workflow_executions'), ('workflow_checkpoints'), ('chunk_embeddings'), ('rate_limit_buckets'), ('agent_registrations'), ('agent_executions'), ('agent_delegations'), ('agent_grants'), ('agent_execution_events'), ('agent_outbox'), ('agent_inbox'), ('agent_message_events'), ('agent_outbox_actions'),
      ('agent_database_roles'), ('investigation_requests'), ('investigation_results'), ('investigation_candidates')),
    aegis_tables AS (
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'aegis' AND c.relkind IN ('r', 'p', 'f')
    )
    SELECT current_user = 'aegis_app' AND session_user = 'aegis_app'
      AND NOT r.rolsuper AND NOT r.rolbypassrls AND NOT r.rolcreaterole
      AND NOT r.rolcreatedb AND NOT r.rolinherit AND NOT r.rolreplication
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid OR roleid = r.oid)
      AND NOT has_schema_privilege(current_user, 'aegis', 'CREATE')
      AND NOT has_schema_privilege(current_user, 'public', 'CREATE')
      AND NOT has_database_privilege(current_user, current_database(), 'CREATE')
      AND NOT has_table_privilege(current_user, 'aegis.memberships', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(current_user, 'aegis.memberships', 'INSERT,UPDATE,REFERENCES')
      AND (SELECT count(*) = 25 AND bool_and(t.relrowsecurity AND t.relforcerowsecurity AND t.relowner <> r.oid)
        FROM aegis_tables t JOIN expected_tables e ON e.name = t.relname)
      -- Migrations 033 and 034: no direct application access to rate-limit buckets or policy; takes go through take_rate_token only.
      AND NOT has_table_privilege(current_user, 'aegis.rate_limit_buckets', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(current_user, 'aegis.rate_limit_buckets', 'INSERT,UPDATE,REFERENCES')
      AND NOT has_table_privilege(current_user, 'aegis_authority.rate_limit_policy', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_table_privilege(current_user, 'aegis_authority.rate_limit_bucket_keys', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_table_privilege(current_user, 'aegis_authority.workflow_lease_capabilities', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY[
          'aegis_authority.workflow_create_execution(text,integer,text)',
          'aegis_authority.workflow_claim(uuid,text,integer)',
          'aegis_authority.approval_request(uuid,text,text,timestamptz,text)',
          'aegis_authority.approval_decide(uuid,text)',
          'aegis_authority.approval_consume(uuid,uuid,text,text,text)',
          'aegis_authority.take_rate_token(text)',
          'aegis_authority.workflow_recoverable(uuid)']) AS sig(s)
        CROSS JOIN LATERAL (SELECT to_regprocedure(sig.s) AS oid) r
        LEFT JOIN pg_proc p ON p.oid = r.oid
        WHERE p.oid IS NULL OR p.proowner IS DISTINCT FROM 'aegis_authority_owner'::regrole OR NOT p.prosecdef
          OR NOT (p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'])
          OR NOT has_function_privilege(current_user, p.oid, 'EXECUTE')
          OR EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
                      WHERE x.privilege_type = 'EXECUTE'
                        AND x.grantee NOT IN (0, 'aegis_app'::regrole::oid, 'aegis_authority_owner'::regrole::oid)))
      AND NOT EXISTS (SELECT 1 FROM pg_proc p
        WHERE p.proname = 'workflow_find_start' AND p.pronamespace = 'aegis_authority'::regnamespace)
      AND NOT has_function_privilege(current_user, 'aegis.workflow_execution_guard()', 'EXECUTE')
      AND has_function_privilege(current_user, 'aegis_authority.workflow_recoverable(uuid)', 'EXECUTE')
      AND NOT has_function_privilege(current_user, 'aegis.workflow_execution_guard()', 'EXECUTE')
      -- Migration 035: the lease-liveness check is an internal definer helper, not a runtime operation.
      AND NOT has_function_privilege(current_user, 'aegis_authority.approval_lease_live(uuid,uuid,text,text)', 'EXECUTE')
      AND NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.proname = 'approval_request' AND p.pronargs = 4)
      AND NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.proname = 'approval_consume' AND p.pronargs = 4)
      AND NOT EXISTS (SELECT 1 FROM expected_tables e WHERE NOT EXISTS
        (SELECT 1 FROM aegis_tables t WHERE t.relname = e.name))
      AND NOT EXISTS (SELECT 1 FROM aegis_tables t WHERE NOT EXISTS
        (SELECT 1 FROM expected_tables e WHERE e.name = t.relname))
      AND has_table_privilege(current_user, 'aegis.tenants', 'SELECT')
      AND has_table_privilege(current_user, 'aegis.support_cases', 'SELECT')
      AND has_table_privilege(current_user, 'aegis.audit_events', 'SELECT')
      AND has_table_privilege(current_user, 'aegis.memberships', 'SELECT')
      AND has_table_privilege(current_user, 'aegis.documents', 'SELECT')
      AND has_table_privilege(current_user, 'aegis.document_chunks', 'SELECT')
      AND NOT has_table_privilege(current_user, 'aegis.tenants', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_table_privilege(current_user, 'aegis.audit_events', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_table_privilege(current_user, 'aegis.memberships', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(current_user, 'aegis.tenants', 'INSERT,UPDATE,REFERENCES')
      AND NOT has_any_column_privilege(current_user, 'aegis.audit_events', 'INSERT,UPDATE,REFERENCES')
      AND NOT has_table_privilege(current_user, 'aegis.support_cases', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND has_column_privilege(current_user, 'aegis.support_cases', 'tenant_id', 'INSERT')
      AND has_column_privilege(current_user, 'aegis.support_cases', 'synthetic_case_id', 'INSERT')
      AND has_column_privilege(current_user, 'aegis.support_cases', 'status', 'UPDATE')
      AND NOT EXISTS (SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = 'aegis.support_cases'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND ((has_column_privilege(current_user, a.attrelid, a.attnum, 'INSERT')
              AND a.attname NOT IN ('tenant_id', 'synthetic_case_id'))
            OR (has_column_privilege(current_user, a.attrelid, a.attnum, 'UPDATE') AND a.attname <> 'status')
            OR has_column_privilege(current_user, a.attrelid, a.attnum, 'REFERENCES')))
      AND NOT has_table_privilege(current_user, 'aegis.documents', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_table_privilege(current_user, 'aegis.document_chunks', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(current_user, 'aegis.documents', 'INSERT,UPDATE,REFERENCES')
      AND NOT has_any_column_privilege(current_user, 'aegis.document_chunks', 'INSERT,UPDATE,REFERENCES')
      AND has_table_privilege(current_user, 'aegis.case_reviews', 'SELECT')
      AND NOT has_table_privilege(current_user, 'aegis.case_reviews', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(current_user, 'aegis.case_reviews', 'UPDATE,REFERENCES')
      AND has_table_privilege(current_user, 'aegis.tool_approvals', 'SELECT')
      AND has_table_privilege(current_user, 'aegis.chunk_embeddings', 'SELECT')
      AND NOT has_table_privilege(current_user, 'aegis.chunk_embeddings', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      -- Migration 031 removed direct embedding writes. The only write path is the store_chunk_embedding definer operation below.
      AND NOT has_any_column_privilege(current_user, 'aegis.chunk_embeddings', 'INSERT,UPDATE,REFERENCES')
      AND has_function_privilege(current_user, 'aegis_authority.store_chunk_embedding(uuid,uuid,text,text,text)', 'EXECUTE')
      AND NOT has_function_privilege(current_user, 'aegis_authority.embeddable_chunk(uuid,uuid)', 'EXECUTE')
      AND NOT pg_has_role(current_user, 'aegis_authority_owner', 'MEMBER')
      AND (SELECT p.proowner = 'aegis_authority_owner'::regrole AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
        FROM pg_proc p WHERE p.oid = 'aegis_authority.store_chunk_embedding(uuid,uuid,text,text,text)'::regprocedure)
      AND NOT EXISTS (SELECT 1 FROM pg_proc p, LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
        WHERE p.oid = 'aegis_authority.store_chunk_embedding(uuid,uuid,text,text,text)'::regprocedure
          AND x.grantee = 0 AND x.privilege_type = 'EXECUTE')
      AND NOT has_any_column_privilege(current_user, 'aegis.chunk_embeddings', 'UPDATE,REFERENCES')
      AND has_table_privilege(current_user, 'aegis.workflow_executions', 'SELECT')
      AND NOT has_table_privilege(current_user, 'aegis.workflow_executions', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(current_user, 'aegis.workflow_executions', 'INSERT,REFERENCES')
      AND has_column_privilege(current_user, 'aegis.workflow_executions', 'lease_owner', 'UPDATE')
      AND has_column_privilege(current_user, 'aegis.workflow_executions', 'recovery_reason', 'UPDATE')
      AND NOT has_column_privilege(current_user, 'aegis.workflow_executions', 'tenant_id', 'UPDATE')
      AND NOT has_column_privilege(current_user, 'aegis.workflow_executions', 'idempotency_key', 'UPDATE')
      AND NOT has_column_privilege(current_user, 'aegis.workflow_executions', 'correlation_id', 'UPDATE')
      AND NOT has_column_privilege(current_user, 'aegis.workflow_executions', 'max_attempts', 'UPDATE')
      AND NOT has_column_privilege(current_user, 'aegis.workflow_executions', 'started_by_ref', 'UPDATE')
      AND NOT has_column_privilege(current_user, 'aegis.workflow_executions', 'started_by_subject', 'UPDATE')
      AND NOT has_column_privilege(current_user, 'aegis.workflow_executions', 'cancel_requested_by_ref', 'UPDATE')
      AND NOT has_column_privilege(current_user, 'aegis.workflow_executions', 'recovery_by_ref', 'UPDATE')
      AND NOT has_column_privilege(current_user, 'aegis.workflow_executions', 'recovery_by_subject', 'UPDATE')
      AND has_table_privilege(current_user, 'aegis.workflow_checkpoints', 'SELECT')
      AND NOT has_table_privilege(current_user, 'aegis.workflow_checkpoints', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(current_user, 'aegis.workflow_checkpoints', 'INSERT,UPDATE,REFERENCES')
      AND has_table_privilege(current_user, 'aegis.tool_approvals', 'SELECT')
      AND NOT has_table_privilege(current_user, 'aegis.tool_approvals', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(current_user, 'aegis.tool_approvals', 'INSERT,UPDATE,REFERENCES')
      AND NOT EXISTS (SELECT 1 FROM pg_class c, LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) x
        WHERE c.oid = 'aegis.case_reviews'::regclass AND x.grantee = 0)
      AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'aegis.case_reviews'::regclass
        AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
        AND EXISTS (SELECT 1 FROM aclexplode(a.attacl) x WHERE x.grantee = 0))
      AND has_column_privilege(current_user, 'aegis.case_reviews', 'tenant_id', 'INSERT')
      AND has_column_privilege(current_user, 'aegis.case_reviews', 'case_id', 'INSERT')
      AND has_column_privilege(current_user, 'aegis.case_reviews', 'decision', 'INSERT')
      AND has_column_privilege(current_user, 'aegis.case_reviews', 'note', 'INSERT')
      AND has_column_privilege(current_user, 'aegis.case_reviews', 'idempotency_key', 'INSERT')
      AND NOT EXISTS (SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = 'aegis.case_reviews'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(current_user, a.attrelid, a.attnum, 'INSERT')
          AND a.attname NOT IN ('tenant_id', 'case_id', 'decision', 'note', 'idempotency_key'))
      AND (SELECT NOT p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog']
        FROM pg_proc p WHERE p.oid = 'aegis.attribute_case_review()'::regprocedure)
      AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'aegis.case_reviews'::regclass
        AND t.tgname = 'case_review_attribution' AND NOT t.tgisinternal AND t.tgenabled = 'O')
      AND NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(
        (SELECT p.proacl FROM pg_proc p WHERE p.oid = 'aegis.attribute_case_review()'::regprocedure),
        acldefault('f', (SELECT p.proowner FROM pg_proc p WHERE p.oid = 'aegis.attribute_case_review()'::regprocedure)))) x
        WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS safe
    FROM pg_roles r WHERE r.rolname = current_user`);
  if (result.rows[0]?.safe !== true) throw new Error('Unsafe application database role or schema.');
}

/**
 * Development fixture persistence through the NOLOGIN aegis_fixture role (migration 020). This path is reachable only when the connection is
 * already running as aegis_fixture. Its policies are the separate fixture-role policies, which read the fixture settings; that role is an
 * open F2 item and is not granted to any application login. Refuses every other role, so it cannot be used as an application bypass.
 */
export const FIXTURE_ISSUER = 'urn:aegis:fixture';
export const FIXTURE_SUBJECT = 'synthetic-fixture|cli-operator';

export async function withTenantTransaction<T>(pool: Pool, fixture: DevelopmentFixture,
  operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const role = (await client.query<{ current: string }>('SELECT current_user::text AS current')).rows[0]?.current;
    if (role !== 'aegis_fixture') throw new Error('Fixture transaction requires the fixture role.');
    await client.query("SELECT set_config('aegis.access_mode', 'fixture', true), set_config('aegis.principal_issuer', '', true), set_config('aegis.principal_subject', '', true)");
    await client.query("SELECT set_config('aegis.tenant_id', $1, true)", [fixture.tenantId]);
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}

/**
 * Development fixture persistence through the application login with SIGNED authority (B1.4). The fixture signer is a separate
 * development key that the database restricts to the reserved synthetic identity, the synthetic tenant, the aegis_app login and the
 * case purposes (migration 028). Missing signing configuration, a missing membership or a refused assertion fails closed.
 */
export async function withSignedFixtureTransaction<T>(pool: Pool, fixture: DevelopmentFixture, purpose: AuthorityPurpose,
  operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const signer = fixtureSigner();
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const login = (await client.query<{ current: string; session: string }>(
      'SELECT current_user::text AS current, session_user::text AS session')).rows[0];
    if (login?.current !== 'aegis_app' || login.session !== 'aegis_app') throw new Error('Signed fixture transaction requires the application role.');
    await bindAuthority(client, { identity: fixtureIdentity(), tenantId: fixture.tenantId, purpose, signer });
    if ((await boundRole(client, purpose)) === undefined) throw new Error('Fixture authority is not granted.');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}

/** The reserved synthetic fixture identity. Its validity is the short fixture window, and the database also bounds every assertion. */
function fixtureIdentity(): VerifiedIdentity {
  return {
    issuer: FIXTURE_ISSUER,
    subject: FIXTURE_SUBJECT,
    scopes: new Set(['read:cases', 'write:cases']),
    expiresAt: Math.floor(Date.now() / 1000) + 300,
  };
}
