import { Sheet } from "./sheet";

const links = [
  { route: "", href: "/", label: "Acasă" },
  { route: "evenimente", href: "/evenimente/", label: "Evenimente" },
  { route: "sheii", href: "/sheii/", label: "Sheii" },
  { route: "squad", href: "/squad/", label: "Squad" },
] as const;

const eventRoutes = new Set(["event", "queue", "checkout", "payment-verification", "payment-confirmed"]);
const ticketRoutes = new Set(["order", "ticket", "gate-ticket", "find-order", "ticket-invitation", "order-access", "ticket-access"]);

export function SiteNavigation({ route }: { route: string }) {
  const tabs = links.map((link) => (
    <a
      key={link.route}
      href={link.href}
      aria-current={route === link.route ? "page" : eventRoutes.has(route) && link.route === "evenimente" ? "location" : undefined}
    >
      {link.label}
    </a>
  ));
  return (
    <header className="eps-site-nav">
      <a className="eps-site-nav-logo" href="/" aria-label="EPS, pagina principală">
        eps<span aria-hidden="true" />
      </a>
      <nav className="eps-site-nav-tabs" aria-label="Navigație principală">
        {tabs}
      </nav>
      <a href="/cont/" className="eps-site-nav-tickets" aria-current={route === "cont" ? "page" : ticketRoutes.has(route) ? "location" : undefined}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z" />
        </svg>
        Biletele mele
      </a>
      <div className="eps-site-nav-mobile">
        <Sheet title="Meniu" triggerClassName="eps-site-nav-trigger" mobileOnly
          trigger={<><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg><span className="eps-sr-only">Meniu</span></>}>
          <nav className="eps-mobile-menu-links" aria-label="Navigație principală">
            {tabs}
            <a href="/cont/" aria-current={route === "cont" ? "page" : ticketRoutes.has(route) ? "location" : undefined}>Biletele mele</a>
          </nav>
        </Sheet>
      </div>
    </header>
  );
}
