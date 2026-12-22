import { cardTransactions, intentClearances, virtualCards, type Db } from '@vouchcard/db';
import { safeError, type UnlockStore } from '@vouchcard/unlock-store';
import { and, eq } from 'drizzle-orm';
import type { Redis } from '@vouchcard/unlock-store';
import type { Browser } from 'playwright';
import { fillCheckout } from './fill';
import type { Issuer } from './issuer';
import { isSettled, recorded, waitForOutcome, type Result } from './records';
import { sendToken } from './token';

export type ProxyDeps = {
  db: Db;
  redis: Redis;
  store: UnlockStore;
  shops: string[];
  processors: string[];
  issuer: Issuer;
  browser: () => Promise<Browser>;
  waitMs?: number;
  now?: () => Date;
  /** Which addresses a shop page may not reach before anything is typed. */
  isPrivate?: (address: string) => boolean;
};

export type CheckoutRequest = { clearanceId: string; checkoutUrl: string; method: 'autofill' | 'token' };
type Agent = { orgId: string; agentId: string };

const notAttempted = (reason: string): Result => ({ status: 'not_attempted', reasons: [reason] });

const sentKey = (clearanceId: string) => `vouch:sent:${clearanceId}`;
const SENT_SECONDS = 86_400;

/** The origin of an address that carries no user name or password. */
function originOf(address: unknown): string | undefined {
  const url = typeof address === 'string' ? URL.parse(address) : null;
  return url && !url.username && !url.password ? url.origin : undefined;
}

/** Long enough after a clearance runs out for an authorization that started in time to have finished. */
const SETTLE_MS = 30_000;

/**
 * What became of a clearance's charge, ending its unlock first if the answer is a refusal. Once the clearance
 * has run out, nothing on record means nothing was charged, and nothing can be.
 */
async function outcomeOf(deps: ProxyDeps, clearanceId: string): Promise<Result> {
  const [clearance] = await deps.db.select().from(intentClearances).where(eq(intentClearances.id, clearanceId));
  const [card] = await deps.db.select().from(virtualCards).where(eq(virtualCards.clearanceId, clearanceId));
  const end = async () => (card ? deps.store.revoke(card.token) : true);
  const now = deps.now?.() ?? new Date();
  const over = !!clearance?.expiresAt && clearance.expiresAt.getTime() + SETTLE_MS <= now.getTime();

  const result = await waitForOutcome(deps.db, clearanceId, over ? 0 : (deps.waitMs ?? 10_000), end);
  if (result.status !== 'unknown' || !over || !(await end())) return result;
  const found = await recorded(deps.db, clearanceId);
  if (found) return found;
  const pending = await deps.db.select({ id: cardTransactions.id }).from(cardTransactions)
    .where(and(eq(cardTransactions.clearanceId, clearanceId), eq(cardTransactions.state, 'PENDING'))).limit(1);
  return pending.length ? result : { status: 'declined', reasons: ['NOT_CHARGED'] };
}

/** `not_attempted`, but only when it is certain that nothing was ever sent for the clearance. */
async function nothingSent(deps: ProxyDeps, clearanceId: string, reason: string): Promise<Result> {
  try {
    if (!(await deps.redis.exists(sentKey(clearanceId)))) return notAttempted(reason);
  } catch (error) {
    console.error('reading the sent marker failed:', safeError(error));
  }
  return { status: 'unknown' };
}

/** The card to pay with, or the answer to give without sending anything. */
async function prepare(deps: ProxyDeps, agent: Agent, input: CheckoutRequest): Promise<Result | { token: string; maxMicros: bigint; origin: string }> {
  const [clearance] = await deps.db.select().from(intentClearances).where(and(
    eq(intentClearances.id, input.clearanceId),
    eq(intentClearances.orgId, agent.orgId),
    eq(intentClearances.agentId, agent.agentId),
  ));
  if (!clearance) return notAttempted('NO_SUCH_CLEARANCE');

  const before = await recorded(deps.db, clearance.id);
  if (before && isSettled(before)) return before;
  if (await deps.redis.exists(sentKey(clearance.id))) return outcomeOf(deps, clearance.id);
  /** Why nothing will be sent. A refusal already on record is the better answer, if nothing can change it. */
  const cannot = async (reason: string): Promise<Result> =>
    before && (await deps.store.revoke(token)) ? before : notAttempted(reason);

  const [card] = await deps.db.select().from(virtualCards).where(eq(virtualCards.clearanceId, clearance.id));
  const token = card?.token ?? '';
  if (clearance.status !== 'APPROVED') return cannot('NOT_APPROVED');
  const now = deps.now?.() ?? new Date();
  if (!clearance.expiresAt || clearance.expiresAt <= now) return cannot('EXPIRED');
  if (card?.status !== 'ACTIVE') return cannot('ALREADY_USED');
  if (!(await deps.store.get(card.token))) return cannot('EXPIRED');

  const url = URL.parse(input.checkoutUrl);
  if (!url || !deps.shops.includes(url.origin)) return notAttempted('NOT_LISTED_SHOP');
  const cleared = originOf((clearance.request as { merchant?: { url?: unknown } }).merchant?.url);
  // Two addresses that cannot be read are not the same address.
  if (!cleared || originOf(input.checkoutUrl) !== cleared) return notAttempted('WRONG_ORIGIN');

  return { token: card.token, maxMicros: clearance.maxMicros, origin: url.origin };
}

export async function checkout(deps: ProxyDeps, agent: Agent, input: CheckoutRequest): Promise<Result> {
  try {
    const ready = await prepare(deps, agent, input);
    if ('status' in ready) return ready;

    /** One send per clearance, ever: a restart or a second call finds the marker. */
    const claim = async () => (await deps.redis.set(sentKey(input.clearanceId), '1', 'EX', SENT_SECONDS, 'NX')) === 'OK';

    const outcome = () => outcomeOf(deps, input.clearanceId);
    if (input.method === 'token') {
      if (await claim()) await sendToken(input.checkoutUrl, ready.token);
      return await outcome();
    }

    let result: Result = { status: 'unknown' };
    const filled = await fillCheckout({
      browser: await deps.browser(), url: input.checkoutUrl, shopOrigin: ready.origin, processors: deps.processors,
      maxMicros: ready.maxMicros, card: () => deps.issuer(ready.token), claim, isPrivate: deps.isPrivate,
      // Waited for while the page is still open: closing it could stop the submission.
      settled: async () => void (result = await outcome()),
    });
    if (filled.sent) return result;
    // Another call may have sent in the meantime.
    return filled.reason === 'ALREADY_SENT' ? await outcome() : await nothingSent(deps, input.clearanceId, filled.reason);
  } catch (error) {
    // Only the kind of error: a message could quote what was being typed.
    console.error('checkout failed:', safeError(error));
    return nothingSent(deps, input.clearanceId, 'UNAVAILABLE');
  }
}
