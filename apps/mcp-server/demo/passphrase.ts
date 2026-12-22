import type { ReadStream } from 'node:tty';

/**
 * Typed at a terminal and not shown. There is deliberately no flag or variable for it: a passphrase an
 * agent's shell can supply protects nothing.
 */
export async function askPassphrase(prompt: string, input: ReadStream = process.stdin): Promise<string> {
  if (!input.isTTY) throw new Error('the passphrase must be typed at a terminal');
  process.stderr.write(prompt);
  input.setRawMode(true);
  input.setEncoding('utf8');
  input.resume();
  return new Promise((resolve, reject) => {
    let typed = '';
    const done = (finish: () => void) => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stderr.write('\n');
      finish();
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return done(() => resolve(typed));
        if (char === '\u0003') return done(() => reject(new Error('cancelled')));
        typed = char === '\u007f' ? typed.slice(0, -1) : typed + char;
      }
    };
    input.on('data', onData);
  });
}
