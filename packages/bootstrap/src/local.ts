import { createLocalCatalog, listEvents, publicEvent } from '../../core/src/catalog/application/catalog.ts';
import type { AuditEntry, EventQuery } from '../../core/src/catalog/application/catalog.ts';
import { demoEvents } from '../../core/src/catalog/application/seed.ts';
import { recommend } from '../../core/src/discovery/application/recommend.ts';
import type { Preferences } from '../../core/src/discovery/application/recommend.ts';
import { createLocalTicketing } from '../../adapters/local/src/ticketing.ts';
import { createLocalSessions } from './local-sessions.ts';
import { purchaseDemoEvents } from './purchase-demo-catalog.ts';
import { squadDemoEvent } from './squad-demo-event.ts';

export function createLocalPlatform(options: { clock?: () => number; operatorEmail?: string; purchaseDemo?: boolean; queueDemo?: boolean; squadDemo?: boolean } = {}) {
  const clock = options.clock ?? Date.now;
  const purchaseDemo = options.purchaseDemo ?? false;
  const events = options.squadDemo ? [squadDemoEvent] : options.queueDemo
    ? demoEvents.filter(event => event.eventId === 'tideline').map(event => ({ ...event, saleState: 'QUEUED' as const }))
    : purchaseDemo ? purchaseDemoEvents() : demoEvents;
  const catalog = createLocalCatalog(events);
  const sessions = createLocalSessions(clock, { operatorEmail: options.operatorEmail?.trim().toLowerCase(), purchaseDemo, queueDemo: options.queueDemo, squadDemo: options.squadDemo });
  const ticketing = createLocalTicketing({
    getSale(eventId) {
      const event = catalog.findPublished(eventId);
      if (!event) return undefined;
      const state = event.saleState === 'SCHEDULED' && Date.parse(event.saleOpensAt ?? '') <= clock() ? 'OPEN' : event.saleState;
      return {
        eventId: event.eventId, tenantId: event.tenantId, saleId: event.saleId, title: event.name, policy: event.policy,
        state: state === 'SCHEDULED' ? 'CLOSED' : state, offers: event.offers
      };
    },
    clock,
    paymentUrl: token => `/__local/pay/${token}`,
    captureOnStart: purchaseDemo || options.squadDemo,
  });
  const publishable = (event: typeof demoEvents[number]) => publicEvent(event, ticketing.getAvailability, clock());
  const audit: AuditEntry[] = [];
  const loginMail: { recipient: string; path: string; createdAt: number }[] = [];

  const healthSamples: { at: number; latencyMs: number; failed: boolean }[] = [];

  return {
    recordCheckout(latencyMs: number, failed: boolean) {
      healthSamples.push({ at: clock(), latencyMs, failed });
      if (healthSamples.length > 500) healthSamples.shift();
    },
    tick() {
      ticketing.expireReservations();
      const observedAt = clock();
      const recent = healthSamples.filter(sample => observedAt - sample.at <= 30_000);
      const latencies = recent.map(sample => sample.latencyMs).sort((a, b) => a - b);
      const checkoutP95Ms = latencies[Math.ceil(latencies.length * 0.95) - 1] ?? 0;
      const checkoutErrorRate = recent.filter(sample => sample.failed).length / (recent.length || 1);
      for (const event of catalog.listPublished()) {
        if (event.saleState === 'QUEUED') {
          ticketing.tickAdaptiveAdmissions(event.eventId, {
            operatorRatePerSecond: 15, merchantRatePerSecond: 15,
            health: { observedAt, checkoutP95Ms, checkoutErrorRate, ...ticketing.paymentPressure(event.eventId) }
          });
        }
      }
    },
    clock, catalog, sessions, ticketing, audit, loginMail, publishable,
    listEvents(query: EventQuery) {
      const result = listEvents(catalog, query);
      return { ...result, items: result.items.map(publishable) };
    },
    recommend(preferences: Preferences) {
      return recommend(catalog.listPublished().map(publishable), preferences);
    }
  };
}

export type LocalPlatform = ReturnType<typeof createLocalPlatform>;
