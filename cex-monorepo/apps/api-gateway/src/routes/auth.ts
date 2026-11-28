import type { FastifyInstance, FastifyReply } from 'fastify';
import { AppError } from '../errors/app-error.js';
import { signInSchema, signUpSchema } from '../schemas/auth.js';
import { requireAuth } from '../middleware/auth.js';
import { AuthService, parseDurationMs } from '../services/auth-service.js';

const REFRESH_COOKIE = 'refreshToken';
const CSRF_COOKIE = 'csrfToken';

function setSessionCookies(app: FastifyInstance, reply: FastifyReply, refreshToken: string, csrfToken: string): void {
  const secure = app.gatewayConfig.NODE_ENV === 'production';
  const maxAge = Math.floor(parseDurationMs(app.gatewayConfig.REFRESH_TOKEN_TTL) / 1000);
  reply.setCookie(REFRESH_COOKIE, refreshToken, { httpOnly: true, secure, sameSite: 'strict', path: '/api/v1/auth', maxAge });
  // Path '/' so the web app can read it: document.cookie only shows cookies whose path covers the current page.
  // It is a double-submit token, not a secret; the refresh cookie next to it stays limited to the auth routes.
  reply.setCookie(CSRF_COOKIE, csrfToken, { httpOnly: false, secure, sameSite: 'strict', path: '/', maxAge });
}

function assertCsrf(cookie: string | undefined, header: string | undefined): void {
  if (!cookie || !header || cookie !== header) throw new AppError('CSRF_INVALID', 401, 'Authentication required.');
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const service = new AuthService(app.prisma, parseDurationMs(app.gatewayConfig.REFRESH_TOKEN_TTL));

  app.post('/signup', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = signUpSchema.parse(request.body);
    const user = await service.signUp(input);
    return reply.code(201).send({ user });
  });

  app.post('/signin', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = signInSchema.parse(request.body);
    const attempts = await app.redis.incr(`rl:auth:email:${input.email}`);
    if (attempts === 1) await app.redis.expire(`rl:auth:email:${input.email}`, 60 * 60);
    if (attempts > 10) throw new AppError('RATE_LIMITED', 429, 'Too many authentication attempts.');
    let session: Awaited<ReturnType<AuthService['signIn']>>;
    try {
      session = await service.signIn(input);
    } catch (error) {
      if (error instanceof AppError && error.code === 'INVALID_CREDENTIALS' && attempts === 5) {
        await service.recordSignInFailure(input.email);
      }
      throw error;
    }
    await app.redis.del(`rl:auth:email:${input.email}`);
    setSessionCookies(app, reply, session.refreshToken, session.csrfToken);
    const accessToken = await reply.jwtSign({ sub: session.userId, role: session.role }, { expiresIn: app.gatewayConfig.ACCESS_TOKEN_TTL });
    return { accessToken };
  });

  app.post('/refresh', async (request, reply) => {
    assertCsrf(request.cookies[CSRF_COOKIE], request.headers['x-csrf-token'] as string | undefined);
    const refreshToken = request.cookies[REFRESH_COOKIE];
    if (!refreshToken) throw new AppError('INVALID_REFRESH_TOKEN', 401, 'Authentication required.');
    const session = await service.rotate(refreshToken);
    setSessionCookies(app, reply, session.refreshToken, session.csrfToken);
    const accessToken = await reply.jwtSign({ sub: session.userId, role: session.role }, { expiresIn: app.gatewayConfig.ACCESS_TOKEN_TTL });
    return { accessToken };
  });

  app.post('/signout', async (request, reply) => {
    assertCsrf(request.cookies[CSRF_COOKIE], request.headers['x-csrf-token'] as string | undefined);
    const refreshToken = request.cookies[REFRESH_COOKIE];
    if (refreshToken) await service.signOut(refreshToken);
    reply.clearCookie(REFRESH_COOKIE, { path: '/api/v1/auth' });
    reply.clearCookie(CSRF_COOKIE, { path: '/' });
    return reply.code(204).send();
  });

  app.get('/me', { preHandler: requireAuth }, async (request) => ({ user: await service.getProfile(request.user.sub) }));

  app.post('/signout-all', { preHandler: requireAuth }, async (request, reply) => {
    await service.signOutAll(request.user.sub);
    reply.clearCookie(REFRESH_COOKIE, { path: '/api/v1/auth' });
    reply.clearCookie(CSRF_COOKIE, { path: '/' });
    return reply.code(204).send();
  });
}
