import { fileURLToPath } from 'node:url';
import { createLocalPlatform } from '../../../packages/bootstrap/src/local.ts';
import { browserServer } from './browser-server.ts';
import { createApi } from './http.ts';
import { createLocalTools } from './local-tools.ts';

const profile = process.env.EPS_PROFILE ?? 'local';
if (profile !== 'local') throw new Error('The local simulator can only start with EPS_PROFILE=local.');
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT.');
const origin = `http://localhost:${port}`;
const purchaseDemo = process.env.EPS_LOCAL_PURCHASE_DEMO === '1';
const platform = createLocalPlatform({ operatorEmail: process.env.EPS_LOCAL_OPERATOR_EMAIL, purchaseDemo });
const server = browserServer({
  origin,
  staticRoot: fileURLToPath(new URL('../../web/out/', import.meta.url)),
  api: createApi(platform, origin),
  localTools: createLocalTools(platform, origin),
});
server.listen(port, '127.0.0.1', () => {
  if (purchaseDemo) console.log(`EPS · Cumpărare simulată: ${origin}/evenimente/`);
  else console.log(`EPS local: ${origin}/ · inbox: ${origin}/__local/inbox/`);
});
setInterval(() => platform.tick(), 5000).unref();
