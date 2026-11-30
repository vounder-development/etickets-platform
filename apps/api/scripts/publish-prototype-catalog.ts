import { createDynamoCatalog } from '@eps/dynamo/catalog';
import { purchaseDemoEvents } from '../../../packages/bootstrap/src/purchase-demo-catalog.ts';
import { publishCatalog } from './publish-catalog.ts';

const [tableName, inventoryTableName, actorId] = process.argv.slice(2);
if (process.env.AWS_PROFILE !== 'vounder-prod' || process.env.AWS_REGION !== 'eu-central-1' ||
  tableName !== 'eps-prototype-catalog' || inventoryTableName !== 'eps-prototype-commerce' || !actorId?.trim()) {
  throw new Error('Publicarea prototipului cere profilul vounder-prod și tabelele AWS dedicate.');
}

await publishCatalog(purchaseDemoEvents().map(event => ({ ...event, reason: 'Catalog dedicat prototipului de cumpărare' })), {
  catalog: createDynamoCatalog({ tableName, inventoryTableName }), actorId, mode: 'apply', kind: 'priced',
});
