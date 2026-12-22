'use client';
import Link from 'next/link';
import { Card } from '../../components/ui';
import { useActivity } from '../../components/use-activity';
import { printable } from '../../lib/text';
import { KIND, money, reason, took, when, type ActivityItem } from '../../lib/words';

function Row({ item }: { item: ActivityItem }) {
  return (
    <Card>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="break-all font-semibold">{printable(item.merchant)}</h2>
        {item.amount !== null && <span className="tabular-nums">{money(item.amount)}</span>}
      </div>
      <p className="text-sm">
        {KIND[item.kind] ?? item.kind}: <strong>{item.outcome}</strong>
        {item.reasons.length > 0 && ` (${printable(item.reasons.map(reason).join(', '))})`}
      </p>
      <p className="text-sm text-stone-500">
        {when(item.at)}
        {item.ms !== null && ` · decided in ${took(item.ms)}`}
      </p>
    </Card>
  );
}

export default function Activity() {
  const { items, times, lost } = useActivity();
  return (
    <>
      <h1 className="mb-3 text-xl font-semibold">Activity</h1>
      {lost && <p role="status" className="mb-4 text-red-700">Not live. Reconnecting…</p>}
      {times && times.count > 0 && (
        <p className="mb-4 text-sm text-stone-600">
          Card decisions, last 24 hours: typically {took(times.median)}, slowest 1% over {took(times.p99)}.
        </p>
      )}
      {items?.map((item) =>
        item.clearanceId ? (
          <Link key={item.id} href={`/evidence/${item.clearanceId}`} className="block"><Row item={item} /></Link>
        ) : (
          <Row key={item.id} item={item} />
        ),
      )}
      {items?.length === 0 && <p className="text-stone-500">Nothing has happened yet.</p>}
    </>
  );
}
