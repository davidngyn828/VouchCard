import { toDollars } from './money';

export type ActivityItem = {
  id: string;
  at: string;
  kind: string;
  outcome: string;
  reasons: string[];
  merchant: string;
  amount: string | null;
  ms: number | null;
  clearanceId: string | null;
};

export const KIND: Record<string, string> = {
  PURCHASE: 'Purchase request', AUTHORIZATION: 'Card charge', CAPTURE: 'Capture', REVERSAL: 'Reversal',
  REFUND: 'Refund', MICRO_PAYMENT: 'Micro-payment',
};

export const APPROVAL: Record<string, string> = {
  UNDECIDED: 'No decision has been reached.',
  NOT_NEEDED: 'No approval was needed.',
  DENIED_BY_RULES: 'Denied before anyone was asked.',
  WAITING: 'Waiting for your decision.',
  EXPIRED_UNANSWERED: 'Expired without an answer.',
  APPROVED: 'You approved it.',
  REJECTED: 'You rejected it.',
};

const REASON: Record<string, string> = { INTERRUPTED: 'interrupted before it finished' };

/** A reason code in words, where there are words for it. */
export const reason = (code: string): string => REASON[code] ?? code;

/** What the person is told when their approval did not go through. */
export const notApproved = (what: string, status: string, codes: string[]): string =>
  `Not approved: ${what}: ${status} (${codes.map(reason).join(', ')})`;

export const took = (ms: number | null): string =>
  ms === null ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;

export const money = (micros: string): string => `$${toDollars(micros)}`;

export const when = (at: string): string => new Date(at).toLocaleString();
