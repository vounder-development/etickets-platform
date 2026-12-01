import { randomUUID } from 'node:crypto';
import { createPersistentOrders } from '@eps/core/commerce/application/persistent-orders';
import { createSandboxPayments, type WakeSandboxWork } from '@eps/core/commerce/application/sandbox-payments';
import { createDynamoOrderStore } from '@eps/dynamo/orders';
import { createDynamoSandboxPaymentStore } from '@eps/dynamo/sandbox-payments';
import { netopiaCallback } from './netopia-callback.ts';
import { createNetopiaSandbox, NetopiaSandboxError } from './netopia-sandbox.ts';
import { readSandboxConfig } from './netopia-sandbox-config.ts';

function reportSandboxFailure(error: unknown): never {
  if (error instanceof NetopiaSandboxError) console.warn('NETOPIA Sandbox request failed', {
    operation: error.operation, kind: error.kind, status: error.httpStatus, code: error.providerCode,
  });
  else console.error('NETOPIA Sandbox is unavailable', { type: error instanceof Error ? error.name : 'unknown' });
  throw error;
}

export function createAwsSandboxCheckout({
  browserOrigin, callbackOrigin, secretArn, signingKeyParameter, commerceTableName, tenantId, retentionSeconds, notifyOnCapture, workIndex, allowCredit, wakeWork,
}: {
  browserOrigin: string;
  callbackOrigin?: string;
  secretArn?: string;
  signingKeyParameter?: string;
  commerceTableName: string;
  tenantId?: string;
  retentionSeconds?: number;
  notifyOnCapture?: boolean;
  workIndex?: string;
  allowCredit?: boolean;
  wakeWork?: WakeSandboxWork;
}) {
  if (!secretArn || !signingKeyParameter || !callbackOrigin) throw new Error('The NETOPIA Sandbox references are required');
  const origin = new URL(callbackOrigin);
  if (origin.origin !== callbackOrigin || origin.protocol !== 'https:' ||
      !/^[a-z0-9]+\.execute-api\.eu-central-1\.amazonaws\.com$/u.test(origin.hostname)) {
    throw new Error('Invalid NETOPIA Sandbox callback origin');
  }
  const notifyUrl = new URL('/ipn', origin).href;
  const credentials = [secretArn, signingKeyParameter] as const;
  let provider: Promise<ReturnType<typeof createNetopiaSandbox>> | undefined;
  function gateway() {
    return provider ??= readSandboxConfig(...credentials)
      .then(config => createNetopiaSandbox({ ...config, notifyUrl }))
      .catch(error => { provider = undefined; throw error; });
  }
  const storage = { commerceTableName, tenantId, retentionSeconds };
  const clock = Date.now;
  const id = randomUUID;
  const store = createDynamoSandboxPaymentStore({ ...storage, notifyOnCapture, indexBuyerOrders: Boolean(notifyOnCapture || tenantId), workIndex });
  const sandbox = createSandboxPayments({
    orders: createPersistentOrders(createDynamoOrderStore(storage), { clock, id, sandbox: true }),
    store, clock, id, workers: Boolean(workIndex), wakeWork,
    gateway: {
      start: input => gateway().then(netopia => netopia.start(input)).catch(reportSandboxFailure),
      status: input => gateway().then(netopia => netopia.status(input)).catch(reportSandboxFailure),
      ...(allowCredit ? { credit: (input: { providerId: string; amountMinor: number }) =>
        gateway().then(netopia => netopia.credit(input)).catch(reportSandboxFailure) } : {}),
    },
    redirectUrl: orderId => new URL(`/return/${orderId}`, origin).href,
  });
  const callback = netopiaCallback({
    browserOrigin,
    verifyIpn: (body, token) => gateway().then(netopia => netopia.verifyIpn(body, token)),
    observe: sandbox.observe,
  });
  return { sandbox: { ...sandbox,
    async startOrder(...args: Parameters<typeof sandbox.startOrder>) {
      await gateway().catch(reportSandboxFailure);
      return sandbox.startOrder(...args);
    },
    async retryPayment(...args: Parameters<typeof sandbox.retryPayment>) {
      await gateway().catch(reportSandboxFailure);
      return sandbox.retryPayment(...args);
    },
  }, callback, store };
}
