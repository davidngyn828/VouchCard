import type { Db } from '@vouchcard/db';
import * as balances from './balances';
import * as creditLine from './credit-line';
import { agentMandates } from './mandate-reads';
import { assertIds } from './ids';
import { registerMandate, revokeMandate } from './mandates';
import * as settlement from './settlement';
import * as setup from './setup';
import * as spending from './spending';
import { findOperation } from './operations';
import type { Ctx } from './types';

export * from './errors';
export { effect } from './core';
export type { AgentMandates } from './mandate-reads';
export type { SpendOp } from './spending';
export type { Balances, Micros, OpBase, OpResult } from './types';

type Bound<M> = { [K in keyof M]: M[K] extends (ctx: Ctx, ...args: infer A) => infer R ? (...args: A) => R : never };

function bind<M extends Record<string, (ctx: Ctx, ...args: never[]) => unknown>>(ctx: Ctx, module: M): Bound<M> {
  return Object.fromEntries(
    Object.entries(module).map(([name, fn]) => [
      name,
      async (...args: never[]) => {
        assertIds(args[0]);
        return fn(ctx, ...args);
      },
    ]),
  ) as Bound<M>;
}

export function createLedger(opts: { db: Db; now?: () => Date }) {
  const ctx: Ctx = { db: opts.db, now: opts.now ?? (() => new Date()) };
  return {
    ...bind(ctx, setup),
    ...bind(ctx, creditLine),
    ...bind(ctx, balances),
    ...bind(ctx, spending),
    ...bind(ctx, settlement),
    ...bind(ctx, { registerMandate, revokeMandate, findOperation, agentMandates }),
  };
}

export type Ledger = ReturnType<typeof createLedger>;
