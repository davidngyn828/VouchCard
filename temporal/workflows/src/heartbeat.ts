import { Context } from '@temporalio/activity';

/**
 * Say "still working" while an activity runs. A worker that dies stops saying it, and Temporal gives the
 * job to another within the workflow's heartbeat timeout rather than after its whole time limit.
 */
export function heartbeating<T extends Record<string, () => Promise<unknown>>>(activities: T, everyMs = 5_000): T {
  return Object.fromEntries(Object.entries(activities).map(([name, run]) => [name, async () => {
    const timer = setInterval(() => Context.current().heartbeat(), everyMs);
    try {
      return await run();
    } finally {
      clearInterval(timer);
    }
  }])) as T;
}
