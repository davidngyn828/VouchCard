import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb, mandates } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { createLedger } from '@vouchcard/ledger-service';
import { createAccount, DEMO_TERMS } from '@vouchcard/mcp-server/account';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { accountDir, collectTerms } from '../src/account';

const root = mkdtempSync(join(tmpdir(), 'vouch-account-'));
const { db, close } = createDb(TEST_APP_URL, 4);
afterAll(async () => {
  rmSync(root, { recursive: true });
  await close();
});

const answers = (...given: string[]) => async (_question: string, fallback: string) => given.shift() || fallback;

describe('what an account is asked', () => {
  test('empty answers take the defaults', async () => {
    expect(await collectTerms(answers())).toEqual({ name: 'mine', terms: DEMO_TERMS });
  });

  test('a name that is not a plain folder name, and an amount that is not money, are asked again', async () => {
    const got = await collectTerms(answers('../x', 'ada', 'lots', '250.50'));
    expect([got.name, got.terms.creditLimit]).toEqual(['ada', 250_500_000n]);
  });

  test('a limit of nothing is asked again, but approval can be asked for everything', async () => {
    const got = await collectTerms(answers('ada', '0', '10', '5', '20', '40', '0'));
    expect([got.terms.creditLimit, got.terms.maxPerTx, got.terms.approvalOver]).toEqual([10_000_000n, 5_000_000n, 0n]);
  });
});

test('an account gets the terms it was asked for', async () => {
  const dir = accountDir(root, 'ada');
  const ledger = createLedger({ db });
  const terms = { ...DEMO_TERMS, creditLimit: 300_000_000n, maxPerTx: 75_000_000n };
  const { orgId } = await createAccount({ db, ledger, dir, passphrase: 'correct horse battery', name: 'ada', terms });
  expect((await ledger.getBalances(orgId)).limit).toBe(300_000_000n);
  const [mandate] = await db.select().from(mandates).where(eq(mandates.orgId, orgId));
  expect(JSON.stringify(mandate, (_key, value) => (typeof value === 'bigint' ? String(value) : value))).toContain('75000000');
  expect(statSync(join(dir, 'agent-key.pem')).mode & 0o777).toBe(0o600);
});

test('with its input not a terminal, the command creates nothing', () => {
  const app = fileURLToPath(new URL('..', import.meta.url));
  const run = () => execFileSync(process.execPath, ['--import', 'tsx', 'src/account-cli.ts'], {
    cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, VOUCHCARD_ROOT: root },
  });
  expect(run).toThrow(/terminal/);
  expect(existsSync(accountDir(root, 'mine'))).toBe(false);
});
