import { randomUUID } from 'node:crypto';
import { mandates } from '@vouchcard/db';
import { generateKeyPair, signMandate } from '@vouchcard/mandate-dsl';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { InvalidRequestError, NotFoundError } from '../src/index';
import { db, setup, type Setup } from './helpers';

const row = async (id: string) => (await db.select().from(mandates).where(eq(mandates.id, id)))[0]!;
const register = (s: Setup, signed: unknown) => s.ledger.registerMandate({ orgId: s.orgId, signed });

describe('mandates', () => {
  test('registers a signed mandate', async () => {
    const s = await setup();
    const signed = s.mandate();
    expect(await register(s, signed)).toEqual({ mandateId: signed.mandate.mandate_id });
    expect((await row(signed.mandate.mandate_id)).chainId).toBe(signed.mandate.mandate_id);
  });

  test.each<[string, (s: Setup) => unknown]>([
    ['bad signature', (s) => signMandate(s.mandate().mandate, generateKeyPair().privateKeyPem)],
    ['unknown principal', (s) => s.mandate({ principal_id: randomUUID() })],
    ['unknown agent', (s) => s.mandate({ agent_did: 'did:example:nobody' })],
    ['malformed input', () => ({ nope: true })],
  ])('refuses %s', async (_name, make) => {
    const s = await setup();
    await expect(register(s, make(s))).rejects.toThrow(InvalidRequestError);
  });

  test('refuses a duplicate id', async () => {
    const s = await setup();
    const signed = s.mandate();
    await register(s, signed);
    await expect(register(s, signed)).rejects.toThrow(InvalidRequestError);
  });

  test('replacement revokes the old mandate and keeps its chain', async () => {
    const s = await setup();
    const a = s.mandate();
    await register(s, a);
    const b = s.mandate({ supersedes: a.mandate.mandate_id });
    await register(s, b);
    const c = s.mandate({ supersedes: b.mandate.mandate_id });
    await register(s, c);
    expect((await row(a.mandate.mandate_id)).revokedAt).not.toBeNull();
    expect((await row(c.mandate.mandate_id)).chainId).toBe(a.mandate.mandate_id);
  });

  test('cannot replace a revoked mandate', async () => {
    const s = await setup();
    const a = s.mandate();
    await register(s, a);
    await s.ledger.revokeMandate({ orgId: s.orgId, mandateId: a.mandate.mandate_id });
    await expect(register(s, s.mandate({ supersedes: a.mandate.mandate_id }))).rejects.toThrow(InvalidRequestError);
  });

  test("cannot replace another agent's mandate", async () => {
    const s = await setup();
    const a = s.mandate();
    await register(s, a);
    await s.ledger.registerAgent({ orgId: s.orgId, did: 'did:example:second', name: 'second' });
    const b = s.mandate({ agent_did: 'did:example:second', supersedes: a.mandate.mandate_id });
    await expect(register(s, b)).rejects.toThrow(InvalidRequestError);
  });

  test('two replacements at once: exactly one wins', async () => {
    const s = await setup();
    const a = s.mandate();
    await register(s, a);
    const results = await Promise.allSettled(
      [1, 2].map(() => register(s, s.mandate({ supersedes: a.mandate.mandate_id }))),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(InvalidRequestError);
  });

  test("cannot revoke or replace another organization's mandate", async () => {
    const s = await setup();
    const other = await setup();
    const a = s.mandate();
    await register(s, a);
    await expect(other.ledger.revokeMandate({ orgId: other.orgId, mandateId: a.mandate.mandate_id })).rejects.toThrow(NotFoundError);
    await expect(register(other, other.mandate({ supersedes: a.mandate.mandate_id }))).rejects.toThrow(InvalidRequestError);
  });
});
