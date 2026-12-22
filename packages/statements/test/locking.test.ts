import { randomUUID } from 'node:crypto';
import { createDb } from '@vouchcard/db';
import { TEST_ADMIN_URL, TEST_APP_URL } from '@vouchcard/db/testing';
import { createLedger } from '@vouchcard/ledger-service';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { USD, world } from './helpers';

test('an organization’s ledger stays writable while its statement is being built', async () => {
  const w = await world();
  await w.charge('2025-01-05', USD);
  const owner = createDb(TEST_ADMIN_URL, 1);
  // As the card authorizer connects: it gives up on a lock after half a second.
  const impatient = createDb(TEST_APP_URL, 2, { lock_timeout: 500 });
  try {
    let issuing!: Promise<number>;
    await owner.db.transaction(async (tx) => {
      // Stalls issuing at its first line, as a very large statement would.
      await tx.execute(sql`lock table statement_lines in exclusive mode`);
      issuing = w.issue('2025-02-01');
      const stalled = sql`select 1 from pg_locks where relation = 'statement_lines'::regclass and not granted`;
      for (let i = 0; i < 200 && (await tx.execute(stalled)).rows.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect((await tx.execute(stalled)).rows.length).toBeGreaterThan(0);
      const ledger = createLedger({ db: impatient.db });
      await expect(
        ledger.forcePost({ orgId: w.orgId, idempotencyKey: randomUUID(), amount: USD, settlementRef: randomUUID() }),
      ).resolves.toMatchObject({ status: 'POSTED' });
    });
    expect(await issuing).toBe(1);
  } finally {
    await impatient.close();
    await owner.close();
  }
});
