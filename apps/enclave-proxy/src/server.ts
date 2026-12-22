import { createDb } from '@vouchcard/db';
import { createRedis, unlockStore } from '@vouchcard/unlock-store';
import { chromium, type Browser } from 'playwright';
import { buildApp } from './app';
import { loadConfig } from './config';
import { LAUNCH_ARGS } from './egress';
import { issuerClient } from './issuer';

const config = loadConfig(process.env);
// The proxy only reads: the database refuses anything else on these connections.
const { db } = createDb(config.databaseUrl, 10, { options: '-c default_transaction_read_only=on' });
const redis = createRedis(config.redisUrl);
await redis.connect();

let browser: Promise<Browser> | undefined;
const app = buildApp({
  db, redis, store: unlockStore(redis),
  shops: config.shops, processors: config.processors,
  issuer: issuerClient(config.issuerUrl, config.revealSecret),
  // Launched when first needed, and again if it dies or would not start. The browser library would otherwise
  // take over the stop signals and leave this process listening.
  browser: () => (browser ??= chromium.launch({ args: LAUNCH_ARGS, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }).then(
    (launched) => launched.on('disconnected', () => (browser = undefined)),
    (error) => {
      browser = undefined;
      throw error;
    },
  )),
});
await app.listen({ port: Number(process.env.PORT ?? 4007), host: '127.0.0.1' });
