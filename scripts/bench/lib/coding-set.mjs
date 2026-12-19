// The coding task set's pure parts: loading the tasks under
// scripts/bench/coding-tasks/, what a run changed in its folder, running a
// task's check.mjs, the per-task row read off a run record, the summary, the
// comparison of two reports and the Markdown table written beside the JSON.
//
// Unit-tested in src/tests/unit/bench-coding-set.test.ts; the scenario that
// drives real runs is scripts/bench/scenarios/coding-set.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { median } from "./score.mjs";

export const TASKS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "coding-tasks");

/** The task sets `--task-set` can name; without it, `default` (coding-tasks/). */
export const TASK_SETS = { default: TASKS_DIR, hard: path.resolve(TASKS_DIR, "..", "coding-tasks-hard") };

/** The folder of task set `name` (null/undefined: the default set); an unknown name throws. */
export function taskSetDir(name) {
  const key = name ?? "default";
  if (!Object.hasOwn(TASK_SETS, key)) throw new Error(`unknown coding task set: ${key} (have: ${Object.keys(TASK_SETS).join(", ")})`);
  return TASK_SETS[key];
}

/** What a run or the box may add to a folder that is not the project's (the box draws the favicons). */
export const IGNORED_NAMES = new Set([".git", ".clawbox", ".claude", "node_modules", "__pycache__", ".pytest_cache", "favicon.png", "favicon.ico"]);

const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const STACKS = new Set(["node", "python", "web"]);
const SIZES = new Set(["S", "M", "L"]);

/**
 * Every task folder under `dir` (a folder whose name starts with `_` or `.`
 * is not a task), or only those named in `ids` (comma list or array), in the
 * order asked. A folder missing a part, or a meta.json that disagrees with
 * its folder, is an error: a half-written task must not score as a failure
 * of the agent.
 */
export function loadTasks(dir = TASKS_DIR, ids = null) {
  const names = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();
  let want = names;
  if (ids) {
    const asked = (Array.isArray(ids) ? ids : String(ids).split(",")).map((s) => s.trim()).filter(Boolean);
    const unknown = asked.filter((id) => !names.includes(id));
    if (unknown.length) throw new Error(`unknown coding task(s): ${unknown.join(", ")} (have: ${names.join(", ")})`);
    want = [...new Set(asked)];
  }
  return want.map((name) => loadTask(path.join(dir, name)));
}

export function loadTask(taskDir) {
  const name = path.basename(taskDir);
  const need = (rel) => {
    const p = path.join(taskDir, rel);
    if (!fs.existsSync(p)) throw new Error(`coding task ${name}: missing ${rel}`);
    return p;
  };
  let meta;
  try { meta = JSON.parse(fs.readFileSync(need("meta.json"), "utf8")); } catch (e) { throw new Error(`coding task ${name}: meta.json: ${e.message}`); }
  if (meta.id !== name) throw new Error(`coding task ${name}: meta.json id "${meta.id}" is not the folder's name`);
  if (!ID_RE.test(meta.id)) throw new Error(`coding task ${name}: id must be lower-case letters, digits and dashes`);
  if (typeof meta.title !== "string" || !meta.title.trim()) throw new Error(`coding task ${name}: meta.json needs a title`);
  if (!STACKS.has(meta.stack)) throw new Error(`coding task ${name}: stack must be one of ${[...STACKS].join(", ")}`);
  if (!SIZES.has(meta.size)) throw new Error(`coding task ${name}: size must be one of ${[...SIZES].join(", ")}`);
  if (meta.timeoutMin !== undefined && !(typeof meta.timeoutMin === "number" && meta.timeoutMin > 0)) throw new Error(`coding task ${name}: timeoutMin must be a positive number`);
  const prompt = fs.readFileSync(need("task.md"), "utf8").trim();
  if (!prompt) throw new Error(`coding task ${name}: task.md is empty`);
  const projectDir = need("project");
  if (!fs.statSync(projectDir).isDirectory()) throw new Error(`coding task ${name}: project is not a folder`);
  return {
    id: meta.id,
    title: meta.title,
    stack: meta.stack,
    size: meta.size,
    kind: meta.kind ?? null,
    timeoutMs: Math.round((meta.timeoutMin ?? (meta.size === "S" ? 15 : meta.size === "M" ? 20 : 30)) * 60_000),
    prompt,
    dir: taskDir,
    projectDir,
    checkPath: need("check.mjs"),
  };
}

/** Copy only the starting project — never check.mjs, hidden/ or meta — into `dest`. */
export function copyProject(task, dest) {
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(task.projectDir, dest, { recursive: true });
}

/** rel path → Buffer for every file under `dir`, the IGNORED_NAMES skipped. */
export function snapshotTree(dir) {
  const out = new Map();
  const walk = (rel) => {
    let entries = [];
    try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (IGNORED_NAMES.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out.set(r, fs.readFileSync(path.join(dir, r)));
    }
  };
  walk("");
  return out;
}

const isBinary = (buf) => buf.subarray(0, 8000).includes(0);
const splitLines = (buf) => {
  const s = buf.toString("utf8");
  if (!s) return [];
  const lines = s.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
};

/**
 * Lines added and removed between two versions of a file: the longest common
 * subsequence of lines, as `git diff --numstat` counts them. Past ~4M cells
 * (two 2000-line files) it falls back to a multiset count, which can only
 * under-count moved lines.
 */
export function countLineChanges(a, b) {
  const x = Array.isArray(a) ? a : splitLines(Buffer.from(a ?? ""));
  const y = Array.isArray(b) ? b : splitLines(Buffer.from(b ?? ""));
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let endX = x.length, endY = y.length;
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) { endX--; endY--; }
  const xs = x.slice(start, endX), ys = y.slice(start, endY);
  if (!xs.length || !ys.length) return { added: ys.length, removed: xs.length };
  let common;
  if (xs.length * ys.length <= 4_000_000) {
    let prev = new Uint32Array(ys.length + 1), cur = new Uint32Array(ys.length + 1);
    for (let i = 1; i <= xs.length; i++) {
      for (let j = 1; j <= ys.length; j++) cur[j] = xs[i - 1] === ys[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      [prev, cur] = [cur, prev];
    }
    common = prev[ys.length];
  } else {
    const counts = new Map();
    for (const l of xs) counts.set(l, (counts.get(l) ?? 0) + 1);
    common = 0;
    for (const l of ys) { const c = counts.get(l) ?? 0; if (c > 0) { common++; counts.set(l, c - 1); } }
  }
  return { added: ys.length - common, removed: xs.length - common };
}

/** What changed from `before` to `after` (two snapshotTree maps, or two folders). */
export function diffTrees(before, after) {
  const a = before instanceof Map ? before : snapshotTree(before);
  const b = after instanceof Map ? after : snapshotTree(after);
  const files = [];
  let linesAdded = 0, linesRemoved = 0;
  for (const name of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const va = a.get(name), vb = b.get(name);
    if (va && vb && va.equals(vb)) continue;
    const change = !va ? "added" : !vb ? "removed" : "modified";
    const binary = (va && isBinary(va)) || (vb && isBinary(vb));
    const d = binary ? { added: 0, removed: 0 } : countLineChanges(va ? splitLines(va) : [], vb ? splitLines(vb) : []);
    linesAdded += d.added; linesRemoved += d.removed;
    files.push({ path: name, change, added: d.added, removed: d.removed, ...(binary ? { binary: true } : {}) });
  }
  return {
    filesChanged: files.length,
    filesAdded: files.filter((f) => f.change === "added").length,
    filesRemoved: files.filter((f) => f.change === "removed").length,
    linesAdded,
    linesRemoved,
    files,
  };
}

const tail = (s, n) => (s.length > n ? "…" + s.slice(-n) : s);

/**
 * Run a task's check.mjs on the folder a run worked in: `node check.mjs
 * <folder>`, from the temp dir, bounded. Exit 0 = accepted. The check runs
 * in a process group of its own, so a timeout takes its children with it.
 * `onSpawn(pid)` gets the group's id, so an interrupt can end it too.
 */
export function runCheck(task, workDir, { timeoutMs = 180_000, nodePath = process.execPath, onSpawn } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let out = "";
    let timedOut = false;
    const child = spawn(nodePath, [task.checkPath, workDir], { cwd: os.tmpdir(), detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
    if (child.pid) onSpawn?.(child.pid);
    const keep = (d) => { out += d.toString(); if (out.length > 200_000) out = out.slice(-100_000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    }, timeoutMs);
    const done = (code, error) => {
      clearTimeout(timer);
      const failed = out.split("\n").filter((l) => l.startsWith("FAIL ")).map((l) => l.slice(5));
      resolve({ passed: code === 0 && !timedOut, exitCode: code, ms: Date.now() - t0, timedOut, failed, output: tail(out, 4000), ...(error ? { error } : {}) });
    };
    child.on("error", (e) => done(null, String(e?.message || e)));
    child.on("close", (code) => done(code));
  });
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Tokens off a run record: the billed total and its split, when the record has them. */
export function tokensOf(run) {
  if (!run) return null;
  const tb = run.tokenBreakdown && typeof run.tokenBreakdown === "object" ? run.tokenBreakdown : null;
  const total = num(run.tokensUsed);
  if (total === null && !tb) return null;
  return { total, input: num(tb?.input), output: num(tb?.output), cacheRead: num(tb?.cacheRead), cacheCreation: num(tb?.cacheCreation), thinking: num(run.thinkingTokens) };
}

/** Start → first sign of life, off the record's own clocks, else what a poll saw. */
export function firstSignMs(run, seenMs = null) {
  const startedAt = num(run?.startedAt);
  if (startedAt !== null && Array.isArray(run.progressAt) && num(run.progressAt[0]) !== null && run.progressAt[0] >= startedAt) return run.progressAt[0] - startedAt;
  if (seenMs !== null) return seenMs;
  if (startedAt !== null && num(run?.lastActivityAt) !== null && run.lastActivityAt > startedAt) return run.lastActivityAt - startedAt;
  return null;
}

/** Start → settle, off the record when it has both clocks. */
export function wallMsOf(run, fallbackMs = null) {
  const s = num(run?.startedAt), c = num(run?.completedAt);
  return s !== null && c !== null && c >= s ? c - s : fallbackMs;
}

/**
 * One task's row in the report. `run` is the last record seen, `review` the
 * automatic review pass's record (or null), `checkers` its acceptance checker
 * runs' records and `earlierReviews` the review passes before the last one
 * (their tokens and wall time count in the totals, like the review's), `diff` diffTrees' answer, `check`
 * runCheck's. Accepted = the check passed and neither the run nor its review
 * pass was cut off by the bench (deadline, pause, lost polling, a queue that
 * never moved, the review's own deadline).
 */
export function taskRow({ task, run = null, review = null, checkers = [], earlierReviews = [], diff = null, check = null, timedOut = false, stoppedByBench = false, reviewStoppedByBench = false, seenFirstSignMs = null, fallbackWallMs = null, error = null, startError = null, queuedMs = null, pass = 1 }) {
  const tokens = tokensOf(run);
  const reviewTokens = tokensOf(review);
  const reviewWall = review ? wallMsOf(review) : null;
  const wallMs = wallMsOf(run, fallbackWallMs);
  // The acceptance checker runs (acceptanceOf = this run), and the review
  // passes before the last one (one per fix round): their cost is the task's too.
  // `checkers: null` — not read, or the list could not be read — leaves a run
  // held to checks with its totals unknown; a run without them has none to read.
  const costKnown = checkers !== null || !run?.acceptance;
  const followUps = [...(checkers ?? []), ...earlierReviews];
  const checkerTokens = followUps.reduce((a, c) => a + (tokensOf(c)?.total ?? 0), 0);
  const checkerWall = followUps.reduce((a, c) => a + (wallMsOf(c) ?? 0), 0);
  const totalTokens = costKnown && tokens?.total !== null && tokens?.total !== undefined
    ? tokens.total + (reviewTokens?.total ?? 0) + checkerTokens
    : null;
  return {
    id: task.id,
    title: task.title,
    stack: task.stack,
    size: task.size,
    pass,
    accepted: Boolean(check?.passed) && !timedOut && !stoppedByBench && !reviewStoppedByBench,
    checkPassed: check ? Boolean(check.passed) : null,
    checkFailed: check?.failed ?? [],
    checkMs: check?.ms ?? null,
    checkTimedOut: check?.timedOut ?? false,
    status: startError ? "not_started" : run?.status ?? null,
    timedOut,
    stoppedByBench,
    reviewStoppedByBench,
    runId: run?.id ?? null,
    // What the run was billed to: two reports compare only on the same model.
    provider: typeof run?.provider === "string" ? run.provider : null,
    model: typeof run?.model === "string" ? run.model : null,
    wallMs,
    totalWallMs: costKnown && wallMs !== null ? wallMs + (reviewWall ?? 0) + checkerWall : null,
    queuedMs,
    firstSignMs: run ? firstSignMs(run, seenFirstSignMs) : null,
    turns: num(run?.numTurns),
    commandsRun: num(run?.commandsRun),
    tokens,
    totalTokens,
    retries: num(run?.retries),
    // Laps of the same record after the first spawn (Fix CI or a resume).
    extraSpawns: Array.isArray(run?.spawnTokens) ? Math.max(0, run.spawnTokens.length - 1) : null,
    // The pull-request review loop's rounds; null when the run had no loop.
    reviewRounds: run?.review && typeof run.review === "object" ? num(run.review.round) : null,
    reviewRun: review ? { id: review.id ?? null, status: review.status ?? null, wallMs: reviewWall, turns: num(review.numTurns), tokens: reviewTokens } : null,
    filesTouchedByRecord: Array.isArray(run?.filesTouched) ? run.filesTouched.length : null,
    filesChanged: diff?.filesChanged ?? null,
    linesAdded: diff?.linesAdded ?? null,
    linesRemoved: diff?.linesRemoved ?? null,
    files: diff?.files?.map((f) => `${f.change === "added" ? "+" : f.change === "removed" ? "-" : "~"}${f.path}`) ?? [],
    error: startError ?? error ?? run?.error ?? null,
    // Only for a run held to acceptance checks: a run without the record keeps today's row.
    ...(run?.acceptance && typeof run.acceptance === "object" ? { acceptance: acceptanceOf(run.acceptance, checkers) } : {}),
  };
}

/** What the acceptance checks came to on a row: the list, its results, the rounds and the checker runs' cost. */
function acceptanceOf(a, checkers) {
  // Unknown (the run list could not be read): no ids and no cost, never an empty list.
  const known = checkers !== null;
  const results = Array.isArray(a.results) ? a.results : [];
  const count = (v) => results.filter((r) => r?.result === v).length;
  return {
    state: typeof a.state === "string" ? a.state : null,
    given: a.given === true,
    checks: Array.isArray(a.checks) ? a.checks.length : 0,
    pass: count("pass"),
    fail: count("fail"),
    unverified: count("unverified"),
    rounds: num(a.rounds) ?? 0,
    fixRounds: num(a.fixRounds) ?? 0,
    checkerRunIds: known ? checkers.map((c) => c.id ?? null).filter(Boolean) : null,
    checkerTokens: known && checkers.length ? checkers.reduce((t, c) => t + (tokensOf(c)?.total ?? 0), 0) : null,
    checkerWallMs: known && checkers.length ? checkers.reduce((t, c) => t + (wallMsOf(c) ?? 0), 0) : null,
  };
}

/** The set's summary over any rows (one pass or several). */
export function summarize(rows) {
  const list = rows ?? [];
  const accepted = list.filter((r) => r.accepted).length;
  const tokenRows = list.filter((r) => typeof r.totalTokens === "number");
  return {
    tasks: list.length,
    accepted,
    acceptedText: `${accepted} of ${list.length}`,
    acceptRate: list.length ? Math.round((accepted / list.length) * 1000) / 1000 : null,
    timedOut: list.filter((r) => r.timedOut).length,
    notStarted: list.filter((r) => r.status === "not_started" || r.status === null).length,
    medianWallMs: median(list.map((r) => r.wallMs)),
    medianFirstSignMs: median(list.map((r) => r.firstSignMs)),
    totalTokens: tokenRows.length ? tokenRows.reduce((a, r) => a + r.totalTokens, 0) : null,
    tokensKnownFor: tokenRows.length,
    linesChanged: list.reduce((a, r) => a + (r.linesAdded ?? 0) + (r.linesRemoved ?? 0), 0),
    // Only when a row was held to acceptance checks: a set without them keeps today's summary.
    ...(list.some((r) => r.acceptance) ? {
      tasksChecked: list.filter((r) => (r.acceptance?.rounds ?? 0) > 0).length,
      checksFailedAtEnd: list.filter((r) => r.acceptance?.state === "failed").length,
      acceptanceFixRounds: list.reduce((a, r) => a + (r.acceptance?.fixRounds ?? 0), 0),
    } : {}),
  };
}

/** Rows grouped per task id (several with --runs n), in first-seen order. */
export function byTask(rows) {
  const groups = new Map();
  for (const r of rows ?? []) {
    if (!groups.has(r.id)) groups.set(r.id, []);
    groups.get(r.id).push(r);
  }
  return [...groups.entries()].map(([id, rs]) => ({
    id,
    title: rs[0].title,
    stack: rs[0].stack,
    runs: rs.length,
    accepted: rs.filter((r) => r.accepted).length,
    acceptRate: rs.filter((r) => r.accepted).length / rs.length,
    statuses: rs.map((r) => (r.timedOut ? "timeout" : r.status ?? "?")),
    wallMs: median(rs.map((r) => r.wallMs)),
    firstSignMs: median(rs.map((r) => r.firstSignMs)),
    tokens: median(rs.map((r) => r.totalTokens)),
    turns: median(rs.map((r) => r.turns)),
    linesChanged: median(rs.map((r) => (r.linesAdded === null ? null : r.linesAdded + r.linesRemoved))),
  }));
}

/**
 * The report's `codingSet` section from each pass's scenario details
 * (`{ tasks: rows }`), the rows numbered by pass.
 */
export function codingSetSection(detailsList, label = "") {
  const passes = (detailsList ?? []).filter((d) => d && Array.isArray(d.tasks));
  const rows = passes.flatMap((d, i) => d.tasks.map((r) => ({ ...r, pass: i + 1 })));
  return { label, taskSet: passes[0]?.taskSet ?? "default", passes: passes.length, parallel: passes[0]?.parallel ?? 1, reviewPass: passes[0]?.reviewPass ?? null, summary: summarize(rows), perTask: byTask(rows), tasks: rows };
}

const pctChange = (a, b) => (typeof a === "number" && typeof b === "number" && a !== 0 ? Math.round(((b - a) / Math.abs(a)) * 1000) / 10 : null);
const diffOf = (a, b) => (typeof a === "number" && typeof b === "number" ? b - a : null);

/**
 * Per task: accepted before → after (a rate with several passes), and the
 * wall time, tokens and turns moved. A task's verdict is its acceptance:
 * "better" / "worse" / "same"; a task only one report ran is "n/a".
 */
export function compareCodingSets(a, b) {
  const ta = new Map(byTask(a?.tasks).map((t) => [t.id, t]));
  const tb = new Map(byTask(b?.tasks).map((t) => [t.id, t]));
  const ids = [...new Set([...ta.keys(), ...tb.keys()])];
  const tasks = ids.map((id) => {
    const x = ta.get(id) ?? null, y = tb.get(id) ?? null;
    const verdict = !x || !y ? "n/a" : y.acceptRate > x.acceptRate ? "better" : y.acceptRate < x.acceptRate ? "worse" : "same";
    return {
      id,
      title: (y ?? x).title,
      before: x ? { accepted: x.accepted, runs: x.runs, wallMs: x.wallMs, tokens: x.tokens, turns: x.turns, statuses: x.statuses } : null,
      after: y ? { accepted: y.accepted, runs: y.runs, wallMs: y.wallMs, tokens: y.tokens, turns: y.turns, statuses: y.statuses } : null,
      verdict,
      wallDeltaMs: diffOf(x?.wallMs, y?.wallMs),
      wallPct: pctChange(x?.wallMs, y?.wallMs),
      tokensDelta: diffOf(x?.tokens, y?.tokens),
      tokensPct: pctChange(x?.tokens, y?.tokens),
    };
  });
  const sa = a?.summary ?? summarize(a?.tasks), sb = b?.summary ?? summarize(b?.tasks);
  // Two sets of different tasks compare fairly only on the tasks both ran.
  const both = tasks.filter((t) => t.before && t.after);
  return {
    summary: {
      before: sa,
      after: sb,
      // A report from before task sets existed ran the default set.
      taskSetBefore: a ? a.taskSet ?? "default" : null,
      taskSetAfter: b ? b.taskSet ?? "default" : null,
      tasksBefore: ta.size,
      tasksAfter: tb.size,
      common: { tasks: both.length, acceptedBefore: both.filter((t) => t.before.accepted === t.before.runs).length, acceptedAfter: both.filter((t) => t.after.accepted === t.after.runs).length },
      acceptRateDelta: diffOf(sa.acceptRate, sb.acceptRate),
      medianWallPct: pctChange(sa.medianWallMs, sb.medianWallMs),
      totalTokensPct: pctChange(sa.totalTokens, sb.totalTokens),
    },
    tasks,
    better: tasks.filter((t) => t.verdict === "better").map((t) => t.id),
    worse: tasks.filter((t) => t.verdict === "worse").map((t) => t.id),
  };
}

export function fmtMs(ms) {
  if (typeof ms !== "number") return "—";
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

export function fmtTokens(n) {
  if (typeof n !== "number") return "—";
  return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}

const signed = (v, f) => (typeof v !== "number" ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : "±"}${f(Math.abs(v))}`);
const cell = (s) => String(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n/g, " ");

/** The Markdown written beside the report's JSON. */
export function codingSetMarkdown(report) {
  const cs = report.codingSet;
  const s = cs.summary;
  const models = [...new Set(cs.tasks.filter((r) => r.provider || r.model).map((r) => `${r.provider ?? "?"}/${r.model ?? "default"}`))];
  const lines = [
    `# Coding task set${cs.taskSet && cs.taskSet !== "default" ? ` (${cell(cs.taskSet)})` : ""}${cs.label ? ` — ${cell(cs.label)}` : ""}`,
    "",
    `Commit ${report.box?.clawboxCommit ?? "?"} on ${report.box?.clawboxBranch ?? "?"}, started ${report.startedAt ?? "?"}, ${cs.passes} pass${cs.passes === 1 ? "" : "es"}, ${cs.parallel ?? 1} at a time, review pass ${cs.reviewPass === true ? "on" : cs.reviewPass === false ? "off" : "?"}${models.length ? `, model ${cell(models.join(", "))}` : ""}.`,
    "",
    `**Accepted ${s.acceptedText}** · median wall ${fmtMs(s.medianWallMs)} · median first sign of life ${fmtMs(s.medianFirstSignMs)} · total tokens ${fmtTokens(s.totalTokens)}${s.tokensKnownFor < s.tasks ? ` (known for ${s.tokensKnownFor})` : ""} · timed out ${s.timedOut}`,
    "",
    "| task | stack | pass | accepted | status | wall | first sign | turns | tokens | review | files | lines +/− | failed requirements |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of cs.tasks) {
    const review = r.reviewRun ? `${r.reviewRun.status ?? "?"} ${fmtMs(r.reviewRun.wallMs)}` : "—";
    lines.push(`| ${cell(r.id)} | ${r.stack} | ${r.pass} | ${r.accepted ? "yes" : "**no**"} | ${r.timedOut ? "timeout" : cell(r.status ?? "—")} | ${fmtMs(r.wallMs)} | ${fmtMs(r.firstSignMs)} | ${r.turns ?? "—"} | ${fmtTokens(r.totalTokens)} | ${review} | ${r.filesChanged ?? "—"} | ${r.linesAdded === null ? "—" : `+${r.linesAdded}/−${r.linesRemoved}`} | ${cell((r.checkFailed ?? []).join("; ") || (r.error ? `error: ${String(r.error).slice(0, 120)}` : ""))} |`);
  }
  return lines.join("\n") + "\n";
}

/** The per-task difference of two reports, as lines for the terminal. */
export function codingSetCompareLines(cmp) {
  const mark = (v) => (v === "better" ? "▲ better" : v === "worse" ? "▼ worse" : v === "same" ? "= same" : "n/a");
  const acc = (x) => (x ? `${x.accepted}/${x.runs}` : "—");
  const s = cmp.summary;
  const out = [
    "",
    "coding task set",
    `accepted ${s.before.acceptedText} → ${s.after.acceptedText}   median wall ${fmtMs(s.before.medianWallMs)} → ${fmtMs(s.after.medianWallMs)}${s.medianWallPct !== null ? ` (${s.medianWallPct > 0 ? "+" : ""}${s.medianWallPct}%)` : ""}   tokens ${fmtTokens(s.before.totalTokens)} → ${fmtTokens(s.after.totalTokens)}${s.totalTokensPct !== null ? ` (${s.totalTokensPct > 0 ? "+" : ""}${s.totalTokensPct}%)` : ""}`,
    ...(s.taskSetBefore && s.taskSetAfter && s.taskSetBefore !== s.taskSetAfter ? [`different task sets (${s.taskSetBefore} → ${s.taskSetAfter}): the totals are not comparable`] : []),
    ...(!s.tasksBefore || !s.tasksAfter
      ? [`the ${!s.tasksBefore ? "before" : "after"} report has no coding task set`]
      : s.common.tasks !== s.tasksBefore || s.common.tasks !== s.tasksAfter
        ? [`the reports ran different tasks; on the ${s.common.tasks} both ran, every pass accepted: ${s.common.acceptedBefore} → ${s.common.acceptedAfter}`]
        : []),
    "",
    `${"task".padEnd(22)} ${"accepted".padStart(9)} ${"wall".padStart(17)} ${"Δ wall".padStart(9)} ${"tokens".padStart(17)} ${"Δ tokens".padStart(9)}  verdict`,
  ];
  for (const t of cmp.tasks) {
    const walls = `${fmtMs(t.before?.wallMs)} → ${fmtMs(t.after?.wallMs)}`;
    const toks = `${fmtTokens(t.before?.tokens)} → ${fmtTokens(t.after?.tokens)}`;
    out.push(`${t.id.padEnd(22)} ${`${acc(t.before)}→${acc(t.after)}`.padStart(9)} ${walls.padStart(17)} ${signed(t.wallDeltaMs, fmtMs).padStart(9)} ${toks.padStart(17)} ${signed(t.tokensDelta, fmtTokens).padStart(9)}  ${mark(t.verdict)}`);
  }
  return out;
}
