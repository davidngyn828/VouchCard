export type Config = {
  shops: string[];
  processors: string[];
  issuerUrl: string;
  revealSecret: string;
  databaseUrl: string;
  redisUrl: string;
};

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Web origins only, so that what is listed is exactly what is matched. `http` only for this machine. */
function origins(name: string, value: string | undefined): string[] {
  return (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const url = URL.parse(entry);
    const secure = url?.protocol === 'https:' || (url?.protocol === 'http:' && LOCAL.has(url.hostname));
    if (!url || !secure || url.href !== `${url.origin}/`) {
      throw new Error(`${name}: "${entry}" is not an origin such as https://shop.example`);
    }
    return url.origin;
  });
}

/** Whether a DEBUG setting could switch on one of the browser library's logs, wildcards included. */
const namesBrowserLog = (debug: string) => debug.split(/[\s,]+/).filter((entry) => !entry.startsWith('-')).some((entry) => {
  const [prefix = '', ...wildcard] = entry.split('*');
  return prefix.startsWith('pw:') || (wildcard.length > 0 && 'pw:'.startsWith(prefix));
});

export function loadConfig(env: Record<string, string | undefined>): Config {
  // Playwright's own logging prints the values it types, the card number among them.
  if (env.PWDEBUG || env.DEBUG_FILE || namesBrowserLog(env.DEBUG ?? '')) {
    throw new Error('unset DEBUG, DEBUG_FILE and PWDEBUG: the browser library would print card numbers');
  }
  if (env.PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK) {
    throw new Error('unset PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK: the browser library would let pages around the gate');
  }
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  return {
    shops: origins('PROXY_SHOPS', env.PROXY_SHOPS),
    processors: origins('PROXY_PROCESSORS', env.PROXY_PROCESSORS),
    issuerUrl: env.CARD_ISSUER_URL || 'http://127.0.0.1:4008',
    revealSecret: required('CARD_REVEAL_SECRET'),
    // A user that can only read: see the proxy_role migration.
    databaseUrl: required('PROXY_DATABASE_URL'),
    redisUrl: required('REDIS_URL'),
  };
}
