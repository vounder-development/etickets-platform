import { createElement as h, cloneElement, Children, Fragment } from "react";
import { ApiError, resourceLink } from "./api";
import { publicApi } from "./api-client";
import { accessLabels, availableOffers, eventDates, eventPlace, eventPrice, eventStatus, hasProgrammeArtwork, typeLabels } from "./catalog-view";
import { catalogElement, catalogValues, mountCatalog } from "./catalog-interaction.mjs";
import { homepageElement, homepageValues } from "./homepage.mjs";
import { programmeAnchor, programmeContent, programmeProps } from "./event-programme.mjs";
import { sheiiElement, sheiiValues } from "./sheii.mjs";
import { coverProps, eventHref, imageIn, money, plainText, report, selectionHref } from "./view-data.mjs";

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

export function mountPublic(board) {
  const route = board.props.route;
  const query = new URLSearchParams(window.location.search);
  if (route === "") {
    publicApi.events(new URLSearchParams({ limit: "5" }), board.abort.signal)
      .then(({ items }) => board.updateResources({ items }))
      .catch(() => undefined);
  }
  if (route === "evenimente" && board.artboardName === "V2-Catalog") mountCatalog(board);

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
      limit: unavailable ? (status === "În vânzare" ? "Indisponibil momentan" : status) : `max. ${offer.maxQuantity} / comandă`,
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

export function publicValues(board, values) {
  switch (board.props.route) {
    case "": return homepageValues(board, values);
    case "evenimente": return board.artboardName === "V2-Catalog" ? catalogValues(board, values) : values;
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
function eventAccess(event) {
  const access = [...event.access];
  if (event.policy.assignmentRequired) access.push("Biletele se asignează pe nume.");
  if (event.policy.onlineCheckInRequired) access.push("Este necesar check-in-ul online.");
  return access.map((info, index) => h("p", { key: `access-${index}`, style: { ...detailCard, margin: 0 } }, info));
}

const ticketCount = new Intl.NumberFormat("ro-RO");
const ticketPlural = new Intl.PluralRules("ro-RO");
const ticketUnits = { one: "bilet", few: "bilete", other: "de bilete" };
const hasAllocation = ({ capacity }) => Number.isSafeInteger(capacity) && capacity > 0;

function programmeTickets(options) {
  return h(Fragment, { key: "ticket-options" },
    options.some(hasAllocation) && h("p", { className: "eps-ticket-options-note" }, "Vânzarea EPS este închisă."),
    h("ul", { className: "eps-ticket-options", "aria-label": "Tipuri de bilete" },
      options.map((option, index) => {
        const { name, description, capacity } = option;
        return h("li", { key: `${index}:${name}` },
          h("h3", null, name),
          description && h("p", null, description),
          hasAllocation(option) && h("p", { className: "eps-ticket-allocation" },
            `Alocare EPS · ${ticketCount.format(capacity)} ${ticketUnits[ticketPlural.select(capacity)]}`),
        );
      }),
    ),
  );
}

function eventElement(board, tag, props, scope, children) {
  const mobile = board.artboardName === "V2-Mobil-Eveniment";
  if (board.artboardName === "V2-Eveniment" && tag === "div" &&
      Children.toArray(children).some((child) => child.props?.["aria-label"] === "EPS, pagina principală")) return null;
  if (mobile && tag === "a" && props["aria-label"] === "Înapoi") return null;
  const { event, selectedOfferId, quantity } = board.resources;
  const selected = event && availableOffers(event).find(({ offerId }) => offerId === selectedOfferId);
  if (mobile && tag === "div") {
    const { style } = props;
    if (props.className === "eps-frame") {
      return { props: { ...props, style: { ...style, width: "100%", height: "auto", overflow: "visible" } }, children };
    }
    if (style?.overflowY === "auto") {
      return { props: { ...props, style: { paddingBottom: selected ? 110 : 0 } }, children };
    }
    if (style?.position === "absolute" && style.bottom?.startsWith("calc(10px")) {
      if (!selected) return null;
      return { props: { ...props, className: "eps-mobile-event-purchase", style: { ...style, position: "fixed" } }, children };
    }
  }
  if (mobile && tag === "header") {
    return { tag: "div", props: { ...props, style: { ...props.style, justifyContent: "flex-end" } }, children };
  }
  const section = props["aria-labelledby"];
  const text = plainText(children);
  const prototypePrice = text === "DE LA 159 LEI · TAXE INCLUSE";
  if (!event) {
    const offerContent = props.id === "oferte" || section === "mo2" || props.href === "#oferte" || props.href === "/queue/";
    const saleStatus = tag === "li" && /^●\s*În vânzare$/.test(text);
    return offerContent || saleStatus || prototypePrice || section === "lu" ? null : { props, children };
  }
  const programmeArtwork = hasProgrammeArtwork(event);
  const status = eventStatus(event);
  const programme = event.programmeOnly;
  const ticketOptions = programme && event.ticketOptions?.length ? event.ticketOptions : undefined;
  const programmeId = programmeAnchor(mobile);
  if (props.href === "/queue/") {
    if (!selected) {
      if (mobile) return null;
      return { tag: "span", props: { style: { ...props.style, background: "transparent", color: "#111217" } }, children: [status] };
    }
    props.href = selectionHref({
      eventId: event.eventId,
      eventSlug: event.slug,
      offerId: selected.offerId,
      offerVersion: selected.version,
      quantity: Math.min(quantity, selected.maxQuantity, selected.availability),
    });
    if (board.artboardName.startsWith("V2-")) {
      const arrow = Children.toArray(children).find((child) => child.type === "svg");
      if (mobile) {
        props["aria-label"] = undefined;
        props.className = `${props.className} eps-mobile-add-to-cart`;
        props.style = { ...props.style, width: "auto", flex: "0 1 auto", borderRadius: 999 };
      }
      return { props, children: ["Adaugă în coș", arrow] };
    }
  }
  if (tag === "input" && props.type === "radio") props.disabled = scope.o?.unavailable;
  if (props["data-eps-click"] === "inc") props.disabled = !selected || quantity >= Math.min(selected.maxQuantity, selected.availability);
  if (props["data-eps-click"] === "dec") props.disabled = !selected || quantity <= 1;
  if (props.href === "#oferte" && programme) {
    const arrow = Children.toArray(children).find((child) => child?.type === "svg");
    return ticketOptions
      ? { props, children: ["Vezi biletele", arrow] }
      : { props: { ...props, href: `#${programmeId}` }, children: ["Program și artiști", arrow] };
  }
  if (props.href === "#oferte" && !selected) return null;
  if (props.id === "oferte" && programme) {
    if (!ticketOptions) return null;
    const headingRow = Children.toArray(children).find((child) => child?.type === "div");
    const heading = Children.toArray(headingRow?.props.children).find((child) => child?.type === "h2");
    return { props, children: [heading, programmeTickets(ticketOptions)] };
  }
  if (tag === "h1") {
    const fontSize = mobile ? "clamp(32px, 15vw, 58px)" : "clamp(48px, 8vw, 150px)";
    const artworkHeading = mobile && programmeArtwork
      ? { position: "static", padding: "12px 16px 0", lineHeight: 1, fontSize: "clamp(30px, 9vw, 46px)" } : {};
    const period = mobile && Children.toArray(children).find((child) => child?.props?.["aria-hidden"]);
    return { props: { ...props, style: { ...props.style, fontSize, overflowWrap: "anywhere", ...artworkHeading } }, children: [event.name, period] };
  }
  if (tag === "ul" && props["aria-label"] === "Pe scurt") {
    const pills = Children.toArray(children).filter((child) => child?.type === "li");
    const texts = [typeLabels[event.type], eventDates(event), eventPlace(event), status];
    return { props, children: pills.map((pill, index) => cloneElement(pill, {}, texts[index])) };
  }
  if (tag === "img" && board.artboardName.startsWith("V2-")) {
    if (!event.image) return { tag: "span", props: coverProps(props.style), children: [] };
    const posterStyle = !programmeArtwork ? {} : mobile
      ? { position: "static", display: "block", width: "100%", height: 270, objectFit: "contain", objectPosition: "center" }
      : { objectFit: "contain" };
    return { props: { ...props, src: event.image, alt: "", style: { ...props.style, ...posterStyle } }, children };
  }
  if (mobile && programmeArtwork && tag === "div" && props.style?.height === "270px") {
    const heading = Children.toArray(children).find((child) => child.type === "h1");
    if (heading) {
      const [image, metadata] = ["img", "div"].map((type) => Children.toArray(children).find((child) => child.type === type));
      return { props: { ...props, style: { ...props.style, height: "auto" } }, children: [metadata, image, heading] };
    }
  }
  if (tag === "figcaption") return { props, children: [eventPlace(event)] };
  if (!selected && props.id === "mo2") return { props, children: [programme && !ticketOptions ? "detalii" : "bilete"] };
  if (!selected && text === "TAXE INCLUSE") return null;
  if (text === "09—12.07 · VADU") return { props, children: [`${eventDates(event)} · ${event.city}`] };
  if (prototypePrice) return programme ? null : { props, children: [eventPrice(event).toUpperCase()] };
  const hasProgramme = programme || event.lineup.length || event.schedule.length;
  if (section === "lu") {
    return hasProgramme ? { props: programmeProps(programmeId), children: programmeContent(event, programmeId, mobile) } : null;
  }
  if (section === "bs") {
    const [heading] = Children.toArray(children).filter((child) => child?.type === "h2");
    const content = eventAccess(event);
    if (event.description) content.unshift(h("p", { key: "description" }, event.description));
    return content.length ? { props, children: [heading, ...content] } : null;
  }
  if (section === "mo2") {
    const details = [
      event.description && h("p", { key: "description" }, event.description),
      ...eventAccess(event),
    ];
    const localProgramme = hasProgramme
      ? h("section", { key: "programme", ...programmeProps(programmeId) }, programmeContent(event, programmeId, mobile))
      : null;
    if (programme) {
      const heading = Children.toArray(children).find((child) => child?.type === "div");
      const link = h("a", { key: "programme-link", href: `#${programmeId}`, className: "eps-programme-link" }, "Program și artiști");
      return { props, children: [heading, link, ticketOptions && programmeTickets(ticketOptions), ...details, localProgramme] };
    }
    const statusText = !selected
      ? h("p", { key: "sale-status", role: "status", style: { margin: 0, color: "#B9C1CB" } }, status)
      : null;
    return { props, children: [...children, statusText, ...details, localProgramme] };
  }
  return { props, children };
}

export function publicElement(board, tag, props, scope, children) {
  const route = board.props.route;
  if (tag === "header" && ["V2-Home", "V2-Mobil-Home", "V2-Catalog"].includes(board.artboardName)) return null;
  if (route === "event") return eventElement(board, tag, props, scope, children);
  if (tag === "img" && ((scope.e && !scope.e.img) || (scope.r && !scope.r.img))) {
    return { tag: "span", props: coverProps(props.style), children: [] };
  }
  if (route === "sheii") {
    const view = sheiiElement(board, tag, props, scope, children);
    if (!view) return null;
    if (view.tag) return view;
    ({ props, children } = view);
  }
  if (tag === "img" && scope.e?.slug) {
    props.loading = "lazy";
    props.decoding = "async";
    if (scope.e.programmeArtwork) props.style = { ...props.style, objectFit: "contain" };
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
  if (route === "evenimente" && board.artboardName === "V2-Catalog") return catalogElement(board, tag, props, children);
  return { props, children };
}
