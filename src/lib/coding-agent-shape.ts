/**
 * How the agents of one run or one team are organised: which of the eleven
 * shapes it is, and why. The Coding Agent app writes the name and one sentence
 * under the chart of the same agents (src/lib/coding-agent-graph.ts), and the
 * name on their row.
 *
 * Read from the record alone, so it says before the start what is planned and
 * after it what was. Where the record cannot tell, there is no name (`id` null)
 * and the sentence says as much. Pure: no React, no clock, no fetch.
 */
import { checkComes, lookComes, runsAfter, type GraphRun, type GraphTeam } from "./coding-agent-graph";

/** One agent and what is around it, then a team: how many at once, and who looks at the work. */
export const SHAPE_IDS = ["one", "helpers", "checker", "reviewer", "prRounds", "teamAsOne", "sideEach", "lineEach", "sideFinal", "lineFinal", "unreviewed"] as const;
export type ShapeId = (typeof SHAPE_IDS)[number];

/** What a shape is read from: the app's `Run` and `TeamView` have it all. */
export type ShapeRun = GraphRun;
export type ShapeTeam = Pick<GraphTeam, "status" | "tasks" | "shape" | "singleRun"> & { branch?: string | null; projectId?: string | null };
export type ShapeSource<R extends ShapeRun = ShapeRun, T extends ShapeTeam = ShapeTeam> =
  | { kind: "team"; team: T }
  /** `runs`: the others on record, among them the ones that came after this one. */
  | { kind: "run"; run: R; runs?: readonly R[] };

export interface AgentShape {
  id: ShapeId | null;
  /** Its sentence: the planner's own words where it gave a reason, else a key of the app's catalogue. */
  said: string | null;
  why: string;
  /** For the sentence that counts the parts of a plan. */
  n: number;
}

/** Its name's key in the catalogue. */
export const shapeNameKey = (id: ShapeId) => `codingAgent.shape.${id}`;

const shape = (id: ShapeId | null, why: string = `codingAgent.shapeWhy.${id}`, said: string | null = null, n = 0): AgentShape => ({ id, said, why, n });

/** Can two of these tasks be at work at the same time? Not when each waits, in the end, for the one before. */
function independent(tasks: ShapeTeam["tasks"]): boolean {
  const byId = new Map(tasks.map((x) => [x.task_id, x]));
  const chain = (id: string, seen: readonly string[]): number => 1 + Math.max(0, ...(byId.get(id)?.depends_on ?? []).filter((d) => byId.has(d) && !seen.includes(d)).map((d) => chain(d, [...seen, d])));
  return Math.max(...tasks.map((x) => chain(x.task_id, [x.task_id]))) < tasks.length;
}

function teamShape(team: ShapeTeam): AgentShape {
  const said = team.shape?.rationale?.trim() || null;
  const parts = team.tasks ?? [];
  // Planned as several and folded: the planner's reason was for those, not for the one agent that did them.
  if (team.singleRun) return parts.length > 1 ? shape("teamAsOne", "codingAgent.shapeWhy.folded", null, parts.length) : shape("teamAsOne", undefined, said);
  if (parts.length === 0) return shape(null, team.status === "done" || team.status === "failed" || team.status === "stopped" ? "codingAgent.shapeWhy.noPlan" : "codingAgent.shapeWhy.planning");
  // No shape on the board: the default team, a reviewer for each task and every task at once that can be.
  const review = team.shape?.review ?? "each", many = (team.shape?.parallelism ?? 0) > 1;
  if (review === "none") return shape("unreviewed", undefined, said);
  // The runner's rule before the plan's (coding-team.ts, `plannedSlots`): with no branch of its own a team works in the
  // project's folder, one at a time. While it plans a folder project's has none YET; a code project's never gets one.
  const turns = team.branch === null && (team.status !== "planning" || Boolean(team.projectId));
  const side = !turns && (team.shape?.parallelism ? many : independent(parts));
  // A reason for several at once is not one for taking turns.
  return shape(review === "final" ? (side ? "sideFinal" : "lineFinal") : side ? "sideEach" : "lineEach", parts.length === 1 ? "codingAgent.shapeWhy.onePart" : undefined, turns && many ? null : said);
}

/** The outermost loop around the agent names it: its pull request's, then a second look, then its checks. */
function runShape(run: ShapeRun, runs: readonly ShapeRun[]): AgentShape {
  if (run.team || run.reviewOf || run.acceptanceOf || run.reviewLoopOf) return shape(null, "codingAgent.shapeWhy.part");
  const { looks, checks, rounds } = runsAfter(run, runs);
  if (rounds.length > 0 || (run.review?.round ?? 0) > 0) return shape("prRounds");
  if (looks.length > 0 || lookComes(run)) return shape("reviewer");
  const a = run.acceptance;
  if (checks.length > 0 || a?.checkerRunId || (a?.rounds ?? 0) > 0 || checkComes(run, looks)) return shape("checker");
  // The box asked for a checker and none came: nobody checked, and the line says so.
  if (a?.state === "unchecked") return shape("checker", "codingAgent.shapeWhy.unchecked");
  const counted = Object.values(run.subagentsByType ?? {}).some((n) => n > 0);
  return shape((run.subagents?.length ?? 0) + (run.activeSubagents?.length ?? 0) > 0 || counted ? "helpers" : "one");
}

export function shapeOf(source: ShapeSource): AgentShape {
  return source.kind === "team" ? teamShape(source.team) : runShape(source.run, source.runs ?? []);
}
