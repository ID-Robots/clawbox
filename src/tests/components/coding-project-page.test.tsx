/**
 * A project's page in the Coding Agent app (src/components/coding/ProjectPage.tsx):
 * ONE conversation whose message box starts the work (Talk.tsx), and beside it
 * the overview (Overview.tsx) and whatever run or team is open (RunPage.tsx,
 * CodingTeamPage.tsx, Tell.tsx).
 *
 * Every start, message, answer and stop goes over the route the box always had
 * for it, so what is held here is the request itself: its address and its body.
 * The device is a stub with invented records; the sentences are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { renderOnProjects as render } from "@/tests/helpers/coding-app";
import { Profiler } from "react";
import { translations } from "@/lib/translations";
import CodingAgentApp from "@/components/CodingAgentApp";
import Tell from "@/components/coding/Tell";
import PerProject from "@/components/coding/settings/PerProject";
import { clearDesks } from "@/components/coding/desk";
import { NEW_APP_EVENT, OPEN_CODING_DECISION_EVENT, OPEN_CODING_RUN_EVENT } from "@/lib/ui-events";

const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t }) }));
vi.mock("@/components/TerminalApp", () => ({ default: () => <div data-testid="terminal-mock" /> }));
vi.mock("@/components/VNCApp", () => ({ default: () => <div data-testid="vnc-mock" /> }));

const HOUR = 3_600_000, NOW = Date.now();
const SITE = { folder: "site", directory: "/srv/projects/site", kind: "codeProject", name: "My Site", lastCommit: { subject: "First", date: NOW - HOUR }, onDesktop: true, latestRun: null };
const SHOP = { ...SITE, folder: "shop", directory: "/srv/projects/shop", kind: "folder", name: "My Shop", onDesktop: false };
const RUN = {
  id: "run-base0001", task: "Add a dark mode toggle", directory: SITE.directory, projectId: "site", source: "owner", status: "completed", startedAt: NOW - 2 * HOUR, completedAt: NOW - HOUR,
  summary: "The toggle is in the header.", error: null, numTurns: 4, filesTouched: ["index.html"], permissionDenials: 0, progress: [] as string[],
};
const LIVE = { ...RUN, id: "run-live0001", task: "Draw the harbour map", status: "running", startedAt: NOW - 10 * 60_000, completedAt: null, summary: null, sessionId: "sess-live", filesTouched: [] };
const QUEUED = { ...LIVE, id: "run-wait0001", task: "Translate the menu", status: "queued", sessionId: null, queued: { at: NOW - 60_000, position: 1 } };
const TEAM = {
  id: "team-live0001", goal: "Build the week planner", projectId: "site", directory: SITE.directory, source: "owner", status: "working", plannerRunId: null, branch: null, base: null, runs: [] as unknown[],
  tasks: [{ task_id: "t1", task_description: "The grid", assigned_to: null, status: "in_progress", result: null, depends_on: [], review: null, attempts: 1 }],
  log: [], alerts: 0, error: null, shape: null, finalReview: null, pr: null, createdAt: NOW - HOUR, updatedAt: NOW - 60_000, finishedAt: null,
};
const PR = { phase: "open", number: 12, url: "https://github.com/owner/site/pull/12", branch: "clawbox/run-review01", base: "main", checks: { total: 3, passed: 3, failed: 0, pending: 0 }, detail: null, startedAt: NOW - HOUR, endedAt: null, reviewOk: true, foundBy: "opened" };
const ASKED = {
  id: "dec-merge001", key: "review:run-merge001", kind: "merge", reason: "reviewClean", params: { prNumber: 14, round: 1, maxRounds: 3 }, runId: "run-merge001", teamId: null, taskId: null, projectId: "site",
  ask: "The pull request #14 is green. Merge it now?", unblocks: "Its work lands on main.", askedBy: "box", choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, { id: "leave", label: "Leave it open" }],
  freeText: false, status: "open", createdAt: NOW - 60_000, closedAt: null, closedReason: null, answer: null, outcome: null, effect: "reviewLoop",
};
/** Finished and its pull request waits for the owner: what `ASKED` is about. */
const MERGE = { ...RUN, id: "run-merge001", task: "Sort the recipes", commit: "abc1234def5678", pr: { ...PR, number: 14, url: "https://github.com/owner/site/pull/14" } };

type Json = Record<string, unknown>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let posts: { url: string; body: Json }[];
/** What the box holds, and how it answers a start: a test may change either while the app is up. */
let box: { runs: Json[]; /** The older runs, past the ones the box lists. */ older: Json[]; /** `history?tokens=1`; null: it cannot be read. */ tokens: Json | null; teams: Json[]; decisions: Json[]; projects: Json[]; status: Json; refuse?: { url: string; body: Json; status: number } };

function stubBox(over: Partial<typeof box> = {}) {
  posts = [];
  box = { runs: [], older: [], tokens: null, teams: [], decisions: [], projects: [SITE, SHOP], status: {}, ...over };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString(), path = url.split("?")[0].replace("/setup-api/coding-agent/", ""), method = init?.method ?? "GET";
    if (url === "/setup-api/chat/attachments") { posts.push({ url, body: {} }); return json({ path: "/srv/uploads/picture-1.png" }); }
    if (method !== "GET") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Json;
      posts.push({ url, body });
      if (box.refuse?.url === url) return json(box.refuse.body, box.refuse.status);
      if (path === "run") { const run = { ...LIVE, id: "run-new00001", task: body.task, sessionId: null, startedAt: Date.now() }; box.runs = [run, ...box.runs]; return json({ started: true, queued: false, run }, 202); }
      if (path === "team") { const team = { ...TEAM, id: "team-new0001", goal: body.goal, createdAt: Date.now() }; box.teams = [team, ...box.teams]; return json({ started: true, queued: false, team }, 202); }
      if (path === "message") {
        const messageId = `msg-${posts.length}`;
        box.runs = box.runs.map((r) => (r.id === body.runId ? { ...r, messages: [...(r.messages as Json[] ?? []), { id: messageId, at: Date.now(), text: body.text, deliveredAt: null }] } : r));
        return json({ delivery: "after_tool_call", messageId });
      }
      if (path === "stop") { box.runs = box.runs.map((r) => (r.id === body.runId ? { ...r, status: "stopped", completedAt: Date.now() } : r)); return json({ run: box.runs.find((r) => r.id === body.runId) }); }
      if (path === "team/stop") { box.teams = box.teams.map((x) => (x.id === body.id ? { ...x, status: "stopped" } : x)); return json({ team: box.teams.find((x) => x.id === body.id) }); }
      if (path === "decisions") {
        box.decisions = box.decisions.map((d) => (d.id === body.id ? { ...d, status: "closed", closedAt: Date.now(), closedReason: "answered", answer: { choiceId: body.choice, text: null, by: "owner", via: "app", name: null, at: Date.now() } } : d));
        return json({ decision: box.decisions.find((d) => d.id === body.id), already: false });
      }
      return json({ ok: true });
    }
    if (path === "status") {
      return json({
        enabled: true, ready: true, readiness: { ready: true, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, problems: [] }, running: 1, harnessCommand: "claude-ds", maxTaskChars: 400,
        maxParallelRuns: 3, teamsAtOnce: 2, teamsPerProject: "single", defaultDirectory: "/srv/projects", setupComplete: true, effort: "high", effortLevels: ["low", "high"], reviewPass: false, ...box.status,
      });
    }
    if (path === "runs" && url.includes("?id=")) { const id = new URL(url, "http://box").searchParams.get("id"), one = [...box.runs, ...box.older].find((r) => r.id === id); return one ? json({ run: one }) : json({ error: "no such run" }, 404); }
    if (path === "runs" && url.includes("history=1")) { const asked = new URL(url, "http://box").searchParams, from = Number(asked.get("offset") ?? 0); return json({ runs: box.older.slice(from, from + Number(asked.get("limit"))), total: box.older.length, offset: from }); }
    if (path === "runs") return json({ runs: box.runs });
    if (path === "history") return box.tokens ? json(box.tokens) : json({ error: "no" }, 500);
    if (path === "team") { const id = new URL(url, "http://box").searchParams.get("id"); const one = box.teams.find((x) => x.id === id); return id ? (one ? json({ team: one }) : json({ error: "no such team" }, 404)) : json({ teams: box.teams }); }
    if (path === "projects") return json({ directory: "/srv/projects", projects: box.projects });
    if (path === "decisions") return json({ decisions: box.decisions });
    if (path === "tree") return json({ listing: { path: "", truncated: false, entries: [] } });
    if (path === "git" && url.includes("changes=1")) return json({ changes: { available: true, truncated: false, additions: 4, deletions: 1, files: [{ path: "index.html", status: "modified", additions: 4, deletions: 1 }] }, log: [{ sha: MERGE.commit, subject: "Sort the recipes", date: NOW - HOUR }] });
    if (path === "git" && url.includes("?")) return json({ git: { branch: "main", commits: 3, remote: null, lastCommit: SITE.lastCommit } });
    if (path === "git") return json({ installed: true, connected: true, login: "owner", loginCommand: "gh auth login" });
    return json({ error: "unexpected" }, 404);
  }));
}
const posted = (path: string) => posts.filter((p) => p.url === `/setup-api/coding-agent/${path}`).map((p) => p.body);

beforeEach(() => { clearDesks(); });
afterEach(() => { vi.unstubAllGlobals(); });

async function open(folder = "site") {
  fireEvent.click(await screen.findByTestId(`coding-agent-project-open-${folder}`));
  await screen.findByTestId("coding-talk");
}
const box$ = () => screen.getByTestId("coding-write-text") as HTMLTextAreaElement;
const write = (text: string) => fireEvent.change(box$(), { target: { value: text } });
const send = () => fireEvent.click(screen.getByTestId("coding-write-send"));
const says = () => screen.getByTestId("coding-write-says");
const way = (value: string) => fireEvent.change(screen.getByTestId("coding-write-way"), { target: { value } });
const talk = () => within(screen.getByTestId("coding-talk-log"));
const overview = () => within(screen.getByTestId("coding-overview"));
const openDone = async () => {
  const fold = await screen.findByTestId("coding-overview-done-open");
  if (fold.getAttribute("aria-expanded") !== "true") fireEvent.click(fold);
};

describe("the message box: what is said there starts over the route that was always there", () => {
  it("starts a run on a plain sentence, having said that it will", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open();
    expect(screen.getByTestId("coding-write-send")).toBeDisabled();
    write("Make the buttons larger");
    expect(says()).toHaveTextContent(t("codingAgent.app.sayRun"));
    send();
    await waitFor(() => expect(posted("run")).toEqual([{ task: "Make the buttons larger", projectId: "site" }]));
    expect(posted("team")).toEqual([]);
    expect(posted("message")).toEqual([]);
    // What was said stands in the talk with the job it became, once, and the box is empty for the next word.
    await waitFor(() => expect(talk().getByTestId("coding-talk-item-run-new00001")).toBeInTheDocument());
    expect(talk().getAllByTestId("coding-talk-you")).toHaveLength(1);
    expect(box$()).toHaveValue("");
    // And the overview has it under Working.
    expect(overview().getByTestId("coding-agent-live-run-run-new00001")).toBeInTheDocument();
  });

  it("names a folder of the owner's by its directory, and sends its pictures with the task", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open("shop");
    fireEvent.change(screen.getByTestId("coding-write-file"), { target: { files: [new File(["x"], "plan.png", { type: "image/png" })] } });
    expect(await screen.findByTestId("coding-write-pictures")).toBeInTheDocument();
    write("Build the page in this picture");
    await waitFor(() => expect(screen.getByTestId("coding-write-send")).toBeEnabled());
    send();
    await waitFor(() => expect(posted("run")).toEqual([{ task: "Build the page in this picture", directory: SHOP.directory, inputs: ["/srv/uploads/picture-1.png"] }]));
    await waitFor(() => expect(screen.queryByTestId("coding-write-pictures")).toBeNull());
  });

  it("pastes the text where a picture of it comes along, and a picture alone as a picture", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open();
    const files = [new File(["x"], "cells.png", { type: "image/png" })];
    // Not held back: the browser puts the text in the box.
    expect(fireEvent.paste(box$(), { clipboardData: { files, getData: () => "Name\tPrice" } })).toBe(true);
    expect(screen.queryByTestId("coding-write-pictures")).toBeNull();
    expect(fireEvent.paste(box$(), { clipboardData: { files, getData: () => "" } })).toBe(false);
    expect(await screen.findByTestId("coding-write-pictures")).toBeInTheDocument();
  });

  it("says that a file which is no picture was left out, also where a picture came with it", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open();
    fireEvent.change(screen.getByTestId("coding-write-file"), { target: { files: [new File(["x"], "map.png", { type: "image/png" }), new File(["x"], "plan.pdf", { type: "application/pdf" })] } });
    expect(await screen.findByText(t("codingAgent.planner.imageOnly"))).toBeInTheDocument();
    expect(within(screen.getByTestId("coding-write-pictures")).getAllByRole("listitem")).toHaveLength(1);
  });

  it.each([[5, "“Page 1”, “Page 2”, “Page 3”, “Page 4”, and “Page 5”."], [7, "“Page 1”, “Page 2”, “Page 3”, “Page 4”, “Page 5” and 2 more."]])("says how many more are ready past the ones it names: %i", async (n, names) => {
    stubBox({ runs: Array.from({ length: n }, (_, i) => ({ ...RUN, id: `run-page000${i}`, task: `Page ${i + 1}`, completedAt: NOW - (i + 1) * 60_000, finishSteps: { verdict: "passed", steps: [] } })) });
    render(<CodingAgentApp />);
    await open();
    write("What is ready?");
    send();
    expect(await talk().findByText(t("codingAgent.app.answerReady", { tasks: "" }).replace(/\.$/, "") + names)).toBeInTheDocument();
  });

  it("does not offer to start a question passed on that is too long for a task, and says by how much", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open();
    write(`${"a".repeat(406)}?`);
    send();
    fireEvent.click(await talk().findByTestId("coding-talk-ask-agent"));
    const plan = within(await screen.findByTestId("coding-plan"));
    expect(plan.getByTestId("coding-plan-start")).toBeDisabled();
    expect(plan.getByText(t("codingAgent.app.instructionsOver", { n: 7 }))).toBeInTheDocument();
    // Given back, it can be made shorter.
    fireEvent.click(plan.getByTestId("coding-plan-drop"));
    expect(box$().value).toHaveLength(407);
  });

  it.each([["queued", "codingAgent.app.queuedRun"], ["working", "codingAgent.app.startedTeam"]])("says of a team on record whether it waits its turn or works: %s", async (status, says) => {
    stubBox({ teams: [{ ...TEAM, status }] });
    render(<CodingAgentApp />);
    await open();
    expect(await talk().findByText(t(says))).toBeInTheDocument();
  });

  it("starts a team where a team is chosen", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open();
    write("Build a shop with a basket");
    way("team");
    expect(says()).toHaveTextContent(t("codingAgent.app.sayTeam"));
    send();
    await waitFor(() => expect(posted("team")).toEqual([{ goal: "Build a shop with a basket", projectId: "site" }]));
    expect(posted("run")).toEqual([]);
    await waitFor(() => expect(overview().getByTestId("coding-agent-live-team-team-new0001")).toBeInTheDocument());
  });

  it("shows several jobs as a plan first: nothing starts until Start, one agent can do it instead, and Not now gives the words back", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open();
    const big = "- Let people comment\n- Mail the owner\n- List the newest";
    write(big);
    expect(says()).toHaveTextContent(t("codingAgent.app.sayPlan"));
    send();
    const plan = await screen.findByTestId("coding-plan");
    expect(plan).toHaveAttribute("data-as", "team");
    expect(posts).toEqual([]);
    fireEvent.click(within(plan).getByTestId("coding-plan-swap"));
    expect(screen.getByTestId("coding-plan")).toHaveAttribute("data-as", "run");
    fireEvent.click(screen.getByTestId("coding-plan-drop"));
    expect(screen.queryByTestId("coding-plan")).toBeNull();
    expect(box$()).toHaveValue(big);
    expect(posts).toEqual([]);

    send();
    fireEvent.click(await screen.findByTestId("coding-plan-start"));
    await waitFor(() => expect(posted("team")).toEqual([{ goal: big, projectId: "site" }]));
    expect(posted("run")).toEqual([]);
  });

  it("says what Send will do again once somebody else is picked after a refusal, and says it of the box by a name with a space too", async () => {
    stubBox({ projects: [{ ...SITE, folder: "my site" }], runs: [{ ...LIVE, projectId: "my site" }], refuse: { url: "/setup-api/coding-agent/message", body: { error: "The run is over.", kind: "invalid" }, status: 409 } });
    render(<CodingAgentApp />);
    await open("my site");
    write("Use the house orange");
    way(`tell:${LIVE.id}`);
    expect(box$()).toHaveAccessibleDescription(t("codingAgent.app.sayTell", { task: LIVE.task }));
    send();
    await waitFor(() => expect(says()).toHaveTextContent("The run is over."));
    way("team");
    expect(says()).toHaveTextContent(t("codingAgent.app.sayTeam"));
    expect(says()).not.toHaveTextContent("The run is over.");
  });

  it("loses no word of a plan that waits: another plan, a question passed on and Not now put what it held back in the box", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open();
    const first = "- Let people comment\n- Mail the owner", second = "- Count the visits\n- Draw them";
    fireEvent.change(screen.getByTestId("coding-write-file"), { target: { files: [new File(["x"], "plan.png", { type: "image/png" })] } });
    await waitFor(() => expect(within(screen.getByTestId("coding-write-pictures")).getByRole("listitem")).not.toHaveAttribute("aria-busy"));
    write(first);
    send();
    expect(await screen.findByTestId("coding-plan")).toHaveTextContent("Mail the owner");
    expect(screen.queryByTestId("coding-write-pictures")).toBeNull();
    // Another one takes its place: the first is in the box again, its picture too.
    write(second);
    fireEvent.click(screen.getByTestId("coding-write-plan"));
    expect(screen.getByTestId("coding-plan")).toHaveTextContent("Count the visits");
    expect(box$()).toHaveValue(first);
    expect(within(screen.getByTestId("coding-write-pictures")).getAllByRole("listitem")).toHaveLength(1);
    // Not now, with something in the box: both are there.
    fireEvent.click(screen.getByTestId("coding-plan-drop"));
    expect(screen.queryByTestId("coding-plan")).toBeNull();
    expect(box$()).toHaveValue(`${second}\n\n${first}`);
    expect(within(screen.getByTestId("coding-write-pictures")).getAllByRole("listitem")).toHaveLength(1);
    expect([...posted("run"), ...posted("team")]).toEqual([]);
  });

  it("puts a waiting plan back in the box when an agent is sent to find an answer instead", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open();
    write("Why is the header blue?");
    send();
    await talk().findByText(t("codingAgent.app.answerUnknown"));
    const big = "- Let people comment\n- Mail the owner";
    write(big);
    send();
    await screen.findByTestId("coding-plan");
    write("Half a");
    fireEvent.click(screen.getByTestId("coding-talk-ask-agent"));
    expect(screen.getByTestId("coding-plan")).toHaveTextContent("Why is the header blue?");
    expect(box$()).toHaveValue(`${big}\n\nHalf a`);
    expect(posts).toEqual([]);
  });

  it("gives a refused start back with its picture when more was written meanwhile", async () => {
    stubBox({ refuse: { url: "/setup-api/coding-agent/run", body: { error: "The disk is full." }, status: 507 } });
    render(<CodingAgentApp />);
    await open();
    fireEvent.change(screen.getByTestId("coding-write-file"), { target: { files: [new File(["x"], "plan.png", { type: "image/png" })] } });
    await waitFor(() => expect(within(screen.getByTestId("coding-write-pictures")).getByRole("listitem")).not.toHaveAttribute("aria-busy"));
    write("Build this page");
    send();
    write("And a map");
    await talk().findByText(/The disk is full\./);
    expect(box$()).toHaveValue("Build this page\n\nAnd a map");
    expect(within(screen.getByTestId("coding-write-pictures")).getAllByRole("listitem")).toHaveLength(1);
  });

  it("gives a word to the run at work, chosen by hand or by its name, and starts nothing new", async () => {
    stubBox({ runs: [LIVE] });
    render(<CodingAgentApp />);
    await open();
    write("Use the house orange");
    way(`tell:${LIVE.id}`);
    expect(says()).toHaveTextContent(t("codingAgent.app.sayTell", { task: LIVE.task }));
    send();
    await waitFor(() => expect(posted("message")).toEqual([{ runId: LIVE.id, text: "Use the house orange" }]));
    // It says when the run reads it, and the box is empty.
    expect(await talk().findByText(new RegExp(t("codingAgent.app.toldSoon")))).toBeInTheDocument();
    expect(box$()).toHaveValue("");
    // Its own name in the sentence is enough, and that is said before it goes.
    write("Make the harbour larger");
    expect(says()).toHaveTextContent(t("codingAgent.app.sayTell", { task: LIVE.task }));
    send();
    await waitFor(() => expect(posted("message")).toHaveLength(2));
    expect(posted("run")).toEqual([]);
  });

  it("keeps a picture that is added while a word is on its way", async () => {
    stubBox({ runs: [LIVE] });
    let arrive = () => {};
    const answer = globalThis.fetch, held = new Promise<void>((resolve) => { arrive = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => { if (input.toString().endsWith("/message")) await held; return answer(input, init); }));
    render(<CodingAgentApp />);
    await open();
    write("Use the house orange");
    way(`tell:${LIVE.id}`);
    send();
    fireEvent.change(screen.getByTestId("coding-write-file"), { target: { files: [new File(["x"], "map.png", { type: "image/png" })] } });
    await screen.findByTestId("coding-write-pictures");
    arrive();
    await waitFor(() => expect(box$()).toHaveValue(""));
    expect(within(screen.getByTestId("coding-write-pictures")).getByRole("button", { name: t("codingAgent.planner.imageRemove", { name: "map.png" }) })).toBeInTheDocument();
  });

  it("answers a question from the project's own records, in place, and starts nothing", async () => {
    stubBox({ runs: [LIVE] });
    render(<CodingAgentApp />);
    await open();
    write("What is working?");
    expect(says()).toHaveTextContent(t("codingAgent.app.sayAsk"));
    send();
    expect(await talk().findByText(new RegExp(LIVE.task + ".*", "s"), { selector: ".co-boxsaid > p" })).toBeInTheDocument();
    // One the records do not answer is not guessed at: it can be passed on.
    write("Why is the header blue?");
    send();
    expect(await talk().findByText(t("codingAgent.app.answerUnknown"))).toBeInTheDocument();
    fireEvent.click(screen.getAllByTestId("coding-talk-ask-agent").at(-1)!);
    expect(await screen.findByTestId("coding-plan")).toHaveAttribute("data-as", "run");
    expect(posts).toEqual([]);
  });

  it("says why the box refused a start, and gives the words back", async () => {
    stubBox({ refuse: { url: "/setup-api/coding-agent/run", body: { error: "The folder is not there any more.", kind: "not_found" }, status: 404 } });
    render(<CodingAgentApp />);
    await open();
    write("Make the buttons larger");
    send();
    expect(await talk().findByText(/The folder is not there any more\./)).toBeInTheDocument();
    expect(box$()).toHaveValue("Make the buttons larger");
  });

  it("answers what the project used with the box's own total, not the sum of the tasks listed here, and says so when it cannot be read", async () => {
    stubBox({
      runs: [{ ...RUN, tokensUsed: 2_000 }],
      tokens: { projects: [{ kind: "folder", project: "site", directory: "/srv/elsewhere/site", tokens: 9_000_000, runs: 1 }, { kind: "codeProject", project: "site", directory: SITE.directory, tokens: 1_240_000, runs: 40 }], runs: [] },
    });
    render(<CodingAgentApp />);
    await open();
    write("How many tokens so far?");
    send();
    expect(await talk().findByText(t("codingAgent.app.answerTokens", { n: "1.2M" }))).toBeInTheDocument();
    box.tokens = null;
    write("And the tokens now?");
    await waitFor(() => expect(screen.getByTestId("coding-write-send")).toBeEnabled());
    send();
    expect(await talk().findByText(t("codingAgent.app.tokensUnread"))).toBeInTheDocument();
    // Nothing used is an answer of its own.
    box.tokens = { projects: [], runs: [] };
    write("Any tokens at all?");
    await waitFor(() => expect(screen.getByTestId("coding-write-send")).toBeEnabled());
    send();
    expect(await talk().findByText(t("codingAgent.app.tokensNone"))).toBeInTheDocument();
    expect(posts).toEqual([]);
  });

  it("offers a word to a paused task the box still lists, not to an older one: picked by hand or named in the words", async () => {
    const HELD = { ...LIVE, id: "run-held0001", task: "Paint the garden fence", status: "paused" }, GONE = { ...LIVE, id: "run-gone0001", task: "Polish the wooden stairs", status: "paused", startedAt: NOW - 90 * HOUR };
    stubBox({ runs: [HELD, RUN], older: [GONE] });
    render(<CodingAgentApp />);
    await open();
    await openDone();
    fireEvent.click(await screen.findByTestId("coding-agent-show-older"));
    await screen.findByTestId(`coding-agent-live-run-${GONE.id}`);
    const picker = screen.getByTestId("coding-write-way") as HTMLSelectElement;
    const ways = () => within(picker).getAllByRole("option").map((option) => (option as HTMLOptionElement).value);
    expect(ways()).toContain(`tell:${HELD.id}`);
    expect(ways()).not.toContain(`tell:${GONE.id}`);
    write("The garden should be green");
    expect(picker).toHaveValue(`tell:${HELD.id}`);
    write("The stairs should be darker");
    expect(picker).toHaveValue("run");
    send();
    await waitFor(() => expect(posted("run")).toEqual([{ task: "The stairs should be darker", projectId: "site" }]));
    expect(posted("message")).toEqual([]);
  });

  it("takes back a word meant for a task that became an older one meanwhile", async () => {
    const HELD = { ...LIVE, id: "run-held0001", task: "Paint the garden fence", status: "paused" };
    stubBox({ runs: [HELD, RUN] });
    const { unmount } = render(<CodingAgentApp />);
    await open();
    write("Make it blue");
    way(`tell:${HELD.id}`);
    expect(screen.getByTestId("coding-write-way")).toHaveValue(`tell:${HELD.id}`);
    unmount();
    box.runs = [RUN];
    box.older = [HELD];
    render(<CodingAgentApp />);
    await open();
    await openDone();
    fireEvent.click(await screen.findByTestId("coding-agent-show-older"));
    await screen.findByTestId(`coding-agent-live-run-${HELD.id}`);
    expect(box$()).toHaveValue("Make it blue");
    expect(screen.getByTestId("coding-write-way")).toHaveValue("run");
  });

  it("keeps what a team was told under its team, once, over a reload, and nothing the members or the box wrote", async () => {
    const WORKER = {
      ...LIVE, id: "run-work0001", task: "The grid of the planner", source: "agent", directory: `${SITE.directory}/.clawbox/worktrees/t1-1`, team: { id: TEAM.id, role: "worker", taskId: "t1" },
      messages: [
        { id: "msg-box", at: NOW - 50_000, text: "[from ClawBox] Look in your own copy.", deliveredAt: NOW, from: "box" },
        { id: "msg-mate", at: NOW - 40_000, text: "[from reviewer run-abcd1234] The grid is off by one.", deliveredAt: NOW },
      ],
    };
    stubBox({ runs: [WORKER], teams: [{ ...TEAM, tasks: [{ ...TEAM.tasks[0], assigned_to: WORKER.id }], runs: [{ id: WORKER.id, role: "worker", taskId: "t1" }] }] });
    const said = () => talk().getAllByTestId("coding-talk-you").map((el) => el.querySelector("p")!.lastChild!.textContent);
    const { unmount } = render(<CodingAgentApp />);
    await open();
    expect(said()).toEqual([TEAM.goal]);
    write("Weeks start on Monday");
    way(`tell:${WORKER.id}`);
    send();
    await waitFor(() => expect(posted("message")).toEqual([{ runId: WORKER.id, text: "Weeks start on Monday" }]));
    expect(await talk().findByText(new RegExp(t("codingAgent.app.toldSoon")))).toBeInTheDocument();
    expect(said()).toEqual([TEAM.goal, "Weeks start on Monday"]);
    unmount();

    // What only this window knew is gone with it.
    clearDesks();
    render(<CodingAgentApp />);
    await open();
    expect(said()).toEqual([TEAM.goal, "Weeks start on Monday"]);
    expect(talk().getAllByTestId("coding-talk-you")[1]).toHaveTextContent(t("codingAgent.app.toldTo", { task: `${TEAM.goal}: The grid` }));
    expect(talk().getByTestId(`coding-talk-item-${TEAM.id}`)).toBeInTheDocument();
    expect(talk().queryByTestId(`coding-talk-item-${WORKER.id}`)).toBeNull();
    expect(talk().getAllByTestId(/^coding-talk-item-/)).toHaveLength(1);
  });

  it("shows the crab, name, model and effort over what the assistant told a run, and the owner's words as before", async () => {
    const at = NOW - 60_000, messages = [
      { id: "m-old00001", at, text: "Larger", deliveredAt: NOW },
      { id: "m-own00001", at: at + 1, text: "In blue", deliveredAt: NOW, from: "person" },
      { id: "m-crab0001", at: at + 2, text: "Keep the header", deliveredAt: null, from: "assistant", model: "claude-opus-5-6", effort: "xhigh" },
      { id: "m-crab0002", at: at + 3, text: "And the footer", deliveredAt: NOW, from: "assistant" },
    ];
    stubBox({ runs: [{ ...LIVE, messages }], status: { assistantName: "Clawd" } });
    render(<CodingAgentApp />);
    await open();
    const [said, bare] = await talk().findAllByTestId("coding-talk-assistant");
    expect(said).toHaveAccessibleName(t("codingAgent.app.assistantSaid", { name: "Clawd" }));
    expect(said.querySelector("img")).toHaveAttribute("src", "/clawbox-crab.png");
    expect(said).toHaveTextContent(`Clawd · Opus 5.6 · Very high${t("codingAgent.app.toldTo", { task: LIVE.task })} · ${t("codingAgent.app.toldWaits")}Keep the header`);
    // What is not known is left out.
    expect(bare).toHaveTextContent(`Clawd${t("codingAgent.app.toldTo", { task: LIVE.task })}And the footer`);
    for (const one of [said, bare]) expect(one).not.toHaveTextContent(t("codingAgent.app.youSaid"));
    // Without a sender, from before, and a person's: the same bubble.
    const yours = talk().getAllByTestId("coding-talk-you").slice(1);
    expect(yours.map((el) => el.querySelector("p")!.textContent)).toEqual(["Larger", "In blue"].map((text) => `${t("codingAgent.app.youSaid")} ${text}`));
    // The task's own page names the same sender.
    fireEvent.click(talk().getByTestId(`coding-talk-open-${LIVE.id}`));
    const list = await screen.findByTestId("coding-tell-told"), told = within(list).getAllByRole("listitem");
    expect(within(list).getByRole("heading")).toHaveTextContent(t("codingAgent.app.toldBoth"));
    expect(told.map((el) => Boolean(el.querySelector("img")))).toEqual([false, false, true, true]);
    expect(told[2]).toHaveTextContent("Clawd · Opus 5.6 · Very high");
  });

  it("keeps what the assistant or a person told a team, also where it begins as a member's message does", async () => {
    const text = "[from reviewer run-abcd1234] The grid is off by one.";
    const WORKER = {
      ...LIVE, id: "run-work0001", task: "The grid of the planner", source: "agent", directory: `${SITE.directory}/.clawbox/worktrees/t1-1`, team: { id: TEAM.id, role: "worker", taskId: "t1" },
      messages: [
        { id: "msg-mate", at: NOW - 40_000, text, deliveredAt: NOW },
        { id: "msg-crab", at: NOW - 30_000, text, deliveredAt: NOW, from: "assistant", model: "claude-opus-5-6", effort: "xhigh" },
        { id: "msg-own", at: NOW - 20_000, text, deliveredAt: NOW, from: "person" },
      ],
    };
    stubBox({ runs: [WORKER], teams: [{ ...TEAM, tasks: [{ ...TEAM.tasks[0], assigned_to: WORKER.id }], runs: [{ id: WORKER.id, role: "worker", taskId: "t1" }] }] });
    render(<CodingAgentApp />);
    await open();
    expect(await talk().findByTestId("coding-talk-assistant")).toHaveTextContent(text);
    expect(talk().getAllByTestId("coding-talk-you").slice(1).map((el) => el.querySelector("p")!.lastChild!.textContent)).toEqual([text]);
    fireEvent.click(talk().getByTestId(`coding-talk-open-${TEAM.id}`));
    const told = within(await screen.findByTestId("coding-tell-told")).getAllByRole("listitem");
    expect(told.map((el) => Boolean(el.querySelector("img")))).toEqual([true, false]);
  });

  it("draws a team of one agent as one job, with what its agent was told", async () => {
    // One task runs as an ordinary run: the team names it, the run says nothing of a team.
    const ONE = { ...LIVE, id: "run-only0001", task: "The grid of the planner", source: "agent", messages: [{ id: "msg-own", at: NOW - 40_000, text: "Weeks start on Monday", deliveredAt: NOW }] };
    stubBox({ runs: [ONE], teams: [{ ...TEAM, singleRun: true, tasks: [{ ...TEAM.tasks[0], assigned_to: ONE.id }], runs: [{ id: ONE.id, role: "worker", taskId: "t1" }] }] });
    render(<CodingAgentApp />);
    await open();
    expect(await talk().findAllByTestId(/^coding-talk-item-/)).toHaveLength(1);
    expect(talk().getByTestId(`coding-talk-item-${TEAM.id}`)).toBeInTheDocument();
    expect(talk().getByText("Weeks start on Monday")).toBeInTheDocument();
    expect([...screen.getByTestId("coding-write-way").querySelectorAll("option")].filter((one) => one.value === `tell:${ONE.id}`)).toHaveLength(1);
  });

  it("starts nothing while the agent is off or not ready, and says so before Send is pressed", async () => {
    stubBox({ status: { enabled: false } });
    render(<CodingAgentApp />);
    await open();
    write("Make the buttons larger");
    expect(says()).toHaveTextContent(t("codingAgent.app.sayOff"));
    expect(screen.getByTestId("coding-write-send")).toBeDisabled();
    expect(screen.getByTestId("coding-write-plan")).toBeDisabled();
    fireEvent.keyDown(box$(), { key: "Enter" });
    expect(posts).toEqual([]);
  });

  it("says how many are ahead when the job would wait its turn, and stops a text longer than the box takes", async () => {
    stubBox({ runs: [LIVE], status: { maxParallelRuns: 1 } });
    render(<CodingAgentApp />);
    await open();
    write("Paint it green");
    expect(says()).toHaveTextContent(t("codingAgent.app.sayWaits", { n: 1 }));
    write("x".repeat(403));
    expect(says()).toHaveTextContent(t("codingAgent.app.instructionsOver", { n: 3 }));
    expect(screen.getByTestId("coding-write-send")).toBeDisabled();
  });

  it("sends on Enter, not on Shift and Enter, and opens the chat's Create card for what it has no field for", async () => {
    stubBox();
    const cards: unknown[] = [];
    const onCard = (e: Event) => cards.push((e as CustomEvent).detail);
    window.addEventListener(NEW_APP_EVENT, onCard);
    try {
      render(<CodingAgentApp />);
      await open();
      write("Make the buttons larger");
      fireEvent.keyDown(box$(), { key: "Enter", shiftKey: true });
      expect(posts).toEqual([]);
      fireEvent.keyDown(box$(), { key: "Enter" });
      await waitFor(() => expect(posted("run")).toHaveLength(1));
      fireEvent.click(screen.getByTestId("coding-write-more"));
      fireEvent.click(await screen.findByTestId("coding-agent-project-start-team"));
      expect(cards).toEqual([expect.objectContaining({ project: SITE.directory, team: true })]);
    } finally {
      window.removeEventListener(NEW_APP_EVENT, onCard);
    }
  });

  it("keeps a half-written message, its picture and what Send does, each project its own, through another page and a closed window", async () => {
    stubBox({ runs: [LIVE] });
    const { unmount } = render(<CodingAgentApp />);
    await open();
    fireEvent.change(screen.getByTestId("coding-write-file"), { target: { files: [new File(["x"], "plan.png", { type: "image/png" })] } });
    await screen.findByTestId("coding-write-pictures");
    write("A page for the harb");
    way("team");
    // To the settings, to another project, and back.
    fireEvent.click(screen.getByTestId("coding-agent-project-settings"));
    await screen.findByTestId("coding-agent-embedded-settings");
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    expect(await screen.findByTestId("coding-write-text")).toHaveValue("A page for the harb");
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await open("shop");
    expect(box$()).toHaveValue("");
    expect(screen.queryByTestId("coding-write-pictures")).toBeNull();
    write("The shop's own words");
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await open("site");
    expect(box$()).toHaveValue("A page for the harb");
    // The word to one job is kept the same way.
    fireEvent.click(overview().getByTestId(`coding-agent-live-open-run-${LIVE.id}`));
    fireEvent.change(await screen.findByTestId("coding-tell-text"), { target: { value: "Use bl" } });
    unmount();

    render(<CodingAgentApp />);
    await open("site");
    expect(box$()).toHaveValue("A page for the harb");
    expect(screen.getByTestId("coding-write-way")).toHaveValue("team");
    expect(screen.getByTestId("coding-write-pictures")).toBeInTheDocument();
    fireEvent.click(overview().getByTestId(`coding-agent-live-open-run-${LIVE.id}`));
    expect(await screen.findByTestId("coding-tell-text")).toHaveValue("Use bl");
    expect(posts.filter((p) => p.url.includes("coding-agent"))).toEqual([]);
  });
});

describe("a job by its title and subtitle (TASK-4089)", () => {
  const BRIEF = "TASK-4078, repo acme/webshop, base origin/beta (tip a03209764 or newer)";
  const run = { ...LIVE, task: `${BRIEF}\nDraw it.`, source: "agent", title: "Visitors see the harbour map", subtitle: "Until now it was a list" };
  const team = { ...TEAM, goal: `${BRIEF}\nPlan it.`, source: "agent", title: "The week is on one page", subtitle: "Nobody has to scroll" };

  it("stands under both in the conversation and the overview, and a word finds it by its title", async () => {
    stubBox({ runs: [run], teams: [team] });
    render(<CodingAgentApp />);
    await open();
    for (const [place, id] of [[talk(), `coding-talk-item-${run.id}`], [overview(), `coding-agent-live-run-${run.id}`]] as const) {
      const line = await place.findByTestId(id);
      expect(line).toHaveTextContent("Visitors see the harbour map");
      expect(line).toHaveTextContent("Until now it was a list");
    }
    for (const [place, id] of [[talk(), `coding-talk-item-${team.id}`], [overview(), `coding-agent-live-team-${team.id}`]] as const) {
      const line = await place.findByTestId(id);
      expect(line).toHaveTextContent("The week is on one page");
      expect(line).toHaveTextContent("Nobody has to scroll");
    }
    expect(screen.getByTestId("coding-agent-project-page")).not.toHaveTextContent(/TASK-4078|a03209764/);
    write("Make the harbour larger");
    expect(says()).toHaveTextContent("Visitors see the harbour map");
    write("What are you working on?");
    send();
    await waitFor(() => expect(talk().getByTestId("coding-talk-box")).toHaveTextContent("“The week is on one page” and “Visitors see the harbour map”"));
  });
});

describe("the overview: each thing in one group", () => {
  const READY_PR = { ...RUN, id: "run-ready001", task: "Show the cooking time", pr: PR };
  const READY_CHECKED = { ...RUN, id: "run-ready002", task: "Print a recipe", finishSteps: { verdict: "passed", checkedAt: NOW - HOUR, steps: [] } };
  const FAILED = { ...RUN, id: "run-failed01", task: "Import the old menu", status: "failed", error: "It stopped." };
  const MERGED = { ...RUN, id: "run-merged01", task: "Change the logo", pr: { ...PR, phase: "merged", endedAt: NOW - HOUR } };
  const PAUSED = { ...LIVE, id: "run-paused01", task: "Count the spoons", status: "paused" };
  const full = () => stubBox({ runs: [LIVE, QUEUED, PAUSED, READY_PR, READY_CHECKED, FAILED, MERGED, MERGE], teams: [TEAM], decisions: [ASKED] });
  const rowsIn = (el: HTMLElement) => [...el.querySelectorAll("li[data-item]")].map((li) => li.getAttribute("data-item"));

  it("puts what waits, what is ready, what is worked on with the queue marked Next, and the rest under Done", async () => {
    full();
    render(<CodingAgentApp />);
    await open();
    const waiting = await screen.findByTestId("coding-decision-open");
    expect(within(waiting).getByRole("heading")).toHaveTextContent(`${t("codingAgent.app.waiting")} 1`);
    expect(within(waiting).getAllByTestId("coding-decision-entry")).toHaveLength(1);

    const ready = screen.getByTestId("coding-overview-ready");
    expect(within(ready).getByRole("heading")).toHaveTextContent(`${t("codingAgent.app.ready")} 2`);
    expect(rowsIn(ready).sort()).toEqual([READY_PR.id, READY_CHECKED.id]);

    const working = screen.getByTestId("coding-agent-live-agents");
    expect(within(working).getByRole("heading")).toHaveTextContent(`${t("codingAgent.app.working")} 4`);
    // At work first, then what is held, and what waits its turn last: that one alone is marked Next.
    expect(rowsIn(working)).toEqual([TEAM.id, LIVE.id, PAUSED.id, QUEUED.id]);
    const next = within(working).getAllByText(t("codingAgent.app.nextTag"));
    expect(next).toHaveLength(1);
    expect(screen.getByTestId(`coding-agent-live-run-${QUEUED.id}`)).toContainElement(next[0]);

    // Done is folded, says how many, and holds the failed and the merged ones.
    const done = screen.getByTestId("coding-overview-done-open");
    expect(done).toHaveAttribute("aria-expanded", "false");
    expect(done).toHaveTextContent(`${t("codingAgent.app.done")} 2`);
    fireEvent.click(done);
    expect(rowsIn(await screen.findByTestId("coding-agent-runs")).sort()).toEqual([FAILED.id, MERGED.id]);
    // No line stands in two groups.
    const all = rowsIn(screen.getByTestId("coding-overview"));
    expect(new Set(all).size).toBe(all.length);
  });

  it("answers a question from there, and shows it in no second place: not in the talk, not as a row, not on the first page", async () => {
    full();
    render(<CodingAgentApp />);
    await screen.findByTestId("coding-agent-project-site");
    await waitFor(() => expect(screen.getByTestId("coding-agent-project-site")).toHaveTextContent(t("codingAgent.app.waits", { n: 1 })));
    expect(screen.queryByTestId("coding-decision-entry")).toBeNull();
    await open();
    expect(await screen.findAllByTestId("coding-decision-entry")).toHaveLength(1);
    expect(screen.getAllByTestId("coding-decision-choice-mergeNow")).toHaveLength(1);
    // What it is about has no row of its own meanwhile; the talk only says that it waits.
    expect(overview().queryByTestId(`coding-agent-run-row-${MERGE.id}`)).toBeNull();
    const said = talk().getByTestId(`coding-talk-item-${MERGE.id}`);
    expect(said).toHaveTextContent(t("codingAgent.app.waitsForYou"));
    expect(within(said).queryByRole("button", { name: /Merge/ })).toBeNull();

    fireEvent.click(screen.getByTestId("coding-decision-choice-mergeNow"));
    await waitFor(() => expect(posted("decisions")).toEqual([{ id: ASKED.id, choice: "mergeNow", text: null, via: "app" }]));
    // Answered: nothing waits, and the run it was about is ready to be looked at again.
    await waitFor(() => expect(screen.queryByTestId("coding-decision-open")).toBeNull());
    expect(within(screen.getByTestId("coding-overview-ready")).getByTestId(`coding-agent-run-row-${MERGE.id}`)).toBeInTheDocument();
    expect(talk().getByTestId(`coding-talk-item-${MERGE.id}`)).not.toHaveTextContent(t("codingAgent.app.waitsForYou"));
  });

  it("moves the question onto the page of what it is about while that is open, and back", async () => {
    full();
    render(<CodingAgentApp />);
    await open();
    fireEvent.click(await screen.findByTestId("coding-decision-open-run"));
    const item = await screen.findByTestId("coding-pane-item");
    expect(within(item).getByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", MERGE.id);
    const entries = screen.getAllByTestId("coding-decision-entry");
    expect(entries).toHaveLength(1);
    expect(item).toContainElement(entries[0]);
    fireEvent.click(screen.getByTestId("coding-pane-back"));
    expect(screen.getAllByTestId("coding-decision-entry")).toHaveLength(1);
    expect(screen.getByTestId("coding-overview")).toContainElement(screen.getByTestId("coding-decision-entry"));
  });

  it("finds a finished task by its words, and shows more than the first ones on request", async () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ ...FAILED, id: `run-many${String(i).padStart(4, "0")}`, task: `Try number ${i}`, completedAt: NOW - (i + 1) * HOUR }));
    stubBox({ runs: many });
    render(<CodingAgentApp />);
    await open();
    // With nothing else in the project it stands open.
    await waitFor(() => expect(screen.getByTestId("coding-overview-done-open")).toHaveAttribute("aria-expanded", "true"));
    const done = () => screen.getByTestId("coding-agent-runs");
    await waitFor(() => expect(rowsIn(done())).toHaveLength(10));
    fireEvent.click(screen.getByTestId("coding-agent-runs-more"));
    expect(rowsIn(done())).toHaveLength(14);
    const find = screen.getByTestId("coding-agent-find");
    fireEvent.change(find.matches("input") ? find : find.querySelector("input")!, { target: { value: "number 13" } });
    await waitFor(() => expect(rowsIn(done())).toEqual(["run-many0013"]));
  });

  it("says that nothing is here yet, once, in a project nobody has worked in", async () => {
    stubBox();
    render(<CodingAgentApp />);
    await open();
    expect(await screen.findByTestId("coding-talk-empty")).toBeInTheDocument();
    expect(screen.getAllByTestId("coding-agent-runs-empty")).toHaveLength(1);
    expect(screen.queryByTestId("coding-overview-ready")).toBeNull();
    expect(screen.queryByTestId("coding-agent-live-agents")).toBeNull();
    expect(screen.queryByTestId("coding-decision-open")).toBeNull();
  });
});

describe("an opened row: everything about it, in the same pane", () => {
  it("stops a run at once, as before, and a team only after its question", async () => {
    stubBox({ runs: [LIVE], teams: [TEAM] });
    render(<CodingAgentApp />);
    await open();
    fireEvent.click(await screen.findByTestId(`coding-agent-live-open-team-${TEAM.id}`));
    const team = await screen.findByTestId("coding-agent-team-page");
    // The conversation stays where it is beside it.
    expect(screen.getByTestId("coding-talk")).not.toHaveAttribute("hidden");
    fireEvent.click(within(team).getByTestId("coding-team-stop"));
    expect(await screen.findByRole("alertdialog")).toHaveAccessibleName(t("codingAgent.app.stopTeamAsk"));
    fireEvent.click(screen.getByRole("button", { name: t("codingAgent.app.keepGoing") }));
    expect(posts).toEqual([]);
    fireEvent.click(within(team).getByTestId("coding-team-stop"));
    fireEvent.click(await screen.findByTestId("coding-team-stop-yes"));
    await waitFor(() => expect(posted("team/stop")).toEqual([{ id: TEAM.id }]));

    fireEvent.click(screen.getByTestId("coding-pane-back"));
    fireEvent.click(await screen.findByTestId(`coding-agent-live-open-run-${LIVE.id}`));
    const run = await screen.findByTestId("coding-agent-run-page");
    fireEvent.click(within(run).getByTestId(`coding-agent-stop-${LIVE.id}`));
    await waitFor(() => expect(posted("stop")).toEqual([{ runId: LIVE.id }]));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("gives a word to exactly that run, and says why the box did not take one", async () => {
    stubBox({ runs: [LIVE] });
    render(<CodingAgentApp />);
    await open();
    fireEvent.click(await screen.findByTestId(`coding-agent-live-open-run-${LIVE.id}`));
    const tell = await screen.findByTestId("coding-tell-text");
    fireEvent.change(tell, { target: { value: "Use the house orange" } });
    fireEvent.keyDown(tell, { key: "Enter" });
    await waitFor(() => expect(posted("message")).toEqual([{ runId: LIVE.id, text: "Use the house orange" }]));
    await waitFor(() => expect(screen.getByTestId("coding-tell-said")).toHaveTextContent(t("codingAgent.app.toldSoon")));
    expect(screen.getByTestId("coding-tell-text")).toHaveValue("");

    box.refuse = { url: "/setup-api/coding-agent/message", body: { error: "The run is over.", kind: "invalid" }, status: 409 };
    fireEvent.change(screen.getByTestId("coding-tell-text"), { target: { value: "One more" } });
    fireEvent.click(screen.getByTestId("coding-tell-send"));
    await waitFor(() => expect(screen.getByTestId("coding-tell-said")).toHaveTextContent("The run is over."));
    expect(screen.getByTestId("coding-tell-text")).toHaveValue("One more");
  });

  it("lists what the owner told a member, not what another member wrote to it", async () => {
    const WORKER = { ...LIVE, id: "run-work0001", team: { id: TEAM.id, role: "worker", taskId: "t1" }, messages: [
      { id: "msg-mate", at: NOW - 40_000, text: "[from reviewer run-abcd1234] The grid is off by one.", deliveredAt: NOW }, { id: "msg-own", at: NOW - 30_000, text: "Weeks start on Monday", deliveredAt: NOW },
    ] };
    stubBox({ runs: [WORKER], teams: [{ ...TEAM, tasks: [{ ...TEAM.tasks[0], assigned_to: WORKER.id }], runs: [{ id: WORKER.id, role: "worker", taskId: "t1" }] }] });
    render(<CodingAgentApp />);
    await open();
    fireEvent.click(await screen.findByTestId(`coding-agent-live-open-team-${TEAM.id}`));
    const told = within(await screen.findByTestId("coding-tell-told"));
    expect(told.getAllByRole("listitem")).toHaveLength(1);
    expect(told.getByText("Weeks start on Monday")).toBeInTheDocument();
  });

  it("keeps a word begun for one member from going to another once that one is done: who gets it is asked first", async () => {
    const member = (n: number) => ({ ...LIVE, id: `run-work000${n}`, task: `Part ${n}`, team: { id: TEAM.id, role: "worker", taskId: `t${n}` } });
    const first = member(1), second = member(2), third = member(3), tell = vi.fn(async () => ({ delivery: "after_tool_call" }));
    const at = (runs: Json[]) => <Tell app={{ c: { runs, projects: [SITE], status: null }, a: { tell }, p: {} } as unknown as Parameters<typeof Tell>[0]["app"]} team={TEAM as unknown as Parameters<typeof Tell>[0]["team"]} />;
    const text = () => screen.getByTestId("coding-tell-text"), who = () => screen.getByTestId("coding-tell-who");
    const { rerender, unmount } = render(at([first, second, third]));
    fireEvent.change(who(), { target: { value: second.id } });
    fireEvent.change(text(), { target: { value: "Weeks start on Monday" } });
    rerender(at([first, third]));
    expect(who()).toHaveValue("");
    expect(screen.getByTestId("coding-tell-said")).toHaveTextContent(t("codingAgent.app.tellWho"));
    expect(screen.getByTestId("coding-tell-send")).toBeDisabled();
    fireEvent.keyDown(text(), { key: "Enter" });
    expect(tell).not.toHaveBeenCalled();
    // The same after a look elsewhere, and with one member left.
    unmount();
    render(at([third]));
    expect(text()).toHaveValue("Weeks start on Monday");
    expect(who()).toHaveValue("");
    fireEvent.change(who(), { target: { value: third.id } });
    fireEvent.keyDown(text(), { key: "Enter" });
    await waitFor(() => expect(tell.mock.calls).toEqual([[third.id, "Weeks start on Monday"]]));
    await waitFor(() => expect(text()).toHaveValue(""));
  });

  it("asks who gets a word begun for the member that was offered, too", () => {
    const first = { ...LIVE, id: "run-work0001", team: { id: TEAM.id, role: "worker", taskId: "t1" } }, second = { ...first, id: "run-work0002" };
    const at = (runs: Json[]) => <Tell app={{ c: { runs, projects: [SITE], status: null }, a: {}, p: {} } as unknown as Parameters<typeof Tell>[0]["app"]} team={TEAM as unknown as Parameters<typeof Tell>[0]["team"]} />;
    const { rerender } = render(at([first, second]));
    fireEvent.change(screen.getByTestId("coding-tell-text"), { target: { value: "Weeks start on Monday" } });
    rerender(at([second]));
    expect(screen.getByTestId("coding-tell-send")).toBeDisabled();
    // Nothing written, nothing to misdirect: the next word is for who is there.
    fireEvent.change(screen.getByTestId("coding-tell-text"), { target: { value: "" } });
    fireEvent.change(screen.getByTestId("coding-tell-text"), { target: { value: "Weeks" } });
    expect(screen.getByTestId("coding-tell-send")).toBeEnabled();
  });

  it("goes on from a finished run the box still lists, and offers a new task in the project over an older one, which it cannot go on from", async () => {
    const OLD = { ...RUN, id: "run-olde0001", task: "Paint the old gate", sessionId: "sess-old", status: "failed", resumable: true, startedAt: NOW - 90 * HOUR, completedAt: NOW - 89 * HOUR, ci: { prNumber: 7, checks: ["unit"], tests: [], files: [], excerpt: "", unread: [], attempt: 0, fixRunId: null } };
    const LISTED = { ...OLD, id: "run-list0001", task: "Paint the new gate" };
    stubBox({ runs: [LISTED], older: [OLD] });
    render(<CodingAgentApp />);
    await open();
    await openDone();
    fireEvent.click(await screen.findByTestId(`coding-agent-details-${LISTED.id}`));
    const listed = await screen.findByTestId("coding-agent-run-page");
    expect(within(listed).getByTestId(`coding-agent-continue-${LISTED.id}`)).toBeInTheDocument();
    expect(within(listed).getByTestId("coding-agent-ci-fix")).toBeInTheDocument();
    expect(screen.getByTestId("coding-tell-said")).toHaveTextContent(t("codingAgent.app.askChangeAbout"));
    fireEvent.change(screen.getByTestId("coding-tell-text"), { target: { value: "Make it blue" } });
    fireEvent.click(screen.getByTestId("coding-tell-send"));
    await waitFor(() => expect(posted("run")).toEqual([{ task: "Make it blue", resumeRunId: LISTED.id }]));
    await waitFor(() => expect(screen.getByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", "run-new00001"));

    fireEvent.click(screen.getByTestId("coding-pane-back"));
    fireEvent.click(await screen.findByTestId("coding-agent-show-older"));
    fireEvent.click(await screen.findByTestId(`coding-agent-details-${OLD.id}`));
    await waitFor(() => expect(screen.getByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", OLD.id));
    const old = within(screen.getByTestId("coding-agent-run-page"));
    expect(old.queryByTestId(`coding-agent-continue-${OLD.id}`)).toBeNull();
    expect(old.getByTestId("coding-agent-run-ci")).toBeInTheDocument();
    expect(old.queryByTestId("coding-agent-ci-fix")).toBeNull();
    expect(screen.getByTestId("coding-tell-said")).toHaveTextContent(t("codingAgent.app.askOlderAbout"));
    fireEvent.change(screen.getByRole("textbox", { name: t("codingAgent.app.talkEmpty") }), { target: { value: "A gate for the garden" } });
    box.runs = box.runs.filter((r) => r.id !== "run-new00001");
    fireEvent.click(screen.getByTestId("coding-tell-send"));
    await waitFor(() => expect(posted("run").at(-1)).toEqual({ task: "A gate for the garden", projectId: "site" }));
    await waitFor(() => expect(screen.getByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", "run-new00001"));
  });

  it("offers a new task over an older one that kept no session", async () => {
    const OLD = { ...RUN, id: "run-nose0001", task: "Paint the first gate", sessionId: null, startedAt: NOW - 90 * HOUR, completedAt: NOW - 89 * HOUR };
    stubBox({ runs: [RUN], older: [OLD] });
    render(<CodingAgentApp />);
    await open();
    await openDone();
    fireEvent.click(await screen.findByTestId("coding-agent-show-older"));
    fireEvent.click(await screen.findByTestId(`coding-agent-details-${OLD.id}`));
    fireEvent.change(await screen.findByTestId("coding-tell-text"), { target: { value: "A gate for the garden" } });
    fireEvent.click(screen.getByTestId("coding-tell-send"));
    await waitFor(() => expect(posted("run")).toEqual([{ task: "A gate for the garden", projectId: "site" }]));
  });

  it.each(["paused", "gave_up", "draft"])("offers no way on that always fails for an older run whose folder is gone: %s", async (status) => {
    const OLD = { ...RUN, id: "run-gone0001", task: "Paint the lost gate", sessionId: "sess-gone", status, completedAt: status === "gave_up" ? NOW - 89 * HOUR : null, startedAt: NOW - 90 * HOUR };
    stubBox({ runs: [RUN], older: [OLD] });
    render(<CodingAgentApp />);
    await open();
    await openDone();
    fireEvent.click(await screen.findByTestId("coding-agent-show-older"));
    await screen.findByTestId(new RegExp(`^coding-agent-(details|live-run)-${OLD.id}$`));
    expect(screen.queryByTestId(`coding-agent-resume-${OLD.id}`)).toBeNull();
    expect(screen.queryByTestId(`coding-agent-start-${OLD.id}`)).toBeNull();
    fireEvent.click(overview().getByRole("button", { name: /Paint the lost gate/ }));
    await waitFor(() => expect(screen.getByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", OLD.id));
    for (const way of ["resume", "start", "stop", "discard"]) expect(screen.queryByTestId(`coding-agent-${way}-${OLD.id}`)).toBeNull();
    expect(screen.getByTestId("coding-tell-said")).toHaveTextContent(t("codingAgent.app.askOlderAbout"));
    fireEvent.change(screen.getByTestId("coding-tell-text"), { target: { value: "A gate for the garden" } });
    fireEvent.click(screen.getByTestId("coding-tell-send"));
    await waitFor(() => expect(posted("run")).toEqual([{ task: "A gate for the garden", projectId: "site" }]));
    expect(posted("message")).toEqual([]);
  });

  it("offers no message, no Stop and no Resume for an older agent in a chart or after a permission", async () => {
    const agent = (id: string) => document.querySelector(`[data-testid="coding-agent-node"][data-key="${id}"]`) as HTMLButtonElement;
    const LOOK = { ...RUN, id: "run-look0001", task: "Look at the gate", source: "box", reviewOf: "run-olde0001", status: "paused", completedAt: null, denials: [{ text: "Read: notes", rule: "Read(//srv/notes/**)", refusal: null }], permissionDenials: 1 };
    const OLD = { ...RUN, id: "run-olde0001", task: "Paint the old gate", startedAt: NOW - 90 * HOUR, completedAt: NOW - 89 * HOUR };
    const PART = { ...LOOK, id: "run-part0001", reviewOf: null, team: { id: TEAM.id, role: "worker", taskId: "t1" }, denials: [], permissionDenials: 0 };
    stubBox({ runs: [RUN], older: [OLD, LOOK], teams: [{ ...TEAM, status: "stopped", tasks: [{ ...TEAM.tasks[0], assigned_to: PART.id }], runs: [{ id: PART.id, role: "worker", taskId: "t1" }] }] });
    render(<CodingAgentApp />);
    await open();
    await openDone();
    fireEvent.click(await screen.findByTestId("coding-agent-show-older"));
    fireEvent.click(await screen.findByTestId(`coding-agent-details-${OLD.id}`));
    await waitFor(() => expect(agent(LOOK.id)).not.toBeNull());
    fireEvent.click(agent(LOOK.id));
    const panel = within(await screen.findByTestId("coding-agent-node-panel"));
    expect(panel.queryByTestId("coding-agent-node-panel-message")).toBeNull();
    expect(panel.queryByTestId("coding-agent-node-panel-stop")).toBeNull();

    // Its own page: a permission is saved for the next task, and this one is not resumed.
    fireEvent.click(panel.getByTestId("coding-agent-node-panel-open"));
    fireEvent.click(await screen.findByTestId(`coding-agent-allow-${LOOK.id}-0`));
    fireEvent.click(await screen.findByTestId(`coding-agent-allow-save-${LOOK.id}-0`));
    await screen.findByTestId("coding-agent-allow-saved");
    expect(screen.queryByTestId(`coding-agent-allow-resume-${LOOK.id}`)).toBeNull();

    // A team's member the box finds among the older ones, by its id.
    box.older = [PART];
    fireEvent.click(screen.getByTestId("coding-pane-back"));
    fireEvent.click(await screen.findByTestId(`coding-team-row-open-${TEAM.id}`));
    await waitFor(() => expect(agent(PART.id)).not.toBeNull());
    fireEvent.click(agent(PART.id));
    const part = within(await screen.findByTestId("coding-agent-node-panel"));
    await part.findByTestId("coding-agent-node-panel-figures");
    expect(part.queryByTestId("coding-agent-node-panel-message")).toBeNull();
    expect(part.queryByTestId("coding-agent-node-panel-stop")).toBeNull();
  });

  it("lists what a run made once in the Context when it is among the older ones too", async () => {
    stubBox({ runs: [RUN], older: [RUN] });
    render(<CodingAgentApp />);
    await open();
    await openDone();
    fireEvent.click(await screen.findByTestId("coding-agent-show-older"));
    await waitFor(() => expect(screen.queryByTestId("coding-agent-show-older")).toBeNull());
    fireEvent.click(screen.getByTestId("coding-pane-context"));
    expect(await screen.findAllByTestId(`coding-project-made-${RUN.id}`)).toHaveLength(1);
  });

  it("draws a second look once when it is among the older ones too", async () => {
    const LOOK = { ...RUN, id: "run-look0001", task: "Look at the toggle", source: "box", reviewOf: RUN.id };
    stubBox({ runs: [RUN, LOOK], older: [RUN, LOOK] });
    render(<CodingAgentApp />);
    await open();
    await openDone();
    fireEvent.click(await screen.findByTestId("coding-agent-show-older"));
    await waitFor(() => expect(screen.queryByTestId("coding-agent-show-older")).toBeNull());
    fireEvent.click(await screen.findByTestId(`coding-agent-details-${RUN.id}`));
    const page = await screen.findByTestId("coding-agent-run-page");
    await waitFor(() => expect(page.querySelector(`[data-testid="coding-agent-node"][data-key="${LOOK.id}"]`)).not.toBeNull());
    expect(page.querySelectorAll(`[data-testid="coding-agent-node"][data-key="${LOOK.id}"]`)).toHaveLength(1);
  });

  it("gives the pane's tabs of two windows ids of their own", async () => {
    stubBox();
    render(<><CodingAgentApp /><CodingAgentApp /></>);
    await waitFor(() => expect(screen.getAllByTestId("coding-agent-project-open-site")).toHaveLength(2));
    for (const one of screen.getAllByTestId("coding-agent-project-open-site")) fireEvent.click(one);
    const tabs = await waitFor(() => { const both = screen.getAllByTestId("coding-pane-overview"); expect(both).toHaveLength(2); return both; });
    expect(tabs[0].id).not.toBe(tabs[1].id);
  });

  it("shows the result, leads to the pull request and to exactly its own diff, and Back leads to the task again", async () => {
    stubBox({ runs: [MERGE] });
    render(<CodingAgentApp />);
    await open();
    fireEvent.click(await screen.findByTestId(`coding-agent-details-${MERGE.id}`));
    const page = await screen.findByTestId("coding-agent-run-page");
    expect(within(page).getByTestId("coding-agent-summary")).toHaveTextContent("The toggle is in the header.");
    expect(within(page).getByTestId("coding-agent-run-pr-open")).toHaveAttribute("href", MERGE.pr.url);
    fireEvent.click(within(page).getByTestId("coding-agent-run-see-diff"));
    expect(await screen.findByTestId("coding-agent-workspace-changes")).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes("changes=1") && String(u).includes(`ref=${MERGE.commit}`))).toBe(true));
    expect(screen.queryByTestId("coding-agent-run-page")).toBeNull();
    const back = screen.getByTestId("coding-pane-back");
    expect(back).toHaveTextContent(t("codingAgent.app.backToTask"));
    fireEvent.click(back);
    expect(await screen.findByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", MERGE.id);
  });

  it("answers the merge question on the run's own page: one press, one request, and it is gone from both places", async () => {
    stubBox({ runs: [MERGE], decisions: [ASKED] });
    render(<CodingAgentApp />);
    await open();
    fireEvent.click(await screen.findByTestId("coding-decision-open-run"));
    const item = await screen.findByTestId("coding-pane-item");
    fireEvent.click(within(item).getByTestId("coding-decision-choice-mergeNow"));
    await waitFor(() => expect(posted("decisions")).toEqual([{ id: ASKED.id, choice: "mergeNow", text: null, via: "app" }]));
    await waitFor(() => expect(screen.queryByTestId("coding-decision-choice-mergeNow")).toBeNull());
    fireEvent.click(screen.getByTestId("coding-pane-back"));
    expect(screen.queryByTestId("coding-decision-open")).toBeNull();
  });

  it("offers the answers to a user who may not give them as the inbox always did: said, and nothing sent", async () => {
    stubBox({ runs: [MERGE], decisions: [ASKED], refuse: { url: "/setup-api/coding-agent/decisions", body: { error: "Only the owner answers.", code: "owner_only" }, status: 403 } });
    render(<CodingAgentApp />);
    await open();
    fireEvent.click(await screen.findByTestId("coding-decision-choice-mergeNow"));
    expect(await screen.findByText(t("codingAgent.decisions.answerOwnerOnly"))).toBeInTheDocument();
    expect(screen.getAllByTestId("coding-decision-entry")).toHaveLength(1);
  });

  it("shows the model and the effort only where the record has them", async () => {
    stubBox({ runs: [{ ...MERGE, provider: "anthropic", requestedModel: "claude-opus-5-6", effort: "high" }, { ...RUN, id: "run-plain001", task: "Old one", pr: PR }] });
    render(<CodingAgentApp />);
    await open();
    expect(await screen.findByTestId(`coding-agent-run-model-${MERGE.id}`)).toHaveTextContent("Opus 5.6");
    expect(screen.queryByTestId("coding-agent-run-model-run-plain001")).toBeNull();
  });

  it("leads back where it was opened from with the keyboard too: Escape is one step, and focus lands on the row", async () => {
    stubBox({ runs: [LIVE] });
    render(<CodingAgentApp />);
    await open();
    const row = await screen.findByTestId(`coding-agent-live-open-run-${LIVE.id}`);
    row.focus();
    fireEvent.click(row);
    const item = await screen.findByTestId("coding-pane-item");
    expect(item).toHaveFocus();
    fireEvent.keyDown(item, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("coding-pane-item")).toBeNull());
    expect(screen.getByTestId(`coding-agent-live-open-run-${LIVE.id}`)).toHaveFocus();
    // A box with words in it keeps its Escape.
    fireEvent.click(screen.getByTestId(`coding-agent-live-open-run-${LIVE.id}`));
    const tell = await screen.findByTestId("coding-tell-text");
    fireEvent.change(tell, { target: { value: "Use" } });
    fireEvent.keyDown(tell, { key: "Escape" });
    expect(screen.getByTestId("coding-pane-item")).toBeInTheDocument();
  });
});

describe("a team member's question", () => {
  it("has the focus again after Back from the member it asks for", async () => {
    const member = { ...LIVE, id: "run-memb0001", team: { id: TEAM.id, role: "worker", taskId: "t1" } };
    stubBox({ runs: [member], teams: [{ ...TEAM, runs: [{ id: member.id, role: "worker", taskId: "t1" }] }], decisions: [{ ...ASKED, runId: member.id, teamId: TEAM.id }] });
    render(<CodingAgentApp />);
    await open();
    const go = await screen.findByTestId("coding-decision-open-run");
    go.focus();
    fireEvent.click(go);
    fireEvent.keyDown(await screen.findByTestId("coding-pane-item"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("coding-pane-item")).toBeNull());
    expect(screen.getByTestId("coding-decision-entry")).toContainElement(document.activeElement as HTMLElement);
  });
});

describe("on a phone: the conversation, and the overview one tap away", () => {
  const wide = window.innerWidth;
  beforeEach(() => { window.innerWidth = 390; });
  afterEach(() => { window.innerWidth = wide; });

  it("opens on the conversation, counts what waits on the way to the overview, and leads back where it was", async () => {
    stubBox({ runs: [LIVE, MERGE], decisions: [ASKED] });
    render(<CodingAgentApp />);
    await open();
    expect(screen.getByTestId("coding-talk")).not.toHaveAttribute("hidden");
    expect(screen.getByTestId("coding-pane")).toHaveAttribute("hidden");
    write("Half a sen");
    const over = screen.getByTestId("coding-pane-open");
    await waitFor(() => expect(over).toHaveTextContent("1"));
    expect(over).toHaveAccessibleName(new RegExp(t("codingAgent.app.waiting")));
    fireEvent.click(over);
    expect(screen.getByTestId("coding-pane")).not.toHaveAttribute("hidden");
    expect(screen.getByTestId("coding-talk")).toHaveAttribute("hidden");
    // One step at a time: the run, the overview, the conversation, the projects.
    fireEvent.click(await screen.findByTestId(`coding-agent-live-open-run-${LIVE.id}`));
    await screen.findByTestId("coding-agent-run-page");
    const back = () => screen.getByTestId("coding-agent-panel-back");
    expect(back()).toHaveTextContent(t("codingAgent.app.overview"));
    fireEvent.click(back());
    expect(screen.queryByTestId("coding-agent-run-page")).toBeNull();
    expect(back()).toHaveTextContent(t("codingAgent.app.conversation"));
    fireEvent.click(back());
    expect(screen.getByTestId("coding-talk")).not.toHaveAttribute("hidden");
    expect(box$()).toHaveValue("Half a sen");
    expect(back()).toHaveTextContent(t("codingAgent.app.projects"));
    fireEvent.click(back());
    expect(await screen.findByTestId("coding-agent-projects-section")).toBeInTheDocument();
  });

  it("opens a row of the conversation over it, and Back leads to the conversation", async () => {
    stubBox({ runs: [LIVE] });
    render(<CodingAgentApp />);
    await open();
    fireEvent.click(await screen.findByTestId(`coding-talk-open-${LIVE.id}`));
    await screen.findByTestId("coding-agent-run-page");
    expect(screen.getByTestId("coding-agent-panel-back")).toHaveTextContent(t("codingAgent.app.conversation"));
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    expect(screen.getByTestId("coding-talk")).not.toHaveAttribute("hidden");
  });

  it("lands a run the chat handed over on its page, not on the conversation", async () => {
    stubBox({ runs: [LIVE] });
    render(<CodingAgentApp />);
    await screen.findByTestId("coding-agent-projects-section");
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: LIVE.id } })); });
    expect(await screen.findByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", LIVE.id);
    expect(screen.getByTestId("coding-pane")).not.toHaveAttribute("hidden");
  });
});

describe("where the talk was scrolled to", () => {
  it("is kept for the next look, and drawn by nobody while it is scrolled", async () => {
    stubBox({ runs: [RUN] });
    const sized = (el: HTMLElement) => { Object.defineProperties(el, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 400, configurable: true } }); return el; };
    const drawn = vi.fn();
    render(<Profiler id="app" onRender={drawn}><CodingAgentApp /></Profiler>);
    await open();
    const log = sized(screen.getByTestId("coding-talk-log"));
    await talk().findByTestId(`coding-talk-item-${RUN.id}`);
    drawn.mockClear();
    for (const to of [300, 280, 260]) { log.scrollTop = to; fireEvent.scroll(log); }
    expect(drawn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await open();
    expect(screen.getByTestId("coding-talk-log").scrollTop).toBe(260);
  });
});

describe("the settings of one project", () => {
  it("stay on the project they show when another one moves to the top of the list", () => {
    stubBox();
    const at = (projects: Json[]) => <PerProject projects={projects as unknown as Parameters<typeof PerProject>[0]["projects"]} start={null} onDelete={() => {}} />;
    const { rerender } = render(at([]));
    rerender(at([SITE, SHOP]));
    expect(screen.getByTestId("coding-agent-settings-project-pick")).toHaveValue(SITE.directory);
    rerender(at([SHOP, SITE]));
    expect(screen.getByTestId("coding-agent-settings-project-pick")).toHaveValue(SITE.directory);
    expect(screen.getByTestId("coding-agent-delete-site")).toBeInTheDocument();
    // Gone: the first of those there are.
    rerender(at([SHOP]));
    expect(screen.getByTestId("coding-agent-settings-project-pick")).toHaveValue(SHOP.directory);
  });
});

describe("what the assistant solved: a page over all projects", () => {
  const helped = (from: number, ...outcomes: string[]) => outcomes.map((outcome, i) => ({ at: from + i * 60_000, open: `Point ${i + 1} is open.`, guidance: `Way ${i + 1} to do it.`, outcome }));
  const STOP = { source: "checker", rounds: 2, max: 2, openPoint: "The map is empty.", taskId: null, at: NOW - HOUR };
  const HARD = { ...RUN, id: "run-hard0001", task: "Draw the tram map", status: "gave_up", fixRounds: { used: 2, max: 2, bySource: {}, stop: STOP }, capWake: { at: NOW, told: true, owner: true }, helpRounds: helped(NOW - 4 * HOUR, "open", "open", "owner") };
  const SOLVED = { ...RUN, id: "run-solved01", task: "Sort the photos", helpRounds: helped(NOW - 2 * HOUR, "open", "cleared") };
  const HELPED_TEAM = { ...TEAM, id: "team-solved1", goal: "Build the shop window", status: "done", projectId: null, directory: SHOP.directory, helpRounds: helped(NOW - 3 * HOUR, "cleared") };
  const KEPT = { ...ASKED, id: "dec-hard0001", key: `review:${HARD.id}`, kind: "capped", reason: "fixRoundsOut", params: { round: 2, maxRounds: 2 }, runId: HARD.id, choices: [{ id: "anotherRound", label: "One more round", recommended: true }, { id: "leave", label: "Leave it to me" }] };
  const page = async () => { fireEvent.click(await screen.findByTestId("coding-agent-solved-open")); return within(await screen.findByTestId("coding-solved")); };
  const entries = (el: HTMLElement) => within(el).getAllByTestId("coding-solved-entry").map((li) => li.getAttribute("data-item"));

  it("opens from the button beside the gear: hard ones on top, then what needs the owner, then the log, the one helped last first", async () => {
    stubBox({ runs: [HARD, MERGE, RUN, SOLVED], teams: [HELPED_TEAM], decisions: [ASKED] });
    render(<CodingAgentApp />);
    expect((await screen.findByTestId("coding-agent-solved-open")).nextElementSibling).toBe(screen.getByTestId("coding-agent-settings-open"));
    const on = await page();
    expect(screen.getByRole("heading", { level: 2, name: t("codingAgent.app.solved") })).toBeInTheDocument();
    const hard = on.getByTestId("coding-solved-hard"), asks = on.getByTestId("coding-decision-open"), log = on.getByTestId("coding-solved-log");
    expect(entries(hard)).toEqual([HARD.id]);
    expect(within(asks).getAllByTestId("coding-decision-entry")).toHaveLength(1);
    expect(entries(log)).toEqual([SOLVED.id, HELPED_TEAM.id]);
    expect(hard.compareDocumentPosition(asks) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(asks.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Orange is said in words too, with what was tried; nobody is at it, so it does not say so.
    const one = within(hard).getByTestId("coding-solved-entry");
    expect(one).toHaveAttribute("data-hard");
    for (const said of ["Draw the tram map", "My Site", t("codingAgent.app.hardTag"), t("codingAgent.decisions.stillOpen"), "Point 3 is open.", "Way 3 to do it.", "Way 1 to do it."]) expect(one).toHaveTextContent(said);
    expect(one).not.toHaveTextContent(t("codingAgent.app.atWork"));
    expect(within(one).getByTestId("coding-solved-before")).toHaveAttribute("open");
    // A solved one: its title, how it ended, the last help, and the one before it folded.
    const solved = within(log).getAllByTestId("coding-solved-entry")[0];
    for (const said of ["Sort the photos", t("codingAgent.app.endSolved"), "Point 2 is open.", "Way 2 to do it."]) expect(solved).toHaveTextContent(said);
    expect(within(solved).getByTestId("coding-solved-before")).not.toHaveAttribute("open");
    expect(within(log).getAllByTestId("coding-solved-entry")[1]).toHaveTextContent("Build the shop window");
    expect(screen.getByTestId("coding-solved")).not.toHaveTextContent(/run-|team-|round/);

    // It leads to the page of its run, and Back from this page to the projects.
    fireEvent.click(within(solved).getByTestId("coding-solved-open"));
    expect(await screen.findByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", SOLVED.id);
  });

  it("calls a task and a team by their own titles, each with its one line about it", async () => {
    stubBox({ runs: [{ ...SOLVED, title: "Photos in order", subtitle: "Sorts the album by day." }], teams: [{ ...HELPED_TEAM, title: "Shop window", subtitle: "The first page of the shop." }] });
    render(<CodingAgentApp />);
    await page();
    const [run, team] = within(screen.getByTestId("coding-solved-log")).getAllByTestId("coding-solved-entry");
    expect(within(run).getByText("Photos in order")).toBeInTheDocument();
    expect(within(run).getByTestId("coding-solved-about")).toHaveTextContent("Sorts the album by day.");
    expect(within(team).getByText("Shop window")).toBeInTheDocument();
    expect(within(team).getByTestId("coding-solved-about")).toHaveTextContent("The first page of the shop.");
    expect(team).not.toHaveTextContent("Build the shop window");
  });

  it("goes back to the projects, and a hard task that clears is in the log as solved", async () => {
    stubBox({ runs: [{ ...HARD, status: "running", fixRounds: null, completedAt: null, helpRounds: [...HARD.helpRounds, ...helped(NOW, "working")] }] });
    render(<CodingAgentApp />);
    const on = await page();
    expect(on.getByTestId("coding-solved-hard")).toHaveTextContent(t("codingAgent.app.atWork"));
    expect(on.queryByTestId("coding-solved-log")).toBeNull();
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    expect(await screen.findByTestId("coding-agent-projects")).toBeInTheDocument();
    box.runs = [{ ...HARD, status: "completed", fixRounds: null, helpRounds: [...HARD.helpRounds, ...helped(NOW, "cleared")] }];
    fireEvent(document, new Event("visibilitychange"));
    await page();
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-log"))).toEqual([HARD.id]));
    expect(screen.queryByTestId("coding-solved-hard")).toBeNull();
    expect(screen.getByTestId("coding-solved-log")).toHaveTextContent(t("codingAgent.app.endSolved"));
  });

  it("answers a question there over the inbox's own route, once", async () => {
    stubBox({ runs: [MERGE], decisions: [ASKED] });
    render(<CodingAgentApp />);
    const on = await page();
    fireEvent.click(on.getByTestId("coding-decision-choice-mergeNow"));
    await waitFor(() => expect(posted("decisions")).toEqual([{ id: ASKED.id, choice: "mergeNow", text: null, via: "app" }]));
    await waitFor(() => expect(on.queryByTestId("coding-decision-open")).toBeNull());
  });

  it.each([["on the app's list", "runs"], ["past the app's list", "older"]] as const)("a hard task the owner keeps leaves the hard ones at once, with nothing at work: %s", async (_where, list) => {
    stubBox({ [list]: [HARD], decisions: [KEPT] });
    render(<CodingAgentApp />);
    const on = await page();
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-hard"))).toEqual([HARD.id]));
    box[list] = [{ ...HARD, fixRounds: { ...HARD.fixRounds, stop: { ...STOP, ownerLeft: true } } }];
    fireEvent.click(on.getByTestId("coding-decision-choice-leave"));
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-log"))).toEqual([HARD.id]));
    expect(screen.queryByTestId("coding-solved-hard")).toBeNull();
    expect(screen.getByTestId("coding-solved-log")).toHaveTextContent(t("codingAgent.app.endOwner"));
  });

  it("shows a user who may not answer the question without its answers, as every page of the app does", async () => {
    stubBox({ runs: [MERGE], decisions: [ASKED] });
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => (String(input).includes("coding-agent/decisions") ? json({ decisions: [ASKED], canAnswer: false }) : real(input, init))));
    render(<CodingAgentApp />);
    const on = await page();
    expect(on.getByTestId("coding-decision-owner-answers")).toBeInTheDocument();
    expect(on.queryByTestId("coding-decision-choice-mergeNow")).toBeNull();
  });

  it("lands on it from the desktop's card with the entry marked, whatever project it is in, open or answered", async () => {
    const CLOSED = { ...ASKED, id: "dec-closed01", runId: null, projectId: null, status: "closed", closedAt: NOW, closedReason: "superseded" };
    stubBox({ runs: [MERGE], decisions: [ASKED, CLOSED] });
    render(<CodingAgentApp />);
    await open("shop");
    for (const id of [ASKED.id, CLOSED.id]) {
      act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_DECISION_EVENT, { detail: { decisionId: id } })); });
      await waitFor(() => expect(within(screen.getByTestId("coding-solved")).getAllByTestId("coding-decision-entry").filter((e) => e.getAttribute("data-focused")).map((e) => e.getAttribute("data-decision-id"))).toEqual([id]));
      expect(screen.queryByTestId("coding-agent-project-page")).toBeNull();
    }
    expect(screen.getByTestId("coding-decision-closed").querySelector("button")).toHaveAttribute("aria-expanded", "true");
  });

  it("finds what was helped longer ago than the app's lists go, and says so when that cannot be read", async () => {
    stubBox({ older: [SOLVED] });
    const { unmount } = render(<CodingAgentApp />);
    await page();
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-log"))).toEqual([SOLVED.id]));
    const asked = vi.mocked(fetch).mock.calls.map(([u]) => String(u)).filter((u) => u.includes("helped=1"));
    expect(asked).toEqual(["/setup-api/coding-agent/runs?history=1&helped=1&limit=50", "/setup-api/coding-agent/team?helped=1&slim=1"]);
    unmount();

    stubBox();
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => (String(input).includes("helped=1") ? json({ error: "no" }, 500) : real(input, init))));
    render(<CodingAgentApp />);
    const on = await page();
    expect(await on.findByTestId("coding-solved-unread")).toBeInTheDocument();
    expect(on.queryByTestId("coding-solved-none")).toBeNull();

    // It is asked again from there, and then the warning goes.
    box.older = [SOLVED];
    vi.stubGlobal("fetch", real);
    fireEvent.click(on.getByTestId("coding-solved-retry"));
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-log"))).toEqual([SOLVED.id]));
    expect(on.queryByTestId("coding-solved-unread")).toBeNull();
  });

  it("drops what is no longer kept, once all of it was read again, and not when that read failed", async () => {
    const GONE = { ...SOLVED, id: "run-gone0001", helpRounds: helped(NOW - 5 * HOUR, "cleared") };
    stubBox({ runs: [HARD], older: [SOLVED, GONE], decisions: [KEPT, { ...KEPT, id: "dec-hard0002" }] });
    const real = globalThis.fetch;
    render(<CodingAgentApp />);
    const on = await page();
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-log"))).toEqual([SOLVED.id, GONE.id]));
    box.older = [SOLVED];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => (String(input).includes("helped=1") ? json({ error: "no" }, 500) : real(input, init))));
    fireEvent.click(on.getAllByTestId("coding-decision-choice-leave")[0]);
    expect(await on.findByTestId("coding-solved-unread")).toBeInTheDocument();
    expect(entries(screen.getByTestId("coding-solved-log"))).toEqual([SOLVED.id, GONE.id]);
    vi.stubGlobal("fetch", real);
    fireEvent.click(on.getAllByTestId("coding-decision-choice-leave")[0]);
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-log"))).toEqual([SOLVED.id]));
    expect(on.queryByTestId("coding-solved-unread")).toBeNull();
  });

  it("goes by what it read last, not by the copy an older task was opened with", async () => {
    stubBox({ older: [HARD], decisions: [KEPT] });
    render(<CodingAgentApp />);
    await page();
    fireEvent.click(await screen.findByTestId("coding-solved-open"));
    await waitFor(() => expect(screen.getByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", HARD.id));
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    if (!screen.queryByTestId("coding-solved")) await page();
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-hard"))).toEqual([HARD.id]));
    box.older = [{ ...HARD, fixRounds: { ...HARD.fixRounds, stop: { ...STOP, ownerLeft: true } } }];
    fireEvent.click(screen.getByTestId("coding-decision-choice-leave"));
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-log"))).toEqual([HARD.id]));
    expect(screen.queryByTestId("coding-solved-hard")).toBeNull();
  });

  it("leaves a team at its limit among the hard ones while the questions could not be read", async () => {
    stubBox({ teams: [{ ...HELPED_TEAM, id: "team-hard001", status: "stopped", fixCap: STOP, capWake: null, helpRounds: helped(NOW - HOUR, "open", "open", "owner") }], decisions: null as never });
    render(<CodingAgentApp />);
    const on = await page();
    expect(await on.findByTestId("coding-decision-read-failed")).toBeInTheDocument();
    expect(entries(on.getByTestId("coding-solved-hard"))).toEqual(["team-hard001"]);
  });

  it("reads every page of what was helped before, so not one entry is missing", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ ...SOLVED, id: `run-many${String(i).padStart(4, "0")}`, helpRounds: helped(NOW - (i + 1) * HOUR, "cleared") }));
    stubBox({ older: many });
    render(<CodingAgentApp />);
    await page();
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-log"))).toEqual(many.map((r) => r.id)));
    expect(vi.mocked(fetch).mock.calls.map(([u]) => String(u)).filter((u) => u.includes("runs?history=1&helped=1"))).toHaveLength(3);
  });

  it("reads again what left the app's list, so a hard task that was solved meanwhile is not hard there", async () => {
    stubBox({ older: [HARD] });
    render(<CodingAgentApp />);
    await page();
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-hard"))).toEqual([HARD.id]));
    box.runs = [{ ...HARD, status: "running", fixRounds: null, completedAt: null, helpRounds: [...HARD.helpRounds, ...helped(NOW, "working")] }];
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(screen.getByTestId("coding-solved-hard")).toHaveTextContent(t("codingAgent.app.atWork")));
    box.runs = [];
    box.older = [{ ...HARD, status: "completed", fixRounds: null, helpRounds: [...HARD.helpRounds, ...helped(NOW, "cleared")] }];
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(entries(screen.getByTestId("coding-solved-log"))).toEqual([HARD.id]));
    expect(screen.queryByTestId("coding-solved-hard")).toBeNull();
  });

  it("says one friendly line when nothing ever got stuck, and folds what the assistant said at length", async () => {
    stubBox({ runs: [RUN] });
    const { unmount } = render(<CodingAgentApp />);
    const on = await page();
    expect(await on.findByTestId("coding-solved-none")).toHaveTextContent(t("codingAgent.app.solvedNone"));
    unmount();

    stubBox({ runs: [{ ...SOLVED, helpRounds: [{ at: NOW, open: "It is slow.", guidance: "Read it once. ".repeat(40), outcome: "cleared" }] }] });
    render(<CodingAgentApp />);
    await page();
    const more = await screen.findByTestId("coding-solved-whole"), said = screen.getByTestId("coding-solved-did");
    expect(said).toHaveClass("co-clamp");
    fireEvent.click(more);
    expect(said).not.toHaveClass("co-clamp");
    expect(more).toHaveAttribute("aria-expanded", "true");
  });

  it("leaves the first page one line with the number and the way there, and no question card", async () => {
    // One in a project, one of work that is in none: neither is drawn, both are counted.
    const LOOSE = { ...LIVE, id: "run-loose001", projectId: null, directory: "/srv/elsewhere" };
    stubBox({ runs: [MERGE, LOOSE], decisions: [ASKED, { ...ASKED, id: "dec-loose001", runId: LOOSE.id, projectId: null }] });
    render(<CodingAgentApp />);
    const line = await screen.findByTestId("coding-waits");
    expect(line).toHaveTextContent(t("codingAgent.app.waits", { n: 2 }));
    expect(screen.queryByTestId("coding-decision-entry")).toBeNull();
    expect(screen.getByTestId("coding-agent-project-site")).toHaveTextContent(t("codingAgent.app.waits", { n: 1 }));
    // What is at work outside every project stays, and so does what the question is about.
    expect(within(screen.getByTestId("coding-loose")).getByTestId(`coding-agent-live-run-${LOOSE.id}`)).toBeInTheDocument();
    fireEvent.click(line);
    expect(within(await screen.findByTestId("coding-solved")).getAllByTestId("coding-decision-entry")).toHaveLength(2);
  });

  it("counts one, says nothing of none, and says once that the read failed", async () => {
    stubBox({ runs: [MERGE], decisions: [ASKED] });
    const one = render(<CodingAgentApp />);
    expect(await screen.findByTestId("coding-waits")).toHaveTextContent(t("codingAgent.app.waits", { n: 1 }));
    one.unmount();
    stubBox({ decisions: [{ ...ASKED, status: "closed", closedAt: NOW, closedReason: "superseded" }] });
    const none = render(<CodingAgentApp />);
    await screen.findByTestId("coding-agent-projects");
    expect(screen.queryByTestId("coding-waits")).toBeNull();
    expect(screen.queryByTestId("coding-decision-entry")).toBeNull();
    none.unmount();
    stubBox({ runs: [{ ...LIVE, id: "run-loose001", projectId: null, directory: "/srv/elsewhere" }], decisions: null as never });
    render(<CodingAgentApp />);
    expect(await screen.findAllByTestId("coding-decision-read-failed")).toHaveLength(1);
    expect(screen.queryByTestId("coding-waits")).toBeNull();
  });
});
