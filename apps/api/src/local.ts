import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalPlatform } from '../../../packages/bootstrap/src/local.ts';
import { createApi } from './http.ts';
import { createLocalTools } from './local-tools.ts';

const profile = process.env.EPS_PROFILE ?? 'local';
if (profile !== 'local') throw new Error('The local simulator can only start with EPS_PROFILE=local.');
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT.');
const origin = `http://localhost:${port}`;
const staticRoot = fileURLToPath(new URL('../../web/out/', import.meta.url)).replace(/\/$/, '');
const platform = createLocalPlatform({ operatorEmail: process.env.EPS_LOCAL_OPERATOR_EMAIL });
const api = createApi(platform, origin);
const localTools = createLocalTools(platform, origin);
const maxBodyBytes = 64 * 1024;
const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2', '.png': 'image/png',
  '.json': 'application/json', '.mp3': 'audio/mpeg'
};

const server = createServer(async (incoming, outgoing) => {
  try {
    // The simulator and inbox accept loopback browser traffic only.
    if (incoming.headers.host !== `localhost:${port}` || !incoming.url?.startsWith('/') || incoming.url.startsWith('//')) {
      outgoing.writeHead(403).end();
      return;
    }
    const url = new URL(incoming.url, origin);
    if (url.origin !== origin) {
      outgoing.writeHead(400).end();
      return;
    }
    const method = incoming.method ?? 'GET';
    if (url.pathname.startsWith('/__local/') && incoming.headers['sec-fetch-site'] === 'cross-site') {
      outgoing.writeHead(403).end();
      return;
    }

    if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/__local/')) {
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
      const response = await (url.pathname.startsWith('/v1/') ? api(request) : localTools(request));
      const responseHeaders = Object.fromEntries(response.headers);
      outgoing.writeHead(response.status, responseHeaders).end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      outgoing.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

    const pathname = decodeURIComponent(url.pathname);
    let path = resolve(staticRoot, '.' + pathname);
    if (path !== staticRoot && !path.startsWith(staticRoot + sep)) {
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
    const extension = extname(path);
    const isAudio = extension === '.mp3';
    const headers = {
      'Content-Type': mimeTypes[extension] ?? 'application/octet-stream',
      'Content-Length': metadata.size,
      'Cache-Control': url.pathname.startsWith('/_next/static/') ? 'public, max-age=31536000, immutable' : 'no-store',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      ...(isAudio ? { 'Accept-Ranges': 'bytes' } : {})
    };
    const range = isAudio && method === 'GET' && !incoming.headers['if-range']
      ? incoming.headers.range?.match(/^bytes=(\d*)-(\d*)$/i)
      : undefined;
    if (range && (range[1] || range[2])) {
      const audio = await readFile(path);
      const size = audio.length;
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end) {
        outgoing.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 }).end();
        return;
      }
      const bytes = audio.subarray(start, end + 1);
      outgoing.writeHead(206, {
        ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': bytes.length
      }).end(bytes);
      return;
    }
    outgoing.writeHead(200, headers).end(method === 'HEAD' ? undefined : await readFile(path));
  } catch (error) {
    const status = error instanceof URIError ? 400 : 500;
    if (!outgoing.headersSent) outgoing.writeHead(status);
    outgoing.end();
  }
});
server.listen(port, '127.0.0.1', () => console.log(`EPS local: ${origin}/ · inbox: ${origin}/__local/inbox/`));
setInterval(() => platform.tick(), 5000).unref();
