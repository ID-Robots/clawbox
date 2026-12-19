import { test } from "node:test";
import assert from "node:assert/strict";
import { deepMerge } from "../src/merge.mjs";
import { DEFAULTS, resolveConfig } from "../src/config.mjs";
import { renderReport } from "../src/report.mjs";
import { theme } from "../src/themes.mjs";

const rows = [{ name: "tea", qty: 3, price: 1.25 }, { name: "cake", qty: 1, price: 2.5 }];
const DEFAULTS_AT_START = JSON.parse(JSON.stringify(DEFAULTS));

function deepFreeze(o) {
  if (o && typeof o === "object") { Object.values(o).forEach(deepFreeze); Object.freeze(o); }
  return o;
}
/** Every object and array reachable from `o`. */
function objectsOf(o, out = new Set()) {
  if (o && typeof o === "object" && !out.has(o)) { out.add(o); Object.values(o).forEach((v) => objectsOf(v, out)); }
  return out;
}
const shared = (result, ...sources) => {
  const mine = objectsOf(result);
  return sources.flatMap((s) => [...objectsOf(s)]).filter((o) => mine.has(o));
};

test("a report after a whole-number report still has two decimals", () => {
  renderReport(rows, { rounding: { decimals: 0 } });
  assert.equal(renderReport(rows).split("\n").pop(), "Total: 6.25 EUR");
});

test("DEFAULTS are never changed by resolving or rendering", () => {
  resolveConfig({ rounding: { decimals: 4 }, labels: { total: "Sum" }, columns: ["qty"] });
  renderReport(rows, { columns: ["name"], labels: { total: "All" }, currency: "USD" });
  const cfg = resolveConfig();
  cfg.columns.push("x");
  cfg.rounding.decimals = 7;
  assert.deepEqual(DEFAULTS, DEFAULTS_AT_START);
  assert.deepEqual(resolveConfig(), DEFAULTS_AT_START);
});

test("the caller's options are left as they were", () => {
  const opts = { columns: ["name"], rounding: { decimals: 1 } };
  const out = renderReport(rows, opts);
  assert.deepEqual(opts, { columns: ["name"], rounding: { decimals: 1 } });
  assert.equal(out.split("\n")[0], "name | Total");
  assert.equal(renderReport(rows, opts).split("\n")[0], "name | Total");
});

test("frozen options can be rendered", () => {
  const opts = deepFreeze({ columns: ["name"], labels: { total: "Sum" } });
  assert.equal(renderReport(rows, opts), "name | Sum\ntea | 3.75 EUR\ncake | 2.50 EUR\nSum: 6.25 EUR");
});

test("reports in a row each get their own settings", () => {
  const a = renderReport(rows, { currency: "USD", rounding: { decimals: 1 } });
  const b = renderReport(rows, { labels: { total: "Sum" } });
  const c = renderReport(rows);
  assert.equal(a.split("\n").pop(), "Total: 6.3 USD");
  assert.equal(b.split("\n").pop(), "Sum: 6.25 EUR");
  assert.equal(c, "name | qty | Total\ntea | 3 | 3.75 EUR\ncake | 1 | 2.50 EUR\nTotal: 6.25 EUR");
});

test("themes do not leak into each other", () => {
  const dark = theme({ colors: { text: "white" }, fonts: ["mono"] });
  dark.fonts.push("serif");
  dark.colors.accent = "pink";
  const plain = theme({});
  assert.deepEqual(plain, { colors: { text: "black", accent: "teal" }, fonts: ["sans"] });
});

test("deepMerge shares no object or array with any source", () => {
  const a = { x: { y: { z: 1 } }, list: [{ k: 1 }], keep: { n: 1 } };
  const b = { x: { y: { w: 2 } }, list: [{ k: 2 }, [1, 2]], extra: { deep: { er: [3] } } };
  const out = deepMerge({}, a, b);
  assert.deepEqual(out, { x: { y: { z: 1, w: 2 } }, list: [{ k: 2 }, [1, 2]], keep: { n: 1 }, extra: { deep: { er: [3] } } });
  assert.deepEqual(shared(out, a, b), []);
});

test("deepMerge never modifies a source", () => {
  const a = deepFreeze({ x: { y: 1 }, list: [1] });
  const b = deepFreeze({ x: { z: 2 }, list: [2, 3] });
  assert.deepEqual(deepMerge({}, a, b), { x: { y: 1, z: 2 }, list: [2, 3] });
  assert.deepEqual(deepMerge({}, b, a), { x: { z: 2, y: 1 }, list: [1] });
});

test("deepMerge returns the target itself", () => {
  const t = { a: 1 };
  assert.equal(deepMerge(t, { b: 2 }), t);
  assert.deepEqual(t, { a: 1, b: 2 });
});

test("arrays replace and are copied, also arrays inside arrays", () => {
  const src = { m: [[1], { v: [2] }] };
  const out = deepMerge({ m: [9, 9, 9] }, src);
  assert.deepEqual(out, { m: [[1], { v: [2] }] });
  assert.notEqual(out.m, src.m);
  assert.notEqual(out.m[0], src.m[0]);
  assert.notEqual(out.m[1].v, src.m[1].v);
});

test("undefined leaves the value, null replaces it", () => {
  assert.deepEqual(deepMerge({ a: 1, b: { c: 1 } }, { a: undefined, b: null }), { a: 1, b: null });
  const src = { b: { c: { d: 1 } } };
  const out = deepMerge({ b: null }, src);
  assert.deepEqual(out, { b: { c: { d: 1 } } });
  assert.notEqual(out.b, src.b);
  assert.notEqual(out.b.c, src.b.c);
});

test("an object replaces a value that is not one, and is copied", () => {
  const src = { a: { b: { c: 1 } } };
  const out = deepMerge({ a: 5 }, src);
  out.a.b.c = 2;
  assert.equal(src.a.b.c, 1);
});

test("sources that are not objects are skipped; later sources win", () => {
  assert.deepEqual(deepMerge({ a: 1 }, null, undefined, { a: 2 }, { a: 3, b: { c: 1 } }, { b: { d: 2 } }), { a: 3, b: { c: 1, d: 2 } });
});
