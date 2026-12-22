import { chainUses, type Db } from '@vouchcard/db';
import { and, eq } from 'drizzle-orm';

export type NonceQuery = { network: string; asset: string; payer: string; nonce: string };

/** The one question asked of a blockchain: has this authorization been spent? */
export type Chain = { isUsed(query: NonceQuery): Promise<boolean> };

/** A stand-in that keeps spent nonces in PostgreSQL. */
export const simulatedChain = (db: Db): Chain => ({
  async isUsed({ network, asset, payer, nonce }) {
    const rows = await db
      .select({ nonce: chainUses.nonce })
      .from(chainUses)
      .where(and(eq(chainUses.network, network), eq(chainUses.asset, asset), eq(chainUses.payer, payer), eq(chainUses.nonce, nonce)));
    return rows.length > 0;
  },
});
