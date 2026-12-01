import { createDynamoSandboxPaymentStore } from '@eps/dynamo/sandbox-payments';
import { commerceWake, publishCommerceWork } from './commerce-notifications.ts';
import { createAwsSandboxCheckout } from './netopia-sandbox-checkout.ts';

type WorkEvent = { operation?: string } | { Records: { messageId: string; body: string }[] };

export function createPaymentWorker({ mode, find, process, clock = Date.now }: {
  mode: 'PAYMENT' | 'TICKETS'; find: (now: number) => Promise<string[]>;
  process: (attemptId: string, now: number) => Promise<boolean>; clock?: () => number;
}) {
  return async (event: WorkEvent) => {
    if ('Records' in event) {
      const failures = await Promise.all(event.Records.map(async ({ messageId, body }) => {
        try {
          const payload: unknown = JSON.parse(body);
          if (!payload || typeof payload !== 'object' || !('id' in payload) || typeof payload.id !== 'string' ||
              !/^[A-Za-z0-9_-]{1,128}$/u.test(payload.id)) throw new Error('Invalid commerce job');
          await process(payload.id, clock());
        } catch (error) {
          console.warn('commerce.queued_work_failed', { mode, type: error instanceof Error ? error.name : 'unknown' });
          return [{ itemIdentifier: messageId }];
        }
        return [];
      }));
      return { batchItemFailures: failures.flat() };
    }
    if (event.operation !== 'commerce-work') throw new Error('Unknown commerce worker operation');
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
export function paymentWorker(event: WorkEvent) {
  if (!deployed) {
    const { EPS_PROFILE, WORK_MODE, COMMERCE_TABLE, HOLD_DUE_INDEX, PROTOTYPE_ORIGIN, NETOPIA_SANDBOX_AUTO_CREDIT,
      NETOPIA_SANDBOX_SECRET_ARN, NETOPIA_SANDBOX_IPN_KEY_PARAMETER, NETOPIA_SANDBOX_CALLBACK_ORIGIN,
      PAYMENT_WORK_QUEUE, TICKET_WORK_QUEUE, ACCESS_MAIL_QUEUE } = process.env;
    if (EPS_PROFILE !== 'aws-commerce-worker' || COMMERCE_TABLE !== 'eps-prototype-commerce' || HOLD_DUE_INDEX !== 'hold-due'
      || (WORK_MODE !== 'PAYMENT' && WORK_MODE !== 'TICKETS')) throw new Error('Invalid Commerce worker configuration');
    const storage = { commerceTableName: COMMERCE_TABLE, workIndex: HOLD_DUE_INDEX, retentionSeconds: 7 * 86_400, notifyOnCapture: true };
    if (WORK_MODE === 'PAYMENT') {
      if (!PROTOTYPE_ORIGIN) throw new Error('A prototype browser origin is required');
      const { store, sandbox } = createAwsSandboxCheckout({ ...storage, browserOrigin: PROTOTYPE_ORIGIN,
        secretArn: NETOPIA_SANDBOX_SECRET_ARN, signingKeyParameter: NETOPIA_SANDBOX_IPN_KEY_PARAMETER,
        callbackOrigin: NETOPIA_SANDBOX_CALLBACK_ORIGIN, allowCredit: NETOPIA_SANDBOX_AUTO_CREDIT === 'true',
        wakeWork: commerceWake(PAYMENT_WORK_QUEUE, TICKET_WORK_QUEUE) });
      deployed = createPaymentWorker({ mode: WORK_MODE, find: now => store.findDueWork(WORK_MODE, now), process: sandbox.reconcile });
    } else {
      const store = createDynamoSandboxPaymentStore(storage);
      deployed = createPaymentWorker({ mode: WORK_MODE, find: now => store.findDueWork(WORK_MODE, now), async process(id, now) {
        const result = await store.fulfill(id, now);
        if (!result) return false;
        if (result.mailId && ACCESS_MAIL_QUEUE) await publishCommerceWork(ACCESS_MAIL_QUEUE, result.mailId);
        return true;
      } });
    }
  }
  return deployed(event);
}
