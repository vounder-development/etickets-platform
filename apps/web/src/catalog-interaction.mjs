import { createElement as h } from "react";
import { resourceLink } from "./api";
import { publicApi } from "./api-client";
import { eventCard } from "./catalog-view";
import { eventSkeletons, EventListPlaceholder } from "./event-loading.mjs";
import { Sheet } from "./sheet";
import { plainText, report } from "./view-data.mjs";

const typeNames = {
  FESTIVAL: "Festivaluri",
  CONCERT: "Concerte",
  SHOW: "Spectacole",
  SPORT: "Sport",
  EXPERIENCE: "Experiențe",
};
const genreNames = {
  el: "Electronică",
  hh: "Hip-hop",
  "k-pop": "K-pop",
  rnb: "R&B",
  "r&b": "R&B",
  eurodance: "Eurodance",
  "drum-and-bass": "Drum and bass",
};
function catalogQuery() {
  const current = new URLSearchParams(window.location.search);
  const query = new URLSearchParams();
  for (const key of ["type", "genre", "q"]) {
    const value = current.get(key)?.trim();
    if (value && (key !== "type" || Object.hasOwn(typeNames, value))) query.set(key, value);
  }
  return query;
}

async function loadCatalog(board, query, cursor) {
  const requestNumber = (board.catalogRequest ?? 0) + 1;
  board.catalogRequest = requestNumber;
  const type = query.get("type");
  const params = new URLSearchParams(query);
  if (cursor) params.set("cursor", cursor);
  else if (!board.resources.facets || board.resources.facetType !== type) params.set("facets", "1");
  board.updateResources({
    loading: true, catalogError: false, error: undefined,
    ...(cursor ? {} : { items: undefined, nextCursor: undefined }),
  });
  try {
    const result = await publicApi.events(params, board.abort.signal);
    if (requestNumber !== board.catalogRequest || board.abort.signal.aborted) return;
    const items = cursor ? [...board.resources.items, ...result.items] : result.items;
    const facets = result.facets ? { facets: result.facets, facetType: type } : {};
    board.updateResources({ ...facets, items, nextCursor: result.nextCursor, appliedQuery: query, loading: false, error: undefined });
  } catch (error) {
    if (requestNumber !== board.catalogRequest || board.abort.signal.aborted) return;
    board.updateResources({ loading: false, catalogError: !cursor });
    if (cursor) report(board, error);
  }
}

export function mountCatalog(board) {
  const restoreQuery = () => {
    const query = catalogQuery();
    board.updateResources({ query });
    void loadCatalog(board, query);
  };
  window.addEventListener("popstate", restoreQuery, { signal: board.abort.signal });
  restoreQuery();
}

function updateQuery(board, key, selection) {
  const before = board.resources.query ?? new URLSearchParams();
  const query = new URLSearchParams(before);
  const q = board.frame?.querySelector('input[type="search"]')?.value.trim();
  if (q) query.set("q", q);
  else query.delete("q");
  if (key === "type" && (selection ?? null) !== before.get("type")) query.delete("genre");
  if (key === "filters") {
    query.delete("type");
    query.delete("genre");
  } else if (key) {
    if (selection) query.set(key, selection);
    else query.delete(key);
  }
  if (query.toString() !== before.toString()) {
    window.history.pushState(null, "", resourceLink("/evenimente/", Object.fromEntries(query)));
  }
  board.updateResources({ query });
  void loadCatalog(board, query);
}

function genreLabel(value) {
  if (Object.hasOwn(genreNames, value)) return genreNames[value];
  const label = value.replace(/[-_]/g, " ").trim() || value;
  return label[0].toLocaleUpperCase("ro-RO") + label.slice(1);
}

function filterButtons(board, key, options, className) {
  const current = board.resources.query?.get(key) ?? null;
  return options.map(({ value, label, count }) => h("button", {
    key: value ?? "all",
    className: `eps-catalog-pill ${className}`,
    type: "button",
    "aria-pressed": (value ?? null) === current,
    onClick: event => {
      event.currentTarget.closest("dialog")?.close();
      updateQuery(board, key, key === "genre" && value === current ? undefined : value);
    },
  }, h("span", null, label), count === undefined ? null : h("span", { className: "eps-catalog-option-count" }, count)));
}

function catalogForm(board, props) {
  const query = board.resources.query;
  const q = query?.get("q") ?? "";
  const search = h("div", { key: "search", className: "eps-catalog-search" },
    h("svg", { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2,
      strokeLinecap: "round", "aria-hidden": true },
    h("circle", { cx: 10.5, cy: 10.5, r: 6.5 }), h("path", { d: "m16 16 4 4" })),
    h("label", { className: "eps-sr-only", htmlFor: "catalog-search-input" }, "Artist, eveniment sau loc"),
    h("input", { key: q, id: "catalog-search-input", type: "search", defaultValue: q, placeholder: "Artist, eveniment sau loc" }),
    h("button", { type: "submit", className: "eps-catalog-pill eps-catalog-submit" }, "Caută"));
  const types = (board.resources.facets?.types ?? [])
    .filter(({ value, count }) => count > 0 && Object.hasOwn(typeNames, value))
    .map(({ value }) => ({ value, label: typeNames[value] }));
  const currentType = query?.get("type") ?? null;
  const currentGenre = query?.get("genre");
  const genres = (board.resources.facetType === currentType ? board.resources.facets?.genres ?? [] : [])
    .filter(({ value, count }) => value && count > 0)
    .map(({ value, count }) => ({ value, count, label: genreLabel(value) }));
  return {
    props: { ...props, className: "eps-catalog-filters", style: undefined,
      onSubmit: (event) => { event.preventDefault(); updateQuery(board); } },
    children: [
      search,
      (types.length > 0 || genres.length > 0 || currentType || currentGenre) && h("div", { key: "toolbar", className: "eps-catalog-toolbar" },
        types.length > 0 && h("div", { className: "eps-catalog-types", role: "group", "aria-label": "Tip de eveniment" },
          ...filterButtons(board, "type", [{ label: "Toate" }, ...types], "eps-catalog-type")),
        (genres.length > 0 || currentType || currentGenre) && h("div", { className: "eps-catalog-more-filters" },
          (genres.length > 0 || currentGenre) && h(Sheet, {
            title: "Gen muzical",
            triggerClassName: `eps-catalog-pill eps-catalog-genre-trigger${currentGenre ? " eps-catalog-pill-selected" : ""}`,
            trigger: [h("svg", { key: "icon", width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
              strokeWidth: 1.8, strokeLinecap: "round", "aria-hidden": true }, h("path", { d: "M4 8h16M4 16h16M9 5v6m6 2v6" })),
            h("span", { key: "label" }, currentGenre ? `Gen: ${genreLabel(currentGenre)}` : "Gen muzical")],
          }, h("div", { className: "eps-catalog-genre-options" },
            ...filterButtons(board, "genre", [{ label: "Toate genurile" }, ...genres], "eps-catalog-genre"))),
          (currentType || currentGenre) && h("button", {
            type: "button", className: "eps-catalog-pill eps-catalog-reset", onClick: () => updateQuery(board, "filters"),
          }, h("svg", { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
            strokeWidth: 2, strokeLinecap: "round", "aria-hidden": true }, h("path", { d: "m6 6 12 12M18 6 6 18" })), "Resetează filtrele"))),
    ],
  };
}

export function catalogValues(board, values) {
  const { items, nextCursor } = board.resources;
  const current = { ...values, types: [], filtered: false, events: [], countLabel: "" };
  if (!items || !values.events) return current;
  const looks = new Map(values.events.map((card) => [card.img.slice(1), card.titleStyle]));
  const events = items.map((event, index) => eventCard(event, index, looks.get(event.image)));
  return {
    ...current,
    events,
    countLabel: `${events.length}${nextCursor ? "+" : ""} ${events.length === 1 && !nextCursor ? "EVENIMENT" : "EVENIMENTE"}`,
  };
}

export function catalogElement(board, tag, props, children) {
  if (tag === "form" && props.role === "search") return catalogForm(board, props);
  const text = plainText(children);
  if (tag === "p" && text.startsWith("DISPONIBILITATE ACTUALIZATĂ")) return null;
  if (tag === "main") props.style = { ...props.style, paddingInline: "clamp(16px, 4vw, 32px)", paddingLeft: undefined, paddingRight: undefined };
  if (tag === "h1") props.style = { ...props.style, fontSize: "clamp(min(38px, 10.5vw), 8vw, 120px)" };
  if (tag === "ul" && props.style?.display === "grid") {
    const { items, loading, appliedQuery, catalogError } = board.resources;
    const listStyle = { ...props.style, gridTemplateColumns: "repeat(auto-fill, minmax(min(290px, 100%), 1fr))" };
    if (catalogError || items?.length === 0) {
      const message = catalogError ? "Momentan nu am putut încărca evenimentele." :
        appliedQuery?.size ? "Nu sunt evenimente care corespund filtrelor." : "Nu sunt încă evenimente publicate.";
      return { tag: "p", props: { role: "status", style: { margin: 0, color: "#B9C1CB" } }, children: [message] };
    }
    if (!items) {
      return { tag: EventListPlaceholder, props: { listStyle, count: 4, variant: "catalog" }, children: [] };
    }
    props.style = listStyle;
    if (loading) return { props: { ...props, "aria-busy": true }, children: [...children, ...eventSkeletons(2, "catalog")] };
  }
  if (tag === "button" && text === "Încarcă mai multe") {
    const { nextCursor, loading, query } = board.resources;
    if (!nextCursor) return null;
    props.disabled = loading;
    props.onClick = () => {
      if (nextCursor && !loading) void loadCatalog(board, query, nextCursor);
    };
    if (loading) return { props, children: ["Se încarcă…"] };
  }
  return { props, children };
}
