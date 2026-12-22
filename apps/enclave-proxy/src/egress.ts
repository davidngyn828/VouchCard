import { createServer, request as httpRequest } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

/** Chromium switches without which it can reach the network around its proxy. */
export const LAUNCH_ARGS = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--dns-prefetch-disable'];

export type Egress = { server: string; lock(origins: string[]): void; close(): Promise<void> };

const hostPort = (url: URL) => `${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;

/**
 * The only way out for one checkout's browser. It forwards everything until locked, then only the given origins.
 * It sits below the page, so redirects, sockets and beacons pass through it too. Nothing is read or logged.
 */
export async function startEgress(): Promise<Egress> {
  let locked: { plain: Set<string>; tunnel: Set<string> } | undefined;
  /** What is open now, by destination, so that locking can cut what it no longer allows. */
  const open = new Map<{ destroy(): unknown }, string>();
  const track = (thing: { destroy(): unknown; once(event: 'close', done: () => void): unknown }, to: string) => {
    open.set(thing, to);
    thing.once('close', () => open.delete(thing));
  };

  const server = createServer((incoming, outgoing) => {
    const url = URL.parse(incoming.url ?? '');
    // A plain request is let out only for an origin that is itself plain.
    if (!url || url.protocol !== 'http:' || (locked && !locked.plain.has(hostPort(url)))) return void incoming.socket.destroy();
    const upstream = httpRequest(url, { method: incoming.method, headers: incoming.headers, agent: false }, (answer) => {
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
    if (!url || (locked && !locked.tunnel.has(hostPort(url)))) return void client.destroy();
    const to = hostPort(url);
    const upstream = connect(Number(url.port || 443), url.hostname.replace(/^\[|\]$/g, ''), () => {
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
