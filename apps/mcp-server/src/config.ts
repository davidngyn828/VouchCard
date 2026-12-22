import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';

export type Config = {
  orgId: string;
  agentDid: string;
  agentKeyPem: string;
  gatekeeperUrl: string;
  paymentUrl: string;
  proxyUrl: string;
  /** `host:port` pairs that may be paid without https although they are local. */
  localHosts: string[];
};

/** The key is read once, at startup. Errors name the file, never what is in it. */
function readKey(path: string): string {
  try {
    const pem = readFileSync(path, 'utf8');
    if (createPrivateKey(pem).asymmetricKeyType === 'ed25519') return pem;
  } catch {
    /* reported below, without the library's message */
  }
  throw new Error(`${path} is not a readable Ed25519 private key`);
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  return {
    orgId: required('VOUCHCARD_ORG_ID'),
    agentDid: required('VOUCHCARD_AGENT_DID'),
    agentKeyPem: readKey(required('VOUCHCARD_AGENT_KEY_FILE')),
    gatekeeperUrl: env.VOUCHCARD_GATEKEEPER_URL || 'http://127.0.0.1:4001',
    paymentUrl: env.VOUCHCARD_PAYMENT_URL || 'http://127.0.0.1:4004',
    proxyUrl: env.VOUCHCARD_PROXY_URL || 'http://127.0.0.1:4007',
    localHosts: (env.VOUCHCARD_LOCAL_HOSTS ?? '').split(',').map((host) => host.trim()).filter(Boolean),
  };
}
