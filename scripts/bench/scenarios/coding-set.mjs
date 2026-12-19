// The coding task set: a fixed list of small projects with an owner-style
// prompt each (scripts/bench/coding-tasks/<id>/), every one run through the
// same routes as the single coding-agent scenario, then judged by the task's
// own check.mjs — hidden tests and requirements the agent never sees. What it
// scores is a change to the Coding Agent itself: how many tasks it gets
// accepted, how long they take, how soon a run shows a sign of life; the
// tokens, turns, review pass and lines changed are kept per task.
//
// OPT-IN: it runs only when named (`--scenarios coding-set`), so the default
// bench and its scores stay as they were. Skipped under --quick and whenever
// the coding agent is off or not ready. Spends the owner's model budget: one
// real run (plus the review pass, when that switch is on) per task.
//
// Per task: copy the starting project (never check.mjs or hidden/) into a
// fresh folder under the project directory, POST run, poll the record until it
// settles (a deadline stops it: not accepted, still recorded), wait for the
// review pass, end anything it left running, diff the folder against the
// starting project, run check.mjs, delete the folder. Sequential unless
// `--parallel n`, and never more at once than the box's maxParallelRuns.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stopRun } from "./coding-agent.mjs";
import { copyProject, diffTrees, loadTasks, runCheck, summarize, taskRow, taskSetDir } from "../lib/coding-set.mjs";

export const id = "coding-set";
export const title = "Coding agent task set";
export const weight = 15;
export const order = 61;
export const needs = ["long"];
export const optIn = true;

const POLL_MS = 3_000;
/** Statuses a record never leaves on its own (src/lib/coding-agent-status.ts RUN_STATUSES). */
const TERMINAL = new Set(["completed", "failed", "stopped", "gave_up"]);
const FOLDER_RE = /\/clawbox-bench-\d+-[a-z0-9-]+$/;

const readRun = (r) => r?.json?.run ?? null;

/**
 * ctx: the bench's { client, log, opts } plus, for tests, `tasksDir`,
 * `pollMs`, `sleep`, `deadlineMs` (one deadline for every task) and
 * `checkTimeoutMs`.
 */
export async function run(ctx) {
  const { client, log, opts = {} } = ctx;
  const sleep = ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pollMs = ctx.pollMs ?? POLL_MS;

  // --task-set: which folder of tasks (default coding-tasks/, hard coding-tasks-hard/).
  const taskSet = opts.taskSet ?? "default";
  const tasks = loadTasks(ctx.tasksDir ?? taskSetDir(taskSet), opts.tasks ?? null);
  const status = await client.http("/setup-api/coding-agent/status", { timeoutMs: 30_000 });
  if (!status.ok || !status.json) return { skipped: `coding-agent/status answered ${status.status}${status.error ? " " + status.error : ""}`, metrics: {} };
  const st = status.json;
  if (st.enabled !== true) return { skipped: "the coding agent is switched off (status.enabled=false)", metrics: {} };
  if (st.ready !== true) {
    const why = st.readiness && typeof st.readiness === "object" ? JSON.stringify(st.readiness).slice(0, 200) : "status.ready=false";
    return { skipped: `the coding agent is not ready: ${why}`, metrics: {} };
  }
  const base = typeof st.defaultDirectory === "string" && st.defaultDirectory ? st.defaultDirectory : path.join(os.homedir(), "Projects");
  const boxMax = Number.isInteger(st.maxParallelRuns) && st.maxParallelRuns > 0 ? st.maxParallelRuns : 1;
  const asked = Number.isInteger(Number(opts.parallel)) && Number(opts.parallel) > 0 ? Number(opts.parallel) : 1;
  const parallel = Math.min(asked, boxMax, tasks.length);
  const stamp = Date.now();
  log(`${tasks.length} task(s), ${parallel} at a time (box allows ${boxMax}), review pass ${st.reviewPass === true ? "on" : "off"}`);

  const rows = new Array(tasks.length);
  let next = 0;
  // Closed by an interrupt: no worker starts another task.
  const gate = { closed: null };
  gates.add(gate);
  const worker = async () => {
    while (next < tasks.length && !gate.closed) {
      const i = next++;
      rows[i] = await runTask(tasks[i], { ...ctx, sleep, pollMs, base, stamp, reviewPass: st.reviewPass === true });
      const r = rows[i];
      log(`${r.id}: ${r.accepted ? "ACCEPTED" : "not accepted"} — ${r.timedOut ? "timeout" : r.status ?? "?"}, ${r.wallMs === null ? "?" : (r.wallMs / 1000).toFixed(0) + " s"}, ${r.totalTokens ?? "?"} tokens, ${r.filesChanged ?? "?"} file(s) +${r.linesAdded ?? "?"}/-${r.linesRemoved ?? "?"}${r.checkFailed.length ? `; failed: ${r.checkFailed.slice(0, 3).join("; ")}` : ""}`);
    }
  };
  try {
    await Promise.all(Array.from({ length: parallel }, worker));
  } finally {
    gates.delete(gate);
  }
  // Interrupted: the signal handler exits once its stops are done (before
  // this goes on); a direct call (tests) gets the tasks that ran.
  if (gate.closed) await gate.closed;
  const done = rows.filter(Boolean);

  const summary = summarize(done);
  log(`accepted ${summary.acceptedText}, median wall ${summary.medianWallMs === null ? "?" : (summary.medianWallMs / 1000).toFixed(0) + " s"}, total tokens ${summary.totalTokens ?? "?"}`);
  const metrics = {
    accept_rate: { value: summary.acceptRate, unit: "", dir: "higher", good: 1, bad: 0, weight: 3, label: "share of tasks whose check accepted the result" },
    median_wall_ms: { value: summary.medianWallMs, unit: "ms", dir: "lower", good: 120_000, bad: 900_000, label: "median start to settle per task" },
    median_first_sign_ms: { value: summary.medianFirstSignMs, unit: "ms", dir: "lower", good: 5_000, bad: 60_000, label: "median start to the first sign of life" },
    accepted: { value: summary.accepted, unit: "", dir: "higher", label: `tasks accepted of ${summary.tasks} (not scored)` },
    timed_out: { value: summary.timedOut, unit: "", dir: "lower", label: "tasks stopped at the deadline (not scored)" },
    total_tokens: { value: summary.totalTokens, unit: "", dir: "lower", label: "tokens over every task, review passes included (not scored)" },
  };
  return { metrics, details: { label: opts.label ?? "", taskSet, parallel, reviewPass: st.reviewPass === true, tasks: done, summary } };
}

/** Runs, folders and checks in flight, so an interrupt (Ctrl-C) can end them too. */
const live = new Map();
/** The admission of every set in progress: an interrupt closes each. */
const gates = new Set();
let interruptHooked = false;

/**
 * What Ctrl-C does before the bench exits: close admission (first, so no
 * worker starts another task), end every running check's process group,
 * stop the runs in flight and their review passes, and remove the folders
 * whose writers all confirmed they ended.
 */
export function interruptLive(client, sig = "SIGINT") {
  let finish;
  const done = new Promise((r) => { finish = r; });
  for (const gate of gates) gate.closed = done;
  (async () => {
    console.error(`\n${sig}: stopping ${live.size} coding run(s) and removing their folders…`);
    const bounded = (p, ms) => Promise.race([p.catch(() => null), new Promise((r) => setTimeout(() => r(null), ms))]);
    const killChecks = () => {
      for (const slot of live.values()) {
        if (slot.checkPid) try { process.kill(-slot.checkPid, "SIGKILL"); } catch { /* gone */ }
      }
    };
    killChecks();
    await Promise.all([...live.values()].map(async (slot) => {
      const { runId: known, reviewId, dir, starting } = slot;
      // A start request still unanswered may have created a run the slot does
      // not know yet: look for it (or take the id its answer brought in the
      // meantime), and keep the folder when none is found.
      let runId = known;
      if (!runId && starting) runId = (await bounded(findRunFor(client, dir), 10_000))?.id ?? slot.runId ?? null;
      if (!runId && starting) { console.error(`kept ${dir}: its start request had not answered`); return; }
      // The run and its automatic review pass, which may be the one still
      // editing the folder (looked up when the wait had not seen it yet).
      // …and its acceptance checkers, which may be at work after the run itself
      // settled: every one the run list names, not only those the wait saw. A
      // list that cannot be read keeps the folder.
      let review = reviewId;
      let checkerIds = slot.checkerIds ?? [];
      if (runId) {
        const l = await bounded(client.http("/setup-api/coding-agent/runs?limit=30", { timeoutMs: 10_000 }), 10_000);
        const runs = l?.ok && Array.isArray(l.json?.runs) ? l.json.runs : null;
        if (!runs) { console.error(`kept ${dir}: its review pass and acceptance checkers could not be listed`); return; }
        review = review ?? runs.find((r) => r?.reviewOf === runId)?.id ?? null;
        checkerIds = [...new Set([...checkerIds, ...runs.filter((r) => r?.id && r.acceptanceOf === runId).map((r) => r.id)])];
      }
      const ended = await Promise.all([runId, review, ...checkerIds].filter(Boolean).map(async (id) => {
        const r = await bounded(stopRun(client, id, () => {}), 20_000);
        return Boolean(r && TERMINAL.has(r.status));
      }));
      // A folder something may still write in is kept, never removed under it.
      if (!ended.every(Boolean)) { console.error(`kept ${dir}: a stop was not confirmed`); return; }
      // …nor while the run's acceptance chain is open: it can still start a
      // checker after the list above was read (each one is stopped as it appears).
      if (runId && !(await bounded(chainClosed(client, runId, (ms) => new Promise((r) => setTimeout(r, ms)), 250, 30_000, true), 40_000))) {
        console.error(`kept ${dir}: its acceptance chain did not end`);
        return;
      }
      try { if (FOLDER_RE.test(dir)) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }));
    // A check that began while the stops were going.
    killChecks();
  })().then(finish, finish);
  return done;
}

function hookInterrupt(client) {
  if (interruptHooked) return;
  interruptHooked = true;
  const onSignal = async (sig) => {
    // The same promise run() waits on, awaited first: the exit comes before run() goes on.
    await interruptLive(client, sig);
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

/** A run the box may have created for `dir` although the start request was lost. */
async function findRunFor(client, dir) {
  const l = await client.http("/setup-api/coding-agent/runs?limit=30", { timeoutMs: 30_000 }).catch(() => null);
  return (l?.json?.runs ?? []).find((r) => r?.directory === dir && !r?.reviewOf) ?? null;
}

/**
 * The run's review passes and acceptance checkers (reviewOf / acceptanceOf),
 * newest first, as the run list has them; the checkers' ids go on `slot`, so
 * an interrupt stops them too. Asked up to three times; null when the list
 * could not be read — never an empty list that is not one.
 */
async function followUpsOf(client, runId, slot) {
  for (let i = 0; i < 3; i++) {
    const l = await client.http("/setup-api/coding-agent/runs?limit=30", { timeoutMs: 30_000 }).catch(() => null);
    if (!l?.ok || !Array.isArray(l.json?.runs)) continue;
    const found = l.json.runs.filter((r) => r?.id && (r.reviewOf === runId || r.acceptanceOf === runId));
    slot.checkerIds = found.filter((r) => r.acceptanceOf === runId).map((r) => r.id);
    return found;
  }
  return null;
}

/**
 * Is the run's acceptance chain over (`chainOpen`, runs?id=) and the run
 * finished? Answers the record that says so, or null. A run without an acceptance record, or a box
 * without the field, answers at once; a record that cannot be read answers
 * null. Bounded by `waitMs`; with `stopCheckers`, a checker that appears
 * meanwhile is stopped. Never throws.
 */
async function chainClosed(client, runId, sleep, pollMs, waitMs, stopCheckers = false) {
  const until = Date.now() + waitMs;
  for (;;) {
    const g = await client.http(`/setup-api/coding-agent/runs?id=${encodeURIComponent(runId)}`, { timeoutMs: 30_000 }).catch(() => null);
    const cur = readRun(g);
    // A run back at work (a fix round) is no chain that is over, whatever chainOpen says.
    if (cur && TERMINAL.has(cur.status) && !(cur.acceptance && cur.chainOpen === true)) return cur;
    if (Date.now() > until) return null;
    if (stopCheckers && cur) {
      const l = await client.http("/setup-api/coding-agent/runs?limit=30", { timeoutMs: 30_000 }).catch(() => null);
      for (const c of (l?.json?.runs ?? []).filter((r) => r?.id && r.acceptanceOf === runId && !TERMINAL.has(r.status))) {
        await stopRun(client, c.id, () => {}).catch(() => null);
      }
    }
    await sleep(pollMs);
  }
}

/** Stop a run and say what the record says afterwards; never throws. */
async function stopAndRead(client, runId, say) {
  try {
    const r = await stopRun(client, runId, say);
    if (r && !TERMINAL.has(r.status)) say(`run ${runId} is still ${r.status} after the stop request`);
    return r;
  } catch (err) {
    say(`stopping ${runId} failed: ${String(err?.message || err).split("\n")[0]}`);
    return null;
  }
}

async function runTask(task, ctx) {
  const { client, log, sleep, pollMs, base, stamp } = ctx;
  const say = (m) => log(`[${task.id}] ${m}`);
  const dir = path.join(base, `clawbox-bench-${stamp}-${task.id}`);
  if (!FOLDER_RE.test(dir)) return taskRow({ task, error: `refusing to use ${dir}` });
  const flagMin = Number(ctx.opts?.taskTimeoutMin);
  const deadlineMs = ctx.deadlineMs ?? (flagMin > 0 ? Math.round(flagMin * 60_000) : task.timeoutMs);
  // --provider / --model: the run route's own per-run override, so two boxes
  // (or a before and an after) are measured on the same model.
  const pick = { ...(ctx.opts?.provider ? { provider: String(ctx.opts.provider) } : {}), ...(ctx.opts?.model ? { model: String(ctx.opts.model) } : {}) };
  // `starting`: the start request is out and its run (if any) not known yet.
  const slot = { runId: null, reviewId: null, dir, starting: false };
  let runId = null;
  let run = null;
  let review = null;
  // Null until the follow-ups are read: a row of a run held to checks that is
  // given up before then reports its cost unknown, never complete.
  let checkers = null;
  let earlierReviews = [];
  let settled = false;
  // Set when a stop could not be confirmed: something may still write in the
  // folder, so it is neither judged nor removed — kept for recovery.
  let keepDir = false;
  const state = { timedOut: false, stoppedByBench: false, reviewStoppedByBench: false, seenFirstSignMs: null, queuedMs: null, error: null };
  const notJudged = (what) => {
    keepDir = true;
    say(`${what}: not judged, folder kept for recovery: ${dir}`);
    return taskRow({ task, run, review, checkers, earlierReviews, timedOut: state.timedOut, stoppedByBench: state.stoppedByBench, reviewStoppedByBench: state.reviewStoppedByBench, seenFirstSignMs: state.seenFirstSignMs, error: `${state.error ? `${state.error}; ` : ""}${what}: not judged, folder kept: ${dir}`, queuedMs: state.queuedMs });
  };
  const t0 = Date.now();
  if (ctx.hookInterrupt !== false) hookInterrupt(client);
  live.set(slot, slot);
  try {
    copyProject(task, dir);
    let started;
    slot.starting = true;
    try {
      started = await client.http("/setup-api/coding-agent/run", { method: "POST", body: { task: task.prompt, directory: dir, ...pick }, timeoutMs: 60_000 });
    } catch (err) {
      started = { status: 0, json: null, error: String(err?.message || err).split("\n")[0] };
    }
    run = readRun(started);
    if (started.status !== 202 || !run?.id) {
      const why = `${started.status} ${started.json?.kind ? `(${started.json.kind}) ` : ""}${started.json?.error ?? started.error ?? ""}`.trim();
      // A lost answer (transport, 5xx) does not mean nothing started: the
      // route writes the record first. Find it and stop it.
      let kept = "";
      if (started.status === 0 || started.status >= 500) {
        const orphan = await findRunFor(client, dir);
        if (orphan?.id) {
          slot.runId = orphan.id;
          // So the finally block also finds and stops its review pass.
          runId = orphan.id;
          slot.starting = false;
          say(`start answered ${why}, but run ${orphan.id} exists: stopping it`);
          const stopped = await stopAndRead(client, orphan.id, say);
          // Its record, so the cleanup below finds its checkers too.
          run = stopped ?? orphan;
          if (stopped && TERMINAL.has(stopped.status)) settled = true;
          else {
            keepDir = true;
            kept = `; run ${orphan.id} did not confirm it stopped (${stopped?.status ?? "no record"}), folder kept: ${dir}`;
          }
        } else {
          // No run yet, but the box may still make one: the start stays
          // unresolved (Ctrl-C looks again) and the folder is kept.
          keepDir = true;
          kept = `; no run found for it yet, folder kept: ${dir}`;
        }
      } else {
        // A definite refusal: nothing started.
        slot.starting = false;
      }
      say(`did not start: ${why}`);
      return taskRow({ task, startError: `${started.status === 0 ? `start request failed: ${why}` : `run refused: ${why}`}${kept}` });
    }
    runId = run.id;
    slot.runId = runId;
    slot.starting = false;
    const queuedAtStart = started.json?.queued === true || run.status === "queued";
    say(`run ${runId} ${queuedAtStart ? "queued" : "started"} in ${dir}`);

    // The deadline counts from when the box takes the run; a wait in the
    // queue has a deadline of its own, of the same length, from the POST.
    let runningSince = queuedAtStart ? null : t0;
    let pollErrors = 0;
    while (true) {
      await sleep(pollMs);
      let g;
      try {
        g = await client.http(`/setup-api/coding-agent/runs?id=${encodeURIComponent(runId)}`, { timeoutMs: 30_000 });
      } catch (err) {
        g = { status: 0, json: null, error: String(err?.message || err).split("\n")[0] };
      }
      const now = Date.now();
      const cur = readRun(g);
      if (!cur && g?.status !== 404) {
        // The transport hiccuped (token mode answers status 0, cdp throws):
        // five failures IN A ROW give the run up — stopped below, never judged half-written.
        if (++pollErrors >= 5) { state.error = `polling failed five times in a row: ${g?.status ?? "?"} ${g?.error ?? ""}`.trim(); break; }
        continue;
      }
      pollErrors = 0;
      if (cur) {
        run = cur;
        if (cur.status === "queued") {
          state.queuedMs = now - t0;
          if (now - t0 > deadlineMs) { state.error = `still queued after ${Math.round(deadlineMs / 1000)} s`; break; }
          continue;
        }
        if (runningSince === null) runningSince = now;
        const signs = (cur.progress?.length ?? 0) > 0 || (cur.thinkingTokens ?? 0) > 0 || (cur.tokensUsed ?? 0) > 0 || (cur.filesTouched?.length ?? 0) > 0;
        if (state.seenFirstSignMs === null && signs) state.seenFirstSignMs = now - runningSince;
        // A run held to acceptance checks is not done at its status: its review
        // pass, checker and any fix round come after it, and the box says when
        // that chain is over (`chainOpen`). A box without the field: as before.
        if (TERMINAL.has(cur.status) && !(cur.acceptance && cur.chainOpen === true)) { settled = true; break; }
        if (cur.status === "paused") {
          // Waiting on a meter the bench cannot refill: stopped below, recorded why.
          say(`paused (${cur.pauseReason?.meter ?? "?"})`);
          state.error = `paused: ${cur.pauseReason?.meter ?? "unknown meter"}`;
          break;
        }
      } else {
        state.error = "the run vanished from the run list";
        break;
      }
      if (now - runningSince > deadlineMs) {
        say(`deadline (${Math.round(deadlineMs / 1000)} s)`);
        state.timedOut = true;
        state.error = state.error ?? `stopped at the ${Math.round(deadlineMs / 1000)} s deadline`;
        break;
      }
    }
    // Whatever ended the wait without the run settling, the run is stopped
    // BEFORE its folder is read: a check never judges a folder still being written.
    if (!settled) {
      say("stopping the run");
      state.stoppedByBench = true;
      run = (await stopAndRead(client, runId, say)) ?? run;
      settled = Boolean(run && TERMINAL.has(run.status));
      if (!settled) return notJudged(`the run did not confirm it stopped (${run?.status ?? "no record"})`);
      // A chain cut off after the run settled: its review pass or checker may
      // still be at work in the folder — each stopped and confirmed first.
      if (run?.acceptance) {
        const follow = await followUpsOf(client, runId, slot);
        if (follow === null) {
          // Not listed, so not known: the row's cost is unknown, never complete.
          checkers = null;
          return notJudged("its review pass and acceptance checkers could not be listed");
        }
        // Kept on the row before any stop: a stop not confirmed still reports their cost.
        checkers = follow.filter((f) => f.acceptanceOf === runId);
        earlierReviews = follow.filter((f) => f.reviewOf === runId).slice(1);
        for (const f of follow) {
          if (TERMINAL.has(f.status)) continue;
          const r = (await stopAndRead(client, f.id, say)) ?? f;
          if (f.reviewOf) { review = r; state.reviewStoppedByBench = true; }
          else checkers = checkers.map((c) => (c.id === f.id ? r : c));
          if (!TERMINAL.has(r.status)) return notJudged(`${f.reviewOf ? "the review pass" : "the acceptance checker"} did not confirm it stopped (${r.status ?? "no status"})`);
        }
        // Every run stopped is not every decision made: a checker still settling
        // may yet resume the builder. Judged only once the chain is over.
        const closed = await chainClosed(client, runId, sleep, pollMs, ctx.chainWaitMs ?? 120_000);
        if (!closed) return notJudged("its acceptance chain was still going");
        // The record that closed it: what the chain came to, and its cost.
        run = closed;
      }
    }
    // The acceptance checker runs and every review pass (one per fix round),
    // for the row: their cost is the task's too.
    // A list that could not be read leaves the cost unknown (null), never zero.
    if (run?.acceptance) {
      const follow = await followUpsOf(client, runId, slot);
      checkers = follow === null ? null : follow.filter((f) => f.acceptanceOf === runId);
      const reviews = (follow ?? []).filter((f) => f.reviewOf === runId);
      review = review ?? reviews[0] ?? null;
      earlierReviews = reviews.slice(1);
    }

    // The automatic review pass (Settings → Coding Agent): a record of its
    // own with reviewOf = this run, which may still edit the folder — so the
    // check waits for it, bounded. One the bench had to stop cuts the task off.
    if (ctx.reviewPass && run?.status === "completed" && !state.stoppedByBench) {
      const waited = await waitForReview(ctx, runId, say, slot);
      review = waited.review;
      if (waited.cutOff) {
        state.reviewStoppedByBench = true;
        state.error = state.error ?? waited.cutOff;
      }
      // Stopped without a confirmation, or gone from the list while still going.
      if (review && !TERMINAL.has(review.status)) return notJudged(`the review pass did not confirm it ended (${review.status ?? "no status"})`);
    }

    // What a run left running (a server), ended so the box is as it was.
    for (const r of [run, review]) {
      if (r?.leftover && r.id) await client.http("/setup-api/coding-agent/kill", { method: "POST", body: { runId: r.id }, timeoutMs: 30_000 }).catch(() => null);
    }

    // A run attached to a git worktree of its own worked THERE; read what it left where it is.
    const wt = run?.worktree;
    const checkDir = wt && typeof wt.path === "string" && !wt.removed && fs.existsSync(wt.path) ? wt.path : dir;
    const diff = diffTrees(task.projectDir, checkDir);
    const check = await runCheck(task, checkDir, { timeoutMs: ctx.checkTimeoutMs ?? 180_000, onSpawn: (pid) => { slot.checkPid = pid; } });
    slot.checkPid = null;
    const wallFallback = Date.now() - (runningSince ?? t0);
    return taskRow({ task, run, review, checkers, earlierReviews, diff, check, timedOut: state.timedOut, stoppedByBench: state.stoppedByBench, reviewStoppedByBench: state.reviewStoppedByBench, seenFirstSignMs: state.seenFirstSignMs, fallbackWallMs: wallFallback, error: state.error, queuedMs: state.queuedMs });
  } catch (err) {
    return taskRow({ task, run, review, checkers, earlierReviews, error: String(err?.message || err).split("\n")[0], timedOut: state.timedOut, stoppedByBench: state.stoppedByBench, reviewStoppedByBench: state.reviewStoppedByBench });
  } finally {
    // Never leave a run going: whatever happened above, a run (or a review
    // pass) that did not settle is stopped before its folder goes — and a
    // stop that is not confirmed keeps the folder.
    // A run read as finished can be going again: a checker's settle may resume
    // it for a fix round after that read (and a stop on a finished run does
    // nothing). Read once more, and stopped while it goes. (A record last seen
    // with its chain over needs no second look.)
    if (runId && run?.acceptance && run.chainOpen === true && (settled || TERMINAL.has(run.status))) {
      const cur = readRun(await client.http(`/setup-api/coding-agent/runs?id=${encodeURIComponent(runId)}`, { timeoutMs: 30_000 }).catch(() => null));
      if (!cur) keepDir = true;
      else if (!TERMINAL.has(cur.status)) {
        const r = await stopAndRead(client, runId, say);
        if (!(r && TERMINAL.has(r.status))) keepDir = true;
      }
    }
    if (runId && !(settled || (run && TERMINAL.has(run.status)))) {
      const r = await stopAndRead(client, runId, say);
      if (!(r && TERMINAL.has(r.status))) keepDir = true;
    }
    if (runId && ctx.reviewPass && !review) {
      // A review pass that appeared after the wait gave up must not work in a deleted folder.
      const l = await client.http("/setup-api/coding-agent/runs?limit=30", { timeoutMs: 30_000 }).catch(() => null);
      review = (l?.json?.runs ?? []).find((r) => r?.reviewOf === runId) ?? null;
      if (review?.id) slot.reviewId = review.id;
    }
    if (review?.id && !TERMINAL.has(review.status)) {
      const r = await stopAndRead(client, review.id, say);
      if (!(r && TERMINAL.has(r.status))) keepDir = true;
    }
    // …and an acceptance checker still at work must not be in a deleted folder either.
    // One whose list cannot be read keeps the folder.
    if (runId && run?.acceptance) {
      const follow = await followUpsOf(client, runId, slot).catch(() => null);
      if (follow === null) keepDir = true;
      for (const f of (follow ?? []).filter((x) => x.acceptanceOf === runId && !TERMINAL.has(x.status))) {
        const r = await stopAndRead(client, f.id, say);
        if (!(r && TERMINAL.has(r.status))) keepDir = true;
      }
      // Removed only once its chain is over: a checker can still start after a stop.
      // (A record last seen with its chain over needs no second look.)
      if (!keepDir && run.chainOpen === true && !(await chainClosed(client, runId, sleep, pollMs, ctx.chainWaitMs ?? 120_000, true))) keepDir = true;
    }
    // A start that never resolved may have made a run with no id here.
    if (slot.starting) keepDir = true;
    // A kept folder stays on the interrupt's list: Ctrl-C tries its stops once more.
    if (keepDir) say(`kept ${dir}: a stop was not confirmed`);
    else {
      try { if (FOLDER_RE.test(dir)) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      live.delete(slot);
    }
  }
}

/**
 * Wait for the run's automatic review pass, bounded. Answers `{ review,
 * cutOff }`: the review's last record (or null), and why the bench stopped it
 * at its deadline (null when it was not). Its id goes on `slot` as soon as it
 * is known, so an interrupt stops it too.
 */
async function waitForReview(ctx, runId, say, slot) {
  const { client, sleep, pollMs } = ctx;
  let review = null;
  for (let i = 0; i < 20 && !review; i++) {
    await sleep(pollMs);
    const l = await client.http("/setup-api/coding-agent/runs?limit=30", { timeoutMs: 30_000 }).catch(() => null);
    review = (l?.json?.runs ?? []).find((r) => r?.reviewOf === runId) ?? null;
  }
  if (!review) { say("no review pass appeared"); return { review: null, cutOff: null }; }
  if (review.id) slot.reviewId = review.id;
  const deadlineMs = ctx.reviewDeadlineMs ?? 10 * 60_000;
  const until = Date.now() + deadlineMs;
  while (!TERMINAL.has(review.status)) {
    if (Date.now() > until) {
      say("review pass: deadline, stopping");
      return { review: (await stopAndRead(client, review.id, say)) ?? review, cutOff: `the review pass was stopped at its ${Math.round(Math.max(deadlineMs, 0) / 1000)} s deadline` };
    }
    await sleep(pollMs);
    const g = await client.http(`/setup-api/coding-agent/runs?id=${encodeURIComponent(review.id)}`, { timeoutMs: 30_000 }).catch(() => null);
    if (readRun(g)) review = readRun(g);
    else if (g?.status === 404) break;
  }
  return { review, cutOff: null };
}
