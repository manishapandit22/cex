import { createHmac, timingSafeEqual } from 'node:crypto';

export interface AccessClaims { sub: string; role: string; exp: number | null; }

const decode = (part: string): unknown => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/**
 * Verifies an HS256 access token signed with JWT_ACCESS_SECRET, the way the gateway's @fastify/jwt signs it.
 * Only HS256 is accepted (never `none`, never an algorithm the token chooses), and an expired token is refused.
 * Returns null for anything wrong; the caller does not need to know why.
 */
export function verifyAccessToken(token: string, secret: string, nowMs: number = Date.now()): AccessClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  try {
    const head = decode(header) as { alg?: unknown };
    if (head.alg !== 'HS256') return null;
    const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest();
    const given = Buffer.from(signature, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const claims = decode(payload) as { sub?: unknown; role?: unknown; exp?: unknown };
    if (typeof claims.sub !== 'string' || claims.sub.length === 0) return null;
    const exp = typeof claims.exp === 'number' ? claims.exp : null;
    if (exp !== null && nowMs / 1000 >= exp) return null;
    return { sub: claims.sub, role: typeof claims.role === 'string' ? claims.role : 'USER', exp };
  } catch {
    return null;
  }
}
