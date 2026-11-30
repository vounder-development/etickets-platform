import { Children, cloneElement, createElement as h, isValidElement } from "react";
import { resourceLink } from "./api";
import { publicApi } from "./api-client";
import { eventCard } from "./catalog-view";
import { eventSkeletons, EventListPlaceholder } from "./event-loading.mjs";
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
const nodes = (children) => Children.toArray(children).filter(isValidElement);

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
  if (key) {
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

function filterGroup(board, key, label, options, allLabel, allCount) {
  const current = board.resources.query?.get(key);
  if (!options.length && !current) return null;
  const chips = [{ value: undefined, label: allLabel, count: allCount }, ...options];
  return h("div", { key, className: "eps-catalog-filter-row", role: "group", "aria-label": label },
    ...chips.map((chip) => {
      const pressed = (chip.value ?? null) === (current ?? null);
      return h("button", {
        key: chip.value ?? "all",
        className: "eps-catalog-chip",
        type: "button",
        "aria-pressed": pressed,
        onClick: () => updateQuery(board, key, key === "genre" && pressed ? undefined : chip.value),
      }, chip.label, chip.count === undefined ? null : h("span", null, chip.count));
    }),
  );
}

function catalogForm(board, props, children) {
  const [originalRow] = nodes(children);
  const [searchBox] = nodes(originalRow.props.children).filter((child) => child.type === "div");
  const search = cloneElement(searchBox, {
    key: "search",
    className: "eps-catalog-search",
    style: { ...searchBox.props.style, flex: "0 1 auto" },
  },
    ...nodes(searchBox.props.children),
    h("button", { key: "submit", type: "submit", className: "eps-catalog-submit" }, "Caută"),
  );
  const types = (board.resources.facets?.types ?? [])
    .filter(({ value, count }) => count > 0 && Object.hasOwn(typeNames, value))
    .map(({ value, count }) => ({ value, count, label: typeNames[value] }));
  const currentType = board.resources.query?.get("type") ?? null;
  const genres = (board.resources.facetType === currentType ? board.resources.facets?.genres ?? [] : [])
    .filter(({ value, count }) => value && count > 0)
    .map(({ value, count }) => ({ value, count, label: genreLabel(value) }));
  return {
    props: { ...props, onSubmit: (event) => { event.preventDefault(); updateQuery(board); } },
    children: [
      search,
      filterGroup(board, "type", "Tip de eveniment", types, "Toate", types.length ? types.reduce((total, { count }) => total + count, 0) : undefined),
      filterGroup(board, "genre", "Gen muzical", genres, "Toate genurile"),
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
  if (tag === "form" && props.role === "search") return catalogForm(board, props, children);
  if (tag === "input" && props.type === "search") {
    const q = board.resources.query?.get("q") ?? "";
    return { props: { ...props, key: q, defaultValue: q }, children };
  }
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
