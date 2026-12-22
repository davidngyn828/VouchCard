import { createDb, timingRecorder } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { createRedis, unlockStore } from '@vouchcard/unlock-store';
import { buildApp } from './app';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

// Short timeouts: a slow hold must fail rather than commit after a decline was sent.
const { db } = createDb(env('DATABASE_URL'), 20, {
  connectionTimeoutMillis: 500,
  lock_timeout: 500,
  statement_timeout: 500,
});
// A pool of its own, so that a slow timing write can never take a connection a card decision needs.
const timings = createDb(env('DATABASE_URL'), 2, { connectionTimeoutMillis: 500, lock_timeout: 500, statement_timeout: 500 });
const redis = createRedis(env('REDIS_URL'));
await redis.connect();

const app = buildApp({ db, ledger: createLedger({ db }), store: unlockStore(redis), secret: env('WEBHOOK_SECRET'), timings: timingRecorder(timings.db) });
await app.listen({ port: Number(process.env.PORT ?? 4002), host: process.env.HOST ?? '127.0.0.1' });
