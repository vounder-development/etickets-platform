import { normalizedEmail } from '@eps/core/commerce/domain/ticketing';
import type { LocalPlatform } from '../../../packages/bootstrap/src/local.ts';

const htmlHeaders = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff'
};
const escape = (text: string) => text.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const html = (title: string, content: string, status = 200, form = false) => new Response(
  `<!doctype html><html lang="ro"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><h1>${escape(title)}</h1>${content}</html>`,
  { status, headers: form ? { ...htmlHeaders, 'Referrer-Policy': 'same-origin' } : htmlHeaders }
);
const redirect = (location: string) => new Response(null, { status: 303, headers: { ...htmlHeaders, Location: location } });
const unavailable = () => html('Resursa nu este disponibilă', '', 404);

export function createLocalTools(platform: LocalPlatform, origin: string, startQueue?: (visitors: number, admissions: number) => string) {
  const { sessions, ticketing } = platform;
  return async (request: Request) => {
    const url = new URL(request.url);
    const method = request.method;
    if (method === 'POST' && request.headers.get('Origin') !== origin) return html('Acțiunea nu este permisă', '', 403);

    if (startQueue && url.pathname === '/__local/queue/') {
      if (method === 'GET') return html('Simulare coadă', `<p>Urmărești poziția ta în coadă până când se deschide checkoutul.</p>
        <form method="post">
          <p><label>Vizitatori înaintea ta <input type="number" name="visitors" min="1" max="100" value="4" required></label></p>
          <p><label>Vizitatori admiși la fiecare 5 secunde <input type="number" name="admissions" min="1" max="10" value="1" required></label></p>
          <button>Pornește simularea</button>
        </form>`, 200, true);
      if (method === 'POST') {
        const values = new URLSearchParams(await request.text());
        const visitors = Number(values.get('visitors'));
        const admissions = Number(values.get('admissions'));
        if (!Number.isInteger(visitors) || visitors < 1 || visitors > 100 || !Number.isInteger(admissions) || admissions < 1 || admissions > 10) {
          return html('Alege între 1 și 100 de vizitatori și între 1 și 10 admiteri.', '<a href="/__local/queue/">Înapoi</a>', 400);
        }
        return redirect(startQueue(visitors, admissions));
      }
    }

    if (url.pathname === '/__local/inbox/' && method === 'GET') {
      const ticketMail = ticketing.readMail().map(entry => ({
        recipient: entry.recipient, label: entry.kind, createdAt: Date.parse(entry.createdAt),
        path: entry.path && entry.token ? entry.path.split('#')[0] + '#token=' + encodeURIComponent(entry.token) : entry.path
      }));
      const loginMail = platform.loginMail.map(entry => ({ ...entry, label: 'Verificare e-mail' }));
      const messages = [...ticketMail, ...loginMail].sort((a, b) => b.createdAt - a.createdAt);
      return html('Inbox local', `<ol>${messages.map(({ recipient, label, path }) =>
        `<li>${escape(recipient)} · ${escape(label)}${path ? ` · <a href="${escape(path)}">Deschide</a>` : ''}</li>`).join('')}</ol>`);
    }

    if (url.pathname === '/__local/sign-in/') {
      const state = url.searchParams.get('state') ?? '';
      const current = sessions.read(request);
      if (!current || !/^[a-zA-Z0-9_-]{43}$/.test(state)) return unavailable();
      if (method === 'GET') {
        return html('Cont EPS · simulator local', '<form method="post"><label>Adresa de e-mail <input type="email" name="email" required></label> <button>Trimite linkul</button></form>', 200, true);
      }
      if (method === 'POST') {
        try {
          const fields = new URLSearchParams(await request.text());
          const recipient = normalizedEmail(fields.get('email') ?? '');
          const code = sessions.sendChallenge(current, state, recipient);
          if (!code) return unavailable();
          platform.loginMail.push({ recipient, path: `/v1/auth/callback?state=${state}&code=${code}`, createdAt: platform.clock() });
          return redirect('/__local/inbox/');
        } catch {
          return html('Adresa de e-mail este invalidă', '', 400);
        }
      }
    }

    const mockPayment = url.pathname.match(/^\/__local\/pay\/([A-Za-z0-9_-]{24,200})$/);
    if (mockPayment) {
      const token = mockPayment[1];
      try {
        const payment = ticketing.getSimulatedPayment(token);
        if (!payment) return unavailable();
        if (method === 'GET') return html('Plată simulată', `<p>${(payment.amountMinor / 100).toLocaleString('ro-RO')} lei</p>
          <form method="post"><button name="outcome" value="CAPTURED">Confirmă plata</button>
          <button name="outcome" value="AUTHORIZED">Întârzie confirmarea</button>
          <button name="outcome" value="REFUSED">Respinge plata</button></form>`, 200, true);
        if (method === 'POST') {
          const fields = new URLSearchParams(await request.text());
          const outcome = fields.get('outcome');
          if (outcome !== 'CAPTURED' && outcome !== 'AUTHORIZED' && outcome !== 'REFUSED') return unavailable();
          ticketing.simulatePayment(token, outcome);
          if (outcome === 'AUTHORIZED') setTimeout(() => {
            try { ticketing.simulatePayment(token, 'CAPTURED'); } catch { /* The attempt was finalized meanwhile. */ }
          }, 8000).unref();
          return redirect(`/payment-verification/?id=${encodeURIComponent(payment.orderId)}`);
        }
      } catch {
        return unavailable();
      }
    }
    return unavailable();
  };
}
