'use client';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';

/**
 * A gateway read. `data` is what was last loaded; `failed` says it could not be refreshed, so an old or
 * empty list is never passed off as the truth. An ended session goes back to sign-in.
 */
export function useLoad<T>(path: string, everyMs?: number) {
  const router = useRouter();
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api<T>(path));
      setFailed(false);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) router.replace('/sign-in');
      else setFailed(true);
    }
  }, [path, router]);

  useEffect(() => {
    void load();
    if (!everyMs) return;
    const timer = setInterval(() => void load(), everyMs);
    return () => clearInterval(timer);
  }, [load, everyMs]);

  return { data, failed, load };
}
