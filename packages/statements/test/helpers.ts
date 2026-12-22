import { randomBytes, randomUUID } from 'node:crypto';
import {
  agentIdentities, cardEvents, cardTransactions, createDb, intentClearances, payments, statementLines, statements, virtualCards,
} from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { createLedger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate } from '@vouchcard/mandate-dsl';
import { asc, eq } from 'drizzle-orm';
import { afterAll, expect } from 'vitest';
import { issueOrgStatements, statementStatus } from '../src/index';

export const { db, close } = createDb(TEST_APP_URL, 30);
afterAll(() => close());

export const USD = 1_000_000n;
export const at = (iso: string) => new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso);

/** An organization whose ledger operations can be dated. */
export async function world() {
  let clock = at('2025-01-01');
  const ledger = createLedger({ db, now: () => clock });
  const orgId = await ledger.createOrganization({ name: 'bill' });
  const principalId = randomUUID();
  const keys = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: keys.publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: 'a' });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: 100_000n * USD });
  const { mandateId } = await ledger.registerMandate({
    orgId,
    signed: signMandate(
      {
        version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did,
        max_per_tx: String(10_000n * USD), daily_limit: String(90_000n * USD), monthly_cap: String(90_000n * USD),
        blocked_mccs: [], allowed_currencies: ['USD'], expires_at: '2099-01-01T00:00:00Z',
        semantic_objective: 'x', escalation: {},
      },
      keys.privateKeyPem,
    ),
  });
  const [agent] = await db.select().from(agentIdentities).where(eq(agentIdentities.orgId, orgId));
  const base = (when: string) => {
    clock = at(when);
    return { orgId, idempotencyKey: randomUUID() };
  };

  const charge = (when: string, amount: bigint, ref: string = randomUUID()) =>
    ledger.forcePost({ ...base(when), amount, settlementRef: ref });
  const refund = (when: string, amount: bigint, ref: string = randomUUID()) =>
    ledger.refund({ ...base(when), amount, refundRef: ref });
  const repay = (when: string, amount: bigint, ref: string = randomUUID()) =>
    ledger.repayBalance({ ...base(when), amount, paymentRef: ref });

  /** A card with its approval, and an issuer event for it, as settlement leaves them. */
  async function cardEvent(descriptor: string) {
    const clearanceId = randomUUID();
    const token = `tok_${randomBytes(32).toString('hex')}`;
    const eventId = `ev_${randomUUID()}`;
    await db.insert(intentClearances).values({
      id: clearanceId, orgId, agentId: agent!.id, mandateId, idempotencyKey: randomUUID(), requestHash: 'h', request: {},
      merchantNameNormalized: 'ACME SUPPLIES', requestedMicros: USD, maxMicros: USD, mcc: '5734', currency: 'USD',
      firstTimeMerchant: true, status: 'APPROVED', traceId: 't',
    });
    const [card] = await db.insert(virtualCards).values({
      orgId, clearanceId, mandateId, issuerProvider: 'simulated', token, cardType: 'SINGLE_USE', status: 'USED',
    }).returning();
    if (descriptor) {
      await db.insert(cardTransactions).values({
        orgId, cardId: card!.id, clearanceId, issuerProvider: 'simulated', issuerTxId: randomUUID(), state: 'AUTHORIZED',
        fingerprint: 'f', mcc: '5734', merchantDescriptor: descriptor, amountMicros: USD, payload: {},
      });
    }
    await db.insert(cardEvents).values({
      provider: 'simulated', eventId, type: 'capture', fingerprint: 'f', payload: { card_token: token },
    });
    return { ref: `event:simulated:${eventId}`, token };
  }

  async function x402(when: string, amount: bigint) {
    const payTo = `0x${randomBytes(20).toString('hex')}`;
    const paymentId = randomUUID();
    await db.insert(payments).values({
      id: paymentId, orgId, agentId: agent!.id, mandateId, idempotencyKey: randomUUID(), requestHash: 'h', network: 'n',
      asset: 'a', payer: 'p', payTo, amountMicros: amount, nonce: randomUUID(), validBefore: at(when), state: 'RECEIVED',
    });
    const { holdId } = await ledger.reserveMicroHold({ ...base(when), mandateId, agentDid: did, amount, currency: 'USD', payee: payTo });
    await ledger.captureHold({ ...base(when), holdId: holdId!, amount, settlementRef: `x402:${paymentId}` });
    return payTo;
  }

  const issue = (when: string) => issueOrgStatements(db, orgId, at(when));
  const all = () => db.select().from(statements).where(eq(statements.orgId, orgId)).orderBy(asc(statements.month));
  const lines = (statementId: string) =>
    db.select().from(statementLines).where(eq(statementLines.statementId, statementId)).orderBy(asc(statementLines.at));
  const status = async (month: string, when: string) =>
    statementStatus(db, (await all()).find((s) => s.month === month)!, at(when));

  /** Each statement follows the last, matches its lines, and together with what is unbilled equals the ledger. */
  async function expectReconciled() {
    let balance = 0n;
    const billed = new Set<string>();
    for (const statement of await all()) {
      expect(statement.openingMicros).toBe(balance);
      const own = await lines(statement.id);
      balance += own.reduce((sum, line) => sum + line.amountMicros, 0n);
      own.forEach((line) => billed.add(line.ledgerTxId));
      expect(statement.closingMicros).toBe(balance);
    }
    return { billed: billed.size, closing: balance, receivable: (await ledger.getBalances(orgId)).receivable };
  }

  return { ledger, orgId, charge, refund, repay, cardEvent, x402, issue, all, lines, status, expectReconciled };
}
