import { z } from 'zod';
import { parseMicros } from './money';

// No transforms or defaults: the signed bytes must equal the document.
const amount = z.string().refine((s) => {
  try {
    parseMicros(s);
    return true;
  } catch {
    return false;
  }
}, 'must be a whole number of micro-dollars');

const mcc = z.string().regex(/^\d{4}$/);

export const mandateSchema = z.strictObject({
  version: z.literal(1),
  mandate_id: z.uuid(),
  principal_id: z.uuid(),
  agent_did: z.string().startsWith('did:'),
  supersedes: z.uuid().optional(),
  max_per_tx: amount,
  daily_limit: amount,
  monthly_cap: amount,
  allowed_mccs: z.array(mcc).optional(),
  blocked_mccs: z.array(mcc),
  allowed_currencies: z.tuple([z.literal('USD')]),
  allow_micro: z.boolean().optional(),
  /** Seller addresses, lowercase, that never count as first-time for micro-payments. Blocks nobody. */
  allowed_payees: z.array(z.string().regex(/^0x[0-9a-f]{40}$/)).optional(),
  expires_at: z.iso.datetime(),
  semantic_objective: z.string().min(1),
  escalation: z.strictObject({
    amount_over: amount.optional(),
    first_time_merchant: z.boolean().optional(),
  }),
});

export type Mandate = z.infer<typeof mandateSchema>;

const base64url = z.string().min(1).max(4096).regex(/^[A-Za-z0-9_-]+$/);

/** What a passkey returns for one signature. */
export const passkeyProofSchema = z.strictObject({
  credentialId: base64url,
  authenticatorData: base64url,
  clientDataJSON: base64url,
  signature: base64url,
});

export type PasskeyProof = z.infer<typeof passkeyProofSchema>;

/** Signed with the principal's Ed25519 key, or with one of their passkeys. */
export const signedMandateSchema = z.union([
  z.strictObject({ mandate: mandateSchema, signature: z.base64() }),
  z.strictObject({ mandate: mandateSchema, passkey: passkeyProofSchema }),
]);

export type SignedMandate = z.infer<typeof signedMandateSchema>;

/** Gambling, cash and quasi-cash. Applies only when a signed mandate includes it. */
export const SUGGESTED_BLOCKED_MCCS = ['7995', '6010', '6011', '6051', '4829'];
