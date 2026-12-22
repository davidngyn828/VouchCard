import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns';
import { createServer, request as httpRequest } from 'node:http';
import { connect, isIP, type AddressInfo, type LookupFunction, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { isPrivateAddress } from '@vouchcard/unlock-store';

/** Chromium switches without which it can reach the network around its proxy. */
export const LAUNCH_ARGS = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--dns-prefetch-disable'];

export type Egress = {
  server: string;
  /** Without these the gate answers 407: other programs on this machine cannot use it. */
  username: string;
  password: string;
  lock(origins: string[]): void;
  close(): Promise<void>;
};

const hostPort = (url: URL) => `${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;

const literal = (host: string) => host.replace(/^\[|\]$/g, '');

/**
 * The only way out for one checkout's browser. Until locked it forwards to the trusted origins and to public
 * addresses, never to another local one; once locked, only to the given origins. It sits below the page, so
 * redirects, sockets and beacons pass through it too. Nothing is read or logged.
 */
export async function startEgress(trusted: string[], isPrivate = isPrivateAddress): Promise<Egress> {
  const username = 'gate';
  const password = randomBytes(24).toString('hex');
  const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const known = new Set(trusted.map((origin) => hostPort(new URL(origin))));
  /** The socket connects to what this returns, so the address checked is the address used. */
  const publicOnly: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error || !addresses.length || addresses.some((a) => isPrivate(a.address))) {
        return callback(error ?? new Error('not a public address'), '', 4);
      }
      if (options.all) return (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
  /** How to connect there before the lock, or nothing if it may not be reached at all. */
  const reach = (url: URL): { lookup?: LookupFunction } | undefined => {
    if (known.has(hostPort(url))) return {};
    const host = literal(url.hostname);
    // A literal address is never looked up, so it is checked here.
    return isIP(host) && isPrivate(host) ? undefined : { lookup: publicOnly };
  };
  let locked: { plain: Set<string>; tunnel: Set<string> } | undefined;
  /** What is open now, by destination, so that locking can cut what it no longer allows. */
  const open = new Map<{ destroy(): unknown }, string>();
  const track = (thing: { destroy(): unknown; once(event: 'close', done: () => void): unknown }, to: string) => {
    open.set(thing, to);
    thing.once('close', () => open.delete(thing));
  };

  const server = createServer((incoming, outgoing) => {
    const url = URL.parse(incoming.url ?? '');
    if (incoming.headers['proxy-authorization'] !== authorization) {
      return void outgoing.writeHead(407, { 'proxy-authenticate': 'Basic realm="gate"' }).end();
    }
    // A plain request is let out only for an origin that is itself plain.
    const how = url && url.protocol === 'http:' && (!locked || locked.plain.has(hostPort(url))) ? reach(url) : undefined;
    if (!url || !how) return void incoming.socket.destroy();
    // The password is for the gate alone.
    const { 'proxy-authorization': _password, 'proxy-connection': _connection, ...headers } = incoming.headers;
    const upstream = httpRequest(url, { method: incoming.method, headers, agent: false, ...how }, (answer) => {
      outgoing.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
      answer.pipe(outgoing);
      answer.on('error', () => outgoing.destroy());
    });
    track(upstream, hostPort(url));
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  });

  const sockets = new Set<Duplex>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });

  server.on('connect', (incoming, client: Duplex, head: Buffer) => {
    const url = URL.parse(`https://${incoming.url}`);
    client.on('error', () => {});
    if (incoming.headers['proxy-authorization'] !== authorization) {
      return void client.end('HTTP/1.1 407 Proxy Authentication Required\r\n'
        + 'Proxy-Authenticate: Basic realm="gate"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    }
    const how = url && (!locked || locked.tunnel.has(hostPort(url))) ? reach(url) : undefined;
    if (!url || !how) return void client.destroy();
    const to = hostPort(url);
    const upstream = connect({ port: Number(url.port || 443), host: literal(url.hostname), ...how }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    track(upstream, to);
    upstream.on('error', () => client.destroy());
    upstream.once('close', () => client.destroy());
    client.once('close', () => upstream.destroy());
  });
  server.on('upgrade', (_incoming, socket) => socket.destroy());

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    username,
    password,
    lock(origins) {
      const urls = origins.map((origin) => new URL(origin));
      locked = {
        plain: new Set(urls.filter((u) => u.protocol === 'http:').map(hostPort)),
        tunnel: new Set(urls.map(hostPort)),
      };
      for (const [thing, to] of open) if (!locked.tunnel.has(to)) thing.destroy();
    },
    async close() {
      for (const [thing] of open) thing.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
