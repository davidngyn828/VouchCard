import { expect, test } from 'vitest';
import { InvalidRequestError } from '../src/index';
import { expectReconciled, setup, USD } from './helpers';

test('captures, releases, repayments and new holds all at once stay consistent', async () => {
  const s = await setup(10_000n * USD);
  const { mandateId } = await s.ledger.registerMandate({ orgId: s.orgId, signed: s.mandate() });
  const base = () => ({ orgId: s.orgId, idempotencyKey: s.key() });
  const reserve = () =>
    s.ledger.reserveHold({ ...base(), mandateId, agentDid: s.agentDid, amount: 100n * USD, currency: 'USD', mcc: '4511' });
  const holds = await Promise.all(Array.from({ length: 20 }, reserve));

  const results = await Promise.allSettled(
    holds.flatMap(({ holdId }, i) => [
      s.ledger.captureHold({ ...base(), holdId: holdId!, amount: 70n * USD, settlementRef: s.key(), final: i % 2 === 0 }),
      s.ledger.releaseHold({ ...base(), holdId: holdId! }),
      s.ledger.repayBalance({ ...base(), amount: 35n * USD, paymentRef: s.key() }),
      reserve(),
    ]),
  );

  for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(InvalidRequestError);
  await expectReconciled(s.ledger, s.orgId);
});
