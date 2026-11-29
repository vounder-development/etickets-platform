import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { parse } from "parse5";
import reactProperty from "react-property";
import styleToJS from "style-to-js";
import { originalLink, routes } from "../src/routes.mjs";

const variants = ["electric", "poster"];
const direction = process.env.EPS_DESIGN ?? "electric";
if (!variants.includes(direction)) throw new Error("EPS_DESIGN must be electric or poster");

const source = new URL("../../../docs/frontend/", import.meta.url);
const catalogAssets = new URL("../../../catalog/assets/", import.meta.url);
const generated = new URL("../src/generated/", import.meta.url);
const assets = new URL("../public/assets/", import.meta.url);
const activeRoutes = Object.entries(routes).filter(([, definition]) =>
  direction === "electric" ? !definition.posterOnly : !definition.electricOnly
);
const js = JSON.stringify;
const binding = /\{\{\s*([\w.]+)\s*\}\}/g;
const eventNames = new Map(
  "Click Change KeyDown KeyUp MouseMove PointerDown PointerMove PointerUp PointerLeave PointerCancel"
    .split(" ")
    .map((name) => ["on" + name.toLowerCase(), "on" + name]),
);
const booleanProps = new Set(["checked", "disabled", "multiple", "required", "hidden", "download"]);

function literal(value) {
  return value.startsWith("./assets/") ? value.slice(1) : value;
}

function readBinding(path, aliases) {
  const [root, ...keys] = path.split(".");
  const target = aliases.has(root) ? root : `values.${root}`;
  return target + keys.map((key) => `?.${key}`).join("");
}

function expression(value, aliases) {
  const matches = Array.from(value.matchAll(binding));
  if (matches.length === 1 && matches[0][0] === value) return readBinding(matches[0][1], aliases);
  if (!matches.length) return js(literal(value));

  const parts = [];
  let offset = 0;
  for (const match of matches) {
    if (offset < match.index) parts.push(js(literal(value.slice(offset, match.index))));
    parts.push(`String(${readBinding(match[1], aliases)} ?? "")`);
    offset = match.index + match[0].length;
  }
  if (offset < value.length) parts.push(js(value.slice(offset)));
  return parts.join(" + ");
}

function compileText(value, aliases) {
  const matches = Array.from(value.matchAll(binding));
  if (!matches.length) return js(value);
  const parts = [];
  let offset = 0;
  for (const match of matches) {
    if (offset < match.index) parts.push(js(value.slice(offset, match.index)));
    parts.push(`h("span", { className: "sc-interp" }, ${readBinding(match[1], aliases)})`);
    offset = match.index + match[0].length;
  }
  if (offset < value.length) parts.push(js(value.slice(offset)));
  return `fragment(${parts.join(", ")})`;
}

function compileNode(node, aliases, interpolateText, frame = false) {
  if (node.nodeName === "#comment" || node.tagName === "helmet") return null;
  if (node.nodeName === "#text") return interpolateText ? compileText(node.value, aliases) : expression(node.value, aliases);
  const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
  const children = () => node.childNodes.map((child) => compileNode(child, aliases, interpolateText)).filter(Boolean);
  if (node.tagName === "sc-if") {
    const condition = expression(attrs.value, aliases);
    return `(${condition} ? fragment(${children().join(", ")}) : null)`;
  }
  if (node.tagName === "sc-for") {
    const items = expression(attrs.list, aliases);
    const scoped = new Set([...aliases, attrs.as]);
    const elements = node.childNodes.map((child) => compileNode(child, scoped, interpolateText)).filter(Boolean);
    return `(${items} ?? []).map((${attrs.as}, index) => h(Fragment, { key: ${attrs.as}?.key ?? index }, ${elements.join(", ")}))`;
  }

  const props = Object.fromEntries(node.attrs.map(({ prefix, name, value }) => {
    const attribute = prefix ? `${prefix}:${name}` : name;
    const canonical = eventNames.get(attribute) ?? reactProperty.possibleStandardNames[attribute.toLowerCase()] ?? attribute;
    let result = expression(value, aliases);
    if (canonical === "style") {
      result = value.includes("{{") ? `style(${result})` : js(styleToJS(value, { reactCompat: true }));
    } else if (canonical === "href" && originalLink(value) !== value) {
      result = js(originalLink(value));
    } else if (booleanProps.has(canonical) && value === "") {
      result = "true";
    }
    const property = node.tagName === "input" && !Object.hasOwn(attrs, "onchange")
      ? { checked: "defaultChecked", value: "defaultValue" }[canonical] ?? canonical
      : canonical;
    return [property, result];
  }));
  const bindingName = attrs.onclick?.match(/^\{\{\s*([\w.]+)\s*\}\}$/)?.[1];
  if (bindingName) props["data-eps-click"] = js(bindingName);
  if (frame) props["data-eps-frame"] = "true";

  const scope = Array.from(aliases).map((alias) => `${alias}: ${alias}`).join(", ");
  const propertyCode = Object.entries(props).map(([key, value]) => `${js(key)}: ${value}`).join(", ");
  return `element(board, ${js(node.tagName)}, { ${propertyCode} }, { ${scope} }${children().map((child) => `, ${child}`).join("")})`;
}

async function compile(name, index) {
  const document = parse(await readFile(new URL(`${name}.dc.html`, source), "utf8"));
  const html = document.childNodes.find((node) => node.tagName === "html");
  const head = html.childNodes.find((node) => node.tagName === "head");
  const body = html.childNodes.find((node) => node.tagName === "body");
  const title = head.childNodes.find((node) => node.tagName === "title").childNodes[0].value;
  const frame = body.childNodes.find((node) => node.tagName === "x-dc");
  const script = body.childNodes.find((node) => node.attrs?.some(({ name }) => name === "data-dc-script"));
  const helmet = frame.childNodes.find((node) => node.tagName === "helmet");
  const styles = helmet.childNodes.filter((node) => node.tagName === "style")
    .flatMap((node) => node.childNodes.map((child) => child.value)).join("\n");
  const fonts = helmet.childNodes.filter((node) => node.tagName === "link")
    .map((node) => node.attrs.find(({ name }) => name === "href").value);
  const rawProps = JSON.parse(script?.attrs.find(({ name }) => name === "data-props")?.value ?? "{}");
  const defaults = Object.fromEntries(
    Object.entries(rawProps).filter(([key, metadata]) => !key.startsWith("$") && "default" in metadata)
      .map(([key, metadata]) => [key, metadata.default]),
  );
  // These references use interpolation spans for the spacing inside buttons and links.
  const interpolateText = name === "V2-Catalog" || name === "V2-Checkout";
  const template = frame.childNodes.filter((node) => node.tagName && node.tagName !== "helmet")
    .map((node) => compileNode(node, new Set(), interpolateText, true)).join(",\n    ");
  const logic = script?.childNodes.map((node) => node.value).join("") || "class Component extends DCLogic {}";
  const component = `Artboard${index}`;

  await writeFile(new URL(`${name}.jsx`, generated), `"use client";
import { createElement as h, Fragment } from "react";
import { DCLogic, defineArtboard, element, fragment, style } from "../artboard.mjs";

${logic.trim()}

export const ${component} = defineArtboard(Component, ${js(name)}, ${js(defaults)}, (board, values) =>
  fragment(
    ${template}
  )
);
`);

  return { name, component, styles, fonts, title };
}

await rm(generated, { recursive: true, force: true });
await mkdir(generated, { recursive: true });
await mkdir(assets, { recursive: true });
await cp(new URL("assets/", source), assets, { recursive: true });
await cp(catalogAssets, assets, { recursive: true });

const names = Array.from(new Set(activeRoutes.flatMap(([, definition]) => definition[direction] ?? [])));
const entries = await Promise.all(names.map(compile));
const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry]));
const imports = entries.map(({ name, component }) => `import { ${component} } from "./${name}.jsx";`);
const pages = activeRoutes.map(([route, definition]) => {
  if (definition.access) {
    const title = route === "order-access" ? "EPS · Acces la comandă" : "EPS · Acces la bilet";
    return `  ${js(route)}: { title: ${js(title)}, desktop: null }`;
  }
  const [main, small] = definition[direction].map((name) => byName[name]);
  const styles = small && small.styles !== main.styles
    ? `@media (min-width: 768px) {${main.styles}}\n@media (max-width: 767px) {${small.styles}}`
    : main.styles;
  const fonts = Array.from(new Set([...main.fonts, ...(small?.fonts ?? [])]));
  return `  ${js(route)}: { title: ${js(main.title)}, desktop: {
    Desktop: ${main.component}, Mobile: ${small?.component ?? "null"},
    styles: ${js(styles)}, fonts: ${js(fonts)}
  } }`;
});
await writeFile(new URL("routes.ts", generated), `${imports.join("\n")}

export const artboards = {
${pages.join(",\n")}
};

export type RouteName = keyof typeof artboards;
`);
