import { fileURLToPath } from 'node:url';
import { createDb } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { askPassphrase } from './passphrase';
import { assertNewDir, setupDemo } from './setup-demo';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const dir = fileURLToPath(new URL('../../../.vouchcard-demo', import.meta.url));

assertNewDir(dir);
const passphrase = await askPassphrase('Choose a passphrase for your approval key (12 characters or more): ');
if (passphrase !== (await askPassphrase('Again: '))) throw new Error('the passphrases differ');
const { db, close } = createDb(url);
try {
  await setupDemo({ db, ledger: createLedger({ db }), dir, passphrase });
  console.log(`Written to ${dir}. The MCP server entry is in mcp.json.`);
} finally {
  await close();
}
