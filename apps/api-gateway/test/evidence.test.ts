import { randomUUID } from 'node:crypto';
import { createDb, decisionTimings, intentClearances, mandates, passkeys, principalKeys } from '@vouchcard/db';
import { TEST_ADMIN_URL } from '@vouchcard/db/testing';
import {
  decisionBytes, generateKeyPair, hashRequest, requestHashOf, signDecision, signRequest, verifyPasskey, type Decision,
} from '@vouchcard/mandate-dsl';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Evidence } from '../src/evidence';
import { gateway, get, post, principal, register, session, signIn, type Gateway } from './helpers';
import { ask, charges, gatekeeper, mandateFor, world } from './world';

const admin = createDb(TEST_ADMIN_URL, 2);
afterAll(() => admin.close());
let url: string;
let app: Gateway;
beforeAll(async () => {
  url = await gatekeeper();
  app = gateway({ gatekeeperUrl: url });
});

type World = Awaited<ReturnType<typeof world>>;

/** A request for `dollars`: $40 is approved by the rules, $60 waits for the principal. */
async function purchase(dollars = 40) {
  const w = await world(app);
  const mandate = mandateFor(w.principalId, w.did);
  await w.create(mandate);
  const bought = await ask(url, w, mandate.mandate_id, dollars);
  return { w, mandate, bought, id: bought.clearanceId };
}
const evidence = async (w: { headers: Record<string, string> }, id: string, through = app) =>
  (await get(through, `/v1/evidence/${id}`, w.headers)).json() as Evidence;

async function decide(w: World, id: string, choice: Decision['decision']) {
  const item = (await get(app, '/v1/approvals', w.headers)).json().find((entry: any) => entry.clearanceId === id);
  const passkey = w.passkey.sign(decisionBytes({
    clearanceId: id, requestHash: await requestHashOf(item.request), maxMicros: item.maxAmount, decision: choice,
  }));
  return (await post(app, `/v1/approvals/${id}`, { decision: choice, passkey }, w.headers)).json();
}

/** The agent collects the card for a purchase that had to wait. */
async function tokenFor(w: World, id: string): Promise<string> {
  const path = `/v1/intents/${id}`;
  const timestamp = new Date().toISOString();
  const signature = signRequest({ orgId: w.orgId, actorId: w.did, method: 'GET', path, timestamp, body: '' }, w.agentKeys.privateKeyPem);
  const response = await fetch(`${url}${path}`, {
    headers: { 'x-org-id': w.orgId, 'x-agent-did': w.did, 'x-timestamp': timestamp, 'x-signature': signature },
  });
  return ((await response.json()) as { cardToken: string }).cardToken;
}

describe('evidence', () => {
  test('an approved purchase shows everything, all of it verifying', async () => {
    const { w, id, mandate } = await purchase(60);
    await decide(w, id, 'APPROVE');
    const cardToken = await tokenFor(w, id);
    const card = charges({ cardToken });
    const auth = await card.auth(60);
    await card.capture(auth.id, 60);
    await card.refund(5);

    const e = await evidence(w, id);
    expect(e.agent).toEqual({ did: w.did, name: 'shopper' });
    expect(e.mandate).toMatchObject({ signature: 'VERIFIES', matchesRecord: true, passkeyRemoved: false });
    expect(e.mandate.signed).toMatchObject({ mandate: { mandate_id: mandate.mandate_id } });
    expect(e.request).toMatchObject({ hashMatches: true, traceId: 't1', body: { reason: 'Needed for the office' } });
    expect(e.decision).toMatchObject({
      approval: 'APPROVED', status: 'APPROVED', signature: 'VERIFIES', originalReasonsLost: false, reasons: ['ESCALATE_AMOUNT'],
    });
    expect(e.charges).toEqual([expect.objectContaining({ outcome: 'APPROVED', amount: '60000000', mcc: '5734' })]);
    expect(e.events.map((event) => event.type)).toEqual(['capture', 'refund']);
    expect(e.ledger.map((item) => item.type).sort()).toEqual(['CAPTURE_PARTIAL', 'REFUND', 'RESERVE_HOLD']);
    expect(JSON.stringify(e)).not.toContain(cardToken);
  });

  test('the downloaded file alone is enough to check the signatures', async () => {
    const { w, id } = await purchase(60);
    await decide(w, id, 'APPROVE');
    const res = await get(app, `/v1/evidence/${id}?download=1`, w.headers);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="vouchcard-evidence-${id}.json"`);
    const file = res.json() as Evidence;
    for (const proof of [file.mandate.proof, file.decision.proof!]) {
      const signature = proof.signature as Exclude<typeof proof.signature, string>;
      expect(verifyPasskey(Buffer.from(proof.signedBytes), signature, {
        credentialId: signature.credentialId, publicKeyPem: proof.publicKeyPem!, rpId: proof.rpId!, origin: proof.origin!,
      })).toBe(true);
    }
  });

  test('a changed request shows as failing', async () => {
    const { w, id } = await purchase(60);
    await decide(w, id, 'APPROVE');
    await admin.db.update(intentClearances)
      .set({ request: sql`jsonb_set(${intentClearances.request}, '{total}', '"1"')` }).where(eq(intentClearances.id, id));
    const e = await evidence(w, id);
    expect([e.decision.signature, e.request.hashMatches]).toEqual(['FAILS', false]);
    expect(e.mandate.signature).toBe('VERIFIES');
    expect(e.request.body).toMatchObject({ total: '1' });
  });

  test('a changed mandate or signature shows as failing', async () => {
    const { w, id, mandate } = await purchase(60);
    await decide(w, id, 'APPROVE');
    await admin.db.update(mandates)
      .set({ document: sql`jsonb_set(${mandates.document}, '{mandate,max_per_tx}', '"999000000"')` })
      .where(eq(mandates.id, mandate.mandate_id));
    await admin.db.update(intentClearances).set({ decisionSignature: 'bm90IGEgc2lnbmF0dXJl' }).where(eq(intentClearances.id, id));
    const e = await evidence(w, id);
    expect([e.mandate.signature, e.decision.signature]).toEqual(['FAILS', 'FAILS']);
  });

  test('where approval stands, in each state', async () => {
    const stands = async (w: World, id: string, through = app) => {
      const { decision } = await evidence(w, id, through);
      return [decision.approval, decision.signature, decision.originalReasonsLost];
    };
    const notNeeded = await purchase(40);
    expect(await stands(notNeeded.w, notNeeded.id)).toEqual(['NOT_NEEDED', null, false]);
    const denied = await purchase(300);
    expect(await stands(denied.w, denied.id)).toEqual(['DENIED_BY_RULES', null, false]);
    const waiting = await purchase(60);
    expect(await stands(waiting.w, waiting.id)).toEqual(['WAITING', null, false]);
    const later = gateway({ now: () => new Date(Date.now() + 601_000) });
    expect(await stands(waiting.w, waiting.id, later)).toEqual(['EXPIRED_UNANSWERED', null, false]);
    const rejected = await purchase(60);
    await decide(rejected.w, rejected.id, 'REJECT');
    expect(await stands(rejected.w, rejected.id)).toEqual(['REJECTED', 'VERIFIES', false]);
    const overtaken = await purchase(60);
    await overtaken.w.ledger.revokeMandate({ orgId: overtaken.w.orgId, mandateId: overtaken.mandate.mandate_id });
    await decide(overtaken.w, overtaken.id, 'APPROVE');
    expect(await stands(overtaken.w, overtaken.id)).toEqual(['APPROVED', 'VERIFIES', true]);
  });

  test('an approval signed with a key, not a passkey, verifies too', async () => {
    const { w, id } = await purchase(60);
    const keys = generateKeyPair();
    await admin.db.update(principalKeys).set({ publicKey: keys.publicKeyPem }).where(eq(principalKeys.principalId, w.principalId));
    const [row] = await admin.db.select().from(intentClearances).where(eq(intentClearances.id, id));
    const signature = signDecision({
      clearanceId: id, requestHash: hashRequest(row!.request as object), maxMicros: row!.maxMicros.toString(), decision: 'APPROVE',
    }, keys.privateKeyPem);
    await admin.db.update(intentClearances).set({ decisionSignature: signature, status: 'APPROVED' }).where(eq(intentClearances.id, id));
    const { decision } = await evidence(w, id);
    expect(decision).toMatchObject({ approval: 'APPROVED', signature: 'VERIFIES', proof: { publicKeyPem: keys.publicKeyPem, signature } });
  });

  test('a removed passkey still verifies, and is marked removed', async () => {
    const { w, id } = await purchase(60);
    await decide(w, id, 'APPROVE');
    const { passkey } = await register(app, w);
    const second = await signIn(app, passkey);
    await admin.db.update(passkeys).set({ removedAt: new Date() }).where(eq(passkeys.credentialId, w.passkey.key.credentialId));
    const e = await evidence(second, id);
    expect(e.mandate).toMatchObject({ signature: 'VERIFIES', passkeyRemoved: true });
    expect(e.decision.signature).toBe('VERIFIES');
  });

  test('a request stored without a reason verifies and has none', async () => {
    const { w, id } = await purchase(60);
    const [row] = await admin.db.select().from(intentClearances).where(eq(intentClearances.id, id));
    const { reason: _, ...old } = row!.request as Record<string, unknown>;
    await admin.db.update(intentClearances).set({ request: old, requestHash: hashRequest(old) }).where(eq(intentClearances.id, id));
    await decide(w, id, 'APPROVE');
    const e = await evidence(w, id);
    expect([e.request.hashMatches, e.decision.signature, 'reason' in e.request.body]).toEqual([true, 'VERIFIES', false]);
  });

  test("a capture naming another card's authorization appears only on its own card's evidence", async () => {
    const { w, mandate, bought: first } = await purchase(40);
    const second = await ask(url, w, mandate.mandate_id, 30);
    const { id } = await charges(first).auth(40);
    await charges(second).capture(id, 30);
    expect((await evidence(w, first.clearanceId)).events).toEqual([]);
    expect((await evidence(w, second.clearanceId)).events).toEqual([expect.objectContaining({ type: 'capture', authorizationId: id })]);
  });

  test('a card request that timed out and left nothing else is shown', async () => {
    const { w, id } = await purchase(40);
    await admin.db.insert(decisionTimings).values({
      orgId: w.orgId, kind: 'AUTHORIZATION', ref: `tx_${randomUUID()}`, clearanceId: id, outcome: 'TIMED_OUT', ms: 1000,
    });
    expect((await evidence(w, id)).charges).toEqual([
      expect.objectContaining({ outcome: 'TIMED_OUT', reasons: ['TIMEOUT'], amount: null }),
    ]);
  });

  test('a request still being decided does not claim that no approval was needed', async () => {
    const { w, id } = await purchase(40);
    await admin.db.update(intentClearances).set({ status: 'PROCESSING', verdict: null }).where(eq(intentClearances.id, id));
    expect((await evidence(w, id)).decision.approval).toBe('UNDECIDED');
  });

  test('an interrupted request says no decision was reached, not that the rules denied it', async () => {
    const { w, id } = await purchase();
    await admin.db.update(intentClearances).set({ status: 'DENIED', reasons: ['INTERRUPTED'] }).where(eq(intentClearances.id, id));
    expect((await evidence(w, id)).decision.approval).toBe('UNDECIDED');
  });

  test('anyone else, and anything else, is 404', async () => {
    const { w, id } = await purchase(40);
    const colleague = await session(app, { orgId: w.orgId, principalId: await principal(w.orgId) });
    const stranger = await session(app);
    for (const [who, which] of [[colleague, id], [stranger, id], [w, randomUUID()], [w, 'nope']] as const) {
      expect((await get(app, `/v1/evidence/${which}`, who.headers)).statusCode).toBe(404);
    }
    expect((await get(app, `/v1/evidence/${id}`)).statusCode).toBe(401);
  });

  test('no token, header or payload appears', async () => {
    const { w, id, bought } = await purchase(40);
    await charges(bought).auth(40, `ACME SUPPLIES tok_${'cd'.repeat(32)}`);
    await charges(bought).refund(1);
    const { body } = await get(app, `/v1/evidence/${id}`, w.headers);
    for (const secret of [bought.cardToken!, 'cdcdcdcd', 'card_token']) expect(body).not.toContain(secret);
  });
});
