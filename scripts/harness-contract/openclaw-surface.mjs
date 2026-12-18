#!/usr/bin/env node
/**
 * What an installed OpenClaw package offers, in its own words.
 *
 *   node openclaw-surface.mjs <node_modules/openclaw> <usage.json> > openclaw-surface.json
 *
 * The CLI is RUN for its `--help` pages (only the command paths ClawBox's
 * usage names, and the groups above them) and for `config schema --json`;
 * everything else is read from the package itself: the gateway's RPC method
 * table and event list and the plugin hook names out of `dist/` (found by
 * content — the bundle file names are hashed), and `package.json`'s own
 * `openclaw.schemaVersions` and `engines`.
 *
 * Every run gets an environment built from nothing, with HOME, OPENCLAW_HOME,
 * OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH in a fresh temporary directory:
 * the CLI migrates the state it finds on first touch, so it must never be
 * pointed at a real ~/.openclaw.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const [pkgDir, usagePath] = process.argv.slice(2);
if (!pkgDir || !usagePath) {
  console.error("usage: openclaw-surface.mjs <node_modules/openclaw> <usage.json>");
  process.exit(2);
}
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf-8"));
const usage = JSON.parse(fs.readFileSync(usagePath, "utf-8"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-surface-"));
for (const d of [".openclaw", ".config", ".cache", ".local/share", "tmp"]) fs.mkdirSync(path.join(home, d), { recursive: true });

const ENV = {
  PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
  HOME: home, USERPROFILE: home, OPENCLAW_HOME: home,
  OPENCLAW_STATE_DIR: path.join(home, ".openclaw"), OPENCLAW_CONFIG_PATH: path.join(home, ".openclaw", "openclaw.json"),
  OPENCLAW_NO_AUTO_UPDATE: "1", OPENCLAW_NO_RESPAWN: "1", OPENCLAW_DISABLE_BONJOUR: "1", OPENCLAW_SKIP_CHANNELS: "1",
  XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache"),
  XDG_DATA_HOME: path.join(home, ".local/share"), XDG_RUNTIME_DIR: path.join(home, "tmp"), TMPDIR: path.join(home, "tmp"),
  NO_COLOR: "1", FORCE_COLOR: "0", TERM: "dumb", COLUMNS: "200", CI: "1", LANG: "C.UTF-8",
};
const cli = (args) => new Promise((resolve) => {
  execFile(process.execPath, [path.join(pkgDir, "openclaw.mjs"), ...args], { env: ENV, cwd: home, timeout: 120_000, maxBuffer: 64 << 20 },
    (err, stdout, stderr) => resolve({ code: err ? err.code ?? 1 : 0, stdout, stderr }));
});

// ── the help tree, for the paths ClawBox uses ───────────────────────────────
let running = 0;
const queue = [];
const limited = async (fn) => {
  while (running >= 6) await new Promise((r) => queue.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    queue.shift()?.();
  }
};
const helpCache = new Map();
const help = (words) => {
  const key = words.join(" ");
  if (!helpCache.has(key)) helpCache.set(key, limited(() => cli([...words, "--help"])).then(({ stdout, stderr }) => parseHelp(stdout || stderr)));
  return helpCache.get(key);
};

function parseHelp(text) {
  const lines = text.split("\n");
  const usageLine = lines.find((l) => l.startsWith("Usage: openclaw")) ?? "";
  const tokens = usageLine.replace(/^Usage: openclaw\s*/, "").split(/\s+/).filter(Boolean);
  const pathTokens = tokens.filter((t) => !/^[[<]/.test(t));
  const slots = tokens.filter((t) => /^[[<]/.test(t) && !/^\[(options|command)\]$/.test(t));
  const last = pathTokens[pathTokens.length - 1] ?? "";
  const section = (name) => {
    const at = lines.findIndex((l) => l === `${name}:`);
    if (at < 0) return [];
    const out = [];
    for (let i = at + 1; i < lines.length && (lines[i].startsWith(" ") || lines[i] === ""); i++) if (lines[i].trim()) out.push(lines[i]);
    return out;
  };
  const children = section("Commands").filter((l) => /^ {2}[a-z]/.test(l)).map((l) => l.trim().split(/\s+/)[0])
    .flatMap((n) => n.split("|")).filter((n) => n !== "help");
  const options = new Set();
  for (const l of section("Options").filter((x) => /^ {2}-/.test(x))) {
    const spec = l.trim().split(/ {2,}/)[0];
    // As listed: commander accepts `--x` beside `--no-x` only when it lists both.
    for (const m of spec.matchAll(/(?:^|[\s,])(--?[A-Za-z0-9][A-Za-z0-9-]*)/g)) options.add(m[1]);
  }
  return {
    usage: usageLine,
    canonical: pathTokens.map((t) => t.split("|")[0]),
    aliases: last.includes("|") ? last.split("|").slice(1) : [],
    positional: slots,
    children,
    options: [...options].sort(),
  };
}

const cliTree = {};
const wanted = new Set(usage.usages.filter((u) => u.harness === "openclaw" && u.kind === "cli").map((u) => JSON.stringify([...u.words, ...u.rest.filter((r) => typeof r === "string" && /^[a-z][a-z0-9-]*$/.test(r))])));
await Promise.all([...wanted].map(async (json) => {
  const words = JSON.parse(json);
  const at = [];
  cliTree[""] = await help([]);
  for (const w of words) {
    const node = await help(at);
    if (!node.children.length) break;
    const child = await help([...at, w]);
    cliTree[[...at, w].join(" ")] = child;
    if (!node.children.includes(w) && !child.aliases.includes(w)) break;
    at.push(w);
  }
}));

// ── the config schema ───────────────────────────────────────────────────────
const schemaRun = await cli(["config", "schema", "--json"]);
let configPaths = null;
try {
  const schema = JSON.parse(schemaRun.stdout.slice(schemaRun.stdout.indexOf("{")));
  const rows = new Set();
  const walk = (s, p, depth) => {
    if (!s || typeof s !== "object" || depth > 16) return;
    if (p) rows.add(p);
    for (const [k, c] of Object.entries(s.properties || {})) walk(c, p ? `${p}.${k}` : k, depth + 1);
    if (s.additionalProperties && typeof s.additionalProperties === "object") walk(s.additionalProperties, `${p}.*`, depth + 1);
    if (s.patternProperties) for (const c of Object.values(s.patternProperties)) walk(c, `${p}.*`, depth + 1);
    if (s.items && typeof s.items === "object") walk(s.items, `${p}.*`, depth + 1);
    for (const alt of [...(s.anyOf || []), ...(s.oneOf || []), ...(s.allOf || [])]) walk(alt, p, depth + 1);
  };
  walk(schema, "", 0);
  configPaths = [...rows].sort();
} catch {
  configPaths = null;
}

// ── dist: RPC methods, events, plugin hooks (located by content) ────────────
const dist = path.join(pkgDir, "dist");
const distFiles = fs.readdirSync(dist).filter((f) => /\.(m?js)$/.test(f)).map((f) => path.join(dist, f));
const holding = (needle) => distFiles.filter((f) => fs.readFileSync(f, "utf-8").includes(needle));
const literalAfter = (file, marker, closer) => {
  const src = fs.readFileSync(file, "utf-8");
  const start = src.indexOf(marker);
  const end = src.indexOf(closer, start);
  return start >= 0 && end > start ? src.slice(start + marker.length, end + closer.length) : null;
};
// From 2026.11.12 the bundle is minified: `const X=[` with no spaces, strings
// in backticks rather than double quotes, a whole table on one line. So the
// three tables below are found by a declaration that takes either spelling and
// cut out by their own brackets, strings and comments skipped, rather than by
// the closing line (`\n];`, `\n}`) that only a formatted bundle has.
const declared = (name) => new RegExp(`\\bconst ${name}\\s*=\\s*(?=[[{])`);
const holdingTable = (name) => distFiles.filter((f) => declared(name).test(fs.readFileSync(f, "utf-8")));
/**
 * The `[…]` or `{…}` literal assigned to `name` in `file` as text, the keys at
 * its top level when it is an object, and the tables it spreads in at its top
 * level (`...OTHER`); null when it does not close or holds an interpolated
 * string (not a plain table).
 */
const tableOf = (file, name) => {
  const src = fs.readFileSync(file, "utf-8");
  const found = declared(name).exec(src);
  if (!found) return null;
  const start = found.index + found[0].length;
  const isObject = src[start] === "{";
  const keys = [];
  const spreads = [];
  let depth = 0;
  let keyNext = false;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < src.length && src[i] !== c; i++) {
        if (src[i] === "\\") i++;
        else if (c === "`" && src[i] === "$" && src[i + 1] === "{") return null;
      }
      keyNext = false;
    } else if (c === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
      const end = src[i + 1] === "/" ? src.indexOf("\n", i) : src.indexOf("*/", i + 2) + 1;
      if (end <= 0) return null;
      i = end;
    } else if (c === "[" || c === "{" || c === "(") {
      depth++;
      keyNext = isObject && depth === 1;
    } else if (c === "]" || c === "}" || c === ")") {
      if (--depth === 0) return { text: src.slice(start, i + 1), keys, spreads };
      keyNext = false;
    } else if (c === ",") {
      keyNext = isObject && depth === 1;
    } else if (keyNext && !/\s/.test(c)) {
      const key = /^([A-Za-z_$][\w$]*)\s*:/.exec(src.slice(i, i + 200));
      const spread = /^\.\.\.([A-Za-z_$][\w$]*)\s*[,}]/.exec(src.slice(i, i + 200));
      if (key) keys.push(key[1]);
      else if (spread) spreads.push(spread[1]);
      keyNext = false;
    }
  }
  return null;
};

let rpcMethods = null;
const specFiles = holdingTable("CORE_GATEWAY_METHOD_SPECS");
if (specFiles.length === 1) {
  const literal = tableOf(specFiles[0], "CORE_GATEWAY_METHOD_SPECS")?.text ?? "null";
  // Free identifiers in the table evaluate to a stand-in that prints its own name.
  const standIn = (name) => { const f = function () { return name; }; f.toString = () => name; f[Symbol.iterator] = function* () {}; return f; };
  const builtins = new Set(["Object", "Array", "Set", "Map", "Symbol", "JSON", "String", "Number", "Boolean", "undefined"]);
  const scope = new Proxy({}, { has: (_t, k) => typeof k === "string" && !builtins.has(k), get: (_t, k) => (k === Symbol.unscopables ? undefined : standIn(String(k))) });
  try {
    const rows = vm.runInNewContext(`(function (scope) { with (scope) { return ${literal}; } })`)(scope);
    rpcMethods = rows.map((r) => String(r[0])).sort();
  } catch {
    rpcMethods = null;
  }
}
const stringsIn = (text) => (text ? [...text.matchAll(/"([^"]+)"|`([^`]+)`/g)].map((m) => m[1] ?? m[2]) : null);
const eventFiles = holdingTable("GATEWAY_EVENTS");
const events = eventFiles.length === 1 ? stringsIn(tableOf(eventFiles[0], "GATEWAY_EVENTS")?.text) : null;
// The plugin hook names. Through 2026.11.3 they are a `pluginHookNameSet`
// (a `new Set([...])` of strings); from 2026.11.5 they are the KEYS of the
// `PLUGIN_HOOK_METADATA` table (each value says what the hook may do, never
// the name). Either form must be found in exactly one file, or the check says
// it cannot vouch for the hooks.
let hooks = null;
const hookSetFiles = holding("const pluginHookNameSet = ");
const hookTableFiles = holdingTable("PLUGIN_HOOK_METADATA");
if (hookSetFiles.length === 1 && hookTableFiles.length === 0) {
  hooks = stringsIn(literalAfter(hookSetFiles[0], "const pluginHookNameSet = ", "]);"));
} else if (hookTableFiles.length === 1 && hookSetFiles.length === 0) {
  // Read as text, never evaluated: this is a bundle of a package that was
  // installed with --ignore-scripts precisely so that nothing in it runs. The
  // table's own keys are the names at its top level (a hook's settings sit one
  // level deeper); a table that yields none means the check cannot vouch for
  // the hooks. From 2026.12 part of it is spread in from a table beside it
  // (`...MODEL_HOOK_METADATA`: before_model_request, llm_input, …), whose keys
  // are hooks as well; a spread that is not a plain table in the same file
  // means the check cannot vouch for the hooks either.
  const names = [];
  let vouched = true;
  const seen = new Set();
  const collect = (name, depth) => {
    if (seen.has(name)) return;
    if (depth > 4) {
      vouched = false;
      return;
    }
    seen.add(name);
    const table = tableOf(hookTableFiles[0], name);
    if (!table) {
      vouched = false;
      return;
    }
    names.push(...table.keys);
    for (const spread of table.spreads) collect(spread, depth + 1);
  };
  collect("PLUGIN_HOOK_METADATA", 0);
  hooks = vouched && names.length > 0 ? [...new Set(names)] : null;
}

const version = await cli(["--version"]);
fs.rmSync(home, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify({
  version: pkg.version,
  build: /\(([0-9a-f]+)\)/.exec(version.stdout)?.[1] ?? null,
  schemaVersions: pkg.openclaw?.schemaVersions ?? null,
  engines: pkg.engines ?? null,
  cli: cliTree,
  configPaths,
  rpcMethods,
  events: events?.sort() ?? null,
  hooks: hooks?.sort() ?? null,
}, null, 1)}\n`);
