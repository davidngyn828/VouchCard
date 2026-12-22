import { decisionBytes, requestHashOf, type Decision } from '@vouchcard/mandate-dsl';
import { beforeAll, describe, expect, test } from 'vitest';
import { gateway, get, post, type Gateway } from './helpers';
import { ask, gatekeeper, mandateFor, usd, world } from './world';

let url: string;
let app: Gateway;
beforeAll(async () => {
  url = await gatekeeper();
  app = gateway({ gatekeeperUrl: url });
});

type World = Awaited<ReturnType<typeof world>>;

async function waiting(through = app) {
  const w = await world(through);
  const mandate = mandateFor(w.principalId, w.did);
  expect((await w.create(mandate)).statusCode).toBe(200);
  const { clearanceId, status } = await ask(url, w, mandate.mandate_id);
  expect(status).toBe('PENDING_APPROVAL');
  return { w, id: clearanceId, mandate };
}

const list = async (w: World, through = app) => (await get(through, '/v1/approvals', w.headers)).json();

/** The browser's part: sign what the list showed. */
async function decision(w: World, id: string, choice: Decision['decision']) {
  const item = (await list(w)).find((entry: any) => entry.clearanceId === id);
  const bytes = decisionBytes({
    clearanceId: id, requestHash: await requestHashOf(item.request), maxMicros: item.maxAmount, decision: choice,
  });
  return { decision: choice, passkey: w.passkey.sign(bytes) };
}

describe('approvals', () => {
  test('a waiting purchase is listed with its cart, verdict and objective', async () => {
    const { w, id } = await waiting();
    expect(await list(w)).toEqual([expect.objectContaining({
      clearanceId: id, agentName: 'shopper', objective: 'Office supplies', maxAmount: '61800000',
      reasons: ['ESCALATE_AMOUNT'], verdict: expect.objectContaining({ reason: 'looks like the objective' }),
      request: expect.objectContaining({ total: usd(60), merchant: { name: 'Acme Supplies', url: 'https://acme.example' } }),
    })]);
  });

  test("expired, decided and other principals' purchases are not listed", async () => {
    const { w, id } = await waiting();
    const other = await waiting();
    expect((await list(w)).map((e: any) => e.clearanceId)).toEqual([id]);
    const later = gateway({ gatekeeperUrl: url, now: () => new Date(Date.now() + 601_000) });
    expect(await list(w, later)).toEqual([]);
    await post(app, `/v1/approvals/${other.id}`, await decision(other.w, other.id, 'REJECT'), other.w.headers);
    expect(await list(other.w)).toEqual([]);
  });

  test('approving through the gateway approves', async () => {
    const { w, id } = await waiting();
    const res = await post(app, `/v1/approvals/${id}`, await decision(w, id, 'APPROVE'), w.headers);
    expect(res.json()).toMatchObject({ status: 'APPROVED' });
  });

  test('a decision the gateway alters is refused by the gatekeeper', async () => {
    const altering = gateway({
      gatekeeperUrl: url,
      fetch: (input, init) => fetch(input, { ...init, body: String(init?.body).replace('REJECT', 'APPROVE') }),
    });
    const { w, id } = await waiting();
    const res = await post(altering, `/v1/approvals/${id}`, await decision(w, id, 'REJECT'), w.headers);
    expect(res.statusCode).toBe(400);
    expect(await list(w)).toHaveLength(1);
  });

  test('a gatekeeper that is down is 502 and the purchase stays waiting', async () => {
    const { w, id } = await waiting();
    const down = gateway({ gatekeeperUrl: 'http://127.0.0.1:1' });
    const res = await post(down, `/v1/approvals/${id}`, await decision(w, id, 'APPROVE'), w.headers);
    expect(res.statusCode).toBe(502);
    expect(await list(w)).toHaveLength(1);
  });

  test('an id that is not one of ours never reaches the gatekeeper', async () => {
    const { w, id } = await waiting();
    const body = await decision(w, id, 'APPROVE');
    expect((await post(app, '/v1/approvals/..%2F..%2Fwebhooks', body, w.headers)).statusCode).toBe(404);
  });
});

test('without a session every route is 401', async () => {
  for (const path of ['/v1/overview', '/v1/approvals', '/v1/agents', '/v1/mandates', '/v1/passkeys']) {
    expect((await get(app, path)).statusCode).toBe(401);
  }
  const { w, id } = await waiting();
  const body = await decision(w, id, 'APPROVE');
  expect((await post(app, `/v1/approvals/${id}`, body)).statusCode).toBe(401);
  expect((await post(app, '/v1/mandates', { mandate: mandateFor(w.principalId, w.did), passkey: body.passkey })).statusCode).toBe(401);
  expect((await post(app, `/v1/mandates/${id}/revoke`, { passkey: body.passkey })).statusCode).toBe(401);
});
