import { randomUUID } from 'node:crypto';
import type { Mandate } from '../src/index';

export function makeMandate(overrides: Partial<Mandate> = {}): Mandate {
  return {
    version: 1,
    mandate_id: randomUUID(),
    principal_id: randomUUID(),
    agent_did: 'did:example:agent-1',
    max_per_tx: '500000000',
    daily_limit: '1000000000',
    monthly_cap: '5000000000',
    blocked_mccs: ['7995'],
    allowed_currencies: ['USD'],
    expires_at: '2027-12-31T00:00:00Z',
    semantic_objective: 'Book economy flights',
    escalation: {},
    ...overrides,
  };
}
