import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteRegistry } from '../openapi.js';
import {
  adminResult, auditEntry, auditQuery, createMarketSchema, queueQuery, queuedWithdrawal, depositResponse, feesResponse, historyItem, historyQuery, idParams, moveFundsSchema,
  symbolParams, updateMarketSchema, withdrawResponse,
} from '../schemas/wallet.js';
import { paged } from '../schemas/trading.js';
import type { AdminService } from '../services/admin-service.js';
import type { WalletService } from '../services/wallet-service.js';

export interface WalletRouteDeps { registry: RouteRegistry; wallet: WalletService; admin: AdminService; }

const user = (request: FastifyRequest): string => request.user.sub;

export function walletRoutes(app: FastifyInstance, { registry, wallet, admin }: WalletRouteDeps): void {
  const send = (reply: FastifyReply, result: { status: number; body: unknown }): FastifyReply => reply.code(result.status).send(result.body);

  registry.define(app, {
    method: 'post', path: '/api/v1/wallet/deposit', summary: 'Simulated deposit', tags: ['wallet'], auth: 'jwt', body: moveFundsSchema,
    responses: {
      201: { description: 'Credited; returns the new balance', schema: depositResponse },
      202: { description: 'Engine is slow; the deposit is queued and will be applied', schema: depositResponse },
    },
  }, async (request, reply) => send(reply, await wallet.deposit(user(request), moveFundsSchema.parse(request.body))));

  registry.define(app, {
    method: 'post', path: '/api/v1/wallet/withdraw', summary: 'Withdrawal request', tags: ['wallet'], auth: 'jwt', body: moveFundsSchema,
    responses: {
      201: { description: 'Funds locked, awaiting admin approval', schema: withdrawResponse },
      202: { description: 'Engine is slow; the request is queued', schema: withdrawResponse },
    },
  }, async (request, reply) => send(reply, await wallet.withdraw(user(request), moveFundsSchema.parse(request.body))));

  registry.define(app, {
    method: 'get', path: '/api/v1/wallet/history', summary: 'Deposits and withdrawals', tags: ['wallet'], auth: 'jwt', query: historyQuery,
    responses: { 200: { description: 'A page, newest first', schema: paged(historyItem, 'items') } },
  }, async (request) => {
    const query = historyQuery.parse(request.query);
    return wallet.history(user(request), query.cursor, query.limit);
  });

  const result = z.object({}).passthrough().and(adminResult);
  registry.define(app, {
    method: 'post', path: '/api/v1/admin/markets', summary: 'Create a market', tags: ['admin'], auth: 'admin', body: createMarketSchema,
    responses: { 201: { description: 'Created and sent to the engine', schema: result }, 409: { description: 'Market already exists' } },
  }, async (request, reply) => reply.code(201).send(await admin.createMarket(user(request), createMarketSchema.parse(request.body))));

  registry.define(app, {
    method: 'patch', path: '/api/v1/admin/markets', summary: 'Update market settings and fees', tags: ['admin'], auth: 'admin', body: updateMarketSchema,
    responses: { 200: { description: 'Updated and sent to the engine', schema: result }, 404: { description: 'No such market' } },
  }, async (request) => admin.updateMarket(user(request), updateMarketSchema.parse(request.body)));

  for (const [action, status, summary] of [['halt', 'HALTED', 'Halt a market'], ['resume', 'ACTIVE', 'Resume a market']] as const) {
    registry.define(app, {
      method: 'post', path: `/api/v1/admin/markets/:symbol/${action}`, summary, tags: ['admin'], auth: 'admin', params: symbolParams,
      responses: { 200: { description: 'Done', schema: result }, 404: { description: 'No such market' } },
    }, async (request) => admin.setMarketStatus(user(request), symbolParams.parse(request.params).symbol, status));
  }

  for (const [action, summary] of [['approve', 'Approve a withdrawal'], ['reject', 'Reject a withdrawal']] as const) {
    registry.define(app, {
      method: 'post', path: `/api/v1/admin/withdrawals/:id/${action}`, summary, tags: ['admin'], auth: 'admin', params: idParams,
      responses: { 200: { description: 'Done', schema: result }, 404: { description: 'No such withdrawal' }, 409: { description: 'Not pending' } },
    }, async (request) => admin.decideWithdrawal(user(request), idParams.parse(request.params).id, action));
  }

  registry.define(app, {
    method: 'get', path: '/api/v1/admin/withdrawals', summary: 'Withdrawal queue', tags: ['admin'], auth: 'admin', query: queueQuery,
    responses: { 200: { description: 'Withdrawals in a state (pending by default), oldest first', schema: z.object({ withdrawals: z.array(queuedWithdrawal) }) } },
  }, async (request) => {
    const { status, limit } = queueQuery.parse(request.query);
    return { withdrawals: await admin.withdrawals(status, limit) };
  });

  registry.define(app, {
    method: 'get', path: '/api/v1/admin/audit', summary: 'Recent audit log', tags: ['admin'], auth: 'admin', query: auditQuery,
    responses: { 200: { description: 'Newest first', schema: z.object({ entries: z.array(auditEntry) }) } },
  }, async (request) => ({ entries: await admin.recentAudit(auditQuery.parse(request.query).limit) }));

  registry.define(app, {
    method: 'get', path: '/api/v1/admin/fees', summary: 'Fee account totals', tags: ['admin'], auth: 'admin',
    responses: { 200: { description: 'Collected fees per asset', schema: feesResponse } },
  }, async () => ({ fees: await admin.fees() }));
}
