'use client';
import { removalBytes } from '@vouchcard/mandate-dsl/bytes';
import { useState } from 'react';
import { Button, Card, Notice } from '../../components/ui';
import { NOT_SENT, useAction } from '../../components/use-action';
import { useLoad } from '../../components/use-load';
import { api } from '../../lib/api';
import { signWith } from '../../lib/passkey';
import { printable } from '../../lib/text';

type Passkey = { credentialId: string; name: string; createdAt: string; current: boolean };
type Entry = { mandate: { mandate_id: string; semantic_objective: string }; state: string; credentialId?: string };

export default function Passkeys() {
  const passkeys = useLoad<Passkey[]>('/v1/passkeys');
  const mandates = useLoad<Entry[]>('/v1/mandates');
  const { busy, notice, run } = useAction();
  const [removing, setRemoving] = useState<Passkey>();

  const signedBy = (credentialId: string) =>
    mandates.data?.filter((m) => m.state === 'LIVE' && m.credentialId === credentialId) ?? [];

  const remove = (target: Passkey) =>
    run(async () => {
      const passkey = await signWith(removalBytes(target.credentialId));
      if (!passkey) return NOT_SENT;
      await api(`/v1/passkeys/${target.credentialId}/remove`, { method: 'POST', body: { passkey } });
      setRemoving(undefined);
      await passkeys.load();
      return 'Passkey removed.';
    });

  return (
    <>
      <h1 className="mb-3 text-xl font-semibold">Passkeys</h1>
      <Notice text={notice} />
      {passkeys.failed && <p className="mb-4 text-red-700">Could not load your passkeys. Reload the page.</p>}
      {passkeys.data?.map((item) => (
        <Card key={item.credentialId}>
          <p className="font-semibold">{printable(item.name)}</p>
          <p className="text-sm text-stone-500">
            Added {item.createdAt.slice(0, 10)}{item.current ? ', signed in with this one' : ''}
          </p>
          {removing?.credentialId === item.credentialId ? (
            <div className="mt-3 text-sm">
              {!mandates.data ? (
                <p>Checking which mandates it signed…</p>
              ) : signedBy(item.credentialId).length > 0 ? (
                <>
                  <p>These mandates were signed with it. They stay valid until you revoke them:</p>
                  <ul className="list-disc pl-5">
                    {signedBy(item.credentialId).map((m) => (
                      <li key={m.mandate.mandate_id}>{printable(m.mandate.semantic_objective)}</li>
                    ))}
                  </ul>
                </>
              ) : (
                <p>No live mandate was signed with it.</p>
              )}
              <div className="mt-3 flex gap-2">
                <Button disabled={busy || !mandates.data} onClick={() => remove(item)}>Remove passkey</Button>
                <Button quiet onClick={() => setRemoving(undefined)}>Keep it</Button>
              </div>
            </div>
          ) : (
            <div className="mt-3"><Button quiet onClick={() => setRemoving(item)}>Remove</Button></div>
          )}
        </Card>
      ))}
    </>
  );
}
