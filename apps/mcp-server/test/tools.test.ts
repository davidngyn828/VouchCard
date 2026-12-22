import { randomUUID } from 'node:crypto';
import { signDecision } from '@vouchcard/mandate-dsl';
import { signRequest } from '@vouchcard/mandate-dsl';
import { describe, expect, test, vi } from 'vitest';
import { connect, usd, USD, world } from './helpers';

type World = Awaited<ReturnType<typeof world>>;
const purchase = (w: World, dollars = '400', over: object = {}) => ({
  purchaseId: randomUUID(), mandateId: w.mandateId, merchant: { name: 'Acme Supplies', url: 'https://acme.example' },
  mcc: '5734', lines: [{ description: 'Monitor', quantity: 1, unitPrice: dollars }], tax: '0', shipping: '0',
  total: dollars, traceId: 'trace-1', reason: 'Needed for the office', ...over,
});

/** What the principal does outside the MCP server. */
async function approve(w: World, clearanceId: string) {
  const send = async (method: 'GET' | 'POST', path: string, body?: object) => {
    const raw = body ? JSON.stringify(body) : '';
    const timestamp = new Date().toISOString();
    const signature = signRequest({ orgId: w.orgId, actorId: w.principalId, method, path, timestamp, body: raw }, w.principalKeys.privateKeyPem);
    const response = await fetch(`${w.config.gatekeeperUrl}${path}`, {
      method, body: raw || undefined,
      headers: { ...(raw ? { 'content-type': 'application/json' } : {}), 'x-org-id': w.orgId, 'x-principal-id': w.principalId, 'x-timestamp': timestamp, 'x-signature': signature },
    });
    return response.json() as Promise<any>;
  };
  const view = await send('GET', `/v1/intents/${clearanceId}`);
  const signature = signDecision({ clearanceId, requestHash: view.requestHash, maxMicros: view.maxAmount, decision: 'APPROVE' }, w.principalKeys.privateKeyPem);
  return send('POST', `/v1/intents/${clearanceId}/approve`, { decision: 'APPROVE', signature });
}

describe('the tools', () => {
  test('are listed, and none can approve or change anything', async () => {
    const w = await world();
    const names = (await w.client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'autofill_checkout', 'check_credit_headroom', 'check_payment_clearance', 'execute_tokenized_checkout',
      'list_active_mandates', 'pay_x402_resource', 'request_payment_clearance',
    ]);
  });

  test('mandates and headroom come back in dollars', async () => {
    const w = await world({ limit: 100n * USD });
    expect((await w.tool('list_active_mandates')).data).toEqual([{
      mandateId: w.mandateId, objective: 'Buy a monitor for the office', maxPerTx: '1000.00', dailyLimit: '5000.00',
      monthlyCap: '9000.00', allowedMccs: null, blockedMccs: ['7995'], expiresAt: '2099-01-01T00:00:00Z',
      microPayments: true, approvalOver: null, approvalForNewMerchant: false,
    }]);
    const headroom = [{ mandateId: w.mandateId, leftToday: '5000.00', leftThisMonth: '9000.00', largestCardTotal: '97.087379', largestMicroPayment: '1.00' }];
    expect((await w.tool('check_credit_headroom')).data).toEqual(headroom);
    expect((await w.tool('check_credit_headroom', { mandateId: w.mandateId })).data).toEqual(headroom);
    expect(await w.tool('check_credit_headroom', { mandateId: randomUUID() })).toMatchObject({ isError: true });
  });

  test('a clearance is approved without its card token', async () => {
    const w = await world();
    const result = await w.tool('request_payment_clearance', purchase(w));
    expect(result.data).toEqual({ clearanceId: expect.any(String), status: 'APPROVED', reasons: [], maxAmount: '412.00', expiresAt: expect.any(String) });
    expect((await w.tool('check_payment_clearance', { clearanceId: result.data.clearanceId })).data).toEqual(result.data);
    expect(w.results.join()).not.toContain('tok_');
  });

  test('the same purchaseId returns the same clearance; a different cart is an error', async () => {
    const w = await world();
    const input = purchase(w);
    const first = await w.tool('request_payment_clearance', input);
    expect((await w.tool('request_payment_clearance', input)).data).toEqual(first.data);
    const other = await w.tool('request_payment_clearance', purchase(w, '300', { purchaseId: input.purchaseId }));
    expect(other).toMatchObject({ isError: true, data: { retrySafe: false, error: expect.stringContaining('idempotency') } });
  });

  test('waits for the principal, then shows approved', async () => {
    const w = await world({ mandate: { escalation: { amount_over: usd(100) } } });
    const { data } = await w.tool('request_payment_clearance', purchase(w));
    expect(data).toMatchObject({ status: 'PENDING_APPROVAL', reasons: ['ESCALATE_AMOUNT'] });
    expect((await approve(w, data.clearanceId)).status).toBe('APPROVED');
    expect((await w.tool('check_payment_clearance', { clearanceId: data.clearanceId })).data.status).toBe('APPROVED');
    expect(w.results.join()).not.toContain('tok_');
  });

  test('another agent’s clearance is not found', async () => {
    const mine = await world();
    const theirs = await world();
    const { data } = await theirs.tool('request_payment_clearance', purchase(theirs));
    expect(await mine.tool('check_payment_clearance', { clearanceId: data.clearanceId }))
      .toMatchObject({ isError: true, data: { error: 'not found' } });
  });

  test('bad amounts name the field and send nothing', async () => {
    const spy = vi.fn<typeof fetch>();
    const w = await world({ fetch: spy });
    for (const bad of ['$400', '1,200', '1e3', '0.0000001', 400]) {
      const result = await w.tool('request_payment_clearance', purchase(w, '400', { total: bad }));
      expect(result.isError, String(bad)).toBe(true);
      expect(result.text).toContain('total');
    }
    expect(spy).not.toHaveBeenCalled();
  });

  test('a service that is down or answers 500 says retrying the same purchaseId is safe', async () => {
    const w = await world();
    const broken: (typeof fetch)[] = [
      async () => { throw new Error('connect ECONNREFUSED 10.1.2.3'); },
      async () => new Response(JSON.stringify({ error: 'internal detail' }), { status: 500 }),
      async () => new Response('<html>', { status: 200 }),
    ];
    for (const fetchFn of broken) {
      const { tool } = await connect(w.config, fetchFn);
      const result = await tool('request_payment_clearance', purchase(w));
      expect(result).toMatchObject({ isError: true, data: { retrySafe: true } });
      expect(result.text).toContain('same purchaseId');
      expect(result.text).not.toMatch(/ECONNREFUSED|10\.1\.2\.3|internal detail|html/);
    }
  });

  test('no key, token or signature reaches a result or a log', async () => {
    const lines: unknown[] = [];
    const spies = (['log', 'error', 'warn', 'info', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args)));
    const w = await world();
    await w.tool('request_payment_clearance', purchase(w));
    const failing = await connect(w.config, async () => { throw new Error(w.config.agentKeyPem); });
    await failing.tool('check_credit_headroom');
    spies.forEach((spy) => spy.mockRestore());
    const seen = JSON.stringify([lines, w.results, failing.results]);
    expect(seen).not.toMatch(/tok_|PRIVATE KEY|x-signature/);
  });
});
