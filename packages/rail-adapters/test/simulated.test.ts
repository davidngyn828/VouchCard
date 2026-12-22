import { describe, expect, test } from 'vitest';
import { signWebhook, simulatedIssuer } from '../src';

const token = `tok_${'a'.repeat(64)}`;
const capture = { type: 'capture', event_id: 'ev_1', card_token: token, amount_cents: 100, authorization_id: 'tx_1' };

describe('simulated issuer events', () => {
  test('normalizes a capture, final unless said otherwise', () => {
    expect(simulatedIssuer.parseEvent(capture)).toEqual({
      eventId: 'ev_1', type: 'capture', cardToken: token, amountMicros: 1_000_000n, authorizationId: 'tx_1', final: true, raw: capture,
    });
    expect(simulatedIssuer.parseEvent({ ...capture, final: false })?.final).toBe(false);
  });

  test('a reversal may omit the amount and a refund the authorization', () => {
    expect(simulatedIssuer.parseEvent({ type: 'reversal', event_id: 'e', card_token: token, authorization_id: 'tx' })).toBeDefined();
    expect(simulatedIssuer.parseEvent({ type: 'refund', event_id: 'e', card_token: token, amount_cents: 1 })).toBeDefined();
  });

  test.each<[string, object]>([
    ['a capture without an amount', { amount_cents: undefined }],
    ['a capture without an authorization', { authorization_id: undefined }],
    ['final on a refund', { type: 'refund', final: true }],
    ['an extra field', { pan: '1' }],
    ['a zero amount', { amount_cents: 0 }],
    ['an amount as text', { amount_cents: '100' }],
    ['a card number as the event id', { event_id: '4111111111111111' }],
    ['a card number as the authorization id', { authorization_id: '4111111111111111' }],
  ])('refuses %s', (_name, overrides) => {
    expect(simulatedIssuer.parseEvent(JSON.parse(JSON.stringify({ ...capture, ...overrides })))).toBeUndefined();
  });

  test('verifies the signature over timestamp and body', () => {
    const now = new Date();
    const headers = { 'x-timestamp': now.toISOString(), 'x-signature': signWebhook('s', now.toISOString(), '{}') };
    expect(simulatedIssuer.verify(headers, '{}', 's', now)).toBe(true);
    expect(simulatedIssuer.verify(headers, '{ }', 's', now)).toBe(false);
    expect(simulatedIssuer.verify({}, '{}', 's', now)).toBe(false);
  });
});
