import { randomUUID } from 'node:crypto';
import { createDb, mandates, passkeys, principalKeys } from '@vouchcard/db';
import { TEST_ADMIN_URL } from '@vouchcard/db/testing';
import { generateKeyPair, mandateBytes, signMandate, type Mandate } from '@vouchcard/mandate-dsl';
import { softPasskey } from '@vouchcard/mandate-dsl/testing';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, expect, test } from 'vitest';
import { setup, USD, type Setup } from './helpers';

// Passkeys are added by the gateway's user, which this package does not use.
const owner = createDb(TEST_ADMIN_URL);
afterAll(owner.close);

async function addPasskey(s: Setup, principalId = s.principalId) {
  const passkey = softPasskey();
  const [key] = await owner.db.select().from(principalKeys)
    .where(and(eq(principalKeys.orgId, s.orgId), eq(principalKeys.principalId, principalId)));
  await owner.db.insert(passkeys).values({
    orgId: s.orgId, principalKeyId: key!.id, credentialId: passkey.key.credentialId, publicKey: passkey.key.publicKeyPem,
    rpId: passkey.key.rpId, origin: passkey.key.origin, name: 'test',
  });
  const remove = () => owner.db.update(passkeys).set({ removedAt: new Date() })
    .where(eq(passkeys.credentialId, passkey.key.credentialId));
  return { ...passkey, remove };
}

const unsigned = (s: Setup, overrides: Partial<Mandate> = {}): Mandate => s.mandate(overrides).mandate;
const bySigner = (passkey: ReturnType<typeof softPasskey>, mandate: Mandate) => ({ mandate, passkey: passkey.sign(mandateBytes(mandate)) });

const hold = (s: Setup, mandateId: string) =>
  s.ledger.reserveHold({
    orgId: s.orgId, idempotencyKey: randomUUID(), mandateId, agentDid: s.agentDid, amount: USD, currency: 'USD', mcc: '5734',
  });

test('a passkey mandate registers, holds for a card and debits a micro-payment', async () => {
  const s = await setup();
  const passkey = await addPasskey(s);
  const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed: bySigner(passkey, unsigned(s)) });
  expect((await hold(s, mandateId)).status).toBe('POSTED');
  const micro = await s.ledger.microDebit({
    orgId: s.orgId, idempotencyKey: randomUUID(), mandateId, agentDid: s.agentDid, amount: 1000n, currency: 'USD',
  });
  expect(micro.status).toBe('POSTED');
});

test('a removed passkey cannot register, and its earlier mandate still spends', async () => {
  const s = await setup();
  const passkey = await addPasskey(s);
  const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed: bySigner(passkey, unsigned(s)) });
  await passkey.remove();
  await expect(s.ledger.registerMandate({ orgId: s.orgId, signed: bySigner(passkey, unsigned(s)) })).rejects.toThrow('bad signature');
  expect((await hold(s, mandateId)).status).toBe('POSTED');
});

test("another principal's passkey is refused", async () => {
  const s = await setup();
  const other = randomUUID();
  await s.ledger.addPrincipalKey({ orgId: s.orgId, principalId: other, publicKeyPem: generateKeyPair().publicKeyPem });
  const theirs = await addPasskey(s, other);
  await expect(s.ledger.registerMandate({ orgId: s.orgId, signed: bySigner(theirs, unsigned(s)) })).rejects.toThrow('bad signature');
});

test('another principal cannot supersede or revoke my mandate', async () => {
  const s = await setup();
  const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed: s.mandate() });
  const other = randomUUID();
  const theirKeys = generateKeyPair();
  await s.ledger.addPrincipalKey({ orgId: s.orgId, principalId: other, publicKeyPem: theirKeys.publicKeyPem });
  const takeover = signMandate(unsigned(s, { principal_id: other, supersedes: mandateId }), theirKeys.privateKeyPem);
  await expect(s.ledger.registerMandate({ orgId: s.orgId, signed: takeover })).rejects.toThrow('superseded');
  await expect(s.ledger.revokeMandate({ orgId: s.orgId, mandateId, principalId: other })).rejects.toThrow('mandate');
  expect((await hold(s, mandateId)).status).toBe('POSTED');
  await s.ledger.revokeMandate({ orgId: s.orgId, mandateId, principalId: s.principalId });
  expect((await hold(s, mandateId)).reasons).toContain('REVOKED');
});

test('a stored passkey mandate whose document was altered is denied BAD_SIGNATURE', async () => {
  const s = await setup();
  const passkey = await addPasskey(s);
  const signed = bySigner(passkey, unsigned(s));
  const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed });
  const altered = { ...signed, mandate: { ...signed.mandate, max_per_tx: '1' } };
  // The database refuses document changes even to its owner, unless its triggers are off.
  await owner.db.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.update(mandates).set({ document: altered }).where(eq(mandates.id, mandateId));
  });
  expect((await hold(s, mandateId)).reasons).toEqual(['BAD_SIGNATURE']);
});
