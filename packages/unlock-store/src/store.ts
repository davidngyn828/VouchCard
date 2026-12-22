import { Redis } from 'ioredis';

export type { Redis };

export type Unlock = {
  cardId: string; cardToken: string; clearanceId: string; orgId: string; mandateId: string; agentDid: string;
  maxMicros: string; currency: 'USD'; merchant: string; firstTimeMerchant: boolean; approvalRef?: string;
};

export type Decision = { fingerprint: string; result: 'APPROVED' | 'DECLINED'; reasons: string[] };

/** Fails fast when Redis is away: a queued command could succeed after a decline was sent. Call connect() first. */
export const createRedis = (url: string): Redis =>
  new Redis(url, { lazyConnect: true, enableOfflineQueue: false, commandTimeout: 200, maxRetriesPerRequest: 1 });

const CLAIM = `
if redis.call('exists', KEYS[1]) == 0 then return 0 end
local holder = redis.call('hget', KEYS[1], 'claimedBy')
if holder and holder ~= ARGV[1] then return 0 end
redis.call('hset', KEYS[1], 'claimedBy', ARGV[1])
return 1`;

const RELEASE = `
if redis.call('hget', KEYS[1], 'claimedBy') == ARGV[1] then redis.call('hdel', KEYS[1], 'claimedBy') end
return 1`;

const REVOKE = `
if redis.call('hexists', KEYS[1], 'claimedBy') == 1 then return 0 end
redis.call('del', KEYS[1])
return 1`;

const unlockKey = (token: string) => `vouch:unlock:${token}`;
const decisionKey = (txId: string) => `vouch:decision:${txId}`;

export function unlockStore(redis: Redis) {
  return {
    async put(unlock: Unlock, ttlSeconds = 300): Promise<void> {
      const key = unlockKey(unlock.cardToken);
      const results = await redis.multi()
        .hset(key, 'data', JSON.stringify(unlock))
        .expire(key, ttlSeconds)
        .exec();
      // A half-written unlock would never expire, so report it rather than carry on.
      const failed = results?.find(([error]) => error)?.[0];
      if (!results || failed) throw failed ?? new Error('unlock was not stored');
    },
    async get(token: string): Promise<Unlock | undefined> {
      const data = await redis.hget(unlockKey(token), 'data');
      return data ? (JSON.parse(data) as Unlock) : undefined;
    },
    async claim(token: string, txId: string): Promise<boolean> {
      return (await redis.eval(CLAIM, 1, unlockKey(token), txId)) === 1;
    },
    async release(token: string, txId: string): Promise<void> {
      await redis.eval(RELEASE, 1, unlockKey(token), txId);
    },
    /** End an unlock so that nothing more can be approved on it. False while an authorization holds it. */
    async revoke(token: string): Promise<boolean> {
      return (await redis.eval(REVOKE, 1, unlockKey(token))) === 1;
    },
    async getDecision(txId: string): Promise<Decision | undefined> {
      const data = await redis.get(decisionKey(txId));
      return data ? (JSON.parse(data) as Decision) : undefined;
    },
    async putDecision(txId: string, decision: Decision): Promise<void> {
      const value = JSON.stringify(decision);
      // A late duplicate's decline must not overwrite a recorded approval.
      if (decision.result === 'DECLINED') await redis.set(decisionKey(txId), value, 'EX', 86_400, 'NX');
      else await redis.set(decisionKey(txId), value, 'EX', 86_400);
    },
  };
}

export type UnlockStore = ReturnType<typeof unlockStore>;
