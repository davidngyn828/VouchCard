import { randomUUID } from 'node:crypto';
import { hashRequest, signDecision, type Decision } from '@vouchcard/mandate-dsl';
import { describe, expect, test } from 'vitest';
import { call, store, usd, world, type Signer } from './helpers';

type World = Awaited<ReturnType<typeof world>>;

async function paused(now?: () => Date, mandate: object = {}) {
  const w = await world({ now, mandate: { escalation: { amount_over: usd(250) }, ...mandate } });
  const view = (await w.clear()).json();
  expect(view.status).toBe('PENDING_APPROVAL');
  return { w, id: view.clearanceId as string };
}

const read = (w: World, id: string, who: Signer, now?: Date) => call(w.app, 'GET', `/v1/intents/${id}`, undefined, who, now);

/** What an honest owner does: read the request, then sign exactly what was read. */
async function decide(w: World, id: string, decision: Decision['decision'], change: Partial<Decision> = {}, who = w.principal, now?: Date) {
  const seen = (await read(w, id, w.principal, now)).json();
  const signed: Decision = { clearanceId: id, requestHash: hashRequest(seen.request), maxMicros: seen.maxAmount, decision, ...change };
  const signature = signDecision(signed, who.keys.privateKeyPem);
  return call(w.app, 'POST', `/v1/intents/${id}/approve`, { decision, signature }, who, now);
}

describe('approval', () => {
  test('the owner approves and the agent then sees a card token', async () => {
    const { w, id } = await paused();
    expect((await read(w, id, w.agent)).json().cardToken).toBeUndefined();
    const res = await decide(w, id, 'APPROVE');
    expect(res.json()).toMatchObject({ status: 'APPROVED' });
    expect(res.json().cardToken).toBeUndefined();
    const { cardToken } = (await read(w, id, w.agent)).json();
    expect(await store.get(cardToken)).toMatchObject({ approvalRef: id, maxMicros: usd(412) });
  });

  test('the owner view shows the stored request and no card token', async () => {
    const { w, id } = await paused();
    await decide(w, id, 'APPROVE');
    const seen = (await read(w, id, w.principal)).json();
    expect(seen.request).toMatchObject({ merchant: { name: 'Acme Supplies' }, mcc: '5734', total: usd(400) });
    expect(seen.requestHash).toBe(hashRequest(seen.request));
    expect(seen.cardToken).toBeUndefined();
  });

  test.each<[string, Partial<Decision>]>([
    ['a changed maximum', { maxMicros: usd(999) }],
    ['a different request', { requestHash: hashRequest({ other: true }) }],
    ['a signature for reject sent as approve', { decision: 'REJECT' }],
  ])('refuses %s', async (_name, change) => {
    const { w, id } = await paused();
    expect((await decide(w, id, 'APPROVE', change)).statusCode).toBe(401);
    expect((await read(w, id, w.agent)).json().status).toBe('PENDING_APPROVAL');
  });

  test('the agent cannot approve its own purchase', async () => {
    const { w, id } = await paused();
    expect((await decide(w, id, 'APPROVE', {}, w.agent)).statusCode).toBe(401);
  });

  test('another principal in the same organization is not the owner', async () => {
    const { w, id } = await paused();
    const other = await world();
    const principalId = randomUUID();
    await w.ledger.addPrincipalKey({ orgId: w.orgId, principalId, publicKeyPem: other.principal.keys.publicKeyPem });
    const stranger: Signer = { orgId: w.orgId, actor: { principalId }, keys: other.principal.keys };
    expect((await read(w, id, stranger)).statusCode).toBe(404);
    expect((await decide(w, id, 'APPROVE', {}, stranger)).statusCode).toBe(404);
  });

  test('another agent or organization gets 404', async () => {
    const { w, id } = await paused();
    const other = await world();
    expect((await read(w, id, other.agent)).statusCode).toBe(404);
    expect((await read(w, id, other.principal)).statusCode).toBe(404);
    expect((await read(w, 'not-a-uuid', w.agent)).statusCode).toBe(404);
  });

  test('reject is final', async () => {
    const { w, id } = await paused();
    expect((await decide(w, id, 'REJECT')).json().status).toBe('REJECTED');
    expect((await decide(w, id, 'APPROVE')).statusCode).toBe(409);
  });

  test('concurrent approve and reject: one wins', async () => {
    const { w, id } = await paused();
    const results = await Promise.all([decide(w, id, 'APPROVE'), decide(w, id, 'REJECT')]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });

  test('expires after 600 seconds', async () => {
    let clock = new Date('2027-03-01T00:00:00Z');
    const { w, id } = await paused(() => clock);
    clock = new Date(clock.getTime() + 601_000);
    expect((await read(w, id, w.agent, clock)).json().status).toBe('EXPIRED');
    expect((await decide(w, id, 'APPROVE', {}, w.principal, clock)).statusCode).toBe(409);
  });

  test('is not approved if the mandate was revoked meanwhile', async () => {
    const { w, id } = await paused();
    await w.ledger.revokeMandate({ orgId: w.orgId, mandateId: w.mandateId });
    expect((await decide(w, id, 'APPROVE')).json()).toMatchObject({ status: 'DENIED', reasons: ['REVOKED'] });
  });

  test('is not approved if the budget was used meanwhile', async () => {
    const { w, id } = await paused(undefined, { daily_limit: usd(500) });
    await w.ledger.reserveHold({
      orgId: w.orgId, idempotencyKey: randomUUID(), mandateId: w.mandateId, agentDid: w.did,
      amount: 200_000_000n, currency: 'USD', mcc: '5734',
    });
    expect((await decide(w, id, 'APPROVE')).json()).toMatchObject({ status: 'DENIED', reasons: ['OVER_DAILY'] });
  });
});
