/**
 * The name of a run's or a team's shape (src/lib/coding-agent-shape.ts), from
 * records the way GET coding-agent/runs and /team answer them: all eleven of
 * them, the planner's own reason, and the records too old to say. Every record
 * named here is drawn too: a name under a chart that fails is no name.
 */
import { describe, expect, it } from "vitest";
import { GEOMETRY_MARK, GEOMETRY_NAMED, layoutGraph, runGraph, teamGraph } from "@/lib/coding-agent-graph";
import { SHAPE_IDS, shapeNameKey, shapeOf, type AgentShape, type ShapeId, type ShapeRun, type ShapeTeam } from "@/lib/coding-agent-shape";
import { translations } from "@/lib/translations";

type Team = ShapeTeam & Parameters<typeof teamGraph>[0];
type Task = Team["tasks"][number];
type Source = { kind: "team"; team: Team } | { kind: "run"; run: ShapeRun; runs?: ShapeRun[] };

const run = (over: Partial<ShapeRun> = {}): ShapeRun => ({
  id: "run-main0001", status: "completed", startedAt: 1_000, team: null, reviewOf: null, acceptanceOf: null, reviewLoopOf: null, ciFixOf: null,
  acceptance: null, review: null, activeSubagents: [], subagents: [], subagentsByType: {}, reviewPass: false, readOnly: false, ...over,
});
const after = (id: string, over: Partial<ShapeRun>): ShapeRun => run({ id, startedAt: 2_000, ...over });
const task = (task_id: string, over: Partial<Task> = {}): Task => ({ task_id, status: "pending", assigned_to: null, depends_on: [], review: null, reviewRunId: null, attempts: 0, ...over });
const team = (over: Partial<Team> = {}): Team => ({
  id: "team-main001", status: "working", plannerRunId: "run-plan0001", branch: "team/main", singleRun: false,
  runs: [{ id: "run-plan0001", role: "planner", taskId: null }], tasks: [task("t1"), task("t2"), task("t3")], shape: null, finalReview: null, ...over,
});
const shaped = (parallelism: number, review: "each" | "final" | "none", rationale = "", over: Partial<Team> = {}) => ({ kind: "team", team: team({ shape: { parallelism, review, rationale }, ...over }) }) as const;

/** Draws the record as the app does, large and small: every agent has a place of its own. */
function draw(source: Source) {
  const graph = source.kind === "team" ? teamGraph(source.team, undefined, { planned: true }) : runGraph(source.run, { planned: true, perRow: Infinity, runs: source.runs });
  for (const layout of [layoutGraph(graph, GEOMETRY_NAMED, 320), layoutGraph(graph, GEOMETRY_MARK, 130)]) {
    expect(Object.keys(layout.nodes)).toHaveLength(graph.nodes.length);
    expect(new Set(Object.values(layout.nodes).map((p) => `${p.x},${p.y}`)).size).toBe(graph.nodes.length);
    expect(layout.edges.every((e) => e.d && !/NaN|undefined/.test(e.d))).toBe(true);
    expect(Number.isFinite(layout.width) && Number.isFinite(layout.height)).toBe(true);
  }
  return graph;
}
const en = (key: string) => translations.en[key];
const says = (s: AgentShape) => s.said ?? en(s.why)?.replace("{n}", String(s.n));

/** One record of each, in the order of the list the owner approved. */
const RECORDS: [ShapeId, Source, string][] = [
  ["one", { kind: "run", run: run() }, "One agent"],
  ["helpers", { kind: "run", run: run({ subagents: [{ type: "explorer", description: "Map the folder", startedAt: 1_100, endedAt: 1_200 }] }) }, "One agent with helpers"],
  ["checker", { kind: "run", run: run({ acceptance: { state: "passed", rounds: 1, fixRounds: 0, checkerRunId: "run-chck0001" } }), runs: [after("run-chck0001", { acceptanceOf: "run-main0001" })] }, "One agent, then a checker"],
  ["reviewer", { kind: "run", run: run(), runs: [after("run-look0001", { reviewOf: "run-main0001" })] }, "One agent, then a reviewer"],
  ["prRounds", { kind: "run", run: run({ review: { round: 1 } }), runs: [after("run-fixr0001", { reviewLoopOf: "run-main0001", reviewRound: 1 })] }, "Pull-request fix rounds"],
  ["teamAsOne", { kind: "team", team: team({ singleRun: true, tasks: [task("t1", { status: "in_progress", assigned_to: "run-work0001" })] }) }, "Team asked for, ran as one agent"],
  ["sideEach", shaped(3, "each"), "Side by side, a reviewer per task"],
  ["lineEach", shaped(1, "each"), "One after another, a reviewer per task"],
  ["sideFinal", shaped(2, "final"), "Side by side, one final check"],
  ["lineFinal", shaped(1, "final"), "One after another, one final check"],
  ["unreviewed", shaped(2, "none"), "No reviewer"],
];

describe("shapeOf — the eleven shapes, from a record", () => {
  it("has a record of every one of them", () => {
    expect(RECORDS.map(([id]) => id)).toEqual([...SHAPE_IDS]);
    expect(SHAPE_IDS).toHaveLength(11);
  });

  it.each(RECORDS)("names %s, says why in one sentence, and draws it", (id, source, name) => {
    const shape = shapeOf(source);
    expect(shape.id).toBe(id);
    expect(en(shapeNameKey(id))).toBe(name);
    expect(says(shape)).toMatch(/^[A-Z].+\.$/);
    draw(source);
  });

  it("has every name and sentence in Bulgarian too", () => {
    for (const id of SHAPE_IDS) for (const key of [shapeNameKey(id), `codingAgent.shapeWhy.${id}`]) {
      expect(en(key), key).toBeTruthy();
      expect(translations.bg[key], key).toMatch(/[а-я]/);
    }
  });
});

describe("shapeOf — a team", () => {
  it("uses the planner's own reason when it gave one", () => {
    expect(shapeOf(shaped(2, "final", " Two separate pages, one look at the end. "))).toMatchObject({ id: "sideFinal", said: "Two separate pages, one look at the end." });
    expect(shapeOf(shaped(2, "final", "   ")).said).toBeNull();
    expect(shapeOf({ kind: "team", team: team({ singleRun: true, tasks: [task("t1")], shape: { parallelism: 1, review: "each", rationale: "A single small change." } }) })).toMatchObject({ id: "teamAsOne", said: "A single small change." });
  });

  it("says so when a plan of several parts was folded into one run, and draws the one agent", () => {
    const folded = { kind: "team", team: team({ singleRun: true, shape: { parallelism: 3, review: "each", rationale: "Three areas at once." }, runs: [{ id: "run-plan0001", role: "planner", taskId: null }, { id: "run-work0001", role: "worker", taskId: "t1" }], tasks: [task("t1", { status: "in_progress", assigned_to: "run-work0001" }), task("t2"), task("t3")] }) } as const;
    const shape = shapeOf(folded);
    expect(shape.id).toBe("teamAsOne");
    expect(says(shape)).toBe("Planned as 3 parts, done by one agent: they touched the same files.");
    const graph = draw(folded);
    expect(graph.nodes.map((n) => [n.role, n.placeholder])).toEqual([["planner", false], ["worker", false]]);
    expect(graph.lanes.map((l) => l.label)).toEqual(["t1–t3"]);
  });

  it("without a shape on the board tells side by side from one after another by what waits for what", () => {
    expect(shapeOf({ kind: "team", team: team() }).id).toBe("sideEach");
    const chain = [task("t1"), task("t2", { depends_on: ["t1"] }), task("t3", { depends_on: ["t2"] })];
    expect(shapeOf({ kind: "team", team: team({ tasks: chain }) }).id).toBe("lineEach");
    // In the project's own folder they take turns.
    expect(shapeOf({ kind: "team", team: team({ branch: null }) }).id).toBe("lineEach");
  });

  it("is one after another where the runner has one place only, whatever the plan asked for", () => {
    // coding-team.ts: without a branch of its own a team works in the project's folder, one at a time.
    const side = "Three separate pages, all at once.";
    for (const [review, id] of [["each", "lineEach"], ["final", "lineFinal"]] as const) {
      const shape = shapeOf(shaped(3, review, side, { branch: null }));
      expect(shape).toMatchObject({ id, said: null });
      expect(says(shape)).toMatch(/^Each part waits for the one before\./);
    }
    expect(shapeOf(shaped(1, "each", "One small step at a time.", { branch: null }))).toMatchObject({ id: "lineEach", said: "One small step at a time." });
    // Planned a moment ago: a folder project's team is about to get its branch, a code project's never does.
    expect(shapeOf(shaped(3, "each", side, { branch: null, status: "planning" }))).toMatchObject({ id: "sideEach", said: side });
    expect(shapeOf(shaped(3, "each", side, { branch: null, status: "planning", projectId: "site" })).id).toBe("lineEach");
  });

  it("does not speak of parts that wait for each other where there is only one", () => {
    expect(says(shapeOf(shaped(1, "each", "", { tasks: [task("t1")] })))).toBe("There is one part. A reviewer looks at it after.");
    expect(shapeOf(shaped(1, "each", "Small enough for one.", { tasks: [task("t1")] })).said).toBe("Small enough for one.");
  });

  it("names nothing before there is a plan, and says which it is", () => {
    expect(shapeOf({ kind: "team", team: team({ status: "planning", tasks: [] }) })).toMatchObject({ id: null, why: "codingAgent.shapeWhy.planning" });
    expect(shapeOf({ kind: "team", team: team({ status: "stopped", tasks: [] }) })).toMatchObject({ id: null, why: "codingAgent.shapeWhy.noPlan" });
  });
});

describe("shapeOf — a run", () => {
  it("says before the start who will look at the work", () => {
    expect(shapeOf({ kind: "run", run: run({ status: "queued", acceptance: { state: "drafting" } }) }).id).toBe("checker");
    expect(shapeOf({ kind: "run", run: run({ status: "running", reviewPass: true }) }).id).toBe("reviewer");
  });

  it("is one agent again when it ended and nobody came: a promise is not a checker", () => {
    expect(shapeOf({ kind: "run", run: run({ acceptance: { state: "ready", checkerRunId: null }, reviewPass: true }) }).id).toBe("one");
    expect(shapeOf({ kind: "run", run: run({ acceptance: { state: "ready", given: true, checkerRunId: null } }) }).id).toBe("one");
    expect(says(shapeOf({ kind: "run", run: run({ acceptance: { state: "unchecked", checkerRunId: null } }) }))).toBe("It was to be checked after, but no checker ran.");
  });

  it("is named by the outermost loop around it", () => {
    const runs = [after("run-look0001", { reviewOf: "run-main0001" }), after("run-chck0001", { acceptanceOf: "run-main0001" }), after("run-cifx0001", { ciFixOf: { runId: "run-main0001" } })];
    expect(shapeOf({ kind: "run", run: run(), runs }).id).toBe("prRounds");
    expect(shapeOf({ kind: "run", run: run(), runs: runs.slice(0, 2) }).id).toBe("reviewer");
    expect(shapeOf({ kind: "run", run: run(), runs: runs.slice(1, 2) }).id).toBe("checker");
  });

  it("gives a run the box started about another no name of its own", () => {
    for (const over of [{ reviewOf: "run-x" }, { acceptanceOf: "run-x" }, { reviewLoopOf: "run-x" }, { team: { id: "team-x" } }]) expect(shapeOf({ kind: "run", run: run(over) })).toMatchObject({ id: null, why: "codingAgent.shapeWhy.part" });
  });
});

describe("a record with fields missing still has a name and a drawing", () => {
  it("draws a run that is only an id and a status, whatever the status", () => {
    for (const status of ["queued", "draft", "running", "finishing", "paused", "completed", "failed", "stopped", "gave_up"] as const) {
      const source = { kind: "run", run: { id: "run-old00001", status } } as const;
      expect(shapeOf(source).id).toBe("one");
      expect(draw(source).nodes).toHaveLength(1);
    }
  });

  it("draws the helpers an older run only counted", () => {
    const source = { kind: "run", run: { id: "run-old00001", status: "completed", subagentsByType: { explorer: 2, reviewer: 1 } } } as const;
    expect(shapeOf(source).id).toBe("helpers");
    expect(draw(source).nodes.map((n) => n.helper?.type ?? n.role)).toEqual(["run", "explorer", "reviewer", "explorer"]);
  });

  it("draws a board without a cast, a shape, a log or dependencies, and one without tasks", () => {
    const old = { id: "team-old0001", status: "done", plannerRunId: null, tasks: [{ task_id: "t1", status: "complete" }, { task_id: "t2", status: "failed", attempts: 2 }, { task_id: "t3", status: "pending" }] } as unknown as Team;
    expect(shapeOf({ kind: "team", team: old }).id).toBe("sideEach");
    const graph = draw({ kind: "team", team: old });
    // Somebody did t1 and t2, though the board does not say who; nobody ever took t3, and nobody will.
    expect(graph.nodes.map((n) => [n.role, n.taskId, n.state, n.placeholder])).toEqual([["planner", null, "done", false], ["worker", "t1", "done", false], ["worker", "t2", "failed", false]]);
    expect(graph.lanes.map((l) => l.taskId)).toEqual(["t1", "t2", "t3"]);
    const bare = { id: "team-old0002", status: "queued" } as unknown as Team;
    expect(shapeOf({ kind: "team", team: bare }).id).toBeNull();
    expect(draw({ kind: "team", team: bare }).nodes).toMatchObject([{ role: "planner", placeholder: true }]);
  });
});
