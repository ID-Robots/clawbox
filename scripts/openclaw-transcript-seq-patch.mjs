#!/usr/bin/env node
// An inbound message survives a transcript row written outside the session actor (TASK-2976).
//
// The Gateway keeps a busy session "resident": its session actor caches the transcript
// tail and gives the next event `rawSeq + 1` without reading storage. Whether the cache
// is still current is judged by write tokens that only count this process's own writes.
// A row that another process or SQLite connection commits into that session (e.g. a
// confirmed outbound message mirrored into the chat) leaves the cache one row behind, and
// the next append reuses a taken seq:
//
//   UNIQUE constraint failed: transcript_events.session_id, transcript_events.seq
//
// For an inbound channel message that append is the user turn (`session.actor.adoptRun`).
// The input actor does not retry it, the ingress retries the update, and on OpenClaw
// before 2026.11.10 every retry then dies on the cancelled pending input with "Pending
// input idempotency key conflicts with the accepted input": the message is lost. From
// 2026.11.10 a text retry can reclaim it, but the first attempt still fails, and a retry
// whose request differs (media) still cannot.
//
// Two edits, the shape of upstream's open fix (openclaw/openclaw#207645, issue #207616):
//   1. worker  — on exactly that UNIQUE error, nothing was committed: drop the resident,
//                re-read the session from storage and answer `stale-version` with it.
//   2. input   — the user turn's commit re-issues itself once, as a new command, when it
//                gets that refusal; the re-read state allocates past the foreign row.
// Every other host already treats `stale-version` as a failure (or retries it once), so
// it gains nothing worse than today's `rolled-back`.
//
// Run by install.sh's openclaw_patch step (fresh installs, every update, a harness swap)
// and install-x64.sh's, as the user who owns the core:
//
//   node scripts/openclaw-transcript-seq-patch.mjs <openclaw package root>
//
// Applied only to the OpenClaw versions it was verified on; anywhere else it reports and
// writes nothing. Exit 1 when a verified version does not have the expected shape
// (nothing is written then either) or the files could not be read or written.
import { chmodSync, chownSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Left in front of both edits, so a rerun knows. */
export const PATCH_MARKER = "/* clawbox: transcript seq collision re-read (TASK-2976) */";

/** OpenClaw versions this was verified on, against the published package. */
export const VERIFIED_VERSIONS = ["2026.11.12", "2026.12.2"];

/** The error SQLite raises for a taken seq; also how a core with its own fix is recognised. */
export const SEQ_COLLISION = "UNIQUE constraint failed: transcript_events.session_id, transcript_events.seq";

// 1. The session actor worker's command catch block (2026.11.12 and 2026.12.2, minified). The whole
// block up to the anchor is matched so every name below means what it means there:
// e the error, t the command, o the database (out of its transaction by now), n the
// residents, a the target, i the observer, read() the worker's own state reader.
const WORKER_BEFORE =
  "}catch(e){if(t.type===`session.actor.read`){i.settled(`rejected`);throw e}if(s){i.settled(`committed`);return{kind:`committed`,failure:errorFacts(e)}}let r=hasSqliteWorkerOutcomeUnknown(e);if(o)try{assertTransactionUsable(o.db);r||=o.db.isTransaction||!o.db.isOpen}catch{r=true}if(r){n.drop(a.sessionKey);i.settled(`unknown`);return{kind:`unknown`,target:a,commandId:t.input.commandId,error:errorFacts(e)}}";
const WORKER_ANCHOR =
  "const l=n.get(a.sessionKey);if(l&&o){const e=token(o,a,l.hot.dependencySessionIds);if(e!==void 0&&e!==l.hot.writeToken)n.drop(a.sessionKey)}if(c){i.settled(`stale-version`);return c}i.settled(`rolled-back`);";
// The worker's own reader, whole: with the resident dropped it hydrates the session from
// storage and returns that state, whose `hot` is what a stale-version answer carries.
const WORKER_READER =
  "const read=(e,t)=>{const r=n.get(t.sessionKey);const i=token(e,t,r?.hot.dependencySessionIds);if(!i)throw new Error(`Session actor has an unsettled database writer`);if(r?.hot.writeToken===i){n.touch(t.sessionKey);return r}n.drop(t.sessionKey);const a=hydrateSessionActorState(e,t,{epoch:randomUUID(),sequence:0},i,r);const o=token(e,t,a.hot.dependencySessionIds);a.hot.writeToken=o;n.remember(a);return a}";
const WORKER_INSERT =
  `${PATCH_MARKER}if(o&&e instanceof Error&&e.message.includes(\`${SEQ_COLLISION}\`)){n.drop(a.sessionKey);try{const cbxState=read(o,a);const cbxOutcome={kind:\`stale-version\`,expected:t.input.expected??cbxState.hot.version,postimage:structuredClone(cbxState.hot),error:errorFacts(e)};i.settled(\`stale-version\`);return cbxOutcome}catch{n.drop(a.sessionKey)}}`;

// 2. The input actor's user-turn commit (acceptInput for a new session, adoptRun after).
const INPUT_BEFORE =
  "const u={commandId:randomUUID(),phaseId:`${s}:${a.expectedSessionId}`,expectedState:a.expectedSessionState,lifecycle:{},turn:D};";
const INPUT_ANCHOR =
  "const d=await(s===`acceptInput`?O.acceptInput(u,r,{committed:e=>record(e.value.turn)}):O.adoptRun({...u,sessionId:a.expectedSessionId},r,{committed:e=>record(e.value)}));if(d.kind!==`committed`)throwSessionInputActorFailure(d,t);";
const INPUT_REPLACEMENT =
  `${PATCH_MARKER}const cbxIssue=u=>s===\`acceptInput\`?O.acceptInput(u,r,{committed:e=>record(e.value.turn)}):O.adoptRun({...u,sessionId:a.expectedSessionId},r,{committed:e=>record(e.value)});let d=await cbxIssue(u);if(d.kind===\`stale-version\`&&d.error?.message?.includes(\`${SEQ_COLLISION}\`))d=await cbxIssue({...u,commandId:randomUUID()});if(d.kind!==\`committed\`)throwSessionInputActorFailure(d,t);`;

export const HUNKS = [
  {
    name: "worker",
    prefix: "session-actor.worker-",
    find: WORKER_BEFORE + WORKER_ANCHOR,
    replace: WORKER_BEFORE + WORKER_INSERT + WORKER_ANCHOR,
    requires: [WORKER_READER],
  },
  {
    name: "input",
    prefix: "session-accessor.sqlite-transcript-turn-",
    find: INPUT_BEFORE + INPUT_ANCHOR,
    replace: INPUT_BEFORE + INPUT_REPLACEMENT,
    requires: [],
  },
];

// 2026.12.2: the worker block and the reader are byte-identical, and so is the host's
// handling of a `stale-version` answer (session-actor-durable); the input actor's commit
// is the same code under other minified names (s→i, u→o, d→s, O→D, r→n, D→E). Upstream's
// fix (openclaw/openclaw#207645) is still open, so the collision is still there.
const INPUT_BEFORE_12_2 =
  "const o={commandId:randomUUID(),phaseId:`${i}:${a.expectedSessionId}`,expectedState:a.expectedSessionState,lifecycle:{},turn:E};";
const INPUT_ANCHOR_12_2 =
  "const s=await(i===`acceptInput`?D.acceptInput(o,n,{committed:e=>record(e.value.turn)}):D.adoptRun({...o,sessionId:a.expectedSessionId},n,{committed:e=>record(e.value)}));if(s.kind!==`committed`)throwSessionInputActorFailure(s,t);";
const INPUT_REPLACEMENT_12_2 =
  `${PATCH_MARKER}const cbxIssue=o=>i===\`acceptInput\`?D.acceptInput(o,n,{committed:e=>record(e.value.turn)}):D.adoptRun({...o,sessionId:a.expectedSessionId},n,{committed:e=>record(e.value)});let s=await cbxIssue(o);if(s.kind===\`stale-version\`&&s.error?.message?.includes(\`${SEQ_COLLISION}\`))s=await cbxIssue({...o,commandId:randomUUID()});if(s.kind!==\`committed\`)throwSessionInputActorFailure(s,t);`;

/** The edits for each verified version; a version not listed is judged with HUNKS. */
export const HUNKS_BY_VERSION = {
  "2026.11.12": HUNKS,
  "2026.12.2": [
    HUNKS[0],
    { ...HUNKS[1], find: INPUT_BEFORE_12_2 + INPUT_ANCHOR_12_2, replace: INPUT_BEFORE_12_2 + INPUT_REPLACEMENT_12_2 },
  ],
};

function occurrences(source, needle) {
  let n = 0;
  for (let i = source.indexOf(needle); i >= 0; i = source.indexOf(needle, i + needle.length)) n++;
  return n;
}

/**
 * One file's verdict for one hunk:
 *   "patch"    — the verified shape, exactly once; `source` is the patched text
 *   "patched"  — already carries the marker and the edit, and nothing unpatched is left
 *   "absent"   — this file has neither the shape nor the marker
 *   "mismatch" — anything else (part of the shape, two copies, a marker without its edit)
 */
export function patchHunkSource(source, hunk) {
  const found = occurrences(source, hunk.find);
  const done = occurrences(source, hunk.replace);
  const marked = occurrences(source, PATCH_MARKER);
  if (marked > 0) return { verdict: done === 1 && marked === 1 && found === 0 ? "patched" : "mismatch", source };
  if (found === 0) return { verdict: "absent", source };
  if (found !== 1 || hunk.requires.some((r) => occurrences(source, r) !== 1)) return { verdict: "mismatch", source };
  return { verdict: "patch", source: source.replace(hunk.find, () => hunk.replace) };
}

/**
 * Same directory, same owner and mode, then a rename: a gateway loading the module never
 * reads half a file. Written beside the real file, so a symlink stays a symlink; the
 * temporary file never outlives a failure.
 */
function writeInPlace(link, text) {
  const file = realpathSync(link);
  const st = statSync(file);
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.clawbox-${process.pid}`);
  try {
    writeFileSync(tmp, text);
    // Not through writeFileSync's mode: that one is filtered by the umask.
    chmodSync(tmp, st.mode & 0o7777);
    try {
      chownSync(tmp, st.uid, st.gid);
    } catch {
      // Not root and not the owner: the rename below leaves our own uid, which can only
      // happen to a caller that could write the directory anyway.
    }
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Patch the core under one OpenClaw package root. Returns { result, version, files }:
 *   "patched"     — written now (both edits, or the one a previous run left missing)
 *   "already"     — this core already carries both edits
 *   "not-needed"  — an unverified core whose worker names the collision (likely its own fix)
 *   "unverified"  — this version was never verified: left as is
 *   "mismatch"    — a verified version without the expected shape: left as is
 *   "no-core"     — no OpenClaw package under this root
 */
export function patchOpenClawRoot(root, { verifiedVersions = VERIFIED_VERSIONS } = {}) {
  let version;
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    if (pkg.name !== "openclaw") return { result: "no-core", version: undefined, files: [] };
    version = pkg.version;
  } catch {
    return { result: "no-core", version: undefined, files: [] };
  }
  const dist = path.join(root, "dist");
  let names;
  try {
    names = readdirSync(dist).filter((name) => name.endsWith(".mjs")).sort();
  } catch {
    return { result: "no-core", version, files: [] };
  }
  const plans = (HUNKS_BY_VERSION[version] ?? HUNKS).map((hunk) => {
    const verdicts = names
      .filter((name) => name.startsWith(hunk.prefix))
      .map((name) => {
        const file = path.join(dist, name);
        const source = readFileSync(file, "utf8");
        return { file, source, ...patchHunkSource(source, hunk) };
      });
    return { hunk, verdicts, touched: verdicts.filter((v) => v.verdict !== "absent") };
  });
  const files = plans.flatMap((p) => p.touched.map((v) => path.relative(root, v.file)));
  if (!verifiedVersions.includes(version)) {
    if (plans.every((p) => p.touched.length === 1 && p.touched[0].verdict === "patched")) return { result: "already", version, files };
    const own = plans[0].verdicts.some((v) => !v.source.includes(PATCH_MARKER) && v.source.includes(SEQ_COLLISION));
    return { result: own ? "not-needed" : "unverified", version, files };
  }
  // Exactly one file per edit, every one in a known state, or nothing is written.
  if (plans.some((p) => p.touched.length !== 1 || p.touched[0].verdict === "mismatch")) return { result: "mismatch", version, files };
  const pending = plans.map((p) => p.touched[0]).filter((v) => v.verdict === "patch");
  // The worker first: on its own it changes nothing a host sees but the outcome's kind.
  for (const v of pending) writeInPlace(v.file, v.source);
  return { result: pending.length ? "patched" : "already", version, files };
}

const MESSAGES = {
  patched: "applied",
  already: "already applied",
  "not-needed": "not applied: this core names the collision itself, so it likely handles it (never verified with this patch)",
  unverified: "not applied: this OpenClaw version was never verified with it",
  mismatch: "NOT applied: the core does not have the expected shape",
  "no-core": "not applied: no OpenClaw package found",
};

function main(argv) {
  const root = argv[0];
  if (!root) {
    console.error("usage: openclaw-transcript-seq-patch.mjs <openclaw package root>");
    return 2;
  }
  let outcome;
  try {
    outcome = patchOpenClawRoot(path.resolve(root));
  } catch (error) {
    console.error(`  Transcript seq patch: failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const where = outcome.files.length ? ` [${outcome.files.join(", ")}]` : "";
  console.log(`  Transcript seq patch (openclaw ${outcome.version ?? "?"}): ${MESSAGES[outcome.result]}${where}`);
  return outcome.result === "mismatch" ? 1 : 0;
}

// Run as a script, not imported. Compared as real paths: node resolves its own URL
// through symlinks, argv[1] keeps the path the installer typed.
function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = main(process.argv.slice(2));
}
