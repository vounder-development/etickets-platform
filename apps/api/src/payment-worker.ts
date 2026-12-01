import { createDynamoSandboxPaymentStore } from '@eps/dynamo/sandbox-payments';
import { createAwsSandboxCheckout } from './netopia-sandbox-checkout.ts';

export function createPaymentWorker({ mode, find, process, clock = Date.now }: {
  mode: 'PAYMENT' | 'TICKETS'; find: (now: number) => Promise<string[]>;
  process: (attemptId: string, now: number) => Promise<boolean>; clock?: () => number;
}) {
  return async () => {
    const ids = await find(clock());
    let completed = 0;
    let cursor = 0;
    const failures: string[] = [];
    await Promise.all(Array.from({ length: Math.min(ids.length, 4) }, async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++];
        try { if (await process(id, clock())) completed++; }
        catch (error) { failures.push(error instanceof Error ? error.name : 'unknown'); }
      }
    }));
    console.info('commerce.worker', { mode, examined: ids.length, completed, failed: failures.length });
    if (failures.length) throw new Error(`Commerce work failed (${failures.join(', ')}).`);
    return { examined: ids.length, completed };
  };
}

let deployed: ReturnType<typeof createPaymentWorker> | undefined;
export function paymentWorker(event: { operation?: string }) {
  if (event.operation !== 'commerce-work') throw new Error('Unknown commerce worker operation');
  if (!deployed) {
    const { EPS_PROFILE, WORK_MODE, COMMERCE_TABLE, HOLD_DUE_INDEX, PROTOTYPE_ORIGIN, NETOPIA_SANDBOX_AUTO_CREDIT,
      NETOPIA_SANDBOX_SECRET_ARN, NETOPIA_SANDBOX_IPN_KEY_PARAMETER, NETOPIA_SANDBOX_CALLBACK_ORIGIN } = process.env;
    if (EPS_PROFILE !== 'aws-commerce-worker' || COMMERCE_TABLE !== 'eps-prototype-commerce' || HOLD_DUE_INDEX !== 'hold-due'
      || (WORK_MODE !== 'PAYMENT' && WORK_MODE !== 'TICKETS')) throw new Error('Invalid Commerce worker configuration');
    const storage = { commerceTableName: COMMERCE_TABLE, workIndex: HOLD_DUE_INDEX, retentionSeconds: 7 * 86_400, notifyOnCapture: true };
    if (WORK_MODE === 'PAYMENT') {
      if (!PROTOTYPE_ORIGIN) throw new Error('A prototype browser origin is required');
      const { store, sandbox } = createAwsSandboxCheckout({ ...storage, browserOrigin: PROTOTYPE_ORIGIN,
        secretArn: NETOPIA_SANDBOX_SECRET_ARN, signingKeyParameter: NETOPIA_SANDBOX_IPN_KEY_PARAMETER,
        callbackOrigin: NETOPIA_SANDBOX_CALLBACK_ORIGIN, allowCredit: NETOPIA_SANDBOX_AUTO_CREDIT === 'true' });
      deployed = createPaymentWorker({ mode: WORK_MODE, find: now => store.findDueWork(WORK_MODE, now), process: sandbox.reconcile });
    } else {
      const store = createDynamoSandboxPaymentStore(storage);
      deployed = createPaymentWorker({ mode: WORK_MODE, find: now => store.findDueWork(WORK_MODE, now), process: store.fulfill });
    }
  }
  return deployed();
}
