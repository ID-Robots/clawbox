#!/usr/bin/env node
/**
 * coding-run-hook — the Claude Code hook every coding run is spawned with
 * (src/lib/coding-run-inbox.ts builds the `--settings` JSON that names it).
 *
 * Plain Node, no dependencies, run by the web server's own Node binary: it is
 * started by the harness after (or before) a tool call, so it has to be quick,
 * and it must never fail the call it rides on — every error ends in exit 0
 * with nothing said.
 *
 *   node coding-run-hook.mjs inbox <inbox-dir>
 *     PostToolUse. Takes every message waiting in <inbox-dir>/pending — the
 *     owner's, a teammate's, the box's own note — and hands them to the model
 *     as `additionalContext`, so a message sent while the run works is read
 *     after the tool call it is in, not at the end of the whole task. A
 *     message is TAKEN by renaming it into <inbox-dir>/taken: a rename is
 *     atomic, so of this hook and the web server reclaiming it at the turn's
 *     end (or of two hooks after two parallel tool calls) exactly one gets it.
 *     The web server reads `taken/` to mark it delivered. A sub-agent's tool
 *     call (the hook input carries an `agent_id`) is not the run's own turn:
 *     nothing is handed over there.
 *
 *   node coding-run-hook.mjs merge-guard
 *     PreToolUse on Bash, for a coding TEAM's runs only: a command that would
 *     merge a pull request — `gh pr merge`, a `gh api` call to a merge
 *     endpoint or mutation, a `git push`, `hub merge`, a curl at GitHub's merge
 *     API — is denied with the reason. The team's orchestrator does the one
 *     final merge; `--disallowedTools` refuses the plain prefixes too, and this
 *     catches the same commands inside `bash -c`, after `&&`, behind `env`.
 *
 *   node coding-run-hook.mjs keepalive <state-dir> [<inbox-dir>] [--first-command=<file>] [--hold=<seconds>]
 *     Stop. A run is `claude -p`: once the model ends its turn the process
 *     exits and nothing wakes it again, so a run that started a long job in
 *     the background (a board test matrix, an in-app update, a review
 *     workflow) and then said "the evidence follows when it finishes" was
 *     settled half done. This hook refuses that stop (`decision: "block"`)
 *     while the run still has work of its own going on, and says what:
 *       - a message waiting in its inbox (handed over in the reason, taken
 *         the same way the PostToolUse hook takes it);
 *       - a job the run registered in <state-dir>/.run-jobs/<name>.json
 *         ({"pid": n} alive, or no pid and younger than JOB_MAX_AGE_MS);
 *       - a process the run started that is still alive in its own cgroup:
 *         a background shell the harness keeps, or anything reparented out
 *         of the harness's tree. Not counted: the harness's own MCP servers
 *         (its non-shell children) and a process tree that LISTENS on a TCP
 *         port (the documented "leave a server running" pattern). Nothing
 *         else can be waved through: a pid the run wrote to the old
 *         <state-dir>/.run-jobs/keep list is NOT exempt, because a model that
 *         was told it could list a pid there listed its 3-minute test job and
 *         stopped (seen on a board), which is the very stop this hook exists
 *         to refuse.
 *     "Started" is decided by the spawn's COMMAND CLOCK (`--first-command`,
 *     see commandClock): the cgroup is shared with whatever launched the
 *     harness, and a launcher's own watcher (`<launcher> --heal-watch
 *     <session dir>`, forked at session start, reparented to init, alive
 *     until the session ends) was refused as "a process you started" on
 *     every stop, so finished runs looped on sleep and ps until the cap
 *     (2026-11-05, three runs in an hour). A process counts only when it, and
 *     every ancestor of it up to the harness's command shell or up to where
 *     it was reparented, started at or after the run's first command — so a
 *     server the run backgrounded and that init adopted is still the run's.
 *     The clock alone cannot tell that watcher from the run's work when the
 *     launcher (re)starts it LATER — on an account failover mid-run, after
 *     the first command, adopted by init just like a job the run backgrounded
 *     (2026-11-05, again: a run held for all twenty refusals, three more that
 *     killed the watcher themselves). So the launcher's watcher for THIS
 *     session is never the run's, nor is anything under it, whenever it
 *     started (launcherWatchers): a process whose command line names
 *     `--heal-watch` with the harness's own session folder (sessionDirs) and
 *     that is not under the harness (no command shell of it is still above
 *     it). A job the run starts never carries that flag with that folder, so
 *     it is still caught; this holds with or without a clock.
 *     A model that was told about its work and ends its turn again without
 *     waiting is not told a second time at once: answers of a few seconds
 *     each spent every refusal while a 3-minute job ran (TASK-4194). The hook
 *     then WAITS itself, up to `--hold` seconds, for the work to end or a
 *     message to come, and only then answers.
 *     Bounded: at most MAX_BLOCKS refusals and MAX_BLOCK_SPAN_MS from the
 *     first one in each spawn, counted in
 *     <state-dir>/.run-jobs/stop-blocks.json. Claude
 *     Code has a cap of its own, 8 refusals in a row unless told otherwise:
 *     the run's environment raises it to MAX_BLOCKS (coding-run-inbox.ts
 *     KEEP_ALIVE_REFUSALS). The box reads that file to say a run ended with
 *     work still live: `capped`, or a last refusal never followed by
 *     `released`, the stop this hook let go. A sub-agent's stop (`agent_id`
 *     in the input) is not the run's.
 *
 *   node coding-run-hook.mjs leftovers --first-command=<file> [--unit=<scope>] [--pgid=<n>]
 *     Not a hook: the web server asks this once the harness has gone, to
 *     decide whether a settled run LEFT something running (its record's
 *     `leftover`, the MCP tools' `left_running`). It looks at the processes
 *     still in the run's scope and in its process group and answers, by the
 *     same command-clock rule, the ones the run started — minus the
 *     launcher's watcher for the session the run's Stop hook recorded in
 *     `<file>.stop-ran`:
 *     `{"seen": <processes looked at>, "procs": ["pid N: argv", ...]}` — the
 *     roots only, listening servers included (a server left for the owner is
 *     exactly what the record keeps for the Kill button).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A program's global options between its name and its subcommand — `git -C
 * dir push`, `gh -R owner/repo pr merge`, `git --no-pager push` — so the
 * subcommand is found where the program reads it, and never in a commit
 * message ("fix push notifications") that merely contains the word.
 */
const GLOBAL_OPTIONS = String.raw`(?:\s+(?:-[A-Za-z]\s+(?!-)\S+|--?[\w-]+(?:=\S+)?))*`;

/** What a merge looks like in a shell command — the whole text, wherever in it. */
const MERGE_COMMANDS = [
  new RegExp(String.raw`\bgh${GLOBAL_OPTIONS}\s+pr\s+merge\b`),
  new RegExp(String.raw`\bgh${GLOBAL_OPTIONS}\s+api\b[^\n]*(?:\/merges?\b|mergePullRequest|enablePullRequestAutoMerge|mergeBranch)`, "i"),
  new RegExp(String.raw`\bgit${GLOBAL_OPTIONS}\s+push\b`),
  /\bhub\s+merge\b/,
  /api\.github\.com[^\s'"]*\/(?:merges?|pulls\/\d+\/merge)\b/,
];

const MERGE_REFUSAL =
  "A coding team's run never merges or pushes: the team's orchestrator merges once every task is accepted, the suite is green, the final review passed and every check on the pull request passes. Leave your work committed on your branch and say in your final message what is ready.";

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function hookInput() {
  try {
    const parsed = JSON.parse(readStdin());
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** How many times one spawn's stop may be refused, and for how long after the first refusal. */
const MAX_BLOCKS = 20;
const MAX_BLOCK_SPAN_MS = 4 * 60 * 60 * 1000;
/** How often a refusal that waits (`--hold`) looks again. */
const HOLD_POLL_MS = 2000;
/** A registered job with no pid counts as running for this long after it was written. */
const JOB_MAX_AGE_MS = 3 * 60 * 60 * 1000;
const SHELLS = new Set(["bash", "sh", "dash", "zsh"]);
/**
 * USER_HZ: the unit of a process's start time in /proc/<pid>/stat. Fixed at
 * 100 by the kernel ABI on arm64 and x86-64 whatever CONFIG_HZ is, and the
 * same 1/100 s that /proc/uptime prints, which is what the command clock is
 * stamped with.
 */
const TICKS_PER_SECOND = 100;
/** What a launcher's own watcher is started with, followed by the session folder it watches. */
const WATCHER_FLAG = "--heal-watch";

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * pid → { state, ppid, pgid, start } from /proc/<pid>/stat (`start` in ticks
 * since boot, field 22); null when the process is gone.
 */
function procStat(pid) {
  const raw = readText(`/proc/${pid}/stat`);
  if (!raw) return null;
  const close = raw.lastIndexOf(")");
  const rest = raw.slice(close + 2).split(" ");
  return { state: rest[0], ppid: Number(rest[1]), pgid: Number(rest[2]), start: Number(rest[19]) };
}

/**
 * When this spawn's first command began, in ticks since boot: the earliest
 * stamp in the file the run's PreToolUse guard appends /proc/uptime to before
 * a tool call (coding-run-inbox.ts `runHookSettings`). The web server creates
 * the file EMPTY when it spawns the harness, so:
 *   - a number: everything that started before it was there before the run
 *     ran anything — the harness, its MCP servers, the launcher's watchers;
 *   - Infinity: the file is there and unstamped — no tool has been called in
 *     this spawn, so nothing in the cgroup can be the run's work yet;
 *   - null: no clock (not given, gone, unreadable, or nothing in it reads as
 *     a stamp) — the rule before the clock existed applies, every process
 *     counts (the launcher's watcher aside, which is told by its command
 *     line, see launcherWatchers), rather than waving work through on a guess.
 * The EARLIEST stamp, because two parallel tool calls may both append: each
 * call's command starts after its own guard stamped, so the earliest stamp is
 * at or before every command of the run.
 */
function commandClock(file) {
  if (!file) return null;
  const raw = readText(file);
  if (raw === null) return null;
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return Infinity;
  let earliest = Infinity;
  for (const line of lines) {
    const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(line);
    if (!m) continue;
    const ticks = Number(m[1]) * TICKS_PER_SECOND + Number((m[2] ?? "0").padEnd(2, "0"));
    if (ticks < earliest) earliest = ticks;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

/**
 * Did the RUN start this process? Walks up from it through the processes
 * being looked at (`parentOf`): every one on the way must have started at or
 * after the first command (`since`), until the walk reaches the harness — the
 * process was started by one of its command shells — or leaves the set — it
 * was reparented to init or a subreaper, which is how a server the run
 * backgrounded with nohup or setsid ends up. A process that predates the
 * first command, or descends from one that does (a launcher's watcher and
 * whatever it forks later), is not the run's. `since` null: no clock, the
 * old rule — every process counts.
 */
function startedByRun(pid, { parentOf, startOf, harness, since }) {
  if (since === null) return true;
  let cur = pid;
  for (let i = 0; i < 64; i++) {
    if (!((startOf.get(cur) ?? -1) >= since)) return false;
    const parent = parentOf.get(cur);
    if (harness !== null && parent === harness) return true;
    if (parent === undefined || !parentOf.has(parent)) return true;
    cur = parent;
  }
  return false;
}

function procArgv(pid) {
  const raw = readText(`/proc/${pid}/cmdline`);
  return raw ? raw.split("\0").filter(Boolean) : [];
}

function alive(pid) {
  const st = procStat(pid);
  return st !== null && st.state !== "Z" && st.state !== "X";
}

/** This hook's own chain up to init: never counted as the run's work. */
function ancestors(pid) {
  const out = new Set();
  let cur = pid;
  for (let i = 0; i < 64 && cur > 1 && !out.has(cur); i++) {
    out.add(cur);
    const st = procStat(cur);
    if (!st) break;
    cur = st.ppid;
  }
  return out;
}

/** The harness: the nearest ancestor whose argv names Claude Code. */
function harnessPid(chain) {
  for (const pid of chain) {
    const argv = procArgv(pid);
    if (argv.some((a) => /(^|\/)claude(-ds)?$|\/claude\/versions\/|claude-code/.test(a))) return pid;
  }
  return null;
}

/** Is `pid` one of `roots`, or under one of them, walking up `parentOf`? */
function under(pid, roots, parentOf) {
  let cur = pid;
  for (let i = 0; i < 64 && cur > 1; i++) {
    if (roots.has(cur)) return true;
    cur = parentOf.get(cur) ?? 0;
  }
  return false;
}

/** A process's working folder; null when it cannot be read. */
function procCwd(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

/**
 * The spellings one folder is compared by: absolute and without a trailing
 * slash, and with its symlinks resolved where it exists. A relative path is
 * taken from `cwd`, the folder of the process that named it; none without one.
 */
function dirForms(dir, cwd = null) {
  if (typeof dir !== "string" || !dir) return [];
  if (!path.isAbsolute(dir)) {
    if (!cwd) return [];
    dir = path.resolve(cwd, dir);
  }
  const forms = new Set([path.resolve(dir)]);
  try {
    forms.add(fs.realpathSync(dir));
  } catch {
    // Gone or unreadable: its spelling alone.
  }
  return [...forms];
}

/**
 * The harness's SESSION folder, every spelling of it: the config folder it
 * runs on — its CLAUDE_CONFIG_DIR, Claude Code's default ~/.claude without
 * one. A launcher that gives each session a folder of its own hands it to the
 * harness there, and its watcher names that same folder (`<launcher>
 * --heal-watch <session dir>`). Read from the harness's own environment and
 * from this hook's, which the harness passed down.
 */
function sessionDirs(harness) {
  const named = [];
  for (const entry of (readText(`/proc/${harness}/environ`) || "").split("\0")) {
    if (entry.startsWith("CLAUDE_CONFIG_DIR=")) named.push(entry.slice("CLAUDE_CONFIG_DIR=".length));
  }
  if (process.env.CLAUDE_CONFIG_DIR) named.push(process.env.CLAUDE_CONFIG_DIR);
  if (!named.some(Boolean)) named.push(path.join(os.homedir(), ".claude"));
  // Relative, it is the harness's: Claude Code reads it from where it runs.
  return new Set(named.flatMap((dir) => dirForms(dir, path.isAbsolute(dir) ? null : procCwd(harness))));
}

/** The session folder the run's Stop hook recorded beside its clock (`<clock>.stop-ran`, see keepalive). */
function recordedSessions(clock) {
  const raw = clock ? readText(`${clock}.stop-ran`) : null;
  return new Set((raw || "").split("\n").flatMap((line) => dirForms(line.trim())));
}

/**
 * The launcher's own watchers for THIS session, among `pids`: a process whose
 * command line names `--heal-watch` with one of `sessions` (the session
 * folder's spellings), unless it is `attached` — a process a shell of the
 * harness is still above is the run's, whatever it is called. When it started
 * does not matter: the launcher forks one at session start and again when it
 * moves the session to another account, mid-run, after the first command,
 * and init adopts it either way. The flag with the harness's own session
 * folder is the launcher's mark; a job the run backgrounds (nohup, setsid, a
 * server) never carries it.
 */
function launcherWatchers(pids, sessions, attached) {
  const out = new Set();
  if (!sessions.size) return out;
  for (const pid of pids) {
    if (attached(pid)) continue;
    const argv = procArgv(pid);
    for (let i = 0; i < argv.length; i++) {
      const dir = argv[i] === WATCHER_FLAG ? argv[i + 1] : argv[i].startsWith(`${WATCHER_FLAG}=`) ? argv[i].slice(WATCHER_FLAG.length + 1) : null;
      if (dir && dirForms(dir, path.isAbsolute(dir) ? null : procCwd(pid)).some((d) => sessions.has(d))) {
        out.add(pid);
        break;
      }
    }
  }
  return out;
}

/**
 * The pids in the run's own cgroup (v2): only when this process sits in a
 * run's transient scope (`clawbox-run-<runId>-….scope`, coding-run-unit.ts).
 * A run spawned without one shares the web server's cgroup, where "every
 * process here" would be the server itself — null then, and the caller walks
 * the harness's descendants instead.
 */
function cgroupPids() {
  const line = (readText("/proc/self/cgroup") || "").split("\n").find((l) => l.startsWith("0::"));
  if (!line) return null;
  const rel = line.slice(3).trim();
  if (!rel || rel === "/" || !/\/clawbox-run-[^/]*\.scope$/.test(rel)) return null;
  const procs = readText(path.join("/sys/fs/cgroup", rel, "cgroup.procs"));
  if (procs === null) return null;
  return procs.split("\n").map(Number).filter((n) => Number.isInteger(n) && n > 1);
}

/** Every pid on the box with its parent, for the descendant walk when no cgroup can be read. */
function allPids() {
  try {
    return fs.readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map(Number);
  } catch {
    return [];
  }
}

/** Socket inodes in LISTEN state, from /proc/net/tcp and tcp6 (state 0A). */
function listeningInodes() {
  const out = new Set();
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const raw = readText(f);
    if (!raw) continue;
    for (const row of raw.split("\n").slice(1)) {
      const cols = row.trim().split(/\s+/);
      if (cols[3] === "0A" && cols[9]) out.add(cols[9]);
    }
  }
  return out;
}

function listens(pid, inodes) {
  if (inodes.size === 0) return false;
  let fds;
  try {
    fds = fs.readdirSync(`/proc/${pid}/fd`);
  } catch {
    return false;
  }
  for (const fd of fds) {
    let target = "";
    try {
      target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    const m = /^socket:\[(\d+)\]$/.exec(target);
    if (m && inodes.has(m[1])) return true;
  }
  return false;
}

/** A short, single-line description of a process for the model. */
function describe(pid) {
  const argv = procArgv(pid).join(" ").replace(/\s+/g, " ").trim();
  return `pid ${pid}: ${argv.length > 140 ? argv.slice(0, 137) + "..." : argv || "(no command line)"}`;
}

/**
 * The run's own processes that are still doing work: everything in its
 * cgroup (else the harness's descendants) that the run started
 * (`startedByRun`, by the command clock `since`), minus this hook's chain,
 * the harness's non-shell children (its MCP servers) and their trees, the
 * launcher's watchers for the harness's session (`sessions`, see
 * launcherWatchers) and their trees, and servers that listen on a TCP port.
 * Answers the roots only — a background shell, not every child under it.
 */
function liveRunProcesses({ chain, harness, since, sessions }) {
  if (harness === null) return [];
  const scoped = cgroupPids();
  const parentOf = new Map();
  const startOf = new Map();
  const universe = scoped ?? allPids();
  for (const pid of universe) {
    const st = procStat(pid);
    if (st && st.state !== "Z" && st.state !== "X") {
      parentOf.set(pid, st.ppid);
      startOf.set(pid, st.start);
    }
  }
  // Without a cgroup, the run is the harness's descendants only.
  const inRun = (pid) => {
    if (scoped) return parentOf.has(pid);
    let cur = pid;
    for (let i = 0; i < 64 && cur > 1; i++) {
      if (cur === harness) return true;
      cur = parentOf.get(cur) ?? 0;
    }
    return false;
  };
  const inodes = listeningInodes();
  // The harness's own helpers: a child of the harness that is not a shell
  // (MCP servers, the language server) and everything under it.
  const helperRoots = new Set();
  for (const [pid, ppid] of parentOf) {
    if (ppid !== harness || chain.has(pid)) continue;
    const name = path.basename(procArgv(pid)[0] || "");
    if (!SHELLS.has(name)) helperRoots.add(pid);
  }
  // The launcher's watcher for this session, at session start or restarted
  // mid-run: only a process in the scope that the harness is not above can
  // be one (without a scope the run is the harness's tree, and has none).
  const harnessRoot = new Set([harness]);
  const watcherRoots = launcherWatchers(
    scoped ? [...parentOf.keys()].filter((pid) => pid !== harness && !chain.has(pid)) : [],
    sessions,
    (pid) => under(pid, harnessRoot, parentOf),
  );
  const candidates = [];
  for (const pid of parentOf.keys()) {
    if (pid === harness || chain.has(pid) || !inRun(pid)) continue;
    if (under(pid, helperRoots, parentOf) || under(pid, watcherRoots, parentOf)) continue;
    // Sharing the cgroup is not enough: the launcher that started the harness
    // put its own watcher there before the run ran anything.
    if (!startedByRun(pid, { parentOf, startOf, harness, since })) continue;
    candidates.push(pid);
  }
  const candidateSet = new Set(candidates);
  // A tree that holds a listening socket anywhere is a server the run left on purpose.
  const serverRoots = new Set();
  for (const pid of candidates) {
    if (!listens(pid, inodes)) continue;
    let root = pid;
    while (candidateSet.has(parentOf.get(root) ?? 0)) root = parentOf.get(root);
    serverRoots.add(root);
  }
  return candidates
    .filter((pid) => !candidateSet.has(parentOf.get(pid) ?? 0) && !serverRoots.has(pid))
    .sort((a, b) => a - b);
}

/** Is this process in that systemd unit's cgroup? Any hierarchy's line naming it, so cgroup v1 boxes answer too. */
function inUnit(pid, unit) {
  const raw = readText(`/proc/${pid}/cgroup`);
  if (!raw) return false;
  return raw.split("\n").some((line) => line.endsWith(`/${unit}`));
}

/**
 * What a settled run left running (the `leftovers` mode): the processes still
 * in its scope `unit` or its process group `pgid` that the run started, by
 * the command clock. The harness is gone by now, so every one of them is
 * either an orphan the run left or something that was there before its first
 * command; `startedByRun` with no harness tells them apart. The launcher's
 * watcher for the run's session, which it may have restarted after the first
 * command, is not the run's either: the session is the one the run's Stop
 * hook recorded (`recordedSessions`), and with the harness gone nothing is
 * attached to it any more. `seen` is how many processes were looked at — 0
 * tells the caller this side could not see into the scope at all, which is
 * not the same as "nothing of the run's is left".
 */
function settledLeftovers({ clock, unit, pgid }) {
  const since = commandClock(clock);
  const parentOf = new Map();
  const startOf = new Map();
  for (const pid of allPids()) {
    if (pid === process.pid) continue;
    const st = procStat(pid);
    if (!st || st.state === "Z" || st.state === "X") continue;
    if (!((pgid !== null && st.pgid === pgid) || (unit !== null && inUnit(pid, unit)))) continue;
    parentOf.set(pid, st.ppid);
    startOf.set(pid, st.start);
  }
  const watcherRoots = launcherWatchers(parentOf.keys(), recordedSessions(clock), () => false);
  const own = [...parentOf.keys()].filter(
    (pid) => !under(pid, watcherRoots, parentOf) && startedByRun(pid, { parentOf, startOf, harness: null, since }),
  );
  const ownSet = new Set(own);
  const roots = own.filter((pid) => !ownSet.has(parentOf.get(pid) ?? 0)).sort((a, b) => a - b);
  return { seen: parentOf.size, procs: roots.map(describe) };
}

/** Jobs the run registered and that still count as running. */
function liveJobs(jobsDir, now) {
  let names;
  try {
    names = fs.readdirSync(jobsDir).filter((n) => n.endsWith(".json") && n !== "stop-blocks.json");
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const file = path.join(jobsDir, name);
    let job = null;
    try {
      job = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const label = typeof job?.name === "string" && job.name.trim() ? job.name.trim() : name.replace(/\.json$/, "");
    if (Number.isInteger(job?.pid) && job.pid > 1) {
      if (alive(job.pid)) out.push(`${label} (pid ${job.pid})`);
      continue;
    }
    let mtime = 0;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtime < JOB_MAX_AGE_MS) out.push(label);
  }
  return out.sort();
}

function readBlocks(file) {
  try {
    const b = JSON.parse(fs.readFileSync(file, "utf8"));
    return { count: Number(b.count) || 0, first: Number(b.first) || 0, capped: b.capped === true, last: b.last ?? null, named: Array.isArray(b.named) ? b.named : [] };
  } catch {
    return { count: 0, first: 0, capped: false, last: null, named: [] };
  }
}

function writeBlocks(file, blocks) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(blocks));
    fs.renameSync(tmp, file);
  } catch {
    // The record is best effort; the refusal itself does not depend on it.
  }
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function keepalive(stateDir, inboxDir, input, clockFile, holdMs) {
  if (!stateDir || typeof input.agent_id === "string") return null;
  const chain = ancestors(process.pid);
  const harness = harnessPid(chain);
  const sessions = harness === null ? new Set() : sessionDirs(harness);
  // Said beside the clock: the harness runs this spawn's hooks. An unstamped
  // clock is then "no command ran" for the settle too, not "a harness that
  // never ran its hooks", which it cannot tell apart on its own. And the
  // harness's session folder, one spelling a line: once the harness is gone
  // the settle cannot read it anywhere else, and needs it to know the
  // launcher's watcher (settledLeftovers).
  if (clockFile && !fs.existsSync(`${clockFile}.stop-ran`)) {
    try {
      fs.writeFileSync(`${clockFile}.stop-ran`, [...sessions].map((dir) => `${dir}\n`).join(""));
    } catch {
      // Best effort: without it the settle keeps its old answer.
    }
  }
  const jobsDir = path.join(stateDir, ".run-jobs");
  const blocksFile = path.join(jobsDir, "stop-blocks.json");
  const now = Date.now();
  const blocks = readBlocks(blocksFile);
  const first = blocks.first || now;
  const spent = blocks.count >= MAX_BLOCKS || now - first > MAX_BLOCK_SPAN_MS;
  const look = () => ({
    // Out of refusals, a message is left for the box to deliver (reclaimInbox): taken here it would be said to nobody.
    messages: inboxDir && !spent ? takeInbox(inboxDir) : [],
    jobs: liveJobs(jobsDir, Date.now()),
    procs: liveRunProcesses({ chain, harness, since: commandClock(clockFile), sessions }).map(describe),
  });
  let { messages, jobs, procs } = look();
  if (!messages.length && !jobs.length && !procs.length) {
    // Let go, and said so where the run was refused before: the box tells it
    // from a run that ended over a refusal (coding-agent.ts noteKeepAlive).
    if (blocks.count || blocks.capped) writeBlocks(blocksFile, { ...blocks, capped: false, released: now });
    return null;
  }
  if (spent) {
    // Out of refusals: let the run stop, and leave the box the fact that it
    // ended with work still live.
    writeBlocks(blocksFile, { ...blocks, first, capped: true, last: { at: now, jobs, procs } });
    return null;
  }
  // `named`: all the work this run was ever told about, so the box can say which of it the run then killed.
  let named = [...new Set([...blocks.named, ...jobs, ...procs])].slice(-50);
  const refused = () => writeBlocks(blocksFile, { count: blocks.count + 1, first, capped: false, last: { at: Date.now(), jobs, procs }, named });
  refused();
  // Told about all of it already, and it ended its turn again: wait here.
  const told = [...(blocks.last?.jobs ?? []), ...(blocks.last?.procs ?? [])];
  const atStart = [...jobs, ...procs];
  const seen = new Set(atStart);
  let waited = false;
  if (holdMs > 0 && !messages.length && atStart.every((work) => told.includes(work))) {
    waited = true;
    const until = Math.min(now + holdMs, first + MAX_BLOCK_SPAN_MS);
    while (!messages.length && (jobs.length || procs.length) && Date.now() < until) {
      pause(Math.min(HOLD_POLL_MS, until - Date.now()));
      // Stopped or paused meanwhile: the next spawn's messages are not this hook's to take.
      if (harness !== null && !alive(harness)) return null;
      ({ messages, jobs, procs } = look());
      for (const work of [...jobs, ...procs]) seen.add(work);
    }
    // What ended while this stop waited ended by itself: the run had no turn to kill it in.
    // What it ended before this stop stays named, and so does work that first showed up during the wait.
    named = [...new Set([...named.filter((work) => !atStart.includes(work)), ...jobs, ...procs])].slice(-50);
    refused();
  }
  const parts = [];
  if (messages.length) parts.push(`New messages for you arrived:\n\n${messages.join("\n\n")}`);
  if (jobs.length) parts.push(`Jobs you registered are still running: ${jobs.join(", ")}.`);
  if (procs.length) parts.push(`Processes you started are still running:\n${procs.map((p) => `- ${p}`).join("\n")}`);
  if (waited && !jobs.length && !procs.length) {
    parts.push(`While this stop waited, the work you started ended (or is a server that listens now): ${[...seen].join("; ")}. Read its result and finish with it before you end your turn.`);
    return parts.join("\n\n");
  }
  const over = [...seen].filter((work) => !jobs.includes(work) && !procs.includes(work));
  if (over.length) parts.push(`While this stop waited, this ended (or is a server that listens now): ${over.join("; ")}. Read its result too.`);
  if (waited && !messages.length) {
    parts.push("This stop already waited for it. If it is not work but a program left behind, end it.");
  }
  parts.push(
    "Do not end your turn yet: once you stop, this run exits and nothing wakes you again, so the work above would be left half done. " +
      "Wait for it in this turn (poll it with sleep in a loop, in steps of a few minutes), read its result and finish with it. " +
      "Only a server you leave running for the owner may outlive you, and only once it listens on a TCP port; a test, a build, an update or any other job must finish first. " +
      `Remove a job file from ${jobsDir} when its job is done.`,
  );
  return parts.join("\n\n");
}

function takeInbox(dir) {
  const pending = path.join(dir, "pending");
  const taken = path.join(dir, "taken");
  let names;
  try {
    names = fs.readdirSync(pending).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const contexts = [];
  for (const name of names) {
    const target = path.join(taken, name);
    try {
      fs.renameSync(path.join(pending, name), target);
    } catch {
      // Somebody else took it — the web server at the turn's end, or another hook.
      continue;
    }
    try {
      const message = JSON.parse(fs.readFileSync(target, "utf8"));
      if (message && typeof message.context === "string" && message.context.trim()) contexts.push(message.context);
    } catch {
      // A file that is not a message is taken and said nowhere.
    }
  }
  return contexts;
}

/**
 * The command line: positional words, and `--name=value` options wherever
 * they stand, so a hook spawned before an option existed still reads its
 * positions the same way.
 */
function parseArgs(argv) {
  const words = [];
  const options = {};
  for (const arg of argv) {
    const m = /^--([a-z-]+)=(.*)$/s.exec(arg);
    if (m) options[m[1]] = m[2];
    else words.push(arg);
  }
  return { words, options };
}

function main() {
  const { words, options } = parseArgs(process.argv.slice(2));
  const [mode, dir] = words;
  if (mode === "leftovers") {
    // Run by the web server, not the harness: there is no hook input, and
    // reading stdin would wait on a pipe nobody closes.
    const pgid = Number(options.pgid);
    process.stdout.write(JSON.stringify(settledLeftovers({
      clock: options["first-command"] || null,
      unit: options.unit || null,
      pgid: Number.isInteger(pgid) && pgid > 1 ? pgid : null,
    })));
    return;
  }
  const input = hookInput();
  if (mode === "inbox") {
    if (!dir || typeof input.agent_id === "string") return;
    const contexts = takeInbox(dir);
    if (!contexts.length) return;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: contexts.join("\n\n") },
    }));
    return;
  }
  if (mode === "keepalive") {
    const reason = keepalive(dir, words[2], input, options["first-command"] || null, (Number(options.hold) || 0) * 1000);
    if (reason) process.stdout.write(JSON.stringify({ decision: "block", reason }));
    return;
  }
  if (mode === "merge-guard") {
    const command = input.tool_name === "Bash" && input.tool_input && typeof input.tool_input.command === "string" ? input.tool_input.command : "";
    if (!command || !MERGE_COMMANDS.some((re) => re.test(command))) return;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: MERGE_REFUSAL },
    }));
  }
}

try {
  main();
} catch {
  // Never the tool call's problem.
}
process.exitCode = 0;
