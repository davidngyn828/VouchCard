import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { createDb } from '@vouchcard/db';
import { TEST_APP_URL } from '@vouchcard/db/testing';
import { createLedger } from '@vouchcard/ledger-service';
import { buildServer, loadConfig } from '@vouchcard/mcp-server';
import { setupDemo } from '@vouchcard/mcp-server/account';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { decide } from '../../mcp-server/demo/decide';
import { story, type Tool } from '../src/demo';
import { start } from '../src/start';
import { testPorts } from './ports';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const PASS = 'correct horse battery';
const local = (port: number) => `http://127.0.0.1:${port}`;
const folder = mkdtempSync(join(tmpdir(), 'vouch-story-'));
const dir = join(folder, 'demo');
const { db, close } = createDb(TEST_APP_URL, 4);
const ledger = createLedger({ db });

const said: string[] = [];
const options = (tool: Tool, mandateId: string) => ({
  tool, mandateId, shopOrigin: local(testPorts.shop), sellerUrl: `${local(testPorts.seller)}/data`,
  consoleUrl: `http://localhost:${testPorts.console}`, say: (line: string) => void said.push(line), pause: async () => {}, pollMs: 100,
});

/** The demo agent, on the real tools. */
async function agent(env: Record<string, string>) {
  const server = buildServer(loadConfig({
    ...env, VOUCHCARD_GATEKEEPER_URL: local(testPorts.gatekeeper), VOUCHCARD_PAYMENT_URL: local(testPorts.payment),
    VOUCHCARD_PROXY_URL: local(testPorts.proxy), VOUCHCARD_LOCAL_HOSTS: `127.0.0.1:${testPorts.seller}`,
  }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await server.connect(serverSide);
  await client.connect(clientSide);
  const tool: Tool = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const data = JSON.parse((result.content as { text: string }[])[0]!.text);
    if (result.isError) throw new Error(data.error);
    return data;
  };
  return tool;
}

/** The test is the person: it decides the waiting purchase the first time the agent looks. */
function person(tool: Tool, ids: { orgId: string; principalId: string }, choice: 'APPROVE' | 'REJECT'): Tool {
  let decided = false;
  return async (name, args) => {
    if (name === 'check_payment_clearance' && !decided) {
      decided = true;
      await decide({
        gatekeeperUrl: local(testPorts.gatekeeper), demo: ids, sealed: readFileSync(join(dir, 'principal-key.json'), 'utf8'),
        passphrase: PASS, clearanceId: (args as { clearanceId: string }).clearanceId, choose: async () => choice,
      });
    }
    return tool(name, args);
  };
}

describe('the story on the real services', { timeout: 300_000 }, () => {
  let temporal: TestWorkflowEnvironment;
  let running: Awaited<ReturnType<typeof start>>;
  let made: Awaited<ReturnType<typeof setupDemo>>;
  beforeAll(async () => {
    temporal = await TestWorkflowEnvironment.createLocal();
    running = await start({
      env: { ...process.env, TEMPORAL_ADDRESS: temporal.address, NEXT_DIST_DIR: '.next-test', ANTHROPIC_API_KEY: '' },
      root, ports: testPorts, say: () => {}, compose: async () => {},
    });
    made = await setupDemo({ db, ledger, dir, passphrase: PASS });
  }, 300_000);
  afterAll(async () => {
    await running?.stop();
    await temporal?.teardown();
    await close();
    rmSync(folder, { recursive: true });
  });

  test('approved, the story buys, is refused once, and is billed', async () => {
    const o = options(person(await agent(made.env), made, 'APPROVE'), made.mandateId);
    expect(await story(o)).toEqual({ small: 'paid', large: 'paid', blocked: 'DENIED', micro: 'paid' });
    // The card charges are captured at once; the micro-payment is billed by the worker within a minute or so.
    await expect.poll(() => ledger.getBalances(made.orgId), { timeout: 150_000, interval: 2_000 })
      .toMatchObject({ held: 0n, receivable: 80_004_000n });
  });

  test('a rejected purchase is said plainly and the story goes on', async () => {
    said.length = 0;
    const o = options(person(await agent(made.env), made, 'REJECT'), made.mandateId);
    expect(await story(o)).toMatchObject({ small: 'paid', large: 'REJECTED', micro: 'paid' });
    expect(said.join('\n')).toContain('was not bought');
  });

  test('a folder left from a wiped database says what to do', async () => {
    const o = options(await agent({ ...made.env, VOUCHCARD_ORG_ID: '00000000-0000-4000-8000-000000000000' }), made.mandateId);
    await expect(story(o)).rejects.toThrow('remove .vouchcard-demo');
  });
});

describe('what the story says when it cannot go on', () => {
  const stub = (answers: Record<string, unknown>) => {
    const called: string[] = [];
    const tool: Tool = async (name) => (called.push(name), answers[name]);
    return { called, tool };
  };
  const headroom = (largestCardTotal: string) => [{ mandateId: 'm', largestCardTotal }];

  test('a used-up budget is said before anything is bought', async () => {
    const s = stub({ check_credit_headroom: headroom('50.00') });
    await expect(story(options(s.tool, 'm'))).rejects.toThrow('budget');
    expect(s.called).toEqual(['check_credit_headroom']);
  });

  test('a purchase nobody answers in time is left, and the story goes on', async () => {
    said.length = 0;
    const waiting = { clearanceId: 'c', status: 'PENDING_APPROVAL', reasons: [], expiresAt: new Date(Date.now() + 200).toISOString() };
    const s = stub({
      check_credit_headroom: headroom('190.00'), request_payment_clearance: waiting, check_payment_clearance: waiting,
      pay_x402_resource: { status: 'paid' },
    });
    expect(await story(options(s.tool, 'm'))).toMatchObject({ large: 'EXPIRED', micro: 'paid' });
    expect(said.join('\n')).toContain('not answered in time');
  });
});
