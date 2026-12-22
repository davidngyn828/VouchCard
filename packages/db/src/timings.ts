import type { Db } from './client';
import { decisionTimings } from './schema';

export type Timing = Omit<typeof decisionTimings.$inferInsert, 'id' | 'createdAt'>;
/** `timing` is given the recorder's own database, so that looking something up cannot slow the caller. */
export type Recorder = (timing: (db: Db) => Promise<Timing | undefined>) => void;

/**
 * Writes timings without ever being waited for. At most `slots` are in hand at once and the rest are
 * dropped: a timing is worth less than a connection, and `db` should be a pool of its own.
 */
export function timingRecorder(db: Db, slots = 2): Recorder {
  let busy = 0;
  return (timing) => {
    if (busy >= slots) return;
    busy++;
    void (async () => {
      try {
        const row = await timing(db);
        if (row) await db.insert(decisionTimings).values(row).onConflictDoNothing();
      } catch (error) {
        console.error('recording a timing failed:', error instanceof Error ? error.name : typeof error);
      } finally {
        busy--;
      }
    })();
  };
}
