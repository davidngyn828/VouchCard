import { createDb } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { buildApp } from './app';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const walletKey = env('WALLET_PRIVATE_KEY');
// Checked here so that a bad key is never echoed back by a library's error.
if (!/^0x[0-9a-fA-F]{64}$/.test(walletKey)) throw new Error('WALLET_PRIVATE_KEY must be 0x followed by 64 hex digits');

const { db } = createDb(env('DATABASE_URL'));
const app = buildApp({ db, ledger: createLedger({ db }), walletKey: walletKey as `0x${string}` });
await app.listen({ port: Number(process.env.PORT ?? 4004), host: process.env.HOST ?? '127.0.0.1' });
