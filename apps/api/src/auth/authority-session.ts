import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { signAssertion, type AssertionFields } from './db-authority-assertion.js';
import { AuthorizationError } from './token.js';

// Trusted signer boundary. An assertion is derived ONLY from a verified identity (token scope and expiry) and an approved operation purpose.
// The caller never supplies claims. The signing key is read from the process environment and is never logged, stored or returned.
// Missing or malformed signing configuration fails closed: no unsigned or fallback authority is ever produced.

/** Operation purposes the application may request. Each maps to one permitted scope and membership rule in the database (migration 028). */
export type AuthorityPurpose = 'case_read' | 'case_write' | 'embedding_write' | 'investigation_read' | 'investigation_create' | 'investigation_cancel'
  | 'workflow_start' | 'workflow_read' | 'workflow_drive' | 'workflow_requeue' | 'approval_decide' | 'rate_limit_take';

/** Purposes that need the write scope and an operator membership. */
const WRITE_PURPOSES: readonly AuthorityPurpose[] = ['case_write', 'embedding_write', 'workflow_requeue', 'approval_decide'];

/** The workload login that may establish each purpose. Gateway purposes never run through the application pool, and vice versa. */
const LOGIN_FOR: Record<AuthorityPurpose, string> = {
  case_read: 'aegis_app', case_write: 'aegis_app', embedding_write: 'aegis_app',
  investigation_read: 'aegis_gateway', investigation_create: 'aegis_gateway', investigation_cancel: 'aegis_gateway',
  workflow_start: 'aegis_app', workflow_read: 'aegis_app', workflow_drive: 'aegis_app', workflow_requeue: 'aegis_app',
  approval_decide: 'aegis_app', rate_limit_take: 'aegis_app',
};

/** Fixed short lifetime for an assertion. The effective lifetime is the lower of this and the verified token's remaining validity. */
const MAX_ASSERTION_SECONDS = 300;
const KEY_ID = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const AUDIENCE = /^[A-Za-z0-9._:/-]{1,255}$/;

export interface AuthoritySigner {
  readonly keyId: string;
  readonly key: Buffer;
  readonly audience: string;
  /** 'application' for the production signer; 'fixture' for the restricted development signer (migration 028 enforces its limits). */
  readonly keyClass: 'application' | 'fixture';
}

/** Generic configuration refusal. The message names no variable value, key or secret. */
export class AuthorityUnavailableError extends Error {
  constructor() { super('authority signer unavailable'); this.name = 'AuthorityUnavailableError'; }
}

function signerFrom(env: NodeJS.ProcessEnv, prefix: string, keyClass: AuthoritySigner['keyClass']): AuthoritySigner {
  const keyId = env[`${prefix}_KEY_ID`];
  const encoded = env[`${prefix}_KEY`];
  const audience = env[`${prefix}_AUDIENCE`];
  if (!keyId || !KEY_ID.test(keyId) || !encoded || !audience || !AUDIENCE.test(audience)) throw new AuthorityUnavailableError();
  const key = Buffer.from(encoded, 'base64');
  if (key.length < 32 || key.length > 128) throw new AuthorityUnavailableError();
  return Object.freeze({ keyId, key, audience, keyClass });
}

/** The production application signer. Read from AEGIS_AUTHORITY_KEY_ID, AEGIS_AUTHORITY_KEY (base64) and AEGIS_AUTHORITY_AUDIENCE. */
export function applicationSigner(env: NodeJS.ProcessEnv = process.env): AuthoritySigner {
  return signerFrom(env, 'AEGIS_AUTHORITY', 'application');
}

/** The development fixture signer. Read from AEGIS_FIXTURE_AUTHORITY_*. Usable only with a fixture key the database has registered. */
export function fixtureSigner(env: NodeJS.ProcessEnv = process.env): AuthoritySigner {
  return signerFrom(env, 'AEGIS_FIXTURE_AUTHORITY', 'fixture');
}

export interface VerifiedIdentity {
  readonly issuer: string;
  readonly subject: string;
  /** Scopes from the verified token (or, for fixtures, the approved fixture scope set). */
  readonly scopes: ReadonlySet<string>;
  /** Epoch seconds at which the verified token stops being valid. */
  readonly expiresAt: number;
}

/** Scope ceiling for a purpose. Derived from the identity's scopes; never wider than them. */
export function scopeCeilingFor(identity: VerifiedIdentity, purpose: AuthorityPurpose): string {
  const relevant = ['read:cases', 'write:cases'].filter((scope) => identity.scopes.has(scope));
  const needed = WRITE_PURPOSES.includes(purpose) ? 'write:cases' : 'read:cases';
  if (!relevant.includes(needed)) throw new AuthorizationError(403);
  return relevant.sort().join(',');
}

export interface BindOptions {
  readonly identity: VerifiedIdentity;
  readonly tenantId: string;
  readonly purpose: AuthorityPurpose;
  readonly signer: AuthoritySigner;
}

/**
 * Establishes authority for the CURRENT top-level transaction on this connection. It reads the transaction, backend and login from the
 * database itself, signs one assertion for exactly that binding, and stores it in the transaction-local setting. The database then
 * re-verifies it and checks membership on every protected statement (migration 028). Must be called inside an open transaction.
 */
export async function bindAuthority(client: PoolClient, options: BindOptions): Promise<void> {
  const { identity, tenantId, purpose, signer } = options;
  const scopeCeiling = scopeCeilingFor(identity, purpose);
  const expectedLogin = LOGIN_FOR[purpose];
  const bound = (await client.query<{ txid: string; pid: number; now: string; login: string }>(
    `SELECT pg_current_xact_id()::text AS txid, pg_backend_pid() AS pid,
            floor(extract(epoch FROM clock_timestamp()))::bigint::text AS now, session_user::text AS login`)).rows[0];
  // Fail closed on an unexpected runtime identity: a purpose is established only through the workload login that owns it.
  if (!bound || bound.login !== expectedLogin) throw new AuthorityUnavailableError();
  const now = Number(bound.now);
  // The assertion never outlives the verified identity. An identity already expired is refused before any statement runs.
  const expiresAt = Math.min(now + MAX_ASSERTION_SECONDS, Math.floor(identity.expiresAt));
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new AuthorizationError(401);
  const fields: AssertionFields = {
    keyId: signer.keyId,
    issuer: identity.issuer,
    subject: identity.subject,
    tenantId,
    scopeCeiling: scopeCeiling.split(','),
    purpose,
    audience: signer.audience,
    runtimeLogin: bound.login,
    transactionId: bound.txid,
    backendPid: bound.pid,
    issuedAt: now,
    expiresAt,
    assertionId: randomUUID(),
  };
  const token = signAssertion(fields, signer.key);
  await client.query("SELECT set_config('aegis.assertion', $1, true)", [token]);
}

/** The verified role for this purpose, or undefined when the database grants nothing (no membership, or purpose not permitted). */
export async function boundRole(client: PoolClient, purpose: AuthorityPurpose): Promise<'reader' | 'operator' | undefined> {
  const row = (await client.query<{ role: 'reader' | 'operator' }>('SELECT g.role FROM aegis_authority.bound_grant($1) g', [purpose])).rows[0];
  return row?.role;
}

/**
 * Runs one transaction on one checked-out connection with authority bound to it. The isolation level is the pool default (READ COMMITTED),
 * which the investigation gateway's cancellation ordering depends on. Callers that need a snapshot must not use this helper.
 */
export async function withBoundTransaction<T>(pool: Pool, identity: VerifiedIdentity, tenantId: string, purpose: AuthorityPurpose,
  operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const signer = applicationSigner();
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await bindAuthority(client, { identity, tenantId, purpose, signer });
    const value = await operation(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}

/** A runner for gateway operations: each call binds authority to this identity, the tenant and the operation purpose on its own connection. */
export function boundRunner(pool: Pool, identity: VerifiedIdentity) {
  return <T>(tenantId: string, purpose: AuthorityPurpose, operation: (client: PoolClient) => Promise<T>): Promise<T> =>
    withBoundTransaction(pool, identity, tenantId, purpose, operation);
}

/**
 * A per-call runner bound to one verified identity. Each call opens its own transaction, derives a fresh assertion for the tenant and the
 * purpose, and is refused by the database if the identity is no longer a member. Nothing from an earlier transaction is reused.
 */
export type AuthorisedRunner = <T>(tenantId: string, purpose: AuthorityPurpose,
  operation: (client: PoolClient) => Promise<T>) => Promise<T>;

export function authorisedRunner(pool: Pool, identity: VerifiedIdentity): AuthorisedRunner {
  return (tenantId, purpose, operation) => withBoundTransaction(pool, identity, tenantId, purpose, operation);
}
