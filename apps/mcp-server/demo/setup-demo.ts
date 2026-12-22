import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from '@vouchcard/db';
import type { Ledger } from '@vouchcard/ledger-service';
import { generateKeyPair, signMandate, SUGGESTED_BLOCKED_MCCS } from '@vouchcard/mandate-dsl';
import { sealKey } from './keyfile';

export const SELLER_HOST = '127.0.0.1:4006';
/** The demo shop: the only one the trial's proxy may pay. */
export const SHOP_ORIGIN = 'http://127.0.0.1:4009';
const USD = 1_000_000n;
const app = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

/** Refuses to write over an earlier trial. */
export function assertNewDir(dir: string): void {
  if (existsSync(dir)) throw new Error(`${resolve(dir)} already exists: remove it to start again`);
}

/** What an account may spend: its credit, and the limits of its first mandate, in micro-dollars. */
export type Terms = {
  creditLimit: bigint; maxPerTx: bigint; dailyLimit: bigint; monthlyCap: bigint; approvalOver: bigint; objective: string;
};
export const DEMO_TERMS: Terms = {
  creditLimit: 1000n * USD, maxPerTx: 200n * USD, dailyLimit: 500n * USD, monthlyCap: 1000n * USD, approvalOver: 50n * USD,
  objective: 'Buy office supplies and data for research',
};
type Setup = { db: Db; ledger: Ledger; dir: string; passphrase: string };

export const setupDemo = (options: Setup) => createAccount({ ...options, name: 'demo', terms: DEMO_TERMS });

/** An organization, principal, agent and mandate, with everything written to `dir`. */
export async function createAccount(options: Setup & { name: string; terms: Terms }) {
  const { ledger, passphrase, name, terms } = options;
  const dir = resolve(options.dir);
  if (passphrase.length < 12) throw new Error('the passphrase needs at least 12 characters');
  assertNewDir(dir);

  const orgId = await ledger.createOrganization({ name });
  const principalId = randomUUID();
  const principal = generateKeyPair();
  const agent = generateKeyPair();
  const did = `did:example:${randomUUID()}`;
  await ledger.addPrincipalKey({ orgId, principalId, publicKeyPem: principal.publicKeyPem });
  await ledger.registerAgent({ orgId, did, name: `${name} agent`, publicKeyPem: agent.publicKeyPem });
  await ledger.setCreditLimit({ orgId, idempotencyKey: randomUUID(), limit: terms.creditLimit });
  const { mandateId } = await ledger.registerMandate({
    orgId,
    signed: signMandate(
      {
        version: 1, mandate_id: randomUUID(), principal_id: principalId, agent_did: did,
        max_per_tx: String(terms.maxPerTx), daily_limit: String(terms.dailyLimit), monthly_cap: String(terms.monthlyCap),
        blocked_mccs: SUGGESTED_BLOCKED_MCCS, allowed_currencies: ['USD'], allow_micro: true,
        expires_at: '2099-01-01T00:00:00Z', semantic_objective: terms.objective,
        escalation: { amount_over: String(terms.approvalOver) },
      },
      principal.privateKeyPem,
    ),
  });

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const write = (name: string, content: string) => writeFileSync(join(dir, name), content, { mode: 0o600, flag: 'wx' });
  write('agent-key.pem', agent.privateKeyPem);
  write('principal-key.json', sealKey(principal.privateKeyPem, passphrase));
  write('proxy.env', `PROXY_SHOPS=${SHOP_ORIGIN}\n`);
  write('demo.json', JSON.stringify({ orgId, principalId, mandateId }, null, 2));
  const env = { VOUCHCARD_ORG_ID: orgId, VOUCHCARD_AGENT_DID: did, VOUCHCARD_AGENT_KEY_FILE: join(dir, 'agent-key.pem') };
  write('mcp.json', JSON.stringify({
    mcpServers: {
      vouchcard: {
        command: app('node_modules/.bin/tsx'),
        args: [app('src/server.ts')],
        env: { ...env, VOUCHCARD_LOCAL_HOSTS: SELLER_HOST },
      },
    },
  }, null, 2));
  return { env, orgId, principalId, mandateId };
}
