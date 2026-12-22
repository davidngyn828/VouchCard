/** What each service is run with. Local defaults come from `.env.example`; anything set wins. */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Settings = Record<string, string>;
export type Ports = Record<
  'gatekeeper' | 'webhook' | 'settlement' | 'payment' | 'billing' | 'seller' | 'proxy' | 'issuer' | 'shop' | 'gateway' | 'console',
  number
>;
export const PORTS: Ports = {
  gatekeeper: 4001, webhook: 4002, settlement: 4003, payment: 4004, billing: 4005, seller: 4006, proxy: 4007, issuer: 4008,
  shop: 4009, gateway: 4010, console: 3000,
};
export type Service = { name: string; cwd: string; args: string[]; env: Settings; port?: number; readyLine?: string };

export function defaults(root: string): Settings {
  const lines = readFileSync(join(root, '.env.example'), 'utf8').split('\n');
  return Object.fromEntries(lines.flatMap((line) => {
    const [, name, value] = /^([A-Z_]+)=(.*)$/.exec(line) ?? [];
    return name ? [[name, value!]] : [];
  }));
}

export function loadSettings(env: Record<string, string | undefined>, root: string): Settings {
  if (env.NODE_ENV === 'production') throw new Error('this runs VouchCard on your own machine only, never with NODE_ENV=production');
  const set = Object.entries(env).filter((entry): entry is [string, string] => Boolean(entry[1]));
  return { ...defaults(root), ...Object.fromEntries(set) };
}

export function services(settings: Settings, ports: Ports, root: string): Service[] {
  const local = (port: number) => `http://127.0.0.1:${port}`;
  const only = (...names: string[]) =>
    Object.fromEntries(['PATH', 'HOME', ...names].flatMap((name) => (settings[name] ? [[name, settings[name]!]] : [])));
  const script = (name: keyof Ports, directory: string, file: string, env: Settings): Service => ({
    name, cwd: join(root, directory), args: ['--import', 'tsx', file], port: ports[name],
    env: { ...env, PORT: String(ports[name]) },
  });
  const server = (name: keyof Ports, app: string, env: Settings) => script(name, `apps/${app}`, 'src/server.ts', env);
  const verifier = settings.ANTHROPIC_API_KEY ? only('ANTHROPIC_API_KEY', 'VERIFIER_MODEL') : { ...only(), VERIFIER: 'fake' };

  return [
    server('gatekeeper', 'intent-gatekeeper', { ...only('DATABASE_URL', 'REDIS_URL'), ...verifier }),
    server('webhook', 'jit-auth-engine', only('DATABASE_URL', 'REDIS_URL', 'WEBHOOK_SECRET')),
    server('settlement', 'settlement-service', only('DATABASE_URL', 'WEBHOOK_SECRET')),
    server('payment', 'payment-service', {
      ...only('DATABASE_URL'),
      // A throwaway for this run unless one is set. The chain is simulated.
      WALLET_PRIVATE_KEY: settings.WALLET_PRIVATE_KEY ?? `0x${randomBytes(32).toString('hex')}`,
    }),
    server('billing', 'billing-service', only('DATABASE_URL', 'BANK_WEBHOOK_SECRET')),
    script('seller', 'apps/mcp-server', 'demo/serve-seller.ts', only('DATABASE_URL')),
    server('proxy', 'enclave-proxy', {
      ...only('PROXY_DATABASE_URL', 'REDIS_URL', 'CARD_REVEAL_SECRET', 'PROXY_PROCESSORS', 'PLAYWRIGHT_BROWSERS_PATH'),
      PROXY_SHOPS: settings.PROXY_SHOPS ?? local(ports.shop),
      CARD_ISSUER_URL: local(ports.issuer),
    }),
    server('issuer', 'card-simulator', {
      ...only('WEBHOOK_SECRET', 'CARD_REVEAL_SECRET'), AUTH_URL: local(ports.webhook), EVENTS_URL: local(ports.settlement),
    }),
    script('shop', 'apps/card-simulator', 'demo/serve-shop.ts', { ...only(), CARD_ISSUER_URL: local(ports.issuer) }),
    server('gateway', 'api-gateway', {
      ...only('GATEWAY_DATABASE_URL', 'REDIS_URL'),
      CONSOLE_ORIGIN: `http://localhost:${ports.console}`, GATEKEEPER_URL: local(ports.gatekeeper),
    }),
    {
      name: 'worker', cwd: join(root, 'temporal/workflows'), args: ['--import', 'tsx', 'src/worker.ts'],
      env: only('DATABASE_URL', 'REDIS_URL', 'TEMPORAL_ADDRESS'), readyLine: 'worker ready',
    },
    {
      name: 'console', cwd: join(root, 'apps/web-console'), port: ports.console,
      args: [join(root, 'apps/web-console/node_modules/next/dist/bin/next'), 'dev', '-H', '127.0.0.1', '-p', String(ports.console)],
      env: { ...only('NEXT_DIST_DIR'), GATEWAY_URL: local(ports.gateway), NEXT_TELEMETRY_DISABLED: '1' },
    },
  ];
}
