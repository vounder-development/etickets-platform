import { randomUUID } from 'node:crypto';
import { GenerateMacCommand, KMSClient } from '@aws-sdk/client-kms';
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { accessHash } from '@eps/core/commerce/application/persistent-access';
import { accessPaths, type AccessMail } from '@eps/core/communications/domain/access-mail';
import { ticketProgress } from '@eps/core/fulfillment/domain/ticket';
import { createDynamoPurchaseAccess } from '@eps/dynamo/purchase-access';

type Store = ReturnType<typeof createDynamoPurchaseAccess>;
type QueueEvent = { Records: { messageId: string; body: string }[] };
const idPattern = /^[A-Za-z0-9-]{1,128}$/u;

export function accessMailContent(mail: AccessMail, link: string) {
  const order = mail.purpose === 'ORDER_ACCESS';
  const invitation = mail.purpose === 'TICKET_INVITATION';
  const subject = order ? (mail.confirmation ? 'Comanda ta EPS este confirmată' : 'Accesează comanda ta EPS')
    : invitation ? 'Ai primit o invitație la un bilet EPS'
      : mail.ticketReady ? 'Biletul tău EPS este gata de acces' : 'Accesează biletul tău EPS';
  const lead = order ? `Referința comenzii: ${mail.reference}` : `Referința biletului: ${mail.reference}`;
  const action = order ? 'Deschide comanda' : invitation ? 'Revendică biletul' : 'Deschide biletul';
  const orderInstructions = {
    ASSIGN_ATTENDEE: 'Completează datele participanților. Comanda îți arată apoi dacă mai este necesar check-in-ul online.',
    CHECK_IN: 'Deschide comanda pentru a completa datele necesare și a finaliza check-in-ul online.',
    VIEW_TICKETS: 'Biletele tale sunt pregătite. Găsești codurile QR în comandă.',
  } as const;
  const instruction = mail.ticketReady ? 'La intrare, prezintă codul QR din pagina biletului.'
    : mail.confirmationAction ? orderInstructions[mail.confirmationAction] : undefined;
  const expiry = new Intl.DateTimeFormat('ro-RO', { timeZone: 'Europe/Bucharest', dateStyle: 'long', timeStyle: 'short' })
    .format(new Date(mail.expiresAt));
  return {
    subject,
    text: `EPS\n\n${lead}\n\n${instruction ? instruction + '\n\n' : ''}${action}: ${link}\n\nLinkul expiră la ${expiry}. Dacă nu aștepți acest mesaj, îl poți ignora.`,
  };
}

export function createAccessMailWorker({ store, origin, tokenFor, send, publish, clock = Date.now }: {
  store: Pick<Store, 'pendingMail' | 'claimMail' | 'readTicket' | 'ensureProof' | 'finishMail' | 'deliveryStatus'>;
  origin: string; tokenFor(id: string): Promise<string>;
  send(mail: AccessMail, content: ReturnType<typeof accessMailContent>): Promise<string>;
  publish(ids: string[]): Promise<void>; clock?: () => number;
}) {
  async function deliver(id: string) {
    const lease = randomUUID();
    const claimed = await store.claimMail(id, clock(), lease);
    if (!claimed) return;
    const { mail, attempts } = claimed;
    async function finish(status: 'SENT' | 'FAILED' | 'CANCELLED', providerId?: string) {
      if (!await store.finishMail(id, lease, clock(), status, providerId)) throw new Error('Mail outbox lease changed');
    }
    if (mail.expiresAt <= clock()) return finish('CANCELLED');
    if (mail.purpose !== 'ORDER_ACCESS') {
      const ticket = await store.readTicket(mail.resourceId);
      const valid = ticket && !ticket.voided && (mail.purpose === 'TICKET_INVITATION'
        ? ticket.pendingInvitation?.id === mail.invitationId
        : ticket.holderEmail === mail.recipient && ticket.holderVersion === mail.holderVersion &&
          (!mail.ticketReady || ticketProgress(ticket).admissionStatus === 'READY'));
      if (!valid) return finish('CANCELLED');
    }
    try {
      const token = await tokenFor(id);
      const { purpose, resourceId, recipient, expiresAt, invitationId, holderVersion } = mail;
      if (!await store.ensureProof(accessHash(token), { purpose, resourceId, recipient, expiresAt,
        ...(invitationId ? { invitationId } : {}), ...(holderVersion === undefined ? {} : { holderVersion }) })) return finish('CANCELLED');
      const url = new URL(accessPaths[purpose], origin);
      url.hash = 'token=' + token;
      const providerId = await send(mail, accessMailContent(mail, url.href));
      await finish('SENT', providerId);
    } catch (error) {
      if (attempts < 5) throw error;
      await finish('FAILED');
      console.error('EPS access mail exhausted retries', { kind: mail.purpose });
    }
  }

  async function record(body: string) {
    const data = JSON.parse(body);
    if (typeof data.id === 'string' && idPattern.test(data.id)) return deliver(data.id);
    const kind = data.eventType;
    const id = data.mail?.tags?.eps_delivery?.[0];
    const providerId = data.mail?.messageId;
    if (typeof id !== 'string' || !idPattern.test(id) || typeof providerId !== 'string') return;
    if (kind === 'Delivery' || kind === 'Bounce' || kind === 'Complaint') {
      await store.deliveryStatus(id, providerId, kind === 'Delivery' ? 'DELIVERED' : 'BOUNCED', clock());
    }
  }

  return async (event: QueueEvent | { operation: 'dispatch' }) => {
    if ('operation' in event) {
      const ids = await store.pendingMail();
      for (let offset = 0; offset < ids.length; offset += 10) await publish(ids.slice(offset, offset + 10));
      return;
    }
    const batchItemFailures: { itemIdentifier: string }[] = [];
    await Promise.all(event.Records.map(async item => {
      try { await record(item.body); }
      catch { batchItemFailures.push({ itemIdentifier: item.messageId }); }
    }));
    return { batchItemFailures };
  };
}

let worker: ReturnType<typeof createAccessMailWorker> | undefined;
export function handler(event: Parameters<ReturnType<typeof createAccessMailWorker>>[0]) {
  if (!worker) {
    const { ACCESS_MAIL_KEY, ACCESS_MAIL_QUEUE, ACCESS_MAIL_FROM, ACCESS_MAIL_CONFIGURATION, PROTOTYPE_ORIGIN, COMMERCE_TABLE } = process.env;
    if (!ACCESS_MAIL_KEY || !ACCESS_MAIL_QUEUE || !ACCESS_MAIL_FROM || !ACCESS_MAIL_CONFIGURATION || !PROTOTYPE_ORIGIN ||
      COMMERCE_TABLE !== 'eps-prototype-commerce') throw new Error('EPS mail requires its isolated AWS resources');
    const kms = new KMSClient({ maxAttempts: 2 });
    const mailer = new SESv2Client({ maxAttempts: 1 });
    const queue = new SQSClient({ maxAttempts: 2 });
    worker = createAccessMailWorker({
      store: createDynamoPurchaseAccess({ commerceTableName: COMMERCE_TABLE }), origin: PROTOTYPE_ORIGIN,
      async tokenFor(id) {
        const { Mac } = await kms.send(new GenerateMacCommand({ KeyId: ACCESS_MAIL_KEY, MacAlgorithm: 'HMAC_SHA_256',
          Message: Buffer.from('eps/access/v1/' + id) }));
        if (!Mac?.length) throw new Error('Access proof could not be generated');
        return Buffer.from(Mac).toString('base64url');
      },
      async send(mail, content) {
        const { MessageId } = await mailer.send(new SendEmailCommand({
          FromEmailAddress: ACCESS_MAIL_FROM, Destination: { ToAddresses: [mail.recipient] }, ConfigurationSetName: ACCESS_MAIL_CONFIGURATION,
          EmailTags: [{ Name: 'eps_delivery', Value: mail.id }],
          Content: { Simple: { Subject: { Data: content.subject, Charset: 'UTF-8' }, Body: { Text: { Data: content.text, Charset: 'UTF-8' } } } },
        }));
        if (!MessageId) throw new Error('SES did not accept the message');
        return MessageId;
      },
      async publish(ids) {
        const result = await queue.send(new SendMessageBatchCommand({ QueueUrl: ACCESS_MAIL_QUEUE,
          Entries: ids.map(id => ({ Id: id, MessageBody: JSON.stringify({ id }) })) }));
        if (result.Failed?.length) throw new Error('Some durable mail jobs were not queued');
      },
    });
  }
  return worker(event);
}
