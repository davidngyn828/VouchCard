import { randomUUID } from 'node:crypto';
import { generateKeyPair, mandateBytes, revocationBytes, signMandate } from '@vouchcard/mandate-dsl';
import { describe, expect, test } from 'vitest';
import { gateway, get, post, principal, session } from './helpers';
import { mandateFor, usd, world } from './world';

const app = gateway();
type World = Awaited<ReturnType<typeof world>>;

const list = async (w: Pick<World, 'headers'>) => (await get(app, '/v1/mandates', w.headers)).json();
const revoke = (w: World, id: string, bytes = revocationBytes(id), passkey = w.passkey) =>
  post(app, `/v1/mandates/${id}/revoke`, { passkey: passkey.sign(bytes) }, w.headers);

describe('mandates', () => {
  test('one is created, replaced and revoked, each only with its own signature', async () => {
    const w = await world(app);
    const first = mandateFor(w.principalId, w.did);
    expect((await w.create(first)).json()).toEqual({ mandateId: first.mandate_id });

    const second = mandateFor(w.principalId, w.did, { supersedes: first.mandate_id, max_per_tx: usd(100) });
    const forged = { mandate: second, passkey: w.passkey.sign(mandateBytes(first)) };
    expect((await post(app, '/v1/mandates', forged, w.headers)).statusCode).toBe(400);
    expect((await w.create(second)).statusCode).toBe(200);
    expect(await list(w)).toMatchObject([
      { state: 'LIVE', mandate: { mandate_id: second.mandate_id }, spentToday: '0', credentialId: w.passkey.key.credentialId },
      { state: 'REVOKED', mandate: { mandate_id: first.mandate_id } },
    ]);

    expect((await revoke(w, second.mandate_id, revocationBytes(first.mandate_id))).statusCode).toBe(400);
    expect((await revoke(w, second.mandate_id)).statusCode).toBe(200);
    expect((await list(w)).map((m: any) => m.state)).toEqual(['REVOKED', 'REVOKED']);
  });

  test("another principal's mandate is neither listed, replaced nor revoked", async () => {
    const mine = await world(app);
    const mandate = mandateFor(mine.principalId, mine.did);
    await mine.create(mandate);
    const other = await session(app, { orgId: mine.orgId, principalId: await principal(mine.orgId) });
    const theirs = { ...mine, ...other };

    expect(await list(theirs)).toEqual([]);
    expect((await revoke(theirs, mandate.mandate_id)).statusCode).toBe(404);
    const takeover = mandateFor(other.principalId, mine.did, { supersedes: mandate.mandate_id });
    const asMe = { mandate: takeover, passkey: other.passkey.sign(mandateBytes(takeover)) };
    expect((await post(app, '/v1/mandates', asMe, other.headers)).statusCode).toBe(400);
    expect((await list(mine))[0].state).toBe('LIVE');
  });

  test('a mandate naming another principal is refused', async () => {
    const w = await world(app);
    const other = await principal(w.orgId);
    expect((await w.create(mandateFor(other, w.did))).statusCode).toBe(400);
  });

  test('an Ed25519 mandate is listed too', async () => {
    const w = await world(app);
    const keys = generateKeyPair();
    const principalId = randomUUID();
    await w.ledger.addPrincipalKey({ orgId: w.orgId, principalId, publicKeyPem: keys.publicKeyPem });
    const mine = await session(app, { orgId: w.orgId, principalId });
    const mandate = mandateFor(principalId, w.did);
    await w.ledger.registerMandate({ orgId: w.orgId, signed: signMandate(mandate, keys.privateKeyPem) });
    const [entry] = await list(mine);
    expect(entry).toMatchObject({ state: 'LIVE', mandate: { mandate_id: mandate.mandate_id } });
    expect(entry.credentialId).toBeUndefined();
  });

  test('the overview and the agents are the organization’s', async () => {
    const w = await world(app);
    expect((await get(app, '/v1/overview', w.headers)).json()).toEqual({
      limit: '1000000000', available: '1000000000', held: '0', receivable: '0',
    });
    expect((await get(app, '/v1/agents', w.headers)).json()).toEqual([{ did: w.did, name: 'shopper', status: 'ACTIVE' }]);
  });
});
