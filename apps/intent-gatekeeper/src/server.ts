import { createDb, timingRecorder } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { createRedis, unlockStore } from '@vouchcard/unlock-store';
import { buildApp } from './app';
import { selectVerifier } from './verifier';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const { db } = createDb(env('DATABASE_URL'));
// A pool of its own: recording how long a decision took must never hold up making one.
const timings = createDb(env('DATABASE_URL'), 2, { connectionTimeoutMillis: 500, statement_timeout: 500, lock_timeout: 500 });
const redis = createRedis(env('REDIS_URL'));
await redis.connect();

const app = buildApp({ db, ledger: createLedger({ db }), store: unlockStore(redis), verifier: selectVerifier(process.env), timings: timingRecorder(timings.db) });
await app.listen({ port: Number(process.env.PORT ?? 4001), host: process.env.HOST ?? '127.0.0.1' });
