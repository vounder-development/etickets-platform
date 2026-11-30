import { Children, createElement as h } from "react";
import { publicApi } from "./api-client";
import { eventDates, eventPlace } from "./catalog-view";
import { eventHref, money, plainText, presentDate, report, selectionHref } from "./view-data.mjs";

const budgets = ["SARAC", "BOGAT", "UNLIMITED"];

export function sheiiValues(board, values) {
  if (!values.budgetOpts) return values;
  const cancelSearch = () => {
    if (!board.sheiiSearch) return;
    board.sheiiSearch.abort();
    board.sheiiSearch = undefined;
    board.updateResources({ recommending: false });
  };
  const budgetOpts = values.budgetOpts.map((option, index) => ({
    ...option,
    pick: async () => {
      if (board.sheiiSearch) return;
      const { genre, party } = board.state;
      const search = new AbortController();
      board.sheiiSearch = search;
      const signal = AbortSignal.any([board.abort.signal, search.signal]);
      board.updateResources({ recommending: true, error: undefined });
      try {
        const recommendations = await publicApi.recommendations({
          genres: [genre],
          party: ({ solo: "SOLO", duo: "DUO", gang: "CREW" })[party],
          quantity: values.qty,
          budget: budgets[index],
        }, signal);
        if (signal.aborted) return;
        board.updateResources({ recommendations, recommending: false });
        board.setState({ revealed: false }, option.pick);
      } catch (error) {
        if (signal.aborted) return;
        board.updateResources({ recommending: false });
        report(board, error);
      } finally {
        if (board.sheiiSearch === search) board.sheiiSearch = undefined;
      }
    },
  }));
  const quiz = {
    ...values,
    budgetOpts,
    bubble: values.step2 ? "Bun gust. Câți mergeți?" : values.bubble,
    rootStyle: board.artboardName === "V2-Sheii" ? `${values.rootStyle}; height: min(844px, 100dvh)` : values.rootStyle,
    back: () => { cancelSearch(); values.back(); },
  };
  const recommendations = board.resources.recommendations;
  if (!recommendations) return quiz;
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
    ...quiz,
    recs,
    empty: recs.length === 0,
    answersLine: recs.some(({ kind }) => kind === "PROGRAMME") ? values.answersLine.replace(/\s*·\s*[^·]+$/, "") : values.answersLine,
    reveal: () => {
      values.reveal?.();
      requestAnimationFrame(() => {
        board.frame?.querySelector("[data-eps-scratch-title]")?.focus({ preventScroll: true });
      });
    },
    restart: () => {
      cancelSearch();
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

  if (recommendation?.scratch) {
    if (tag === "canvas") props.onPointerCancel = props.onPointerUp;
    if (tag === "h2") Object.assign(props, { tabIndex: -1, "data-eps-scratch-title": true });
    if (tag === "a" && !board.state.revealed) props.tabIndex = -1;
    if (tag === "button" && props["data-eps-click"] === "reveal") props.hidden = !!board.state.revealed;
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
  } else if (props.href === "/queue/" && recommendation?.eventId) {
    props.href = selectionHref(recommendation);
    if (["HOLD_ONLY", "ORDER_PREVIEW"].includes(recommendation.checkoutMode)) {
      const arrow = Children.toArray(children).find((child) => child.type === "svg");
      return { props, children: ["Rezervă biletele", arrow] };
    }
  }
  return { props, children };
}
