import type { Db } from '@vouchcard/db';
import type { Ledger } from '@vouchcard/ledger-service';
import type { createRedis } from '@vouchcard/unlock-store';
import type { FastifyRequest } from 'fastify';

export { HttpError } from '@vouchcard/request-auth';

export type GatewayDeps = {
  db: Db;
  ledger: Ledger;
  redis: ReturnType<typeof createRedis>;
  /** The console's origin. Passkeys are bound to its hostname. */
  origin: string;
  gatekeeperUrl: string;
  fetch?: typeof fetch;
  /** How often an open activity stream looks for changes. */
  streamEveryMs?: number;
  now?: () => Date;
};

export const clock = (deps: GatewayDeps): Date => deps.now?.() ?? new Date();
export const rpId = (deps: GatewayDeps): string => new URL(deps.origin).hostname;
export type Request = FastifyRequest;
