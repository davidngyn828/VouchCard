/** Start several processes, wait until each answers, and end them together. */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { Service } from './settings';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const answers = (host: string, port: number) => new Promise<boolean>((resolve) => {
  const socket = connect(port, host);
  const done = (answered: boolean) => (socket.destroy(), resolve(answered));
  socket.setTimeout(1_000, () => done(false));
  socket.once('connect', () => done(true)).once('error', () => done(false));
});
/** Either loopback: a browser asked for `localhost` may go to the other one. */
export const portInUse = async (port: number): Promise<boolean> => (await answers('127.0.0.1', port)) || answers('::1', port);

/** Each child leads its own group, so that what it started goes with it. */
const signal = (child: ChildProcess, name: NodeJS.Signals | 0): boolean => {
  try {
    return process.kill(-child.pid!, name);
  } catch {
    return false;
  }
};
async function end(child: ChildProcess): Promise<void> {
  if (!child.pid || !signal(child, 'SIGTERM')) return;
  for (let waited = 0; signal(child, 0); waited += 50) {
    if (waited === 5_000) signal(child, 'SIGKILL');
    await sleep(50);
  }
}

export async function supervise(
  list: Service[], options: { logDir: string; say(line: string): void; readyMs?: number; signal?: AbortSignal },
): Promise<{ failed: Promise<string>; stop(): Promise<void> }> {
  const { logDir, say, readyMs = 120_000 } = options;
  for (const { name, port } of list) {
    if (port && (await portInUse(port))) throw new Error(`port ${port} (${name}) is already in use`);
  }
  mkdirSync(logDir, { recursive: true, mode: 0o700 });

  const log = (name: string) => join(logDir, `${name}.log`);
  const tail = (name: string) => readFileSync(log(name), 'utf8').trimEnd().split('\n').slice(-20).join('\n');
  const children: ChildProcess[] = [];
  let stopping: Promise<unknown> | undefined;
  const stop = async () => {
    await (stopping ??= Promise.all(children.map(end)));
  };
  let report!: (message: string) => void;
  const failed = new Promise<string>((resolve) => (report = resolve));

  async function start({ name, cwd, args, env, port, readyLine }: Service): Promise<void> {
    const out = openSync(log(name), 'w', 0o600);
    chmodSync(log(name), 0o600);
    const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: ['ignore', out, out] });
    closeSync(out);
    children.push(child);
    let exited = false;
    let ready = false;
    child.once('error', () => (exited = true));
    child.once('exit', () => {
      exited = true;
      if (ready && !stopping) report(`${name} stopped:\n${tail(name)}`);
    });
    const until = Date.now() + readyMs;
    while (!stopping) {
      if (exited || Date.now() > until) throw new Error(`${name} did not start:\n${tail(name)}`);
      if (port ? await answers('127.0.0.1', port) : readFileSync(log(name), 'utf8').includes(readyLine!)) {
        ready = true;
        return say(`ready  ${name}`);
      }
      await sleep(50);
    }
  }

  const interrupted = () => void stop();
  options.signal?.addEventListener('abort', interrupted);
  try {
    if (options.signal?.aborted) throw new Error('interrupted');
    await Promise.all(list.map(start));
    if (options.signal?.aborted) throw new Error('interrupted');
  } catch (error) {
    await stop();
    throw options.signal?.aborted ? new Error('interrupted') : error;
  } finally {
    options.signal?.removeEventListener('abort', interrupted);
  }
  return { failed, stop };
}
