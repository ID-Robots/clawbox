import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { HUNKS, HUNKS_BY_VERSION, PATCH_MARKER, SEQ_COLLISION, VERIFIED_VERSIONS, patchHunkSource, patchOpenClawRoot } from "../../../scripts/openclaw-transcript-seq-patch.mjs";

// The CLI and installer cases start real node and bash processes; see
// test-timeout-hygiene.test.ts for why the ceiling is declared per file.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * TASK-2976: on OpenClaw 2026.11.12 the Gateway's resident session actor gives the
 * next transcript event `rawSeq + 1` from its cache. A row committed into the same
 * session by another process or SQLite connection leaves that cache behind, the
 * inbound user turn (`session.actor.adoptRun`) takes a used seq and fails with
 * SEQ_COLLISION, and nothing retries it in the turn. The script makes the worker
 * re-read the session and answer `stale-version` on exactly that error, and the
 * user-turn commit re-issue itself once on that answer.
 *
 * The excerpts below are verbatim from the published openclaw@2026.11.12 package
 * (dist/session-actor.worker-C9oY5Ngr.mjs and
 * dist/session-accessor.sqlite-transcript-turn-7EKLy5Ll.mjs).
 */
const WORKER_READER_11_12 =
  "const read=(e,t)=>{const r=n.get(t.sessionKey);const i=token(e,t,r?.hot.dependencySessionIds);if(!i)throw new Error(`Session actor has an unsettled database writer`);if(r?.hot.writeToken===i){n.touch(t.sessionKey);return r}n.drop(t.sessionKey);const a=hydrateSessionActorState(e,t,{epoch:randomUUID(),sequence:0},i,r);const o=token(e,t,a.hot.dependencySessionIds);a.hot.writeToken=o;n.remember(a);return a}";
const WORKER_CATCH_11_12 =
  "const u=e.writeTransaction(`session.actor.${r}`,`Session actor`,apply,l,t.type===`session.actor.adoptRun`&&!t.input.turn);i.settled(u.kind);return u}catch(e){if(t.type===`session.actor.read`){i.settled(`rejected`);throw e}if(s){i.settled(`committed`);return{kind:`committed`,failure:errorFacts(e)}}let r=hasSqliteWorkerOutcomeUnknown(e);if(o)try{assertTransactionUsable(o.db);r||=o.db.isTransaction||!o.db.isOpen}catch{r=true}if(r){n.drop(a.sessionKey);i.settled(`unknown`);return{kind:`unknown`,target:a,commandId:t.input.commandId,error:errorFacts(e)}}const l=n.get(a.sessionKey);if(l&&o){const e=token(o,a,l.hot.dependencySessionIds);if(e!==void 0&&e!==l.hot.writeToken)n.drop(a.sessionKey)}if(c){i.settled(`stale-version`);return c}i.settled(`rolled-back`);return{kind:`rolled-back`,error:errorFacts(e),...e instanceof SessionActorStaleStateError?{reason:`stale-state`}:{}}}},";
const INPUT_COMMIT_11_12 =
  "const u={commandId:randomUUID(),phaseId:`${s}:${a.expectedSessionId}`,expectedState:a.expectedSessionState,lifecycle:{},turn:D};const d=await(s===`acceptInput`?O.acceptInput(u,r,{committed:e=>record(e.value.turn)}):O.adoptRun({...u,sessionId:a.expectedSessionId},r,{committed:e=>record(e.value)}));if(d.kind!==`committed`)throwSessionInputActorFailure(d,t);if(d.failure&&d.failure.origin!==`response`)throw Object.assign(new Error(d.failure.message),{name:d.failure.name});if(!i)throw new Error(`Input actor omitted its committed receipt`);return i.result})";

/**
 * openclaw@2026.12.2 (dist/session-actor.worker-Cvzb26g4.mjs and
 * dist/session-accessor.sqlite-transcript-turn-BdxH7sB1.mjs), verbatim: the worker's
 * reader and catch block are byte-identical to 2026.11.12's; the user-turn commit is the
 * same code with the minifier's names moved. Upstream still has no fix of its own there.
 */
const INPUT_COMMIT_12_2 =
  "const o={commandId:randomUUID(),phaseId:`${i}:${a.expectedSessionId}`,expectedState:a.expectedSessionState,lifecycle:{},turn:E};const s=await(i===`acceptInput`?D.acceptInput(o,n,{committed:e=>record(e.value.turn)}):D.adoptRun({...o,sessionId:a.expectedSessionId},n,{committed:e=>record(e.value)}));if(s.kind!==`committed`)throwSessionInputActorFailure(s,t);if(s.failure&&s.failure.origin!==`response`)throw Object.assign(new Error(s.failure.message),{name:s.failure.name});if(!r)throw new Error(`Input actor omitted its committed receipt`);return r.result})";

/**
 * openclaw@2026.12.22 (dist/session-actor.worker-CiaoGgNv.mjs and
 * dist/session-accessor.sqlite-transcript-turn-B-urVFhy.mjs), verbatim: the worker's reader
 * and catch block are byte-identical, the user-turn commit has two names moved. Upstream's
 * fix (openclaw/openclaw#207645) is still open.
 */
const INPUT_COMMIT_12_22 =
  "const o={commandId:randomUUID(),phaseId:`${i}:${a.expectedSessionId}`,expectedState:a.expectedSessionState,lifecycle:{},turn:T};const s=await(i===`acceptInput`?E.acceptInput(o,n,{committed:e=>record(e.value.turn)}):E.adoptRun({...o,sessionId:a.expectedSessionId},n,{committed:e=>record(e.value)}));if(s.kind!==`committed`)throwSessionInputActorFailure(s,t);if(s.failure&&s.failure.origin!==`response`)throw Object.assign(new Error(s.failure.message),{name:s.failure.name});if(!r)throw new Error(`Input actor omitted its committed receipt`);return r.result})";

const WORKER_FILE_11_12 = `import{x}from"./y.mjs";function createSessionActorWorker(){${WORKER_READER_11_12};…${WORKER_CATCH_11_12}close(){}}export{createSessionActorWorker};\n`;
const INPUT_FILE_11_12 = `import{randomUUID}from"node:crypto";async function persist(){return e.run(async()=>{},async()=>{${INPUT_COMMIT_11_12}}\n`;
const INPUT_FILE_12_2 = `import{randomUUID}from"node:crypto";async function persist(){return e.run(async()=>{},async()=>{${INPUT_COMMIT_12_2}}\n`;
const INPUT_FILE_12_22 = `import{randomUUID}from"node:crypto";async function persist(){return e.run(async()=>{},async()=>{${INPUT_COMMIT_12_22}}\n`;
const INPUT_12_2 = HUNKS_BY_VERSION["2026.12.2"][1];

/** Each version's minified names around the user-turn commit (see INPUT_COMMIT_*). */
type InputNames = { start: string; receipt: string; phase: string; turn: string; actor: string; authority: string };
const NAMES_11_12: InputNames = { start: "const u={commandId:randomUUID()", receipt: "i", phase: "s", turn: "D", actor: "O", authority: "r" };
const NAMES_12_2: InputNames = { start: "const o={commandId:randomUUID()", receipt: "r", phase: "i", turn: "E", actor: "D", authority: "n" };
const NAMES_12_22: InputNames = { ...NAMES_12_2, turn: "T", actor: "E" };

const [WORKER, INPUT] = HUNKS;

/** The worker's catch block, run as code: the edit is judged by what it does. */
function runWorkerCatch(source: string, opts: { error: Error; expected?: unknown; database?: boolean; readThrows?: boolean; uncloneable?: boolean }) {
  const start = source.indexOf("}catch(e){") + 1;
  const end = source.indexOf("close(){}");
  const catchBlock = source.slice(start, end).replace(/},$/, "");
  const calls = { drop: [] as string[], read: 0, settled: [] as string[] };
  // The shape read() returns (WORKER_READER_11_12): the resident or the state hydrated from storage.
  const hot: Record<string, unknown> = { version: { revision: 7 }, target: { sessionKey: "agent:main:main" } };
  if (opts.uncloneable) hot.listener = () => {};
  const env = {
    t: { type: "session.actor.adoptRun", input: { commandId: "c-1", ...(opts.expected === undefined ? {} : { expected: opts.expected }) } },
    s: false,
    o: opts.database === false ? undefined : { db: { isTransaction: false, isOpen: true } },
    n: { get: () => undefined, drop: (key: string) => calls.drop.push(key) },
    a: { sessionKey: "agent:main:main" },
    i: { settled: (kind: string) => calls.settled.push(kind) },
    c: undefined,
    read: () => {
      calls.read++;
      if (opts.readThrows) throw new Error("storage went away");
      return { hot };
    },
    token: () => undefined,
    errorFacts: (e: Error) => ({ name: e.name, message: e.message }),
    hasSqliteWorkerOutcomeUnknown: () => false,
    assertTransactionUsable: () => {},
    SessionActorStaleStateError: class extends Error {},
    thrown: opts.error,
  };
  const fn = new Function(...Object.keys(env), `"use strict";try{throw thrown}${catchBlock}return "fell-through";`);
  return { outcome: fn(...Object.values(env)), calls, hot };
}

type Outcome = { kind: string; error?: { name: string; message: string } };

/** The user-turn commit, run as code against an actor that answers from a script. */
async function runInputCommit(source: string, replies: Outcome[], phase = "adoptRun", names: InputNames = NAMES_11_12) {
  const start = source.indexOf(names.start);
  const end = source.indexOf(`return ${names.receipt}.result})`) + `return ${names.receipt}.result`.length;
  const body = source.slice(start, end);
  const issued: { method: string; command: Record<string, unknown> }[] = [];
  const answer = (method: string) => async (command: Record<string, unknown>, _r: unknown, hooks: { committed: (e: unknown) => void }) => {
    issued.push({ method, command });
    const reply = replies.shift() ?? { kind: "rolled-back", error: { name: "Error", message: "no more replies" } };
    if (reply.kind === "committed") hooks.committed({ value: method === "acceptInput" ? { turn: { result: "turn-committed" } } : { result: "turn-committed" } });
    return reply;
  };
  let uuid = 0;
  const env = {
    [names.phase]: phase,
    a: { expectedSessionId: "sess-1", expectedSessionState: { revision: 3 } },
    [names.turn]: { turn: "prepared" },
    [names.actor]: { adoptRun: answer("adoptRun"), acceptInput: answer("acceptInput") },
    [names.authority]: { authority: true },
    t: undefined,
    randomUUID: () => `uuid-${++uuid}`,
    throwSessionInputActorFailure: (d: Outcome) => {
      throw new Error(d.error?.message ?? d.kind);
    },
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const fn = new AsyncFunction(...Object.keys(env), `"use strict";let ${names.receipt};const record=v=>{${names.receipt}=v};${body}`);
  try {
    return { result: await fn(...Object.values(env)), issued };
  } catch (error) {
    return { error: (error as Error).message, issued };
  }
}

const collision = () => Object.assign(new Error(SEQ_COLLISION), { code: "ERR_SQLITE_ERROR" });
const collisionRefusal = (): Outcome => ({ kind: "stale-version", error: { name: "Error", message: SEQ_COLLISION } });

describe("the worker edit", () => {
  const patched = patchHunkSource(WORKER_FILE_11_12, WORKER);

  it("applies to the 2026.11.12 worker exactly once, and a rerun leaves it as it is", () => {
    expect(patched.verdict).toBe("patch");
    expect(patched.source.split(PATCH_MARKER)).toHaveLength(2);
    expect(patchHunkSource(patched.source, WORKER)).toEqual({ verdict: "patched", source: patched.source });
  });

  it("before: the collision ends the command as rolled-back and keeps the stale resident's place", () => {
    const { outcome, calls } = runWorkerCatch(WORKER_FILE_11_12, { error: collision() });
    expect(outcome.kind).toBe("rolled-back");
    expect(calls.read).toBe(0);
  });

  it("after: the collision drops the resident, re-reads storage and answers stale-version with it", () => {
    const { outcome, calls, hot } = runWorkerCatch(patched.source, { error: collision() });
    expect(outcome).toEqual({ kind: "stale-version", expected: hot.version, postimage: hot, error: { name: "Error", message: SEQ_COLLISION } });
    expect(outcome.postimage).not.toBe(hot);
    expect(calls).toEqual({ drop: ["agent:main:main"], read: 1, settled: ["stale-version"] });
  });

  it("keeps a pinned command's own expected version", () => {
    const { outcome } = runWorkerCatch(patched.source, { error: collision(), expected: { revision: 6 } });
    expect(outcome.expected).toEqual({ revision: 6 });
  });

  it("leaves every other failure as it was", () => {
    for (const error of [new Error("UNIQUE constraint failed: transcript_event_identities.event_id"), new Error("database is locked")]) {
      const { outcome, calls } = runWorkerCatch(patched.source, { error });
      expect(outcome.kind).toBe("rolled-back");
      expect(calls.read).toBe(0);
    }
    // No database yet: the command never reached its transaction.
    expect(runWorkerCatch(patched.source, { error: collision(), database: false }).outcome.kind).toBe("rolled-back");
  });

  it("falls back to rolled-back, without a resident, when the re-read fails", () => {
    const { outcome, calls } = runWorkerCatch(patched.source, { error: collision(), readThrows: true });
    expect(outcome.kind).toBe("rolled-back");
    expect(calls.drop).toEqual(["agent:main:main", "agent:main:main"]);
    expect(calls.settled).toEqual(["rolled-back"]);
  });

  it("settles the command once when the answer cannot be built", () => {
    const { outcome, calls } = runWorkerCatch(patched.source, { error: collision(), uncloneable: true });
    expect(outcome.kind).toBe("rolled-back");
    expect(calls.settled).toEqual(["rolled-back"]);
  });
});

describe("the user-turn commit edit", () => {
  const patched = patchHunkSource(INPUT_FILE_11_12, INPUT);

  it("applies to the 2026.11.12 input actor exactly once, and a rerun leaves it as it is", () => {
    expect(patched.verdict).toBe("patch");
    expect(patchHunkSource(patched.source, INPUT)).toEqual({ verdict: "patched", source: patched.source });
  });

  it("before: a collision refusal loses the message's turn", async () => {
    const run = await runInputCommit(INPUT_FILE_11_12, [collisionRefusal(), { kind: "committed" }]);
    expect(run.error).toBe(SEQ_COLLISION);
    expect(run.issued).toHaveLength(1);
  });

  it("after: the turn is issued once more, as a new command, and commits", async () => {
    const run = await runInputCommit(patched.source, [collisionRefusal(), { kind: "committed" }]);
    expect(run.result).toBe("turn-committed");
    expect(run.issued.map((c) => c.method)).toEqual(["adoptRun", "adoptRun"]);
    const [first, second] = run.issued.map((c) => c.command);
    expect(second.commandId).not.toBe(first.commandId);
    expect({ ...second, commandId: undefined }).toEqual({ ...first, commandId: undefined });
    expect(second).toMatchObject({ sessionId: "sess-1", turn: { turn: "prepared" }, expectedState: { revision: 3 } });
  });

  it("does the same for the first turn of a new session", async () => {
    const run = await runInputCommit(patched.source, [collisionRefusal(), { kind: "committed" }], "acceptInput");
    expect(run.result).toBe("turn-committed");
    expect(run.issued.map((c) => c.method)).toEqual(["acceptInput", "acceptInput"]);
  });

  it("retries once only, and nothing but the collision", async () => {
    const twice = await runInputCommit(patched.source, [collisionRefusal(), collisionRefusal(), { kind: "committed" }]);
    expect(twice.error).toBe(SEQ_COLLISION);
    expect(twice.issued).toHaveLength(2);
    for (const reply of [
      { kind: "stale-version", error: { name: "SessionActorStaleVersionError", message: "Session actor version changed before command admission" } },
      { kind: "rolled-back", error: { name: "Error", message: SEQ_COLLISION } },
    ]) {
      const run = await runInputCommit(patched.source, [reply, { kind: "committed" }]);
      expect(run.error).toBe(reply.error.message);
      expect(run.issued).toHaveLength(1);
    }
  });
});

describe("the 2026.12.2 edits", () => {
  it("use the 2026.11.12 worker edit unchanged", () => {
    expect(HUNKS_BY_VERSION["2026.12.2"][0]).toBe(WORKER);
  });

  it("apply to the 2026.12.2 input actor exactly once, and a rerun leaves it as it is", () => {
    const patched = patchHunkSource(INPUT_FILE_12_2, INPUT_12_2);
    expect(patched.verdict).toBe("patch");
    expect(patchHunkSource(patched.source, INPUT_12_2)).toEqual({ verdict: "patched", source: patched.source });
    // Each version's shape is its own: neither edit matches the other version's code.
    expect(patchHunkSource(INPUT_FILE_12_2, INPUT).verdict).toBe("absent");
    expect(patchHunkSource(INPUT_FILE_11_12, INPUT_12_2).verdict).toBe("absent");
  });

  it("before: a collision refusal loses the message's turn", async () => {
    const run = await runInputCommit(INPUT_FILE_12_2, [collisionRefusal(), { kind: "committed" }], "adoptRun", NAMES_12_2);
    expect(run.error).toBe(SEQ_COLLISION);
    expect(run.issued).toHaveLength(1);
  });

  it("after: the turn is issued once more, as a new command, and commits — for both phases", async () => {
    const patched = patchHunkSource(INPUT_FILE_12_2, INPUT_12_2).source;
    for (const phase of ["adoptRun", "acceptInput"]) {
      const run = await runInputCommit(patched, [collisionRefusal(), { kind: "committed" }], phase, NAMES_12_2);
      expect(run.result).toBe("turn-committed");
      expect(run.issued.map((c) => c.method)).toEqual([phase, phase]);
      const [first, second] = run.issued.map((c) => c.command);
      expect(second.commandId).not.toBe(first.commandId);
      expect({ ...second, commandId: undefined }).toEqual({ ...first, commandId: undefined });
    }
    const twice = await runInputCommit(patched, [collisionRefusal(), collisionRefusal(), { kind: "committed" }], "adoptRun", NAMES_12_2);
    expect(twice.error).toBe(SEQ_COLLISION);
    expect(twice.issued).toHaveLength(2);
  });

  it("patches a 2026.12.2 core's two files", () => {
    const worker = "session-actor.worker-Cvzb26g4.mjs";
    const input = "session-accessor.sqlite-transcript-turn-BdxH7sB1.mjs";
    const root = openclawRoot("2026.12.2", { [worker]: WORKER_FILE_11_12, [input]: INPUT_FILE_12_2 });
    expect(patchOpenClawRoot(root)).toEqual({ result: "patched", version: "2026.12.2", files: [`dist/${worker}`, `dist/${input}`] });
    expect(read(root, input)).toBe(patchHunkSource(INPUT_FILE_12_2, INPUT_12_2).source);
    expect(patchOpenClawRoot(root).result).toBe("already");
  });
});

/**
 * openclaw@2026.12.6 (dist/session-actor.worker-RYjUsAPj.mjs and
 * dist/session-accessor.sqlite-transcript-turn-ih2sDWk4.mjs): the worker's reader and catch
 * block and the user-turn commit are verbatim 2026.12.2's, names included; upstream's fix
 * (openclaw/openclaw#207645) is still open.
 */
describe("the 2026.12.6 edits", () => {
  it("are the 2026.12.2 edits", () => {
    expect(HUNKS_BY_VERSION["2026.12.6"][0]).toBe(WORKER);
    expect(HUNKS_BY_VERSION["2026.12.6"][1]).toEqual(INPUT_12_2);
  });

  it("patches a 2026.12.6 core's two files", () => {
    const worker = "session-actor.worker-RYjUsAPj.mjs";
    const input = "session-accessor.sqlite-transcript-turn-ih2sDWk4.mjs";
    const root = openclawRoot("2026.12.6", { [worker]: WORKER_FILE_11_12, [input]: INPUT_FILE_12_2 });
    expect(patchOpenClawRoot(root)).toEqual({ result: "patched", version: "2026.12.6", files: [`dist/${worker}`, `dist/${input}`] });
    expect(read(root, input)).toBe(patchHunkSource(INPUT_FILE_12_2, INPUT_12_2).source);
    expect(patchOpenClawRoot(root).result).toBe("already");
  });
});

describe("the 2026.12.22 edits", () => {
  const INPUT_12_22 = HUNKS_BY_VERSION["2026.12.22"][1];

  it("before: a collision refusal loses the turn; after: it is issued once more and commits", async () => {
    const before = await runInputCommit(INPUT_FILE_12_22, [collisionRefusal(), { kind: "committed" }], "adoptRun", NAMES_12_22);
    expect(before.error).toBe(SEQ_COLLISION);
    const patched = patchHunkSource(INPUT_FILE_12_22, INPUT_12_22).source;
    for (const phase of ["adoptRun", "acceptInput"]) {
      const run = await runInputCommit(patched, [collisionRefusal(), { kind: "committed" }], phase, NAMES_12_22);
      expect(run.result).toBe("turn-committed");
      expect(run.issued.map((c) => c.method)).toEqual([phase, phase]);
    }
  });

  it("patches a 2026.12.22 core's two files, which the 2026.12.6 edits do not fit", () => {
    const worker = "session-actor.worker-CiaoGgNv.mjs";
    const input = "session-accessor.sqlite-transcript-turn-B-urVFhy.mjs";
    const root = openclawRoot("2026.12.22", { [worker]: WORKER_FILE_11_12, [input]: INPUT_FILE_12_22 });
    expect(HUNKS_BY_VERSION["2026.12.22"][0]).toBe(WORKER);
    expect(patchHunkSource(INPUT_FILE_12_22, INPUT_12_2).verdict).toBe("absent");
    expect(patchOpenClawRoot(root)).toEqual({ result: "patched", version: "2026.12.22", files: [`dist/${worker}`, `dist/${input}`] });
    expect(read(root, input)).toBe(patchHunkSource(INPUT_FILE_12_22, INPUT_12_22).source);
    expect(patchOpenClawRoot(root).result).toBe("already");
  });
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const WORKER_NAME = "session-actor.worker-C9oY5Ngr.mjs";
const INPUT_NAME = "session-accessor.sqlite-transcript-turn-7EKLy5Ll.mjs";

/** An OpenClaw package root as npm installs it. */
function openclawRoot(version: string | null, files: Record<string, string>, name = "openclaw"): string {
  const root = mkdtempSync(path.join(tmpdir(), "clawbox-oc-seq-"));
  roots.push(root);
  mkdirSync(path.join(root, "dist"));
  if (version) writeFileSync(path.join(root, "package.json"), JSON.stringify({ name, version }));
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(root, "dist", file), text);
  return root;
}
const read = (root: string, name: string) => readFileSync(path.join(root, "dist", name), "utf8");
const core = () => ({ [WORKER_NAME]: WORKER_FILE_11_12, [INPUT_NAME]: INPUT_FILE_11_12, "session-actor-durable-B0t0ohDn.mjs": "stale-version" });

describe("patchOpenClawRoot", () => {
  it("is verified on the pinned core", () => {
    expect(VERIFIED_VERSIONS).toContain(readFileSync("config/openclaw-target.txt", "utf8").trim());
  });

  it("patches both files of a verified core, keeps their mode, and is idempotent", () => {
    const root = openclawRoot("2026.11.12", core());
    chmodSync(path.join(root, "dist", WORKER_NAME), 0o644);
    expect(patchOpenClawRoot(root)).toEqual({ result: "patched", version: "2026.11.12", files: [`dist/${WORKER_NAME}`, `dist/${INPUT_NAME}`] });
    expect(read(root, WORKER_NAME)).toBe(patchHunkSource(WORKER_FILE_11_12, WORKER).source);
    expect(read(root, INPUT_NAME)).toBe(patchHunkSource(INPUT_FILE_11_12, INPUT).source);
    expect(statSync(path.join(root, "dist", WORKER_NAME)).mode & 0o777).toBe(0o644);
    expect(patchOpenClawRoot(root).result).toBe("already");
  });

  it("completes a core a previous run left half patched", () => {
    const root = openclawRoot("2026.11.12", { ...core(), [WORKER_NAME]: patchHunkSource(WORKER_FILE_11_12, WORKER).source });
    expect(patchOpenClawRoot(root).result).toBe("patched");
    expect(read(root, INPUT_NAME)).toContain(PATCH_MARKER);
  });

  it("writes nothing when a verified core does not have the shape, also when one file does", () => {
    const changed = { ...core(), [INPUT_NAME]: INPUT_FILE_11_12.replace("O.adoptRun({...u", "O.adoptRun({...u,extra:1") };
    const twice = { ...core(), [WORKER_NAME]: WORKER_FILE_11_12 + WORKER_FILE_11_12 };
    const noReader = { ...core(), [WORKER_NAME]: WORKER_FILE_11_12.replace("const read=(e,t)=>", "const load=(e,t)=>") };
    const split = { ...core(), "session-actor.worker-Other.mjs": WORKER_FILE_11_12 };
    for (const files of [changed, twice, noReader, split]) {
      const root = openclawRoot("2026.11.12", files);
      expect(patchOpenClawRoot(root).result).toBe("mismatch");
      for (const [name, text] of Object.entries(files)) expect(read(root, name)).toBe(text);
    }
  });

  it("leaves a version it was never verified on alone, and recognises a core that handles the collision itself", () => {
    const root = openclawRoot("2026.11.5", core());
    expect(patchOpenClawRoot(root).result).toBe("unverified");
    expect(read(root, WORKER_NAME)).toBe(WORKER_FILE_11_12);
    const fixed = openclawRoot("2026.12.9", { [WORKER_NAME]: `if(e.message.includes(\`${SEQ_COLLISION}\`))rehydrate()` });
    expect(patchOpenClawRoot(fixed).result).toBe("not-needed");
  });

  it("finds no core without an openclaw package.json", () => {
    expect(patchOpenClawRoot(openclawRoot(null, core())).result).toBe("no-core");
    expect(patchOpenClawRoot(openclawRoot("2026.11.12", core(), "something-else")).result).toBe("no-core");
  });
});

const SCRIPT = path.resolve("scripts/openclaw-transcript-seq-patch.mjs");

describe("the script as the installer runs it", () => {
  it("prints what it did and exits 0, also when there is nothing to do", () => {
    const root = openclawRoot("2026.11.12", core());
    const first = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
    expect(first.status).toBe(0);
    expect(first.stdout).toMatch(/Transcript seq patch \(openclaw 2026\.11\.12\): applied \[/);
    const again = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("already applied");
  });

  it("exits 1 on a mismatch, so the step can say the patch is missing", () => {
    const root = openclawRoot("2026.11.12", { [WORKER_NAME]: WORKER_FILE_11_12 });
    const run = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("NOT applied");
  });

  it("exits 2 without a root", () => {
    expect(spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" }).status).toBe(2);
  });
});

/** One shell function out of an installer, sliced so the test cannot drift from it. */
function shellFunction(source: string, name: string): string {
  const start = source.indexOf(`\n${name}() {`);
  if (start < 0) throw new Error(`Missing ${name}`);
  return source.slice(start + 1, source.indexOf("\n}", start) + 2);
}

describe("install.sh's openclaw_patch step runs it", () => {
  const source = readFileSync("install.sh", "utf8");

  function runStep(opts: { hermes?: boolean; scriptFails?: boolean; withScript?: boolean } = {}) {
    const project = mkdtempSync(path.join(tmpdir(), "clawbox-oc-seq-step-"));
    roots.push(project);
    if (opts.withScript !== false) {
      mkdirSync(path.join(project, "scripts"));
      writeFileSync(path.join(project, "scripts", "openclaw-transcript-seq-patch.mjs"), "");
    }
    const script = [
      `is_hermes_edition() { return ${opts.hermes ? 0 : 1}; }`,
      "openclaw_is_v2() { return 0; }",
      "openclaw_reasoning_stream_patch() { :; }",
      `as_clawbox() { echo "as_clawbox $*"; return ${opts.scriptFails ? 1 : 0}; }`,
      shellFunction(source, "openclaw_transcript_seq_patch"),
      shellFunction(source, "step_openclaw_patch"),
      "step_openclaw_patch; echo \"rc=$?\"",
    ].join("\n");
    return execFileSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, PROJECT_DIR: project, GATEWAY_DIST: "/opt/npm-global/lib/node_modules/openclaw/dist" },
    }).replaceAll(project, "<project>");
  }

  it("as the core's owner, against the core's package root, before the OpenClaw 2 early return", () => {
    const out = runStep();
    expect(out).toContain("as_clawbox node <project>/scripts/openclaw-transcript-seq-patch.mjs /opt/npm-global/lib/node_modules/openclaw\n");
    expect(out).toContain("not needed on OpenClaw 2");
    expect(out.trim().endsWith("rc=0")).toBe(true);
  });

  it("never fails the step, and says so, when the patch does not apply or is missing", () => {
    expect(runStep({ scriptFails: true })).toContain("WARNING: transcript seq patch not applied; ");
    const missing = runStep({ withScript: false });
    expect(missing).toContain("WARNING: transcript seq patch not applied: <project>/scripts/openclaw-transcript-seq-patch.mjs not found");
    expect(missing).not.toContain("as_clawbox node");
    expect(missing.trim().endsWith("rc=0")).toBe(true);
  });

  it("does nothing on a Hermes box", () => {
    expect(runStep({ hermes: true }).trim()).toBe("rc=0");
  });
});

describe("install-x64.sh's openclaw_patch step runs it", () => {
  const source = readFileSync("install-x64.sh", "utf8");

  function runStep(opts: { scriptFails?: boolean; withScript?: boolean } = {}) {
    const project = mkdtempSync(path.join(tmpdir(), "clawbox-oc-seq-x64-"));
    roots.push(project);
    if (opts.withScript !== false) {
      mkdirSync(path.join(project, "scripts"));
      writeFileSync(path.join(project, "scripts", "openclaw-transcript-seq-patch.mjs"), "");
    }
    return execFileSync("bash", ["-c", [
      "openclaw_is_v2() { return 0; }",
      `as_user_runtime() { case "$*" in *transcript-seq*) echo "as_user_runtime $*"; return ${opts.scriptFails ? 1 : 0};; esac; }`,
      shellFunction(source, "step_openclaw_patch"),
      "step_openclaw_patch; echo \"rc=$?\"",
    ].join("\n")], {
      encoding: "utf8",
      env: { ...process.env, PROJECT_DIR: project, OPENCLAW_BIN: "/bin/true", GATEWAY_DIST: "/opt/npm/lib/node_modules/openclaw/dist" },
    }).replaceAll(project, "<project>");
  }

  it("as the owner, before the OpenClaw 2 early return, and never fails on it", () => {
    for (const fails of [false, true]) {
      const out = runStep({ scriptFails: fails });
      expect(out).toContain("as_user_runtime node <project>/scripts/openclaw-transcript-seq-patch.mjs /opt/npm/lib/node_modules/openclaw\n");
      if (fails) expect(out).toContain("WARNING: transcript seq patch not applied; ");
      expect(out).toContain("not needed on OpenClaw 2");
      expect(out.trim().endsWith("rc=0")).toBe(true);
    }
  });

  it("warns, as install.sh does, and carries on when the script is not in the checkout", () => {
    const out = runStep({ withScript: false });
    expect(out).toContain("WARNING: transcript seq patch not applied: <project>/scripts/openclaw-transcript-seq-patch.mjs not found");
    expect(out).not.toContain("as_user_runtime node <project>/scripts/openclaw-transcript-seq-patch.mjs");
    expect(out.trim().endsWith("rc=0")).toBe(true);
  });
});
