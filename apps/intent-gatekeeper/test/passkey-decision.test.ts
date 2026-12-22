import { randomUUID } from 'node:crypto';
import { createDb, intentClearances, passkeys, principalKeys, virtualCards } from '@vouchcard/db';
import { TEST_ADMIN_URL } from '@vouchcard/db/testing';
import { decisionBytes, generateKeyPair, hashRequest, signinBytes, type Decision } from '@vouchcard/mandate-dsl';
import { softPasskey } from '@vouchcard/mandate-dsl/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { db, store, usd, world } from './helpers';

const owner = createDb(TEST_ADMIN_URL);
afterAll(owner.close);

type World = Awaited<ReturnType<typeof world>>;

async function addPasskey(w: World, principalId = w.principalId) {
  const passkey = softPasskey();
  const [key] = await owner.db.select().from(principalKeys)
    .where(and(eq(principalKeys.orgId, w.orgId), eq(principalKeys.principalId, principalId)));
  await owner.db.insert(passkeys).values({
    orgId: w.orgId, principalKeyId: key!.id, credentialId: passkey.key.credentialId, publicKey: passkey.key.publicKeyPem,
    rpId: passkey.key.rpId, origin: passkey.key.origin, name: 'test',
  });
  return passkey;
}

async function paused(now?: () => Date) {
  const w = await world({ now, mandate: { escalation: { amount_over: usd(250) } } });
  const id = (await w.clear()).json().clearanceId as string;
  return { w, id, passkey: await addPasskey(w) };
}

/** What the console signs: built from the stored request, as the owner is shown it. */
async function signed(id: string, decision: Decision['decision'], change: Partial<Decision> = {}): Promise<Decision> {
  const [row] = await db.select().from(intentClearances).where(eq(intentClearances.id, id));
  return { clearanceId: id, requestHash: hashRequest(row!.request as object), maxMicros: row!.maxMicros.toString(), decision, ...change };
}

const send = (w: World, id: string, body: object, at = new Date()) =>
  w.app.inject({ method: 'POST', url: `/v1/intents/${id}/passkey-decision`, payload: body, headers: { 'x-timestamp': at.toISOString() } });

async function decide(w: World, id: string, passkey: ReturnType<typeof softPasskey>, decision: Decision['decision']) {
  return send(w, id, { decision, passkey: passkey.sign(decisionBytes(await signed(id, decision))) });
}

const status = async (id: string) =>
  (await db.select().from(intentClearances).where(eq(intentClearances.id, id)))[0]!.status;
const cards = (id: string) => db.select().from(virtualCards).where(eq(virtualCards.clearanceId, id));

describe('passkey decisions', () => {
  test('approving issues the unlock and card, and the answer carries no token', async () => {
    const { w, id, passkey } = await paused();
    const res = await decide(w, id, passkey, 'APPROVE');
    expect(res.json()).toMatchObject({ status: 'APPROVED' });
    expect(res.body).not.toContain('tok_');
    const [card] = await cards(id);
    expect(await store.get(card!.token)).toMatchObject({ approvalRef: id });
    const [row] = await db.select().from(intentClearances).where(eq(intentClearances.id, id));
    expect(JSON.parse(row!.decisionSignature!).credentialId).toBe(passkey.key.credentialId);
  });

  test('rejecting rejects', async () => {
    const { w, id, passkey } = await paused();
    expect((await decide(w, id, passkey, 'REJECT')).json()).toMatchObject({ status: 'REJECTED' });
    expect(await cards(id)).toHaveLength(0);
  });

  type Case = (w: World, id: string, passkey: ReturnType<typeof softPasskey>) => Promise<{ id?: string; passkey: object }>;
  const approve = async (passkey: ReturnType<typeof softPasskey>, id: string, change: Partial<Decision> = {}) =>
    passkey.sign(decisionBytes(await signed(id, 'APPROVE', change)));

  test.each<[string, Case]>([
    ['an unknown clearance', async (_w, id, p) => ({ id: randomUUID(), passkey: await approve(p, id) })],
    ["another principal's clearance", async (w, id) => {
      const other = randomUUID();
      await w.ledger.addPrincipalKey({ orgId: w.orgId, principalId: other, publicKeyPem: generateKeyPair().publicKeyPem });
      return { passkey: await approve(await addPasskey(w, other), id) };
    }],
    ["another organization's passkey", async (_w, id) => ({ passkey: await approve(await addPasskey(await world()), id) })],
    ['a removed passkey', async (_w, id, p) => {
      await owner.db.update(passkeys).set({ removedAt: new Date() }).where(eq(passkeys.credentialId, p.key.credentialId));
      return { passkey: await approve(p, id) };
    }],
    ['an unknown credential', async (_w, id) => ({ passkey: await approve(softPasskey(), id) })],
    ['a signature for the other decision', async (_w, id, p) => ({ passkey: p.sign(decisionBytes(await signed(id, 'REJECT'))) })],
    ['a sign-in assertion', async (_w, _id, p) => ({ passkey: p.sign(signinBytes('nonce')) })],
    ['a changed maximum', async (_w, id, p) => ({ passkey: await approve(p, id, { maxMicros: usd(999) }) })],
  ])('%s is the same 401 and changes nothing', async (_name, make) => {
    const { w, id, passkey } = await paused();
    const attempt = await make(w, id, passkey);
    const res = await send(w, attempt.id ?? id, { decision: 'APPROVE', passkey: attempt.passkey });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
    expect(await status(id)).toBe('PENDING_APPROVAL');
  });

  test('a second decision is 409 and changes nothing', async () => {
    const { w, id, passkey } = await paused();
    await decide(w, id, passkey, 'REJECT');
    expect((await decide(w, id, passkey, 'APPROVE')).statusCode).toBe(409);
    expect(await status(id)).toBe('REJECTED');
  });

  test('a decision after the ten minutes is 409', async () => {
    let now = new Date();
    const { w, id, passkey } = await paused(() => now);
    now = new Date(now.getTime() + 601_000);
    expect((await decide(w, id, passkey, 'APPROVE')).statusCode).toBe(409);
    expect(await status(id)).toBe('EXPIRED');
  });

  test('two approvals at once issue one card', async () => {
    const { w, id, passkey } = await paused();
    const answers = await Promise.all([decide(w, id, passkey, 'APPROVE'), decide(w, id, passkey, 'APPROVE')]);
    expect(answers.map((a) => a.statusCode).sort()).toEqual([200, 409]);
    expect(await cards(id)).toHaveLength(1);
  });

  test('a body with anything else in it is 400', async () => {
    const { w, id } = await paused();
    expect((await send(w, id, { decision: 'APPROVE', passkey: {} })).statusCode).toBe(400);
  });
});
