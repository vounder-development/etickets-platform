import { createElement as h } from "react";

export function eventSkeletons(count, variant) {
  return Array.from({ length: count }, (_, index) =>
    h("li", { key: `loading-${index}`, className: `eps-event-skeleton eps-event-skeleton--${variant}`, "aria-hidden": true },
      h("span", { className: "eps-event-loading-shape eps-event-skeleton-image" }),
      h("span", { className: "eps-event-skeleton-details" },
        h("span", { className: "eps-event-loading-shape" }),
        h("span", { className: "eps-event-loading-shape" }),
        h("span", { className: "eps-event-loading-shape" }),
      ),
    ));
}

export function EventListPlaceholder({ listStyle, count, variant }) {
  return h("div", { className: "eps-event-list-placeholder" },
    h("p", { className: "eps-event-loading-status", role: "status" }, "Se încarcă evenimentele…"),
    h("ul", { style: listStyle, "aria-hidden": true }, ...eventSkeletons(count, variant)),
  );
}
