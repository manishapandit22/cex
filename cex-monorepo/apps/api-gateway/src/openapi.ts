import type { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import { z, type ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { requireAuth, requireRole } from './middleware/auth.js';
import { errorResponse } from './schemas/trading.js';

export type HttpMethod = 'get' | 'post' | 'patch' | 'delete';

export interface RouteSpec {
  method: HttpMethod;
  /** Path as Fastify writes it, including the /api/v1 prefix: /api/v1/order/:orderId */
  path: string;
  summary: string;
  tags: string[];
  auth: 'public' | 'jwt' | 'admin';
  params?: ZodTypeAny;
  query?: ZodTypeAny;
  body?: ZodTypeAny;
  responses: Record<number, { description: string; schema?: ZodTypeAny }>;
}

/**
 * The route list the OpenAPI document is built from. Routes added with `defineRoute` register themselves here, so a
 * documented route and an implemented one are the same entry. `documentOnly` records routes implemented elsewhere.
 */
export class RouteRegistry {
  readonly specs: RouteSpec[] = [];

  /** Registers the Fastify route (with its auth check) and records its spec. */
  define(app: FastifyInstance, spec: RouteSpec, handler: (request: FastifyRequest, reply: FastifyReply) => unknown): void {
    this.specs.push(spec);
    const preHandler = spec.auth === 'jwt' ? requireAuth : spec.auth === 'admin' ? requireRole('ADMIN') : undefined;
    app.route({
      method: spec.method.toUpperCase() as Uppercase<HttpMethod>,
      url: spec.path,
      ...(preHandler ? { preHandler } : {}),
      handler: handler as RouteHandlerMethod,
    });
  }

  documentOnly(spec: RouteSpec): void {
    this.specs.push(spec);
  }

  /** OpenAPI 3.0 document. */
  document(): Record<string, unknown> {
    const schema = (zod: ZodTypeAny): unknown => {
      const json = zodToJsonSchema(zod, { target: 'openApi3', $refStrategy: 'none' }) as Record<string, unknown>;
      delete json.$schema;
      return json;
    };
    const parameters = (zod: ZodTypeAny | undefined, where: 'path' | 'query'): unknown[] => {
      if (!zod) return [];
      const json = schema(zod) as { properties?: Record<string, unknown>; required?: string[] };
      return Object.entries(json.properties ?? {}).map(([name, value]) => ({
        name, in: where, required: where === 'path' || (json.required ?? []).includes(name), schema: value,
      }));
    };
    const paths: Record<string, Record<string, unknown>> = {};
    for (const spec of this.specs) {
      const path = spec.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
      const responses: Record<string, unknown> = {};
      for (const [status, response] of Object.entries(spec.responses)) {
        responses[status] = {
          description: response.description,
          ...(response.schema ? { content: { 'application/json': { schema: schema(response.schema) } } } : {}),
        };
      }
      for (const status of ['400', '401', '403', '422', '429', '503']) {
        if (responses[status]) continue;
        if (status === '400' && !spec.query && !spec.body && !spec.params) continue;
        if ((status === '401' || status === '403') && spec.auth === 'public') continue;
        if (status === '403' && spec.auth !== 'admin') continue;
        if (status === '422' && spec.method === 'get') continue;
        responses[status] = { description: 'Error', content: { 'application/json': { schema: schema(errorResponse) } } };
      }
      (paths[path] ??= {})[spec.method] = {
        summary: spec.summary,
        tags: spec.tags,
        ...(spec.auth === 'public' ? {} : { security: [{ bearerAuth: [] }] }),
        parameters: [...parameters(spec.params, 'path'), ...parameters(spec.query, 'query')],
        ...(spec.body ? { requestBody: { required: true, content: { 'application/json': { schema: schema(spec.body) } } } } : {}),
        responses,
      };
    }
    return {
      openapi: '3.0.3',
      info: { title: 'Kairos CEX API', version: '0.1.0', description: 'Money fields are scaled integers (1e8) as decimal strings.' },
      servers: [{ url: '/' }],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      paths,
    };
  }
}

export { z };
