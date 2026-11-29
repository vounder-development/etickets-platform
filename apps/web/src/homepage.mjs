import { Children, cloneElement, createElement as h, isValidElement } from "react";
import { resourceLink } from "./api";
import { eventCard, eventDates, eventPlace, eventPrice, eventStatus, hasProgrammeArtwork, saleIsActive, typeLabels } from "./catalog-view";
import { coverProps, eventHref, plainText } from "./view-data.mjs";

const categories = {
  festivaluri: "FESTIVAL",
  concerte: "CONCERT",
  "teatru & stand-up": "SHOW",
  teatru: "SHOW",
  sport: "SPORT",
  altele: "EXPERIENCE",
};

const nodes = (children) => Children.toArray(children).filter(isValidElement);
const emptyCatalog = () => h("p", { key: "catalog-empty", role: "status", style: { color: "#B9C1CB", margin: 0 } }, "Nu sunt încă evenimente publicate.");

export function homepageValues(board, values) {
  if (!board.resources.items || !values.events) return values;
  return {
    ...values,
    events: board.resources.items.slice(1, 5).map((event, index) => eventCard(event, index)),
  };
}

function featuredContent(children, event) {
  return Children.map(children, (child) => {
    if (!isValidElement(child)) return child;
    if (child.type === "img") {
      return event.image ? cloneElement(child, { src: event.image }) : h("span", coverProps(child.props.style));
    }
    const text = plainText(child.props.children);
    if (text === "Festival · ed. 04") return cloneElement(child, {}, typeLabels[event.type]);
    if (text === "09—12.07" || text === "09—12.07.2027") return cloneElement(child, {}, eventDates(event));
    if (text === "tideline") {
      return cloneElement(child, {
        style: { ...child.props.style, fontSize: "clamp(36px, 5vw, 70px)", overflowWrap: "anywhere" },
      }, event.name);
    }
    if (text === "Tideline 2027") return cloneElement(child, {}, event.name);
    if (text === "Plaja Vadu, Constanța") return cloneElement(child, {}, eventPlace(event));
    if (text === "de la 159 lei") return cloneElement(child, {}, eventPrice(event), ...nodes(child.props.children));
    if (child.props.className === "sticker") {
      return saleIsActive(event) || event.programmeOnly ? null : cloneElement(child, {}, eventStatus(event));
    }
    return cloneElement(child, {}, featuredContent(child.props.children, event));
  });
}

function mobileCards(list, events) {
  const [item] = nodes(list.props.children);
  const [link] = nodes(item.props.children);
  const [poster, summary] = nodes(link.props.children);
  const [image] = nodes(poster.props.children);
  const fields = nodes(summary.props.children);
  return cloneElement(list, {}, events.slice(1, 4).map((event, index) => {
    const card = eventCard(event, index);
    return cloneElement(item, { key: event.eventId },
      cloneElement(link, { href: eventHref(card.slug) },
        cloneElement(poster, {}, card.img
          ? cloneElement(image, {
            src: card.img,
            loading: "lazy",
            decoding: "async",
            style: { ...image.props.style, objectFit: card.programmeArtwork ? "contain" : image.props.style.objectFit },
          })
          : h("span", coverProps(image.props.style))),
        cloneElement(summary, {}, fields.map((field, fieldIndex) =>
          cloneElement(field, {}, [card.meta, card.name, card.place, card.price][fieldIndex]))),
      ),
    );
  }));
}

function featuredArtwork(event, mobile) {
  const image = h("img", { key: "artwork", className: "eps-featured-artwork", src: event.image, alt: "" });
  return [
    mobile ? h("div", { key: "artwork-face", className: "eps-featured-artwork-face" }, image) : image,
    h("div", { key: "details", className: "eps-featured-artwork-details" },
      h("span", null, `${typeLabels[event.type]} · ${eventDates(event)}`),
      h("h2", null, event.name),
      h("span", null, eventPlace(event)),
    ),
  ];
}

export function homepageElement(board, tag, props, children) {
  const mobile = board.artboardName === "V2-Mobil-Home";
  if (mobile && props.className === "eps-frame") {
    props.style = { ...props.style, width: "100%", height: "auto", minHeight: "100vh" };
  }
  const items = board.resources.items;
  if (!items) return { props, children };
  if (tag === "p" && items.length && items.every((event) => event.programmeOnly) &&
      /biletele alese|biletele potrivite/i.test(plainText(children))) {
    return { props, children: ["Trei întrebări. Sheii îți arată evenimentele potrivite gusturilor tale."] };
  }

  if (tag === "a" && props.href === "/event/" && props["aria-label"]?.startsWith("Tideline 2027")) {
    const [featured] = items;
    if (!featured) return null;
    const link = { ...props, href: eventHref(featured.slug), "aria-label": featured.name };
    if (hasProgrammeArtwork(featured)) {
      return {
        props: { ...link, style: { ...link.style, padding: 0, overflow: "hidden" } },
        children: featuredArtwork(featured, mobile),
      };
    }
    return { props: link, children: featuredContent(children, featured) };
  }

  if (tag === "a" && props.href === "/evenimente/") {
    const type = categories[plainText(children).toLocaleLowerCase("ro-RO")];
    if (type) props.href = resourceLink("/evenimente/", { type });
  }

  if (tag === "div" && props.className === "marquee") {
    const [label, separator] = nodes(children);
    const messages = items.length
      ? items.slice(0, 5).map((event) => `${event.name} · ${eventDates(event)} · ${event.city}`)
      : ["festivaluri", "concerte", "teatru", "sport"];
    return {
      props,
      children: [...messages, ...messages].map((message, index) =>
        h("span", { key: index, style: { display: "inline-flex", alignItems: "center" } },
          cloneElement(label, {}, message), separator)),
    };
  }

  if (tag === "section" && props["aria-labelledby"] === "mnext") {
    const [heading, list] = nodes(children);
    if (!items.length) return { props, children: [heading, emptyCatalog()] };
    return { props, children: [heading, mobileCards(list, items)] };
  }

  if (tag === "section" && props["aria-labelledby"] === "next" && !items.length) {
    const [heading] = nodes(children);
    return { props, children: [heading, emptyCatalog()] };
  }

  return { props, children };
}
