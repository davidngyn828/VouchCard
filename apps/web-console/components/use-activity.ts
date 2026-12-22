'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import type { ActivityItem } from '../lib/words';

type Activity = { items: ActivityItem[]; times: { median: number | null; p99: number | null; count: number } };

/** The activity stream. `lost` while it is down, so that an old list is never passed off as the present. */
export function useActivity() {
  const router = useRouter();
  const [data, setData] = useState<Activity>();
  const [lost, setLost] = useState(false);

  useEffect(() => {
    let source: EventSource;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const open = () => {
      source = new EventSource('/api/v1/activity/stream');
      source.onopen = () => setLost(false);
      source.onmessage = (message) => {
        setData(JSON.parse(message.data) as Activity);
        setLost(false);
      };
      source.onerror = () => {
        if (over) return;
        setLost(true);
        // The stream cannot say why it ended: ask.
        api('/v1/me').catch((error) => {
          if (error instanceof ApiError && error.status === 401) router.replace('/sign-in');
        });
        // The browser retries by itself, except after an answer that was not a stream.
        if (source.readyState === EventSource.CLOSED) {
          clearTimeout(timer);
          timer = setTimeout(open, 3000);
        }
      };
    };
    open();
    return () => {
      over = true;
      clearTimeout(timer);
      source.close();
    };
  }, [router]);

  return { ...data, lost };
}
