import { signRequest } from '@vouchcard/mandate-dsl';
import type { Config } from './config';

export class ServiceError extends Error {
  constructor(message: string, readonly retrySafe: boolean, readonly status?: number) {
    super(message);
  }
}

const UNAVAILABLE = 'the VouchCard service could not be reached or failed; retrying with the same purchaseId is safe';
const TIMEOUT_MS = 10_000;

export type Vouchcard = ReturnType<typeof vouchcard>;

/** Requests to VouchCard, signed as the agent over exactly the bytes sent. */
export function vouchcard(config: Config, fetchFn: typeof fetch = globalThis.fetch) {
  return {
    async call(service: 'gatekeeper' | 'payment', method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
      const raw = body === undefined ? '' : JSON.stringify(body);
      const timestamp = new Date().toISOString();
      const signature = signRequest(
        { orgId: config.orgId, actorId: config.agentDid, method, path, timestamp, body: raw },
        config.agentKeyPem,
      );
      let status: number;
      let answer: any;
      try {
        const base = service === 'gatekeeper' ? config.gatekeeperUrl : config.paymentUrl;
        const response = await fetchFn(`${base}${path}`, {
          method,
          body: raw || undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: {
            ...(raw ? { 'content-type': 'application/json' } : {}),
            'x-org-id': config.orgId, 'x-agent-did': config.agentDid, 'x-timestamp': timestamp, 'x-signature': signature,
          },
        });
        status = response.status;
        answer = await response.json();
      } catch {
        // The cause may quote addresses or worse: it goes no further.
        throw new ServiceError(UNAVAILABLE, true);
      }
      if (status >= 500) throw new ServiceError(UNAVAILABLE, true, status);
      if (status >= 400) {
        const message = typeof answer?.error === 'string' ? answer.error : 'the request was refused';
        throw new ServiceError(message, status === 409 && message === 'still being processed', status);
      }
      return answer;
    },
  };
}
