import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { decide } from './decide';
import { askPassphrase } from './passphrase';

const clearanceId = process.argv[2];
if (!clearanceId) throw new Error('usage: pnpm demo:approve <clearanceId>');
const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../.vouchcard-demo/${name}`, import.meta.url)), 'utf8');

const status = await decide({
  gatekeeperUrl: process.env.VOUCHCARD_GATEKEEPER_URL || 'http://127.0.0.1:4001',
  demo: JSON.parse(read('demo.json')),
  sealed: read('principal-key.json'),
  passphrase: await askPassphrase('Passphrase: '),
  clearanceId,
  choose: async (details) => {
    console.log(details);
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    const typed = (await terminal.question('Type APPROVE or REJECT (anything else leaves it waiting): ')).trim();
    terminal.close();
    return typed === 'APPROVE' || typed === 'REJECT' ? typed : undefined;
  },
});
console.log(`Status: ${status}`);
