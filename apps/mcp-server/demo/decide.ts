import { createPrivateKey } from 'node:crypto';
import { signDecision, signRequest, type Decision } from '@vouchcard/mandate-dsl';
import { formatDollars } from '../src/money';

export type Details = { merchant: string; url: string; lines: string[]; total: string; maximum: string };
export type Choose = (details: Details) => Promise<Decision['decision'] | undefined>;

/** The agent wrote this text: strip anything that could drive the terminal it is printed on. */
const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '?');
const dollars = (micros: string) => `$${formatDollars(BigInt(micros))}`;

/** What the principal does about a waiting clearance. Returns its status afterwards. */
export async function decide(options: {
  gatekeeperUrl: string;
  demo: { orgId: string; principalId: string };
  keyPem: string;
  passphrase: string;
  clearanceId: string;
  choose: Choose;
}): Promise<string> {
  const { gatekeeperUrl, demo: { orgId, principalId }, clearanceId, passphrase } = options;
  let key: string;
  try {
    key = String(createPrivateKey({ key: options.keyPem, passphrase }).export({ type: 'pkcs8', format: 'pem' }));
  } catch {
    throw new Error('wrong passphrase');
  }

  const send = async (method: 'GET' | 'POST', path: string, body?: object): Promise<any> => {
    const raw = body ? JSON.stringify(body) : '';
    const timestamp = new Date().toISOString();
    const signature = signRequest({ orgId, actorId: principalId, method, path, timestamp, body: raw }, key);
    const response = await fetch(`${gatekeeperUrl}${path}`, {
      method,
      body: raw || undefined,
      headers: {
        ...(raw ? { 'content-type': 'application/json' } : {}),
        'x-org-id': orgId, 'x-principal-id': principalId, 'x-timestamp': timestamp, 'x-signature': signature,
      },
    });
    const answer: any = await response.json();
    if (!response.ok) throw new Error(printable(String(answer.error)));
    return answer;
  };

  const path = `/v1/intents/${encodeURIComponent(clearanceId)}`;
  const view = await send('GET', path);
  if (view.status !== 'PENDING_APPROVAL') return view.status;
  const { merchant, lines, total } = view.request;
  const decision = await options.choose({
    merchant: printable(merchant.name),
    url: printable(merchant.url),
    lines: lines.map((l: any) => `${l.quantity} x ${printable(l.description)} at ${dollars(l.unitPrice)}`),
    total: dollars(total),
    maximum: dollars(view.maxAmount),
  });
  if (!decision) return view.status;
  const signed = signDecision({ clearanceId: view.clearanceId, requestHash: view.requestHash, maxMicros: view.maxAmount, decision }, key);
  return (await send('POST', `${path}/approve`, { decision, signature: signed })).status;
}
