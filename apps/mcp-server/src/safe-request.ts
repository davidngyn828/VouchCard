import { lookup } from 'node:dns';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/** A request not made, or a response not accepted. `retrySafe` when trying again could work. */
export class RefusedRequest extends Error {
  constructor(message: string, readonly retrySafe = false) {
    super(message);
  }
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
// IPv4-mapped addresses are matched by the IPv4 rules above. `::/96` holds `::`, `::1` and the old
// IPv4-compatible form; then unique-local, link-local, site-local, multicast, and the ranges that carry an
// IPv4 address inside (NAT64, 6to4, Teredo).
for (const [network, prefix] of [
  ['::', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['2001::', 32],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

export const isPrivateAddress = (address: string): boolean => blocked.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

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
