import { fileURLToPath } from 'node:url';
import { createDb } from '@vouchcard/db';
import { createLedger } from '@vouchcard/ledger-service';
import { simulatedChain } from '@vouchcard/rail-adapters';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createActivities } from './activities';
import { heartbeating } from './heartbeat';
import { ensureSchedule, TASK_QUEUE } from './schedule';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const address = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233';

const { db } = createDb(url);
await ensureSchedule(new Client({ connection: await Connection.connect({ address }) }));

const worker = await Worker.create({
  connection: await NativeConnection.connect({ address }),
  taskQueue: TASK_QUEUE,
  workflowsPath: fileURLToPath(new URL('./workflows.ts', import.meta.url)),
  // The only chain there is so far is the simulated one.
  activities: heartbeating(createActivities({ db, ledger: createLedger({ db }), chain: simulatedChain(db) })),
});
// Said once it can take work: `pnpm start` waits for this.
console.log('worker ready');
await worker.run();
