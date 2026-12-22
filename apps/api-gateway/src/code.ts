/** Print a one-time code for registering a passkey in the console. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createDb } from '@vouchcard/db';
import { issueCode } from './codes';

const url = process.env.GATEWAY_DATABASE_URL;
if (!url) throw new Error('GATEWAY_DATABASE_URL is required');

const { values } = parseArgs({ options: { org: { type: 'string' }, principal: { type: 'string' } } });
const demo = () => {
  const file = fileURLToPath(new URL('../../../.vouchcard-demo/demo.json', import.meta.url));
  return JSON.parse(readFileSync(file, 'utf8')) as { orgId: string; principalId: string };
};
const who = values.org && values.principal ? { orgId: values.org, principalId: values.principal } : demo();

const { db, close } = createDb(url);
try {
  const code = await issueCode(db, who, new Date());
  console.log(`Registration code, good for 10 minutes and one use:\n\n  ${code}\n`);
} finally {
  await close();
}
