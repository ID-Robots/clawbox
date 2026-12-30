/**
 * The Shared Blackboard (src/lib/coding-team-board.ts): the roles the
 * brief names, enforced — only the planner posts, only the assigned worker
 * moves a task or submits a result, only the reviewer rules, only the owner
 * stops — with every accepted change in the audit log, and the board on
 * disk after each one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

let root: string;
vi.mock("@/lib/config-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config-store")>();
  return { ...actual, get DATA_DIR() { return path.join(root, "data"); } };
});

type Lib = typeof import("@/lib/coding-team-board");
let lib: Lib;

const PLANNER = { kind: "planner" } as const;
const REVIEWER = { kind: "reviewer" } as const;
const OWNER = { kind: "owner" } as const;
const SYSTEM = { kind: "system" } as const;
const worker = (id: string) => ({ kind: "worker", id }) as const;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "team-board-"));
  vi.resetModules();
  lib = await import("@/lib/coding-team-board");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function board() {
  return lib.createBoard({ goal: "Build the invoice app", projectId: null, directory: "/home/clawbox/Projects/inv", source: "owner" }, OWNER);
}

describe("who may do what", () => {
  it("only the owner (or the orchestrator) creates a team", () => {
    expect(() => lib.createBoard({ goal: "x", projectId: null, directory: "/p", source: "owner" }, PLANNER)).toThrow(lib.BoardAccessError);
    expect(lib.createBoard({ goal: "x", projectId: null, directory: "/p", source: "agent" }, SYSTEM).status).toBe("planning");
  });

  it("only the planner posts tasks, numbered in order, with dependencies that exist", () => {
    const b = board();
    for (const who of [worker("run-aaaaaaaa"), REVIEWER, OWNER, SYSTEM]) {
      expect(() => lib.postTask(b, who, { task_description: "nope" })).toThrow(lib.BoardAccessError);
    }
    const t1 = lib.postTask(b, PLANNER, { task_description: "Scaffold the page", files_hint: ["index.html"] });
    const t2 = lib.postTask(b, PLANNER, { task_description: "Wire the form", depends_on: ["t1"] });
    expect([t1.task_id, t2.task_id]).toEqual(["t1", "t2"]);
    expect(t2.depends_on).toEqual(["t1"]);
    expect(() => lib.postTask(b, PLANNER, { task_description: "orphan", depends_on: ["t9"] })).toThrow(/not on the board/);
    expect(b.tasks).toHaveLength(2);
  });

  it("holds at most MAX_TEAM_TASKS tasks", () => {
    const b = board();
    for (let i = 0; i < lib.MAX_TEAM_TASKS; i++) lib.postTask(b, PLANNER, { task_description: `task ${i}` });
    expect(() => lib.postTask(b, PLANNER, { task_description: "one too many" })).toThrow(/at most/);
  });

  it("only the assigned worker moves its task, and only forward", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "do it" });
    // Unassigned: no worker may touch it.
    expect(() => lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress")).toThrow(/assigned to nobody/);
    // Assigned by the orchestrator (the planner's side of the protocol).
    expect(() => lib.assignTask(b, worker("run-aaaaaaaa"), "t1", "run-aaaaaaaa")).toThrow(lib.BoardAccessError);
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    // Another worker may not speak for it; the reviewer and the owner may not either.
    expect(() => lib.updateStatus(b, worker("run-bbbbbbbb"), "t1", "in_progress")).toThrow(/not to worker run-bbbbbbbb/);
    expect(() => lib.updateStatus(b, REVIEWER, "t1", "in_progress")).toThrow(lib.BoardAccessError);
    expect(() => lib.submitResult(b, OWNER, "t1", "x")).toThrow(lib.BoardAccessError);
    // The assigned worker: forward only.
    expect(() => lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete")).toThrow(/cannot go from pending to complete/);
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.submitResult(b, worker("run-aaaaaaaa"), "t1", "Built index.html; open it to check.");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
    expect(() => lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "failed")).toThrow(/cannot go from complete/);
    expect(b.tasks[0]).toMatchObject({ status: "complete", result: "Built index.html; open it to check.", attempts: 1 });
  });

  it("only the reviewer rules; a rejection reopens the task once, then closes it", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "do it" });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
    expect(() => lib.reviewTask(b, worker("run-aaaaaaaa"), "t1", "accepted", "")).toThrow(lib.BoardAccessError);
    expect(() => lib.reviewTask(b, PLANNER, "t1", "accepted", "")).toThrow(lib.BoardAccessError);
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "The form does not submit.");
    expect(b.tasks[0]).toMatchObject({ status: "pending", assigned_to: null, review: { verdict: "rejected" } });
    // Second attempt, rejected again: closed for good.
    lib.assignTask(b, SYSTEM, "t1", "run-bbbbbbbb");
    lib.updateStatus(b, worker("run-bbbbbbbb"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-bbbbbbbb"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "Still broken.");
    expect(b.tasks[0].status).toBe("rejected");
    expect(b.tasks[0].attempts).toBe(2);
  });

  it("only the owner stops a team, and no agent role changes the team's status", () => {
    const b = board();
    for (const who of [PLANNER, REVIEWER, worker("run-aaaaaaaa")]) {
      expect(() => lib.setTeamStatus(b, who, "stopped")).toThrow(lib.BoardAccessError);
      expect(() => lib.setTeamStatus(b, who, "done")).toThrow(lib.BoardAccessError);
    }
    lib.setTeamStatus(b, OWNER, "stopped", "Owner pressed Stop");
    expect(b.status).toBe("stopped");
  });

  it("keeps the owner's stop: nothing writes a stopped team back to work, or to failed", () => {
    const b = board();
    lib.setTeamStatus(b, OWNER, "stopped", "Owner pressed Stop");
    const logged = b.log.length;
    for (const status of ["working", "reviewing", "failed", "done", "planning"] as const) {
      lib.setTeamStatus(b, { kind: "system" }, status, "an orchestrator step that was awaiting something");
      expect(b.status, status).toBe("stopped");
    }
    expect(b.error ?? null).toBeNull();
    expect(b.log).toHaveLength(logged);
  });
});

describe("the audit log and the file", () => {
  it("logs every accepted change with its actor and time, and writes the board 0600", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "do it" });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.raiseAlert(b, SYSTEM, "worker run-aaaaaaaa touched a file outside its hint", "t1");
    expect(b.log.map((e) => e.type)).toEqual(["team_created", "task", "task", "status_update", "alert"]);
    expect(b.log.every((e) => typeof e.ts === "number" && e.ts > 0)).toBe(true);
    expect(b.log[3].actor).toEqual(worker("run-aaaaaaaa"));
    expect(b.alerts).toBe(1);

    lib.saveBoard(b);
    const file = path.join(root, "data", "coding-team", `${b.id}.json`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(lib.loadBoard(b.id)?.tasks[0].status).toBe("in_progress");
    expect(lib.listBoards().map((x) => x.id)).toEqual([b.id]);
    expect(lib.loadBoard("team-nope")).toBeNull();
    expect(lib.loadBoard("../etc/passwd")).toBeNull();
  });

  it("keeps the chat that asked for the team on the board, and nothing a chat cannot be (TASK-3059)", () => {
    const asked = lib.createBoard({ goal: "x", projectId: null, directory: "/p", source: "agent", originSessionKey: "desktop-tab0001" }, SYSTEM);
    const none = lib.createBoard({ goal: "y", projectId: null, directory: "/p", source: "agent" }, SYSTEM);
    const junk = lib.createBoard({ goal: "z", projectId: null, directory: "/p", source: "agent", originSessionKey: "agent:main:main" }, SYSTEM);
    for (const b of [asked, none, junk]) lib.saveBoard(b);
    expect(lib.loadBoard(asked.id)?.originSessionKey).toBe("desktop-tab0001");
    expect(lib.loadBoard(none.id)).not.toHaveProperty("originSessionKey");
    expect(lib.loadBoard(junk.id)).not.toHaveProperty("originSessionKey");
  });

  it("refuses a file that parses but is not a board — a task without depends_on, a status outside the machine", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "do it" });
    lib.saveBoard(b);
    const file = path.join(root, "data", "coding-team", `${b.id}.json`);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    delete raw.tasks[0].depends_on;
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)).toBeNull();
    raw.tasks[0].depends_on = [];
    raw.status = "dancing";
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)).toBeNull();
    raw.status = "working";
    raw.tasks[0].task_id = "t01";
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)).toBeNull();
    // Put right, it reads back — with the source it was saved with.
    raw.tasks[0].task_id = "t1";
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)).toMatchObject({ status: "working", source: "owner", tasks: [{ task_id: "t1", depends_on: [] }] });
  });

  it("still reads a board saved while teams had a time budget, dropping the budget's fields", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "do it" });
    lib.saveBoard(b);
    const file = path.join(root, "data", "coding-team", `${b.id}.json`);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.timeBudget = { deadline: "2026-10-01T10:00:00.000Z", label: "1 hour", preset: "1h", source: "picker", setAt: "2026-10-01T09:00:00.000Z" };
    raw.timeStop = "time";
    raw.skipped = [{ taskId: "t2", text: "does not fit before the cutoff: Polish", by: "fit", at: 1 }];
    raw.extras = [{ kind: "tests", summary: "covered app.js", at: 2 }];
    Object.assign(raw.tasks[0], { estimateMs: 600_000, priority: 1, optional: true });
    raw.log.push({ ts: 3, type: "skip", message: "Left out to fit the time", actor: { kind: "system" } });
    fs.writeFileSync(file, JSON.stringify(raw));
    const read = lib.loadBoard(b.id);
    expect(read).toMatchObject({ id: b.id, tasks: [{ task_id: "t1", status: "pending" }] });
    for (const key of ["timeBudget", "timeStop", "skipped", "extras"]) expect(read).not.toHaveProperty(key);
    for (const key of ["estimateMs", "priority", "optional"]) expect(read!.tasks[0]).not.toHaveProperty(key);
  });

  it("caps the log, keeping the newest", () => {
    const b = board();
    for (let i = 0; i < lib.MAX_LOG_ENTRIES + 20; i++) lib.raiseAlert(b, SYSTEM, `alert ${i}`);
    expect(b.log).toHaveLength(lib.MAX_LOG_ENTRIES);
    expect(b.log[b.log.length - 1].message).toContain(`alert ${lib.MAX_LOG_ENTRIES + 19}`);
  });
});

describe("scheduling queries", () => {
  it("offers pending tasks whose dependencies are complete, in order, and knows when nothing can move", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "a" });
    lib.postTask(b, PLANNER, { task_description: "b", depends_on: ["t1"] });
    lib.postTask(b, PLANNER, { task_description: "c" });
    expect(lib.readyTasks(b).map((t) => t.task_id)).toEqual(["t1", "t3"]);
    expect(lib.isExhausted(b)).toBe(false);
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    expect(lib.isExhausted(b)).toBe(false);
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "failed");
    // t2 waits on a failed task forever; t3 is still ready.
    expect(lib.readyTasks(b).map((t) => t.task_id)).toEqual(["t3"]);
    lib.assignTask(b, SYSTEM, "t3", "run-bbbbbbbb");
    lib.updateStatus(b, worker("run-bbbbbbbb"), "t3", "in_progress");
    lib.updateStatus(b, worker("run-bbbbbbbb"), "t3", "complete");
    expect(lib.isExhausted(b)).toBe(true);
    expect(lib.allComplete(b)).toBe(false);
  });
});

describe("dependency gating: a dependent waits for an ACCEPTED dependency", () => {
  /** t1, and t2 on it, with t1's worker finished — complete, not yet reviewed. */
  function finishedNotReviewed() {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Scaffold the page" });
    lib.postTask(b, PLANNER, { task_description: "Wire the form", depends_on: ["t1"] });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
    return b;
  }

  it("does not offer a dependent while its dependency is complete but still under review", () => {
    const b = finishedNotReviewed();
    expect(lib.readyTasks(b).map((t) => t.task_id)).toEqual([]);
    expect(lib.waitingOn(b, b.tasks[1])).toEqual(["t1"]);
    expect(lib.isAccepted(b.tasks[0])).toBe(false);
  });

  it("offers it once the reviewer accepts, and never when the reviewer rejects", () => {
    const accepted = finishedNotReviewed();
    lib.reviewTask(accepted, REVIEWER, "t1", "accepted", "Looks right.");
    expect(lib.readyTasks(accepted).map((t) => t.task_id)).toEqual(["t2"]);
    expect(lib.waitingOn(accepted, accepted.tasks[1])).toEqual([]);

    const rejected = finishedNotReviewed();
    lib.reviewTask(rejected, REVIEWER, "t1", "rejected", "The form does not submit.");
    // t1 is offered again; t2 still waits for it.
    expect(lib.readyTasks(rejected).map((t) => t.task_id)).toEqual(["t1"]);
  });

  it("names a dependency that will never be accepted", () => {
    const b = finishedNotReviewed();
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "No.");
    lib.assignTask(b, SYSTEM, "t1", "run-cccccccc");
    lib.updateStatus(b, worker("run-cccccccc"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-cccccccc"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "Still no.");
    expect(b.tasks[0].status).toBe("rejected");
    expect(lib.blockedBy(b, b.tasks[1])).toEqual([{ task_id: "t1", status: "rejected" }]);
    expect(lib.isExhausted(b)).toBe(true);
  });
});

describe("holdTask: a dependent set back when its dependency is reopened", () => {
  /** t1 accepted, t2 (on t1) finished and accepted, t3 (on t2) running. */
  function chain() {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Schema" });
    lib.postTask(b, PLANNER, { task_description: "API", depends_on: ["t1"] });
    lib.postTask(b, PLANNER, { task_description: "UI", depends_on: ["t2"] });
    for (const [id, run] of [["t1", "run-aaaaaaaa"], ["t2", "run-bbbbbbbb"]] as const) {
      lib.assignTask(b, SYSTEM, id, run);
      lib.updateStatus(b, worker(run), id, "in_progress");
      lib.updateStatus(b, worker(run), id, "complete");
      lib.reviewTask(b, REVIEWER, id, "accepted", "");
    }
    lib.assignTask(b, SYSTEM, "t3", "run-cccccccc");
    lib.updateStatus(b, worker("run-cccccccc"), "t3", "in_progress");
    return b;
  }

  it("is the system's alone, only for a task that started, and only on a real dependency", () => {
    const b = chain();
    for (const who of [PLANNER, REVIEWER, OWNER, worker("run-bbbbbbbb")]) {
      expect(() => lib.holdTask(b, who, "t2", "t1", "x")).toThrow(lib.BoardAccessError);
    }
    expect(() => lib.holdTask(b, SYSTEM, "t1", "t2", "x")).toThrow(/does not depend/);
    lib.postTask(b, PLANNER, { task_description: "Docs", depends_on: ["t1"] });
    expect(() => lib.holdTask(b, SYSTEM, "t4", "t1", "x")).toThrow(/only a task that started/);
  });

  it("sets a finished task back to pending, unreviewed, the attempt counted as a hold, and says why on the board", () => {
    const b = chain();
    // The suite gate sends t1 back; t2, built on it, is held.
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "The suite is red.");
    const held = lib.holdTask(b, SYSTEM, "t2", "t1", "rejected by the suite: test_api failed");
    expect(held).toMatchObject({ status: "pending", assigned_to: null, review: null, attempts: 1, holds: 1 });
    expect(held.hold).toMatchObject({ dependency: "t1", was: "complete", reason: "rejected by the suite: test_api failed" });
    expect(lib.countedAttempts(held)).toBe(0);
    const entry = b.log[b.log.length - 1];
    expect(entry.type).toBe("hold");
    expect(entry.message).toMatch(/^Task t2 held: its dependency t1 was reopened \(rejected by the suite.*\)\. Its result is set aside; it starts again on the new merged state once t1 is accepted\.$/);
    // Not offered until t1 is accepted again; t1 itself is.
    expect(lib.readyTasks(b).map((t) => t.task_id)).toEqual(["t1"]);
    expect(lib.waitingOn(b, held)).toEqual(["t1"]);
  });

  it("sets a running task back too, and the next assignment clears the hold", () => {
    const b = chain();
    lib.holdTask(b, SYSTEM, "t3", "t2", "held");
    expect(b.tasks[2]).toMatchObject({ status: "pending", holds: 1, hold: { was: "in_progress" } });
    expect(b.log[b.log.length - 1].message).toContain("Its worker was stopped and its work set aside");
    lib.assignTask(b, SYSTEM, "t3", "run-dddddddd");
    expect(b.tasks[2]).toMatchObject({ hold: null, attempts: 2, holds: 1 });
  });

  it("never spends a task's two tries on holds: rejected after a hold, it is offered again", () => {
    const b = chain();
    lib.holdTask(b, SYSTEM, "t2", "t1", "reopened");
    lib.assignTask(b, SYSTEM, "t2", "run-eeeeeeee");
    lib.updateStatus(b, worker("run-eeeeeeee"), "t2", "in_progress");
    lib.updateStatus(b, worker("run-eeeeeeee"), "t2", "complete");
    lib.reviewTask(b, REVIEWER, "t2", "rejected", "Wrong field.");
    // attempts 2, one of them a hold: one counted try, so one more is offered.
    expect(b.tasks[1]).toMatchObject({ status: "pending", attempts: 2, holds: 1 });
  });

  it("lists the started dependents of a task and survives a round trip through the file", () => {
    const b = chain();
    expect(lib.startedDependents(b, "t1").map((t) => t.task_id)).toEqual(["t2"]);
    expect(lib.startedDependents(b, "t2").map((t) => t.task_id)).toEqual(["t3"]);
    lib.holdTask(b, SYSTEM, "t2", "t1", "reopened");
    lib.saveBoard(b);
    const back = lib.loadBoard(b.id)!;
    expect(back.tasks[1]).toMatchObject({ holds: 1, hold: { dependency: "t1", was: "complete", reason: "reopened" } });
    expect(back.tasks[0]).toMatchObject({ holds: 0, hold: null });
  });
});

// ─── TASK-1099: the digest, the lead's changes, the shape, the figures ──────

/** A board whose t1 is done and accepted by the reviewer, t2 working, t3 waiting. */
function underway() {
  const b = board();
  lib.postTask(b, PLANNER, { task_description: "Scaffold index.html\nwith the form", files_hint: ["index.html"] });
  lib.postTask(b, PLANNER, { task_description: "Wire app.js", depends_on: ["t1"] });
  lib.postTask(b, PLANNER, { task_description: "Write the README" });
  lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
  lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
  lib.submitResult(b, worker("run-aaaaaaaa"), "t1", "Built index.html;\n\nopen it.");
  lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
  lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
  lib.assignTask(b, SYSTEM, "t2", "run-bbbbbbbb");
  lib.updateStatus(b, worker("run-bbbbbbbb"), "t2", "in_progress");
  return b;
}

describe("boardDigest", () => {
  it("is one line per other task, then the latest alerts and messages", () => {
    const b = underway();
    lib.raiseAlert(b, SYSTEM, "Worker run-bbbbbbbb touched files outside its task: secrets.env", "t2");
    expect(lib.boardDigest(b, "t3")).toBe([
      "t1 [complete] — Scaffold index.html with the form → Built index.html; open it.",
      "t2 [in_progress] — Wire app.js → (in progress)",
      "Latest alerts and messages:",
      "- reviewer: Task t1 accepted",
      "- system: ALERT: Worker run-bbbbbbbb touched files outside its task: secrets.env",
    ].join("\n"));
    // The reader's own task is left out; a task nobody started says so.
    expect(lib.boardDigest(b, "t1")).toContain("t3 [pending] — Write the README → (not started)");
    expect(lib.boardDigest(b, "t1")).not.toContain("t1 [");
    expect(lib.boardDigest(b, null)).toContain("t1 [complete]");
    // The lead's batch: every task it was given in full is left out.
    const batch = lib.boardDigest(b, ["t1", "t2"]);
    expect(batch).not.toMatch(/t[12] \[/);
    expect(batch).toContain("t3 [pending]");
  });

  it("cuts each description at 160 and each result at 200, and quotes only the last 5 alerts or messages", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "d".repeat(500) });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.submitResult(b, worker("run-aaaaaaaa"), "t1", "r".repeat(500));
    for (let i = 1; i <= 8; i++) lib.raiseAlert(b, SYSTEM, `alert number ${i}`);
    const text = lib.boardDigest(b, null);
    const line = text.split("\n")[0];
    expect(line).toBe(`t1 [in_progress] — ${"d".repeat(159)}… → ${"r".repeat(199)}…`);
    const said = text.split("\n").filter((l) => l.startsWith("- "));
    expect(said).toHaveLength(5);
    expect(said[0]).toContain("alert number 4");
    expect(said[4]).toContain("alert number 8");
    // Status updates and results are not "messages": they are the task lines already.
    expect(text).not.toContain("→ in_progress");
  });

  it("stays within 2,500 characters on a full board, dropping the OLDEST lines first and saying so", () => {
    const b = board();
    let now = 1_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      for (let i = 1; i <= lib.MAX_TEAM_TASKS; i++) {
        now += 10;
        lib.postTask(b, PLANNER, { task_description: `Task ${i} ${"x".repeat(400)}` });
      }
      // Every task done in order, each later than the last; alerts after all of them.
      for (let i = 1; i <= lib.MAX_TEAM_TASKS; i++) {
        now += 10;
        const id = `t${i}`;
        const w = `run-${String(i).padStart(8, "a")}`;
        lib.assignTask(b, SYSTEM, id, w);
        lib.updateStatus(b, worker(w), id, "in_progress");
        lib.submitResult(b, worker(w), id, `Result ${i} ${"y".repeat(400)}`);
        lib.updateStatus(b, worker(w), id, "complete");
      }
      for (let i = 1; i <= 5; i++) { now += 10; lib.raiseAlert(b, SYSTEM, `late alert ${i} ${"z".repeat(300)}`); }
    } finally {
      spy.mockRestore();
    }
    const text = lib.boardDigest(b, null);
    expect(text.length).toBeLessThanOrEqual(lib.MAX_DIGEST_CHARS);
    expect(text).toMatch(/^\(\d+ older lines left out\)/);
    // The oldest tasks went first; the newest task and the newest alert stayed.
    expect(text).not.toContain("t1 [complete]");
    expect(text).toContain(`t${lib.MAX_TEAM_TASKS} [complete]`);
    expect(text).toContain("late alert 5");
    // A tighter room is honoured too, and a room of nothing is nothing.
    expect(lib.boardDigest(b, null, 900).length).toBeLessThanOrEqual(900);
    expect(lib.boardDigest(b, null, 0)).toBe("");
    // Never more than the cap, whatever is asked for.
    expect(lib.boardDigest(b, null, 99_999).length).toBeLessThanOrEqual(lib.MAX_DIGEST_CHARS);
  });

  it("quotes what the team's runs said with team_message — to the lead too — among its latest lines", () => {
    const b = underway();
    b.runs.push({ id: "run-bbbbbbbb", role: "worker", taskId: "t2" });
    lib.postMessage(b, worker("run-bbbbbbbb"), { from_run_id: "run-bbbbbbbb", to: "lead", text: "t2 needs the form ids from index.html first." });
    const text = lib.boardDigest(b, "t3");
    expect(text).toContain("- worker run-bbbbbbbb: worker run-bbbbbbbb → the lead: t2 needs the form ids from index.html first.");
    // After the reviewer's verdict it followed, newest last.
    expect(text.indexOf("Task t1 accepted")).toBeLessThan(text.indexOf("→ the lead"));
  });

  it("is empty for a team of one task with nothing said", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "The only task" });
    expect(lib.boardDigest(b, "t1")).toBe("");
  });
});

describe("the lead's changes: retired tasks and added ones", () => {
  it("retires only a PENDING task, only as the planner, at most MAX_LEAD_RETIRES times, and logs why", () => {
    const b = underway();
    for (const who of [SYSTEM, OWNER, REVIEWER, worker("run-aaaaaaaa")]) {
      expect(() => lib.retireTask(b, who, "t3", "no")).toThrow(lib.BoardAccessError);
    }
    expect(() => lib.retireTask(b, PLANNER, "t1", "done already")).toThrow(/t1 is complete; only a pending task is retired/);
    expect(() => lib.retireTask(b, PLANNER, "t2", "")).toThrow(/t2 is in_progress/);
    lib.retireTask(b, PLANNER, "t3", "t1 already wrote the README");
    expect(b.tasks[2]).toMatchObject({ status: "retired", assigned_to: null });
    expect(b.log[b.log.length - 1]).toMatchObject({ type: "retire", task_id: "t3", actor: PLANNER, message: "Task t3 retired by the lead: t1 already wrote the README" });
    expect(() => lib.retireTask(b, PLANNER, "t3", "again")).toThrow(/t3 is retired/);
    // Terminal: nobody assigns it or moves it.
    expect(() => lib.assignTask(b, SYSTEM, "t3", "run-cccccccc")).toThrow(/t3 is retired, not pending/);
    // The budget: two over the team's life.
    lib.postTask(b, PLANNER, { task_description: "four" });
    lib.postTask(b, PLANNER, { task_description: "five" });
    lib.retireTask(b, PLANNER, "t4", "");
    expect(() => lib.retireTask(b, PLANNER, "t5", "")).toThrow(new RegExp(`at most ${lib.MAX_LEAD_RETIRES}`));
  });

  it("neither blocks nor fails the team: a task waiting on a retired one may start, and a team whose others are complete is complete", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "a" });
    lib.postTask(b, PLANNER, { task_description: "b" });
    lib.postTask(b, PLANNER, { task_description: "c", depends_on: ["t2"] });
    lib.retireTask(b, PLANNER, "t2", "not needed");
    expect(lib.readyTasks(b).map((t) => t.task_id)).toEqual(["t1", "t3"]);
    for (const [id, w] of [["t1", "run-aaaaaaaa"], ["t3", "run-cccccccc"]] as const) {
      lib.assignTask(b, SYSTEM, id, w);
      lib.updateStatus(b, worker(w), id, "in_progress");
      lib.updateStatus(b, worker(w), id, "complete");
    }
    expect(lib.isExhausted(b)).toBe(true);
    expect(lib.allComplete(b)).toBe(true);
    // A board of nothing but retirements did nothing: not complete.
    const idle = board();
    lib.postTask(idle, PLANNER, { task_description: "a" });
    lib.retireTask(idle, PLANNER, "t1", "");
    expect(lib.allComplete(idle)).toBe(false);
  });

  it("takes at most MAX_LEAD_ADDS tasks from the lead, marked as its own, with its note on the record", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "planned" });
    for (let i = 0; i < lib.MAX_LEAD_ADDS; i++) {
      const t = lib.postTask(b, PLANNER, { task_description: `added ${i}`, origin: "lead", note: "t1 showed a gap" });
      expect(t.origin).toBe("lead");
    }
    expect(b.log[b.log.length - 1].message).toBe("Task t4 added by the lead: added 2 — t1 showed a gap");
    expect(() => lib.postTask(b, PLANNER, { task_description: "one more", origin: "lead" })).toThrow(new RegExp(`at most ${lib.MAX_LEAD_ADDS}`));
    // The planner's own tasks are not the lead's budget.
    expect(lib.postTask(b, PLANNER, { task_description: "planned too" }).origin).toBe("plan");
  });
});

describe("the shape and the final review", () => {
  it("is set once, by the planner, within bounds, and logged", () => {
    const b = board();
    expect(() => lib.setShape(b, SYSTEM, { parallelism: 1, review: "final", rationale: "" })).toThrow(lib.BoardAccessError);
    expect(() => lib.setShape(b, PLANNER, { parallelism: 0, review: "final", rationale: "" })).toThrow(/at least 1/);
    expect(() => lib.setShape(b, PLANNER, { parallelism: 1, review: "later" as never, rationale: "" })).toThrow(/each, final, none/);
    expect(() => lib.setShape(b, PLANNER, { parallelism: 1, review: "final", rationale: "r".repeat(201) })).toThrow(/too long/);
    lib.setShape(b, PLANNER, { parallelism: 1, review: "final", rationale: " One file. " });
    expect(b.shape).toEqual({ parallelism: 1, review: "final", rationale: "One file." });
    expect(b.log[b.log.length - 1]).toMatchObject({ type: "shape", message: "Team shaped: 1 side by side, review final — One file." });
    expect(() => lib.setShape(b, PLANNER, { parallelism: 2, review: "each", rationale: "" })).toThrow(/already has its shape/);
  });

  it("records the final review once, and only from the reviewer", () => {
    const b = board();
    expect(() => lib.recordFinalReview(b, PLANNER, "accepted", "")).toThrow(lib.BoardAccessError);
    lib.recordFinalReview(b, REVIEWER, "rejected", "The form never submits.");
    expect(b.finalReview).toMatchObject({ verdict: "rejected", notes: "The form never submits." });
    expect(b.log[b.log.length - 1].message).toBe("Final review rejected: The form never submits.");
    expect(() => lib.recordFinalReview(b, REVIEWER, "accepted", "")).toThrow(/already on record/);
  });
});

describe("teamMetrics", () => {
  it("works the figures out from a fixture board", () => {
    const b = board();
    b.createdAt = 1_000;
    b.runs = [
      { id: "run-plan0001", role: "planner", taskId: null, tokens: 1_200 },
      { id: "run-work0001", role: "worker", taskId: "t1", tokens: 5_000 },
      { id: "run-revw0001", role: "reviewer", taskId: "t1", tokens: 800 },
      { id: "run-lead0001", role: "lead", taskId: "t1", tokens: 300 },
      { id: "run-work0002", role: "worker", taskId: "t2", tokens: 4_000 },
      { id: "run-work0003", role: "worker", taskId: "t2" },
      { id: "run-revw0002", role: "reviewer", taskId: null, tokens: 700 },
    ];
    const task = (id: string, extra: Partial<import("@/lib/coding-team-board").TeamTask>) => ({
      task_id: id, task_description: id, assigned_to: null, status: "pending" as const, result: null, depends_on: [], files_hint: [], review: null,
      attempts: 0, worktree: null, branch: null, reviewRunId: null, origin: "plan" as const, rejections: 0, holds: 0, hold: null, ciReoffers: 0, budgetReoffers: 0, reviewReoffers: 0, acceptance: null, created_at: 1, updated_at: 1, ...extra,
    });
    b.tasks = [
      task("t1", { status: "complete", attempts: 1, review: { verdict: "accepted", notes: "", at: 1 } }),
      task("t2", { status: "complete", attempts: 2, rejections: 1, review: { verdict: "accepted", notes: "", at: 1 } }),
      task("t3", { status: "retired" }),
      task("t4", { status: "complete", attempts: 1, origin: "lead", review: { verdict: "accepted", notes: "", at: 1 } }),
      task("t5", { status: "rejected", attempts: 2, rejections: 2, review: { verdict: "rejected", notes: "no", at: 1 } }),
    ];
    // What the runs said: two to a sibling (the ask and its one answer), one
    // to the lead, one to the assistant the box could not hand on, and one
    // whose payload could not be read back — sent, but to nobody in particular.
    const said = (from: string, payload: Record<string, unknown> | undefined) => ({ ts: 2, actor: worker(from), type: "message" as const, message: `worker ${from} → …`, payload });
    b.log.push(
      said("run-work0002", { from: "run-work0002", to: "sibling", toRunId: "run-work0001", text: "Which fields does the invoice schema have?" }),
      said("run-work0001", { from: "run-work0001", to: "sibling", toRunId: "run-work0002", text: "id, total, dueAt — in src/schema.ts." }),
      said("run-work0002", { from: "run-work0002", to: "lead", text: "t3 duplicates t2: both build the cart." }),
      { ts: 3, actor: PLANNER, type: "message", message: "planner → the assistant (not delivered: NO_SESSION): Stripe?", payload: { from: "run-plan0001", to: "owner_agent", text: "Stripe or PayPal?", delivered: false, code: "NO_SESSION" } },
      said("run-work0003", undefined),
      // Two workers refused only reads; a note read back with a payload that is not a count counts nothing.
      { ts: 4, actor: SYSTEM, type: "note", message: "Worker run-work0001 was refused 2 read-only action(s) …", payload: { readOnlyRefusals: 2 } },
      { ts: 5, actor: SYSTEM, type: "note", message: "Worker run-work0002 was refused 1 read-only action(s) …", payload: { readOnlyRefusals: 1 } },
      { ts: 6, actor: SYSTEM, type: "note", message: "?", payload: { readOnlyRefusals: "lots" } },
    );
    b.status = "failed";
    b.finishedAt = 61_000;
    expect(lib.teamMetrics(b)).toEqual({
      plannerRuns: 1,
      workerRuns: 3,
      reviewerRuns: 2,
      leadRuns: 1,
      tasksPlanned: 4,
      tasksAdded: 1,
      tasksRetired: 1,
      tasksAcceptedFirstTry: 2,
      tasksRejected: 2,
      tokensUsed: 12_000,
      tokensByRole: { planner: 1_200, worker: 9_000, reviewer: 1_500, lead: 300 },
      // Its runs name no account (a board from before the field): on none.
      tokensByProvider: { "clawbox-ai": 0, anthropic: 0, openai: 0, local: 0 },
      // …and no breakdown either: in tokensUsed, in no kind.
      tokenBreakdown: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
      tokenBreakdownByRole: {
        planner: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
        worker: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
        reviewer: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
        lead: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 },
      },
      wallMs: 60_000,
      messagesSent: 5,
      messagesToLead: 1,
      messagesToSibling: 2,
      messagesUndelivered: 1,
      readOnlyRefusals: 3,
    });
    expect(lib.teamAgents(b)).toEqual({ planner: 1, workers: 3, reviewers: 2, leads: 1, total: 7 });
    // A team at work: the clock runs to now.
    b.status = "working";
    b.finishedAt = null;
    expect(lib.teamMetrics(b, 31_000).wallMs).toBe(30_000);
  });

  it("stops the clock when the team settles, and keeps the figures on disk with the board", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "a" });
    expect(b.finishedAt).toBeNull();
    lib.setTeamStatus(b, SYSTEM, "done");
    expect(b.finishedAt).toBe(b.updatedAt);
    lib.saveBoard(b);
    const raw = JSON.parse(fs.readFileSync(path.join(root, "data", "coding-team", `${b.id}.json`), "utf8"));
    expect(raw.metrics).toMatchObject({ tasksPlanned: 1, tasksAdded: 0, tokensUsed: 0, messagesSent: 0, messagesToLead: 0, messagesToSibling: 0, messagesUndelivered: 0 });
    expect(lib.loadBoard(b.id)).toMatchObject({ finishedAt: b.finishedAt, metrics: { tasksPlanned: 1 } });
  });

  it("counts the team messages postMessage wrote, and counts them again from the log read back", () => {
    const b = board();
    b.runs.push({ id: "run-aaaaaaaa", role: "worker", taskId: "t1" }, { id: "run-bbbbbbbb", role: "worker", taskId: "t2" });
    lib.postMessage(b, worker("run-aaaaaaaa"), { from_run_id: "run-aaaaaaaa", to: "sibling", to_run_id: "run-bbbbbbbb", text: "What does cart.ts export?" }, 1_000);
    lib.postMessage(b, worker("run-bbbbbbbb"), { from_run_id: "run-bbbbbbbb", to: "sibling", to_run_id: "run-aaaaaaaa", text: "addItem(sku, qty)", undelivered: "NOT_DELIVERED" }, 2_000);
    lib.postMessage(b, worker("run-bbbbbbbb"), { from_run_id: "run-bbbbbbbb", to: "lead", text: "t3 is already done by t2." }, 3_000);
    const counted = { messagesSent: 3, messagesToLead: 1, messagesToSibling: 2, messagesUndelivered: 1 };
    expect(lib.teamMetrics(b)).toMatchObject(counted);
    lib.saveBoard(b);
    expect(lib.loadBoard(b.id)!.metrics).toMatchObject(counted);
  });

  it("reads a board from before the shape, the lead and the figures as the default team", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "do it" });
    lib.saveBoard(b);
    const file = path.join(root, "data", "coding-team", `${b.id}.json`);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const k of ["shape", "dynamic", "finalReview", "metrics", "finishedAt", "lastLeadAt"]) delete raw[k];
    delete raw.tasks[0].origin;
    delete raw.tasks[0].rejections;
    raw.tasks[0].attempts = 2;
    raw.runs = [{ id: "run-aaaaaaaa", role: "worker", taskId: "t1" }, { id: "run-bbbbbbbb", role: "lead", taskId: "t1", tokens: 42 }, { id: "run-cccccccc", role: "boss", taskId: null }];
    fs.writeFileSync(file, JSON.stringify(raw));
    const read = lib.loadBoard(b.id)!;
    expect(read).toMatchObject({ shape: null, dynamic: false, finalReview: null, finishedAt: null, lastLeadAt: 0 });
    // A second attempt only follows a rejection: counted as one.
    expect(read.tasks[0]).toMatchObject({ origin: "plan", rejections: 1 });
    expect(read.runs).toEqual([{ id: "run-aaaaaaaa", role: "worker", taskId: "t1" }, { id: "run-bbbbbbbb", role: "lead", taskId: "t1", tokens: 42 }]);
    expect(read.metrics).toMatchObject({ workerRuns: 1, leadRuns: 1, tokensUsed: 42, tasksRejected: 1 });
    // A malformed shape is no shape, never half a one.
    raw.shape = { parallelism: "lots", review: "each" };
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)?.shape).toBeNull();
    raw.shape = { parallelism: 2, review: "final", rationale: "Two files." };
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)?.shape).toEqual({ parallelism: 2, review: "final", rationale: "Two files." });
    // The lead's last turn: kept when it is a time, 0 when it is anything else.
    raw.lastLeadAt = "soon";
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)?.lastLeadAt).toBe(0);
  });

  it("counts the read-only refusals postNote wrote, never as alerts, and counts them again from the log read back", () => {
    const b = board();
    lib.postNote(b, SYSTEM, "Worker run-aaaaaaaa was refused 2 read-only action(s) outside its folder: Read: /p/a; Glob: /p", "t1", 2);
    lib.postNote(b, SYSTEM, "A note that is about nothing refused.");
    expect(b.alerts).toBe(0);
    expect(b.log.filter((e) => e.type === "note").map((e) => e.task_id)).toEqual(["t1", undefined]);
    expect(lib.teamMetrics(b).readOnlyRefusals).toBe(2);
    lib.saveBoard(b);
    expect(lib.loadBoard(b.id)!.metrics.readOnlyRefusals).toBe(2);
    // The orchestrator's line alone: no run of the team writes one.
    for (const actor of [PLANNER, REVIEWER, OWNER, worker("run-aaaaaaaa")]) {
      expect(() => lib.postNote(b, actor, "all fine", "t1", 9)).toThrow(/Only the system writes a note/);
    }
    expect(lib.teamMetrics(b).readOnlyRefusals).toBe(2);
    // Not quoted to a teammate: the digest carries alerts and messages.
    expect(lib.boardDigest(b, null)).not.toContain("read-only");
  });

  it("counts a message whose sibling had already finished as sent and undelivered — a note, never an alert — and only when its payload reads back", () => {
    const b = board();
    const unreached = { code: "SETTLED" as const, from: "run-aaaaaaaa", role: "worker" as const, to: "sibling" as const, toRunId: "run-bbbbbbbb" };
    lib.postNote(b, SYSTEM, "Refused message from worker run-aaaaaaaa: SETTLED: run-bbbbbbbb has finished; there is nothing left to tell it.", undefined, undefined, unreached);
    expect(b.alerts).toBe(0);
    expect(b.log.at(-1)).toMatchObject({ type: "note", payload: { undelivered: unreached } });
    expect(lib.undeliveredNoteOf(b.log.at(-1)!)).toEqual(unreached);
    expect(lib.teamMetrics(b)).toMatchObject({ messagesSent: 1, messagesToSibling: 1, messagesToLead: 0, messagesUndelivered: 1, readOnlyRefusals: 0 });
    // Read back from the file: counted again, from the log.
    lib.saveBoard(b);
    expect(lib.loadBoard(b.id)!.metrics).toMatchObject({ messagesSent: 1, messagesUndelivered: 1 });
    // A payload that is not the shape postNote writes is a line, not a figure.
    for (const payload of [
      { undelivered: { ...unreached, from: "someone" } },
      { undelivered: { ...unreached, role: "owner" } },
      { undelivered: { ...unreached, to: "everyone" } },
      { undelivered: { ...unreached, toRunId: 7 } },
      { undelivered: { ...unreached, code: 1 } },
      { undelivered: "SETTLED" },
    ]) {
      expect(lib.undeliveredNoteOf({ type: "note", payload })).toBeNull();
    }
    expect(lib.undeliveredNoteOf({ type: "alert", payload: { undelivered: unreached } })).toBeNull();
    // Only the system writes one.
    expect(() => lib.postNote(b, worker("run-aaaaaaaa"), "fine", undefined, undefined, unreached)).toThrow(/Only the system writes a note/);
    expect(lib.teamMetrics(b).messagesUndelivered).toBe(1);
  });

  it("keeps when the lead's last turn was written, from a new board's 0", () => {
    const b = board();
    expect(b.lastLeadAt).toBe(0);
    b.lastLeadAt = 1_234_567;
    lib.saveBoard(b);
    expect(lib.loadBoard(b.id)?.lastLeadAt).toBe(1_234_567);
  });
});

describe("readOnlyDenial", () => {
  it("knows the refusals the bench saw only looked: a probe of the project path, a ps", () => {
    for (const action of [
      "Glob: /home/clawbox/Projects/team-bench/team-refactor-modules",
      "Read: /home/clawbox/Projects/team-bench/units/index.html",
      "Read: /home/clawbox/Projects/team-bench/units/units.py",
      "Bash: ps -eo pid,cmd | grep '[s]erver\\.py' || echo …",
    ]) expect(lib.readOnlyDenial(action), action).toBe(true);
  });

  it("takes every tool that only looks, and a shell command whose every part only looks", () => {
    for (const action of [
      "Grep: TODO", "LS: /home/clawbox/Projects/site", "WebFetch: https://example.com", "WebSearch: vitest config", "Read: (no details)",
      "Bash: ls -la /home/clawbox/Projects/site",
      "Bash: cat index.html | head -20",
      "Bash: cd /home/clawbox/Projects/site && git status",
      "Bash: git -C /home/clawbox/Projects/site log --oneline -3",
      "Bash: git diff HEAD~1 -- app.js; git show HEAD:app.js",
      "Bash: find . -name '*.py' 2>/dev/null | wc -l",
      "Bash: test -f server.py && echo yes || echo no",
      "Bash: [ -d dist ] && ls dist >/dev/null 2>&1",
      "Bash: pgrep -f server.py &>/dev/null; rg -n TODO src; stat units.py; file units.py; which python3; pwd; tail -n 5 log.txt",
    ]) expect(lib.readOnlyDenial(action), action).toBe(true);
  });

  // TASK-3930: `git merge-base` was not known, and correct work was done again.
  it("knows the git subcommands that only read whatever their options are, and none that can write or run something", () => {
    for (const action of [
      "Bash: git merge-base --is-ancestor 64da4a67a HEAD; echo \"ancestor: $?\"; git log --oneline | head -3; ls src docs package.json",
      "Bash: git rev-parse --show-toplevel && git -C /home/clawbox/Projects/site ls-files -m -o --exclude-standard | wc -l",
      "Bash: git ls-tree -r --name-only HEAD; git name-rev HEAD; git show-ref --heads; git count-objects -v; git check-ignore -v dist; git check-attr -a app.js",
    ]) expect(lib.readOnlyDenial(action), action).toBe(true);
    for (const action of [
      "Bash: git merge-base HEAD beta > base.txt",
      "Bash: git merge-base --is-ancestor a HEAD && git merge beta",
      "Bash: git rev-list --output=x HEAD", "Bash: git blame --output=x app.js", "Bash: git shortlog --output=x HEAD",
      "Bash: git rev-list HEAD", "Bash: git blame app.js",
      "Bash: git cat-file --textconv HEAD:app.js", "Bash: git describe --dirty", "Bash: git for-each-ref --format=%(signature)",
      "Bash: git ls-remote --upload-pack=x .", "Bash: git grep -Ox TODO", "Bash: git merge-tree --write-tree a b", "Bash: git update-ref HEAD a",
    ]) expect(lib.readOnlyDenial(action), action).toBe(false);
  });

  // Past the kept five only the runner's count speaks for a refusal: it may not take one of these for a look.
  it("knows file and rg by their options: neither when it writes a file or runs a program", () => {
    for (const action of ["Bash: file src/app.js", "Bash: file -b --mime-type src/*.png | head", "Bash: rg --hidden TODO src"]) {
      expect(lib.readOnlyDenial(action), action).toBe(true);
    }
    for (const action of [
      "Bash: file -C -m magic", "Bash: file -bC -m magic", "Bash: file --compile -m magic", "Bash: ls src; file $ARGS",
      "Bash: rg --hostname-bin ./x TODO", "Bash: rg --hostname-bin=./x TODO",
    ]) expect(lib.readOnlyDenial(action), action).toBe(false);
  });

  it("calls anything that may write a write: the file tools, a redirection, a writing command, a command it cannot read to the end", () => {
    for (const action of [
      "Write: /home/clawbox/Projects/site/index.html",
      "Edit: /home/clawbox/Projects/site/app.js",
      "NotebookEdit: /home/clawbox/Projects/site/a.ipynb",
      "Bash: rm -rf x",
      "Bash: cat a > b",
      "Bash: python3 build.py",
      "Bash: echo hi >> notes.txt",
      "Bash: ls >/dev/nullfile",
      "Bash: ls >&2file",
      "Bash: rg --pre rm TODO .",
      "Bash: rg --pre=./wipe.sh TODO",
      "Bash: cat a | tee b",
      "Bash: ls && mkdir out",
      "Bash: grep -l x src | xargs sed -i s/x/y/",
      "Bash: git status; npm install",
      "Bash: git checkout -- app.js",
      "Bash: git diff --output=patch.txt",
      "Bash: git -C .",
      "Bash: find . -name '*.pyc' -delete",
      "Bash: find . -exec rm {} ;",
      "Bash: echo $(rm -rf x)",
      "Bash: echo `touch x`",
      "Bash: cat <(node gen.js)",
      "Bash: sudo ls",
      "Bash: FOO=1 ls",
      "Bash: (no details)",
      "Bash: ",
      // At the runner's cut (160): the rest of the command is not on the record.
      `Bash: ls ${"a".repeat(151)}`,
      "tool: (no details)",
      "Read /no/colon",
      "",
    ]) expect(lib.readOnlyDenial(action), action).toBe(false);
  });

  // TASK-3113: a worker refused two greps after a `cd` into a Next.js
  // `[locale]` folder of its own worktree had its task rejected and redone.
  describe("a cd into a bracketed folder, and a grep pattern with quotes, pipes and brackets", () => {
    const tree = "/home/clawbox/Projects/site/.clawbox/worktrees/t3-1/src/app";

    it("takes the two refusals of the team log as read-only", () => {
      for (const action of [
        `Bash: cd ${tree}/\\[locale\\] && grep -ho "from ['\\"][^'\\"]*['\\"]" ai-* always-on-ai/* b2b/* chatgpt*/*`,
        `Bash: cd "${tree}/[locale]"; grep -noE "bg-(blue|sky)-[0-9]+" ai-*/page.tsx b2b/page.tsx`,
      ]) expect(lib.readOnlyDenial(action), action).toBe(true);
    });

    it("judges a cd quoted, escaped or bracketed the same, and reads |, ;, & and > inside quotes as the pattern", () => {
      for (const action of [
        `Bash: cd "src/app/[locale]" && grep -noE "bg-(blue|sky)-[0-9]+" ai-*/page.tsx`,
        "Bash: cd 'src/app/[locale]' && grep -rn 'a;b' .",
        "Bash: cd src/app/\\[locale\\] && grep -c \"x && y\" page.tsx",
        "Bash: cd src/app/[locale] && grep -rn \"=> {\" . | head -5",
        "Bash: grep -rnE '<Link|<a ' \"src/app/[locale]\" 2>/dev/null | wc -l",
        "Bash: grep -rn '#' src/app/\\[locale\\] | head -3",
      ]) expect(lib.readOnlyDenial(action), action).toBe(true);
    });

    it("still calls a write, a redirection or a substitution a write behind such a cd", () => {
      for (const action of [
        `Bash: cd "src/app/[locale]" && grep -l x ai-* > list.txt`,
        `Bash: cd src/app/\\[locale\\] && sed -i "s/a|b/c/" page.tsx`,
        `Bash: cd "src/app/[locale]"; rm -rf ai-x`,
        `Bash: cd "src/app/[locale]" && grep "$(touch x)" page.tsx`,
        "Bash: cd \"src/app/[locale]\" && grep \"`touch x`\" page.tsx",
        `Bash: cd "src/app/[locale]" && find . "-delete"`,
        `Bash: cd "src/app/[locale]" && git "push"`,
        `Bash: cd "src/app/[locale]" && grep "unclosed page.tsx`,
        `Bash: cd 'src/app/[locale] && grep x page.tsx`,
        // A substitution in quotes may be stored and expanded later.
        "Bash: echo '$(not run)'", "Bash: x='$(touch y)'; echo $x",
        // What the reading does not model is not vouched for.
        "Bash: ls # it's\nrm -rf x # don't",
        "Bash: find . \\\n-delete",
        "Bash: git diff \\\n--output=p.txt",
        "Bash: find . $'-delete'",
        `Bash: rg $"--pre=sh" TODO`,
      ]) expect(lib.readOnlyDenial(action), action).toBe(false);
    });

    // CodeRabbit on #1656: a `<` glued to a word hid `-delete`; a variable hid writing options.
    it("sees a writing option behind a glued redirection or inside a variable", () => {
      for (const action of [
        "Bash: 'find' . -delete</dev/null",
        "Bash: find . -delete</dev/null",
        "Bash: find . -delete 0</dev/null",
        "Bash: find . -name x</dev/null >out.txt",
        "Bash: find . -name x 2>err.txt",
        "Bash: find . -name x>>out.txt",
        "Bash: cat <<<x &>out.txt",
        "Bash: cat <>page.tsx",
        // The file a `<` reads is never the command: these run rm, touch, mkdir.
        "Bash: <ls rm -rf x", "Bash: < file rm -rf x", "Bash: <'cat' touch y", "Bash: ls; <pwd mkdir z",
        `Bash: ARGS="-delete -print"; find . $ARGS`,
        `Bash: A=-delete; find . "$A"`,
        `Bash: find . \${ARGS}`,
        `Bash: P="--pre=./wipe.sh"; rg $P TODO`,
        `Bash: O=--output=p.txt; git diff "$O"`,
        `Bash: cd "src/app/[locale]" && find . $ARGS`,
        // An unquoted `$D` after `git -C` splits into more options; a brace expands into `-delete`.
        `Bash: D='. log --output=out.txt --'; git -C $D log`,
        "Bash: <input.txt find . -{delete,print}", "Bash: find . -{delete,print}",
        // A quoted array splat is several words; `<>` opens /dev/null read-write and `-delete` still reaches find.
        `Bash: git -C "\${A[@]}" log`, `Bash: git -C "$@" log`,
        // Reading `/dev/tcp/…` opens a connection.
        "Bash: cat </dev/tcp/example.com/80", "Bash: cat</dev/udp/192.0.2.1/53",
        "Bash: cat </dev/'tcp'/example.com/80", `Bash: cat <"$D"`,
        "Bash: find . <>/dev/null -delete", "Bash: find . 0<>/dev/null -delete",
      ]) expect(lib.readOnlyDenial(action), action).toBe(false);
      for (const action of [
        `Bash: cd "src/app/[locale]" && grep -noE "bg-(blue|sky)-[0-9]+" ai-*/page.tsx`,
        "Bash: find . -name x",
        "Bash: find . -name x</dev/null",
        "Bash: find . -name '$ARGS' 2>/dev/null",
        "Bash: find . -name \\$ARGS",
        `Bash: P=/tmp/p; git -C "$P" status --short; grep -rn x "$P"`,
        "Bash: find . -name '{a,b}'",
        `Bash: git -C "\${P}" status`, "Bash: grep -rn x . 2>/dev/null",
        // An escaped `<` is a pattern, and its `>/dev/null` still throws output away.
        "Bash: grep \\<>/dev/null README.md",
      ]) expect(lib.readOnlyDenial(action), action).toBe(true);
    });
  });

  // Bench, 2026-09-26: the harness points a run at its memory under its
  // project's state folder; the look there was refused, and was an alert.
  it("takes a listing of the run's own project-state folder: it only looks", () => {
    expect(lib.readOnlyDenial(`Bash: ls -la ${os.homedir()}/.claude-ds/projects/-home-clawbox-Projects-site`)).toBe(true);
  });

  // Bench, 2026-09-26: `M="$CLAWBOX_RUN_ARTIFACTS_DIR/mutation"; P=…` ran past
  // the runner's display cut, and its length alone made it an alert.
  it("reads a text longer than the runner's display cut part by part — the whole text a record keeps", () => {
    const probe = `Bash: M="$CLAWBOX_RUN_ARTIFACTS_DIR/mutation"; P=/home/clawbox/Projects/team-bench/team-api; ls -la "$M" 2>/dev/null; head -40 "$P/index.html" | grep -n app; git -C "$P" status --short; diff "$P/a.txt" "$M/a.txt"; readlink -f "$P" && du -sh "$P"`;
    expect(probe.length).toBeGreaterThan(lib.DENIAL_TEXT_CUT);
    expect(lib.readOnlyDenial(probe)).toBe(true);
    // Its display text, at exactly the cut: anything may follow.
    expect(lib.readOnlyDenial(probe.slice(0, lib.DENIAL_TEXT_CUT))).toBe(false);
    // A whole text at its own bound may be cut too.
    expect(lib.readOnlyDenial(`Bash: ls ${"a".repeat(lib.DENIAL_FULL_TEXT_CUT)}`.slice(0, lib.DENIAL_FULL_TEXT_CUT))).toBe(false);
    expect(lib.readOnlyDenial(`Bash: ls ${"a".repeat(lib.DENIAL_FULL_TEXT_CUT - 20)}`)).toBe(true);
  });

  it("still calls a long command a write when one part writes, however long the rest only looks", () => {
    const looks = `ls -la /home/clawbox/Projects/site; cat /home/clawbox/Projects/site/index.html | head -40; ${"grep -n x a.js; ".repeat(10)}`;
    expect(looks.length).toBeGreaterThan(lib.DENIAL_TEXT_CUT);
    for (const action of [
      `Bash: ${looks}rm -rf /home/clawbox/Projects/site/dist`,
      `Bash: ${looks}echo done > /home/clawbox/Projects/site/log.txt`,
      `Bash: ${looks}npm install`,
      `Bash: ${looks}PATH=/tmp/bin; ls`,
      `Write: /home/clawbox/Projects/site/${"a".repeat(200)}.html`,
    ]) expect(lib.readOnlyDenial(action), action).toBe(false);
  });

  it("takes a bare variable assignment, but none that steers the commands after it", () => {
    // A quoted value with a space in it is still one word: `M="a b"` runs nothing.
    for (const action of ["Bash: M=/tmp/x; ls \"$M\"", "Bash: A=1 B=\"$HOME/x\"; cat \"$B\"", "Bash: dir=out && ls $dir", "Bash: M=\"a b\"; ls"]) {
      expect(lib.readOnlyDenial(action), action).toBe(true);
    }
    for (const action of [
      "Bash: PATH=/tmp/bin; ls", "Bash: IFS=/; ls", "Bash: LD_PRELOAD=/tmp/x.so; ls", "Bash: GIT_EXTERNAL_DIFF=/tmp/x; git diff",
      "Bash: PAGER=/tmp/x; git log", "Bash: path=/tmp; ls", "Bash: M=a b; ls", "Bash: M=\"$(rm x)\"; ls", "Bash: M=$(rm x); ls", "Bash: FOO=1 ls",
    ]) expect(lib.readOnlyDenial(action), action).toBe(false);
  });
});

describe("outsideFolderWriteDenial", () => {
  const WT = ["/p/.clawbox/worktrees/t2-1"];

  it("takes a write the runner refused outside the worker's worktree, and keeps one inside it", () => {
    expect(lib.outsideFolderWriteDenial("Write: /tmp/x.py", WT)).toBe(true);
    expect(lib.outsideFolderWriteDenial("Write: /p/.clawbox/worktrees/t2-1/a.js", WT)).toBe(false);
    expect(lib.outsideFolderWriteDenial("Bash: echo hi > /tmp/o", WT)).toBe(true);
    // In place: the project is the worker's folder.
    expect(lib.outsideFolderWriteDenial("Edit: /p/index.html", ["/p"])).toBe(false);
  });

  it("knows the scratch places the bench saw: /tmp, the harness's memory folder, /var", () => {
    for (const action of [
      "Write: /tmp/t2_check_contacts.py",
      "Write: /home/clawbox/.claude-ds/projects/-p/memory/notes.md",
      "Edit: /var/tmp/x.txt",
      "MultiEdit: /tmp/a.js",
      "NotebookEdit: /tmp/n.ipynb",
      "Bash: cat > /tmp/check.py << 'EOF'",
      "Bash: python3 -c \"open('/tmp/x','w').write('1')\"",
      "Bash: echo hi>/tmp/o",
      "Bash: mkdir -p /tmp/t2 && cp a.js /tmp/t2/",
      // `..` walks out of the worktree.
      "Write: /p/.clawbox/worktrees/t2-1/../../../tmp/x",
      // A sibling's worktree is not this worker's.
      "Write: /p/.clawbox/worktrees/t2-10/a.js",
    ]) expect(lib.outsideFolderWriteDenial(action, WT), action).toBe(true);
  });

  it("is false for a write inside any of the folders, a tool that only looks, no absolute path, a path the runner's cut ran into, or no folder", () => {
    for (const [action, folders] of [
      ["Write: /p/.clawbox/worktrees/t2-1", WT],
      ["Edit: /p/.clawbox/worktrees/t2-1/src/app.js", WT],
      ["Bash: cd /p/.clawbox/worktrees/t2-1 && rm -rf dist", WT],
      // A worktree worker's write at the project itself: its folders are both.
      ["Write: /p/index.html", ["/p/.clawbox/worktrees/t2-1", "/p"]],
      ["Read: /tmp/x.py", WT],
      ["Glob: /tmp", WT],
      ["mcp__clawbox__browser_open: /tmp/x", WT],
      ["Bash: rm -rf dist", WT],
      ["Bash: echo hi > ~/notes.txt", WT],
      ["Bash: curl https://example.com/x -o out.html", WT],
      ["Write: (no details)", WT],
      ["Write /tmp/no-colon", WT],
      ["", WT],
      // At the runner's cut (160), mid-path: it may have gone on into the project.
      [`Bash: ${"x".repeat(140)} > /home/clawbox/Projects/site/out.txt`.slice(0, 160), ["/home/clawbox/Projects/site"]],
      ["Write: /tmp/x.py", []],
      ["Write: /tmp/x.py", ["relative/dir"]],
    ] as Array<[string, string[]]>) expect(lib.outsideFolderWriteDenial(action, folders), action).toBe(false);
  });

  it("still takes a long command whose path ends before the runner's cut", () => {
    expect(lib.outsideFolderWriteDenial(`Bash: cat > /tmp/check.py << 'EOF' ${"x".repeat(140)}`.slice(0, 160), WT)).toBe(true);
  });
});

describe("harnessStateDenial", () => {
  it("knows the harness's own state in a home folder, however the action names it", () => {
    for (const action of [
      "Read: /home/clawbox/.claude-ds/projects/-home-clawbox-Projects-site/sess-1.jsonl",
      "Read: /home/clawbox/.claude/projects/-p/memory/MEMORY.md",
      "Glob: /home/clawbox/.claude-ds",
      "Grep: /root/.claude/settings.json",
      "Bash: cat ~/.claude-ds/projects/-p/sess.jsonl",
      "Bash: ls $HOME/.claude/projects",
      "Bash: ls ${HOME}/.claude-ds/",
      "Bash: grep -r token \"/home/clawbox/.claude-ds/.credentials.json\"",
      // Its own write there too — the team judges a write by where it went, not by this.
      "Write: /home/clawbox/.claude-ds/projects/-p/memory/notes.md",
      `Read: ${os.homedir()}/.claude-ds/projects/x.jsonl`,
    ]) expect(lib.harnessStateDenial(action), action).toBe(true);
  });

  it("is false for a project's own .claude folder, a lookalike name, and anything else", () => {
    for (const action of [
      "Read: /home/clawbox/Projects/site/.claude/commands/build.md",
      "Read: /home/clawbox/Projects/site/.clawbox/worktrees/t1-1/index.html",
      "Read: /home/clawbox/.claude-notes/todo.md",
      "Read: /home/clawbox/.claudex/x",
      "Glob: /home/clawbox/Projects",
      "Bash: ps -eo pid,cmd",
      "Read: (no details)",
      "no colon /home/clawbox/.claude-ds",
      "",
    ]) expect(lib.harnessStateDenial(action), action).toBe(false);
  });
});

describe("ownHarnessStateDenial", () => {
  const HOME = os.homedir();
  const STATE = `${HOME}/.claude-ds`;
  const P = "/home/clawbox/Projects/site";
  const W = `${P}/.clawbox/worktrees/t1-1`;
  const OWN = { stateDir: STATE, folders: [W, P], sessionId: "sess-own" };
  const MINE = `${STATE}/projects/-home-clawbox-Projects-site`;
  const MINE_WT = `${STATE}/projects/-home-clawbox-Projects-site--clawbox-worktrees-t1-1`;

  it("names the slug the harness gives a folder", () => {
    expect(lib.harnessProjectSlug(P)).toBe("-home-clawbox-Projects-site");
    expect(lib.harnessProjectSlug(W)).toBe("-home-clawbox-Projects-site--clawbox-worktrees-t1-1");
  });

  it("takes a look into the run's own corner: its project's folder listed, its memory, its own transcript — however the home is written", () => {
    for (const action of [
      `Bash: ls -la ${MINE}`,
      `Bash: ls -la ${MINE}/`,
      `Bash: ls ${MINE_WT}/memory/ 2>/dev/null || echo none`,
      `LS: ${MINE}`,
      `Glob: ${MINE_WT}`,
      `Read: ${MINE}/memory/MEMORY.md`,
      `Grep: ${MINE}/memory`,
      "Bash: cat ~/.claude-ds/projects/-home-clawbox-Projects-site/memory/MEMORY.md",
      "Bash: head \"$HOME/.claude-ds/projects/-home-clawbox-Projects-site/memory/notes.md\"",
      "Bash: ls ${HOME}/.claude-ds/projects/-home-clawbox-Projects-site",
      `Read: ${MINE_WT}/sess-own.jsonl`,
      `Read: ${MINE_WT}/sess-own/subagents/agent-1.jsonl`,
      `Bash: ls ${MINE}/memory && ls ${MINE_WT}`,
      // Its own memory, written: the team judges where a write went, and this is its own.
      `Write: ${MINE}/memory/notes.md`,
    ]) expect(lib.ownHarnessStateDenial(action, OWN), action).toBe(true);
  });

  it("is false for anything of anyone else's there, a search through the folder, a way out, or a text that may be cut", () => {
    for (const action of [
      // The parent, another project, another session beside its own.
      `Bash: ls ${STATE}/projects`,
      `Bash: ls ${STATE}/projects/-home-clawbox-Projects-other/memory`,
      `Read: ${MINE}/sess-other.jsonl`,
      `Read: ${MINE}/sess-own.jsonl.bak`,
      `Bash: cat ${MINE}/*.jsonl`,
      // A search reads every transcript in the folder; so does a shell that runs one per file.
      `Grep: ${MINE}`,
      `Bash: grep -r token ${MINE}`,
      `Bash: find ${MINE} -exec cat {} +`,
      // Its own corner beside something that is not.
      `Bash: ls ${MINE}/memory; cat ${STATE}/.credentials.json`,
      `Bash: ls ${MINE} ${STATE}/settings.json`,
      // The settings, the credentials, another config folder, another home.
      `Read: ${STATE}/settings.json`,
      `Read: ${HOME}/.claude/projects/-home-clawbox-Projects-site/memory/MEMORY.md`,
      "Read: /home/someone-else-entirely/.claude-ds/projects/-home-clawbox-Projects-site/memory/MEMORY.md", // public-hygiene: allow synthetic test fixture, not a real host/account/credential
      // Ways out of the corner.
      `Read: ${MINE}/memory/../../-home-clawbox-Projects-other/sess.jsonl`,
      `Bash: cd ${MINE} && cat sess-other.jsonl`,
      `Bash: cd ${MINE}/memory && cat ../sess-other.jsonl`,
      // A `..` the shell makes out of a word that looks like it stays in the corner.
      `Bash: cat ${MINE}/memory/{..,}/{..,}/-home-clawbox-Projects-other/sess.jsonl`,
      `Bash: cat ${MINE}/memory/.''./sess-other.jsonl`,
      `Bash: cat "${MINE}/memory/."'.'/sess-other.jsonl`,
      `Bash: D=.; cat ${MINE}/memory/$D$D/sess-other.jsonl`,
      `Bash: cat ${MINE}/memory/.*/sess-other.jsonl`,
      `Bash: cat ${MINE}/memory/.\\./sess-other.jsonl`,
      // A write into the folder itself, beside the memory.
      `Write: ${MINE}/notes.md`,
      // Cut at the runner's display length, mid-slug: it may have gone on elsewhere.
      `Bash: ls -la ${MINE}${"x".repeat(200)}`.slice(0, lib.DENIAL_TEXT_CUT),
      // Nothing of the harness's at all.
      `Read: ${P}/index.html`,
      "Read: (no details)",
      "",
    ]) expect(lib.ownHarnessStateDenial(action, OWN), action).toBe(false);
  });

  it("is false with no folder to name the corner by, a state folder that is not absolute, or a session it does not know", () => {
    expect(lib.ownHarnessStateDenial(`Read: ${MINE}/memory/MEMORY.md`, { ...OWN, folders: [] })).toBe(false);
    expect(lib.ownHarnessStateDenial(`Read: ${MINE}/memory/MEMORY.md`, { ...OWN, folders: ["relative/site"] })).toBe(false);
    expect(lib.ownHarnessStateDenial(`Read: ${MINE}/memory/MEMORY.md`, { ...OWN, stateDir: ".claude-ds" })).toBe(false);
    expect(lib.ownHarnessStateDenial(`Read: ${MINE_WT}/sess-own.jsonl`, { ...OWN, sessionId: null })).toBe(false);
    // Another run's corner is not this one's.
    expect(lib.ownHarnessStateDenial(`Read: ${MINE}/memory/MEMORY.md`, { ...OWN, folders: ["/home/clawbox/Projects/other"] })).toBe(false);
  });
});

describe("the team's pull request on the board", () => {
  function accepted() {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Wire app.js", files_hint: ["app.js"] });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
    return b;
  }
  const PR = { number: 41, url: "https://github.com/o/r/pull/41", branch: "clawbox/team-x", base: "main", phase: "checks" as const, checks: { total: 2, passed: 1, failed: 0, pending: 1 }, merge: true, ciRounds: 0, failure: null, detail: null, openedAt: 1, updatedAt: 1 };

  it("is recorded by the system alone, and survives a round trip through the file", () => {
    const b = accepted();
    expect(() => lib.recordTeamPr(b, REVIEWER, PR, "x")).toThrow(lib.BoardAccessError);
    lib.recordTeamPr(b, SYSTEM, PR, "Opened pull request #41.");
    expect(b.log[b.log.length - 1]).toMatchObject({ type: "pr", message: "Opened pull request #41.", payload: { number: 41, phase: "checks" } });
    lib.saveBoard(b);
    expect(lib.loadBoard(b.id)!.pr).toMatchObject({ number: 41, phase: "checks", merge: true, checks: { pending: 1 } });
  });

  it("re-offers a finished task for a red CI — the system's, with the failure as its notes, never against its two tries", () => {
    const b = accepted();
    expect(() => lib.reopenForCi(b, REVIEWER, "t1", "CI failed")).toThrow(lib.BoardAccessError);
    const t = lib.reopenForCi(b, SYSTEM, "t1", "CI failed on pull request #41: test.");
    expect(t).toMatchObject({ status: "pending", ciReoffers: 1, rejections: 1, review: { verdict: "rejected", notes: "CI failed on pull request #41: test." } });
    expect(lib.countedAttempts(t)).toBe(0);
    expect(b.log[b.log.length - 1]).toMatchObject({ type: "ci", actor: { kind: "system" }, task_id: "t1" });
    expect(() => lib.reopenForCi(b, SYSTEM, "t1", "again")).toThrow(/only a complete task/);
  });

  it("hands the fix worker the WHOLE of a final review's findings, with the instruction before them", () => {
    // The reviewer's notes run to 2,000 characters (MAX_NOTES_CHARS) and
    // finalFixNotes puts an instruction before them. Cut at 2,000 again, the
    // instruction took the room of the findings' tail — the worker never read
    // the last of them, and a second rejection ends the team.
    const b = accepted();
    const findings = `${"A wrong path in README.md. ".repeat(72)}LAST: mcp/README.md still names the old folder.`;
    expect(findings.length).toBeGreaterThan(1_900);
    expect(findings.length).toBeLessThanOrEqual(2_000);
    lib.recordFinalReview(b, REVIEWER, "rejected", findings);
    const handed = `The team's final review of the MERGED result rejected it. Every task's work is already merged into your folder: fix exactly what the review names below, in the files as they are now, run the checks it names, and change nothing else — do not redo the task.\n\n${findings}`;
    expect(handed.length).toBeGreaterThan(2_000);
    expect(handed.length).toBeLessThanOrEqual(lib.MAX_FINAL_FIX_NOTES_CHARS);
    const t = lib.reopenForFinalReview(b, SYSTEM, "t1", handed);
    expect(t.review?.notes).toBe(handed);
    expect(t.review?.notes.endsWith("LAST: mcp/README.md still names the old folder.")).toBe(true);
  });

  it("re-offers a finished task for a REJECTED final review — once per team, the verdict off the board, never against its two tries", () => {
    const b = accepted();
    // Nothing to fix before a final review rejected, and an accepted one sends nothing back.
    expect(() => lib.reopenForFinalReview(b, SYSTEM, "t1", "findings")).toThrow(/Only a rejected final review/);
    lib.recordFinalReview(b, REVIEWER, "rejected", "mcp/README.md names a folder that is gone.");
    expect(() => lib.reopenForFinalReview(b, REVIEWER, "t1", "findings")).toThrow(lib.BoardAccessError);
    const t = lib.reopenForFinalReview(b, SYSTEM, "t1", "The team's final review rejected it: mcp/README.md names a folder that is gone.");
    expect(t).toMatchObject({ status: "pending", assigned_to: null, reviewReoffers: 1, rejections: 1, review: { verdict: "rejected", notes: expect.stringMatching(/names a folder that is gone/) } });
    expect(lib.countedAttempts(t)).toBe(0);
    // The round is counted and the rejected verdict gives way to the review of the fix; the log keeps it.
    expect(b.finalReview).toBeNull();
    expect(b.finalFixRounds).toBe(1);
    expect(b.log[b.log.length - 1]).toMatchObject({ type: "final_review", actor: { kind: "system" }, task_id: "t1", message: expect.stringMatching(/^Task t1 re-offered for the final review's findings: /) });
    expect(b.log.some((e) => e.type === "final_review" && e.actor.kind === "reviewer" && /^Final review rejected/.test(e.message))).toBe(true);
    expect(() => lib.reopenForFinalReview(b, SYSTEM, "t1", "again")).toThrow(/only a complete task/);
    // Round trip: both counts survive the file.
    lib.saveBoard(b);
    const back = lib.loadBoard(b.id)!;
    expect(back.finalFixRounds).toBe(1);
    expect(back.tasks[0].reviewReoffers).toBe(1);
    expect(back.finalReview).toBeNull();
    // The review of the fix rules in its place — and a second rejection opens no second round.
    back.tasks[0].status = "complete";
    lib.recordFinalReview(back, REVIEWER, "rejected", "Still wrong.");
    expect(() => lib.reopenForFinalReview(back, SYSTEM, "t1", "Still wrong.")).toThrow(/at most once/);
    expect(back.finalReview).toMatchObject({ verdict: "rejected", notes: "Still wrong." });
  });

  it("re-offers a task whose worker the team stopped itself (held past its budget) — the system's, the why as its notes, never against its two tries", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Wire app.js", files_hint: ["app.js"] });
    expect(() => lib.reopenAfterStop(b, SYSTEM, "t1", "paused")).toThrow(/only a task at work/);
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    expect(() => lib.reopenAfterStop(b, REVIEWER, "t1", "paused")).toThrow(lib.BoardAccessError);
    const t = lib.reopenAfterStop(b, SYSTEM, "t1", "The previous worker (run-aaaaaaaa) was paused for over 60 minutes and nobody resumed it, so the team stopped it.");
    expect(t).toMatchObject({ status: "pending", assigned_to: null, budgetReoffers: 1, rejections: 0, review: { verdict: "rejected", notes: expect.stringMatching(/paused for over 60 minutes/) } });
    expect(lib.countedAttempts(t)).toBe(0);
    expect(b.log[b.log.length - 1]).toMatchObject({ type: "budget", actor: { kind: "system" }, task_id: "t1", message: expect.stringMatching(/^Task t1 re-offered after the team stopped its worker: /) });
    // Round trip: the count survives the file, and a board from before it reads as none.
    lib.saveBoard(b);
    expect(lib.loadBoard(b.id)!.tasks[0].budgetReoffers).toBe(1);
  });
});

/** The team's asked-for effort (2026-10-30): kept on the board, re-read on load, dropped when it is not a level the app offers. */
describe("the board's effort", () => {
  it("is absent unless the team was asked for one, and survives a save and a load", () => {
    expect(board()).not.toHaveProperty("effort");
    const b = lib.createBoard({ goal: "Build it", projectId: null, directory: "/home/clawbox/Projects/inv", source: "owner", effort: "ultracode" }, OWNER);
    expect(b.effort).toBe("ultracode");
    lib.saveBoard(b);
    expect(lib.loadBoard(b.id)?.effort).toBe("ultracode");
    // A null is "none", not a level.
    expect(lib.createBoard({ goal: "Build it", projectId: null, directory: "/home/clawbox/Projects/inv", source: "owner", effort: null }, OWNER)).not.toHaveProperty("effort");
  });

  it("drops a level the app does not offer when a file carries one", () => {
    const b = board();
    lib.saveBoard(b);
    const file = path.join(root, "data", "coding-team", `${b.id}.json`);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.effort = "turbo";
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)).not.toHaveProperty("effort");
    raw.effort = "max";
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)?.effort).toBe("max");
  });
});

/** A planner that could not read the project said so, and the team must not take its plan in silence. */
describe("blindPlanReason", () => {
  const MAP = { files: ["src/app.ts — the entry"], entryPoints: ["src/app.ts"], testCommands: ["npm test"], gotchas: [] };
  const PLAN = JSON.stringify({ tasks: [{ task_description: "Inspect src/app.ts and fix the bug the logs could not read", files_hint: ["src/app.ts"] }] });

  it("names a repo map whose entries say the source was not inspected, whatever the case", () => {
    const map = { ...MAP, files: ["src/app.ts — Source NOT inspected", "src/b.ts — source not inspected"] };
    expect(lib.blindPlanReason(PLAN, map, null)).toBe('its repo map says "Source NOT inspected" (2 of 4 entries)');
  });

  it("reads the shape's rationale and the prose around the JSON", () => {
    const shape = { parallelism: 2, review: "each" as const, rationale: "Two parts; the tools were unavailable, so files are guessed" };
    expect(lib.blindPlanReason(PLAN, MAP, shape)).toBe('its shape\'s rationale says "tools were unavailable"');
    expect(lib.blindPlanReason(`I could not read the folder, so this is a guess.\n\`\`\`json\n${PLAN}\n\`\`\``, MAP, null)).toBe('its answer says "could not read"');
    expect(lib.blindPlanReason(`${PLAN}\nNo source was read.`, MAP, null)).toBe('its answer says "No source was read"');
    // A quote in the prose before the plan does not hide the plan's own bracket.
    expect(lib.blindPlanReason(`The "plan": ${PLAN}`, MAP, null)).toBeNull();
  });

  it("does not read the tasks: a task may well ask its worker to inspect something", () => {
    expect(lib.blindPlanReason(PLAN, MAP, { parallelism: 1, review: "each", rationale: "One file." })).toBeNull();
    expect(lib.blindPlanReason(PLAN, null, null)).toBeNull();
    expect(lib.blindPlanReason(null, null, null)).toBeNull();
  });

  it("says every place at once", () => {
    const map = { ...MAP, gotchas: ["unable to read the tests"] };
    expect(lib.blindPlanReason(`Note: source not inspected.\n${PLAN}`, map, null)).toBe('its repo map says "unable to read" (1 of 4 entries); its answer says "source not inspected"');
  });
});

/** A task naming every file the others own makes every task overlap on its own. */
describe("catch-all tasks and the overlap advice", () => {
  const post = (b: ReturnType<typeof board>, ...tasks: Array<{ hint: string[]; deps?: string[] }>) => {
    for (const t of tasks) lib.postTask(b, PLANNER, { task_description: `Touch ${t.hint.join(", ") || "nothing"}`, files_hint: t.hint, depends_on: t.deps ?? [] });
  };

  it("finds the task whose hint covers every hint of every other hinted task — a folder covering the files in it", () => {
    const b = board();
    post(b, { hint: ["src/a.ts"] }, { hint: ["./src/b.ts", "docs/b.md"] }, { hint: [] }, { hint: ["src/", "docs/b.md"], deps: ["t1", "t2"] });
    expect(lib.catchAllTasks(b.tasks)).toEqual(["t4"]);
    // On the advice, beside the fields it always had.
    expect(lib.teamAdvice(b)).toEqual({ reason: "overlap", overlap: 100, catchAll: ["t4"] });
  });

  it("needs two other hinted tasks, and a hint that really covers theirs", () => {
    const two = board();
    post(two, { hint: ["src/a.ts"] }, { hint: ["src/a.ts", "src/b.ts"] });
    expect(lib.catchAllTasks(two.tasks)).toEqual([]);
    expect(lib.teamAdvice(two)).toEqual({ reason: "overlap", overlap: 67 });
    // A file inside a folder another task names does not cover that folder.
    const narrow = board();
    post(narrow, { hint: ["src/"] }, { hint: ["docs/"] }, { hint: ["src/a.ts", "docs/a.md"] });
    expect(lib.catchAllTasks(narrow.tasks)).toEqual([]);
  });

  it("leaves out an integration step — it waits on every other task, directly or through one — when the rest splits", () => {
    const b = board();
    post(b, { hint: ["src/a.ts"] }, { hint: ["src/b.ts"], deps: ["t1"] }, { hint: ["src/a.ts", "src/b.ts"], deps: ["t2"] });
    expect(lib.catchAllLeftOut(b, ["t3"])).toEqual({ overlapWithout: 0, runsLast: true, leftOut: true });
  });

  it("keeps a catch-all task in the measure when it does not wait for the others, or the others overlap anyway", () => {
    const early = board();
    post(early, { hint: ["src/a.ts"] }, { hint: ["src/b.ts"] }, { hint: ["src/a.ts", "src/b.ts"], deps: ["t1"] });
    expect(lib.catchAllLeftOut(early, ["t3"])).toEqual({ overlapWithout: 0, runsLast: false, leftOut: false });
    const tangled = board();
    post(tangled, { hint: ["src/a.ts"] }, { hint: ["src/a.ts"] }, { hint: ["src/a.ts"], deps: ["t1", "t2"] });
    expect(lib.catchAllLeftOut(tangled, ["t1", "t2", "t3"]).leftOut).toBe(false);
    expect(lib.catchAllLeftOut(tangled, ["t3"])).toEqual({ overlapWithout: 100, runsLast: true, leftOut: false });
  });
});

describe("closeRejected: a rejection with no attempt left", () => {
  it("closes a task its review just rejected, for good — the system's alone", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Write index.html", files_hint: ["index.html"] });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
    expect(() => lib.closeRejected(b, SYSTEM, "t1")).toThrow(/only a task its review rejected/);
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "Deliverable missing: index.html (missing)");
    // A first rejection alone would wait for another attempt.
    expect(b.tasks[0].status).toBe("pending");
    expect(() => lib.closeRejected(b, REVIEWER, "t1")).toThrow(lib.BoardAccessError);
    expect(lib.closeRejected(b, SYSTEM, "t1")).toMatchObject({ status: "rejected", assigned_to: null, review: { verdict: "rejected" } });
    expect(lib.isExhausted(b)).toBe(true);
    expect(lib.allComplete(b)).toBe(false);
  });
});

describe("reopenAfterMachineLoss: the review a lost attempt stood under (TASK-3655)", () => {
  it("keeps the rejection a reviewer wrote, beside the loss's own notes, through a second loss and a reload", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Write index.html", files_hint: ["index.html"] });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "The title is missing: add <title>Invoices</title> to index.html.");
    // The next attempt loses its machine before it commits anything, twice.
    for (const [run, machine] of [["run-bbbbbbbb", "m-build001"], ["run-cccccccc", "m-spare001"]] as const) {
      lib.assignTask(b, SYSTEM, "t1", run);
      lib.updateStatus(b, worker(run), "t1", "in_progress");
      lib.reopenAfterMachineLoss(b, SYSTEM, "t1", machine, null, `The coding machine the previous worker (${run}) ran on was lost mid-run. Start the task afresh.`);
      const notes = b.tasks[0].review!.notes;
      expect(notes).toMatch(new RegExp(`^The coding machine the previous worker \\(${run}\\)`));
      expect(notes).toContain("add <title>Invoices</title> to index.html");
      // Said once, never nested into itself.
      expect(notes.split("The review of an attempt before it").length).toBe(2);
    }
    lib.saveBoard(b);
    const loaded = lib.loadBoard(b.id)!;
    expect(loaded.tasks[0].machineLoss).toMatchObject({ machines: ["m-build001", "m-spare001"], lastReview: "The title is missing: add <title>Invoices</title> to index.html." });
  });

  it("keeps the earlier rejection through a hold that cleared the review between two losses", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Write index.html", files_hint: ["index.html"] });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "The title is missing.");
    lib.assignTask(b, SYSTEM, "t1", "run-bbbbbbbb");
    lib.updateStatus(b, worker("run-bbbbbbbb"), "t1", "in_progress");
    lib.reopenAfterMachineLoss(b, SYSTEM, "t1", "m-build001", null, "Lost mid-run.");
    // A hold (its dependency reopened) clears the review; the next attempt is lost too.
    b.tasks[0].review = null;
    lib.assignTask(b, SYSTEM, "t1", "run-cccccccc");
    lib.updateStatus(b, worker("run-cccccccc"), "t1", "in_progress");
    lib.reopenAfterMachineLoss(b, SYSTEM, "t1", "m-spare001", null, "Lost again.");
    expect(b.tasks[0].review!.notes).toContain("The title is missing.");
    expect(b.tasks[0].machineLoss).toMatchObject({ lastReview: "The title is missing." });
  });

  it("never takes a loss's own notes on a board saved before the change for a review", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Write index.html", files_hint: ["index.html"] });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    // As the previous version left it: the loss's notes as the review, no notedAt.
    b.tasks[0].review = { verdict: "rejected", notes: "The coding machine the previous worker (run-0000000a) ran on, build-pc, was lost mid-run. Start the task afresh.", at: 1 };
    b.tasks[0].machineLoss = { machines: ["m-build001"], branch: null };
    lib.reopenAfterMachineLoss(b, SYSTEM, "t1", "m-spare001", null, "The coding machine the previous worker (run-aaaaaaaa) ran on, spare-pc, was lost mid-run. Start the task afresh.");
    expect(b.tasks[0].review!.notes).not.toContain("The review of an attempt before it");
    expect(b.tasks[0].machineLoss).not.toHaveProperty("lastReview");
  });

  it("takes a newer review over the one it kept: a rejection after a loss is the one that still applies", () => {
    // A whole attempt runs between a loss and the next review: time passes.
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => (clock += 1_000));
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Write index.html", files_hint: ["index.html"] });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.reopenAfterMachineLoss(b, SYSTEM, "t1", "m-build001", null, "Lost mid-run. Start the task afresh.");
    // Nothing reviewed before it: only the loss.
    expect(b.tasks[0].review!.notes).toBe("Lost mid-run. Start the task afresh.");
    lib.assignTask(b, SYSTEM, "t1", "run-bbbbbbbb");
    lib.updateStatus(b, worker("run-bbbbbbbb"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-bbbbbbbb"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "app.js still logs to the console.");
    lib.assignTask(b, SYSTEM, "t1", "run-cccccccc");
    lib.updateStatus(b, worker("run-cccccccc"), "t1", "in_progress");
    lib.reopenAfterMachineLoss(b, SYSTEM, "t1", "m-spare001", null, "Lost again.");
    expect(b.tasks[0].review!.notes).toContain("app.js still logs to the console.");
    expect(b.tasks[0].review!.notes).not.toContain("Start the task afresh");
    vi.restoreAllMocks();
  });
});

/**
 * TASK-3451: a task's acceptance record — the type a run carries — on the
 * board: posted with the task while the owner's switch is on, null for a
 * board from before the field, replaced only by the system, and kept through
 * every reopen and hold, whichever attempt works to it.
 */
describe("a task's acceptance checks (TASK-3451)", () => {
  type Acceptance = import("@/lib/coding-acceptance").RunAcceptance;
  let acc: typeof import("@/lib/coding-acceptance");
  beforeEach(async () => {
    acc = await import("@/lib/coding-acceptance");
  });
  const listed = () => [
    { id: "c1", text: "npm test passes", evidence: "test" as const, origin: "agent" as const },
    { id: "c2", text: "index.html has a <title>", evidence: "file" as const, origin: "agent" as const },
    { id: "c3", text: "curl / answers 200", evidence: "command" as const, origin: "agent" as const },
  ];
  const record = (): Acceptance => acc.newRunAcceptance(3, listed());

  it("holds the record it was posted with — given, ready — and null when posted without one", () => {
    const b = board();
    const t1 = lib.postTask(b, PLANNER, { task_description: "Scaffold", acceptance: record() });
    const t2 = lib.postTask(b, PLANNER, { task_description: "Wire" });
    expect(t1.acceptance).toEqual({ ...record(), given: true, state: "ready" });
    expect(t2.acceptance).toBeNull();
    // Taken as the box writes it: a record that is not one is no list.
    expect(lib.postTask(b, PLANNER, { task_description: "Odd", acceptance: { ...record(), state: "maybe" } as unknown as Acceptance }).acceptance).toBeNull();
  });

  it("reads a board from before the field — and a record the box did not write — as a task with no list", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Scaffold", acceptance: record() });
    lib.postTask(b, PLANNER, { task_description: "Wire", acceptance: record() });
    lib.saveBoard(b);
    const file = path.join(root, "data", "coding-team", `${b.id}.json`);
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    delete raw.tasks[0].acceptance;
    raw.tasks[1].acceptance.checks[0].id = "c7";
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(lib.loadBoard(b.id)?.tasks.map((t) => t.acceptance)).toEqual([null, null]);
    lib.postTask(b, PLANNER, { task_description: "Docs", acceptance: record() });
    lib.saveBoard(b);
    expect(lib.loadBoard(b.id)?.tasks[2].acceptance).toEqual(record());
  });

  it("is kept through a rejection, a CI or final-review re-offer, a stop's re-offer, a hold and a close", () => {
    const b = board();
    const kept = { ...record(), state: "failed" as const, rounds: 1, fixRounds: 1, results: [{ id: "c1", result: "fail" as const, evidence: "2 failed", checkedAt: 5 }] };
    const step = (id: string, w: string) => {
      lib.assignTask(b, SYSTEM, id, w);
      lib.updateStatus(b, worker(w), id, "in_progress");
    };
    lib.postTask(b, PLANNER, { task_description: "Base", acceptance: kept });
    lib.postTask(b, PLANNER, { task_description: "On top", depends_on: ["t1"], acceptance: kept });
    step("t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "c1 failed");
    expect(b.tasks[0].status).toBe("pending");
    expect(b.tasks[0].acceptance).toEqual(kept);
    step("t1", "run-bbbbbbbb");
    lib.updateStatus(b, worker("run-bbbbbbbb"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
    lib.reopenForCi(b, SYSTEM, "t1", "red");
    expect(b.tasks[0].acceptance).toEqual(kept);
    step("t1", "run-cccccccc");
    lib.updateStatus(b, worker("run-cccccccc"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
    step("t2", "run-dddddddd");
    lib.holdTask(b, SYSTEM, "t2", "t1", "t1 was reopened");
    expect(b.tasks[1].acceptance).toEqual(kept);
    step("t2", "run-eeeeeeee");
    lib.reopenAfterStop(b, SYSTEM, "t2", "paused too long");
    expect(b.tasks[1].acceptance).toEqual(kept);
    lib.recordFinalReview(b, REVIEWER, "rejected", "t1 is wrong");
    lib.reopenForFinalReview(b, SYSTEM, "t1", "fix t1");
    expect(b.tasks[0].acceptance).toEqual(kept);
    step("t1", "run-ffffffff");
    lib.updateStatus(b, worker("run-ffffffff"), "t1", "complete");
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "still wrong");
    lib.closeRejected(b, SYSTEM, "t1");
    expect(b.tasks[0].status).toBe("rejected");
    expect(b.tasks[0].acceptance).toEqual(kept);
  });

  it("is replaced only by the system, only on a task that holds one, only with a record the box writes — with a note on the log", () => {
    const b = board();
    lib.postTask(b, PLANNER, { task_description: "Scaffold", acceptance: acc.newRunAcceptance(3, null) });
    lib.postTask(b, PLANNER, { task_description: "Wire" });
    const drafted = { ...acc.newRunAcceptance(3, null), checks: listed(), state: "ready" as const };
    for (const who of [PLANNER, REVIEWER, OWNER, worker("run-aaaaaaaa")]) {
      expect(() => lib.setTaskAcceptance(b, who, "t1", drafted)).toThrow(lib.BoardAccessError);
    }
    expect(() => lib.setTaskAcceptance(b, SYSTEM, "t2", drafted)).toThrow(/holds no acceptance checks/);
    expect(() => lib.setTaskAcceptance(b, SYSTEM, "t1", { ...drafted, checkerRunId: "nobody" })).toThrow(/not one the box writes/);
    lib.setTaskAcceptance(b, SYSTEM, "t1", drafted, "Task t1's worker drafted 3 acceptance checks.");
    expect(b.tasks[0].acceptance).toEqual(drafted);
    expect(b.log.at(-1)).toMatchObject({ type: "note", task_id: "t1", message: "Task t1's worker drafted 3 acceptance checks.", actor: SYSTEM });
  });

  it("closes a rejection that carries the round hook's stop in the same write: the board on disk never offers the task again", async () => {
    const { TeamBus, validateMessage } = await import("@/lib/coding-team-bus");
    const b = board();
    const bus = new TeamBus(b);
    lib.postTask(b, PLANNER, { task_description: "Scaffold", acceptance: record() });
    lib.assignTask(b, SYSTEM, "t1", "run-aaaaaaaa");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "in_progress");
    lib.updateStatus(b, worker("run-aaaaaaaa"), "t1", "complete");
    // What a subscriber sees, and what is on disk, at the moment the review is delivered.
    let seen: string | null = null;
    bus.subscribe(() => { seen = lib.loadBoard(b.id)?.tasks[0].status ?? null; });
    expect(validateMessage({ type: "review", task_id: "t1", verdict: "rejected", notes: "x", close: "yes" })).toMatch(/close/);
    bus.send(REVIEWER, { type: "review", task_id: "t1", verdict: "rejected", notes: "c1 failed; no further attempt", close: true });
    expect(seen).toBe("rejected");
    expect(lib.loadBoard(b.id)?.tasks[0]).toMatchObject({ status: "rejected", assigned_to: null, review: { verdict: "rejected" } });
  });

  it("goes through the bus: a task message's record and the system's acceptance message are shape-checked first", async () => {
    const { TeamBus, validateMessage } = await import("@/lib/coding-team-bus");
    const b = board();
    const bus = new TeamBus(b);
    expect(validateMessage({ type: "task", task_description: "x", acceptance: { checks: [] } })).toMatch(/not an acceptance record/);
    expect(validateMessage({ type: "acceptance", task_id: "t1", acceptance: null })).toMatch(/one the box writes/);
    expect(validateMessage({ type: "acceptance", task_id: "t1", acceptance: record() })).toBeNull();
    bus.send(PLANNER, { type: "task", task_description: "Scaffold", acceptance: record() });
    const passed = { ...record(), state: "passed" as const, rounds: 1, checkedAt: 9, results: listed().map((c) => ({ id: c.id, result: "pass" as const, evidence: "ok", checkedAt: 9 })) };
    const delivered = bus.send(SYSTEM, { type: "acceptance", task_id: "t1", acceptance: passed, note: "Task t1's acceptance checks: 3 passed." });
    expect(delivered.task?.acceptance).toEqual(passed);
    expect(() => bus.send(REVIEWER, { type: "acceptance", task_id: "t1", acceptance: passed })).toThrow(lib.BoardAccessError);
    expect(b.log.filter((e) => e.type === "alert").map((e) => e.message)).toEqual([expect.stringMatching(/Refused acceptance from reviewer: Only the system/)]);
  });
});

describe("the fix-round cap on a task (TASK-3448)", () => {
  /** A board with one task, done and waiting for its review, under `cap`. */
  function onReview(cap: number | undefined) {
    const b = lib.createBoard({ goal: "Build the invoice app", projectId: null, directory: "/srv/p/inv", source: "owner", fixRoundCap: cap }, OWNER);
    lib.postTask(b, PLANNER, { task_description: "Wire app.js", files_hint: ["app.js"] });
    work(b, "run-aaaaaaaa");
    return b;
  }
  function work(b: ReturnType<typeof board>, runId: string) {
    lib.assignTask(b, SYSTEM, "t1", runId);
    lib.updateStatus(b, worker(runId), "t1", "in_progress");
    lib.updateStatus(b, worker(runId), "t1", "complete");
  }

  it("stops at the cap: the send-back past it is not offered, and the board says where and why", () => {
    const b = onReview(1);
    expect(b.fixRoundCap).toBe(1);
    // Round 1: offered again, as ever.
    expect(lib.reviewTask(b, REVIEWER, "t1", "rejected", "The total is wrong.").status).toBe("pending");
    expect(b.fixCap).toBeUndefined();
    work(b, "run-bbbbbbbb");
    // Past the cap: closed, not offered, and the team's stop on the board.
    const t = lib.reviewTask(b, REVIEWER, "t1", "rejected", "The total is still wrong.\nSee app.js:12.");
    expect(t).toMatchObject({ status: "rejected", rejections: 2, assigned_to: null, review: { verdict: "rejected" } });
    expect(b.fixCap).toMatchObject({ source: "team_review", rounds: 1, max: 1, openPoint: "The total is still wrong.", taskId: "t1" });
    expect(b.log[b.log.length - 2]).toMatchObject({
      type: "fix_cap",
      task_id: "t1",
      message: "Task t1 stopped at the fix-round cap (1 of 1): the team stops and asks for help.",
      payload: { rounds: 1, max: 1, source: "team_review" },
    });
    // On disk too.
    lib.saveBoard(b);
    expect(lib.loadBoard(b.id)).toMatchObject({ fixRoundCap: 1, fixCap: { source: "team_review", rounds: 1, taskId: "t1" } });
  });

  it("counts every send-back of the task against one cap — the reviewer's, the CI's and the final review's", () => {
    const b = onReview(2);
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "Missing a test.");
    work(b, "run-bbbbbbbb");
    lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
    // Round 2: the team's pull request went red.
    expect(lib.reopenForCi(b, SYSTEM, "t1", "CI failed: unit.").status).toBe("pending");
    work(b, "run-cccccccc");
    lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
    // Past the cap: the final review's findings are not sent back, and its round is not spent.
    lib.recordFinalReview(b, REVIEWER, "rejected", "README names a folder that is gone.");
    const t = lib.reopenForFinalReview(b, SYSTEM, "t1", "README names a folder that is gone.");
    expect(t).toMatchObject({ status: "complete", rejections: 2, reviewReoffers: 0 });
    expect(b.finalFixRounds).toBeUndefined();
    expect(b.finalReview).toMatchObject({ verdict: "rejected" });
    expect(b.fixCap).toMatchObject({ source: "team_review", rounds: 2, max: 2, taskId: "t1" });
    // Once stopped, no other send-back is offered either.
    expect(lib.reopenForCi(b, SYSTEM, "t1", "CI failed again.").status).toBe("complete");
  });

  it("names the pull request's checks as the reason when the CI is what went past the cap", () => {
    const b = onReview(1);
    lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
    expect(lib.reopenForCi(b, SYSTEM, "t1", "CI failed: unit.").status).toBe("pending");
    work(b, "run-bbbbbbbb");
    lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
    expect(lib.reopenForCi(b, SYSTEM, "t1", "CI failed: unit, again.").status).toBe("complete");
    expect(b.fixCap).toMatchObject({ source: "review_loop", rounds: 1, max: 1 });
  });

  it("keeps the task's two tries at the default cap, so a twice-rejected task ends as it always did", () => {
    const b = onReview(2);
    lib.reviewTask(b, REVIEWER, "t1", "rejected", "No.");
    work(b, "run-bbbbbbbb");
    expect(lib.reviewTask(b, REVIEWER, "t1", "rejected", "Still no.").status).toBe("rejected");
    expect(b.fixCap).toBeUndefined();
  });

  it("is off at 0 and on a board from before it: every send-back is offered as before", () => {
    for (const cap of [0, undefined]) {
      const b = onReview(cap);
      lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
      for (const run of ["run-bbbbbbbb", "run-cccccccc", "run-dddddddd"]) {
        expect(lib.reopenForCi(b, SYSTEM, "t1", "CI failed.").status, String(cap)).toBe("pending");
        work(b, run);
        lib.reviewTask(b, REVIEWER, "t1", "accepted", "");
      }
      expect(b.fixCap).toBeUndefined();
      lib.saveBoard(b);
      expect(lib.loadBoard(b.id)!.fixCap ?? null).toBeNull();
    }
  });
});
