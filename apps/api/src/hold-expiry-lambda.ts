import { createHoldExpiry } from '@eps/core/commerce/application/persistent-reservations';
import { createDynamoHoldExpiryStore } from '@eps/dynamo/hold-expiry';

let expiry: ReturnType<typeof createHoldExpiry> | undefined;

export async function handler() {
  if (!expiry) {
    const { EPS_PROFILE, COMMERCE_TABLE, HOLD_DUE_INDEX } = process.env;
    if (EPS_PROFILE !== 'aws-prod' || !COMMERCE_TABLE?.trim() || !HOLD_DUE_INDEX?.trim()) {
      throw new Error('The expiry worker requires EPS_PROFILE=aws-prod, COMMERCE_TABLE and HOLD_DUE_INDEX');
    }
    expiry = createHoldExpiry(createDynamoHoldExpiryStore({ tableName: COMMERCE_TABLE, indexName: HOLD_DUE_INDEX }), { clock: Date.now });
  }
  const result = await expiry.expireDue();
  console.info('commerce.hold_expiry', result);
  return result;
}
