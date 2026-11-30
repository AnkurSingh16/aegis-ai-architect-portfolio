import type { Pool } from 'pg';
import { authorisedRunner } from '../auth/authority-session.js';
import type { RateLimiter, RateLimitRequest } from './rate-limiter.js';

/**
 * Shared token bucket in PostgreSQL (migration 033). The database owns the configuration (capacity and refill, provisional values of 60 and
 * 20 per second, not production-calibrated), the registered bucket keys, the tenant (from the bound grant) and the clock. The caller supplies
 * only the bucket key, and an unregistered key is refused. A database error propagates; the gateway treats it as a denial (fail closed).
 */
export function createPostgresRateLimiter(pool: Pool): RateLimiter {
  return {
    async take({ tenantId, agentId, identity }: RateLimitRequest): Promise<boolean> {
      if (identity === undefined) throw new Error('rate limit requires a verified identity');
      if (agentId.length === 0 || agentId.length > 128) throw new RangeError('agentId must be 1 to 128 characters');
      return authorisedRunner(pool, identity)(tenantId, 'rate_limit_take', async (client) => {
        const result = await client.query<{ allowed: boolean }>('SELECT aegis_authority.take_rate_token($1) AS allowed', [agentId]);
        return result.rows[0]?.allowed === true;
      });
    },
  };
}
