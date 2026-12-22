import { createDb } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { buildApp } from './app';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const { db } = createDb(env('DATABASE_URL'));
const app = buildApp({ db, ledger: createLedger({ db }), bankSecret: env('BANK_WEBHOOK_SECRET') });
await app.listen({ port: Number(process.env.PORT ?? 4005), host: process.env.HOST ?? '127.0.0.1' });
