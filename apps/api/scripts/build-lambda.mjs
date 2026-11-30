import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rename, rm, utimes } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);

async function packageLambda(source, filename, assets = {}) {
  const target = fileURLToPath(new URL(`../../../.build/infra/${filename}`, import.meta.url));
  await mkdir(dirname(target), { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), 'eps-lambda-'));
  const archive = target + '.tmp.zip';
  try {
    const entry = join(scratch, 'index.cjs');
    await build({
      entryPoints: [fileURLToPath(new URL(`../src/${source}`, import.meta.url))],
      outfile: entry, bundle: true, platform: 'node', target: 'node24', format: 'cjs',
      legalComments: 'eof'
    });
    // Preserve the Lambda version when the bundled code has not changed.
    const epoch = new Date('2000-01-01T00:00:00Z');
    await utimes(entry, epoch, epoch);
    for (const [asset, original] of Object.entries(assets)) {
      const destination = join(scratch, asset);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(original, destination);
      await utimes(destination, epoch, epoch);
    }
    await rm(archive, { force: true });
    execFileSync('zip', ['-q', '-X', archive, 'index.cjs', ...Object.keys(assets)], { cwd: scratch, env: { ...process.env, TZ: 'UTC' } });
    await rename(archive, target);
  } finally {
    await rm(scratch, { recursive: true, force: true });
    await rm(archive, { force: true });
  }
}

await packageLambda('catalog-lambda.ts', 'api.zip');
await packageLambda('hold-expiry-lambda.ts', 'hold-expiry.zip');
await packageLambda('account-lambda.ts', 'account.zip');
await packageLambda('access-mail-lambda.ts', 'access-mail.zip');
const ticketAssets = {
  'data/Helvetica.afm': join(dirname(require.resolve('pdfkit')), 'data', 'Helvetica.afm'),
};
await packageLambda('staging-lambda.ts', 'staging.zip', ticketAssets);
await packageLambda('prototype-lambda.ts', 'prototype.zip', ticketAssets);
