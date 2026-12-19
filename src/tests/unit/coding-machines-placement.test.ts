/**
 * Placement of a coding team's runs (TASK-3655, src/lib/coding-machines-placement.ts):
 * the decision as a table — the task's pin over the team's override over the
 * owner's setting; `auto` takes a free healthy machine, SSH hosts before EC2,
 * no EC2 while the cloud budget is spent, one task per machine; a named
 * machine that cannot take the run is the box with a note, never a wait — and
 * the setting's and the override's words, and what an old board reads back as.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  applyRolePlacementPatch,
  DEFAULT_ROLE_PLACEMENT,
  isPlacement,
  namedMachines,
  parseMachinesOverride,
  PLACEMENT_NOTES,
  PLACEMENT_NOTE_WORDS,
  placedMachineFrom,
  placementOverrideFrom,
  placementWords,
  placeRun,
  rolePlacementFrom,
  wantedPlacement,
  type PlacementCandidate,
  type PlaceRunInput,
} from "@/lib/coding-machines-placement";
import { slimTeam, teamCard } from "@/lib/coding-agent-slim";

let root: string;
vi.mock("@/lib/config-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config-store")>();
  return { ...actual, get DATA_DIR() { return path.join(root, "data"); } };
});

const ssh = (id: string, name: string, over: Partial<PlacementCandidate> = {}): PlacementCandidate => ({ id, name, kind: "ssh", healthy: true, busy: false, ...over });
const ec2 = (id: string, name: string, over: Partial<PlacementCandidate> = {}): PlacementCandidate => ({ id, name, kind: "ec2", healthy: true, busy: false, ...over });

const PC = ssh("m-pc000001", "build-pc");
const LAPTOP = ssh("m-laptop01", "laptop");
const CLOUD = ec2("m-cloud001", "cloud");

const place = (over: Partial<PlaceRunInput>) => placeRun({ role: "worker", enabled: true, machines: [PC, LAPTOP, CLOUD], ...over });
const on = (m: PlacementCandidate) => ({ machine: { id: m.id, name: m.name }, note: null });
const box = (note: string | null = null) => ({ machine: null, note });

describe("placeRun", () => {
  it("is the box with no note when nothing asks for a machine — the default, local anywhere, or a setting it cannot read", () => {
    expect(place({})).toEqual(box());
    expect(place({ setting: DEFAULT_ROLE_PLACEMENT })).toEqual(box());
    expect(place({ setting: { worker: "local", reviewer: "auto" } })).toEqual(box());
    expect(place({ setting: { worker: "m-pc000001" } })).toEqual(box());
    expect(place({ setting: { worker: "Not A Name!" } })).toEqual(box());
  });

  it("is the box with no note while Remote machines are off, whatever the setting, the override or a pin asks", () => {
    expect(place({ enabled: false, setting: { worker: "auto" }, override: { worker: "build-pc" }, pin: "build-pc" })).toEqual(box());
    expect(place({ enabled: undefined as unknown as boolean, setting: { worker: "auto" } })).toEqual(box());
  });

  it("takes the task's pin over the team's override over the owner's setting, each role on its own half", () => {
    const setting = { worker: "laptop", reviewer: "cloud" };
    expect(place({ setting })).toEqual(on(LAPTOP));
    expect(place({ role: "reviewer", setting })).toEqual(on(CLOUD));
    expect(place({ setting, override: { worker: "build-pc" } })).toEqual(on(PC));
    // The override names only the worker: the reviewer keeps the owner's.
    expect(place({ role: "reviewer", setting, override: { worker: "build-pc" } })).toEqual(on(CLOUD));
    expect(place({ setting, override: { worker: "build-pc" }, pin: "cloud" })).toEqual(on(CLOUD));
    // A pin holds for the task's reviewer too, and `local` is a pin like any other.
    expect(place({ role: "reviewer", setting, pin: "laptop" })).toEqual(on(LAPTOP));
    expect(place({ setting, override: { worker: "build-pc" }, pin: "local" })).toEqual(box());
    expect(place({ setting, override: { worker: "local" } })).toEqual(box());
    // A pin that is no placement is no pin.
    expect(place({ setting, pin: "../etc" })).toEqual(on(LAPTOP));
    expect(wantedPlacement({ role: "worker", setting, override: null, pin: null })).toBe("laptop");
  });

  it("auto takes a free healthy machine, SSH hosts before EC2 whatever the order, in the store's order within a kind", () => {
    expect(place({ setting: { worker: "auto" }, machines: [CLOUD, LAPTOP, PC] })).toEqual(on(LAPTOP));
    expect(place({ setting: { worker: "auto" }, machines: [CLOUD, PC, LAPTOP] })).toEqual(on(PC));
    // Unhealthy, never tested, busy, or held by another start: passed over.
    const machines = [ssh("m-sick0001", "sick", { healthy: false }), ssh("m-new00001", "new", { healthy: null }), ssh("m-busy0001", "busy", { busy: true }), LAPTOP, CLOUD];
    expect(place({ setting: { worker: "auto" }, machines })).toEqual(on(LAPTOP));
    expect(place({ setting: { worker: "auto" }, machines, isFree: (id) => id !== LAPTOP.id })).toEqual(on(CLOUD));
  });

  it("gives ONE task per machine: two starts side by side take two machines, a third finds none", () => {
    const claimed = new Set<string>();
    const next = () => {
      const d = place({ setting: { worker: "auto" }, machines: [PC, CLOUD], isFree: (id) => !claimed.has(id) });
      if (d.machine) claimed.add(d.machine.id);
      return d;
    };
    expect(next()).toEqual(on(PC));
    expect(next()).toEqual(on(CLOUD));
    expect(next()).toEqual(box("no_free_machine"));
  });

  it("auto starts no EC2 while the cloud budget is spent — an SSH host still, else the box saying why", () => {
    expect(place({ setting: { worker: "auto" }, machines: [CLOUD, LAPTOP], capped: true })).toEqual(on(LAPTOP));
    expect(place({ setting: { worker: "auto" }, machines: [CLOUD], capped: true })).toEqual(box("budget_capped"));
    expect(place({ setting: { worker: "auto" }, machines: [CLOUD], capped: false })).toEqual(on(CLOUD));
    expect(place({ setting: { worker: "auto" }, machines: [ssh("m-sick0001", "sick", { healthy: false })] })).toEqual(box("no_free_machine"));
    expect(place({ setting: { worker: "auto" }, machines: [] })).toEqual(box("no_free_machine"));
  });

  it("puts a run whose named machine cannot take it on the box with the note: gone, over the budget, unhealthy, busy", () => {
    expect(place({ pin: "gpu-box" })).toEqual(box("machine_missing"));
    expect(place({ pin: "cloud", capped: true })).toEqual(box("budget_capped"));
    // An SSH host costs nothing: the cap is not about it.
    expect(place({ pin: "laptop", capped: true })).toEqual(on(LAPTOP));
    expect(place({ pin: "laptop", machines: [ssh("m-laptop01", "laptop", { healthy: false })] })).toEqual(box("machine_unhealthy"));
    expect(place({ pin: "laptop", machines: [ssh("m-laptop01", "laptop", { healthy: null })] })).toEqual(box("machine_unhealthy"));
    expect(place({ pin: "laptop", machines: [ssh("m-laptop01", "laptop", { busy: true })] })).toEqual(box("machine_busy"));
    expect(place({ pin: "laptop", isFree: () => false })).toEqual(box("machine_busy"));
  });

  it("names every note it may give, in words the status text uses", () => {
    expect([...PLACEMENT_NOTES]).toEqual(["no_free_machine", "machine_busy", "machine_unhealthy", "machine_missing", "budget_capped", "not_remote_capable", "machine_lost"]);
    for (const note of PLACEMENT_NOTES) expect(PLACEMENT_NOTE_WORDS[note]).toMatch(/\w/);
    expect(placementWords({ machine: "build-pc" })).toBe("on build-pc");
    expect(placementWords({ placementNote: "machine_busy" })).toBe("on this box: its machine was busy with another task");
    expect(placementWords({ placementNote: "made-up" })).toBeNull();
    expect(placementWords({})).toBeNull();
  });
});

describe("the words", () => {
  it("a placement is local, auto or a machine's name — never an id, never anything else", () => {
    for (const p of ["local", "auto", "build-pc", "pc2"]) expect(isPlacement(p), p).toBe(true);
    for (const p of ["", "LOCAL", "m-pc000001", "-pc", "a b", "../x", "x".repeat(40), 7, null, undefined, {}]) expect(isPlacement(p), String(p)).toBe(false);
  });

  it("reads a placed machine back only in its shapes", () => {
    expect(placedMachineFrom({ id: "m-pc000001", name: "build-pc" })).toEqual({ id: "m-pc000001", name: "build-pc" });
    for (const raw of [null, "build-pc", { id: "m-pc000001" }, { id: "pc", name: "build-pc" }, { id: "m-pc000001", name: "local" }, { id: "m-pc000001", name: "Build PC" }]) {
      expect(placedMachineFrom(raw), JSON.stringify(raw)).toBeNull();
    }
  });

  it("reads the stored setting half by half, the box for what it cannot read", () => {
    expect(rolePlacementFrom(undefined)).toEqual({ worker: "local", reviewer: "local" });
    expect(rolePlacementFrom({ worker: "auto", reviewer: "build-pc", planner: "auto" })).toEqual({ worker: "auto", reviewer: "build-pc" });
    expect(rolePlacementFrom({ worker: 7, reviewer: "m-pc000001" })).toEqual({ worker: "local", reviewer: "local" });
    expect(rolePlacementFrom(["auto"])).toEqual({ worker: "local", reviewer: "local" });
  });

  it("applies an edit of either half, refused whole on the planner, a role it does not know, a bad value or a machine the box has not got", () => {
    const current = { worker: "local", reviewer: "auto" };
    expect(applyRolePlacementPatch(current, { worker: " Build-PC " }, ["build-pc"])).toEqual({ ok: true, value: { worker: "build-pc", reviewer: "auto" } });
    expect(applyRolePlacementPatch(current, { reviewer: "local" }, [])).toEqual({ ok: true, value: { worker: "local", reviewer: "local" } });
    expect(applyRolePlacementPatch(current, {}, [])).toEqual({ ok: true, value: current });
    const refused = (patch: unknown, names: string[] | null, error: RegExp) => expect(applyRolePlacementPatch(current, patch, names)).toEqual({ ok: false, error: expect.stringMatching(error) });
    refused({ planner: "auto" }, [], /planner always runs on the box/);
    refused({ worker: "auto", tester: "auto" }, [], /"tester" has no placement/);
    refused({ worker: "m-pc000001" }, [], /not a placement/);
    refused({ worker: 3 }, [], /not a placement/);
    // Never String() on an object whose toString would throw: refused, not a crash.
    refused({ worker: { toString: null } }, [], /worker: an object is not a placement/);
    refused({ worker: "gpu-box" }, ["build-pc"], /"gpu-box" is not one of this box's machines \(build-pc\)/);
    refused({ worker: "gpu-box" }, [], /\(none yet\)/);
    refused("auto", [], /is an object/);
    // Without the list a name is only checked for its shape (the store is read by the caller).
    expect(applyRolePlacementPatch(current, { worker: "gpu-box" }, null)).toEqual({ ok: true, value: { worker: "gpu-box", reviewer: "auto" } });
  });

  it("parses a team's machines: one word for both roles, or worker=…,reviewer=…, in any case and spacing", () => {
    const ok = (raw: unknown, value: unknown) => expect(parseMachinesOverride(raw), JSON.stringify(raw)).toEqual({ ok: true, value });
    ok(undefined, null);
    ok(null, null);
    ok("  ", null);
    ok("local", { worker: "local", reviewer: "local" });
    ok("AUTO", { worker: "auto", reviewer: "auto" });
    ok("build-pc", { worker: "build-pc", reviewer: "build-pc" });
    ok("worker=build-pc", { worker: "build-pc" });
    ok(" Reviewer = Local , worker=auto ", { reviewer: "local", worker: "auto" });
    ok({ reviewer: "auto" }, { reviewer: "auto" });
    ok({}, null);
    const bad = (raw: unknown) => expect(parseMachinesOverride(raw), JSON.stringify(raw)).toEqual({ ok: false, error: expect.any(String) });
    for (const raw of ["local,auto", "worker=", "=auto", "worker=a b", "worker=auto,worker=local", "planner=auto", "tester=auto", "m-pc000001", "x".repeat(121), 7, true, ["local"], { planner: "auto" }]) bad(raw);
    expect(parseMachinesOverride("planner=auto")).toEqual({ ok: false, error: expect.stringMatching(/planner always runs on the box/) });
    expect(parseMachinesOverride("constructor=auto")).toEqual({ ok: false, error: expect.stringMatching(/"constructor" has no placement/) });
  });

  it("checks a team's named machines against the box's when it is given them", () => {
    expect(parseMachinesOverride("worker=build-pc,reviewer=auto", ["build-pc"])).toEqual({ ok: true, value: { worker: "build-pc", reviewer: "auto" } });
    expect(parseMachinesOverride("worker=gpu-box", ["build-pc"])).toEqual({ ok: false, error: expect.stringMatching(/"gpu-box" is not one of this box's machines/) });
    expect(namedMachines({ worker: "build-pc", reviewer: "build-pc" })).toEqual(["build-pc"]);
    expect(namedMachines({ worker: "local", reviewer: "auto" })).toEqual([]);
    expect(namedMachines(null)).toEqual([]);
  });

  it("keeps a board's override as its valid halves, or none", () => {
    expect(placementOverrideFrom({ worker: "auto", reviewer: "Bad Name" })).toEqual({ worker: "auto" });
    expect(placementOverrideFrom({ planner: "auto" })).toBeNull();
    expect(placementOverrideFrom("auto")).toBeNull();
  });
});

describe("the team's record of it", () => {
  type Board = typeof import("@/lib/coding-team-board");
  let lib: Board;
  const OWNER = { kind: "owner" } as const;
  const PLANNER = { kind: "planner" } as const;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "placement-board-"));
    vi.resetModules();
    lib = await import("@/lib/coding-team-board");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const file = (id: string) => path.join(lib.TEAM_DIR, `${id}.json`);

  it("reads an old board back unchanged: nothing about placement appears, and saving it again writes the same file", () => {
    const b = lib.createBoard({ goal: "Build it", projectId: null, directory: "/home/clawbox/Projects/site", source: "owner" }, OWNER);
    lib.postTask(b, PLANNER, { task_description: "Scaffold the page", files_hint: ["index.html"] });
    b.runs.push({ id: "run-aaaaaaaa", role: "worker", taskId: "t1", provider: "clawbox-ai", model: null, modelRole: "worker" });
    lib.saveBoard(b);
    const before = fs.readFileSync(file(b.id), "utf8");
    expect(before).not.toMatch(/placement|"machine"/);
    const read = lib.loadBoard(b.id)!;
    expect(read).not.toHaveProperty("placement");
    expect(read.tasks[0]).not.toHaveProperty("machine");
    expect(read.runs[0]).toEqual({ id: "run-aaaaaaaa", role: "worker", taskId: "t1", provider: "clawbox-ai", model: null, modelRole: "worker" });
    lib.saveBoard(read);
    // The same fields in the same order; only the team's running clock moved
    // (and `unlanded`, which a read has always written back as null).
    const fields = (text: string) => {
      const o = JSON.parse(text) as Record<string, unknown> & { metrics: { wallMs?: number } };
      delete o.metrics.wallMs;
      delete o.unlanded;
      return o;
    };
    const after = fs.readFileSync(file(b.id), "utf8");
    expect(Object.keys(fields(after))).toEqual(Object.keys(fields(before)));
    expect(fields(after)).toEqual(fields(before));
  });

  it("keeps the override, the pin and where each run went — and drops what this box could not have written", () => {
    const b = lib.createBoard({ goal: "Build it", projectId: null, directory: "/home/clawbox/Projects/site", source: "agent", placement: { worker: "build-pc" } }, { kind: "system" });
    expect(b.placement).toEqual({ worker: "build-pc" });
    const pinned = lib.postTask(b, PLANNER, { task_description: "Train the model", machine: "gpu-box" });
    const unpinned = lib.postTask(b, PLANNER, { task_description: "Write the docs", machine: "Not A Machine" });
    expect(pinned.machine).toBe("gpu-box");
    expect(unpinned).not.toHaveProperty("machine");
    expect(b.log.find((e) => e.task_id === "t1")?.payload).toMatchObject({ machine: "gpu-box" });
    b.runs.push({ id: "run-aaaaaaaa", role: "worker", taskId: "t1", machine: "gpu-box" }, { id: "run-bbbbbbbb", role: "reviewer", taskId: "t1", placementNote: "machine_busy" });
    lib.saveBoard(b);
    const read = lib.loadBoard(b.id)!;
    expect(read.placement).toEqual({ worker: "build-pc" });
    expect(read.tasks.map((t) => t.machine)).toEqual(["gpu-box", undefined]);
    expect(read.runs).toEqual([{ id: "run-aaaaaaaa", role: "worker", taskId: "t1", machine: "gpu-box" }, { id: "run-bbbbbbbb", role: "reviewer", taskId: "t1", placementNote: "machine_busy" }]);
    // A hand edit: only placements and known notes come back.
    const raw = JSON.parse(fs.readFileSync(file(b.id), "utf8"));
    raw.placement = { worker: "Nowhere!", reviewer: 7 };
    raw.tasks[1].machine = "../etc";
    raw.runs[0].machine = "auto";
    raw.runs[1].placementNote = "machine_on_fire";
    fs.writeFileSync(file(b.id), JSON.stringify(raw));
    const junk = lib.loadBoard(b.id)!;
    expect(junk).not.toHaveProperty("placement");
    expect(junk.tasks[1]).not.toHaveProperty("machine");
    expect(junk.runs[0]).not.toHaveProperty("machine");
    expect(junk.runs[1]).not.toHaveProperty("placementNote");
  });

  it("keeps where each run went in the slim board and on the card's agents", () => {
    const team = {
      id: "team-abcd1234", status: "done" as const, log: [],
      tasks: [{ task_id: "t1", task_description: "Train the model", result: "done", review: { verdict: "accepted" as const, notes: "ok" }, status: "complete", assigned_to: "run-aaaaaaaa", reviewRunId: "run-bbbbbbbb", machine: "gpu-box" }],
      runs: [
        { id: "run-aaaaaaaa", role: "worker" as const, taskId: "t1", machine: "gpu-box" },
        { id: "run-bbbbbbbb", role: "reviewer" as const, taskId: "t1", placementNote: "machine_busy" },
        { id: "run-cccccccc", role: "planner" as const, taskId: null },
      ],
    };
    const slim = slimTeam(team);
    expect(slim.runs).toEqual(team.runs);
    expect(slim.tasks[0].machine).toBe("gpu-box");
    const agents = teamCard(slim).agents;
    expect(agents.map((a) => [a.role, a.machine, a.placementNote])).toEqual([["worker", "gpu-box", undefined], ["reviewer", undefined, "machine_busy"], ["planner", undefined, undefined]]);
    expect(agents[2]).not.toHaveProperty("machine");
    expect(agents[2]).not.toHaveProperty("placementNote");
  });

  it("takes a pin on the bus only as text", async () => {
    // Imported here: the bus pulls in the board, which reads the data folder this file points elsewhere.
    const { validateMessage } = await import("@/lib/coding-team-bus");
    expect(validateMessage({ type: "task", task_description: "Train", machine: "gpu-box" })).toBeNull();
    expect(validateMessage({ type: "task", task_description: "Train" })).toBeNull();
    expect(validateMessage({ type: "task", task_description: "Train", machine: 7 })).toMatch(/machine must be text/);
  });
});
