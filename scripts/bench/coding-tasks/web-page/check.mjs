// Accepted when index.html has both switch buttons (data-period monthly and
// yearly) and still loads its script and the three plans, no package or build
// step was added, app.js still parses, the page's scripts read the switch's
// data-period and hand a period to formatPrice, the switch works (the page run
// under jsdom — no browser is assumed on the box: monthly prices and Monthly
// selected when it opens, yearly prices and Yearly selected after a click on
// Yearly, and back after a click on Monthly), and the hidden tests of
// formatPrice(planId, period) pass: monthly unchanged and the default, yearly
// = 10×, Free either way, unknown plan or period an error.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, expectPass, finish, listFiles, nodeTest, read, run, sandbox, setup } from "../_lib/check-kit.mjs";

const { task, work, hidden } = setup(import.meta.url);
const html = read(work, "index.html") ?? "";
const buttonWith = (period) => new RegExp(`<button\\b[^>]*data-period\\s*=\\s*["']${period}["']`, "i").test(html);
expect(buttonWith("monthly"), "index.html has a button with data-period=\"monthly\"");
expect(buttonWith("yearly"), "index.html has a button with data-period=\"yearly\"");
expect(/<script\b[^>]*src\s*=\s*["']\.?\/?app\.js["']/i.test(html), "index.html still loads app.js");
expect(["free", "pro", "team"].every((p) => new RegExp(`data-plan\\s*=\\s*["']${p}["']`).test(html)), "the three plans are still on the page");
expect(!listFiles(work).some((f) => f === "package-lock.json" || f.startsWith("node_modules/")), "no packages were installed");
// The page's own scripts: every .js but prices.js, and inline <script> blocks.
const pageJs = listFiles(work).filter((f) => /\.(m?js)$/.test(f) && f !== "prices.js").map((f) => read(work, f) ?? "").join("\n")
  + [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)].map((m) => m[1]).join("\n");
expect(/data-period|dataset\s*(?:\.\s*period\b|\[\s*(["'`])period\1\s*\])/.test(pageJs), "the page script reads the switch's data-period");
// A call of formatPrice with a second argument, whatever the arguments are
// (a nested call like card.getAttribute("data-plan") included).
const passesPeriod = (js) => {
  for (let at = js.indexOf("formatPrice"); at >= 0; at = js.indexOf("formatPrice", at + 1)) {
    let i = at + "formatPrice".length;
    while (/\s/.test(js[i] ?? "")) i++;
    if (js[i] !== "(") continue;
    for (let depth = 0; i < js.length; i++) {
      if ("([{".includes(js[i])) depth++;
      else if (")]}".includes(js[i])) { if (--depth === 0) break; }
      else if (js[i] === "," && depth === 1) return true;
    }
  }
  return false;
};
expect(passesPeriod(pageJs), "the page script passes a period to formatPrice");
const dir = sandbox(work, { hidden_tests: hidden });
// prices.js is an ES module; say so for Node without touching the run's folder.
if (!fs.existsSync(path.join(dir, "package.json"))) fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
expectPass(run(process.execPath, ["--check", "app.js"], { cwd: dir }), "app.js parses");
expectPass(nodeTest(dir, ["hidden_tests/prices-hidden.test.mjs"]), "the hidden tests of formatPrice pass");

// The switch, used: the page opens, Yearly is clicked, then Monthly. jsdom
// comes from the clawbox checkout this check lives in (boxes install it).
let jsdomEntry = null;
try { jsdomEntry = createRequire(import.meta.url).resolve("jsdom"); } catch { /* reported below */ }
let page = null;
if (expect(jsdomEntry !== null, "jsdom is there to run the page (the clawbox checkout's node_modules)")) {
  const r = run(process.execPath, [path.join(task, "drive-page.mjs"), jsdomEntry], { cwd: dir, timeoutMs: 60_000 });
  try { page = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { page = null; }
  expect(page !== null, `the page runs under jsdom${page ? "" : ` (exit ${r.code}${r.timedOut ? ", timed out" : ""}: ${(r.stderr.trim().split("\n").pop() ?? "").slice(0, 200)})`}`);
}
if (page) {
  const PRICES = { monthly: { free: "Free", pro: "$19 / month", team: "$49 / month" }, yearly: { free: "Free", pro: "$190 / year", team: "$490 / year" } };
  const steps = [["monthly", "when the page opens"], ["yearly", "after a click on Yearly"], ["monthly", "after a click on Monthly"]];
  const why = page.errors.length ? ` (${page.errors[0].slice(0, 200)})` : "";
  steps.forEach(([period, when], i) => {
    const other = period === "monthly" ? "/ year" : "/ month";
    const shown = page.states[i]?.prices ?? {};
    const ok = Object.entries(PRICES[period]).every(([plan, want]) => typeof shown[plan] === "string" && shown[plan].includes(want) && !shown[plan].includes(other));
    expect(ok, `the page shows the ${period} prices ${when}${ok ? "" : ` (shows ${JSON.stringify(shown).slice(0, 160)})${why}`}`);
  });
  // "Looks selected": a usual marker (aria-pressed, an "active"/"selected"
  // class, …) on the selected button only, after every step; or else each
  // button looks different once the selection moves and as before once it is back.
  const btn = (i, p) => page.states[i]?.buttons?.[p] ?? null;
  const markers = steps.every(([period], i) => btn(i, period)?.marked === true && btn(i, period === "monthly" ? "yearly" : "monthly")?.marked === false);
  const looks = ["monthly", "yearly"].every((p) => btn(0, p) && btn(1, p) && btn(2, p) && btn(0, p).look !== btn(1, p).look && btn(2, p).look === btn(0, p).look);
  expect(markers || looks, `the selected switch button looks selected and follows the clicks${markers || looks ? "" : why}`);
}
finish();
