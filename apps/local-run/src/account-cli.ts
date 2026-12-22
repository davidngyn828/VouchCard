/** `pnpm account` sets up an account of your own; `pnpm account code <name>` prints a new passkey code. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { issueCode } from '@vouchcard/api-gateway/codes';
import { createDb } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { createAccount } from '@vouchcard/mcp-server/account';
import { askPassphrase } from '@vouchcard/mcp-server/passphrase';
import { accountDir, collectTerms, NAME } from './account';
import { address, reachable } from './databases';
import { loadSettings, PORTS } from './settings';

const repository = fileURLToPath(new URL('../../..', import.meta.url));
const root = process.env.VOUCHCARD_ROOT ?? repository;

async function printCode(databaseUrl: string, who: { orgId: string; principalId: string }) {
  const { db, close } = createDb(databaseUrl);
  try {
    const code = await issueCode(db, who, new Date());
    console.log(`\nPasskey code, good for 10 minutes and one use:\n\n  ${code}\n\nEnter it at http://localhost:${PORTS.console}`);
  } finally {
    await close();
  }
}

async function main(): Promise<void> {
  const settings = loadSettings(process.env, repository);
  const [command, named] = process.argv.slice(2);
  if (command && (command !== 'code' || !named || !NAME.test(named))) throw new Error('usage: pnpm account [code <name>]');
  // Before anything else, so that nothing is made for a passphrase that cannot be typed.
  if (!command && !process.stdin.isTTY) throw new Error('run this at a terminal: the passphrase must be typed there');
  const database = address(settings.DATABASE_URL!);
  if (!(await reachable(database.host, database.port))) throw new Error('the database is not running: run "pnpm start" first');

  if (command === 'code') {
    const who = JSON.parse(readFileSync(join(accountDir(root, named!), 'demo.json'), 'utf8'));
    return printCode(settings.GATEWAY_DATABASE_URL!, who);
  }

  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const { name, terms } = await collectTerms(async (question, fallback) =>
    (await terminal.question(`${question} [${fallback}]: `)) || fallback);
  terminal.close();
  const dir = accountDir(root, name);
  if (existsSync(dir)) throw new Error(`${dir} already exists: choose another name`);
  const passphrase = await askPassphrase('Choose a passphrase for your approval key (12 characters or more): ');
  if (passphrase !== (await askPassphrase('Again: '))) throw new Error('the passphrases differ');

  const { db, close } = createDb(settings.DATABASE_URL!);
  let made: Awaited<ReturnType<typeof createAccount>>;
  try {
    made = await createAccount({ db, ledger: createLedger({ db }), dir, passphrase, name, terms });
  } finally {
    await close();
  }
  console.log(`\nAccount "${name}" is written to ${dir}.\nTo connect Claude Code to it:\n
  claude mcp add-json vouchcard-${name} "$(node -e 'console.log(JSON.stringify(require("${join(dir, 'mcp.json')}").mcpServers.vouchcard))')"`);
  await printCode(settings.GATEWAY_DATABASE_URL!, made);
}

await main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
