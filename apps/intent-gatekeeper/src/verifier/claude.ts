import type Anthropic from '@anthropic-ai/sdk';
import { buildPrompt } from './prompt';
import { verdictSchema, type Verifier } from './types';

const DEFAULT_MODEL = 'claude-opus-5-6';

const VERDICT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['MATCH', 'MISMATCH', 'UNSURE'] },
    flags: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string' },
  },
  required: ['verdict', 'flags', 'reason'],
  additionalProperties: false,
};

export function claudeVerifier(client: Pick<Anthropic, 'beta'>, model: string = DEFAULT_MODEL): Verifier {
  return {
    async verify(input, signal) {
      const { system, user } = buildPrompt(input);
      // No tools: the only thing read back is the structured verdict.
      const response = await client.beta.messages.create(
        {
          model,
          max_tokens: 4000,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          output_config: { effort: 'low', format: { type: 'json_schema', schema: VERDICT_JSON_SCHEMA } },
          system,
          messages: [{ role: 'user', content: user }],
        },
        { signal, maxRetries: 0 },
      );
      if (response.stop_reason !== 'end_turn') throw new Error(`no usable verdict: ${response.stop_reason}`);
      const text = response.content.find((block) => block.type === 'text');
      if (!text) throw new Error('no usable verdict: empty reply');
      return verdictSchema.parse(JSON.parse(text.text));
    },
  };
}
