import { createDb } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { createRedis } from '@vouchcard/unlock-store';
import { buildGateway } from './app';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

// A time limit, so that reading for the console can never sit on the database the card path uses.
const { db } = createDb(env('GATEWAY_DATABASE_URL'), 10, { statement_timeout: 5000 });
const redis = createRedis(env('REDIS_URL'));
await redis.connect();

const app = buildGateway({
  db,
  ledger: createLedger({ db }),
  redis,
  origin: process.env.CONSOLE_ORIGIN ?? 'http://localhost:3000',
  gatekeeperUrl: process.env.GATEKEEPER_URL ?? 'http://127.0.0.1:4001',
});
await app.listen({ port: Number(process.env.PORT ?? 4010), host: process.env.HOST ?? '127.0.0.1' });
