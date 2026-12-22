import { passkeyProofSchema } from '@vouchcard/mandate-dsl';
import { z } from 'zod';

export const decisionSchema = z.strictObject({ decision: z.enum(['APPROVE', 'REJECT']), passkey: passkeyProofSchema });
