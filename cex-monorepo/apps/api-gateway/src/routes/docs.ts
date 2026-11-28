import { z } from 'zod';
import type { RouteRegistry } from '../openapi.js';
import { signInSchema, signUpSchema } from '../schemas/auth.js';

/**
 * The routes implemented outside the trading module (health and auth), recorded for the OpenAPI document.
 * Their handlers live in index.ts and routes/auth.ts; the shapes below are the ones those handlers accept.
 */
export function documentAuthRoutes(registry: RouteRegistry): void {
  registry.documentOnly({
    method: 'get', path: '/api/v1/healthz', summary: 'Liveness', tags: ['health'], auth: 'public',
    responses: { 200: { description: 'Postgres and Redis answered', schema: z.object({ status: z.literal('ok') }) } },
  });
  registry.documentOnly({
    method: 'post', path: '/api/v1/auth/signup', summary: 'Create account', tags: ['auth'], auth: 'public', body: signUpSchema,
    responses: { 201: { description: 'Account created', schema: z.object({ user: z.object({ id: z.string(), email: z.string() }) }) } },
  });
  registry.documentOnly({
    method: 'post', path: '/api/v1/auth/signin', summary: 'Access token and refresh cookie', tags: ['auth'], auth: 'public', body: signInSchema,
    responses: { 200: { description: 'Signed in; sets the refresh and CSRF cookies', schema: z.object({ accessToken: z.string() }) } },
  });
  registry.documentOnly({
    method: 'post', path: '/api/v1/auth/refresh', summary: 'Rotate the refresh token', tags: ['auth'], auth: 'public',
    responses: { 200: { description: 'New access token; needs the refresh cookie and matching x-csrf-token header', schema: z.object({ accessToken: z.string() }) } },
  });
  registry.documentOnly({
    method: 'post', path: '/api/v1/auth/signout', summary: 'Revoke the refresh family', tags: ['auth'], auth: 'public',
    responses: { 204: { description: 'Signed out' } },
  });
}
