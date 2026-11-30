import { createDynamoCatalogReader } from '@eps/dynamo/catalog-reader';
import { createDynamoInventoryReader } from '@eps/dynamo/inventory';
import { createProductionCatalog } from '../../../packages/bootstrap/src/aws-catalog.ts';
import { missingResource, respondWithCatalog } from './public-catalog.ts';
import type { PublicCatalog } from './public-catalog.ts';

interface RestEvent {
  httpMethod: string;
  path: string;
  headers?: Record<string, string | undefined> | null;
  queryStringParameters?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
}

interface FunctionUrlEvent extends Pick<RestEvent, 'headers' | 'body' | 'isBase64Encoded'> {
  version: '2.0';
  rawPath: string;
  rawQueryString: string;
  requestContext: { http: { method: string } };
}

export function catalogHandler(catalog: PublicCatalog) {
  return async (event: RestEvent | FunctionUrlEvent) => {
    const isFunctionUrl = 'rawPath' in event;
    const method = isFunctionUrl ? event.requestContext.http.method : event.httpMethod;
    const path = isFunctionUrl ? event.rawPath : event.path;
    let response: Response;
    if (!path.startsWith('/v1/') || !['GET', 'HEAD', 'POST'].includes(method)) {
      response = missingResource();
    } else {
      const url = new URL('https://eps.invalid');
      url.pathname = path;
      if (isFunctionUrl) url.search = event.rawQueryString;
      else for (const [key, value] of Object.entries(event.queryStringParameters ?? {})) {
        if (value !== undefined) url.searchParams.set(key, value);
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(event.headers ?? {})) {
        if (value !== undefined) headers.set(key, value);
      }
      const raw = method === 'POST' && event.body ? event.body : undefined;
      const body = raw && event.isBase64Encoded ? new Uint8Array(Buffer.from(raw, 'base64')) : raw;
      const request = new Request(url, { method: method === 'HEAD' ? 'GET' : method, headers, body });
      response = await respondWithCatalog(request, catalog) ?? missingResource();
    }
    return {
      statusCode: response.status,
      headers: Object.fromEntries(response.headers),
      body: method === 'HEAD' ? '' : await response.text()
    };
  };
}

let deployed: ReturnType<typeof catalogHandler> | undefined;
export function handler(event: RestEvent | FunctionUrlEvent) {
  if (!deployed) {
    const tableName = process.env.CATALOG_TABLE;
    const commerceTable = process.env.COMMERCE_TABLE;
    if (process.env.EPS_PROFILE !== 'aws-prod' || !tableName?.trim() || !commerceTable?.trim()) {
      throw new Error('The production catalog requires EPS_PROFILE=aws-prod, CATALOG_TABLE, and COMMERCE_TABLE.');
    }
    deployed = catalogHandler(createProductionCatalog(
      createDynamoCatalogReader({ tableName }), Date.now, createDynamoInventoryReader({ tableName: commerceTable }),
    ));
  }
  return deployed(event);
}
