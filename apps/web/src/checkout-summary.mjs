import { createElement as h } from "react";
import { accessLabels, eventDates, eventPlace } from "./catalog-view";
import { Sheet } from "./sheet";
import { money } from "./view-data.mjs";

const icon = (path) => h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
  strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d: path }));

export function CheckoutSummary({ event, reservation, heldOffer, options, canChange, pending, change }) {
  const { quantity, unitPriceMinor, totalMinor, offerId, accessType } = reservation;
  const offerName = heldOffer?.name ?? accessLabels[accessType] ?? accessType;
  const maximum = options.find(({ current }) => current)?.limit ?? quantity;
  const step = (delta, label, path) => {
    const value = quantity + delta;
    const disabled = !canChange || value < 1 || value > maximum;
    return h("button", { type: "button", "aria-label": label, "aria-disabled": disabled,
      onClick: () => { if (!disabled) change(offerId, value); } }, icon(path));
  };

  return h("section", { className: "eps-checkout-summary", "aria-labelledby": "sum-t" },
    h("div", { className: "eps-checkout-event" },
      h("div", { className: "eps-checkout-event-art", "aria-hidden": true }, event.image
        ? h("img", { src: event.image, alt: "" })
        : icon("M20 8v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4V8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2zM14 6v2m0 3v2m0 3v2")),
      h("div", null,
        h("h2", { id: "sum-t" }, event.name),
        h("p", null, eventDates(event)),
        h("p", null, eventPlace(event)))),
    h("div", { className: "eps-checkout-selection", "aria-busy": pending },
      h("div", { className: "eps-checkout-row" },
        h("div", null, h("span", { className: "eps-checkout-label" }, "Categorie"), h("strong", null, offerName)),
        options.some(({ current }) => !current) && h(Sheet, {
          title: "Schimbă categoria",
          triggerClassName: "eps-checkout-change",
          trigger: h("span", null, "Schimbă", h("span", { className: "eps-sr-only" }, " categoria"), icon("m9 18 6-6-6-6")),
        }, h("div", { className: "eps-checkout-categories" },
          ...options.map(({ offer, current, limit }) => {
            const hint = current ? "Categoria rezervată" : limit === 0 ? "Indisponibilă"
              : limit < quantity ? `Redu cantitatea la maximum ${limit}.` : null;
            return h("button", {
              key: offer.offerId, type: "button", "aria-pressed": current, disabled: !current && (!canChange || limit < quantity),
              onClick: (e) => {
                e.currentTarget.closest("dialog")?.close();
                if (!current) change(offer.offerId);
              },
            }, h("span", null, h("strong", null, offer.name), hint && h("small", null, hint)),
            h("span", { className: "eps-checkout-option-price" }, money(current ? unitPriceMinor : offer.unitPriceMinor),
              current && icon("m5 12 4 4L19 6")));
          })))),
      h("div", { className: "eps-checkout-row" },
        h("span", { className: "eps-checkout-label", id: "checkout-quantity" }, "Număr de bilete"),
        heldOffer ? h("div", { className: "eps-checkout-stepper", role: "group", "aria-labelledby": "checkout-quantity" },
          step(-1, "Scade cantitatea", "M5 12h14"),
          h("span", null, quantity),
          step(1, "Crește cantitatea", "M5 12h14m-7-7v14"))
          : h("strong", null, quantity))),
    h("dl", { className: "eps-checkout-prices", "aria-live": "polite", "aria-atomic": true },
      h("div", null, h("dt", null, "Preț pe bilet"), h("dd", null, money(unitPriceMinor))),
      h("div", null, h("dt", null, "Total"), h("dd", null, money(totalMinor)))));
}
