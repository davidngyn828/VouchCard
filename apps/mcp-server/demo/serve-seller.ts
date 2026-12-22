import { randomBytes } from 'node:crypto';
import { createDb } from '@vouchcard/db';
import { startSeller } from './seller';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
// The database stands in for the chain here.
const { db } = createDb(url);
const seller = await startSeller(db, { port: Number(process.env.PORT ?? 4006), priceMicros: 4_000n, payTo: `0x${randomBytes(20).toString('hex')}` });
console.log(`A simulated x402 seller is at ${seller.url}, asking $0.004.`);
