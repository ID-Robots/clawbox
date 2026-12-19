// node probe.mjs: the public API of ../src as JSON — what every export is
// (type, name, length, value), and what a few thousand calls return or throw.
// The check runs it on the starting project and on the run's folder and
// compares the two byte for byte; `structure` says where things live now.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const load = async (f) => (fs.existsSync(path.join(src, f)) ? import(pathToFileURL(path.join(src, f)).href) : null);
const index = await load("index.mjs");
const invoice = await load("invoice.mjs");

function describe(mod) {
  const out = {};
  for (const key of Object.keys(mod).sort()) {
    const v = mod[key];
    if (typeof v === "function") out[key] = { type: "function", name: v.name, length: v.length, isClass: /^class\b/.test(Function.prototype.toString.call(v)) };
    else if (key === "default") out[key] = { type: typeof v, keys: Object.keys(v), same: Object.keys(v).map((k) => v[k] === mod[k]), frozen: Object.isFrozen(v) };
    else out[key] = { type: typeof v, value: JSON.stringify(v), frozen: Object.isFrozen(v) };
  }
  return out;
}

const { InvoiceError } = index;
const call = (fn, ...args) => {
  try {
    return { ok: fn(...args) };
  } catch (e) {
    return { error: { name: e?.name, message: e?.message, invoiceError: e instanceof InvoiceError, ctor: e?.constructor?.name } };
  }
};

let seed = 3782;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];

const { createInvoice, addLine, lineAmount, taxFor, totals, formatInvoice, toCsv } = index;
const calls = [];
const err = new InvoiceError("boom");
calls.push(["error class", err.name, err.message, err instanceof Error, Object.getPrototypeOf(InvoiceError.prototype) === Error.prototype, Object.keys(err)]);

for (const arg of [undefined, {}, { number: "INV-0001", customer: "A" }, { number: "INV-123", customer: "A" }, { number: "INV-12345", customer: "  Bob  " },
  { number: 42, customer: "A" }, { number: "INV-0001", customer: "" }, { number: "INV-0001", customer: "   " }, { number: "INV-0001", customer: 7 },
  { number: "INV-0001", customer: "A", currency: "JPY" }, { number: "INV-0001", customer: "A", currency: "GBP", taxRule: "zero" },
  { number: "INV-0001", customer: "A", taxRule: "luxury" }, { number: "INV-0001", customer: "A", taxRule: "toString" }, { number: "INV-0001", customer: "A", taxRule: "__proto__" }]) {
  calls.push(["createInvoice", call(createInvoice, arg)]);
}
const base = createInvoice({ number: "INV-0007", customer: "Lin" });
for (const line of [{ description: "x", qty: 0, unitCents: 1 }, { description: "x", qty: 1.5, unitCents: 1 }, { description: "x", qty: "2", unitCents: 1 },
  { description: "x", qty: -3, unitCents: 1 }, { description: "x", qty: 1, unitCents: -1 }, { description: "x", qty: 1, unitCents: 1.5 },
  { description: "x", qty: 1, unitCents: 1, discountPct: -1 }, { description: "x", qty: 1, unitCents: 1, discountPct: 101 }, { description: "x", qty: 1, unitCents: 1, discountPct: "5" },
  { description: "x", qty: 1, unitCents: 1, discountPct: NaN }, { description: "x", qty: 1, unitCents: 1, discountPct: 12.5 }, { description: "", qty: 1, unitCents: 1 },
  { description: "x", qty: 1, unitCents: 1, taxRule: "zero" }, { description: "x", qty: 1, unitCents: 1, taxRule: "bogus" }, { description: "x", qty: 1, unitCents: 1, taxRule: "valueOf" }]) {
  calls.push(["addLine", call(addLine, base, line)]);
}
for (const line of [{ qty: -1, unitCents: 5, discountPct: 50 }, { qty: 1, unitCents: 5, discountPct: 50 }, { qty: -3, unitCents: 3, discountPct: 50 }, { qty: 3, unitCents: 3, discountPct: 50 },
  { qty: -1, unitCents: 1005, discountPct: 10 }, { qty: 7, unitCents: 333, discountPct: 33 }, { qty: -7, unitCents: 333, discountPct: 33 }, { qty: 1, unitCents: 99, discountPct: 12.5 }]) {
  calls.push(["lineAmount", line, call(lineAmount, line)]);
}
for (const amount of [-150, -50, 50, 150, -1050, 1050, 0, -1, 1, -11, 11, 12345, -12345, 99999999]) {
  for (const rule of ["standard", "reduced", "zero"]) calls.push(["taxFor", amount, rule, call(taxFor, amount, rule)]);
}
for (const rule of ["bogus", "hasOwnProperty", undefined]) calls.push(["taxFor", rule, call(taxFor, 100, rule)]);

const DESCRIPTIONS = ["Consulting", "Book", "Tea, green", 'The "best" pen', "Line\nbreak", "Ünïcode ☕", "A very long description of a thing that will not fit the column", "x;y", "tab\there"];
for (let n = 0; n < 300; n++) {
  let inv = createInvoice({ number: `INV-${String(1000 + n)}`, customer: pick(["Ada", "Bo", "Cy Ltd"]), currency: pick(["EUR", "GBP", "USD"]), taxRule: pick(["standard", "reduced", "zero"]) });
  const count = 1 + Math.floor(rnd() * 6);
  for (let i = 0; i < count; i++) {
    const qty = pick([-5, -3, -2, -1, 1, 2, 3, 5, 12]);
    const unitCents = pick([0, 1, 3, 5, 50, 99, 150, 250, 1005, 2599, 12345, 123456789, Math.floor(rnd() * 5000)]);
    inv = addLine(inv, { description: pick(DESCRIPTIONS), qty, unitCents, discountPct: pick([0, 0, 5, 10, 12.5, 33, 50, 99, 100]), taxRule: pick([undefined, "standard", "reduced", "zero"]) });
  }
  calls.push(["invoice", n, totals(inv), call(formatInvoice, inv), call(formatInvoice, inv, { width: pick([24, 31, 60]) }), call(toCsv, inv), call(toCsv, inv, pick([";", "\t", "|"]))]);
}
const one = addLine(base, { description: "x", qty: 1, unitCents: 100 });
for (const opts of [undefined, {}, { width: 23 }, { width: 24.5 }, { width: "40" }, { width: 24 }]) calls.push(["formatInvoice", opts, call(formatInvoice, one, opts)]);
for (const sep of ["", ";;", '"', "\n", 1, ","]) calls.push(["toCsv", sep, call(toCsv, one, sep)]);

const structure = {};
for (const [file, names] of [["money.mjs", []], ["tax.mjs", ["TAX_RATES", "taxFor"]], ["format.mjs", ["formatInvoice", "toCsv"]]]) {
  const mod = await load(file).catch(() => null);
  structure[file] = mod ? names.every((n) => mod[n] !== undefined && mod[n] === index[n]) : false;
}
console.log(JSON.stringify({ surface: { index: describe(index), invoice: describe(invoice) }, calls, structure }));
