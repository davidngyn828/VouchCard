import { chartLines } from '../lib/chart';
import { notApproved, reason, took } from '../lib/words';
import { mandateSchema, SUGGESTED_BLOCKED_MCCS } from '@vouchcard/mandate-dsl/schema';
import { describe, expect, test } from 'vitest';
import { buildMandate, emptyForm, formFrom, type FormValues } from '../lib/mandate-form';
import { toDollars, toMicros } from '../lib/money';
import { printable } from '../lib/text';
import { keepPlaces } from '../lib/places';

describe('money', () => {
  test.each(['1,000', '50.0000001', '-5', '1e3', '', ' 50', '.5', '5.', '1'.repeat(13)])('%j is not an amount', (text) => {
    expect(toMicros(text)).toBeNull();
  });

  test('dollars convert both ways without floating point', () => {
    expect(toMicros('0.000001')).toBe('1');
    expect(toMicros('50')).toBe('50000000');
    expect(toMicros('999999999999.999999')).toBe('999999999999999999');
    expect(toDollars('1')).toBe('0.000001');
    expect(toDollars('50000000')).toBe('50.00');
    expect(toDollars('61800000')).toBe('61.80');
    expect(toDollars('-1500000')).toBe('-1.50');
    expect(toDollars('999999999999999999')).toBe('999999999999.999999');
  });
});

test('direction and control characters are replaced', () => {
  expect(printable('Pay‮00.1$\u0007\u2028x​')).toBe('Pay?00.1$??x?');
  expect(printable('Café <b>')).toBe('Café <b>');
});

describe('the mandate form', () => {
  const context = { principalId: '0b0f8f3a-52a4-4b8e-9a0e-0c8a1a6f9d11' };
  const values: FormValues = {
    ...emptyForm, agentDid: 'did:example:a', maxPerTx: '200', dailyLimit: '500', monthlyCap: '1000.50',
    expiresOn: '2099-01-31', objective: 'Office supplies', amountOver: '50',
  };
  const built = (change: Partial<FormValues> = {}, extra = {}) => {
    const result = buildMandate({ ...values, ...change }, { ...context, ...extra });
    if (!('mandate' in result)) throw new Error(JSON.stringify(result.errors));
    return result.mandate;
  };

  test('builds a mandate the schema accepts', () => {
    const mandate = built();
    expect(mandateSchema.parse(mandate)).toEqual(mandate);
    expect(mandate).toMatchObject({
      principal_id: context.principalId, max_per_tx: '200000000', monthly_cap: '1000500000',
      blocked_mccs: SUGGESTED_BLOCKED_MCCS, expires_at: '2099-01-31T23:59:59.000Z', escalation: { amount_over: '50000000' },
      allow_micro: true,
    });
    expect(built().mandate_id).not.toBe(mandate.mandate_id);
    expect(mandate.allowed_mccs).toBeUndefined();
    expect(mandate.supersedes).toBeUndefined();
  });

  test('replacing keeps the agent and payees and sets supersedes', () => {
    const old = { ...built({ allowedMccs: '5734, 5111', allowMicro: false, firstTimeMerchant: true }), allowed_payees: [`0x${'a'.repeat(40)}`] };
    const next = built({ ...formFrom(old), agentDid: 'did:example:other' }, { replacing: old });
    expect(next).toMatchObject({
      supersedes: old.mandate_id, agent_did: old.agent_did, allowed_payees: old.allowed_payees,
      allowed_mccs: ['5734', '5111'], allow_micro: false, escalation: old.escalation, expires_at: old.expires_at,
      max_per_tx: old.max_per_tx,
    });
  });

  test('replacing a mandate with allowed categories and no word on micro-payments keeps them off', () => {
    const { allow_micro: _, ...old } = built({ allowedMccs: '5734' });
    expect(formFrom(old).allowMicro).toBe(false);
    expect(built(formFrom(old), { replacing: old }).allow_micro).toBe(false);
  });

  test('micro-payments cannot be switched off without allowed categories', () => {
    expect(built({ allowMicro: false }).allow_micro).toBe(true);
  });

  test('a bad amount, date or category code is reported by field', () => {
    const result = buildMandate(
      { ...values, maxPerTx: '1,000', expiresOn: '2001-01-01', blockedMccs: '799', objective: ' ', agentDid: '' },
      context,
    );
    expect(Object.keys('errors' in result ? result.errors : {}).sort())
      .toEqual(['agentDid', 'blockedMccs', 'expiresOn', 'maxPerTx', 'objective']);
    expect('errors' in buildMandate({ ...values, expiresOn: '2099-02-31' }, context)).toBe(true);
  });
});

test('a row that leaves the list keeps its place, and new ones go last', () => {
  const row = (id: string) => ({ clearanceId: id });
  const first = keepPlaces([], [row('a'), row('b')]);
  const next = keepPlaces(first, [row('b'), row('c')]);
  expect(next.map((r) => [r.item.clearanceId, r.gone])).toEqual([['a', true], ['b', false], ['c', false]]);
});

test('how long a decision took, in words', () => {
  expect([took(null), took(840), took(1234)]).toEqual(['', '840 ms', '1.2 s']);
});

describe('the credit chart', () => {
  const point = (available: string, held = '0', receivable = '0', limit = '100000000') =>
    ({ date: '2026-12-22', limit, available, held, receivable });

  test('three lines on one scale from zero to the limit', () => {
    const lines = chartLines([point('100000000'), point('50000000', '0', '50000000')], 100, 10);
    expect(lines).toEqual([
      { key: 'available', path: 'M0 0L100 5' },
      { key: 'held', path: 'M0 10L100 10' },
      { key: 'receivable', path: 'M0 10L100 5' },
    ]);
  });

  test('nothing to draw, and a limit of zero', () => {
    expect(chartLines([], 100, 10)).toEqual([]);
    const zero = chartLines([point('0', '0', '0', '0'), point('0', '0', '0', '0')], 100, 10);
    expect(zero.map((line) => line.path).join()).not.toContain('NaN');
  });
});

test('an interrupted purchase is described in words', () => {
  expect(reason('INTERRUPTED')).toBe('interrupted before it finished');
  expect(reason('OVER_PER_TX')).toBe('OVER_PER_TX');
});

test('a purchase that was not approved says why in words', () => {
  expect(notApproved('Acme, up to $5', 'DENIED', ['INTERRUPTED']))
    .toBe('Not approved: Acme, up to $5: DENIED (interrupted before it finished)');
});
