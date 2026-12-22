import { randomBytes, randomUUID } from 'node:crypto';
import { agentIdentities, cardTransactions, createDb, holds, intentClearances, virtualCards } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate } from '@vouchcard/mandate-dsl';
import { eq } from 'drizzle-orm';
import { afterAll, expect } from 'vitest';

export const { db, close } = createDb(TEST_APP_URL, 20);
afterAll(() => close());

export const USD = 1_000_000n;
export const later = (ms: number) => () => new Date(Date.now() + ms);
export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;

export async function world() {
  const ledger = createLedger({ db });
  const orgId = await ledger.createOrganization({ name: 'sweep' });
  const principalId = randomUUID();
  const keys = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: keys.publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: 'a' });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: 10_000n * USD });
  const { mandateId } = await ledger.registerMandate({
    orgId,
    signed: signMandate(
      {
        version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did,
        max_per_tx: String(1000n * USD), daily_limit: String(9000n * USD), monthly_cap: String(9000n * USD),
        blocked_mccs: [], allowed_currencies: ['USD'], expires_at: '2099-01-01T00:00:00Z',
        semantic_objective: 'office supplies', escalation: {},
      },
      keys.privateKeyPem,
    ),
  });
  const [agent] = await db.select().from(agentIdentities).where(eq(agentIdentities.orgId, orgId));

  const hold = async (clearanceId?: string) => {
    const res = await ledger.reserveHold({
      orgId, idempotencyKey: randomUUID(), mandateId, agentDid: did, amount: 100n * USD, currency: 'USD', mcc: '5734', clearanceId,
    });
    return res.holdId!;
  };

  /** A hold with its card and card transaction, as the webhook leaves them in the given state. */
  async function charge(state: 'PENDING' | 'AUTHORIZED' | 'DECLINED') {
    const clearanceId = randomUUID();
    await db.insert(intentClearances).values({
      id: clearanceId, orgId, agentId: agent!.id, mandateId, idempotencyKey: randomUUID(), requestHash: 'h', request: {},
      merchantNameNormalized: 'ACME', requestedMicros: 100n * USD, maxMicros: 103n * USD, mcc: '5734', currency: 'USD',
      firstTimeMerchant: true, status: 'APPROVED', traceId: 't',
    });
    const token = `tok_${randomBytes(32).toString('hex')}`;
    const [card] = await db.insert(virtualCards).values({
      orgId, clearanceId, mandateId, issuerProvider: 'simulated', token,
      cardType: 'SINGLE_USE', status: 'ACTIVE',
    }).returning();
    const holdId = await hold(clearanceId);
    const txId = `tx_${randomUUID()}`;
    await db.insert(cardTransactions).values({
      orgId, cardId: card!.id, clearanceId, issuerProvider: 'simulated', issuerTxId: txId, state, fingerprint: 'f',
      mcc: '5734', merchantDescriptor: 'ACME', amountMicros: 100n * USD, payload: {}, holdId,
    });
    return { holdId, txId, token };
  }

  /** A clearance and its card as an interrupted request leaves them. */
  async function request(values: Partial<typeof intentClearances.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(intentClearances).values({
      id, orgId, agentId: agent!.id, mandateId, idempotencyKey: randomUUID(), requestHash: 'h', request: {},
      merchantNameNormalized: 'ACME', requestedMicros: 100n * USD, maxMicros: 103n * USD, mcc: '5734', currency: 'USD',
      firstTimeMerchant: true, status: 'PROCESSING', traceId: 't', ...values,
    });
    await db.insert(virtualCards).values({
      orgId, clearanceId: id, mandateId, issuerProvider: 'simulated', token: `tok_${randomBytes(32).toString('hex')}`,
      cardType: 'SINGLE_USE', status: 'ACTIVE',
    });
    const read = async () => {
      const [row] = await db.select().from(intentClearances).where(eq(intentClearances.id, id));
      const [card] = await db.select().from(virtualCards).where(eq(virtualCards.clearanceId, id));
      return { status: row!.status, reasons: row!.reasons, card: card!.status };
    };
    return { id, read };
  }

  const balances = async () => {
    const b = await ledger.getBalances(orgId);
    expect(b).toEqual(await ledger.entryTotals(orgId));
    return { held: b.held / USD, owed: b.receivable / USD };
  };
  const holdStatus = async (id: string) => (await db.select().from(holds).where(eq(holds.id, id)))[0]!.status;
  const txState = async (id: string) =>
    (await db.select().from(cardTransactions).where(eq(cardTransactions.issuerTxId, id)))[0]!;

  return { ledger, orgId, hold, charge, request, balances, holdStatus, txState };
}
