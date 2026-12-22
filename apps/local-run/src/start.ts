/** Bring up all of VouchCard on this machine. */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { ensureDatabases, isDefault, reachable, type Compose } from './databases';
import { supervise } from './processes';
import { loadSettings, PORTS, services, type Ports, type Settings } from './settings';

export type StartOptions = {
  env: Record<string, string | undefined>;
  root: string;
  say(line: string): void;
  signal?: AbortSignal;
  ports?: Ports;
  compose?: Compose;
  browserPath?: () => string;
};

const dockerCompose = (root: string): Compose => (args) => new Promise((resolve, reject) => {
  // Stopping is out of reach of a second Ctrl+C, so that the clean-up is not cut short.
  const child = spawn('docker', ['compose', ...args], { cwd: root, stdio: 'inherit', detached: args[0] === 'stop' });
  child.once('error', () => reject(new Error('Docker could not be run: is it installed and started?')));
  child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`docker compose ${args[0]} failed: see above`))));
});

/** Migrations and the local passwords. Passwords are only ever set on the database that Compose serves. */
async function prepare(root: string, settings: Settings, say: StartOptions['say']): Promise<void> {
  if (!isDefault(settings.DATABASE_ADMIN_URL!, 54329)) {
    return say('A database of your own is set: apply its migrations and passwords yourself.');
  }
  await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/setup-local.ts'], {
    cwd: join(root, 'packages/db'), env: settings,
  });
  say('ready  database schema');
}

export async function start(options: StartOptions): Promise<{ failed: Promise<string>; stop(): Promise<void> }> {
  const { root, say, signal, ports = PORTS } = options;
  const settings = loadSettings(options.env, root);
  if (!existsSync((options.browserPath ?? (() => chromium.executablePath()))())) {
    throw new Error('the checkout browser is not installed: run\n  pnpm --filter @vouchcard/enclave-proxy exec playwright install chromium');
  }
  const interrupted = () => {
    if (signal?.aborted) throw new Error('interrupted');
  };
  interrupted();
  const databases = await ensureDatabases(settings, { compose: options.compose ?? dockerCompose(root), reachable, signal });
  try {
    interrupted();
    await prepare(root, settings, say);
    interrupted();
    const logDir = join(root, '.vouchcard-run', 'logs');
    const running = await supervise(services(settings, ports, root), { logDir, say, signal });
    say(`\nVouchCard is running. The console is at http://localhost:${ports.console}`);
    say(`Logs are in ${logDir}`);
    if (!settings.ANTHROPIC_API_KEY) {
      say("The cart check is the fake one: every cart passes it. Your mandate's rules still apply.");
    }
    return {
      failed: running.failed,
      stop: async () => {
        await running.stop();
        await databases.stop();
      },
    };
  } catch (error) {
    await databases.stop();
    throw error;
  }
}
