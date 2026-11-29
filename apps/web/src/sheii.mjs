import { Children, createElement as h } from "react";
import { publicApi } from "./api-client";
import { eventDates, eventPlace } from "./catalog-view";
import { eventHref, money, plainText, presentDate, report, selectionHref } from "./view-data.mjs";

const budgets = ["SARAC", "BOGAT", "UNLIMITED"];

export function sheiiValues(board, values) {
  if (!values.budgetOpts) return values;
  const budgetOpts = values.budgetOpts.map((option, index) => ({
    ...option,
    pick: async () => {
      if (board.resources.recommending) return;
      const { genre, party } = board.state;
      board.updateResources({ recommending: true, error: undefined });
      try {
        const recommendations = await publicApi.recommendations({
          genres: [genre],
          party: ({ solo: "SOLO", duo: "DUO", gang: "CREW" })[party],
          quantity: values.qty,
          budget: budgets[index],
        }, board.abort.signal);
        board.updateResources({ recommendations, recommending: false });
        option.pick();
      } catch (error) {
        board.updateResources({ recommending: false });
        report(board, error);
      }
    },
  }));
  const bubble = values.step1 ? "Hai să găsim un eveniment potrivit. Alege ce vrei să asculți."
    : values.step2 ? "Bun gust. Câți mergeți?" : values.bubble;
  const recommendations = board.resources.recommendations;
  if (!recommendations) return { ...values, budgetOpts, bubble };
  const recs = recommendations.map((item, index) => {
    const programme = item.kind === "PROGRAMME";
    return {
      ...item,
      key: item.eventId,
      img: item.image,
      short: programme && item.image ? undefined : item.name.toLocaleLowerCase("ro-RO"),
      dates: programme ? eventDates(item) : presentDate(item.startAt),
      place: eventPlace(item),
      why: item.reason,
      offer: programme ? undefined : item.offerName,
      qtyLine: programme ? undefined : `${item.quantity} × ${money(item.unitPriceMinor)}`,
      total: programme ? undefined : money(item.totalMinor),
      scratch: index === 0,
      hasNote: false,
    };
  });
  return {
    ...values,
    budgetOpts,
    bubble,
    recs,
    empty: recs.length === 0,
    answersLine: recs.some(({ kind }) => kind === "PROGRAMME") ? values.answersLine.replace(/\s*·\s*[^·]+$/, "") : values.answersLine,
    restart: () => {
      board.updateResources({ recommendations: undefined });
      values.restart();
    },
  };
}

export function sheiiElement(board, tag, props, scope, children) {
  const recommendations = board.resources.recommendations;
  const recommendation = scope.r;
  const programme = recommendation?.kind === "PROGRAMME";
  const text = plainText(children);
  if (tag === "p" && text === "Bugetul e pentru bilet, cu taxa de emitere inclusă.") {
    return { props, children: ["Bugetul se aplică biletelor disponibile în EPS. Evenimentele din program sunt recomandate după gen."] };
  }
  if (tag === "button" && scope.b?.pick && board.resources.recommending) props.disabled = true;
  if (!recommendations) return { props, children };

  if (tag === "h1" && text === "festivalurile tale" && recommendations.some(({ kind }) => kind === "PROGRAMME")) {
    const underline = Children.toArray(children).find((child) => child.type === "span");
    return { props, children: ["evenimentele ", underline] };
  }
  if (tag === "h2" && text === "Nimic sub plafonul ăsta, deocamdată") {
    return { props, children: ["Nicio recomandare pentru alegerile tale"] };
  }
  if (tag === "p" && text.startsWith("Niciun festival nu are bilete pentru")) {
    return { props, children: ["Poți schimba bugetul sau alege alt gen muzical."] };
  }
  if (tag === "p" && text.startsWith("DISPONIBILITATE ESTIMATĂ") &&
      !recommendations.some(({ kind }) => kind !== "PROGRAMME")) return null;

  if (programme) {
    if (tag === "dl") {
      const artists = recommendation.lineup.slice(0, 3);
      return artists.length
        ? { tag: "p", props: { className: "eps-sheii-artists" }, children: [artists.join(" · ")] }
        : null;
    }
    if (tag === "a" && props.href === "/queue/") {
      const arrow = Children.toArray(children).find((child) => child.type === "svg");
      return {
        props: { ...props, href: eventHref(recommendation.eventSlug) },
        children: ["Vezi evenimentul", arrow],
      };
    }
    if (tag === "a" && props.href === "/event/") return null;
    if (recommendation.img) {
      if (tag === "img") props.style = { ...props.style, objectFit: "contain", objectPosition: "center" };
      if (tag === "div" && props["aria-hidden"] && Children.toArray(children).some((child) => child.type === "img")) {
        props.style = { ...props.style, height: "240px" };
      }
      if (tag === "span" && props["aria-hidden"] && props.style?.top === "108px") {
        props.style = { ...props.style, top: "228px" };
      }
    }
  } else if (props.href === "/queue/" && recommendation?.eventId) {
    props.href = selectionHref(recommendation);
  }
  return { props, children };
}
