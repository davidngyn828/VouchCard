import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/**
 * The principal's key under a passphrase. Its own format because a PEM export stretches the passphrase so
 * little that a copied file can be guessed quickly. Here each guess takes 128 MB and noticeable time.
 */
const COST = { N: 2 ** 17, r: 8, p: 1 };
const derive = (passphrase: string, salt: Buffer) => scryptSync(passphrase, salt, 32, { ...COST, maxmem: 256 * 1024 * 1024 });

export function sealKey(pem: string, passphrase: string): string {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derive(passphrase, salt), iv);
  const data = Buffer.concat([cipher.update(pem, 'utf8'), cipher.final()]);
  const text = (bytes: Buffer) => bytes.toString('base64');
  return JSON.stringify({ kdf: 'scrypt', ...COST, salt: text(salt), iv: text(iv), tag: text(cipher.getAuthTag()), data: text(data) });
}

export function openKey(sealed: string, passphrase: string): string {
  const { salt, iv, tag, data } = JSON.parse(sealed);
  const bytes = (text: string) => Buffer.from(text, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', derive(passphrase, bytes(salt)), bytes(iv), { authTagLength: 16 });
  decipher.setAuthTag(bytes(tag));
  try {
    return Buffer.concat([decipher.update(bytes(data)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('wrong passphrase');
  }
}
