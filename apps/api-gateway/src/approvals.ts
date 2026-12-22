import { decisionSchema } from './decision';
import { HttpError, type GatewayDeps } from './context';
import type { z } from 'zod';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Passes the signed decision to the gatekeeper, which checks it. This service cannot make one of its own. */
export async function forwardDecision(deps: GatewayDeps, id: string, input: z.infer<typeof decisionSchema>) {
  if (!UUID.test(id)) throw new HttpError(404, 'not found');
  let response: Response;
  let body: unknown;
  try {
    response = await (deps.fetch ?? fetch)(`${deps.gatekeeperUrl}/v1/intents/${id}/passkey-decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15_000),
    });
    body = await response.json();
  } catch {
    throw new HttpError(502, 'the approval service did not answer: reload to see what happened');
  }
  // A 401 would tell the console to sign in again, which is not what went wrong.
  if (response.status === 401) throw new HttpError(400, 'the signature was not accepted');
  if (response.status >= 500) throw new HttpError(502, 'the approval service failed: reload to see what happened');
  return { status: response.status, body };
}
