import { describe, expect, test } from 'vitest';
import { sweep } from '../src/sweep';
import { DAY, db, later, MINUTE, world } from './helpers';

const run = (w: Awaited<ReturnType<typeof world>>, ms: number) => sweep({ db, ledger: w.ledger, now: later(ms) });
const denied = { status: 'DENIED', reasons: ['INTERRUPTED'], card: 'USED' };

describe('a clearance nobody will finish', () => {
  test('a first request stuck for over five minutes is denied and its card closed', async () => {
    const w = await world();
    const stuck = await w.request();
    await run(w, 4 * MINUTE);
    expect(await stuck.read()).toMatchObject({ status: 'PROCESSING', card: 'ACTIVE' });
    await run(w, 6 * MINUTE);
    expect(await stuck.read()).toEqual(denied);
  });

  test('an approved request is left until five minutes after its window ended', async () => {
    const w = await world();
    const stuck = await w.request({
      createdAt: new Date(Date.now() - 60 * MINUTE), decisionSignature: 's', expiresAt: new Date(),
    });
    await run(w, 4 * MINUTE);
    expect(await stuck.read()).toMatchObject({ status: 'PROCESSING', card: 'ACTIVE' });
    await run(w, 6 * MINUTE);
    expect(await stuck.read()).toEqual(denied);
  });

  test('rows that are not processing are untouched', async () => {
    const w = await world();
    const approved = await w.request({ status: 'APPROVED' });
    const waiting = await w.request({ status: 'PENDING_APPROVAL' });
    await run(w, 8 * DAY);
    expect(await approved.read()).toMatchObject({ status: 'APPROVED', card: 'ACTIVE' });
    expect(await waiting.read()).toMatchObject({ status: 'PENDING_APPROVAL', card: 'ACTIVE' });
  });
});
