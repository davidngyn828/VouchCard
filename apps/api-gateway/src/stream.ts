import type { ServerResponse } from 'node:http';
import { safeError } from '@vouchcard/unlock-store';
import { activity, activityVersion, cardTimes } from './activity';
import type { GatewayDeps, Request } from './context';
import { scrub } from './scrub';
import { requireSession, type Session } from './session';

/** Often enough that nothing between here and the browser takes a quiet stream for a dead one. */
const HEARTBEAT_MS = 10_000;

export const snapshot = async (deps: GatewayDeps, session: Session) => {
  const items = await activity(deps, session);
  return { items, times: await cardTimes(deps, session) };
};

/** Open pages of one passkey's sessions. Each reads the database every second. */
export const MAX_STREAMS = 5;

/** The streams now open, each with the passkey whose session opened it. */
export type Streams = Map<() => void, string>;

/** Activity as server-sent events: sent when it changes, until the session or the gateway ends. */
export function stream(
  deps: GatewayDeps, request: Request, response: ServerResponse, open: Streams, credentialId: string,
): void {
  const every = deps.streamEveryMs ?? 1000;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let sent = '';
  let quiet = 0;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    open.delete(stop);
    response.end();
  };
  const write = (text: string) => {
    if (stopped) return;
    quiet = 0;
    response.write(text);
  };
  const tick = async () => {
    try {
      // Every time: a session that has ended must be told nothing more.
      const session = await requireSession(deps, request);
      const version = await activityVersion(deps, session);
      if (version !== sent) {
        const data = scrub(JSON.stringify(await snapshot(deps, session)));
        // Reading takes a while: the session may have ended meanwhile.
        await requireSession(deps, request);
        write(`data: ${data}\n\n`);
        sent = version;
      } else if ((quiet += every) >= HEARTBEAT_MS) write(':\n\n');
    } catch (error) {
      console.error('activity stream ended:', safeError(error));
      stop();
    }
    if (!stopped) timer = setTimeout(tick, every);
  };

  open.set(stop, credentialId);
  response.on('close', stop);
  // no-transform, or a proxy that compresses would hold events back until it had enough to send.
  // And the connection ends with the stream, or a stream ended at shutdown would leave it open for a minute.
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'close' });
  void tick();
}
