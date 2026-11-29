import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const [source, destination] = process.argv.slice(2).map((path) => resolve(path));
if (!source || !destination || isInside(source, destination) || isInside(destination, source)) {
  throw new Error('Expected separate export and constructed deployment directories');
}

function isInside(directory, path) {
  const remainder = relative(directory, path);
  return remainder !== '..' && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder);
}

const entries = await readdir(source, { recursive: true, withFileTypes: true });
const htmlDocuments = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.html'));
const rootFiles = entries.filter((entry) => entry.parentPath === source && entry.isFile());
if (!['index.html', '404.html'].every((name) => rootFiles.some((entry) => entry.name === name))) {
  throw new Error('Expected a Next export containing index.html and 404.html');
}

await rm(destination, { recursive: true, force: true });
await mkdir(dirname(destination), { recursive: true });
await cp(source, destination, { recursive: true });

await Promise.all(htmlDocuments.map(async ({ name, parentPath }) => {
  const path = join(destination, relative(source, parentPath), name);
  const html = await readFile(path, 'utf8');
  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
    .filter(([, attributes, code]) => !/\ssrc\s*=/i.test(attributes) && code.length > 0);
  const hashes = new Set(inlineScripts.map(([, , code]) => {
    const normalized = code.replace(/\r\n?/g, '\n');
    return `'sha256-${createHash('sha256').update(normalized).digest('base64')}'`;
  }));
  const eventPage = relative(source, parentPath) === 'event' && name === 'index.html';
  const playerScripts = eventPage ? ['https://www.youtube.com/iframe_api', 'https://www.youtube.com/s/player/'] : [];
  const policy = [
    "default-src 'self'",
    ["script-src 'self'", ...hashes, ...playerScripts].join(' '),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    ...(eventPage ? ['frame-src https://www.youtube-nocookie.com/embed/'] : []),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');

  if (!/<head(?:\s[^>]*)?>/i.test(html)) throw new Error(`Missing head element in ${path}`);
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
  await writeFile(path, html.replace(/<head(?:\s[^>]*)?>/i, (head) => head + meta));
}));
