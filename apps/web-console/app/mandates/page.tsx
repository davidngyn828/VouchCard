'use client';
import { mandateBytes, revocationBytes } from '@vouchcard/mandate-dsl/bytes';
import type { Mandate } from '@vouchcard/mandate-dsl/schema';
import { useState, type FormEvent } from 'react';
import { Button, Card, Field, input, Notice } from '../../components/ui';
import { NOT_SENT, useAction } from '../../components/use-action';
import { useLoad } from '../../components/use-load';
import { api } from '../../lib/api';
import { buildMandate, emptyForm, formFrom, type FormValues } from '../../lib/mandate-form';
import { toDollars } from '../../lib/money';
import { signWith } from '../../lib/passkey';
import { printable } from '../../lib/text';

type Entry = { mandate: Mandate; state: 'LIVE' | 'REVOKED' | 'EXPIRED'; spentToday?: string; spentThisMonth?: string };
type Agent = { did: string; name: string };

const money = (micros: string) => `$${toDollars(micros)}`;

export default function Mandates() {
  const mandates = useLoad<Entry[]>('/v1/mandates');
  const agents = useLoad<Agent[]>('/v1/agents');
  const me = useLoad<{ principalId: string }>('/v1/me');
  const { busy, notice, run } = useAction();
  const [values, setValues] = useState<FormValues>(emptyForm);
  const [replacing, setReplacing] = useState<Mandate>();
  const [errors, setErrors] = useState<Record<string, string>>({});

  const agentName = (did: string) => agents.data?.find((a) => a.did === did)?.name ?? did;
  const set = (change: Partial<FormValues>) => setValues((current) => ({ ...current, ...change }));
  const text = (key: keyof FormValues) => ({
    className: input, value: values[key] as string, onChange: (e: { target: { value: string } }) => set({ [key]: e.target.value }),
  });
  const reset = () => {
    setReplacing(undefined);
    setValues(emptyForm);
    setErrors({});
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!me.data) return;
    const built = buildMandate(values, { principalId: me.data.principalId, replacing });
    if ('errors' in built) return setErrors(built.errors);
    setErrors({});
    void run(async () => {
      const passkey = await signWith(mandateBytes(built.mandate));
      if (!passkey) return NOT_SENT;
      await api('/v1/mandates', { method: 'POST', body: { mandate: built.mandate, passkey } });
      reset();
      await mandates.load();
      return replacing ? 'Mandate replaced.' : 'Mandate created.';
    });
  };

  const revoke = (mandateId: string) =>
    run(async () => {
      const passkey = await signWith(revocationBytes(mandateId));
      if (!passkey) return NOT_SENT;
      await api(`/v1/mandates/${mandateId}/revoke`, { method: 'POST', body: { passkey } });
      await mandates.load();
      return 'Mandate revoked.';
    });

  return (
    <>
      <h1 className="mb-3 text-xl font-semibold">Mandates</h1>
      <Notice text={notice} />
      {mandates.failed && <p className="mb-4 text-red-700">Could not load your mandates. Reload the page.</p>}
      {mandates.data?.length === 0 && <p className="mb-4 text-stone-500">No mandates yet.</p>}
      {mandates.data?.map(({ mandate, state, spentToday, spentThisMonth }) => (
        <Card key={mandate.mandate_id}>
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="font-semibold">{printable(mandate.semantic_objective)}</h2>
            <span className="text-sm text-stone-500">{state}</span>
          </div>
          <p className="text-sm">
            {printable(agentName(mandate.agent_did))}: {money(mandate.max_per_tx)} a purchase, {money(mandate.daily_limit)} a day,{' '}
            {money(mandate.monthly_cap)} a month, until {mandate.expires_at.slice(0, 10)}.
          </p>
          <p className="text-sm text-stone-600">
            {mandate.escalation.amount_over ? `Asks you above ${money(mandate.escalation.amount_over)}. ` : ''}
            {mandate.escalation.first_time_merchant ? 'Asks you for new merchants. ' : ''}
            {spentToday !== undefined ? `Spent ${money(spentToday)} today, ${money(spentThisMonth!)} this month.` : ''}
          </p>
          {state === 'LIVE' && (
            <div className="mt-3 flex gap-2">
              <Button quiet disabled={busy} onClick={() => { setReplacing(mandate); setValues(formFrom(mandate)); setErrors({}); }}>
                Replace
              </Button>
              <Button quiet disabled={busy} onClick={() => revoke(mandate.mandate_id)}>Revoke</Button>
            </div>
          )}
        </Card>
      ))}

      <Card>
        <form onSubmit={submit} noValidate>
          <h2 className="mb-3 font-semibold">{replacing ? 'Replace this mandate' : 'New mandate'}</h2>
          <Field label="Agent" error={errors.agentDid}>
            <select {...text('agentDid')} disabled={!!replacing}>
              <option value="">Choose</option>
              {agents.data?.map((a) => <option key={a.did} value={a.did}>{printable(a.name)}</option>)}
            </select>
          </Field>
          <div className="grid gap-x-3 sm:grid-cols-3">
            <Field label="Per purchase" error={errors.maxPerTx}><input {...text('maxPerTx')} inputMode="decimal" /></Field>
            <Field label="Per day" error={errors.dailyLimit}><input {...text('dailyLimit')} inputMode="decimal" /></Field>
            <Field label="Per month" error={errors.monthlyCap}><input {...text('monthlyCap')} inputMode="decimal" /></Field>
          </div>
          <Field label="Expires" hint="End of this day, UTC." error={errors.expiresOn}><input {...text('expiresOn')} type="date" /></Field>
          <Field label="What the agent may buy" error={errors.objective}><textarea {...text('objective')} rows={2} /></Field>
          <Field label="Ask me above" hint="Dollars. Leave empty for no threshold." error={errors.amountOver}>
            <input {...text('amountOver')} inputMode="decimal" />
          </Field>
          <Field label="Blocked categories" error={errors.blockedMccs}><input {...text('blockedMccs')} /></Field>
          <Field label="Allowed categories only" hint="Leave empty to allow any category that is not blocked." error={errors.allowedMccs}>
            <input {...text('allowedMccs')} />
          </Field>
          <label className="mb-2 flex gap-2 text-sm">
            <input type="checkbox" checked={values.firstTimeMerchant} onChange={(e) => set({ firstTimeMerchant: e.target.checked })} />
            Ask me before a merchant’s first purchase
          </label>
          <label className="mb-1 flex gap-2 text-sm">
            <input
              type="checkbox" checked={values.allowedMccs.trim() ? values.allowMicro : true} disabled={!values.allowedMccs.trim()}
              onChange={(e) => set({ allowMicro: e.target.checked })}
            />
            Allow micro-payments
          </label>
          {!values.allowedMccs.trim() && (
            <p className="mb-3 text-sm text-stone-500">These can be switched off only when categories are limited.</p>
          )}
          {errors.form && <p className="mb-2 text-sm text-red-700">{errors.form}</p>}
          <div className="flex gap-2">
            <Button type="submit" disabled={busy || !me.data}>{replacing ? 'Replace mandate' : 'Create mandate'}</Button>
            {replacing && <Button quiet onClick={reset}>Cancel</Button>}
          </div>
        </form>
      </Card>
    </>
  );
}
