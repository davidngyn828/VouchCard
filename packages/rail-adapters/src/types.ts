export type Authorization = {
  transactionId: string;
  cardToken: string;
  amountMicros: bigint;
  currency: 'USD';
  descriptor: string;
  mcc: string;
  /** The validated wire payload: stored, and fingerprinted to detect a changed redelivery. */
  raw: object;
};

export type SettlementEvent = {
  eventId: string;
  type: 'capture' | 'reversal' | 'refund';
  cardToken: string;
  /** Absent only on a reversal of everything that remains. */
  amountMicros?: bigint;
  authorizationId?: string;
  final: boolean;
  raw: object;
};

export type IssuerAdapter = {
  provider: string;
  verify(headers: Record<string, unknown>, rawBody: string, secret: string, now: Date): boolean;
  parseAuthorization(body: unknown): Authorization | undefined;
  parseEvent(body: unknown): SettlementEvent | undefined;
};
