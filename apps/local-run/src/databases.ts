/** Use what already answers; start the rest with Docker Compose, and stop only that. */
import { connect } from 'node:net';
import type { Settings } from './settings';

export type Compose = (args: string[]) => Promise<void>;
export type Reachable = (host: string, port: number) => Promise<boolean>;

const DATABASES = [
  { name: 'postgres', key: 'DATABASE_ADMIN_URL', port: 54329 },
  { name: 'redis', key: 'REDIS_URL', port: 63799 },
  { name: 'temporal', key: 'TEMPORAL_ADDRESS', port: 7233 },
] as const;
const LOCAL = new Set(['127.0.0.1', 'localhost']);

export function address(value: string): { host: string; port: number } {
  const url = new URL(value.includes('://') ? value : `tcp://${value}`);
  return { host: url.hostname, port: Number(url.port) };
}

export const reachable: Reachable = (host, port) => new Promise((resolve) => {
  const socket = connect(port, host);
  const done = (answered: boolean) => (socket.destroy(), resolve(answered));
  socket.setTimeout(1_000, () => done(false));
  socket.once('connect', () => done(true)).once('error', () => done(false));
});

/** Whether an address is the one Docker Compose serves here. */
export function isDefault(value: string, port: number): boolean {
  const at = address(value);
  return LOCAL.has(at.host) && at.port === port;
}

export async function ensureDatabases(
  settings: Settings, deps: { compose: Compose; reachable: Reachable; signal?: AbortSignal; waitMs?: number },
): Promise<{ started: string[]; stop(): Promise<void> }> {
  const missing = [];
  for (const database of DATABASES) {
    const value = settings[database.key];
    if (!value) throw new Error(`${database.key} is not set`);
    const at = address(value);
    if (await deps.reachable(at.host, at.port)) continue;
    // Docker would listen somewhere else, so starting it would not help.
    if (!isDefault(value, database.port)) {
      throw new Error(`nothing answers at ${at.host}:${at.port} (${database.key}): start it, or unset ${database.key}`);
    }
    missing.push({ ...database, ...at });
  }
  const started = missing.map((database) => database.name);
  const stop = async () => {
    if (started.length > 0) await deps.compose(['stop', ...started]);
  };
  if (started.length === 0) return { started, stop };

  try {
    await deps.compose(['up', '-d', '--wait', ...started]);
    const until = Date.now() + (deps.waitMs ?? 60_000);
    for (const { name, host, port } of missing) {
      while (!(await deps.reachable(host, port))) {
        if (deps.signal?.aborted) throw new Error('interrupted');
        if (Date.now() > until) throw new Error(`${name} was started but does not answer at ${host}:${port}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
  return { started, stop };
}
