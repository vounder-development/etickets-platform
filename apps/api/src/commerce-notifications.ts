import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { WakeSandboxWork } from '@eps/core/commerce/application/sandbox-payments';

const queue = new SQSClient({ maxAttempts: 1 });

export async function publishCommerceWork(queueUrl: string, id: string, dueAt = Date.now()) {
  try {
    await queue.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify({ id }),
      DelaySeconds: Math.max(0, Math.ceil((dueAt - Date.now()) / 1000)),
    }), { abortSignal: AbortSignal.timeout(2000) });
  } catch (error) {
    // The scheduled dispatcher can still read the committed DynamoDB job.
    console.warn('commerce.work_notification_failed', { type: error instanceof Error ? error.name : 'unknown' });
  }
}

export function commerceWake(paymentQueue?: string, ticketQueue?: string): WakeSandboxWork | undefined {
  if (!paymentQueue || !ticketQueue) return undefined;
  return (work, id, dueAt) => publishCommerceWork(work === 'PAYMENT' ? paymentQueue : ticketQueue, id, dueAt);
}
