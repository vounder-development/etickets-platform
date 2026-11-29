import { writeFileSync } from 'node:fs';
import * as z from 'zod';
import { error, routeEntries } from '../src/http.ts';

const schema = (value: z.ZodType, io: 'input' | 'output') =>
  z.toJSONSchema(value, { target: 'openapi-3.0', io });
const json = (value: z.ZodType, io: 'input' | 'output') =>
  ({ 'application/json': { schema: schema(value, io) } });
const paths: Record<string, Record<string, unknown>> = {};

for (const [operationId, route] of routeEntries) {
  const parameters: object[] = Array.from(route.path.matchAll(/\{(\w+)\}/g), ([, name]) => ({
    in: 'path', name, required: true, schema: { type: 'string' }
  }));
  if (route.query) {
    for (const [name, value] of Object.entries(route.query.shape)) {
      parameters.push({ in: 'query', name, required: !value.isOptional(), schema: schema(value, 'input') });
    }
  }
  if (route.action) {
    for (const name of ['Idempotency-Key', 'X-CSRF-Token']) {
      parameters.push({ in: 'header', name, required: true, schema: { type: 'string' } });
    }
  }
  const success = route.status ?? 200;
  const content = route.response ? json(route.response, 'output') :
    operationId === 'document' ? { 'application/pdf': { schema: { type: 'string', format: 'binary' } } } : undefined;
  const operations = paths[`/v1${route.path}`] ??= {};
  operations[route.method.toLowerCase()] = {
    operationId, parameters,
    security: route.session || route.action ? [{ FanSession: [] }] : [],
    requestBody: route.body ? { required: true, content: json(route.body, 'input') } : undefined,
    responses: {
      [success]: { description: 'Success', content },
      default: { description: 'EPS error', content: json(error, 'output') }
    }
  };
}

const openapi = {
  openapi: '3.0.3',
  info: { title: 'EPS', version: '0.1.0', description: 'Contract of the local vertical slice.' },
  paths,
  components: { securitySchemes: { FanSession: { type: 'apiKey', in: 'cookie', name: '__Host-eps_session' } } }
};
writeFileSync(new URL('../openapi.json', import.meta.url), JSON.stringify(openapi, null, 2) + '\n');
