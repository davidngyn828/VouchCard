import { createDb } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { simulatedIssuer } from '@vouchcard/rail-adapters';
import { buildApp } from './app';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const { db } = createDb(env('DATABASE_URL'));
const app = buildApp({ db, ledger: createLedger({ db }), adapter: simulatedIssuer, secret: env('WEBHOOK_SECRET') });
await app.listen({ port: Number(process.env.PORT ?? 4003), host: process.env.HOST ?? '127.0.0.1' });
