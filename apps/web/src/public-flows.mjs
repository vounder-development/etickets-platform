import { createElement as h, cloneElement, Children } from "react";
import { ApiError, resourceLink } from "./api";
import { publicApi } from "./api-client";
import { accessLabels, availableOffers, eventCard, eventDates, eventPlace, eventPrice, eventStatus, formatEventDate, officialEventUrl, typeLabels } from "./catalog-view";
import { homepageElement, homepageValues } from "./homepage.mjs";
import { coverProps, eventHref, imageIn, money, plainText, presentDate, report, value } from "./view-data.mjs";

const typeByIndex = [undefined, "FESTIVAL", "CONCERT", "SHOW", "SPORT", "EXPERIENCE"];
const days = { "Decembrie 2026": ["2026-12-01", "2026-12-31"], "Vara 2027": ["2027-06-01", "2027-08-31"] };
const fileToEvent = new Map(Object.entries({
  "491dc3782d106f753a814e6a65bbd5f6.webp": "livada-de-visini",
  "75c413d30dbd3f38e16e1feec69424e4.webp": "fara-filtru",
  "bb064a010f13705526a97263dc9bcc17.webp": "lupii-vs-corsarii",
  "33ee2b35ab7941cbf9a7af4d3830fd85.webp": "mira-sava",
  "d84a2bc7f69b1f5a88af541a0343770c.webp": "bloc-fest",
  "cdf941d623e932c0d84ff06ae2ffb484.webp": "campia-sonora",
  "534108905e6ff1d62609e347b3504948.webp": "tideline",
  "db11645716aa6ed00c835f5a78a44fc6.webp": "pulsar-weekend",
  "c2694ed7ebedd7ffa33633e6312fe331.webp": "neon-delta",
}));

function catalogQuery() {
  return new URLSearchParams(window.location.search);
}

async function loadCatalog(board, query, append = false) {
  const requestNumber = (board.catalogRequest ?? 0) + 1;
  board.catalogRequest = requestNumber;
  try {
    const result = await publicApi.events(query, board.abort.signal);
    if (requestNumber !== board.catalogRequest) return;
    const items = append ? [...board.resources.items, ...result.items] : result.items;
    const cities = [...new Set([...(board.resources.cities ?? []), ...result.items.map(({ city }) => city)])];
    board.updateResources({ items, cities, nextCursor: result.nextCursor, appliedQuery: query, error: undefined });
  } catch (error) {
    if (requestNumber === board.catalogRequest && query.size && board.props.route !== "") report(board, error);
  }
}

function searchCatalog(board, type) {
  const q = value(board, "cq2") || value(board, "cq");
  const city = value(board, "co2") || value(board, "co");
  const dates = days[value(board, "cd2") || value(board, "cd")] ?? [];
  const query = new URLSearchParams();
  if (q) query.set("q", q);
  if (city && city !== "Toate orașele") query.set("city", city);
  if (dates[0]) query.set("from", dates[0]);
  if (dates[1]) query.set("to", dates[1]);
  if (type) query.set("type", type);
  window.history.replaceState(null, "", query.size ? `/evenimente/?${query}` : "/evenimente/");
  board.updateResources({ query });
  void loadCatalog(board, query);
}

export function mountPublic(board) {
  const route = board.props.route;
  const query = catalogQuery();
  if (route === "") void loadCatalog(board, new URLSearchParams({ limit: "5" }));
  if (route === "evenimente") {
    const type = query.get("type");
    const designTypes = ["all", "festivaluri", "concerte", "teatru", "sport", "altele"];
    if (typeByIndex.includes(type) && board.state.type) board.setState({ type: designTypes[typeByIndex.indexOf(type)] });
    board.updateResources({ query });
    void loadCatalog(board, query);
  }

  if (route === "event") {
    const slug = query.get("slug") ?? "tideline";
    publicApi.event(slug, board.abort.signal)
      .then((event) => {
        if (board.abort.signal.aborted) return;
        const available = availableOffers(event);
        const preferred = available.find(({ offerId }) => offerId === board.state.offer);
        const selected = preferred ?? available[0];
        document.title = `${event.name} · EPS`;
        board.updateResources({
          event,
          selectedOfferId: selected?.offerId,
          quantity: preferred ? Math.min(board.state.qty, preferred.maxQuantity, preferred.availability) : 1,
        });
      })
      .catch((error) => {
        const missing = error instanceof ApiError && error.status === 404 && error.code === "NOT_FOUND";
        if (missing || slug !== "tideline") report(board, error, true);
      });
  }
}

function catalogValues(board, values) {
  if (!values.events) return values;
  const { items, nextCursor, appliedQuery } = board.resources;
  const filteredType = appliedQuery?.get("type");
  const types = values.types.map((type, index) => {
    const eventType = typeByIndex[index];
    const count = !items ? type.count : nextCursor || filteredType && eventType !== filteredType
      ? undefined : items.filter((event) => !eventType || event.type === eventType).length;
    return {
      ...type,
      count,
      pick: () => { type.pick(); searchCatalog(board, eventType); },
    };
  });
  const clear = () => { values.clear(); searchCatalog(board); };
  if (!items) return { ...values, types, clear };
  const looks = new Map(values.events.map((card) => [card.img.slice(1), card.titleStyle]));
  const events = items.map((event, index) => eventCard(event, index, looks.get(event.image)));
  return {
    ...values,
    types,
    clear,
    events,
    countLabel: `${events.length}${nextCursor ? "+" : ""} ${events.length === 1 && !nextCursor ? "EVENIMENT" : "EVENIMENTE"}`,
  };
}

function eventValues(board, values) {
  const { event, selectedOfferId, quantity } = board.resources;
  if (!event || !values.offers) return values;
  const available = availableOffers(event);
  const selected = available.find(({ offerId }) => offerId === selectedOfferId);
  const qty = selected ? Math.min(quantity, selected.maxQuantity, selected.availability) : 0;
  const active = new Set(available.map(({ offerId }) => offerId));
  const status = eventStatus(event);
  const offers = event.offers.map((offer) => {
    const checked = offer.offerId === selectedOfferId;
    const look = values.offers.find((item) => item.checked === checked) ?? values.offers[0];
    const unavailable = !active.has(offer.offerId);
    return {
      ...look,
      ...offer,
      id: offer.offerId,
      kind: accessLabels[offer.accessType],
      benefits: offer.description,
      limit: unavailable ? (status === "În vânzare" ? "Epuizat" : status) : `max. ${offer.maxQuantity} / comandă`,
      price: money(offer.unitPriceMinor),
      checked,
      unavailable,
      pick: () => board.updateResources({
        selectedOfferId: offer.offerId,
        quantity: Math.min(quantity, offer.maxQuantity, offer.availability),
      }),
    };
  });
  return {
    ...values,
    offers,
    qty: selected ? qty : "—",
    qtyKey: `q${qty}`,
    inc: () => selected && board.updateResources({ quantity: Math.min(selected.maxQuantity, selected.availability, qty + 1) }),
    dec: () => selected && board.updateResources({ quantity: Math.max(1, qty - 1) }),
    summary: selected ? `${qty} × ${selected.name} · ${money(selected.unitPriceMinor)}` : status,
    total: selected ? money(qty * selected.unitPriceMinor) : "—",
  };
}

function sheiiValues(board, values) {
  if (!values.budgetOpts) return values;
  const budgets = ["SARAC", "BOGAT", "UNLIMITED"];
  const options = values.budgetOpts.map((option, index) => ({
    ...option,
    pick: async () => {
      if (board.resources.recommending) return;
      const { genre, party } = board.state;
      const preferences = {
        genres: [genre],
        party: ({ solo: "SOLO", duo: "DUO", gang: "CREW" })[party],
        quantity: values.qty ?? (party === "gang" ? board.state.gang : party === "duo" ? 2 : 1),
        budget: budgets[index],
      };
      board.updateResources({ recommending: true, error: undefined });
      try {
        const recommendations = await publicApi.recommendations(preferences, board.abort.signal);
        board.updateResources({ recommendations, recommending: false });
        option.pick();
      } catch (error) {
        board.updateResources({ recommending: false });
        report(board, error);
      }
    },
  }));
  if (!board.resources.recommendations) return { ...values, budgetOpts: options };
  const recs = board.resources.recommendations.map((item, index) => {
    const original = values.recs.find(({ name }) => name === item.name) ?? values.recs[0];
    return {
      ...original,
      key: item.eventId,
      ...item,
      img: item.image,
      short: item.name.toLocaleLowerCase("ro-RO"),
      dates: presentDate(item.startAt),
      place: item.venue,
      why: item.reason,
      offer: item.offerName,
      qtyLine: `${item.quantity} × ${money(item.unitPriceMinor)}`,
      total: money(item.totalMinor),
      scratch: index === 0,
      hasNote: false,
      posterStyle: original?.posterStyle ?? "position:relative;height:120px;padding:16px 18px;display:flex;align-items:flex-end;overflow:hidden;background:#DFE5EB;color:#111217",
    };
  });
  return { ...values, budgetOpts: options, recs, empty: recs.length === 0 };
}

export function publicValues(board, values) {
  switch (board.props.route) {
    case "": return homepageValues(board, values);
    case "evenimente": return catalogValues(board, values);
    case "event": return eventValues(board, values);
    case "sheii": return sheiiValues(board, values);
    default: return values;
  }
}

const detailCard = {
  padding: 20,
  borderRadius: 24,
  background: "#1A1C23",
  border: "1px solid #2B2E38",
};
const detailGrid = { display: "grid", gap: 12 };

function eventSchedule(event) {
  if (!event.schedule.length) {
    return event.lineup.length ? h("p", { key: "artists", style: detailCard }, event.lineup.join(" · ")) : null;
  }
  const options = { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };
  return h("ul", { key: "schedule", style: { ...detailGrid, listStyle: "none", padding: 0, margin: 0 } },
    ...[...event.schedule].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)).map((entry, index) =>
      h("li", { key: index, style: { ...detailCard, display: "flex", flexWrap: "wrap", gap: "6px 20px", justifyContent: "space-between" } },
        h("strong", null, entry.artist),
        h("span", null, `${entry.stage} · ${formatEventDate(event, entry.startsAt, options)}`))),
  );
}

function eventAccess(event) {
  const access = [...event.access];
  if (event.policy.assignmentRequired) access.push("Biletele se asignează pe nume.");
  if (event.policy.onlineCheckInRequired) access.push("Este necesar check-in-ul online.");
  return access.map((info, index) => h("p", { key: `access-${index}`, style: { ...detailCard, margin: 0 } }, info));
}

function eventElement(board, tag, props, scope, children) {
  const { event, selectedOfferId, quantity } = board.resources;
  if (!event) return { props, children };
  const selected = availableOffers(event).find(({ offerId }) => offerId === selectedOfferId);
  const status = eventStatus(event);
  const officialUrl = officialEventUrl(event);
  const text = plainText(children);
  if (props.href === "/queue/") {
    if (!selected) {
      if (board.artboardName === "V2-Mobil-Eveniment") return null;
      return { tag: "span", props: { style: { ...props.style, background: "transparent", color: "#111217" } }, children: [status] };
    }
    props.href = selectionHref({
      eventId: event.eventId,
      eventSlug: event.slug,
      offerId: selected.offerId,
      offerVersion: selected.version,
      quantity: Math.min(quantity, selected.maxQuantity, selected.availability),
    });
  }
  if (tag === "input" && props.type === "radio") props.disabled = scope.o?.unavailable;
  if (props["data-eps-click"] === "inc") props.disabled = !selected || quantity >= Math.min(selected.maxQuantity, selected.availability);
  if (props["data-eps-click"] === "dec") props.disabled = !selected || quantity <= 1;
  if (props.href === "#oferte" && officialUrl) {
    const arrow = Children.toArray(children).find((child) => child?.type === "svg");
    return { props: { ...props, href: officialUrl, rel: "noreferrer" }, children: ["Site-ul organizatorului", arrow] };
  }
  if (props.href === "#oferte" && !selected) return null;
  if (props.id === "oferte" && officialUrl) return null;
  if (tag === "h1") {
    const fontSize = board.artboardName === "V2-Mobil-Eveniment" ? "clamp(32px, 10vw, 58px)" : "clamp(48px, 8vw, 150px)";
    return { props: { ...props, style: { ...props.style, fontSize, overflowWrap: "anywhere" } }, children: [event.name] };
  }
  if (tag === "ul" && props["aria-label"] === "Pe scurt") {
    const pills = Children.toArray(children).filter((child) => child?.type === "li");
    const texts = [typeLabels[event.type], eventDates(event), eventPlace(event), status];
    return { props, children: pills.map((pill, index) => cloneElement(pill, {}, texts[index])) };
  }
  if (tag === "img" && board.artboardName.startsWith("V2-")) {
    if (!event.image) return { tag: "span", props: coverProps(props.style), children: [] };
    return { props: { ...props, src: event.image, alt: event.name }, children };
  }
  if (tag === "figcaption") return { props, children: [eventPlace(event)] };
  if (!selected && props.id === "mo2") return { props, children: [officialUrl ? "detalii" : "bilete"] };
  if (!selected && text === "TAXE INCLUSE") return null;
  if (text === "09—12.07 · VADU") return { props, children: [`${eventDates(event)} · ${event.venue}`] };
  if (text === "DE LA 159 LEI · TAXE INCLUSE") return officialUrl ? null : { props, children: [eventPrice(event).toUpperCase()] };
  const section = props["aria-labelledby"];
  if (section === "lu" || section === "bs") {
    const [heading] = Children.toArray(children).filter((child) => child?.type === "h2");
    const content = section === "lu" ? [eventSchedule(event)] : eventAccess(event);
    if (section === "bs" && event.description) content.unshift(h("p", { key: "description" }, event.description));
    return content.some(Boolean) ? { props, children: [heading, ...content] } : null;
  }
  if (section === "mo2") {
    const detail = [
      event.description && h("p", { key: "description" }, event.description),
      eventSchedule(event),
      ...eventAccess(event),
    ];
    if (officialUrl) {
      const heading = Children.toArray(children).find((child) => child?.type === "div");
      const link = h("a", {
        key: "organizer-site",
        href: officialUrl,
        rel: "noreferrer",
        style: { alignSelf: "flex-start", padding: "12px 20px", borderRadius: 999, color: "#111217", background: "#DFE5EB", fontWeight: 700, textDecoration: "none" },
      }, "Site-ul organizatorului");
      return { props, children: [heading, link, ...detail] };
    }
    const statusText = !selected
      ? h("p", { key: "sale-status", role: "status", style: { margin: 0, color: "#B9C1CB" } }, status)
      : null;
    return { props, children: [...children, statusText, ...detail] };
  }
  if (!selected && board.artboardName === "V2-Mobil-Eveniment" &&
      tag === "div" && props.style?.position === "absolute" && props.style?.bottom?.startsWith("calc(10px")) return null;
  return { props, children };
}

export function selectionHref({ eventId, eventSlug, offerId, offerVersion, quantity }) {
  return resourceLink("/queue/", { eventId, slug: eventSlug, offerId, offerVersion, quantity });
}

export function publicElement(board, tag, props, scope, children) {
  const route = board.props.route;
  if (route === "event") return eventElement(board, tag, props, scope, children);
  if (tag === "img" && ((scope.e && !scope.e.img) || (scope.r && !scope.r.img))) {
    return { tag: "span", props: coverProps(props.style), children: [] };
  }
  if (route === "") {
    const view = homepageElement(board, tag, props, children);
    if (!view) return null;
    ({ props, children } = view);
  }
  if (props.href === "/event/") {
    const image = scope.e?.img ?? scope.r?.img ?? imageIn(children);
    const slug = scope.e?.slug ?? scope.r?.eventSlug ?? fileToEvent.get(image?.split("/").at(-1)) ?? "tideline";
    props.href = eventHref(slug);
  }
  if (route === "sheii" && props.href === "/queue/" && scope.r?.eventId) {
    props.href = selectionHref(scope.r);
  }
  if (route === "" && props.href === "/gate-ticket/") props.href = "/cont/";
  if (route === "" && tag === "form" && props.role === "search") {
    props.onSubmit = (event) => {
      event.preventDefault();
      const q = event.currentTarget.querySelector("input[type=search]")?.value.trim();
      window.location.assign(resourceLink("/evenimente/", { q: q || undefined }));
    };
  }
  if (route === "" && tag === "a" && props.href === "/evenimente/" && props["aria-label"] === "Caută") {
    props.onClick = (event) => {
      const form = event.currentTarget.closest("form");
      if (form) { event.preventDefault(); form.requestSubmit(); }
    };
  }
  if (route === "evenimente") {
    if (tag === "form") props.onSubmit = (event) => { event.preventDefault(); searchCatalog(board, catalogQuery().get("type")); };
    if (tag === "select") {
      const query = board.resources.query;
      props.onChange = () => searchCatalog(board, catalogQuery().get("type"));
      if (props.id === "co2") {
        const city = query?.get("city");
        if (board.resources.items) {
          const options = [...new Set([...board.resources.cities, ...(city ? [city] : [])])].sort((first, second) =>
            first.localeCompare(second, "ro-RO"));
          props.value = city ?? "Toate orașele";
          return {
            props,
            children: ["Toate orașele", ...options].map((name) => h("option", { key: name }, name)),
          };
        }
        if (city) props.defaultValue = city;
      }
      if (props.id === "cd2" && query?.get("from")) props.defaultValue = Object.keys(days).find((label) => days[label][0] === query.get("from"));
    }
    if (tag === "input" && props.type === "search" && board.resources.query?.has("q")) {
      props.defaultValue = board.resources.query.get("q");
    }
    if (tag === "ul" && board.resources.items?.length === 0 && props.style?.display === "grid") {
      const message = board.resources.appliedQuery?.size ? "Nu sunt evenimente care corespund filtrelor." : "Nu sunt încă evenimente publicate.";
      return { tag: "p", props: { role: "status", style: { margin: 0, color: "#B9C1CB" } }, children: [message] };
    }
    if (tag === "button" && plainText(children) === "Încarcă mai multe") {
      if (board.resources.items && !board.resources.nextCursor) return null;
      props.onClick = () => {
        if (!board.resources.nextCursor) return;
        const query = catalogQuery();
        query.set("cursor", board.resources.nextCursor);
        void loadCatalog(board, query, true);
      };
    }
  }
  return { props, children };
}
