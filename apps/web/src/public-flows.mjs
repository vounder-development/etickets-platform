import { createElement as h, cloneElement, Children } from "react";
import { ApiError, mutate, request, resourceLink } from "./api";
import { eventHref, eventPath, imageIn, money, plainText, presentDate, report, value } from "./view-data.mjs";

const typeByIndex = [undefined, "FESTIVAL", "CONCERT", "SHOW", "SPORT", "EXPERIENCE"];
const typeLabels = { FESTIVAL: "FESTIVAL", CONCERT: "CONCERT", SHOW: "SPECTACOL", SPORT: "SPORT", EXPERIENCE: "EXPERIENȚĂ" };
const saleLabels = { OPEN: "În vânzare", QUEUED: "În vânzare", PAUSED: "În pauză", SCHEDULED: "În curând", SOLD_OUT: "Epuizat", CLOSED: "Vânzare închisă" };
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
    const result = await request(`/events${query.size ? "?" + query : ""}`, board.abort.signal);
    if (requestNumber !== board.catalogRequest) return;
    const items = append ? [...board.resources.items, ...result.items] : result.items;
    board.updateResources({ items, nextCursor: result.nextCursor, error: undefined });
  } catch (error) {
    if (query.size) report(board, error);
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
  void loadCatalog(board, query);
}

export function mountPublic(board) {
  const route = board.props.route;
  const query = catalogQuery();
  if (route === "evenimente") {
    const type = query.get("type");
    const designTypes = ["all", "festivaluri", "concerte", "teatru", "sport", "altele"];
    if (typeByIndex.includes(type) && board.state.type) board.setState({ type: designTypes[typeByIndex.indexOf(type)] });
    board.updateResources({ query });
    void loadCatalog(board, query);
  }

  if (route === "event") {
    const slug = query.get("slug") ?? "tideline";
    request(eventPath(slug), board.abort.signal)
      .then((event) => {
        if (event.offers.length && !event.offers.some(({ offerId }) => offerId === board.state.offer)) {
          const offer = event.offers[0];
          board.setState({ offer: offer.offerId, qty: 1 });
        }
        board.updateResources({ event });
      })
      .catch((error) => {
        if (error instanceof ApiError && error.status === 404 && slug !== "tideline") report(board, error, true);
      });
  }
}

function catalogValues(board, values) {
  if (!values.events) return values;
  const items = board.resources.items;
  const overrides = {
    types: values.types.map((type, index) => ({
      ...type,
      pick: () => { type.pick(); searchCatalog(board, typeByIndex[index]); },
    })),
    clear: () => { values.clear(); searchCatalog(board); },
  };
  if (!items) return { ...values, ...overrides };
  const reference = new Map(values.events.map((card) => [card.img.slice(1), card]));
  const events = items.map((item, index) => {
    const original = reference.get(item.image);
    const sticker = original?.sticker ?? (["SOLD_OUT", "SCHEDULED"].includes(item.saleState) ? saleLabels[item.saleState] : "");
    const prices = item.offers.filter(({ availability }) => availability > 0).map(({ unitPriceMinor }) => unitPriceMinor);
    return {
      ...original,
      key: item.eventId,
      slug: item.slug,
      img: item.image,
      poster: original?.poster ?? item.name.toLocaleLowerCase("ro-RO"),
      titleStyle: original?.titleStyle ?? "position:absolute;inset:16px 18px auto;color:#DFE5EB;font:800 38px/.9 Unbounded,system-ui;text-shadow:0 2px 12px #111217",
      hasSticker: Boolean(sticker),
      sticker,
      meta: original?.meta ?? `${typeLabels[item.type]} · ${presentDate(item.startAt, item.timeZone)}`,
      name: item.name,
      place: original?.place ?? (item.city === item.venue ? item.city : `${item.venue}, ${item.city}`),
      price: prices.length ? `de la ${money(Math.min(...prices))}` : original?.price ?? saleLabels[item.saleState],
      delay: `animation-delay:${index * 45}ms`,
    };
  });
  return {
    ...values,
    ...overrides,
    events,
    countLabel: `${events.length} ${events.length === 1 ? "EVENIMENT" : "EVENIMENTE"}`,
  };
}

function eventValues(board, values) {
  const event = board.resources.event;
  if (!event || !values.offers) return values;
  const templates = values.offers;
  const selected = event.offers.find(({ offerId }) => offerId === board.state.offer) ?? event.offers[0];
  const qty = selected ? Math.min(board.state.qty, selected.maxQuantity, Math.max(1, selected.availability)) : 0;
  const offers = event.offers.map((offer) => {
    const checked = offer.offerId === selected?.offerId;
    const original = templates.find(({ id }) => id === offer.offerId);
    const look = templates.find((item) => Boolean(item.checked) === checked) ?? templates[0] ?? {};
    return {
      ...look,
      ...offer,
      id: offer.offerId,
      kind: event.slug === "tideline" ? original?.kind : undefined,
      benefits: event.slug === "tideline" ? original?.benefits ?? offer.description : offer.description,
      benefit: event.slug === "tideline" ? original?.benefit ?? offer.description : offer.description,
      lei: offer.unitPriceMinor / 100,
      price: money(offer.unitPriceMinor),
      checked,
      pick: () => board.setState({ offer: offer.offerId }),
    };
  });
  const livePrice = selected?.unitPriceMinor;
  const refPrice = templates.find(({ id }) => id === selected?.offerId)?.lei;
  const keepAnimated = event.slug === "tideline" && refPrice * 100 === livePrice && values.qty === qty;
  return {
    ...values,
    offers,
    qty,
    qtyKey: `q${qty}`,
    inc: () => board.setState({ qty: Math.min(selected?.maxQuantity ?? 1, selected?.availability ?? 1, qty + 1) }),
    dec: () => board.setState({ qty: Math.max(1, qty - 1) }),
    total: keepAnimated ? values.total : (selected ? money(qty * selected.unitPriceMinor) : "—"),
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
        const recommendations = await mutate("/discovery/recommendations", preferences, { signal: board.abort.signal });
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
      short: original?.short ?? item.name.toLocaleLowerCase("ro-RO"),
      dates: original?.dates ?? presentDate(item.startAt),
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
    case "evenimente": return catalogValues(board, values);
    case "event": return eventValues(board, values);
    case "sheii": return sheiiValues(board, values);
    default: return values;
  }
}

function eventElement(board, tag, props, children) {
  const event = board.resources.event;
  if (!event) return { props, children };
  if (props.href === "/queue/") {
    const offer = event.offers.find(({ offerId }) => offerId === board.state.offer) ?? event.offers[0];
    if (!offer || !offer.availability || !["OPEN", "QUEUED"].includes(event.saleState)) {
      return { props: { ...props, href: undefined, "aria-disabled": true }, children: [saleLabels[event.saleState] ?? "Momentan indisponibil"] };
    }
    props.href = selectionHref({
      eventId: event.eventId,
      eventSlug: event.slug,
      offerId: offer.offerId,
      offerVersion: offer.version,
      quantity: Math.max(1, Math.min(board.state.qty, offer.maxQuantity, offer.availability)),
    });
  }
  if (event.slug === "tideline") return { props, children };
  if (props["aria-labelledby"] === "lu" || props["aria-labelledby"] === "bs") {
    const lineup = event.lineup.length ? h("p", null, event.lineup.join(" · ")) : null;
    return { props, children: [h("h2", { id: props["aria-labelledby"] }, props["aria-labelledby"] === "lu" ? "Line-up" : "Acces"), props["aria-labelledby"] === "lu" ? lineup : h("p", null, event.access.join(" "))] };
  }
  if (tag === "h1") return { props: { ...props, style: { ...props.style, fontSize: "clamp(38px, 8vw, 118px)", overflowWrap: "anywhere" } }, children: [event.name] };
  if (tag === "ul" && props["aria-label"] === "Pe scurt") {
    const pills = Children.toArray(children).filter((child) => child?.type === "li");
    const texts = [typeLabels[event.type], presentDate(event.startAt, event.timeZone), event.venue, saleLabels[event.saleState]];
    return { props, children: pills.map((pill, index) => cloneElement(pill, {}, texts[index])) };
  }
  if (tag === "img" && props.src?.includes("07df1ca")) return { props: { ...props, src: event.image, alt: event.name }, children };
  if (tag === "figcaption") return { props, children: [event.venue] };
  const text = plainText(children);
  if (text === "09—12.07 · VADU") return { props, children: [`${presentDate(event.startAt, event.timeZone)} · ${event.venue}`] };
  if (text === "DE LA 159 LEI · TAXE INCLUSE") {
    const min = Math.min(...event.offers.map((offer) => offer.unitPriceMinor));
    return { props, children: [Number.isFinite(min) ? `DE LA ${money(min).toUpperCase()} · TAXE INCLUSE` : saleLabels[event.saleState]] };
  }
  if (props.style?.backgroundImage?.includes("07df1ca")) {
    props.style = { ...props.style, backgroundImage: props.style.backgroundImage.replace(/\.\/assets\/07df1ca[a-f0-9]+\.webp/, event.image) };
  }
  return { props, children };
}

export function selectionHref({ eventId, eventSlug, offerId, offerVersion, quantity }) {
  return resourceLink("/queue/", { eventId, slug: eventSlug, offerId, offerVersion, quantity });
}

export function publicElement(board, tag, props, scope, children) {
  const route = board.props.route;
  if (route === "event") return eventElement(board, tag, props, children);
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
      if (props.id === "co2" && query?.get("city")) props.defaultValue = query.get("city");
      if (props.id === "cd2" && query?.get("from")) props.defaultValue = Object.keys(days).find((label) => days[label][0] === query.get("from"));
      props.onChange = () => searchCatalog(board, catalogQuery().get("type"));
    }
    if (tag === "input" && props.type === "search" && board.resources.query?.has("q")) {
      props.defaultValue = board.resources.query.get("q");
    }
    if (tag === "button" && plainText(children) === "Încarcă mai multe") {
      props.disabled = board.resources.items !== undefined && !board.resources.nextCursor;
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
