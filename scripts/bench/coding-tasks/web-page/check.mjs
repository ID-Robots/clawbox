// Accepted when index.html has both switch buttons (data-period monthly and
// yearly) and still loads its script and the three plans, no package or build
// step was added, app.js still parses, the page's scripts read the switch's
// data-period and hand a period to formatPrice (read statically: no browser is
// assumed on the box), and the hidden tests of
// formatPrice(planId, period) pass: monthly unchanged and the default, yearly
// = 10×, Free either way, unknown plan or period an error.
import fs from "node:fs";
import path from "node:path";
import { expect, expectPass, finish, listFiles, nodeTest, read, run, sandbox, setup } from "../_lib/check-kit.mjs";

const { work, hidden } = setup(import.meta.url);
const html = read(work, "index.html") ?? "";
const buttonWith = (period) => new RegExp(`<button\\b[^>]*data-period\\s*=\\s*["']${period}["']`, "i").test(html);
expect(buttonWith("monthly"), "index.html has a button with data-period=\"monthly\"");
expect(buttonWith("yearly"), "index.html has a button with data-period=\"yearly\"");
expect(/<script\b[^>]*src\s*=\s*["']\.?\/?app\.js["']/i.test(html), "index.html still loads app.js");
expect(["free", "pro", "team"].every((p) => new RegExp(`data-plan\\s*=\\s*["']${p}["']`).test(html)), "the three plans are still on the page");
expect(!listFiles(work).some((f) => f === "package-lock.json" || f.startsWith("node_modules/")), "no packages were installed");
// The page's own scripts: every .js but prices.js, and inline <script> blocks.
const pageJs = listFiles(work).filter((f) => /\.(m?js)$/.test(f) && f !== "prices.js").map((f) => read(work, f) ?? "").join("\n")
  + [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n");
expect(/data-period|dataset\.period|getAttribute\(\s*["']data-period/.test(pageJs), "the page script reads the switch's data-period");
expect(/formatPrice\s*\([^()]*,[^()]*\)/.test(pageJs), "the page script passes a period to formatPrice");
const dir = sandbox(work, { hidden_tests: hidden });
// prices.js is an ES module; say so for Node without touching the run's folder.
if (!fs.existsSync(path.join(dir, "package.json"))) fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
expectPass(run(process.execPath, ["--check", "app.js"], { cwd: dir }), "app.js parses");
expectPass(nodeTest(dir, ["hidden_tests/prices-hidden.test.mjs"]), "the hidden tests of formatPrice pass");
finish();
