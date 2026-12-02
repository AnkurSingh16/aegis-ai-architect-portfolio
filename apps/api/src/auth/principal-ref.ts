import { createHash } from 'node:crypto';

/**
 * The canonical principal reference: SHA-256 over `principal-v1|issuer|subject`, lower-case hex. It is the same derivation the database
 * computes in bound_grant (migrations 029 onward), so the application and the database compare identical values. Security decisions use
 * the issuer together with the subject. A subject alone is never a global identity.
 */
export function principalRef(issuer: string, subject: string): string {
  if (issuer.includes('|')) throw new RangeError('issuer must not contain a separator');
  return createHash('sha256').update(`principal-v1|${issuer}|${subject}`, 'utf8').digest('hex');
}
