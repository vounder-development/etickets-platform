import { randomUUID } from 'node:crypto';
import { createSquads } from '@eps/core/squads/application/squad';
import { createLocalSquadStore } from '../../../packages/adapters/local/src/squads.ts';
import type { LocalPlatform } from '../../../packages/bootstrap/src/local.ts';
import { squadDemoEvent } from '../../../packages/bootstrap/src/squad-demo-event.ts';

const people = [
  { email: 'ana@example.test', firstName: 'Ana', lastName: 'Ilie', reference: 'PULSE-041', initial: 12000 },
  { email: 'matei@example.test', firstName: 'Matei', lastName: 'Dinu', reference: 'PULSE-042', initial: 8500 },
  { email: 'ioana@example.test', firstName: 'Ioana', lastName: 'Radu', reference: 'PULSE-043', initial: 7000 },
];
const home = '/__local/squad-demo/';
const wallet = '/__local/squad-wallet/';
const amount = new Intl.NumberFormat('ro-RO', { style: 'currency', currency: 'RON' });
const currency = (minor: number) => amount.format(minor / 100);
const headers = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
};
const document = (title: string, content: string, status = 200) => new Response(`<!doctype html><html lang="ro">
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{background:#111217;color:#dfe5eb;font:16px/1.5 system-ui,sans-serif;margin:26px auto;max-width:620px;padding:0 16px}
h1{line-height:1.1}section,form{display:grid;gap:12px;background:#1a1c23;border:1px solid #373b46;border-radius:20px;padding:16px;margin:12px 0}
a{color:inherit}label{display:grid;gap:4px}button,input,select{min-height:44px;padding:6px 12px;border-radius:12px;border:1px solid #444854;background:#111217;color:inherit;font:inherit}
button{border-radius:999px;background:#dfe5eb;color:#111217;font-weight:700;cursor:pointer}form p{margin:0}</style>
<h1>${title}</h1>${content}</html>`, { status, headers });

function redirect(location: string, cookie?: string) {
  return new Response(null, { status: 303, headers: { ...headers, Location: location, ...(cookie ? { 'Set-Cookie': cookie } : {}) } });
}

export function createSquadDemo(platform: LocalPlatform, origin: string) {
  const store = createLocalSquadStore();
  const event = squadDemoEvent;
  const service = createSquads(store, async id => id === event.eventId ? platform.publishable(event) : undefined, platform.clock);
  const bands = new Map<string, { reference: string; balanceMinor: number }>();
  const receipts = new Map<string, string>();
  let pool = 30000;
  let processing = false;

  function signIn(person: typeof people[number]) {
    const { session } = platform.sessions.newSession();
    const state = platform.sessions.startSignIn(session, '/squad/', origin);
    const code = platform.sessions.sendChallenge(session, state, person.email);
    const proof = code && platform.sessions.verifyChallenge(session, state, code);
    const { customerId, verifiedEmail, sessionId } = session;
    if (!proof || !customerId || !verifiedEmail) throw new Error('Demo sign-in failed');
    return { actor: { customerId, verifiedEmail, sessionId }, cookie: proof.cookie };
  }

  async function seed() {
    const [ana, matei, ioana] = people.map(person => signIn(person).actor);
    const { id } = await service.create(ana, { name: 'Echipa Pulse', firstName: people[0].firstName, lastName: people[0].lastName }, 'demo-create-squad');
    const invitation = await service.invite(ana, id, 'demo-group-invitation');
    for (const [index, actor] of [ana, matei, ioana].entries()) {
      if (index > 0) await service.join(actor, { ...people[index], token: invitation.token });
      bands.set(actor.customerId, { reference: people[index].reference, balanceMinor: people[index].initial });
    }
    await service.chooseEvent(ana, id, event.eventId);
    const { artists } = await service.detail(ana, id);
    await service.vote(ana, id, [artists[0].id, artists[2].id, artists[5].id]);
    await service.vote(matei, id, [artists[0].id, artists[1].id, artists[2].id, artists[3].id]);
    await service.vote(ioana, id, [artists[0].id, artists[3].id, artists[4].id]);
    await service.meet(matei, id, {
      place: 'Lângă panoul Pulse, la Poarta Nord',
      at: new Date(Math.max(Date.parse(event.startAt) + 3600_000, platform.clock() + 900_000)).toISOString(),
      latitude: 44.4511, longitude: 26.0809,
    });
    await service.expense(ana, id, { description: 'Apă pentru grup (demo)', amountMinor: 2850,
      participants: [ana.customerId, matei.customerId, ioana.customerId] }, 'demo-expense-1');
    const { ticketing } = platform;
    ticketing.joinQueue(ana.sessionId, event.eventId);
    const held = ticketing.reserve(ana.sessionId, { eventId: event.eventId, offerId: 'general', offerVersion: 1, quantity: 3 }, 'demo-squad-reserve');
    const order = ticketing.startOrder(ana, { reservationId: held.reservationId, reservationVersion: held.version, buyer: {
      email: ana.verifiedEmail, firstName: people[0].firstName, lastName: people[0].lastName,
    } }, 'demo-squad-order');
    const [first] = ticketing.getOrderTickets(ana, order.orderId);
    ticketing.invite(ana, first.ticketId, { email: matei.verifiedEmail, version: first.version,
      attendee: { firstName: people[1].firstName, lastName: people[1].lastName } }, 'demo-ticket-invite');
    const mail = ticketing.readMail().find(item => item.kind === 'TICKET_INVITATION' && item.recipient === matei.verifiedEmail);
    if (!mail?.token) throw new Error('Demo ticket invitation was not generated');
    ticketing.claimInvitation(matei, mail.token, 'demo-ticket-claim');
    return id;
  }
  let initialized: Promise<string> | undefined;
  const ensure = () => initialized ??= seed();

  function myWristband(customerId: string) {
    return bands.get(customerId);
  }

  async function handle(request: Request) {
    const path = new URL(request.url).pathname;
    if (path !== home && path !== wallet) return;
    if (!['GET', 'POST'].includes(request.method)) return document('Metodă indisponibilă', '', 405);
    if (request.method === 'POST' && request.headers.get('Origin') !== origin) return document('Acțiunea nu este permisă', '', 403);
    if (path === home && request.method === 'GET') return document('Pulse în Parc · Demo Squad', `
      <p>Eveniment fictiv cu program, bilete, cozi și solduri simulate. Alege persoana cu care vrei să testezi.</p>
      <form method="post">
        ${people.map((person, index) => `<button name="person" value="${index}">${person.firstName} ${person.lastName}${index === 0 ? ' · a cumpărat biletele' : ''}</button>`).join('')}
      </form><p><a href="/event/?slug=${event.slug}">Vezi pagina evenimentului</a></p>`);
    const squadId = await ensure();
    const group = `/squad/?id=${squadId}`;
    if (path === home) {
      const fields = new URLSearchParams(await request.text());
      const choice = fields.get('person') ?? '';
      if (!/^[0-2]$/u.test(choice)) return document('Alege un participant din demo', '', 400);
      for (const [gate, minutes] of [['Poarta Nord', 5], ['Poarta Est', 13]] as const) {
        store.reportGate(event.eventId, { gate, minutes, reportedAt: platform.clock() });
      }
      return redirect(group, signIn(people[Number(choice)]).cookie);
    }
    const session = platform.sessions.read(request);
    if (!session?.customerId || !session.verifiedEmail) return redirect(home);
    const actor = { customerId: session.customerId, verifiedEmail: session.verifiedEmail };
    const band = bands.get(actor.customerId);
    if (!band) return redirect(home);
    if (request.method === 'GET') return showWallet(band, group);
    const fields = new URLSearchParams(await request.text());
    const value = Number(fields.get('sum')),
      minor = Math.round(value * 100), action = fields.get('action') ?? '', key = fields.get('key') ?? '';
    if (!Number.isSafeInteger(minor) || minor < 1 || minor > 100_000 || Math.abs(value * 100 - minor) > 0.000001 ||
        !['topup', 'pool', 'transfer', 'expense'].includes(action) || !/^[a-f0-9-]{36}$/u.test(key)) {
      return showWallet(band, group, 'Alege o sumă între 0,01 și 1.000 lei.', 400);
    }
    const receipt = actor.customerId + ':' + key;
    const fingerprint = `${action}:${minor}`;
    if (receipts.has(receipt)) return receipts.get(receipt) === fingerprint ? redirect(wallet)
      : showWallet(band, group, 'Cererea a fost deja folosită cu o altă sumă.', 409);
    if (processing) return showWallet(band, group, 'Se salvează o operație. Încearcă din nou.', 409);
    processing = true;
    try {
      if (action === 'topup') band.balanceMinor += minor;
      if (action === 'pool') pool += minor;
      if (action === 'transfer') {
        if (minor > pool) return showWallet(band, group, 'Fondul comun nu acoperă suma.', 409);
        pool -= minor;
        band.balanceMinor += minor;
      }
      if (action === 'expense') {
        if (minor > band.balanceMinor) return showWallet(band, group, 'Soldul brățării nu acoperă suma.', 409);
        const squad = await service.owned(actor, squadId);
        await service.expense(actor, squadId, { description: 'Consum din brățară (demo)', amountMinor: minor,
          participants: squad.members.map(member => member.id) }, key);
        band.balanceMinor -= minor;
      }
      receipts.set(receipt, fingerprint);
      return redirect(wallet);
    } catch { return showWallet(band, group, 'Operația nu a putut fi salvată.', 409); }
    finally { processing = false; }
  }

  function showWallet(band: { reference: string; balanceMinor: number }, group: string, error = '', status = 200) {
    return document('Brățara mea · Demo', `<p>Alimentările și cheltuielile folosesc lei simulați.</p>
      <section><strong>Brățară ${band.reference}</strong><span>Sold brățară <strong>${currency(band.balanceMinor)}</strong></span>
        <span>Fond comun <strong>${currency(pool)}</strong></span></section>
      ${error ? `<p role="alert">${error}</p>` : ''}
      <form method="post">
        <input type="hidden" name="key" value="${randomUUID()}">
        <label>Operație<select name="action">
          <option value="topup">Alimentează brățara</option><option value="pool">Adaugă la fondul comun</option>
          <option value="transfer">Mută din fondul comun în brățară</option><option value="expense">Plătește din brățară și împarte cheltuiala</option>
        </select></label>
        <label>Sumă în lei<input name="sum" type="number" min="0.01" max="1000" step="0.01" inputmode="decimal" required></label>
        <button>Confirmă operația de test</button>
      </form><p><a href="${group}&amp;tab=expenses">Vezi split-ul în Squad</a> · <a href="/cont/">Înapoi la cont</a> · <a href="${home}">Schimbă participantul</a></p>`, status);
  }

  return { store, handle, myWristband };
}
