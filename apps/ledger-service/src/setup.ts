import { agentIdentities, organizations, principalKeys } from '@vouchcard/db';
import type { Ctx } from './types';

export async function createOrganization(ctx: Ctx, input: { name: string }): Promise<string> {
  const [row] = await ctx.db.insert(organizations).values({ name: input.name }).returning({ id: organizations.id });
  return row!.id;
}

export async function addPrincipalKey(ctx: Ctx, input: { orgId: string; principalId: string; publicKeyPem: string }): Promise<void> {
  await ctx.db.insert(principalKeys)
    .values({ orgId: input.orgId, principalId: input.principalId, publicKey: input.publicKeyPem });
}

export async function registerAgent(
  ctx: Ctx,
  input: { orgId: string; did: string; name: string; publicKeyPem?: string },
): Promise<string> {
  const { publicKeyPem, ...agent } = input;
  const [row] = await ctx.db.insert(agentIdentities).values({ ...agent, publicKey: publicKeyPem })
    .returning({ id: agentIdentities.id });
  return row!.id;
}
