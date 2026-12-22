/** Real service processes, killed for real. */
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { TEST_ADMIN_URL } from '@vouchcard/db/testing';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll } from 'vitest';

const running = new Set<() => Promise<void>>();
const owner = new pg.Client({ connectionString: TEST_ADMIN_URL });
// A second connection to watch with: inside a transaction the activity view stops changing.
const watcher = new pg.Client({ connectionString: TEST_ADMIN_URL });
await Promise.all([owner.connect(), watcher.connect()]);
afterAll(async () => {
  for (const kill of running) await kill();
  await Promise.all([owner.end(), watcher.end()]);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const listening = (port: number) => new Promise<boolean>((resolve) => {
  const socket = connect(port, '127.0.0.1', () => (socket.destroy(), resolve(true)));
  socket.on('error', () => resolve(false));
});

/** `node` itself runs the file, so that the signal reaches it and not a package manager around it. */
export function run(directory: string, file: string, env: Record<string, string>) {
  let said = '';
  const child = spawn(process.execPath, ['--import', 'tsx', file], {
    cwd: fileURLToPath(new URL(`../../../${directory}/`, import.meta.url)),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => (said += chunk));
  child.stderr.on('data', (chunk) => (said += chunk));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const kill = async () => {
    child.kill('SIGKILL');
    await exited;
    running.delete(kill);
  };
  running.add(kill);
  return { kill, exited: () => child.exitCode !== null, said: () => said };
}

export async function start(app: string, port: number, env: Record<string, string>) {
  if (await listening(port)) throw new Error(`port ${port} is already in use`);
  const { kill, exited, said } = run(`apps/${app}`, 'src/server.ts', { PORT: String(port), ...env });
  for (let tries = 0; !(await listening(port)); tries++) {
    if (tries > 600 || exited()) throw new Error(`${app} did not start: ${said()}`);
    await sleep(50);
  }
  const url = `http://127.0.0.1:${port}`;
  /** Enough of an application for the test's callers to talk to it. */
  const remote = {
    inject: async (request: { method: string; url: string; payload?: string; headers: Record<string, string> }) => {
      const response = await fetch(`${url}${request.url}`, { method: request.method, body: request.payload, headers: request.headers });
      const text = await response.text();
      return { statusCode: response.status, json: () => JSON.parse(text) };
    },
  } as unknown as FastifyInstance;
  return { app: remote, kill };
}

/** Run `work` while holding a lock, so that a service stops where it needs what is locked. */
export async function locked<T>(sql: string, values: unknown[], work: () => Promise<T>): Promise<T> {
  await owner.query('begin');
  try {
    await owner.query(sql, values);
    return await work();
  } finally {
    await owner.query('commit');
    // Whatever the dead process left waiting now runs, or is rolled back.
    await sleep(500);
  }
}

/** Resolves as soon as something is waiting for a lock. */
export async function blocked(): Promise<void> {
  for (let tries = 0; tries < 500; tries++) {
    const { rowCount } = await watcher.query(
      "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
    );
    if (rowCount) return;
    await sleep(20);
  }
  throw new Error('nothing was blocked');
}
