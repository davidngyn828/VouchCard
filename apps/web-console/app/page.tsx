'use client';
import { decisionBytes, requestHashOf } from '@vouchcard/mandate-dsl/bytes';
import { useEffect, useState } from 'react';
import { Button, Card, Notice } from '../components/ui';
import { NOT_SENT, useAction } from '../components/use-action';
import { useLoad } from '../components/use-load';
import { api } from '../lib/api';
import { toDollars } from '../lib/money';
import { notApproved } from '../lib/words';
import { signWith } from '../lib/passkey';
import { keepPlaces, type Placed } from '../lib/places';
import { printable } from '../lib/text';

type Overview = { limit: string; available: string; held: string; receivable: string };
type Purchase = {
  merchant: { name: string; url: string };
  mcc: string;
  lines: { description: string; sku?: string; quantity: number; unitPrice: string }[];
  tax: string;
  shipping: string;
  total: string;
  reason?: string;
};
type Approval = {
  clearanceId: string;
  request: Purchase;
  maxAmount: string;
  reasons: string[];
  verdict: { verdict?: string; reason?: string; flags?: string[] } | null;
  objective: string;
  agentName: string;
  expiresAt: string;
};

const WHY: Record<string, string> = {
  ESCALATE_AMOUNT: 'Over your approval threshold',
  ESCALATE_FIRST_MERCHANT: 'First purchase from this merchant',
  CART_UNSURE: 'The verifier was not sure it fits the objective',
};

const money = (micros: string) => `$${toDollars(micros)}`;

function timeLeft(expiresAt: string): string {
  const seconds = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s left`;
}

export default function Approvals() {
  const overview = useLoad<Overview>('/v1/overview', 3000);
  const approvals = useLoad<Approval[]>('/v1/approvals', 3000);
  const { busy, notice, run } = useAction();
  const [rows, setRows] = useState<Placed<Approval>[]>([]);
  useEffect(() => {
    if (approvals.data) setRows((shown) => keepPlaces(shown, approvals.data!));
  }, [approvals.data]);

  const decide = (item: Approval, decision: 'APPROVE' | 'REJECT') =>
    run(
      async () => {
        // Signed from the very object on screen.
        const passkey = await signWith(decisionBytes({
          clearanceId: item.clearanceId, requestHash: await requestHashOf(item.request), maxMicros: item.maxAmount, decision,
        }));
        if (!passkey) return NOT_SENT;
        const result = await api<{ status: string; reasons: string[] }>(`/v1/approvals/${item.clearanceId}`, {
          method: 'POST', body: { decision, passkey },
        });
        await Promise.all([approvals.load(), overview.load()]);
        // The prompt shows nothing, so say which purchase this was.
        const what = `${printable(item.request.merchant.name)}, up to ${money(item.maxAmount)}`;
        if (result.status === 'APPROVED') return `Approved ${what}.`;
        if (result.status === 'REJECTED') return `Rejected ${what}.`;
        return notApproved(what, result.status, result.reasons);
      },
      (error) => (error.status === 409 ? 'This purchase was already decided or has expired.' : error.message),
    );

  return (
    <>
      {overview.data && (
        <dl className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {([['Limit', 'limit'], ['Available', 'available'], ['Held', 'held'], ['Owed', 'receivable']] as const).map(([label, key]) => (
            <div key={key} className="rounded-lg border border-stone-200 bg-white p-3">
              <dt className="text-sm text-stone-500">{label}</dt>
              <dd className="text-lg font-semibold tabular-nums">{money(overview.data![key])}</dd>
            </div>
          ))}
        </dl>
      )}
      <h1 className="mb-3 text-xl font-semibold">Waiting for you</h1>
      <Notice text={notice} />
      {approvals.failed && <p className="mb-4 text-red-700">Could not load the latest purchases. Trying again.</p>}
      {rows.map(({ item, gone }) => (
        <Card key={item.clearanceId}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="font-semibold">{printable(item.request.merchant.name)}</h2>
            <span className="text-sm text-stone-500">{gone ? 'No longer waiting' : timeLeft(item.expiresAt)}</span>
          </div>
          <p className="break-all text-sm text-stone-600">{printable(item.request.merchant.url)}</p>
          <table className="my-3 w-full text-sm">
            <tbody>
              {item.request.lines.map((line, index) => (
                <tr key={index} className="border-b border-stone-100">
                  <td className="py-1 break-all">
                    {line.quantity} × {printable(line.description)}
                    {line.sku && <span className="text-stone-500"> ({printable(line.sku)})</span>}
                  </td>
                  <td className="py-1 text-right tabular-nums">{money(line.unitPrice)}</td>
                </tr>
              ))}
              <tr><td>Tax</td><td className="text-right tabular-nums">{money(item.request.tax)}</td></tr>
              <tr><td>Shipping</td><td className="text-right tabular-nums">{money(item.request.shipping)}</td></tr>
              <tr className="font-semibold"><td>Total</td><td className="text-right tabular-nums">{money(item.request.total)}</td></tr>
            </tbody>
          </table>
          <p className="text-sm">
            The most that can be charged: <strong>{money(item.maxAmount)}</strong>. Category {item.request.mcc}.
          </p>
          <ul className="mt-2 list-disc pl-5 text-sm">
            {item.reasons.map((reason) => <li key={reason}>{WHY[reason] ?? reason}</li>)}
          </ul>
          <p className="mt-2 text-sm text-stone-600">
            Agent {printable(item.agentName)}. Its objective: {printable(item.objective)}
          </p>
          <p className="break-words text-sm text-stone-600">
            {item.request.reason ? `The agent says: ${printable(item.request.reason)}` : 'The agent gave no reason.'}
          </p>
          {item.verdict?.verdict && (
            <p className="text-sm text-stone-600">
              Verifier: {item.verdict.verdict}. {printable(item.verdict.reason ?? '')} {printable((item.verdict.flags ?? []).join(', '))}
            </p>
          )}
          <div className="mt-3 flex gap-2">
            <Button disabled={busy || gone} onClick={() => decide(item, 'APPROVE')}>Approve</Button>
            <Button quiet disabled={busy || gone} onClick={() => decide(item, 'REJECT')}>Reject</Button>
          </div>
        </Card>
      ))}
      {!approvals.failed && approvals.data?.length === 0 && <p className="text-stone-500">Nothing is waiting for you.</p>}
    </>
  );
}
