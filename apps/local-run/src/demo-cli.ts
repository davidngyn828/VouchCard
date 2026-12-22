/** `pnpm demo`: play the story against a running system. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { issueCode } from '@vouchcard/api-gateway/codes';
import { createDb, passkeys } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { buildServer, loadConfig } from '@vouchcard/mcp-server';
import { setupDemo } from '@vouchcard/mcp-server/account';
import { askPassphrase } from '@vouchcard/mcp-server/passphrase';
import { eq } from 'drizzle-orm';
import { story, type Tool } from './demo';
import { portInUse } from './processes';
import { loadSettings, PORTS } from './settings';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const dir = join(root, '.vouchcard-demo');
const consoleUrl = `http://localhost:${PORTS.console}`;
const local = (port: number) => `http://127.0.0.1:${port}`;

async function main(): Promise<void> {
  const settings = loadSettings(process.env, root);
  for (const name of ['gatekeeper', 'payment', 'seller', 'proxy', 'shop', 'console'] as const) {
    if (!(await portInUse(PORTS[name]))) throw new Error(`the ${name} is not running: run "pnpm start" in another terminal first`);
  }

  if (!existsSync(dir)) {
    if (!process.stdin.isTTY) throw new Error('run this at a terminal: the passphrase must be typed there');
    console.log('First, a demo account. Its approval key is kept under a passphrase of your choosing.');
    const passphrase = await askPassphrase('Passphrase (12 characters or more): ');
    if (passphrase !== (await askPassphrase('Again: '))) throw new Error('the passphrases differ');
    const { db, close } = createDb(settings.DATABASE_URL!);
    try {
      await setupDemo({ db, ledger: createLedger({ db }), dir, passphrase });
    } finally {
      await close();
    }
  }

  const account = JSON.parse(readFileSync(join(dir, 'demo.json'), 'utf8')) as { orgId: string; principalId: string; mandateId: string };
  const gateway = createDb(settings.GATEWAY_DATABASE_URL!);
  try {
    const registered = await gateway.db.select({ id: passkeys.id }).from(passkeys).where(eq(passkeys.orgId, account.orgId));
    if (registered.length === 0) {
      const code = await issueCode(gateway.db, account, new Date()).catch((error: Error) => {
        throw new Error(`the demo account does not work here (${error.message}): remove .vouchcard-demo and run "pnpm demo" again`);
      });
      console.log(`\nRegister a passkey before you go on: open ${consoleUrl} and enter this code.\n\n  ${code}\n`);
    }
  } finally {
    await gateway.close();
  }

  const entry = JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8')).mcpServers.vouchcard;
  const server = buildServer(loadConfig(entry.env));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'demo', version: '1' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  const tool: Tool = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]!.text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  };

  const terminal = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  try {
    await story({
      tool, mandateId: account.mandateId, shopOrigin: local(PORTS.shop), sellerUrl: `${local(PORTS.seller)}/data`, consoleUrl,
      say: (line) => console.log(line),
      pause: async () => void (await terminal?.question('  Press Enter to go. ')),
    });
  } finally {
    terminal?.close();
    await client.close();
  }
}

await main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
