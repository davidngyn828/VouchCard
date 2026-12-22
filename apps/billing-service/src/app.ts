import type { Db } from '@vouchcard/db';
import type { Ledger } from '@vouchcard/ledger-service';
import { verifyWebhook } from '@vouchcard/rail-adapters';
import { authenticate, describeIssues, HttpError, signedJsonApp } from '@vouchcard/request-auth';
import { safeError } from '@vouchcard/unlock-store';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getStatement, listStatements } from './read';
import { receiveRepayment, repaymentSchema } from './repay';

export { receiveRepayment } from './repay';
export { replayRepayments } from './replay';

export type Deps = { db: Db; ledger: Ledger; bankSecret: string; now?: () => Date };

const pageSchema = z.coerce.number().int().min(1).max(100_000).default(1);

export function buildApp(deps: Deps): FastifyInstance {
  const app = signedJsonApp();
  const now = () => deps.now?.() ?? new Date();

  const principal = async (request: FastifyRequest) => {
    const actor = await authenticate(deps, request);
    if (actor.kind !== 'principal') throw new HttpError(401, 'unauthorized');
    return actor;
  };

  app.post('/webhooks/bank/repayments', async (request, reply) => {
    const header = (name: string) => String(request.headers[name] ?? '');
    if (!verifyWebhook(deps.bankSecret, header('x-timestamp'), request.rawBody ?? '', header('x-signature'), now())) {
      throw new HttpError(401, 'unauthorized');
    }
    const parsed = repaymentSchema.safeParse(request.body);
    if (!parsed.success) throw new HttpError(400, describeIssues(parsed.error.issues));
    try {
      return await receiveRepayment(deps, parsed.data);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      // The money has arrived: fail loudly so the bank delivers it again.
      console.error('repayment failed:', safeError(error));
      return reply.status(503).send({ error: 'try again' });
    }
  });

  app.get('/v1/statements', async (request) => listStatements(deps.db, (await principal(request)).orgId, now()));

  app.get<{ Params: { id: string }; Querystring: { page?: string } }>('/v1/statements/:id', async (request) => {
    const { orgId } = await principal(request);
    const page = pageSchema.safeParse(request.query.page);
    if (!page.success) throw new HttpError(400, 'page must be a positive number');
    return getStatement(deps.db, orgId, request.params.id, page.data, now());
  });

  return app;
}
