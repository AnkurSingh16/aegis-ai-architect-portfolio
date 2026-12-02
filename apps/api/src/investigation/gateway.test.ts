import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AuthorityRunner } from './gateway.js';
import { GatewayError, INVESTIGATION_LIMITS, INVESTIGATION_SCOPES, type Principal, principalDigest, readInvestigation,
  requestCancellation, submitInvestigation, validateQuestion } from './gateway.js';

const NORTH = '10000000-0000-4000-8000-000000000001';
const EXECUTION = '30000000-0000-4000-8000-000000000003';
const KEY = '40000000-0000-4000-8000-000000000004';
const ISSUER = 'https://issuer.synthetic.test';
const owner: Principal = { issuer: ISSUER, subject: 'reader-north', scopes: new Set(['read:cases']), expiresAt: 4102444800 };
const stranger: Principal = { issuer: ISSUER, subject: 'reader-other', scopes: new Set(['read:cases']), expiresAt: 4102444800 };

type Row = Record<string, unknown>;
type Responder = (sql: string, values: unknown[]) => { rows: Row[]; rowCount: number | null };

/** A tenant runner that records every statement and answers from a script. No database is involved. */
function scriptedRunner(respond: Responder) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  let runs = 0;
  const query = async (sql: string, values: readonly unknown[]) => {
    calls.push({ sql, values: [...values] });
    return respond(sql, [...values]);
  };
  const run = (async (_tenantId: string, _purpose: string, operation: (client: { query: typeof query }) => Promise<unknown>) => {
    runs += 1;
    return operation({ query });
  }) as unknown as AuthorityRunner;
  return { run, calls, runs: () => runs };
}

const membership = (role: string): Responder => (sql) => (sql.includes('bound_grant')
  ? { rows: [{ role }], rowCount: 1 } : { rows: [], rowCount: 0 });

const digestOf = (principal: Principal) => principalDigest(principal.issuer, principal.subject);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('question validation', () => {
  it('normalises and trims a valid question', () => {
    expect(validateQuestion('  Which procedure applies?\n ')).toBe('Which procedure applies?');
    expect(validateQuestion('Ｔｅｓｔ')).toBe('Test');
  });
  it('rejects non-strings, empty input, oversized input and control characters', () => {
    for (const value of [undefined, 1, null, '   ', 'a'.repeat(1001), 'bad\u0000text', 'bell\u0007', 'del\u007f']) {
      expect(() => validateQuestion(value)).toThrow(GatewayError);
    }
  });
  it('keeps tabs and newlines as ordinary whitespace', () => {
    expect(validateQuestion('line one\nline\ttwo')).toBe('line one\nline\ttwo');
  });
});

describe('principal digest', () => {
  it('is deterministic and bound to both issuer and subject', () => {
    expect(principalDigest(ISSUER, 'a')).toBe(principalDigest(ISSUER, 'a'));
    expect(principalDigest(ISSUER, 'a')).not.toBe(principalDigest(ISSUER, 'b'));
    expect(principalDigest(ISSUER, 'a')).not.toBe(principalDigest('https://other.test', 'a'));
    expect(principalDigest(ISSUER, 'reader-north')).toMatch(/^[0-9a-f]{64}$/);
    expect(principalDigest(ISSUER, 'reader-north')).not.toContain('reader-north');
  });
});

describe('submitInvestigation', () => {
  it('refuses a principal without the read scope before touching the database', async () => {
    const script = scriptedRunner(membership('reader'));
    const noScope: Principal = { ...owner, scopes: new Set(['case:read']), expiresAt: 4102444800 };
    await expect(submitInvestigation(script.run, noScope, { tenantId: NORTH, idempotencyKey: KEY, question: 'q' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(script.runs()).toBe(0);
  });

  it('rejects malformed tenant and idempotency identifiers', async () => {
    const script = scriptedRunner(membership('reader'));
    await expect(submitInvestigation(script.run, owner, { tenantId: 'north', idempotencyKey: KEY, question: 'q' }))
      .rejects.toMatchObject({ code: 'invalid_request' });
    await expect(submitInvestigation(script.run, owner, { tenantId: NORTH, idempotencyKey: 'not-a-uuid', question: 'q' }))
      .rejects.toMatchObject({ code: 'invalid_request' });
    expect(script.runs()).toBe(0);
  });

  it('refuses a principal with no membership in the tenant, and writes nothing', async () => {
    const script = scriptedRunner(() => ({ rows: [], rowCount: 0 }));
    await expect(submitInvestigation(script.run, owner, { tenantId: NORTH, idempotencyKey: KEY, question: 'q' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(script.calls.some((c) => /INSERT/i.test(c.sql))).toBe(false);
  });

  it('creates the execution with the server-side scope ceiling and the principal digest, never request-supplied values', async () => {
    const script = scriptedRunner((sql) => {
      if (sql.includes('bound_grant')) return { rows: [{ role: 'reader', principal_ref: digestOf(owner) }], rowCount: 1 };
      if (sql.includes('INSERT INTO aegis.agent_executions')) return { rows: [{ execution_id: EXECUTION }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });
    const result = await submitInvestigation(script.run, owner, { tenantId: NORTH, idempotencyKey: KEY,
      question: '  Which procedure applies?  ' });
    expect(result).toEqual({ executionId: EXECUTION, created: true });
    const execution = script.calls.find((c) => c.sql.includes('INSERT INTO aegis.agent_executions'));
    expect(execution?.values[2]).toBe(digestOf(owner));
    expect(execution?.values[3]).toEqual([...INVESTIGATION_SCOPES]);
    expect(execution?.values.slice(4)).toEqual([INVESTIGATION_LIMITS.maxDepth, INVESTIGATION_LIMITS.maxDelegations,
      INVESTIGATION_LIMITS.maxSteps, INVESTIGATION_LIMITS.grantTtlSeconds, INVESTIGATION_LIMITS.maxAttempts]);
    const request = script.calls.find((c) => c.sql.includes('INSERT INTO aegis.investigation_requests'));
    expect(request?.values[2]).toBe('Which procedure applies?');
    expect(request?.values[3]).toBe(createHash('sha256').update('Which procedure applies?', 'utf8').digest('hex'));
    // The execution_created event is written by the database trigger on the INSERT (migration 030), not by the gateway.
    expect(script.calls.some((c) => c.sql.includes('agent_execution_events'))).toBe(false);
  });

  it('returns the same execution on an idempotent retry by the same principal, and writes no second request', async () => {
    const script = scriptedRunner((sql) => {
      if (sql.includes('bound_grant')) return { rows: [{ role: 'operator', principal_ref: digestOf(owner) }], rowCount: 1 };
      if (sql.includes('INSERT INTO aegis.agent_executions')) return { rows: [], rowCount: 0 };
      return { rows: [{ execution_id: EXECUTION, principal_ref: digestOf(owner), question_digest: sha256('q') }], rowCount: 1 };
    });
    expect(await submitInvestigation(script.run, owner, { tenantId: NORTH, idempotencyKey: KEY, question: 'q' }))
      .toEqual({ executionId: EXECUTION, created: false });
    expect(script.calls.some((c) => c.sql.includes('INSERT INTO aegis.investigation_requests'))).toBe(false);
  });

  it('refuses an idempotency key replayed with a different question instead of returning the first execution', async () => {
    const script = scriptedRunner((sql) => {
      if (sql.includes('bound_grant')) return { rows: [{ role: 'operator', principal_ref: digestOf(owner) }], rowCount: 1 };
      if (sql.includes('INSERT INTO aegis.agent_executions')) return { rows: [], rowCount: 0 };
      return { rows: [{ execution_id: EXECUTION, principal_ref: digestOf(owner), question_digest: sha256('the original question') }], rowCount: 1 };
    });
    await expect(submitInvestigation(script.run, owner, { tenantId: NORTH, idempotencyKey: KEY, question: 'a different question' }))
      .rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(script.calls.some((c) => c.sql.includes('INSERT INTO aegis.investigation_requests'))).toBe(false);
  });

  it('refuses reuse of an idempotency key by a different principal', async () => {
    const script = scriptedRunner((sql) => {
      if (sql.includes('bound_grant')) return { rows: [{ role: 'reader', principal_ref: digestOf(stranger) }], rowCount: 1 };
      if (sql.includes('INSERT INTO aegis.agent_executions')) return { rows: [], rowCount: 0 };
      return { rows: [{ execution_id: EXECUTION, principal_ref: digestOf(owner) }], rowCount: 1 };
    });
    await expect(submitInvestigation(script.run, stranger, { tenantId: NORTH, idempotencyKey: KEY, question: 'q' }))
      .rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('reports a conflict, not unavailable, when a conflicting key is not visible to the caller', async () => {
    const script = scriptedRunner((sql) => (sql.includes('bound_grant') ? { rows: [{ role: 'reader', principal_ref: digestOf(owner) }], rowCount: 1 }
      : { rows: [], rowCount: 0 }));
    await expect(submitInvestigation(script.run, owner, { tenantId: NORTH, idempotencyKey: KEY, question: 'q' }))
      .rejects.toMatchObject({ code: 'idempotency_conflict' });
  });
});

describe('readInvestigation', () => {
  const row = (principalRef: string, status = 'running') => ({ workflow_stage: 'review', status, cancel_requested: false,
    principal_ref: principalRef });

  it('reports another principal’s execution as not found without disclosing it', async () => {
    const script = scriptedRunner((sql) => (sql.includes('bound_grant') ? { rows: [{ role: 'reader', principal_ref: digestOf(stranger) }], rowCount: 1 }
      : sql.includes('FROM aegis.agent_executions') ? { rows: [row(digestOf(owner))], rowCount: 1 } : { rows: [], rowCount: 0 }));
    await expect(readInvestigation(script.run, stranger, { tenantId: NORTH, executionId: EXECUTION }))
      .rejects.toMatchObject({ code: 'not_found' });
    expect(script.calls.some((c) => c.sql.includes('investigation_results'))).toBe(false);
  });

  it('reports a missing execution as not found', async () => {
    const script = scriptedRunner((sql) => (sql.includes('bound_grant') ? { rows: [{ role: 'reader', principal_ref: digestOf(owner) }], rowCount: 1 }
      : { rows: [], rowCount: 0 }));
    await expect(readInvestigation(script.run, owner, { tenantId: NORTH, executionId: EXECUTION }))
      .rejects.toMatchObject({ code: 'not_found' });
  });

  it('returns the owner’s stage and a null result while no result is stored', async () => {
    const script = scriptedRunner((sql) => (sql.includes('bound_grant') ? { rows: [{ role: 'reader', principal_ref: digestOf(owner) }], rowCount: 1 }
      : sql.includes('FROM aegis.agent_executions') ? { rows: [row(digestOf(owner))], rowCount: 1 } : { rows: [], rowCount: 0 }));
    expect(await readInvestigation(script.run, owner, { tenantId: NORTH, executionId: EXECUTION })).toEqual({
      executionId: EXECUTION, stage: 'review', status: 'running', cancelRequested: false, result: null });
  });

  it('maps a stored result for the owner, including a refusal with its reason', async () => {
    const script = scriptedRunner((sql) => {
      if (sql.includes('bound_grant')) return { rows: [{ role: 'reader', principal_ref: digestOf(owner) }], rowCount: 1 };
      if (sql.includes('FROM aegis.agent_executions')) return { rows: [row(digestOf(owner), 'succeeded')], rowCount: 1 };
      return { rows: [{ verdict: 'insufficient', answer: null, citations: [], reviewer_decision: 'rejected',
        failure_reason: 'no_supported_evidence' }], rowCount: 1 };
    });
    const view = await readInvestigation(script.run, owner, { tenantId: NORTH, executionId: EXECUTION });
    expect(view.result).toEqual({ verdict: 'insufficient', answer: null, citations: [], reviewerDecision: 'rejected',
      failureReason: 'no_supported_evidence' });
  });

  it('requires the read scope and well-formed identifiers', async () => {
    const script = scriptedRunner(membership('reader'));
    await expect(readInvestigation(script.run, { ...owner, scopes: new Set(), expiresAt: 4102444800 }, { tenantId: NORTH, executionId: EXECUTION }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(readInvestigation(script.run, owner, { tenantId: NORTH, executionId: 'x' }))
      .rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('requestCancellation', () => {
  // transitions: whether the conditional UPDATE matches (a request is recorded now). rereadStatus: the committed status on re-read.
  const execution = (principalRef: string, status: string, transitions = true, rereadStatus = status) => (sql: string) =>
    (sql.includes('bound_grant') ? { rows: [{ role: 'reader', principal_ref: digestOf(owner) }], rowCount: 1 }
      : sql.includes('SELECT principal_ref, status') ? { rows: [{ principal_ref: principalRef, status }], rowCount: 1 }
        : sql.startsWith('UPDATE aegis.agent_executions SET cancel_requested')
          ? { rows: transitions ? [{ execution_id: EXECUTION }] : [], rowCount: transitions ? 1 : 0 }
          : sql.includes('SELECT status FROM aegis.agent_executions') ? { rows: [{ status: rereadStatus }], rowCount: 1 }
            : { rows: [], rowCount: 1 });

  it('rejects reasons outside the allowed vocabulary', async () => {
    const script = scriptedRunner(execution(digestOf(owner), 'running'));
    for (const reason of ['', 'Stop Now', 'a'.repeat(41), "x'; DROP TABLE aegis.agent_executions; --"]) {
      await expect(requestCancellation(script.run, owner, { tenantId: NORTH, executionId: EXECUTION, reason }))
        .rejects.toMatchObject({ code: 'invalid_request' });
    }
  });

  it('does not let another principal cancel the execution, and changes nothing', async () => {
    const owned = execution(digestOf(owner), 'running');
    const script = scriptedRunner((sql) => (sql.includes('bound_grant') ? { rows: [{ role: 'reader', principal_ref: digestOf(stranger) }], rowCount: 1 } : owned(sql)));
    await expect(requestCancellation(script.run, stranger, { tenantId: NORTH, executionId: EXECUTION, reason: 'user_cancelled' }))
      .rejects.toMatchObject({ code: 'not_found' });
    expect(script.calls.some((c) => c.sql.startsWith('UPDATE'))).toBe(false);
  });

  it('does not change a finished execution', async () => {
    for (const status of ['succeeded', 'failed', 'cancelled']) {
      const script = scriptedRunner(execution(digestOf(owner), status));
      expect(await requestCancellation(script.run, owner, { tenantId: NORTH, executionId: EXECUTION, reason: 'user_cancelled' }))
        .toEqual({ accepted: false, state: 'terminal' });
      expect(script.calls.some((c) => c.sql.startsWith('UPDATE'))).toBe(false);
    }
  });

  it('records the cancellation request for the owner of a running execution, leaving the event to the database', async () => {
    const script = scriptedRunner(execution(digestOf(owner), 'running'));
    expect(await requestCancellation(script.run, owner, { tenantId: NORTH, executionId: EXECUTION, reason: 'user_cancelled' }))
      .toEqual({ accepted: true, state: 'cancel_requested' });
    const update = script.calls.find((c) => c.sql.startsWith('UPDATE aegis.agent_executions'));
    expect(update?.sql).toContain('cancel_requested = true');
    expect(update?.sql).toContain('principal_ref = $4');
    expect(update?.values).toEqual([EXECUTION, NORTH, 'user_cancelled', digestOf(owner)]);
    // The cancel_requested event is written by the database on the false-to-true transition (migration 030): the gateway writes none.
    expect(script.calls.filter((c) => c.sql.includes('agent_execution_events'))).toHaveLength(0);
  });

  it('a repeated request is idempotent: no second event, and the state reports it was already requested', async () => {
    const script = scriptedRunner(execution(digestOf(owner), 'running', false));
    expect(await requestCancellation(script.run, owner, { tenantId: NORTH, executionId: EXECUTION, reason: 'user_cancelled' }))
      .toEqual({ accepted: true, state: 'already_requested' });
    expect(script.calls.some((c) => c.sql.includes('INSERT INTO aegis.agent_execution_events'))).toBe(false);
  });

  it('a request that loses a race to finalisation reports the committed terminal state and writes nothing', async () => {
    const script = scriptedRunner(execution(digestOf(owner), 'running', false, 'cancelled'));
    expect(await requestCancellation(script.run, owner, { tenantId: NORTH, executionId: EXECUTION, reason: 'user_cancelled' }))
      .toEqual({ accepted: false, state: 'terminal' });
    expect(script.calls.some((c) => c.sql.includes('INSERT INTO aegis.agent_execution_events'))).toBe(false);
  });
});
