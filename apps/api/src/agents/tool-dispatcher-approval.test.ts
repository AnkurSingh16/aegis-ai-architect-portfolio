import { beforeAll, describe, expect, it } from 'vitest';
import { createTestAuthentication, TEST_ISSUER } from '../auth/test-authentication.js';
import { principalRef } from '../auth/principal-ref.js';
import { actionDigest, type ApprovalRecord, type ApprovalStore, type RequestContext, ToolGateway, verifiedRequestContext } from '../security/tool-policy-gateway.js';
import { createToolDispatcher, type ToolHandler } from './tool-dispatcher.js';

/** Test-only side-effecting tool. It is NOT registered in production code. */
const NOW = new Date('2026-11-19T10:00:00Z');
const args = { caseId: 'CASE-9' };
const digest = actionDigest('tenant-a', 'case.close', args);

function store(records: ApprovalRecord[]): ApprovalStore & { writes: number } {
  const state = { writes: 0, byId: new Map(records.map((r) => [r.approvalId, { ...r }])) };
  return {
    get: async (id, tenantId) => { const r = state.byId.get(id); return r && r.tenantId === tenantId ? r : undefined; },
    consume: async (request) => {
      const r = state.byId.get(request.approvalId);
      if (!r || r.status !== 'approved') return false;
      state.byId.set(request.approvalId, { ...r, status: 'consumed' });
      state.writes += 1;
      return true;
    },
    get writes() { return state.writes; },
  } as ApprovalStore & { writes: number };
}

function dispatcherWith(approvals: ApprovalStore, sideEffects: { count: number }) {
  const gateway = new ToolGateway(
    new Map([['case.close', { name: 'case.close', requiredScopes: ['cases:write'], sideEffect: 'write' as const, requiresApproval: true }]]),
    new Map([['triage-agent', { agentId: 'triage-agent', active: true, scopes: ['cases:write'] }]]),
    approvals,
  );
  const handler: ToolHandler<unknown, unknown> = {
    validate: (a) => a,
    run: () => { sideEffects.count += 1; return { closed: true }; },
  };
  return createToolDispatcher(gateway, new Map([['case.close', handler]]));
}

const EXECUTION = '44444444-4444-4444-8444-444444444444';
let ctx!: RequestContext;
beforeAll(async () => {
  const auth = await createTestAuthentication();
  ctx = verifiedRequestContext(await auth.principal('user-1', ['cases:write']), { tenantId: 'tenant-a', agentId: 'triage-agent', now: NOW, executionId: EXECUTION, leaseToken: 'unit-lease-capability' });
});
const approved = (approvalId: string, overrides: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  approvalId, tenantId: 'tenant-a', actionDigest: digest, status: 'approved', approvedBy: 'reviewer-9',
  requestedByRef: principalRef(TEST_ISSUER, 'user-1'), decidedByRef: principalRef(TEST_ISSUER, 'reviewer-9'), executionId: EXECUTION, toolName: 'case.close',
  expiresAt: new Date(NOW.getTime() + 60_000), ...overrides,
});

describe('side-effecting tools behind approval (test-only registration)', () => {
  it('does not run the side effect without an approval', async () => {
    const effects = { count: 0 };
    const result = await dispatcherWith(store([]), effects).dispatch({ toolName: 'case.close', arguments: args }, ctx);
    expect(result).toEqual({ status: 'denied', reasons: ['approval_required'] });
    expect(effects.count).toBe(0);
  });

  it('runs the side effect exactly once with a valid approval, and not again on replay', async () => {
    const effects = { count: 0 };
    const approvals = store([approved('apr-1')]);
    const dispatcher = dispatcherWith(approvals, effects);
    expect((await dispatcher.dispatch({ toolName: 'case.close', arguments: args, approvalId: 'apr-1' }, ctx)).status).toBe('ok');
    const replay = await dispatcher.dispatch({ toolName: 'case.close', arguments: args, approvalId: 'apr-1' }, ctx);
    // The stored status is already 'consumed', so the gateway reports approval_consumed before any consume is attempted.
    expect(replay).toEqual({ status: 'denied', reasons: ['approval_consumed'] });
    expect(effects.count).toBe(1);
  });

  it('does not run the side effect when the arguments differ from the approved action', async () => {
    const effects = { count: 0 };
    const result = await dispatcherWith(store([approved('apr-1')]), effects)
      .dispatch({ toolName: 'case.close', arguments: { caseId: 'CASE-OTHER' }, approvalId: 'apr-1' }, ctx);
    expect(result).toMatchObject({ status: 'denied', reasons: ['approval_digest_mismatch'] });
    expect(effects.count).toBe(0);
  });
});
