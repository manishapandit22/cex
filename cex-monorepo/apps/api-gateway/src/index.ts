import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { Redis } from 'ioredis';
import { ZodError } from 'zod';
import { loadConfig, type Config } from '@cex/config';
import { prisma, type PrismaClient } from '@cex/db';
import { createLogger } from '@cex/logger';
import { Registry, registerProcessMetrics, serveMetrics } from '@cex/metrics';
import { AppError } from './errors/app-error.js';
import { requireRole } from './middleware/auth.js';
import { RouteRegistry } from './openapi.js';
import { authRoutes } from './routes/auth.js';
import { documentAuthRoutes } from './routes/docs.js';
import { marketRoutes } from './routes/market.js';
import { tradingRoutes } from './routes/trading.js';
import { walletRoutes } from './routes/wallet.js';
import { AdminService } from './services/admin-service.js';
import { EngineClient } from './services/engine-client.js';
import { MarketConfigCache } from './services/market-config-cache.js';
import { syncMarketsToEngine } from './services/market-sync.js';
import { OrderService, type EngineSender } from './services/order-service.js';
import { PrismaTradingRepo, type TradingRepo } from './services/trading-repo.js';
import { PrismaWalletRepo, type WalletRepo } from './services/wallet-repo.js';
import { WalletService } from './services/wallet-service.js';
import { withinLimit } from './util/rate-limit.js';

declare module 'fastify' {
  interface FastifyInstance {
    gatewayConfig: Config;
    prisma: PrismaClient;
    redis: Redis;
    /** Request counts and latency, for the metrics endpoint. */
    metricsRegistry: Registry;
    /** Present when the trading routes are enabled. Call refresh() after changing a market. */
    marketConfig: MarketConfigCache;
  }
}

/** Minimal logger surface the gateway uses (pino satisfies it). */
export interface GatewayLogger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
}

export interface GatewayDependencies {
  prisma?: PrismaClient;
  redis?: Redis;
  /** Sends commands to the engine. The trading routes exist only when this is given. */
  engine?: EngineSender;
  repo?: TradingRepo;
  walletRepo?: WalletRepo;
  logger?: GatewayLogger;
}

/** Section 6.1 defaults: 100 requests per second per IP, 20 order requests per second per user (RATE_LIMIT_* override them). */
const DEFAULT_REQUESTS_PER_SECOND_PER_IP = 100;
const DEFAULT_ORDERS_PER_SECOND_PER_USER = 20;
const SLOW_REQUEST_MS = 200;

export async function buildApp(config: Config = loadConfig(), dependencies: GatewayDependencies = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false, bodyLimit: 64 * 1024, genReqId: () => randomUUID(),
    // Behind Nginx every connection comes from Nginx; this makes request.ip the client's address, which the per-IP
    // rate limit depends on. Off unless TRUST_PROXY=true (see .env.example).
    trustProxy: config.TRUST_PROXY === true,
    // Errors the router raises before any route runs (a path parameter that is too long, a URL that cannot be decoded).
    frameworkErrors: (_error, _request, reply) => { void (reply as unknown as FastifyReply).code(400).send({ error: { code: 'BAD_REQUEST', message: 'The request could not be understood.', details: {} } }); },
  });
  const redis = dependencies.redis ?? new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1 });
  app.decorate('gatewayConfig', config);
  app.decorate('prisma', dependencies.prisma ?? prisma);
  app.decorate('redis', redis);

  await app.register(cors, { origin: config.CORS_ORIGINS.split(',').map((origin) => origin.trim()), credentials: true });
  await app.register(helmet);
  await app.register(cookie);
  await app.register(jwt, { secret: config.JWT_ACCESS_SECRET });
  await app.register(rateLimit, { global: false, redis, keyGenerator: (request) => request.ip });

  const logger = dependencies.logger ?? (() => { const l = createLogger('api-gateway'); l.level = config.LOG_LEVEL; return l; })();
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    if (request.url === '/api/v1/healthz') return;
    if (!(await withinLimit(redis, 'ip', request.ip, config.RATE_LIMIT_IP_PER_SEC ?? DEFAULT_REQUESTS_PER_SECOND_PER_IP, 1000))) {
      throw new AppError('RATE_LIMITED', 429, 'Too many requests from this address.');
    }
  });
  // Labelled by the route's template ("/api/v1/order/:orderId"), never the raw URL, so ids cannot make endless series.
  const metrics = new Registry();
  const requests = metrics.counter('http_requests_total', 'Requests answered, by method, route and status.');
  const duration = metrics.histogram('http_request_duration_seconds', 'Time to answer a request, by route.');
  const engineWaiting = metrics.gauge('gateway_engine_requests_waiting', 'Requests waiting for the engine to reply.');
  engineWaiting.collect(() => (dependencies.engine as { waiting?: number } | undefined)?.waiting ?? 0);
  app.decorate('metricsRegistry', metrics);
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions?.url ?? 'unmatched';
    requests.inc({ method: request.method, route, status: String(reply.statusCode) });
    duration.observe(reply.elapsedTime / 1000, { route });
  });
  app.addHook('onResponse', async (request, reply) => {
    const fields = { requestId: request.id, method: request.method, url: request.url.split('?')[0] ?? request.url, statusCode: reply.statusCode, ms: Math.round(reply.elapsedTime) };
    if (reply.elapsedTime > SLOW_REQUEST_MS) logger.warn(fields, 'Slow request');
    else logger.info(fields, 'Request');
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request.', details: error.flatten() } });
    if (error instanceof AppError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, details: error.details } });
    if (typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 429) {
      return reply.code(429).send({ error: { code: 'RATE_LIMITED', message: 'Too many authentication attempts.', details: {} } });
    }
    // Errors Fastify raises for a bad request (invalid JSON, a body that is too large, an unsupported content type)
    // carry their own 4xx status. They are the client's mistake, so they must not be reported as a server failure.
    const clientStatus = typeof error === 'object' && error !== null && 'statusCode' in error ? Number(error.statusCode) : 0;
    if (clientStatus >= 400 && clientStatus < 500) {
      const known: Record<number, [string, string]> = {
        400: ['BAD_REQUEST', 'The request could not be understood.'],
        404: ['NOT_FOUND', 'Not found.'],
        413: ['PAYLOAD_TOO_LARGE', 'The request body is too large.'],
        415: ['UNSUPPORTED_MEDIA_TYPE', 'Send the request as application/json.'],
      };
      const [code, message] = known[clientStatus] ?? ['CLIENT_ERROR', 'The request was refused.'];
      return reply.code(clientStatus).send({ error: { code, message, details: {} } });
    }
    request.log.error({ err: error, requestId: request.id }, 'Unhandled request error');
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', details: {} } });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found.', details: {} } }));

  app.get('/api/v1/healthz', async () => {
    await app.prisma.$queryRawUnsafe('SELECT 1');
    await app.redis.ping();
    return { status: 'ok' };
  });
  await app.register(authRoutes, { prefix: '/api/v1/auth' });

  const registry = new RouteRegistry();
  documentAuthRoutes(registry);
  if (dependencies.engine) {
    const repo = dependencies.repo ?? new PrismaTradingRepo(app.prisma);
    const markets = new MarketConfigCache(repo, redis);
    await markets.load();
    markets.startAutoRefresh(60_000, (error) => logger.warn({ err: String(error) }, 'Market config refresh failed'));
    app.addHook('onClose', async () => markets.stop());
    app.decorate('marketConfig', markets);
    const orders = new OrderService({ engine: dependencies.engine, repo, markets, redis, ordersPerSecond: config.RATE_LIMIT_ORDERS_PER_SEC ?? DEFAULT_ORDERS_PER_SECOND_PER_USER });
    tradingRoutes(app, { registry, orders, repo, markets });
    marketRoutes(app, { registry, repo, markets, redis });
    const walletRepo = dependencies.walletRepo ?? new PrismaWalletRepo(app.prisma);
    const wallet = new WalletService({ engine: dependencies.engine, repo: walletRepo, redis, depositMax: BigInt(config.DEV_DEPOSIT_MAX) });
    const admin = new AdminService({ engine: dependencies.engine, repo: walletRepo, markets });
    walletRoutes(app, { registry, wallet, admin });
  }
  if (process.env.NODE_ENV !== 'production') app.get('/docs', async () => registry.document());
  app.get('/api/v1/admin/test', { preHandler: requireRole('ADMIN') }, async () => ({ ok: true }));

  app.addHook('onClose', async () => {
    if (!dependencies.redis) await redis.quit();
  });
  return app;
}

if (process.env.NODE_ENV !== 'test') {
  const config = loadConfig();
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1 });
  // XREAD BLOCK holds its connection, so replies are read on their own.
  const replyConnection = new Redis(config.REDIS_URL);
  const engine = new EngineClient(redis, replyConnection, { maxQueueLen: config.MAX_QUEUE_LEN });
  await engine.start();
  const app = await buildApp(config, { redis, engine });
  // The engine only knows markets it was told about. Tell it the ones Postgres holds (seeded, or made while it was down).
  const sync = await syncMarketsToEngine(engine, app.marketConfig);
  console.log(JSON.stringify({ msg: 'Markets sent to the engine', sent: sync.sent, failed: sync.failed }));
  const stop = async (): Promise<void> => {
    await app.close();
    await engine.stop();
    replyConnection.disconnect();
    await redis.quit();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  await app.listen({ host: '0.0.0.0', port: config.API_PORT });
  // Metrics on their own port, which is never published outside the private network.
  registerProcessMetrics(app.metricsRegistry);
  await serveMetrics(app.metricsRegistry, Number(process.env.METRICS_PORT ?? 9100));
}
