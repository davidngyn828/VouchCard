/** `pnpm start`: run it all until Ctrl+C. */
import { fileURLToPath } from 'node:url';
import { start } from './start';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const interrupt = new AbortController();
let running: Awaited<ReturnType<typeof start>> | undefined;
let ending: Promise<void> | undefined;

/** Once: a second Ctrl+C waits for the same clean-up. */
const end = (code: number) => (ending ??= (async () => {
  console.log('\nStopping…');
  await running!.stop().catch((error: Error) => console.error(error.message));
  process.exit(code);
})());

for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(name, () => (running ? void end(0) : interrupt.abort()));
}

try {
  running = await start({ env: process.env, root, say: (line) => console.log(line), signal: interrupt.signal });
  console.log('Press Ctrl+C to stop.');
  void running.failed.then((message) => {
    console.error(`\n${message}`);
    return end(1);
  });
} catch (error) {
  console.error((error as Error).message);
  process.exit(interrupt.signal.aborted ? 0 : 1);
}
