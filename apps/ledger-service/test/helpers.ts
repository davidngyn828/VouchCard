import { randomUUID } from 'node:crypto';
import { createDb } from '@vouchcard/db';
import { generateKeyPair, signMandate, type Mandate } from '@vouchcard/mandate-dsl';
import { afterAll, expect } from 'vitest';
import { createLedger, type Ledger } from '../src/index';

// The app role, so tests run with production privileges. Wide pool: requests must really be parallel.
const { db, close } = createDb(
  process.env.DATABASE_URL ?? 'postgres://vouch_app:vouch_app_local@127.0.0.1:54329/vouchcard',
  60,
);
afterAll(close);

export { db };
export const USD = 1_000_000n;

export type Setup = Awaited<ReturnType<typeof setup>>;

/** A fresh organization with one principal key, one agent and a credit line. */
export async function setup(limit: bigint = 1000n * USD, now?: () => Date) {
  const ledger = createLedger({ db, now });
  const orgId = await ledger.createOrganization({ name: 'test' });
  const keys = generateKeyPair();
  const principalId = randomUUID();
  const agentDid = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: keys.publicKeyPem });
  await ledger.registerAgent({ orgId, did: agentDid, name: 'agent' });
  const key = () => randomUUID();
  await ledger.setCreditLimit({ orgId, idempotencyKey: key(), limit });

  const mandate = (overrides: Partial<Mandate> = {}) =>
    signMandate(
      {
        version: 1,
        mandate_id: randomUUID(),
        principal_id: principalId,
        agent_did: agentDid,
        max_per_tx: String(100_000n * USD),
        daily_limit: String(100_000n * USD),
        monthly_cap: String(100_000n * USD),
        blocked_mccs: [],
        allowed_currencies: ['USD'],
        expires_at: '2099-01-01T00:00:00Z',
        semantic_objective: 'test',
        escalation: {},
        ...overrides,
      },
      keys.privateKeyPem,
    );

  return { ledger, orgId, keys, principalId, agentDid, key, mandate };
}

/** Cached balances must equal what the entries say, and the invariant must hold. */
export async function expectReconciled(ledger: Ledger, orgId: string) {
  const balances = await ledger.getBalances(orgId);
  expect(balances).toEqual(await ledger.entryTotals(orgId));
  expect(balances.limit).toBe(balances.available + balances.held + balances.receivable);
  return balances;
}
