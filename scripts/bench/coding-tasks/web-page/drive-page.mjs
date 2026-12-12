// Used by check.mjs, in a throwaway copy of the run's folder (the current
// directory), never in the folder itself: `node drive-page.mjs <jsdom entry>`.
// Loads index.html into jsdom with the page's local stylesheets, runs its
// scripts in page order (classic ones in the window, modules imported by Node
// with the window's globals), clicks the Yearly button, then the Monthly one,
// and prints one JSON line: after each step, the visible text of every plan's
// price and how each switch button looks.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const dir = process.cwd();
const BASE = "http://localhost/";
const local = (ref) => {
  const u = new URL(ref, BASE);
  return u.origin === new URL(BASE).origin ? path.join(dir, decodeURIComponent(u.pathname)) : null;
};
const mod = await import(pathToFileURL(process.argv[2]).href);
const { JSDOM, VirtualConsole } = mod.JSDOM ? mod : mod.default;
const errors = [];
// What the page's scripts throw in an event handler: kept for the verdict's note.
const virtualConsole = new VirtualConsole();
virtualConsole.on("jsdomError", (err) => errors.push(`page error: ${String(err?.message || err).split("\n")[0]}`));
const dom = new JSDOM(fs.readFileSync(path.join(dir, "index.html"), "utf8"), { url: `${BASE}index.html`, runScripts: "outside-only", pretendToBeVisual: true, virtualConsole });
const { window } = dom;
const { document } = window;
if (document.readyState !== "complete") await new Promise((r) => window.addEventListener("load", r, { once: true }));

for (const link of document.querySelectorAll('link[rel~="stylesheet"][href]')) {
  const file = local(link.getAttribute("href"));
  if (!file || !fs.existsSync(file)) continue;
  const style = document.createElement("style");
  style.textContent = fs.readFileSync(file, "utf8");
  document.head.append(style);
}

// The window's globals for module code, which runs in Node's own context.
for (const key of Object.getOwnPropertyNames(window)) {
  if (key in globalThis) continue;
  try { Object.defineProperty(globalThis, key, { configurable: true, get: () => window[key], set: (v) => { window[key] = v; } }); } catch { /* not settable */ }
}
for (const key of ["Event", "CustomEvent", "EventTarget", "navigator", "localStorage", "sessionStorage"]) {
  try { Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] }); } catch { /* not settable */ }
}

// Inline handlers (onclick="…"), which jsdom runs only for scripts it runs
// itself: compiled in the window, `this` the element, as a browser does.
for (const el of document.querySelectorAll("*")) {
  for (const { name, value } of [...el.attributes]) {
    if (!/^on[a-z]+$/.test(name) || !value.trim()) continue;
    const type = name.slice(2);
    try {
      const fn = window.eval(`(function (event) {\n${value}\n})`);
      (type === "load" && el.localName === "body" ? window : el).addEventListener(type, (ev) => fn.call(el, ev));
    } catch (err) {
      errors.push(`${name} on <${el.localName}>: ${String(err?.message || err).split("\n")[0]}`);
    }
  }
}

let inline = 0;
for (const s of [...document.querySelectorAll("script")]) {
  const type = (s.getAttribute("type") ?? "").trim().toLowerCase();
  const isModule = type === "module";
  if (!isModule && type && !/^(text|application)\/(x-)?(java|ecma)script$/.test(type)) continue;
  const src = s.getAttribute("src");
  const file = src ? local(src) : null;
  if (src && !file) continue;
  try {
    if (isModule) {
      let target = file;
      if (!target) {
        target = path.join(dir, `__bench_inline_${inline++}.mjs`);
        fs.writeFileSync(target, s.textContent);
      }
      await import(pathToFileURL(target).href);
    } else {
      window.eval(file ? fs.readFileSync(file, "utf8") : s.textContent);
    }
  } catch (err) {
    errors.push(`${src ?? "inline script"}: ${String(err?.message || err).split("\n")[0]}`);
  }
}
document.dispatchEvent(new window.Event("DOMContentLoaded", { bubbles: true }));
window.dispatchEvent(new window.Event("load"));
const settle = () => new Promise((r) => setTimeout(r, 50));
await settle();

const visibleText = (el) => {
  let out = "";
  const walk = (n) => {
    if (n.nodeType === 3) { out += n.data; return; }
    if (n.nodeType !== 1) return;
    const cs = window.getComputedStyle(n);
    if (n.hidden || cs.display === "none" || cs.visibility === "hidden") return;
    for (const c of n.childNodes) walk(c);
  };
  walk(el);
  return out.replace(/\s+/g, " ").trim();
};
// How a button looks: its attributes (class tokens sorted; "false" and an
// empty class read as absent), its text, and its computed visual style — so a
// rule keyed on an ancestor (.switch[data-period=yearly] …) counts too.
const VISUAL = ["color", "background-color", "background-image", "font-weight", "font-style", "text-decoration-line", "border-top-color", "border-top-width", "border-top-style", "border-bottom-color", "border-bottom-width", "outline-color", "outline-style", "outline-width", "box-shadow", "opacity", "transform", "filter"];
const look = (b) => {
  const cs = window.getComputedStyle(b);
  return [...b.attributes]
    .filter((a) => a.name !== "data-period" && a.value !== "false" && !(a.name === "class" && !b.classList.length))
    .map((a) => (a.name === "class" ? `class=${[...b.classList].sort().join(" ")}` : `${a.name}=${a.value}`))
    .sort()
    .join(";") + `|${b.textContent.replace(/\s+/g, " ").trim()}|${VISUAL.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(";")}`;
};
// The usual ways to say "selected".
const marked = (b) => ["aria-pressed", "aria-selected", "aria-checked", "aria-current"].some((a) => b.hasAttribute(a) && b.getAttribute(a) !== "false")
  || [...b.classList].some((c) => /(^|[-_])(active|selected|current|checked|pressed|on)($|[-_])/i.test(c))
  || ["selected", "active", "state", "checked"].some((k) => /^(true|on|active|selected|checked)$/i.test(b.dataset[k] ?? ""));
const button = (p) => document.querySelector(`button[data-period="${p}"]`);
const snapshot = () => ({
  prices: Object.fromEntries(["free", "pro", "team"].map((p) => {
    const card = document.querySelector(`[data-plan="${p}"]`);
    const el = card?.querySelector(".price") ?? card;
    return [p, el ? visibleText(el) : null];
  })),
  buttons: Object.fromEntries(["monthly", "yearly"].map((p) => [p, button(p) ? { look: look(button(p)), marked: marked(button(p)) } : null])),
});

const states = [snapshot()];
for (const p of ["yearly", "monthly"]) {
  try { button(p)?.click(); } catch (err) { errors.push(`clicking ${p}: ${String(err?.message || err).split("\n")[0]}`); }
  await settle();
  states.push(snapshot());
}
console.log(JSON.stringify({ states, errors }));
process.exit(0);
