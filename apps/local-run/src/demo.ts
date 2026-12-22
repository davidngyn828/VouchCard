/** One story, told as the agent, for the person to follow in the console. */

/** One of the agent's tools. Throws what the tool said when it failed. */
export type Tool = (name: string, args: Record<string, unknown>) => Promise<any>;

export type Story = {
  tool: Tool;
  mandateId: string;
  shopOrigin: string;
  sellerUrl: string;
  consoleUrl: string;
  say(line: string): void;
  pause(): Promise<void>;
  pollMs?: number;
};

/** The two card purchases, $20 and $60, and the room the gatekeeper adds to each. */
const NEEDED = 85;

export async function story(o: Story): Promise<{ small: string; large: string; blocked: string; micro: string }> {
  const { tool, mandateId, say } = o;
  const run = Date.now().toString(36);

  let room: { mandateId: string; largestCardTotal: string }[];
  try {
    room = await tool('check_credit_headroom', { mandateId });
  } catch (error) {
    throw new Error(`the demo account does not work here (${(error as Error).message}): remove .vouchcard-demo and run "pnpm demo" again`);
  }
  if (Number(room[0]!.largestCardTotal) < NEEDED) {
    throw new Error('the demo account has too little budget left today: run "pnpm demo" tomorrow, or remove .vouchcard-demo to start over');
  }

  const step = async (title: string, watch: string) => {
    say(`\n— ${title}`);
    say(`  ${watch}`);
    await o.pause();
  };
  const ask = (name: string, dollars: string, what: string, mcc: string) => tool('request_payment_clearance', {
    purchaseId: `demo-${run}-${name}`, mandateId, merchant: { name: 'Acme Supplies', url: o.shopOrigin }, mcc,
    lines: [{ description: what, quantity: 1, unitPrice: dollars }], tax: '0', shipping: '0', total: dollars,
    traceId: `demo-${run}`, reason: `The demo agent wants ${what.toLowerCase()} for the office.`,
  });
  const buy = async (clearanceId: string, total: string) => {
    const paid = await tool('autofill_checkout', { clearanceId, checkoutUrl: `${o.shopOrigin}/checkout?total=${total}` });
    say(`  Checkout: ${paid.status}${paid.reasons?.length ? ` (${paid.reasons.join(', ')})` : ''}`);
    return paid.status as string;
  };
  const because = (view: { status: string; reasons?: string[] }) =>
    `${view.status}${view.reasons?.length ? ` (${view.reasons.join(', ')})` : ''}`;

  await step('1. A $20 purchase, within the mandate', `It is approved at once. Watch Activity at ${o.consoleUrl}/activity`);
  const first = await ask('small', '20.00', 'Printer paper', '5734');
  say(`  Clearance: ${because(first)}`);
  const small = first.status === 'APPROVED' ? await buy(first.clearanceId, '20.00') : (first.status as string);

  await step('2. A $60 purchase, over the amount you are asked about', `Approve or reject it with your passkey at ${o.consoleUrl}`);
  let second = await ask('large', '60.00', 'Desk lamp', '5734');
  say(`  Clearance: ${because(second)}`);
  let large: string = second.status;
  const expires = second.expiresAt ? Date.parse(second.expiresAt) : Infinity;
  while (second.status === 'PENDING_APPROVAL' && Date.now() < expires) {
    await new Promise((resolve) => setTimeout(resolve, o.pollMs ?? 2_000));
    second = await tool('check_payment_clearance', { clearanceId: second.clearanceId });
  }
  if (second.status === 'APPROVED') large = await buy(second.clearanceId, '60.00');
  else {
    large = second.status === 'PENDING_APPROVAL' ? 'EXPIRED' : second.status;
    say(large === 'EXPIRED' ? '  It was not answered in time, so it was not bought.' : `  It was not bought: ${because(second)}`);
  }

  await step('3. Something the mandate forbids: a gambling merchant', 'It is denied before anyone is asked.');
  const third = await ask('blocked', '20.00', 'Casino chips', '7995');
  say(`  Clearance: ${because(third)}`);

  await step('4. A micro-payment of less than a cent to a paid API', `It is billed within about a minute. Watch ${o.consoleUrl}/ledger`);
  const micro = await tool('pay_x402_resource', { purchaseId: `demo-${run}-micro`, mandateId, url: o.sellerUrl });
  say(`  Payment: ${micro.status}${micro.message ? ` — ${micro.message}` : ''}`);

  say(`\nThat is the story. The money is at ${o.consoleUrl}/ledger, and each purchase in Activity links to its evidence.`);
  return { small, large, blocked: third.status, micro: micro.status };
}
