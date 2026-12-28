/**
 * The agent chart (src/components/CodingAgentDiagram.tsx) and a project's
 * Working group (CodingAgentLiveAgents.tsx): nodes from a board and from a run,
 * each a button with its full name; the arrow keys between them; a click,
 * Enter or Space opening what the agent does NOW — for a worker, a reviewer,
 * the planner, a helper and a task nobody has taken — and the open panel
 * following the host's next read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import { CODING_PROVIDER_NAME_KEY } from "@/lib/coding-provider";
import CodingAgentDiagram, { AgentsMark, DiagramDetails, SHEET_BELOW, type DiagramRun } from "@/components/CodingAgentDiagram";
import CodingAgentLiveAgents, { RunAgentsDiagram } from "@/components/CodingAgentLiveAgents";
import type { TeamView } from "@/components/CodingTeamPage";
import { TeamLine, type App } from "@/components/coding/parts";
import { OPEN_CHAT_EVENT } from "@/lib/ui-events";
import { MACHINE_LINE } from "@/lib/coding-agent-graph";

const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t }) }));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const NOW = Date.now();

const TEAM: TeamView = {
  id: "team-chart001",
  goal: "Build the invoice app\nwith a PDF export",
  projectId: null,
  directory: "/home/clawbox/Projects/invoice",
  status: "working",
  plannerRunId: "run-plan0001",
  runs: [
    { id: "run-plan0001", role: "planner", taskId: null, tokens: 8_000 },
    { id: "run-work0001", role: "worker", taskId: "t1", tokens: 50_000 },
    { id: "run-revw0001", role: "reviewer", taskId: "t1", tokens: 6_000 },
    { id: "run-work0002", role: "worker", taskId: "t2", provider: "anthropic", model: "claude-sonnet-5", modelRole: "worker" },
  ],
  tasks: [
    { task_id: "t1", task_description: "Scaffold index.html", assigned_to: "run-work0001", status: "complete", result: "Built index.html; open it.", depends_on: [], review: { verdict: "rejected", notes: "The header overlaps the table.", at: 1 }, reviewRunId: "run-revw0001", attempts: 1 },
    { task_id: "t2", task_description: "Wire app.js to the form", assigned_to: "run-work0002", status: "in_progress", result: null, depends_on: ["t1"], review: null, attempts: 1 },
    { task_id: "t3", task_description: "Export to PDF", assigned_to: null, status: "pending", result: null, depends_on: ["t2"], review: null, attempts: 0 },
  ],
  log: [],
  alerts: 0,
  error: null,
  createdAt: NOW - 600_000,
  updatedAt: NOW,
  metrics: { plannerRuns: 1, workerRuns: 2, reviewerRuns: 1, leadRuns: 0, tasksPlanned: 3, tasksAdded: 0, tasksRetired: 0, tasksAcceptedFirstTry: 0, tasksRejected: 1, tokensUsed: 64_000, wallMs: 600_000 },
};

const run = (id: string, over: Partial<DiagramRun> = {}): DiagramRun => ({
  id,
  task: `Task of ${id}`,
  status: "completed",
  startedAt: NOW - 300_000,
  completedAt: NOW - 100_000,
  numTurns: 12,
  tokensUsed: 21_000,
  filesTouched: [],
  progress: [],
  progressAt: [],
  summary: null,
  error: null,
  ...over,
});

const RUNS: Record<string, DiagramRun> = {
  "run-plan0001": run("run-plan0001"),
  "run-work0001": run("run-work0001", { filesTouched: ["index.html", "style.css"] }),
  "run-revw0001": run("run-revw0001"),
  "run-work0002": run("run-work0002", {
    status: "running",
    completedAt: null,
    numTurns: 7,
    tokensUsed: 33_000,
    filesTouched: Array.from({ length: 8 }, (_, i) => `src/file${i}.ts`),
    progress: Array.from({ length: 14 }, (_, i) => `$ step ${i}`),
    progressAt: Array.from({ length: 14 }, (_, i) => NOW - 200_000 + i * 1_000),
  }),
};

let fetches: { url: string; body?: unknown }[];
let isOwner: boolean | null;

beforeEach(() => {
  fetches = [];
  isOwner = true;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    fetches.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "/setup-api/users/me") return isOwner === null ? json({}, 404) : json({ username: "clawbox", isOwner });
    if (url === "/setup-api/coding-agent/stop") return json({ run: {} });
    if (url.startsWith("/setup-api/coding-agent/runs?id=")) {
      const id = decodeURIComponent(url.split("id=")[1]);
      return json({ run: run(id, { task: "Fetched by id", progress: ["$ fetched step"] }) });
    }
    if (url.startsWith("/setup-api/coding-agent/team?id=")) return json({ team: TEAM });
    return json({ error: "unexpected" }, 404);
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const node = (key: string) => document.querySelector(`[data-testid="coding-agent-node"][data-key="${key}"]`) as HTMLButtonElement;

function renderTeam(props: Partial<Parameters<typeof CodingAgentDiagram>[0]> = {}) {
  const onOpenRun = vi.fn();
  const onChanged = vi.fn();
  const utils = render(
    <CodingAgentDiagram source={{ kind: "team", team: TEAM }} runOf={(id) => RUNS[id]} onOpenRun={onOpenRun} onChanged={onChanged} {...props} />,
  );
  return { ...utils, onOpenRun, onChanged };
}

describe("the chart of a team", () => {
  it("draws one node per agent on the cast list, and a placeholder for each one still to come", () => {
    renderTeam();
    const nodes = screen.getAllByTestId("coding-agent-node");
    expect(nodes.map((n) => [n.getAttribute("data-key"), n.getAttribute("data-role"), n.getAttribute("data-state")])).toEqual([
      ["run-plan0001", "planner", "done"],
      ["run-work0001", "worker", "rejected"],
      ["run-revw0001", "reviewer", "rejected"],
      ["run-work0002", "worker", "working"],
      ["task:t2:review", "reviewer", "queued"],
      ["task:t3", "worker", "queued"],
      ["task:t3:review", "reviewer", "queued"],
    ]);
    expect(nodes.filter((n) => n.hasAttribute("data-placeholder")).map((n) => n.getAttribute("data-key"))).toEqual(["task:t2:review", "task:t3", "task:t3:review"]);
  });

  it("is a labelled group of buttons, never hidden from assistive tech, each named in full with its state", () => {
    renderTeam();
    const group = screen.getByRole("group", { name: t("codingAgent.diagram.label", { name: "Build the invoice app" }) });
    expect(group).not.toHaveAttribute("aria-hidden");
    // The shape and why, then how to move.
    expect(group).toHaveAccessibleDescription(`${t("codingAgent.shape.lineEach")} ${t("codingAgent.shapeWhy.lineEach")} ${t("codingAgent.diagram.hint")}`);
    const worker = screen.getByRole("button", { name: new RegExp(`${t("codingAgent.team.roleWorker", { task: "t2" })}.*${t("codingAgent.diagram.state.working")}`) });
    expect(worker).toBe(node("run-work0002"));
    expect(screen.getByRole("button", { name: new RegExp(t("codingAgent.team.roleReviewer", { task: "t1" })) })).toBe(node("run-revw0001"));
    expect(screen.getByRole("button", { name: new RegExp(t("codingAgent.diagram.name.next", { task: "t3" })) })).toBe(node("task:t3"));
  });

  it("gives every state a colour AND an icon, pulses only the agents at work, flows only the edges into them", () => {
    const { container } = renderTeam();
    expect(node("run-work0002")).toHaveAttribute("data-active", "true");
    expect(node("run-work0002").querySelector(".ct-art-live")).not.toBeNull();
    expect(node("run-work0001").querySelector(".ct-art-live")).toBeNull();
    expect(within(node("run-work0002")).getByTestId("coding-agent-node-state")).toHaveTextContent("progress_activity");
    expect(within(node("run-revw0001")).getByTestId("coding-agent-node-state")).toHaveTextContent("thumb_down");
    expect(within(node("task:t3")).getByTestId("coding-agent-node-state")).toHaveTextContent("schedule");
    const flowing = container.querySelectorAll("path.ct-art-flow");
    expect(flowing).toHaveLength(1);
    expect(flowing[0]).toHaveAttribute("data-kind", "assign");
    // Dependencies are drawn: t1 → t2 → t3, an arrow into the dependent.
    expect(container.querySelectorAll('path[data-kind="depends"][marker-end]')).toHaveLength(2);
    // The legend counts each state with its word.
    const legend = screen.getByTestId("coding-agent-diagram-legend");
    expect(within(legend).getByText(t("codingAgent.diagram.state.rejected")).parentElement).toHaveTextContent("2");
  });

  it("shows the team's figures as chips and bars: tasks, tokens per role, wall time", () => {
    renderTeam();
    expect(screen.getByTestId("coding-agent-diagram-tasks")).toHaveTextContent(t("codingAgent.diagram.tasks", { done: 1, total: 3 }));
    expect(screen.getByRole("meter")).toHaveAttribute("aria-valuenow", "1");
    const tokens = screen.getByTestId("coding-agent-diagram-tokens");
    // planner 8k, workers 50k + 33k (live, from its record), reviewers 6k.
    expect(tokens).toHaveTextContent(t("codingAgent.team.metricTokens", { n: "97k" }));
    expect(within(tokens).getByRole("img")).toHaveAccessibleName(t("codingAgent.diagram.tokensSplit", { planner: "8k", workers: "83k", reviewers: "6k" }));
    expect(screen.getByTestId("coding-agent-diagram-wall")).toHaveTextContent("10m 0s");
  });

  it("keeps one node in the tab order and moves between nodes with the arrow keys, Home and End", () => {
    renderTeam();
    const tabbable = screen.getAllByTestId("coding-agent-node").filter((n) => n.tabIndex === 0);
    expect(tabbable).toEqual([node("run-plan0001")]);
    node("run-plan0001").focus();
    fireEvent.keyDown(node("run-plan0001"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(node("run-work0001"));
    fireEvent.keyDown(node("run-work0001"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(node("run-revw0001"));
    expect(node("run-revw0001").tabIndex).toBe(0);
    expect(node("run-plan0001").tabIndex).toBe(-1);
    // Straight down: the next task's reviewer, who is still to come, and back along the row to its worker.
    fireEvent.keyDown(node("run-revw0001"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(node("task:t2:review"));
    fireEvent.keyDown(node("task:t2:review"), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(node("run-work0002"));
    fireEvent.keyDown(node("run-work0002"), { key: "End" });
    expect(document.activeElement).toBe(node("task:t3:review"));
    fireEvent.keyDown(node("task:t3:review"), { key: "Home" });
    expect(document.activeElement).toBe(node("run-plan0001"));
    // No panel opened on the way: moving is not choosing.
    expect(screen.queryByTestId("coding-agent-node-panel")).toBeNull();
  });
});

describe("the panel: what an agent is doing now", () => {
  it("opens beside the chart on a worker's click with its step, last ten steps, figures, files and task", async () => {
    const { onOpenRun } = renderTeam();
    fireEvent.click(node("run-work0002"));
    const panel = screen.getByTestId("coding-agent-node-panel");
    expect(node("run-work0002")).toHaveAttribute("aria-expanded", "true");
    expect(node("run-work0002")).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("role", "region");
    expect(panel).not.toHaveAttribute("data-sheet");
    expect(within(panel).getByTestId("coding-agent-node-panel-title")).toHaveTextContent(t("codingAgent.team.roleWorker", { task: "t2" }));
    expect(within(panel).getByTestId("coding-agent-node-panel-state")).toHaveTextContent(t("codingAgent.diagram.state.working"));
    expect(within(panel).getByTestId("coding-agent-node-panel-now")).toHaveTextContent("step 13");
    expect(panel).toHaveTextContent(t("codingAgent.diagram.now"));
    expect(within(panel).getAllByTestId("coding-agent-node-panel-steps-step")).toHaveLength(10);
    expect(within(panel).getByTestId("coding-agent-node-panel-elapsed")).toHaveTextContent(/Elapsed \d+m/);
    const figures = within(panel).getByTestId("coding-agent-node-panel-figures");
    expect(figures).toHaveTextContent(t("codingAgent.diagram.turns", { n: 7 }));
    expect(figures).toHaveTextContent(t("codingAgent.team.metricTokens", { n: "33k" }));
    // What it runs on, from the cast list — the one list of agents there is.
    expect(within(figures).getByTestId("coding-agent-node-panel-model")).toHaveTextContent(t("codingAgent.memberModel", { model: "Sonnet 5", provider: t(CODING_PROVIDER_NAME_KEY.anthropic) }));
    const files = within(panel).getByTestId("coding-agent-node-panel-files");
    expect(files).toHaveTextContent("src/file0.ts");
    expect(files).toHaveTextContent(t("codingAgent.diagram.moreFiles", { n: 2 }));
    expect(within(panel).getByTestId("coding-agent-node-panel-task")).toHaveTextContent("Wire app.js to the form");
    fireEvent.click(within(panel).getByTestId("coding-agent-node-panel-open"));
    expect(onOpenRun).toHaveBeenCalledWith("run-work0002");
    // The owner may stop it; Message in chat drafts into the chat composer —
    // no text box of the panel's own (2026-10-30), and nothing is sent.
    expect(await within(panel).findByTestId("coding-agent-node-panel-stop")).toBeInTheDocument();
    const opens: unknown[] = [];
    const onOpen = (e: Event) => opens.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_CHAT_EVENT, onOpen);
    try {
      fireEvent.click(within(panel).getByTestId("coding-agent-node-panel-message"));
      expect(opens).toEqual([{ draft: t("codingAgent.messageDraft", { id: "run-work0002" }) }]);
      expect(within(panel).queryByRole("textbox")).toBeNull();
    } finally {
      window.removeEventListener(OPEN_CHAT_EVENT, onOpen);
    }
  });

  it("offers a message and Stop to one that works or waits only where the box still lists it", () => {
    const asks = () => ["message", "stop"].map((what) => screen.queryByTestId(`coding-agent-node-panel-${what}`) !== null);
    const paused: Record<string, DiagramRun> = { ...RUNS, "run-work0002": { ...RUNS["run-work0002"], status: "paused" } };
    const { unmount } = renderTeam({ runOf: (id) => paused[id], listed: [{ id: "run-work0002" }] });
    fireEvent.click(node("run-work0002"));
    expect(asks()).toEqual([true, true]);
    unmount();
    const older = renderTeam({ runOf: (id) => paused[id], listed: [{ id: "run-work0001" }] });
    fireEvent.click(node("run-work0002"));
    expect(asks()).toEqual([false, false]);
    older.unmount();
    // One at work is never an older one: the list has only not been read again since it started.
    renderTeam({ listed: [] });
    fireEvent.click(node("run-work0002"));
    expect(asks()).toEqual([true, true]);
  });

  it("opens a reviewer on Enter with its verdict and notes, and a worker's result on Space", () => {
    renderTeam();
    node("run-revw0001").focus();
    fireEvent.keyDown(node("run-revw0001"), { key: "Enter" });
    // Enter and Space reach a button as a click; the browser does that, jsdom does not.
    fireEvent.click(node("run-revw0001"));
    const panel = screen.getByTestId("coding-agent-node-panel");
    expect(panel).toHaveAttribute("data-role", "reviewer");
    const verdict = within(panel).getByTestId("coding-agent-node-panel-verdict");
    expect(verdict).toHaveAttribute("data-verdict", "rejected");
    expect(verdict).toHaveTextContent("The header overlaps the table.");
    // A settled run offers no Stop and no message.
    expect(within(panel).queryByTestId("coding-agent-node-panel-stop")).toBeNull();
    expect(within(panel).queryByTestId("coding-agent-node-panel-message")).toBeNull();
    fireEvent.click(node("run-work0001"));
    const worker = screen.getByTestId("coding-agent-node-panel");
    expect(within(worker).getByTestId("coding-agent-node-panel-result")).toHaveTextContent("Built index.html; open it.");
  });

  it("opens the planner with the goal and the size of the plan", () => {
    renderTeam();
    fireEvent.click(node("run-plan0001"));
    const panel = screen.getByTestId("coding-agent-node-panel");
    expect(panel).toHaveTextContent("Build the invoice app");
    expect(panel).toHaveTextContent(t("codingAgent.diagram.planned", { n: 3 }));
    expect(within(panel).getByTestId("coding-agent-node-panel-title")).toHaveTextContent(t("codingAgent.team.rolePlanner"));
    // It has finished: the panel says what it did last, not what it does "now".
    expect(panel).toHaveTextContent(t("codingAgent.diagram.lastStep"));
    expect(within(panel).getByTestId("coding-agent-node-panel-now")).toHaveTextContent(t("codingAgent.diagram.nothingYet"));
  });

  it("says a task nobody has taken is waiting, and on whom", () => {
    renderTeam();
    fireEvent.click(node("task:t3"));
    const panel = screen.getByTestId("coding-agent-node-panel");
    expect(within(panel).getByTestId("coding-agent-node-panel-now")).toHaveTextContent(t("codingAgent.diagram.notStarted"));
    expect(panel).toHaveTextContent(t("codingAgent.team.waitingFor", { ids: "t2" }));
    expect(within(panel).queryByTestId("coding-agent-node-panel-open")).toBeNull();
  });

  it("opens a waiting task of an older record that does not say what it waits for", () => {
    renderTeam({ source: { kind: "team", team: { ...TEAM, tasks: TEAM.tasks.map(({ depends_on, ...task }) => (task.task_id === "t3" ? task : { ...task, depends_on })) as TeamView["tasks"] } } });
    fireEvent.click(node("task:t3"));
    expect(screen.getByTestId("coding-agent-node-panel")).toHaveTextContent("Export to PDF");
  });

  it("follows the arrow keys while open, closes on Escape and hands focus back", () => {
    renderTeam();
    fireEvent.click(node("run-work0001"));
    fireEvent.keyDown(node("run-work0001"), { key: "ArrowRight" });
    expect(screen.getByTestId("coding-agent-node-panel")).toHaveAttribute("data-key", "run-revw0001");
    fireEvent.keyDown(screen.getByTestId("coding-agent-node-panel"), { key: "Escape" });
    expect(screen.queryByTestId("coding-agent-node-panel")).toBeNull();
    expect(document.activeElement).toBe(node("run-revw0001"));
    // A second click on the open node closes it too.
    fireEvent.click(node("run-plan0001"));
    fireEvent.click(node("run-plan0001"));
    expect(screen.queryByTestId("coding-agent-node-panel")).toBeNull();
  });

  it("stays live: the host's next read moves the open panel and the node with it", () => {
    const view = renderTeam();
    fireEvent.click(node("run-work0002"));
    expect(screen.getByTestId("coding-agent-node-panel-now")).toHaveTextContent("step 13");
    const later = { ...RUNS["run-work0002"], progress: [...RUNS["run-work0002"].progress!, "$ npm test"], progressAt: [...RUNS["run-work0002"].progressAt!, NOW] };
    view.rerender(
      <CodingAgentDiagram source={{ kind: "team", team: TEAM }} runOf={(id) => (id === "run-work0002" ? later : RUNS[id])} onOpenRun={vi.fn()} />,
    );
    expect(screen.getByTestId("coding-agent-node-panel-now")).toHaveTextContent("npm test");
    // It settles and its task goes to review: it is done, and its reviewer is the one still to come.
    const done = { ...later, status: "completed" as const, completedAt: NOW };
    const reviewed = { ...TEAM, tasks: TEAM.tasks.map((x) => (x.task_id === "t2" ? { ...x, status: "complete" as const } : x)) };
    view.rerender(
      <CodingAgentDiagram source={{ kind: "team", team: reviewed }} runOf={(id) => (id === "run-work0002" ? done : RUNS[id])} onOpenRun={vi.fn()} />,
    );
    expect(node("run-work0002")).toHaveAttribute("data-state", "done");
    expect(node("task:t2:review")).toHaveAttribute("data-placeholder", "true");
    expect(screen.getByTestId("coding-agent-node-panel")).toHaveAttribute("data-state", "done");
    expect(screen.queryByTestId("coding-agent-node-panel-stop")).toBeNull();
  });

  it("stops a live agent through the existing route and asks the host to read again", async () => {
    const { onChanged } = renderTeam();
    fireEvent.click(node("run-work0002"));
    fireEvent.click(await screen.findByTestId("coding-agent-node-panel-stop"));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(fetches.find((f) => f.url === "/setup-api/coding-agent/stop")?.body).toEqual({ runId: "run-work0002" });
  });

  it("says a refused Stop above the buttons, and brings it on screen", async () => {
    const answered = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (input.toString() === "/setup-api/coding-agent/stop") return json({ error: "That run was started by the owner; only the owner can stop it.", kind: "owner_only" }, 403);
      return answered(input, init);
    }));
    // jsdom has no scrollIntoView: lend one for this test and take it back after.
    const original = Element.prototype.scrollIntoView;
    const shown = vi.fn();
    Element.prototype.scrollIntoView = shown;
    try {
      const { onChanged } = renderTeam();
      fireEvent.click(node("run-work0002"));
      fireEvent.click(await screen.findByTestId("coding-agent-node-panel-stop"));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("only the owner can stop it");
      // Before the row of buttons in the panel, not after it.
      const actions = screen.getByTestId("coding-agent-node-panel-actions");
      expect(alert.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(shown).toHaveBeenCalled();
      expect(onChanged).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("offers Stop to every signed-in ClawBox user, not the owner alone — they all get the owner's desktop", async () => {
    isOwner = false;
    renderTeam();
    fireEvent.click(node("run-work0002"));
    expect(await screen.findByTestId("coding-agent-node-panel-stop")).toBeTruthy();
    // Nothing to ask the box first: the panel no longer waits on who is signed in.
    expect(fetches.some((f) => f.url === "/setup-api/users/me")).toBe(false);
  });

  it("asks the box for a run the host does not hold", async () => {
    renderTeam({ runOf: (id) => (id === "run-plan0001" ? undefined : RUNS[id]) });
    fireEvent.click(node("run-plan0001"));
    expect(screen.getByTestId("coding-agent-node-panel-now")).toHaveTextContent(t("codingAgent.diagram.loading"));
    // The planner is done by the board's word: not "now", even before its record lands.
    expect(screen.getByTestId("coding-agent-node-panel-now-label")).toHaveTextContent(t("codingAgent.diagram.lastStep"));
    await waitFor(() => expect(screen.getByTestId("coding-agent-node-panel-now")).toHaveTextContent("fetched step"));
    expect(fetches.some((f) => f.url === "/setup-api/coding-agent/runs?id=run-plan0001")).toBe(true);
  });

  it("asks once for a run the box no longer has, however often the host reads again", async () => {
    const answered = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/coding-agent/runs?id=")) {
        fetches.push({ url });
        return json({ error: "There is no coding run with that id." }, 404);
      }
      return answered(input, init);
    }));
    const runOf = (id: string) => (id === "run-plan0001" ? undefined : RUNS[id]);
    const view = render(<CodingAgentDiagram source={{ kind: "team", team: TEAM }} runOf={runOf} onOpenRun={vi.fn()} refreshKey={1} />);
    fireEvent.click(node("run-plan0001"));
    await waitFor(() => expect(screen.getByTestId("coding-agent-node-panel-now")).toHaveTextContent(t("codingAgent.diagram.noRecord")));
    // The host's live poll moves on twice; the answer would not change.
    for (const k of [2, 3]) view.rerender(<CodingAgentDiagram source={{ kind: "team", team: TEAM }} runOf={runOf} onOpenRun={vi.fn()} refreshKey={k} />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(fetches.filter((f) => f.url === "/setup-api/coding-agent/runs?id=run-plan0001")).toHaveLength(1);
    expect(screen.getByTestId("coding-agent-node-panel-now")).toHaveTextContent(t("codingAgent.diagram.noRecord"));
  });

  it("opens as a sheet under the chart in a narrow window", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: SHEET_BELOW - 200, height: 600, top: 0, left: 0, right: SHEET_BELOW - 200, bottom: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    renderTeam();
    expect(screen.getByTestId("coding-agent-diagram")).toHaveAttribute("data-layout", "sheet");
    fireEvent.click(node("run-work0001"));
    expect(screen.getByTestId("coding-agent-node-panel")).toHaveAttribute("data-sheet", "true");
  });
});

describe("the turn count of a run that is still working", () => {
  // The CLI reports its turns once, with the final result. Until then the
  // record carries 0, and "0 turns" beside "5 files changed" was a number the
  // box did not have.
  const LIVE = run("run-live0001", { status: "running", completedAt: null, numTurns: 0 });

  it("is not shown as 0 while the run works", () => {
    render(<CodingAgentDiagram source={{ kind: "run", run: LIVE }} current="run-live0001" onOpenRun={vi.fn()} />);
    expect(screen.getByTestId("coding-agent-diagram-figures")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-diagram-turns")).toBeNull();
    fireEvent.click(screen.getAllByTestId("coding-agent-node")[0]);
    expect(within(screen.getByTestId("coding-agent-node-panel")).queryByTestId("coding-agent-node-panel-turns")).toBeNull();
  });

  it("is shown once the run has one, and for a finished run even at 0", () => {
    const { unmount } = render(<CodingAgentDiagram source={{ kind: "run", run: { ...LIVE, numTurns: 9 } }} current="run-live0001" onOpenRun={vi.fn()} />);
    expect(screen.getByTestId("coding-agent-diagram-turns")).toHaveTextContent(t("codingAgent.diagram.turns", { n: 9 }));
    unmount();
    render(<CodingAgentDiagram source={{ kind: "run", run: { ...LIVE, status: "failed", completedAt: NOW } }} current="run-live0001" onOpenRun={vi.fn()} />);
    expect(screen.getByTestId("coding-agent-diagram-turns")).toHaveTextContent(t("codingAgent.diagram.turns", { n: 0 }));
  });
});

describe("the chart of one run", () => {
  const SOLO = run("run-solo0001", {
    status: "running",
    completedAt: null,
    activeSubagents: [{ type: "Explore", description: "Map the components folder", startedAt: NOW - 30_000 }],
    subagents: [{ type: "general-purpose", description: "Write the tests", startedAt: NOW - 90_000, endedAt: NOW - 60_000, refused: false }],
  });

  it("draws the run and its helpers, marks this page's run, and opens a helper's errand", () => {
    render(<CodingAgentDiagram source={{ kind: "run", run: SOLO }} current="run-solo0001" onOpenRun={vi.fn()} />);
    const nodes = screen.getAllByTestId("coding-agent-node");
    expect(nodes.map((n) => [n.getAttribute("data-role"), n.getAttribute("data-state")])).toEqual([["run", "working"], ["helper", "done"], ["helper", "working"]]);
    expect(nodes[0]).toHaveAttribute("data-current", "true");
    expect(nodes[0]).toHaveAccessibleName(new RegExp(t("codingAgent.diagram.name.thisRun")));
    expect(screen.getByTestId("coding-agent-diagram-turns")).toHaveTextContent(t("codingAgent.diagram.turns", { n: 12 }));
    fireEvent.click(nodes[2]);
    const panel = screen.getByTestId("coding-agent-node-panel");
    expect(within(panel).getByTestId("coding-agent-node-panel-now")).toHaveTextContent("Map the components folder");
    expect(panel).toHaveTextContent(t("codingAgent.diagram.sentBy", { run: "run-solo0001" }));
    // This page IS the helper's run: no link to where the owner already is.
    expect(within(panel).queryByTestId("coding-agent-node-panel-open")).toBeNull();
  });

  it("draws no team chart on a team member's page — its team has a page of its own — and reads no board for it", async () => {
    const member = { ...RUNS["run-work0002"], team: { id: TEAM.id, role: "worker" as const, taskId: "t2" } };
    const { container } = render(<RunAgentsDiagram run={member} onOpenRun={vi.fn()} />);
    // Since the redesign's step 5 the team chip in the run's status block
    // leads to the Team page, where the chart is; nothing here, and no
    // `GET team?id=` from this block.
    expect(container).toBeEmptyDOMElement();
    await act(async () => { await Promise.resolve(); });
    expect(fetches.filter((f) => f.url.startsWith("/setup-api/coding-agent/team"))).toEqual([]);
    expect(screen.queryByTestId("coding-agent-run-helpers")).toBeNull();
  });

  it("draws a solo run without helpers too, and says it works alone", () => {
    render(<RunAgentsDiagram run={RUNS["run-work0001"]} onOpenRun={vi.fn()} />);
    expect(screen.getAllByTestId("coding-agent-node")).toHaveLength(1);
    expect(screen.getByTestId("coding-agent-run-diagram-shape")).toHaveTextContent(`${t("codingAgent.shape.one")} ${t("codingAgent.shapeWhy.one")}`);
    // One agent has no lines, so there is no key to them.
    expect(screen.queryByTestId("coding-agent-run-diagram-lines")).toBeNull();
  });

  it("draws whoever looked at its work, and on the checker's own page the same chart with the checker marked", () => {
    const main = run("run-main0001", { task: "Fix the login form", acceptance: { state: "checking", rounds: 1, checkerRunId: "run-chck0001" } });
    const checker = run("run-chck0001", { status: "running", completedAt: null, acceptanceOf: "run-main0001", task: "You check the work of another agent." });
    const view = render(<RunAgentsDiagram run={main} runs={[checker, main]} onOpenRun={vi.fn()} />);
    expect(screen.getByTestId("coding-agent-run-diagram-shape")).toHaveAttribute("data-shape-id", "checker");
    expect(node("run-chck0001")).toHaveAttribute("data-state", "reviewing");
    // Named after the task it checks, never by the words the box gave it; and whom it checks is said, not only drawn.
    expect(node("run-chck0001")).toHaveAccessibleName(new RegExp(t("codingAgent.app.checking", { task: "Fix the login form" })));
    expect(node("run-chck0001")).toHaveAccessibleDescription(t("codingAgent.diagram.rel.checks", { name: t("codingAgent.diagram.name.run", { task: "Fix the login form" }) }));
    view.rerender(<RunAgentsDiagram run={checker} runs={[checker, main]} onOpenRun={vi.fn()} />);
    expect(screen.getAllByTestId("coding-agent-node").map((n) => [n.getAttribute("data-key"), n.getAttribute("data-current")])).toEqual([["run-main0001", null], ["run-chck0001", "true"]]);
  });

  it("draws a fix of failed checks, and the fix after it, on the chart of the run they are about", () => {
    const main = run("run-main0001", { task: "Fix the login form" }), one = run("run-fixa0001", { ciFixOf: { runId: main.id }, startedAt: NOW - 50 }), two = run("run-fixb0001", { ciFixOf: { runId: one.id }, startedAt: NOW - 40 });
    render(<RunAgentsDiagram run={two} runs={[two, one, main]} onOpenRun={vi.fn()} />);
    expect(screen.getAllByTestId("coding-agent-node").map((n) => [n.getAttribute("data-key"), n.getAttribute("data-current")])).toEqual([[main.id, null], [one.id, null], [two.id, "true"]]);
  });

  it("draws a solo run that sent helpers out — no figure chips, no legend — and says nothing of a model the board never kept", () => {
    const withHelpers = { ...RUNS["run-work0001"], subagents: [{ type: "Explore", description: "Map the folder", startedAt: NOW - 90_000, endedAt: NOW - 60_000, refused: false }] };
    render(<RunAgentsDiagram run={withHelpers} onOpenRun={vi.fn()} />);
    expect(screen.getByTestId("coding-agent-run-helpers")).toHaveAttribute("data-kind", "run");
    expect(screen.getByTestId("coding-agent-run-diagram")).toHaveAttribute("data-shape", "run");
    expect(screen.queryByTestId("coding-agent-diagram-figures")).toBeNull();
    expect(screen.queryByTestId("coding-agent-run-diagram-legend")).toBeNull();
    expect(screen.getAllByTestId("coding-agent-node")).toHaveLength(2);
    fireEvent.click(screen.getAllByTestId("coding-agent-node")[0]);
    expect(within(screen.getByTestId("coding-agent-node-panel")).queryByTestId("coding-agent-node-panel-model")).toBeNull();
  });
});

describe("a project's Working group: who works, one line each", () => {
  const SOLO_LIVE = run("run-solo0002", { status: "running", completedAt: null, task: "Fix the login form", progress: ["$ bun test"] });

  it("draws a team and a solo run at work as one row each, its agents small on it and no chart under it; a team's runs only in its team", () => {
    const teamRun = { ...RUNS["run-work0002"], team: { id: TEAM.id, role: "worker" as const, taskId: "t2" } };
    const onOpenTeam = vi.fn();
    render(<CodingAgentLiveAgents runs={[SOLO_LIVE, teamRun]} teams={[TEAM]} onOpenRun={vi.fn()} onOpenTeam={onOpenTeam} />);
    const section = screen.getByTestId("coding-agent-live-agents");
    expect(section).toHaveAttribute("data-live", "2");
    const card = screen.getByTestId(`coding-agent-live-team-${TEAM.id}`);
    // The one large chart is on the page the row opens (CodingTeamPage), so no
    // node, no legend and no figure chips here.
    expect(within(card).queryAllByTestId("coding-agent-node")).toHaveLength(0);
    expect(within(card).queryByTestId("coding-agent-diagram-figures")).toBeNull();
    expect(within(card).getByTestId(`coding-agent-live-open-team-${TEAM.id}`)).toHaveTextContent("Build the invoice app");
    // The solo run is a row, its one agent small on it, with its Now line.
    const row = screen.getByTestId("coding-agent-live-run-run-solo0002");
    expect(within(row).queryAllByTestId("coding-agent-node")).toHaveLength(0);
    expect(within(row).getByTestId("coding-agent-mark")).toHaveAttribute("data-agents", "1");
    expect(within(row).getByTestId("coding-agent-live-shape-run-solo0002")).toHaveTextContent(t("codingAgent.shape.one"));
    // The team's has the whole plan: hidden from assistive tech, as its name beside it says it.
    expect(within(card).getByTestId("coding-agent-mark")).toHaveAttribute("data-agents", "7");
    expect(within(card).getByTestId("coding-agent-mark")).toHaveAttribute("aria-hidden", "true");
    expect(within(card).getByTestId(`coding-agent-live-shape-${TEAM.id}`)).toHaveTextContent(t("codingAgent.shape.lineEach"));
    expect(within(row).getByTestId("coding-agent-live-now-run-solo0002")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-live-run-run-work0002")).toBeNull();
    // Its name is the way to the Team page; the stylesheet stretches that one button over the whole line.
    fireEvent.click(within(card).getByTestId(`coding-agent-live-open-team-${TEAM.id}`));
    expect(onOpenTeam).toHaveBeenCalledWith(TEAM);
    expect(onOpenTeam).toHaveBeenCalledTimes(1);
  });

  it("draws a solo run with the helpers it sent out small on its row, and queued teams and runs under it, marked Next, with their place in line", () => {
    const withHelpers = run("run-help0001", { status: "running", completedAt: null, activeSubagents: [{ type: "Explore", description: "Map the folder", startedAt: NOW - 30_000 }] });
    const queuedRun = { ...run("run-wait0001", { status: "queued", completedAt: null, task: "Waiting run" }), queued: { position: 2 } };
    const queuedTeam = { ...TEAM, id: "team-wait0001", status: "queued" as const, queuePosition: 1, tasks: [], runs: [] };
    render(<CodingAgentLiveAgents runs={[withHelpers, queuedRun]} teams={[queuedTeam]} onOpenRun={vi.fn()} onOpenTeam={vi.fn()} />);
    const helped = screen.getByTestId("coding-agent-live-run-run-help0001");
    expect(within(helped).getByTestId("coding-agent-mark")).toHaveAttribute("data-agents", "2");
    expect(helped).not.toHaveTextContent(t("codingAgent.app.nextTag"));
    const team = screen.getByTestId("coding-agent-live-team-team-wait0001"), waiting = screen.getByTestId("coding-agent-live-run-run-wait0001");
    expect(team).toHaveAttribute("data-queued", "true");
    expect(team).toHaveTextContent(t("codingAgent.team.queuePosition", { n: 1 }));
    expect(team).toHaveTextContent(t("codingAgent.app.nextTag"));
    expect(waiting).toHaveAttribute("data-queued", "true");
    expect(waiting).toHaveTextContent(t("codingAgent.team.queuePosition", { n: 2 }));
    expect(waiting).toHaveTextContent(t("codingAgent.app.nextTag"));
    expect(screen.getByTestId("coding-agent-live-agents")).toHaveAttribute("data-queued", "2");
    // Queued work stands under Working, after what works.
    expect([...document.querySelectorAll("[data-item]")].map((x) => x.getAttribute("data-item"))).toEqual(["run-help0001", "team-wait0001", "run-wait0001"]);
  });

  it("says nothing when nothing is at work: what is over stands under Done, and an empty project is the conversation's to say", () => {
    const old = run("run-old00001", { task: "An older run", completedAt: NOW - 5_000_000 });
    const settledTeam = { ...TEAM, status: "done" as const, updatedAt: NOW - 1_000 };
    const view = render(<CodingAgentLiveAgents runs={[old]} teams={[settledTeam]} onOpenRun={vi.fn()} onOpenTeam={vi.fn()} />);
    expect(screen.queryByTestId("coding-agent-live-agents")).toBeNull();
    expect(screen.queryByTestId("coding-agent-live-run-run-old00001")).toBeNull();
    view.rerender(<CodingAgentLiveAgents runs={[]} teams={[]} onOpenRun={vi.fn()} onOpenTeam={vi.fn()} />);
    expect(screen.queryByTestId("coding-agent-live-agents")).toBeNull();
  });

  it("opens a live run's page from its row", () => {
    const onOpenRun = vi.fn();
    render(<CodingAgentLiveAgents runs={[SOLO_LIVE]} teams={[]} onOpenRun={onOpenRun} onOpenTeam={vi.fn()} />);
    fireEvent.click(screen.getByTestId("coding-agent-live-open-run-run-solo0002"));
    expect(onOpenRun).toHaveBeenCalledWith("run-solo0002");
  });
});

describe("the shape: its name, why, and who is still to come", () => {
  const PLAN: TeamView = {
    ...TEAM, status: "working", runs: TEAM.runs!.slice(0, 1), shape: { parallelism: 2, review: "final", rationale: "Two pages that share nothing." },
    tasks: TEAM.tasks.map((x) => ({ ...x, status: "pending" as const, assigned_to: null, review: null, reviewRunId: null, result: null, depends_on: [], attempts: 0 })),
  };

  it("names a plan before any work starts, with the planner's own reason, its agents dashed and none of them at work", () => {
    const { container } = renderTeam({ source: { kind: "team", team: PLAN } });
    const said = screen.getByTestId("coding-agent-diagram-shape");
    expect(said).toHaveAttribute("data-shape-id", "sideFinal");
    expect(said).toHaveAttribute("data-planned", "true");
    expect(said).toHaveTextContent(`${t("codingAgent.shape.sideFinal")} ${t("codingAgent.diagram.state.planned")} Two pages that share nothing.`);
    const nodes = screen.getAllByTestId("coding-agent-node");
    expect(nodes.filter((n) => n.hasAttribute("data-placeholder"))).toHaveLength(4);
    for (const n of nodes.slice(1)) expect(n).toHaveAccessibleName(new RegExp(t("codingAgent.diagram.state.planned")));
    // Nobody works yet, so nothing moves.
    expect(container.querySelector(".ct-art-live, .ct-art-flow")).toBeNull();
    expect(within(screen.getByTestId("coding-agent-diagram-legend")).getByText(t("codingAgent.diagram.state.planned")).parentElement).toHaveTextContent("4");
  });

  it("marks a planned agent and a working one apart by form, word and icon, not by colour alone", () => {
    renderTeam();
    const working = node("run-work0002"), planned = node("task:t3");
    expect([working.hasAttribute("data-placeholder"), working.hasAttribute("data-active")]).toEqual([false, true]);
    expect([planned.hasAttribute("data-placeholder"), planned.hasAttribute("data-active")]).toEqual([true, false]);
    expect(within(working).getByTestId("coding-agent-node-state").textContent).not.toBe(within(planned).getByTestId("coding-agent-node-state").textContent);
    expect(working).toHaveAccessibleName(new RegExp(t("codingAgent.diagram.state.working")));
    expect(planned).toHaveAccessibleName(new RegExp(t("codingAgent.diagram.state.planned")));
    // The plan is under way: its name no longer says "Planned".
    expect(screen.getByTestId("coding-agent-diagram-shape")).not.toHaveAttribute("data-planned");
    fireEvent.click(node("task:t3:review"));
    expect(screen.getByTestId("coding-agent-node-panel-state")).toHaveTextContent(t("codingAgent.diagram.state.planned"));
    expect(screen.getByTestId("coding-agent-node-panel-now")).toHaveTextContent(t("codingAgent.diagram.plannedNow"));
  });

  it("draws the same agents small for a row, each state with a form of its own, and hides them from assistive tech", () => {
    const failed: TeamView = { ...TEAM, tasks: [...TEAM.tasks, { ...TEAM.tasks[2], task_id: "t4", status: "failed", assigned_to: "run-work0004", depends_on: [], attempts: 1 }] };
    render(<AgentsMark source={{ kind: "team", team: failed }} runOf={(id) => RUNS[id]} />);
    const mark = screen.getByTestId("coding-agent-mark");
    expect(mark).toHaveAttribute("aria-hidden", "true");
    const forms = (state: string) => [...mark.querySelectorAll(`g[data-state="${state}"]`)].map((g) => [...g.children].map((c) => c.tagName).join("+") + (g.hasAttribute("data-planned") ? " planned" : ""));
    expect({ working: forms("working"), done: forms("done"), rejected: forms("rejected"), failed: forms("failed"), queued: forms("queued") }).toEqual({
      working: ["circle+circle"], done: ["circle"], rejected: ["rect", "rect"], failed: ["path"], queued: ["circle planned", "circle planned", "circle planned"],
    });
    // The one ring that breathes is the one at work.
    expect(mark.querySelectorAll(".ct-art-live")).toHaveLength(1);
    // A reviewer at work is not a worker at work, without colour too.
    const reviewing = { ...failed, tasks: failed.tasks.map((x) => (x.task_id === "t1" ? { ...x, review: null } : x)) };
    render(<AgentsMark source={{ kind: "team", team: reviewing }} runOf={(id) => (id === "run-revw0001" ? { ...RUNS[id], status: "running", completedAt: null } : RUNS[id])} />);
    expect(screen.getAllByTestId("coding-agent-mark")[1].querySelectorAll('g[data-state="reviewing"] .co-agents-eye')).toHaveLength(1);
  });

  it("says what its lines mean, only the kinds that are drawn", () => {
    renderTeam();
    const lines = () => within(screen.getByTestId("coding-agent-diagram-lines")).getAllByRole("listitem").map((li) => li.getAttribute("data-line"));
    expect(lines()).toEqual(["work", "check", "wait"]);
  });

  it("tells every kind of line from every other by its dashes or its end, not by colour alone", () => {
    const { container } = renderTeam({ source: { kind: "team", team: { ...TEAM, runs: [...TEAM.runs!.slice(0, 3), { id: "run-lead0001", role: "lead", taskId: "t1" }, { id: "run-work0009", role: "worker", taskId: "t1" }, TEAM.runs![3]] } }, runOf: (id) => (id === "run-lead0001" || id === "run-work0009" ? run(id, { status: "running", completedAt: null }) : RUNS[id]) });
    const lines = [...container.querySelectorAll('[data-testid="coding-agent-diagram-lines"] li')];
    expect(lines.map((li) => li.getAttribute("data-line"))).toEqual(["work", "check", "wait", "again", "lead", "message"]);
    const looks = lines.map((li) => { const path = li.querySelector("path")!; return `${path.getAttribute("stroke-dasharray")} ${path.getAttribute("marker-end")}`; });
    expect(new Set(looks).size).toBe(looks.length);
    // At work a line keeps the dashes of its kind, and they fit the 22 the flow moves them by.
    const dashes = (kind: string) => [...new Set([...container.querySelectorAll(`path[data-kind="${kind}"]`)].map((path) => path.getAttribute("stroke-dasharray")))];
    expect(container.querySelector('path[data-active="true"][data-kind="retry"], path[data-active="true"][data-kind="lead"]')).not.toBeNull();
    for (const [kind, line] of [["lead", "lead"], ["retry", "again"]]) expect(dashes(kind)).toEqual([lines.find((li) => li.getAttribute("data-line") === line)!.querySelector("path")!.getAttribute("stroke-dasharray")]);
    for (const path of container.querySelectorAll('path[data-active="true"]')) expect(22 % path.getAttribute("stroke-dasharray")!.split(" ").reduce((sum, n) => sum + Number(n), 0)).toBe(0);
  });

  it("opens the planner of a board that has no list of tasks", () => {
    const bare = { ...TEAM, status: "planning", tasks: undefined } as unknown as TeamView;
    renderTeam({ source: { kind: "team", team: bare } });
    fireEvent.click(node("run-plan0001"));
    expect(screen.getByTestId("coding-agent-node-panel")).toHaveTextContent("Build the invoice app");
  });

  it("draws who may write to whom as a line of its own, and says it", () => {
    const both = { ...TEAM, tasks: TEAM.tasks.map((x) => (x.task_id === "t3" ? { ...x, status: "in_progress" as const, assigned_to: "run-work0003", depends_on: [] } : x)), runs: [...TEAM.runs!, { id: "run-work0003", role: "worker" as const, taskId: "t3" }] };
    const { container } = renderTeam({ source: { kind: "team", team: both }, runOf: (id) => (id === "run-work0003" ? run(id, { status: "running", completedAt: null }) : RUNS[id]) });
    const line = container.querySelector('path[data-kind="message"]')!;
    expect(line).not.toHaveClass("ct-art-flow");
    expect(node("run-work0003")).toHaveAccessibleDescription(new RegExp(t("codingAgent.diagram.rel.message", { names: t("codingAgent.team.roleWorker", { task: "t2" }) })));
  });
});

describe("the model each agent runs on (the owner, 2026-11-01)", () => {
  const model = (key: string) => node(key).querySelector('[data-testid="coding-agent-node-model"]');

  it("names a team member's model on its node: the run's answer first, then the cast list's, then what it was started with — and nothing for a placeholder or an agent nothing names", () => {
    const runs: Record<string, DiagramRun> = {
      ...RUNS,
      // What answered beats what the cast list says it started with.
      "run-work0001": { ...RUNS["run-work0001"], model: "gpt-5.6-sol" },
      "run-plan0001": { ...RUNS["run-plan0001"], requestedModel: "claude-opus-5-5" },
    };
    const geometryBefore = (() => {
      const { unmount } = renderTeam();
      const box = screen.getByTestId("coding-agent-diagram-graph");
      const size = [box.style.width, box.style.height];
      unmount();
      return size;
    })();
    renderTeam({ runOf: (id) => runs[id] });
    expect(model("run-work0001")).toHaveTextContent("GPT 5.6 Sol");
    expect(model("run-work0001")).toHaveAttribute("title", "gpt-5.6-sol");
    expect(model("run-plan0001")).toHaveTextContent("Opus 5.5");
    // The cast list's model, with no answer on the run record.
    expect(model("run-work0002")).toHaveTextContent("Sonnet 5");
    expect(node("run-work0002")).toHaveAccessibleName(/Sonnet 5/);
    // Nothing known: nothing drawn, never an invented name.
    expect(model("run-revw0001")).toBeNull();
    expect(model("task:t3")).toBeNull();
    // The node's line is kept whether or not a model is named: the chart is the same size.
    const box = screen.getByTestId("coding-agent-diagram-graph");
    expect([box.style.width, box.style.height]).toEqual(geometryBefore);
  });

  it("says how hard an agent thinks only where its record does, on its node, in its name and in its panel", () => {
    const effort = (key: string) => node(key).querySelector('[data-testid="coding-agent-node-effort"]');
    renderTeam({ runOf: (id) => (id === "run-work0002" ? { ...RUNS[id], effort: "high" } : RUNS[id]) });
    expect(effort("run-work0002")).toHaveTextContent(t("codingAgent.effort.high"));
    expect(node("run-work0002")).toHaveAccessibleName(new RegExp(`${t("codingAgent.effortLabel")}: ${t("codingAgent.effort.high")}`));
    fireEvent.click(node("run-work0002"));
    expect(screen.getByTestId("coding-agent-node-panel-effort")).toHaveTextContent(t("codingAgent.effort.high"));
    // A record that does not say, and an agent that is not there yet: nothing, never a guess.
    for (const key of ["run-plan0001", "run-work0001", "run-revw0001", "task:t2:review", "task:t3"]) {
      expect(effort(key), key).toBeNull();
      expect(node(key), key).not.toHaveAccessibleName(new RegExp(t("codingAgent.effortLabel")));
    }
    fireEvent.click(node("run-work0001"));
    expect(screen.queryByTestId("coding-agent-node-panel-effort")).toBeNull();
  });

  it("names a solo run's model on its node, short, with the full id as the tooltip, and none on its helpers", () => {
    const solo = run("run-solo0003", {
      status: "running",
      completedAt: null,
      model: "claude-opus-5-5[1m]",
      requestedModel: "claude-sonnet-5",
      activeSubagents: [{ type: "Explore", description: "Map the folder", startedAt: NOW - 30_000 }],
    });
    render(<CodingAgentDiagram source={{ kind: "run", run: solo }} onOpenRun={vi.fn()} />);
    const chip = model("run-solo0003");
    expect(chip).toHaveTextContent(/^Opus 5\.5$/);
    expect(chip).toHaveAttribute("title", "claude-opus-5-5[1m]");
    const helper = screen.getAllByTestId("coding-agent-node").find((n) => n.getAttribute("data-role") === "helper")!;
    expect(helper.querySelector('[data-testid="coding-agent-node-model"]')).toBeNull();
  });

  it("names the model on a run's row", () => {
    const solo = run("run-solo0004", { status: "running", completedAt: null, task: "Fix the login form", requestedModel: "gpt-6-astra" });
    render(<CodingAgentLiveAgents runs={[solo]} teams={[]} onOpenRun={vi.fn()} onOpenTeam={vi.fn()} />);
    expect(screen.getByTestId("coding-agent-live-model-run-solo0004")).toHaveTextContent("GPT 6 Astra");
    expect(screen.queryByTestId("coding-agent-live-model-run-solo0004-effort")).toBeNull();
  });

  it("names a settled team's models on its row, the workers' first", () => {
    const settled: TeamView = { ...TEAM, status: "done", runs: [
      { id: "run-plan0001", role: "planner", taskId: null, model: "claude-opus-5-5" },
      { id: "run-work0001", role: "worker", taskId: "t1", model: "claude-sonnet-5" },
      { id: "run-work0002", role: "worker", taskId: "t2", model: "claude-sonnet-5" },
    ] };
    // Its row stands under Ready or Done; one at work names them the same way.
    render(<TeamLine app={{ c: { runs: [], projects: [] }, a: {}, p: {} } as unknown as App} team={settled} />);
    expect(screen.getByTestId(`coding-team-row-model-${TEAM.id}`)).toHaveTextContent("Sonnet 5, Opus 5.5");
    render(<CodingAgentLiveAgents runs={[]} teams={[{ ...settled, status: "working" }]} onOpenRun={vi.fn()} onOpenTeam={vi.fn()} />);
    expect(screen.getByTestId(`coding-agent-live-model-${TEAM.id}`)).toHaveTextContent("Sonnet 5, Opus 5.5");
  });
});

describe("the machine a team member was placed on (TASK-3655)", () => {
  const model = (key: string) => node(key).querySelector('[data-testid="coding-agent-node-model"]');
  const machine = (key: string) => node(key).querySelector('[data-testid="coding-agent-node-machine"]');
  const PLACED: TeamView = {
    ...TEAM,
    runs: TEAM.runs!.map((r) => (r.id === "run-work0002" ? { ...r, machine: "build-1" } : r.id === "run-revw0001" ? { ...r, machine: "build-2" } : r)),
  };
  // run-work0001 names a model and no machine: the node it draws is today's.
  const runOf = (id: string) => (id === "run-work0001" ? { ...RUNS[id], model: "gpt-5.6-sol" } : RUNS[id]);
  const sizeOf = () => {
    const box = screen.getByTestId("coding-agent-diagram-graph");
    return [parseFloat(box.style.width), parseFloat(box.style.height)];
  };

  it("names the machine on its own line under the model, and in the node's name; a node with no machine is drawn as before", () => {
    const { unmount } = renderTeam({ runOf });
    // The id its relations are read by is new at every drawing.
    const drawn = () => node("run-work0001").innerHTML.replace(/coding-agent-node-rel-[^"]*/g, "rel");
    const plain = drawn();
    const plainName = node("run-work0001").getAttribute("aria-label");
    expect(document.querySelector('[data-testid="coding-agent-node-machine"]')).toBeNull();
    unmount();

    renderTeam({ source: { kind: "team", team: PLACED }, runOf });
    expect(model("run-work0002")).toHaveTextContent(/^Sonnet 5$/);
    expect(model("run-work0002")).toHaveAttribute("title", "claude-sonnet-5");
    expect(machine("run-work0002")).toHaveTextContent("build-1");
    expect(machine("run-work0002")).toHaveAttribute("title", "build-1");
    expect(node("run-work0002")).toHaveAccessibleName(new RegExp(`Sonnet 5 — ${t("codingAgent.diagram.onMachine", { machine: "build-1" })}`));
    // A member with a machine and no model known: the machine alone.
    expect(model("run-revw0001")).toBeNull();
    expect(machine("run-revw0001")).toHaveTextContent("build-2");
    // No machine: byte for byte what it was.
    expect(drawn()).toBe(plain);
    expect(node("run-work0001").getAttribute("aria-label")).toBe(plainName);
    expect(machine("run-plan0001")).toBeNull();
    expect(machine("task:t3")).toBeNull();
  });

  it("keeps a team with no machine at today's size, and gives each row of a team with one the machine line", () => {
    const { unmount } = renderTeam({ runOf });
    const [w0, h0] = sizeOf();
    unmount();
    renderTeam({ source: { kind: "team", team: PLACED }, runOf });
    const [w1, h1] = sizeOf();
    expect(w1).toBe(w0);
    // The root row and three lanes, each MACHINE_LINE taller.
    expect(h1).toBe(h0 + 4 * MACHINE_LINE);
  });

  it("names the machine on the open panel, beside the model line — and nothing there for a member on this box", () => {
    renderTeam({ source: { kind: "team", team: PLACED }, runOf });
    fireEvent.click(node("run-work0002"));
    const figures = within(screen.getByTestId("coding-agent-node-panel")).getByTestId("coding-agent-node-panel-figures");
    expect(within(figures).getByTestId("coding-agent-node-panel-model")).toHaveTextContent(t("codingAgent.memberModel", { model: "Sonnet 5", provider: t(CODING_PROVIDER_NAME_KEY.anthropic) }));
    expect(within(figures).getByTestId("coding-agent-node-panel-machine")).toHaveTextContent(t("codingAgent.diagram.onMachine", { machine: "build-1" }));
    fireEvent.click(node("run-work0001"));
    expect(within(screen.getByTestId("coding-agent-node-panel")).queryByTestId("coding-agent-node-panel-machine")).toBeNull();
  });
});

describe("Details", () => {
  it("folds the words under the chart, closed until asked", () => {
    render(<DiagramDetails><p>The board</p></DiagramDetails>);
    const toggle = screen.getByTestId("coding-agent-diagram-details-toggle");
    expect(toggle).toHaveTextContent(t("codingAgent.diagram.details"));
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("The board")).not.toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(screen.getByTestId("coding-agent-diagram-details")).getByText("The board")).toBeVisible();
  });
});
