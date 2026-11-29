export const routes = {
  "": { electric: ["V2-Home", "V2-Mobil-Home"], poster: ["Main", "Mobil-Home"] },
  evenimente: { electric: ["V2-Catalog"], poster: ["Catalog"] },
  event: { electric: ["V2-Eveniment", "V2-Mobil-Eveniment"], poster: ["Eveniment", "Mobil-Eveniment"] },
  sheii: { electric: ["V2-Sheii"], poster: ["Sheii-Quiz"] },
  "sheii-results": { electric: ["V2-Sheii"], poster: ["Sheii-Rezultate"], posterOnly: true },
  queue: { electric: ["V2-Coada"], poster: ["Coada"] },
  checkout: { electric: ["V2-Checkout"], poster: ["Checkout"] },
  "payment-verification": { electric: ["V2-Plata-Verificare"], poster: ["Plata-Verificare"] },
  "payment-confirmed": { electric: ["V2-Plata-Confirmata"], poster: ["Plata-Confirmata"] },
  cont: { electric: ["V2-Cont"], poster: ["Cont"] },
  order: { electric: ["V2-Comanda-Bilete"], poster: ["Comanda-Bilete"] },
  ticket: { electric: ["V2-Bilet-QR"], poster: ["Bilet-QR"] },
  "gate-ticket": { electric: ["V2-Bilet"], poster: ["Bilet-QR"], electricOnly: true },
  "find-order": { electric: ["V2-Gaseste-Comanda"], poster: ["Gaseste-Comanda"] },
  "ticket-invitation": { electric: ["V2-Invitatie"], poster: ["Invitatie"] },
  "order-access": { access: true },
  "ticket-access": { access: true },
};

export function routePath(route) {
  return route ? `/${route}/` : "/";
}

const referenceRoutes = new Map();
for (const [route, definition] of Object.entries(routes)) {
  if (definition.access) continue;
  for (const artboard of [...definition.electric, ...definition.poster]) {
    referenceRoutes.set(`${artboard}.dc.html`, routePath(route));
  }
}
referenceRoutes.set("Bilet-QR.dc.html", "/ticket/");

export function originalLink(href) {
  return referenceRoutes.get(href) ?? href;
}
