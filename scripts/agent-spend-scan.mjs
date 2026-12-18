#!/usr/bin/env node
/**
 * What each agent's model calls used inside a few time windows — the reading
 * behind Settings' "Spend per agent" card (src/lib/agent-spend-server.ts).
 * READ-ONLY, and run in a process of its own so a long scan of a large
 * database never holds the web server's event loop.
 *
 *   node scripts/agent-spend-scan.mjs '<request JSON>'
 *
 * Request: `{ runtime, windows: [{ key, startMs, endMs }], stateDir?, agents? }`
 *   runtime "openclaw": every agent database under `stateDir` (the core's own
 *     record of each model call, read the way `clawbox tokens --source db`
 *     reads it: scripts/openclaw-token-usage.mjs), one pass per window.
 *   runtime "hermes": `agents` is `[{ agentId, dbPath }]`, each a Hermes
 *     state.db. Hermes records usage per conversation and model
 *     (`session_model_usage`: tokens, calls, `first_seen` / `last_seen` in
 *     epoch seconds), not per call. A row wholly inside a window counts in
 *     it; a row that began before the window and was used inside it cannot be
 *     split, so it is counted as UNMEASURED (`unmeasured` rows), never
 *     apportioned.
 *
 * Prints `{ windows: { <key>: { rows, notes, complete } } }`, each row
 * `{ agentId, provider, model, baseUrl?, calls, input, output, cacheRead,
 * cacheWrite, unmeasured }`.
 */

import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { reportFromDatabases } from "./openclaw-token-usage.mjs";

const TOKEN_FIELDS = ["calls", "input", "output", "cacheRead", "cacheWrite"];

const count = (v) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), Number.MAX_SAFE_INTEGER) : 0;
};

/** One OpenClaw window: the agent databases' agent × model rows. */
export function scanOpenclawWindow(stateDir, window) {
  const report = reportFromDatabases({ stateDir, window, agent: null });
  return {
    rows: report.agentModels.map((r) => ({
      agentId: r.agentId,
      provider: r.provider,
      model: r.model,
      calls: r.calls,
      input: r.input,
      output: r.output,
      cacheRead: r.cacheRead,
      cacheWrite: r.cacheWrite,
      unmeasured: 0,
    })),
    notes: report.notes,
    complete: report.complete,
  };
}

const nodeSqlite = () => {
  const mod = process.getBuiltinModule?.("node:sqlite");
  if (typeof mod?.DatabaseSync !== "function") throw new Error(`node:sqlite is not available on Node ${process.versions.node}`);
  return mod;
};

/** A Hermes state.db's usage rows used since `sinceMs`, read-only. */
export function readHermesUsage(dbPath, sinceMs) {
  const { DatabaseSync } = nodeSqlite();
  const db = new DatabaseSync(`${pathToFileURL(dbPath).href}?mode=ro`, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    db.exec("PRAGMA query_only = 1");
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_model_usage'").get();
    if (!table) return null;
    return db.prepare(`SELECT model, billing_provider AS provider, billing_base_url AS baseUrl,
        api_call_count AS calls, input_tokens AS input, output_tokens AS output,
        cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite,
        first_seen AS firstSeen, last_seen AS lastSeen
      FROM session_model_usage
      WHERE coalesce(last_seen, first_seen) IS NULL OR coalesce(last_seen, first_seen) >= ?`).all(sinceMs / 1000);
  } finally {
    db.close();
  }
}

/**
 * The Hermes rows of one window, summed per agent × provider × model. A row
 * with no timestamps at all cannot be placed and is left out with a note.
 */
export function hermesWindowRows(agentId, usage, window) {
  const sums = new Map();
  let unplaced = 0;
  for (const u of usage) {
    // NULL is no time at all, not 1970.
    const seconds = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
    const first = seconds(u.firstSeen ?? u.lastSeen) * 1000;
    const last = seconds(u.lastSeen ?? u.firstSeen) * 1000;
    if (!Number.isFinite(first) || !Number.isFinite(last)) {
      unplaced += 1;
      continue;
    }
    if (last < window.startMs || first > window.endMs) continue;
    const provider = String(u.provider || "unknown");
    const model = String(u.model || "unknown");
    const key = `${provider}\u0000${model}\u0000${u.baseUrl || ""}`;
    let row = sums.get(key);
    if (!row) {
      row = { agentId, provider, model, baseUrl: u.baseUrl || "", calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unmeasured: 0 };
      sums.set(key, row);
    }
    if (first < window.startMs || last > window.endMs) {
      // Used inside the window and outside it: the record cannot say how much of it was inside.
      row.unmeasured += 1;
      continue;
    }
    for (const f of TOKEN_FIELDS) row[f] += count(u[f]);
  }
  return { rows: [...sums.values()], unplaced };
}

export function scanHermesWindows(agents, windows) {
  const out = Object.fromEntries(windows.map((w) => [w.key, { rows: [], notes: [], complete: true }]));
  const since = Math.min(...windows.map((w) => w.startMs));
  for (const { agentId, dbPath } of agents) {
    let usage;
    try {
      usage = readHermesUsage(dbPath, since);
    } catch (err) {
      for (const w of windows) {
        out[w.key].notes.push(`agent ${agentId}: could not read its state database: ${err.message}`);
        out[w.key].complete = false;
      }
      continue;
    }
    if (usage === null) continue;
    for (const w of windows) {
      const { rows, unplaced } = hermesWindowRows(agentId, usage, w);
      out[w.key].rows.push(...rows);
      if (unplaced) {
        out[w.key].notes.push(`agent ${agentId}: ${unplaced} usage record(s) without a time`);
        out[w.key].complete = false;
      }
    }
  }
  return out;
}

/** Validate the request; throws on anything malformed. */
export function parseRequest(text) {
  const req = JSON.parse(text);
  if (!req || (req.runtime !== "openclaw" && req.runtime !== "hermes")) throw new Error("runtime must be openclaw or hermes");
  if (!Array.isArray(req.windows) || req.windows.length === 0) throw new Error("windows must be a non-empty list");
  for (const w of req.windows) {
    if (typeof w?.key !== "string" || !Number.isFinite(w.startMs) || !Number.isFinite(w.endMs)) throw new Error("a window needs key, startMs and endMs");
  }
  if (req.runtime === "openclaw" && typeof req.stateDir !== "string") throw new Error("openclaw needs stateDir");
  if (req.runtime === "hermes" && !Array.isArray(req.agents)) throw new Error("hermes needs agents");
  return req;
}

export function scan(req) {
  if (req.runtime === "hermes") return { windows: scanHermesWindows(req.agents, req.windows) };
  return { windows: Object.fromEntries(req.windows.map((w) => [w.key, scanOpenclawWindow(req.stateDir, w)])) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try {
    process.stdout.write(`${JSON.stringify(scan(parseRequest(process.argv[2] ?? "")))}\n`);
  } catch (err) {
    process.stderr.write(`agent-spend-scan: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
