import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createLedger } from '@vouchcard/ledger-service';
import { afterAll, describe, expect, test } from 'vitest';
import { decide, type Details } from '../demo/decide';
import { openKey } from '../demo/keyfile';
import { askPassphrase } from '../demo/passphrase';
import { assertNewDir, setupDemo } from '../demo/setup-demo';
import { loadConfig } from '../src/config';
import { connect, db, world } from './helpers';

const root = mkdtempSync(join(tmpdir(), 'vouch-demo-'));
afterAll(() => rmSync(root, { recursive: true }));
const PASS = 'correct horse battery';
const KEY_FILE = 'principal-key.json';

async function demo() {
  const dir = join(root, randomUUID());
  const ledger = createLedger({ db });
  const { env } = await setupDemo({ db, ledger, dir, passphrase: PASS });
  const read = (name: string) => readFileSync(join(dir, name), 'utf8');
  const { gatekeeperUrl } = (await world()).config;
  const { tool } = await connect(loadConfig({ ...env, VOUCHCARD_GATEKEEPER_URL: gatekeeperUrl }));
  return { dir, ledger, env, read, gatekeeperUrl, tool, ids: JSON.parse(read('demo.json')) };
}

/** A $60 purchase: over the demo mandate's $50 approval line. */
async function waiting(d: Awaited<ReturnType<typeof demo>>, name = 'Acme Supplies') {
  const { data } = await d.tool('request_payment_clearance', {
    purchaseId: randomUUID(), mandateId: d.ids.mandateId, merchant: { name, url: 'https://acme.example' }, mcc: '5734',
    lines: [{ description: 'Cable\u001b[2J', quantity: 1, unitPrice: '60' }], tax: '0', shipping: '0', total: '60', traceId: 't', reason: 'Needed for the office',
  });
  expect(data.status).toBe('PENDING_APPROVAL');
  return data.clearanceId as string;
}

describe('the local trial', () => {
  test('setup writes keys an MCP client can use, and the principal key will not open without the passphrase', async () => {
    const d = await demo();
    expect((await d.tool('check_credit_headroom')).data).toEqual([{
      mandateId: d.ids.mandateId, leftToday: '500.00', leftThisMonth: '1000.00', largestCardTotal: '194.174758', largestMicroPayment: '1.00',
    }]);
    const sealed = d.read(KEY_FILE);
    // Each guess must cost real time and memory: scrypt at 128 MB, not the few thousand hashes of a PEM.
    expect(JSON.parse(sealed)).toMatchObject({ kdf: 'scrypt', N: 2 ** 17, r: 8, p: 1 });
    expect(sealed).not.toContain('PRIVATE KEY');
    expect(openKey(sealed, PASS)).toContain('BEGIN PRIVATE KEY');
    expect(() => openKey(sealed, 'wrong passphrase')).toThrow('passphrase');
    for (const name of ['agent-key.pem', KEY_FILE]) expect(statSync(join(d.dir, name)).mode & 0o777).toBe(0o600);
    const entry = JSON.parse(d.read('mcp.json')).mcpServers.vouchcard;
    expect(entry.env).toEqual({ ...d.env, VOUCHCARD_LOCAL_HOSTS: '127.0.0.1:4006' });
    expect(JSON.stringify(entry)).not.toContain(PASS);
    expect(JSON.stringify(entry)).not.toContain('principal-key');
    expect(d.read('proxy.env')).toBe('PROXY_SHOPS=http://127.0.0.1:4009\n');
    expect(statSync(join(d.dir, 'proxy.env')).mode & 0o777).toBe(0o600);
  });

  test('approve shows the purchase and approves it; a wrong passphrase sends nothing', async () => {
    const d = await demo();
    const clearanceId = await waiting(d);
    const base = { gatekeeperUrl: d.gatekeeperUrl, demo: d.ids, sealed: d.read(KEY_FILE), clearanceId };
    let shown: Details | undefined;
    const choose = async (details: Details) => {
      shown = details;
      return 'APPROVE' as const;
    };
    await expect(decide({ ...base, passphrase: 'wrong passphrase', choose })).rejects.toThrow('passphrase');
    expect(shown).toBeUndefined();
    expect(await decide({ ...base, passphrase: PASS, choose })).toBe('APPROVED');
    // Text the agent wrote cannot drive the principal's terminal.
    expect(shown).toEqual({
      merchant: 'Acme Supplies', url: 'https://acme.example', lines: ['1 x Cable?[2J at $60.00'], total: '$60.00', maximum: '$61.80',
    });
    expect((await d.tool('check_payment_clearance', { clearanceId })).data.status).toBe('APPROVED');
  });

  test('reject, and anything else decides nothing', async () => {
    const d = await demo();
    const clearanceId = await waiting(d);
    const base = { gatekeeperUrl: d.gatekeeperUrl, demo: d.ids, sealed: d.read(KEY_FILE), clearanceId, passphrase: PASS };
    expect(await decide({ ...base, choose: async () => undefined })).toBe('PENDING_APPROVAL');
    expect(await decide({ ...base, choose: async () => 'REJECT' })).toBe('REJECTED');
  });

  test('setup refuses to overwrite, and a short passphrase', async () => {
    const d = await demo();
    const ledger = createLedger({ db });
    await expect(setupDemo({ db, ledger, dir: d.dir, passphrase: PASS })).rejects.toThrow('already exists');
    await expect(setupDemo({ db, ledger, dir: join(root, 'short'), passphrase: 'eleven char' })).rejects.toThrow('12 characters');
    // The command asks this before asking for a passphrase.
    expect(() => assertNewDir(d.dir)).toThrow('already exists');
  });

  test('the passphrase prompt refuses a pipe', async () => {
    await expect(askPassphrase('Passphrase: ', new PassThrough() as never)).rejects.toThrow('terminal');
  });
});
