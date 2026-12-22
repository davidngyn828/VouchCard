import { parsePaymentRequired } from '@vouchcard/rail-adapters';
import type { Config } from './config';
import { formatDollars } from './money';
import { RefusedRequest, safeRequest, type Response } from './safe-request';
import { ServiceError, type Vouchcard } from './vouchcard';

export type PayInput = { purchaseId: string; mandateId: string; url: string; method: 'GET' | 'POST'; body?: string };

type Content = { httpStatus: number; contentType: string; untrustedContent: string };
export type Result =
  | ({ status: 'free' } & Content)
  | ({ status: 'paid'; amount: string } & Content)
  | { status: 'refused'; reasons: string[] }
  | { status: 'failed'; mayBeCharged: boolean; message: string }
  /** It failed, and the money was billed: that is certain and final. */
  | { status: 'failed'; charged: true; message: string };

/** What is known about one purchase. Lost on restart: the payment service still pays it only once. */
type Entry = {
  fingerprint: string;
  running?: Promise<Result>;
  paymentRequired?: string;
  amount?: string;
  signature?: string;
  /** The payment service has billed it, which is final. */
  charged?: boolean;
  result?: Result;
};

const GIVEN_UP: Result = {
  status: 'failed', mayBeCharged: false,
  message: 'this payment was given up and nothing was charged; to try again, use a new purchaseId',
};

/** An answer that left open whether money was taken. */
const unsure = (result: Result): result is Extract<Result, { mayBeCharged: boolean }> =>
  'mayBeCharged' in result && result.mayBeCharged;

const charged = (message: string): Result => ({ status: 'failed', charged: true, message: `you were charged for this: ${message}` });

const content = ({ status, contentType, body }: Response): Content => ({ httpStatus: status, contentType, untrustedContent: body });
const succeeded = ({ status }: Response) => status >= 200 && status < 300;

/** Whether a response hands the payment back: the header, or the signature inside it. */
function echoes(response: Response, header: string): boolean {
  const { signature } = JSON.parse(Buffer.from(header, 'base64').toString('utf8')).payload;
  const said = `${response.contentType}\n${response.body}`;
  return said.includes(header) || said.toLowerCase().includes(String(signature).slice(2).toLowerCase());
}

export function payer(service: Vouchcard, config: Config): (input: PayInput) => Promise<Result> {
  const purchases = new Map<string, Entry>();

  /** Ask the payment service again. Asking changes nothing: it has this purchase already. */
  async function since({ purchaseId, mandateId }: PayInput, entry: Entry): Promise<string | undefined> {
    try {
      const { state } = await service.call('payment', 'POST', '/v1/payments', {
        idempotencyKey: `mcp:${purchaseId}`, mandateId, paymentRequired: entry.paymentRequired,
      });
      return state;
    } catch {
      // No news: what was said before stands.
      return undefined;
    }
  }

  async function run(input: PayInput, entry: Entry): Promise<Result> {
    const { purchaseId, mandateId, url, method, body } = input;
    const request = (signature?: string) => safeRequest(url, {
      method,
      body,
      headers: {
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        ...(signature ? { 'payment-signature': signature } : {}),
      },
    }, { localHosts: config.localHosts });
    /** Nothing was asked of the payment service, so there is nothing to remember. */
    const forget = <T>(value: T): T => {
      purchases.delete(purchaseId);
      return value;
    };

    // Before saying again that money may have been taken, find out whether it was.
    if (entry.signature && !entry.charged) {
      const state = await since(input, entry);
      if (state === 'FREED') return (entry.result = GIVEN_UP);
      if (state === 'PAID') entry.charged = true;
    }
    if (entry.result && unsure(entry.result)) {
      return entry.charged ? (entry.result = charged(entry.result.message)) : entry.result;
    }

    if (!entry.signature) {
      if (!entry.paymentRequired) {
        const first = await request().catch((error) => {
          throw forget(error);
        });
        if (first.status !== 402) {
          return forget(succeeded(first)
            ? { status: 'free', ...content(first) }
            : { status: 'failed', mayBeCharged: false, message: `the address answered ${first.status}` });
        }
        const header = first.headers['payment-required'];
        const terms = typeof header === 'string' ? parsePaymentRequired(header) : undefined;
        if (!terms) {
          return forget({ status: 'failed', mayBeCharged: false, message: 'it asks for a payment VouchCard cannot make' });
        }
        // Kept before asking, so that a retry after a lost answer sends the same request.
        entry.paymentRequired = header as string;
        entry.amount = formatDollars(terms.amountMicros);
      }

      let payment: { state: string; reasons: string[]; paymentSignature?: string };
      try {
        payment = await service.call('payment', 'POST', '/v1/payments', {
          idempotencyKey: `mcp:${purchaseId}`, mandateId, paymentRequired: entry.paymentRequired,
        });
      } catch (error) {
        if (error instanceof ServiceError && error.status === 409 && !error.retrySafe) {
          throw new ServiceError(
            'this purchaseId was already used and its result is gone; use a new one only if you mean to pay again', false,
          );
        }
        throw error;
      }
      // Given up by the service and its money released, so this identifier can never pay.
      if (payment.state === 'FREED') {
        return (entry.result = GIVEN_UP);
      }
      if (!payment.paymentSignature) {
        const reasons = payment.reasons.length > 0 ? payment.reasons : [`PAYMENT_${payment.state}`];
        return (entry.result = { status: 'refused', reasons });
      }
      entry.signature = payment.paymentSignature;
    }

    const failed = (message: string): Result =>
      entry.charged ? charged(message) : { status: 'failed', mayBeCharged: true, message };
    let paid: Response;
    try {
      paid = await request(entry.signature);
    } catch (error) {
      // An answer we will never accept is final: asking again, or under a new name, would not help.
      if (error instanceof RefusedRequest && !error.retrySafe) {
        return (entry.result = failed(
          `the seller's answer to the payment cannot be accepted: ${error.message}. Buying it again would not change that`,
        ));
      }
      return failed('the seller did not give a usable answer after being sent the payment');
    }
    if (echoes(paid, entry.signature)) {
      return (entry.result = failed('the seller\'s response was withheld: it repeated the payment'));
    }
    if (!succeeded(paid)) return failed(`the seller answered ${paid.status} after being sent the payment`);
    return (entry.result = { status: 'paid', amount: entry.amount!, ...content(paid) });
  }

  return (input) => {
    const fingerprint = JSON.stringify([input.mandateId, input.url, input.method, input.body ?? null]);
    const entry: Entry = purchases.get(input.purchaseId) ?? { fingerprint };
    if (entry.fingerprint !== fingerprint) {
      return Promise.reject(new ServiceError('this purchaseId was already used for a different request', false));
    }
    // A settled answer is given as it is. An unsure one is looked into again.
    if (entry.result && !unsure(entry.result)) return Promise.resolve(entry.result);
    // Claimed before the first await, so that the same purchase is never under way twice.
    purchases.set(input.purchaseId, entry);
    entry.running ??= run(input, entry).finally(() => {
      entry.running = undefined;
    });
    return entry.running;
  };
}
