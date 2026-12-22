'use client';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { ApiError } from '../lib/api';

/** One change at a time, with what happened in words. */
export function useAction() {
  const router = useRouter();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  async function run(work: () => Promise<string>, explain: (error: ApiError) => string = (error) => error.message) {
    // A ref, because a second click can arrive before the buttons are redrawn as disabled.
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setNotice('');
    try {
      setNotice(await work());
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) router.replace('/sign-in');
      else setNotice(error instanceof ApiError ? explain(error) : 'That did not work. Reload to see where things stand.');
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return { busy, notice, run };
}

export const NOT_SENT = 'Nothing was sent.';
