'use client';
import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { Button, Card } from '../../../components/ui';
import { useLoad } from '../../../components/use-load';
import { printable } from '../../../lib/text';
import { APPROVAL, money, when, reason } from '../../../lib/words';

type Check = 'VERIFIES' | 'FAILS';
type Evidence = {
  agent: { did: string; name: string };
  mandate: {
    signed: { mandate: { semantic_objective: string; max_per_tx: string; daily_limit: string; monthly_cap: string; expires_at: string } };
    signature: Check;
    matchesRecord: boolean;
    passkeyRemoved: boolean;
  };
  request: {
    body: {
      merchant: { name: string; url: string };
      mcc: string;
      lines: { description: string; sku?: string; quantity: number; unitPrice: string }[];
      tax: string;
      shipping: string;
      total: string;
      reason?: string;
    };
    hashMatches: boolean;
    receivedAt: string;
    traceId: string;
  };
  decision: {
    approval: string;
    status: string;
    reasons: string[];
    verdict: { verdict?: string; reason?: string; flags?: string[] } | null;
    originalReasonsLost: boolean;
    signature: Check | null;
  };
  charges: { at: string; outcome: string; reasons: string[]; amount: string | null; descriptor: string | null }[];
  events: { at: string; type: string; outcome: string; flags: string[]; amount: string | null }[];
  ledger: { id: string; at: string; type: string; status: string; amount: string; reasons: string[] }[];
};

const Signature = ({ check }: { check: Check }) =>
  check === 'VERIFIES' ? (
    <p className="text-sm font-medium text-green-800">Signature verifies.</p>
  ) : (
    <p className="text-sm font-bold text-red-700">SIGNATURE DOES NOT VERIFY.</p>
  );

const Part = ({ title, children }: { title: string; children: ReactNode }) => (
  <Card>
    <h2 className="mb-2 font-semibold">{title}</h2>
    {children}
  </Card>
);

const Line = ({ at, text }: { at: string; text: string }) => (
  <li className="border-b border-stone-100 py-1 text-sm">
    <span className="text-stone-500">{when(at)}</span> {text}
  </li>
);

const listed = (reasons: string[]) => (reasons.length ? ` (${reasons.map(reason).join(', ')})` : '');

export default function EvidencePage() {
  const { id } = useParams<{ id: string }>();
  const { data, failed } = useLoad<Evidence>(`/v1/evidence/${encodeURIComponent(id)}`);
  if (!data) return failed ? <p className="text-red-700">Could not load this evidence.</p> : null;
  const { mandate, request, decision } = data;
  const limits = mandate.signed.mandate;
  const body = request.body;

  return (
    <>
      <h1 className="mb-1 break-all text-xl font-semibold">Evidence: {printable(body.merchant.name)}</h1>
      <p className="mb-4 text-sm text-stone-500">Agent {printable(data.agent.name)} ({printable(data.agent.did)})</p>
      <div className="no-print mb-4 flex gap-2">
        <a href={`/api/v1/evidence/${encodeURIComponent(id)}?download=1`} download className="rounded-md bg-stone-900 px-3 py-1.5 text-sm font-medium text-white">
          Download
        </a>
        <Button quiet onClick={() => window.print()}>Print</Button>
      </div>

      <Part title="The mandate">
        <p className="text-sm">{printable(limits.semantic_objective)}</p>
        <p className="text-sm">
          Up to {money(limits.max_per_tx)} a purchase, {money(limits.daily_limit)} a day, {money(limits.monthly_cap)} a month,
          until {when(limits.expires_at)}.
        </p>
        <Signature check={mandate.signature} />
        {!mandate.matchesRecord && <p className="text-sm font-bold text-red-700">The signed document does not match this record.</p>}
        {mandate.passkeyRemoved && <p className="text-sm">The passkey that signed it has since been removed.</p>}
      </Part>

      <Part title="What the agent asked for">
        <p className="break-all text-sm text-stone-600">{printable(body.merchant.url)} · category {body.mcc} · {when(request.receivedAt)}</p>
        <ul className="my-2 text-sm">
          {body.lines.map((line, index) => (
            <li key={index} className="break-all">
              {line.quantity} × {printable(line.description)}
              {line.sku && ` (${printable(line.sku)})`} at {money(line.unitPrice)}
            </li>
          ))}
        </ul>
        <p className="text-sm">Tax {money(body.tax)}, shipping {money(body.shipping)}, total <strong>{money(body.total)}</strong>.</p>
        <p className="mt-2 break-words text-sm">
          {body.reason ? <>The agent says: <q>{printable(body.reason)}</q></> : 'The agent gave no reason.'}
        </p>
        <p className="break-all text-sm text-stone-500">Trace id {printable(request.traceId)}</p>
        {!request.hashMatches && <p className="text-sm font-bold text-red-700">The request has changed since it was received.</p>}
      </Part>

      <Part title="The decision">
        <p className="text-sm">{APPROVAL[decision.approval] ?? decision.approval} Now: {decision.status}{listed(decision.reasons)}.</p>
        {decision.originalReasonsLost && (
          <p className="text-sm">It failed a check after you approved it, so why your approval was first needed is no longer known.</p>
        )}
        {decision.verdict?.verdict && (
          <p className="text-sm">
            Verifier: {decision.verdict.verdict}. {printable(decision.verdict.reason ?? '')}{' '}
            {printable((decision.verdict.flags ?? []).join(', '))}
          </p>
        )}
        {decision.signature ? (
          <Signature check={decision.signature} />
        ) : (
          <p className="text-sm">Not signed by a person: the agent&apos;s own request signature is not kept.</p>
        )}
      </Part>

      <Part title="What followed">
        <ul>
          {data.charges.map((charge, index) => (
            <Line key={`c${index}`} at={charge.at} text={`Card charge ${charge.amount === null ? '' : money(charge.amount)} ${charge.outcome}${listed(charge.reasons)} ${printable(charge.descriptor ?? '')}`} />
          ))}
          {data.events.map((event, index) => (
            <Line key={`e${index}`} at={event.at} text={`${event.type} ${event.amount ? money(event.amount) : ''} ${event.outcome}${listed(event.flags)}`} />
          ))}
          {data.ledger.map((item) => (
            <Line key={item.id} at={item.at} text={`Ledger ${item.type} ${money(item.amount)} ${item.status}${listed(item.reasons)}`} />
          ))}
        </ul>
        {!data.charges.length && !data.events.length && !data.ledger.length && <p className="text-sm text-stone-500">Nothing was charged.</p>}
      </Part>

      <p className="text-sm text-stone-500">
        A signature shows that a key signed exactly these values. A passkey prompt does not display them. The verdict, the card
        activity and which key is whose are VouchCard&apos;s own records.
      </p>
    </>
  );
}
