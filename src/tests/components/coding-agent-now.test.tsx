/**
 * The first page of the Coding Agent app (TASK-4111): two tabs, "Running now"
 * (src/components/coding/Now.tsx), which it opens on, and the projects. Which of
 * the four groups a run stands in is held in unit/coding-project-groups.test.ts;
 * here it is what the page draws, and that Back leads to it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import CodingAgentApp from "@/components/CodingAgentApp";
import { clearDesks } from "@/components/coding/desk";
import { IDLE_POLL_MS } from "@/components/coding/model";
import { OPEN_CODING_RUN_EVENT } from "@/lib/ui-events";

const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t }) }));
vi.mock("@/components/TerminalApp", () => ({ default: () => <div data-testid="terminal-mock" /> }));
vi.mock("@/components/VNCApp", () => ({ default: () => <div data-testid="vnc-mock" /> }));

const MINUTE = 60_000, HOUR = 60 * MINUTE, NOW = Date.now();
const SITE = { folder: "site", directory: "/srv/projects/site", kind: "codeProject", name: "Bakery site", lastCommit: null, onDesktop: false, latestRun: null };
const SHOP = { ...SITE, folder: "shop", directory: "/srv/projects/shop", kind: "folder", name: "Flower shop" };
const run = (id: string, title: string, more: Record<string, unknown> = {}) => ({
  id, task: title, title, directory: SITE.directory, projectId: "site", source: "owner", status: "completed", startedAt: NOW - 2 * HOUR, completedAt: NOW - HOUR, summary: "Done.", error: null, numTurns: 4, filesTouched: [], permissionDenials: 0, progress: [] as string[], ...more,
});
const check = (id: string) => ({ id, text: `Check ${id}`, evidence: "test", origin: "owner" });
const passed = (id: string) => ({ id, result: "pass", evidence: "ok", checkedAt: NOW });

const LIVE = run("run-live0001", "Draw the map", { status: "running", startedAt: NOW - 12 * MINUTE, completedAt: null, progress: ["Editing map.ts"], acceptance: { state: "ready", checks: [check("c1"), check("c2"), check("c3")], results: [passed("c1")] } });
const QUEUED = run("run-wait0001", "Translate the menu", { status: "queued", completedAt: null, projectId: null, directory: SHOP.directory, queued: { at: NOW - MINUTE, position: 2 } });
const CHECKED = run("run-look0001", "Sort the recipes", { acceptance: { state: "checking", checks: [check("c1")], results: [] } });
const CHECKER = run("run-chkr0001", "You are the checker", { status: "running", completedAt: null, acceptanceOf: CHECKED.id });
const DONE = run("run-done0001", "Add the opening hours");
const FAILED = run("run-fail0001", "Move the pictures", { status: "failed", completedAt: NOW - 90 * MINUTE });
const GAVE_UP = run("run-gave0001", "Speed up the search", { status: "gave_up", completedAt: NOW - 100 * MINUTE });
const ASKS = run("run-asks0001", "Change the prices", { status: "paused", completedAt: null, pauseReason: { kind: "owner" } });
const DECISION = {
  id: "dec-price001", key: "question:run-asks0001", kind: "question", reason: "runQuestion", params: {}, runId: ASKS.id, teamId: null, taskId: null, projectId: "site",
  ask: "Should the prices include tax?", unblocks: "Your answer goes to it as its next message.", askedBy: "agent", choices: [{ id: "reply", label: "Reply" }, { id: "leave", label: "Leave it" }], freeText: true, status: "open", createdAt: NOW - MINUTE, closedAt: null, closedReason: null, answer: null, outcome: null, effect: "tellRun",
};
const TEAM = {
  id: "team-live0001", goal: "Build the week planner", title: "Week planner", projectId: "site", directory: SITE.directory, source: "owner", status: "working", plannerRunId: null, branch: null, base: null, runs: [{ id: "run-memb0001", role: "worker", taskId: "t1" }],
  tasks: [{ task_id: "t1", task_description: "Draw the grid", assigned_to: "run-memb0001", status: "in_progress", result: null, depends_on: [], review: null, attempts: 1 }], log: [], alerts: 0, error: null, shape: null, finalReview: null, pr: null, createdAt: NOW - HOUR, updatedAt: NOW - MINUTE,
};
const MEMBER = run("run-memb0001", "The grid of the planner", { status: "running", completedAt: null, team: { id: TEAM.id, role: "worker", taskId: "t1" } });

type Json = Record<string, unknown>;
function stubBox({ runs = [], older = [], teams = [], decisions = [], decisionsFail = false, listed = teams }: { runs?: Json[]; older?: Json[]; teams?: Json[]; /** The teams the list names, when not all. */ listed?: Json[]; decisions?: Json[]; decisionsFail?: boolean }) {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
    const url = new URL(input.toString(), "http://box"), path = url.pathname.replace("/setup-api/coding-agent/", ""), id = url.searchParams.get("id");
    if (path === "status") return json({ enabled: true, ready: true, readiness: { ready: true, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, problems: [] }, running: 1, setupComplete: true, defaultDirectory: "/srv/projects", effortLevels: ["low", "high"], effort: "high" });
    if (path === "runs" && id) { const one = [...runs, ...older].find((r) => r.id === id); return one ? json({ run: one }) : json({ error: "no such run" }, 404); }
    if (path === "runs" && url.searchParams.get("history")) return json({ runs: older, total: older.length, offset: 0 });
    if (path === "runs") return json({ runs });
    if (path === "team") return json(id ? { team: teams.find((x) => x.id === id) } : { teams: listed });
    if (path === "projects") return json({ directory: "/srv/projects", projects: [SITE, SHOP] });
    if (path === "decisions") return decisionsFail ? json({}, 500) : json({ decisions });
    if (path === "git") return json(url.search ? { git: { branch: "main", commits: 1, remote: null, lastCommit: null } } : { installed: true, connected: false });
    return json({});
  }));
}

beforeEach(() => { clearDesks(); });
afterEach(() => { vi.unstubAllGlobals(); });

const page = () => screen.findByTestId("coding-now");
const group = (id: string) => within(screen.getByTestId(`coding-now-${id}`));
/** The runs and teams a group names, in its order. */
const items = (id: string) => [...screen.getByTestId(`coding-now-${id}`).querySelectorAll<HTMLElement>("[data-item]")].map((x) => x.dataset.item);
/** Done is one closed line until it is pressed. */
const openDone = () => fireEvent.click(screen.getByTestId("coding-now-done-open"));
const everything = { runs: [LIVE, QUEUED, CHECKED, CHECKER, DONE, FAILED, GAVE_UP, ASKS, MEMBER], teams: [TEAM], decisions: [DECISION] };

describe("the first page's two tabs", () => {
  it("opens on what runs now, and has the projects in the second", async () => {
    stubBox(everything);
    render(<CodingAgentApp />);
    await page();
    const [now, projects] = screen.getAllByRole("tab");
    expect([now.textContent, projects.textContent]).toEqual(["Running now", "Projects"]);
    expect(now).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", now.id);
    expect(screen.queryByTestId("coding-agent-projects")).toBeNull();

    fireEvent.click(projects);
    expect(within(screen.getByTestId("coding-agent-projects")).getByText("Bakery site")).toBeInTheDocument();
    expect(projects).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", projects.id);
    expect(screen.queryByTestId("coding-now")).toBeNull();

    // The arrows go between them, and the keyboard goes along.
    fireEvent.keyDown(projects, { key: "ArrowLeft" });
    await page();
    expect(document.activeElement).toBe(now);
  });

  it("keeps the tab over a visit to the settings and to a project", async () => {
    stubBox(everything);
    render(<CodingAgentApp />);
    await page();
    fireEvent.click(screen.getByTestId("coding-agent-settings-open"));
    fireEvent.click(await screen.findByTestId("coding-agent-panel-back"));
    await page();
    fireEvent.click(screen.getByTestId("coding-tab-projects"));
    fireEvent.click(screen.getByTestId("coding-agent-project-open-site"));
    await screen.findByTestId("coding-talk");
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    expect(await screen.findByTestId("coding-agent-projects")).toBeInTheDocument();
  });
});

describe("what goes on now", () => {
  it("shows a running, a queued, a being-checked and a finished run each in one group, the right one, with its number", async () => {
    stubBox(everything);
    render(<CodingAgentApp />);
    await page();
    openDone();
    expect(items("waiting")).toEqual([ASKS.id]);
    expect(items("running")).toEqual([TEAM.id, LIVE.id, CHECKED.id]);
    expect(items("queued")).toEqual([QUEUED.id]);
    expect(items("done")).toEqual([DONE.id, FAILED.id, GAVE_UP.id]);
    // What waits for the owner stands first.
    expect([...document.querySelectorAll<HTMLElement>("[data-testid^='coding-now-'][data-n]")].map((x) => [x.dataset.testid, x.dataset.n])).toEqual([["coding-now-waiting", "1"], ["coding-now-running", "3"], ["coding-now-queued", "1"], ["coding-now-done", "3"]]);
    expect(["waiting", "running", "queued"].map((id) => group(id).getAllByRole("heading")[0].textContent)).toEqual(["Waiting for you 1", "Running 3", "Queued 1"]);
    expect(screen.getByTestId("coding-now-done-open")).toHaveTextContent("Done 3");
  });

  it("gives a checker no line of its own, and a team one for everybody in it", async () => {
    stubBox(everything);
    render(<CodingAgentApp />);
    const all = await page();
    openDone();
    for (const hidden of [CHECKER, MEMBER]) expect(all.querySelector(`[data-item="${hidden.id}"]`)).toBeNull();
    expect(within(all).queryByText("You are the checker")).toBeNull();
    expect(group("running").getByTestId(`coding-agent-run-row-${CHECKED.id}`)).toHaveTextContent("Being checked");
  });

  it("marks a failed run and one that gave up as that, never as finished", async () => {
    stubBox(everything);
    render(<CodingAgentApp />);
    await page();
    openDone();
    expect(group("done").getByTestId(`coding-agent-status-${DONE.id}`)).toHaveTextContent("Finished");
    for (const [is, says, tone] of [[FAILED, "Did not finish", "bad"], [GAVE_UP, "Gave up", "warn"]] as const) {
      const row = group("done").getByTestId(`coding-agent-run-row-${is.id}`);
      expect(row).toHaveAttribute("data-status", is.status);
      expect(row).not.toHaveTextContent("Finished");
      expect(within(row).getByTestId(`coding-agent-status-${is.id}`)).toHaveTextContent(says);
      expect(within(row).getByTestId(`coding-agent-status-${is.id}`)).toHaveAttribute("data-tone", tone);
    }
  });

  it("says of a running one where, for how long, how its checks stand and what it does; of a queued one its place; of a waiting one what is asked", async () => {
    stubBox(everything);
    render(<CodingAgentApp />);
    await page();
    const live = group("running").getByTestId(`coding-agent-live-run-${LIVE.id}`);
    expect(live).toHaveTextContent(/Draw the map.*Bakery site · 12 min.* · Checks 1\/3.*Now: /);
    expect(group("running").getByTestId(`coding-agent-live-team-${TEAM.id}`)).toHaveTextContent(/Week planner.*Bakery site · 1 hr.*Now: Draw the grid/);
    expect(group("queued").getByTestId(`coding-agent-live-run-${QUEUED.id}`)).toHaveTextContent(/Flower shop.*#2 in line/);
    const waits = await waitFor(() => { const row = group("waiting").getByTestId(`coding-agent-run-row-${ASKS.id}`); expect(row).toHaveTextContent("Should the prices include tax?"); return row; });
    expect(waits).toHaveAttribute("data-waits");
    expect(waits).toHaveTextContent("Waits for you");
    expect(group("running").getByTestId(`coding-agent-run-row-${CHECKED.id}`)).not.toHaveAttribute("data-waits");
  });

  it("draws a run that waits for its account among the queued: it goes on by itself", async () => {
    stubBox({ runs: [{ ...ASKS, pauseReason: { kind: "allowance", meter: "anthropic", resetsAt: null, message: "" } }] });
    render(<CodingAgentApp />);
    await page();
    expect(items("queued")).toEqual([ASKS.id]);
    expect(screen.getByTestId("coding-now-queued")).toHaveAttribute("data-n", "1");
  });

  it("with nothing running says so in one line, over the last finished ones, and shows more of them when asked", async () => {
    const old = Array.from({ length: 8 }, (_, i) => run(`run-old0000${i}`, `Old task ${i}`, { completedAt: NOW - (i + 1) * HOUR }));
    stubBox({ runs: old });
    render(<CodingAgentApp />);
    const all = await page();
    expect(screen.getByTestId("coding-now-idle")).toHaveTextContent("Nothing is running right now.");
    for (const id of ["waiting", "running", "queued"]) expect(screen.queryByTestId(`coding-now-${id}`)).toBeNull();
    openDone();
    expect(items("done")).toEqual(old.slice(0, 5).map((x) => x.id));
    fireEvent.click(within(all).getByTestId("coding-agent-runs-more"));
    expect(items("done")).toHaveLength(8);

    // Back finds as many as there were, the list open and the keyboard on the line.
    fireEvent.click(screen.getByTestId(`coding-agent-details-${old[7].id}`));
    await screen.findByTestId("coding-pane-item");
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await page();
    expect(items("done")).toHaveLength(8);
    expect(document.activeElement).toBe(screen.getByTestId(`coding-agent-details-${old[7].id}`));
  });

  it("keeps Done one closed line with its number, opened and closed by a press", async () => {
    stubBox({ runs: [DONE, FAILED] });
    render(<CodingAgentApp />);
    await page();
    const line = screen.getByTestId("coding-now-done-open");
    expect(line).toHaveTextContent("Done 2");
    expect(line).toHaveAttribute("aria-expanded", "false");
    expect(items("done")).toEqual([]);
    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(items("done")).toEqual([DONE.id, FAILED.id]);
    fireEvent.click(line);
    expect(items("done")).toEqual([]);
  });

  it("with only finished work that is not merged asks nothing: the idle sentence, and under Done a tag on each such line", async () => {
    const pr = (phase: string) => ({ url: "", number: 7, phase, checks: { total: 1, passed: 1, failed: 0 } });
    const branch = { ...DONE, worktree: { result: { kind: "unmerged" } } }, open = run("run-open0001", "Add a map", { pr: pr("blocked") }), merged = run("run-mrgd0001", "Add a price list", { pr: pr("merged") }), plain = run("run-plan0001", "Tidy the menu");
    // No result on record: its branch still holds the work, unless the branch went with its copy.
    const older = run("run-oldr0001", "Sort the photos", { worktree: { branchRemoved: false, result: null } }), gone = run("run-gone0001", "Look at the fonts", { worktree: { branchRemoved: true, result: null } });
    // Stopped by its owner: what it had done is on its branch, and one that had done nothing has no result.
    const halted = run("run-halt0001", "Draw the logo", { status: "stopped", worktree: { branchRemoved: false, result: { kind: "unmerged", reason: "stopped" } } }), empty = run("run-empt0001", "Pick a font", { status: "stopped", worktree: { branchRemoved: false, result: null } });
    const team = (id: string, phase: string) => ({ ...TEAM, id, status: "done", runs: [], tasks: [], pr: pr(phase) });
    // Stopped on its own branch: with a finished task there is work on it, with none there is not.
    const cut = (id: string, task: string) => ({ ...team(id, ""), status: "stopped", pr: null, branch: `clawbox/${id}`, tasks: [{ ...TEAM.tasks[0], status: task }] });
    stubBox({ runs: [branch, open, merged, plain, older, gone, halted, empty], teams: [team("team-open0001", "left_open"), team("team-mrgd0001", "merged"), { ...team("team-brch0001", ""), pr: null, branch: "clawbox/team-brch0001" }, { ...team("team-plac0001", ""), pr: null }, cut("team-half0001", "complete"), cut("team-none0001", "failed")] });
    render(<CodingAgentApp />);
    await page();
    expect(screen.getByTestId("coding-now-idle")).toBeInTheDocument();
    for (const id of ["waiting", "running", "queued"]) expect(screen.queryByTestId(`coding-now-${id}`)).toBeNull();
    expect(screen.queryByText("Waiting for you")).toBeNull();
    expect(screen.getByTestId("coding-now-done-open")).toHaveTextContent("Done 14");
    openDone();
    fireEvent.click(group("done").getByTestId("coding-agent-runs-more"));
    const says = (id: string) => screen.getByTestId("coding-now-done").querySelector(`[data-item="${id}"]`)!.textContent!;
    for (const id of [branch.id, open.id, older.id, halted.id, "team-open0001", "team-brch0001", "team-half0001"]) expect(says(id), id).toContain("Not merged");
    for (const id of [merged.id, plain.id, gone.id, empty.id, "team-mrgd0001", "team-plac0001", "team-none0001"]) expect(says(id), id).not.toContain("Not merged");
    expect(says(open.id)).not.toContain("Needs you");
    expect(document.querySelector("[data-waits]")).toBeNull();
  });

  it("draws an empty group as one line, none where nothing waits for the owner, and says of an empty box that nothing is finished", async () => {
    stubBox({ runs: [QUEUED] });
    const first = render(<CodingAgentApp />);
    await page();
    expect(screen.getByTestId("coding-now-running")).toHaveTextContent("Running 0Nothing is running right now.");
    expect(screen.queryByTestId("coding-now-waiting")).toBeNull();
    expect(screen.queryByText(/Waiting for you/)).toBeNull();
    first.unmount();
    stubBox({});
    render(<CodingAgentApp />);
    await page();
    expect(screen.getByTestId("coding-now-idle")).toBeInTheDocument();
    expect(screen.getByTestId("coding-now-done")).toHaveTextContent("Nothing is finished yet");
  });

  it("does not leave out a question about something older than the lists, nor that the questions could not be read", async () => {
    stubBox({ decisions: [{ ...DECISION, runId: "run-older001" }] });
    const first = render(<CodingAgentApp />);
    await page();
    const row = await screen.findByTestId(`coding-now-ask-${DECISION.id}`);
    expect(row).toHaveTextContent("Should the prices include tax?");
    expect(row).toHaveTextContent("Waits for you");
    first.unmount();
    stubBox({ decisionsFail: true });
    render(<CodingAgentApp />);
    await page();
    expect(await screen.findByTestId("coding-decision-read-failed")).toBeInTheDocument();
  });
});

describe("nothing at work, on a page of its own", () => {
  afterEach(() => { vi.useRealTimers(); delete (document as unknown as Record<string, unknown>).visibilityState; });

  it("looks by itself whether something began, while it can be seen and is the page that is open", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const reads = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).startsWith("/setup-api/coding-agent/runs?limit")).length;
    const runs: Json[] = [DONE];
    stubBox({ runs });
    render(<CodingAgentApp />);
    await pass(50);
    expect(screen.getByTestId("coding-now-idle")).toBeInTheDocument();

    // Started over the API: nothing tells this page. Out of sight, or on the other tab, it reads nothing either.
    runs.unshift(LIVE, QUEUED);
    const before = reads();
    visibility = "hidden";
    await pass(3 * IDLE_POLL_MS);
    visibility = "visible";
    fireEvent.click(screen.getByTestId("coding-tab-projects"));
    await pass(3 * IDLE_POLL_MS);
    expect(reads()).toBe(before);

    fireEvent.click(screen.getByTestId("coding-tab-now"));
    await pass(IDLE_POLL_MS);
    expect(reads()).toBe(before + 1);
    expect(items("running")).toEqual([LIVE.id]);
    expect(items("queued")).toEqual([QUEUED.id]);
  });
});

describe("a question of what checks a run", () => {
  it("stands on that run's line, and on the page the line opens, in its project and without one", async () => {
    for (const about of [CHECKED, { ...CHECKED, projectId: null, directory: "/srv/elsewhere" }]) {
      stubBox({ runs: [about, CHECKER], decisions: [{ ...DECISION, runId: CHECKER.id }] });
      const app = render(<CodingAgentApp />);
      await page();
      await waitFor(() => expect(group("waiting").getByTestId(`coding-agent-run-row-${about.id}`)).toHaveTextContent("Waits for you"));
      expect(items("waiting")).toEqual([about.id]);
      expect(items("running")).toEqual([]);
      fireEvent.click(screen.getByTestId(`coding-agent-details-${about.id}`));
      await screen.findByTestId("coding-agent-run-page");
      expect(screen.getByTestId("coding-decision-entry")).toHaveTextContent("Should the prices include tax?");
      app.unmount();
    }
  });
});

describe("a question of a team that is older than the list", () => {
  it("stands on the page its line opens", async () => {
    stubBox({ teams: [TEAM], decisions: [{ ...DECISION, runId: null, teamId: TEAM.id }], listed: [] });
    render(<CodingAgentApp />);
    await page();
    fireEvent.click(within(await screen.findByTestId(`coding-now-ask-${DECISION.id}`)).getAllByRole("button")[0]);
    await screen.findByTestId("coding-agent-team-page");
    expect(screen.getByTestId("coding-decision-entry")).toHaveTextContent("Should the prices include tax?");
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await page();
    expect(document.activeElement?.closest("[data-item]")).toHaveAttribute("data-item", TEAM.id);
  });
});

describe("Back from what was opened there", () => {
  const scroller = () => document.querySelector<HTMLElement>(".k-main")!;

  it("leads from a run to the same tab and place, with the keyboard on its line", async () => {
    stubBox(everything);
    render(<CodingAgentApp />);
    await page();
    openDone();
    scroller().scrollTop = 240;
    fireEvent.click(screen.getByTestId(`coding-agent-details-${DONE.id}`));
    await screen.findByTestId("coding-pane-item");
    expect(scroller().scrollTop).toBe(0);
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await page();
    expect(screen.getByTestId("coding-tab-now")).toHaveAttribute("aria-selected", "true");
    expect(scroller().scrollTop).toBe(240);
    expect(document.activeElement).toBe(screen.getByTestId(`coding-agent-details-${DONE.id}`));
  });

  it("leads there with Escape too, and from a team's member over its team", async () => {
    stubBox(everything);
    render(<CodingAgentApp />);
    await page();
    fireEvent.click(screen.getByTestId(`coding-agent-live-open-run-${LIVE.id}`));
    fireEvent.keyDown(await screen.findByTestId("coding-pane-item"), { key: "Escape" });
    await page();
    fireEvent.click(screen.getByTestId(`coding-agent-live-open-team-${TEAM.id}`));
    fireEvent.click(await screen.findByTestId("coding-team-task-open-t1"));
    fireEvent.keyDown(await screen.findByTestId("coding-pane-item"), { key: "Escape" });
    expect(await screen.findByTestId("coding-agent-team-page")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId("coding-pane-item"), { key: "Escape" });
    await page();
  });

  it("leads there from another run opened off that one's page, and lets the line go once the settings were opened from it", async () => {
    stubBox({ runs: [DONE, run("run-revw0001", "Review", { reviewOf: DONE.id })] });
    render(<CodingAgentApp />);
    await page();
    openDone();
    scroller().scrollTop = 240;
    fireEvent.click(screen.getByTestId(`coding-agent-details-${DONE.id}`));
    fireEvent.click(await screen.findByTestId("coding-agent-reviewed-by"));
    await screen.findByTestId("coding-agent-review-of");
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await page();
    expect(scroller().scrollTop).toBe(240);

    fireEvent.click(screen.getByTestId(`coding-agent-details-${DONE.id}`));
    await screen.findByTestId("coding-pane-item");
    fireEvent.click(screen.getByTestId("coding-agent-crumb-project"));
    await waitFor(() => expect(screen.queryByTestId("coding-pane-item")).toBeNull());
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await page();
    expect(scroller().scrollTop).toBe(0);
  });

  it("leaves a run that was opened by a link in its project, as before", async () => {
    stubBox(everything);
    render(<CodingAgentApp />);
    await page();
    fireEvent(window, new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: DONE.id } }));
    fireEvent.keyDown(await screen.findByTestId("coding-pane-item"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("coding-pane-item")).toBeNull());
    expect(screen.getByTestId("coding-agent-project-page")).toBeInTheDocument();
  });
});
