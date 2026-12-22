'use client';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Button, Card, Field, input, Notice } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { register, signIn } from '../../lib/passkey';

export default function SignIn() {
  const router = useRouter();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');

  // Not useAction: here a 401 is an answer to show, not a reason to come to this page.
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setNotice('');
    try {
      setNotice(await work());
    } catch (error) {
      setNotice(error instanceof ApiError ? error.message : 'That did not work in this browser.');
    } finally {
      setBusy(false);
    }
  };

  const enter = () =>
    run(async () => {
      if (!(await signIn())) return 'Sign-in was cancelled.';
      router.replace('/');
      return '';
    });

  const add = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      if (!(await register(code.trim(), name.trim()))) return 'Registration was cancelled.';
      setCode('');
      return 'Passkey registered. Sign in with it.';
    });
  };

  return (
    <div className="mx-auto max-w-sm">
      <h1 className="mb-4 text-xl font-semibold">VouchCard</h1>
      <Notice text={notice} />
      <Card>
        <Button disabled={busy} onClick={enter}>Sign in with passkey</Button>
      </Card>
      <Card>
        <form onSubmit={add}>
          <h2 className="mb-3 font-semibold">First time on this device</h2>
          <Field label="Registration code" hint="Printed by the passkey:code command.">
            <input className={input} value={code} onChange={(e) => setCode(e.target.value)} required autoComplete="off" />
          </Field>
          <Field label="Name this passkey">
            <input className={input} value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} />
          </Field>
          <Button type="submit" quiet disabled={busy}>Register passkey</Button>
        </form>
      </Card>
    </div>
  );
}
