import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const maxBodyBytes = 64 * 1024;
const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json',
};

type Handle = (request: Request) => Promise<Response>;

export function browserServer({ origin, staticRoot, api, localTools, blockCrossSiteApi = false }: {
  origin: string; staticRoot: string; api: Handle; localTools?: Handle; blockCrossSiteApi?: boolean;
}) {
  const expected = new URL(origin);
  const root = resolve(staticRoot);
  return createServer(async (incoming, outgoing) => {
    try {
      if (incoming.headers.host !== expected.host || !incoming.url?.startsWith('/') || incoming.url.startsWith('//')) {
        outgoing.writeHead(403).end();
        return;
      }
      const url = new URL(incoming.url, origin);
      if (url.origin !== origin) {
        outgoing.writeHead(400).end();
        return;
      }
      const method = incoming.method ?? 'GET';
      const tools = localTools && url.pathname.startsWith('/__local/') ? localTools : undefined;
      const endpoint = url.pathname.startsWith('/v1/') ? api : tools;
      if (endpoint) {
        if ((tools || blockCrossSiteApi) && incoming.headers['sec-fetch-site'] === 'cross-site') {
          outgoing.writeHead(403).end();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        if (method !== 'GET' && method !== 'HEAD') {
          for await (const chunk of incoming) {
            size += chunk.length;
            if (size > maxBodyBytes) {
              outgoing.writeHead(413).end();
              return;
            }
            chunks.push(chunk);
          }
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
        const request = new Request(url, { method, headers, body: size ? new Uint8Array(Buffer.concat(chunks)) : undefined });
        const response = await endpoint(request);
        const responseHeaders: Record<string, string | string[]> = Object.fromEntries(response.headers);
        const cookies = response.headers.getSetCookie();
        if (cookies.length) responseHeaders['set-cookie'] = cookies;
        outgoing.writeHead(response.status, responseHeaders).end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        outgoing.writeHead(405, { Allow: 'GET, HEAD' }).end();
        return;
      }
      let path = resolve(root, '.' + decodeURIComponent(url.pathname));
      if (path !== root && !path.startsWith(root + sep)) {
        outgoing.writeHead(404).end();
        return;
      }
      let metadata = await stat(path).catch(() => undefined);
      if (metadata?.isDirectory()) {
        path = resolve(path, 'index.html');
        metadata = await stat(path).catch(() => undefined);
      }
      if (!metadata?.isFile()) {
        outgoing.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Pagina nu este disponibilă.');
        return;
      }
      outgoing.writeHead(200, {
        'Content-Type': mimeTypes[extname(path)] ?? 'application/octet-stream',
        'Content-Length': metadata.size,
        'Cache-Control': url.pathname.startsWith('/_next/static/') ? 'public, max-age=31536000, immutable' : 'no-store',
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      }).end(method === 'HEAD' ? undefined : await readFile(path));
    } catch (error) {
      if (!outgoing.headersSent) outgoing.writeHead(error instanceof URIError ? 400 : 500);
      outgoing.end();
    }
  });
}
