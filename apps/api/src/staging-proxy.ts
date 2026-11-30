import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { browserServer } from './browser-server.ts';
import type { StagingHttp, StagingReply } from './staging-lambda.ts';

const { AWS_PROFILE, AWS_REGION, EPS_STAGING_FUNCTION_NAME, EPS_STAGING_FUNCTION_QUALIFIER, EPS_STAGING_SITE_DIR, STAGING_ORIGIN } = process.env;
if (AWS_PROFILE !== 'vounder-prod' || AWS_REGION !== 'eu-central-1' || EPS_STAGING_FUNCTION_NAME !== 'eps-staging-api' ||
  EPS_STAGING_FUNCTION_QUALIFIER !== 'live' || !EPS_STAGING_SITE_DIR || !STAGING_ORIGIN) {
  throw new Error('Start the staging browser with make staging-serve.');
}
const site = new URL(STAGING_ORIGIN);
if (site.protocol !== 'http:' || site.hostname !== 'localhost' || site.origin !== STAGING_ORIGIN || !site.port) {
  throw new Error('The staging browser uses HTTP localhost with an explicit port.');
}
const lambda = new LambdaClient({ region: AWS_REGION });
const forwarded = ['content-type', 'cookie', 'origin', 'x-csrf-token', 'idempotency-key'];

async function api(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const headers = Object.fromEntries([...request.headers].filter(([name]) => forwarded.includes(name)));
    const event: StagingHttp = { operation: 'http', method: request.method, path: url.pathname + url.search, headers,
      ...(['GET', 'HEAD'].includes(request.method) ? {} : { body: await request.text() }) };
    const response = await lambda.send(new InvokeCommand({
      FunctionName: EPS_STAGING_FUNCTION_NAME,
      Qualifier: EPS_STAGING_FUNCTION_QUALIFIER,
      InvocationType: 'RequestResponse',
      Payload: Buffer.from(JSON.stringify(event)),
    }), { abortSignal: AbortSignal.timeout(15_000) });
    if (response.StatusCode !== 200 || response.FunctionError || !response.Payload) throw new Error('AWS staging invocation failed');
    const reply = JSON.parse(Buffer.from(response.Payload).toString('utf8')) as StagingReply;
    const responseHeaders = new Headers(reply.headers);
    for (const value of reply.cookies) responseHeaders.append('Set-Cookie', value);
    const body = reply.isBase64Encoded ? new Uint8Array(Buffer.from(reply.body, 'base64')) : reply.body;
    return new Response(body, { status: reply.status, headers: responseHeaders });
  } catch (error) {
    console.error('AWS staging API request failed', { type: error instanceof Error ? error.name : 'unknown' });
    return Response.json({ code: 'UNAVAILABLE', message: 'Mediul de test este momentan indisponibil.', retryable: true }, {
      status: 503, headers: { 'Cache-Control': 'no-store' },
    });
  }
}

browserServer({ origin: STAGING_ORIGIN, staticRoot: EPS_STAGING_SITE_DIR, api, blockCrossSiteApi: true })
  .listen(Number(site.port), '127.0.0.1', () => console.log(`EPS staging AWS: ${site.origin}/`));
