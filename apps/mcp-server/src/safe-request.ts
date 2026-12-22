import { lookup } from 'node:dns';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isPrivateAddress } from '@vouchcard/unlock-store';

export { isPrivateAddress };

/** A request not made, or a response not accepted. `retrySafe` when trying again could work. */
export class RefusedRequest extends Error {
  constructor(message: string, readonly retrySafe = false) {
    super(message);
  }
}

const PRIVATE = 'that address is private or local';

/** The socket connects to what this returns, so the address checked is the address used. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 4);
    if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
      return callback(new RefusedRequest(PRIVATE), '', 4);
    }
    if (options.all) return (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

const TEXT = /^(text\/[\w.+-]+|application\/(json|xml|[\w.-]+\+(json|xml)))$/;

export type Response = { status: number; headers: IncomingHttpHeaders; body: string; contentType: string };
export type Limits = { localHosts: string[]; maxBytes?: number; timeoutMs?: number };

/** One request to an address an agent chose: https to a public host, text only, bounded, no redirects. */
export async function safeRequest(
  address: string,
  options: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string },
  { localHosts, maxBytes = 65_536, timeoutMs = 15_000 }: Limits,
): Promise<Response> {
  if (!URL.canParse(address)) throw new RefusedRequest('not an address');
  const url = new URL(address);
  if (url.username || url.password) throw new RefusedRequest('the address must not carry a user name or password');
  const listed = localHosts.includes(`${url.hostname}:${url.port || (url.protocol === 'http:' ? 80 : 443)}`);
  if (url.protocol !== 'https:' && !(listed && url.protocol === 'http:')) throw new RefusedRequest('only https addresses');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // A literal address is never looked up, so it is checked here.
  if (!listed && isIP(host) && isPrivateAddress(host)) throw new RefusedRequest(PRIVATE);

  return new Promise<Response>((resolve, reject) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const fail = (error: unknown) => {
      reject(error instanceof RefusedRequest ? error : new RefusedRequest(
        signal.aborted ? 'the address took too long to answer' : 'the address could not be reached', true,
      ));
    };
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const body = options.method === 'POST' ? (options.body ?? '') : undefined;
    const request = send(url, {
      method: options.method,
      // A new connection each time, so that the lookup check always runs.
      agent: false,
      signal,
      ...(listed ? {} : { lookup: publicLookup }),
      headers: {
        ...options.headers,
        'accept-encoding': 'identity',
        ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const refuse = (reason: string) => {
        reject(new RefusedRequest(reason));
        request.destroy();
      };
      const contentType = (response.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      const encoding = response.headers['content-encoding'];
      if (encoding && encoding !== 'identity') return refuse('the response is compressed');
      response.on('data', (chunk: Buffer) => {
        if (!TEXT.test(contentType)) return refuse('the response is not text');
        size += chunk.length;
        if (size > maxBytes) return refuse('the response is too large');
        chunks.push(chunk);
      });
      response.on('error', fail);
      response.on('end', () => {
        if (!response.complete) return fail(new Error('cut off'));
        resolve({ status: response.statusCode!, headers: response.headers, contentType, body: Buffer.concat(chunks).toString('utf8') });
      });
    });
    request.on('error', fail);
    request.end(body);
  });
}
