'use client';
import Link from 'next/link';
import { useState } from 'react';
import { CreditChart } from '../../components/credit-chart';
import { Button, Card } from '../../components/ui';
import { useAction } from '../../components/use-action';
import { useLoad } from '../../components/use-load';
import { api } from '../../lib/api';
import type { Point } from '../../lib/chart';
import { printable } from '../../lib/text';
import { money, when } from '../../lib/words';

type Item = {
  id: string;
  at: string;
  type: string;
  status: string;
  amount: string;
  reasons: string[];
  flags: string[];
  description: string | null;
  entries: { account: string; direction: string; amount: string }[];
  clearanceId: string | null;
};
type Page = { items: Item[]; next: string | null };

function History() {
  const [days, setDays] = useState(30);
  const [table, setTable] = useState(false);
  const { data, failed } = useLoad<{ points: Point[] }>(`/v1/ledger/history?days=${days}`);
  if (failed) return <p className="mb-4 text-red-700">Could not load the chart.</p>;
  if (!data?.points.length) return null;
  return (
    <Card>
      <div className="mb-3 flex gap-2">
        {[30, 90].map((n) => (
          <Button key={n} quiet={days !== n} aria-pressed={days === n} onClick={() => setDays(n)}>{n} days</Button>
        ))}
        <Button quiet aria-pressed={table} onClick={() => setTable(!table)}>{table ? 'Hide table' : 'Show as table'}</Button>
      </div>
      <CreditChart points={data.points} />
      {table && (
        <div className="mt-3 max-h-80 overflow-auto">
          <table className="w-full text-sm tabular-nums">
            <caption className="sr-only">Balances by day</caption>
            <thead>
              <tr className="text-left"><th>Day (UTC)</th><th>Limit</th><th>Available</th><th>Held</th><th>Owed</th></tr>
            </thead>
            <tbody>
              {data.points.map((point) => (
                <tr key={point.date} className="border-t border-stone-100">
                  <td>{point.date}</td><td>{money(point.limit)}</td><td>{money(point.available)}</td>
                  <td>{money(point.held)}</td><td>{money(point.receivable)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export default function Ledger() {
  const first = useLoad<Page>('/v1/ledger');
  const [older, setOlder] = useState<Page[]>([]);
  const { busy, notice, run } = useAction();
  const pages = first.data ? [first.data, ...older] : [];
  const items = pages.flatMap((page) => page.items);
  const next = pages.at(-1)?.next;

  const more = () =>
    run(async () => {
      const page = await api<Page>(`/v1/ledger?before=${next}`);
      setOlder((shown) => [...shown, page]);
      return '';
    });

  return (
    <>
      <h1 className="mb-3 text-xl font-semibold">Ledger</h1>
      <p className="mb-4 text-sm text-stone-600">Everything on the credit line, whoever&apos;s mandate it was spent under.</p>
      <History />
      {first.failed && <p className="mb-4 text-red-700">Could not load the ledger.</p>}
      {items.map((item) => (
        <Card key={item.id}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="break-all font-semibold">{item.type}</h2>
            <span className="tabular-nums">{money(item.amount)}</span>
          </div>
          <p className="break-all text-sm">
            {item.description && `${printable(item.description)} · `}
            {item.status}
            {item.reasons.length > 0 && ` (${item.reasons.join(', ')})`}
            {item.flags.length > 0 && ` · ${item.flags.join(', ')}`}
          </p>
          <p className="text-sm text-stone-500">{when(item.at)}</p>
          {item.entries.length > 0 && (
            <table className="mt-2 w-full text-sm">
              <tbody>
                {item.entries.map((entry, index) => (
                  <tr key={index} className="border-t border-stone-100">
                    <td className="w-20">{entry.direction}</td>
                    <td className="break-all">{entry.account}</td>
                    <td className="text-right tabular-nums">{money(entry.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {item.clearanceId && <Link href={`/evidence/${item.clearanceId}`} className="mt-2 inline-block text-sm underline">Evidence</Link>}
        </Card>
      ))}
      <p role="status" className="text-sm">{notice}</p>
      {next && <Button quiet disabled={busy} onClick={more}>Older</Button>}
      {first.data && items.length === 0 && <p className="text-stone-500">No credit activity yet.</p>}
    </>
  );
}
