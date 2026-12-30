/**
 * The Coding Agent app draws no inputs but its message boxes (the 2026-10-30
 * redesign, the owner: "delete all inputs from the coding agent ui"; the
 * approved project page of TASK-4033 then put ONE conversation in each
 * project). Home, a project's overview, Files and Changes, a run's page live
 * and settled, and a team's page draw not one `input`, `textarea`, `select` or
 * contenteditable element of any other kind: a file is edited in the Files app,
 * and a folder is picked from a listing.
 *
 * The exceptions, named here so the rule stays honest: the project's message box
 * (`Talk`: its words, its pictures and what Send does) and the message to one
 * job on that job's page (`Tell`), counted by name below so nothing else can
 * hide behind them; the Settings page
 * (`CodingAgentSettingsPanel` and what the app adds under its Advanced, the
 * consent face — the model, effort and role selects, the commit-author fields,
 * the GitHub and account cards, and one project's MCP servers, whose route
 * refuses the agent: a sentence in the chat must not grant a run a tool the
 * owner never ticked), the first-run wizard (`CodingAgentSetupWizard`, the same
 * consent as a flow), a project's Context page (`ProjectContext`, TASK-4034: the
 * owner writes the standing instructions and what the tasks should remember
 * there, beside the overview and not drawn until it is opened), a
 * live run's acceptance list AFTER the owner taps Edit checks
 * (`CodingRunAcceptance`: the checks that define done are the owner's to set
 * before the checker looks, and the card itself is text), and the reason asked
 * for AFTER the owner taps Accept as it is on a run that gave up on its checks. Among the settings of
 * one project is its Proof pack, whose command and time limit take fields only
 * AFTER the owner taps Change (`CodingProjectProofPackCard`). The Settings case
 * below is the positive control: the same query finds fields THERE, so a green
 * run on the other faces means "none drawn", not "nothing looked".
 *
 * Realistic fixtures on purpose: a team at work, a live
 * run with its three-tab live card, a settled run with a result, files
 * touched, a commit, a PR and a worktree, a project with a tree, an open file
 * and a Changes tab with a commit log — the states where a field used to sit.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { renderOnProjects as render } from "@/tests/helpers/coding-app";
import { openAdvanced, openFolds } from "@/tests/helpers/open-folds";
import { translations } from "@/lib/translations";
import CodingAgentApp from "@/components/CodingAgentApp";
import { clearDesks } from "@/components/coding/desk";

const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t }) }));
// xterm and noVNC never render in jsdom; the live card only needs to know it
// embedded them. Neither mock draws a field, as neither real one does: the
// terminal is a canvas and the browser pane is a view-only picture.
vi.mock("@/components/TerminalApp", () => ({ default: () => <div data-testid="terminal-mock" /> }));
vi.mock("@/components/VNCApp", () => ({ default: () => <div data-testid="vnc-mock" /> }));

const FIELDS = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
/** The message boxes, by the names they are drawn with: the project's own, and a job's. */
const MESSAGE_BOX = ["input#coding-write-file", "select#coding-write-way", "textarea#coding-write-text"];
const JOB_BOX = ["textarea#coding-tell-text"];
/** Every other field on the page, named so a failure says which one came back. */
const fields = () => every().filter((name) => ![...MESSAGE_BOX, ...JOB_BOX].includes(name));
function every(): string[] {
  return Array.from(document.body.querySelectorAll(FIELDS)).map((el) => {
    const id = el.getAttribute("data-testid") ?? el.getAttribute("id") ?? el.getAttribute("name") ?? "";
    return `${el.tagName.toLowerCase()}${id ? `#${id}` : ""}`;
  });
}

const NOW = Date.now();
const DIR = "/srv/projects/site";
const SITE = {
  folder: "site", directory: DIR, kind: "codeProject", name: "My Site",
  lastCommit: { subject: "Coding agent: add a dark mode toggle", date: NOW - 3 * 3600_000 },
  onDesktop: true, latestRun: null, iconUrl: null,
  app: { name: "My Site", description: "A site", kind: "static", port: null },
};
const SHOP = { ...SITE, folder: "shop", directory: "/srv/projects/shop", kind: "folder", name: "My Shop", onDesktop: false, app: null };

/** The checks that define done (src/lib/coding-acceptance.ts), as a run's record carries them. */
const CHECKS = [
  { id: "c1", text: "npm test passes", evidence: "test", origin: "agent" },
  { id: "c2", text: "The header shows the toggle", evidence: "screenshot", origin: "agent" },
];
const ACCEPTANCE = { minFiles: 3, given: false, checks: CHECKS, state: "ready", results: [], rounds: 0, fixRounds: 0, checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null };

const DONE = {
  acceptance: {
    ...ACCEPTANCE, state: "failed", rounds: 1, checkerRunId: "run-check0001", checkedAt: NOW - 70_000,
    results: [{ id: "c1", result: "pass", evidence: "12 passed", checkedAt: NOW - 70_000 }, { id: "c2", result: "fail", evidence: "No toggle; saved shot-1.png", checkedAt: NOW - 70_000 }],
  },
  id: "run-done0001", task: "Add a dark mode toggle\n\nKeep the palette; the toggle lives in the header.", directory: DIR, projectId: "site",
  source: "agent", status: "completed", startedAt: NOW - 900_000, completedAt: NOW - 60_000,
  summary: "Added the toggle in index.html. Verify by opening the page.", error: null,
  numTurns: 14, maxTurns: 2000, tokensUsed: 48_120, filesTouched: ["index.html", "app.js", "styles.css"], permissionDenials: 0,
  progress: ["Reading index.html", "Writing app.js", "$ npm test"], progressAt: [NOW - 890_000, NOW - 600_000, NOW - 120_000],
  commit: "abc1234def5678",
  pr: {
    phase: "merged", number: 12, url: "https://github.com/owner/site/pull/12", branch: "clawbox/run-done0001", base: "master",
    checks: { total: 2, passed: 2, failed: 0, pending: 0 }, detail: null, startedAt: NOW - 500_000, endedAt: NOW - 70_000, reviewOk: true, foundBy: "opened",
  },
  worktree: { path: "/srv/projects/.worktrees/run-done0001", branch: "clawbox/run-done0001", base: "master", project: DIR, removed: false },
  artifacts: [{ name: "report.md", bytes: 120, kind: "markdown" }, { name: "shot-1.png", bytes: 20_480, kind: "image" }],
  effort: "max", provider: "anthropic",
  // The box's proof pack (src/lib/coding-proof-pack.ts), as a full read carries it.
  proofPack: {
    version: 1, runId: "run-done0001", writtenAt: NOW - 50_000, complete: true, reason: null,
    finishSteps: { status: "present", reason: null, verdict: "passed", steps: [{ id: "node-test", name: "Tests (vitest)", command: "npm test", result: "pass", reason: null, durationMs: 4_000, output: "12 passed" }] },
    acceptance: { status: "present", reason: null, state: "failed", checks: [{ id: "c1", text: "npm test passes", result: "pass", evidence: "12 passed" }, { id: "c2", text: "The header shows the toggle", result: "fail", evidence: "No toggle" }] },
    diff: { status: "present", reason: null, files: [{ path: "index.html", added: 4, removed: 1 }], totals: { files: 1, added: 4, removed: 1, commits: 1 }, commits: [{ sha: "abc1234", subject: "Add a dark mode toggle" }] },
    screens: { status: "present", reason: null, shots: [{ name: "proof-screen-1-desktop.png", page: "/", viewport: "desktop" }] },
    custom: { status: "not_applicable", reason: "the project set no proof command", command: null, exitCode: null, timedOut: false, durationMs: 0, output: "", files: [] },
    pr: { number: 12, url: "https://github.com/owner/site/pull/12" },
  },
};
const LIVE = {
  ...DONE, id: "run-live00001", task: "Wire the settings drawer", status: "running", completedAt: null, summary: null,
  commit: null, pr: null, worktree: null, artifacts: [], numTurns: 3, tokensUsed: 2_400,
  progress: ["Reading index.html", "Writing drawer.js"], progressAt: [NOW - 50_000, NOW - 5_000],
  transcriptPath: "/srv/harness/projects/x/s.jsonl",
  plan: [{ text: "Read the layout", done: true }, { text: "Add the drawer", done: false }],
  acceptance: ACCEPTANCE,
};
const TEAM = {
  id: "team-live000001", goal: "Ship the toggle and the settings drawer", projectId: "site", directory: DIR, source: "agent", status: "working",
  plannerRunId: "run-plan00001", branch: "clawbox/team-live000001", base: "master",
  runs: [{ id: "run-plan00001", role: "planner", taskId: null }, { id: LIVE.id, role: "worker", taskId: "t2" }],
  agents: { planner: 1, workers: 1, reviewers: 0, total: 2 },
  tasks: [
    { task_id: "t1", task_description: "Settings drawer", assigned_to: null, status: "complete", result: "done", depends_on: [], review: { verdict: "accepted", notes: "", at: NOW - 100_000 }, attempts: 1 },
    { task_id: "t2", task_description: "Toggle", assigned_to: LIVE.id, status: "in_progress", result: null, depends_on: ["t1"], review: null, attempts: 1, acceptance: ACCEPTANCE },
  ],
  log: [{ ts: NOW - 200_000, actor: { kind: "owner" }, type: "team_created", message: "Team created", payload: null }],
  alerts: 0, error: null, shape: null, repoMap: null, singleRun: false, dynamic: false, lastLeadAt: 0, finalReview: null, pr: null,
  createdAt: NOW - 200_000, updatedAt: NOW - 5_000, finishedAt: null,
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stubBox() {
  const runs = [LIVE, DONE];
  const teams = [TEAM];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    const q = new URL(url, "http://box").searchParams;
    if (url.startsWith("/setup-api/coding-agent/status")) {
      return json({
        enabled: true, ready: true, readiness: { ready: true, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, problems: [] },
        running: 1, harnessCommand: "claude-ds", maxTaskChars: 4000, defaultDirectory: "/srv/projects", setupComplete: true,
        effort: "max", effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"], reviewPass: false, historyRetention: "standard",
      });
    }
    if (url === "/setup-api/ai-models/status") return json({ clawaiConfigured: true, clawaiAccountTier: "flash" });
    if (url.startsWith("/setup-api/coding-agent/runs?history=1")) return json({ runs: [], total: 0, offset: 0 });
    if (url.startsWith("/setup-api/coding-agent/runs?id=")) {
      const run = runs.find((r) => r.id === q.get("id"));
      return run ? json({ run }) : json({ error: "no such run" }, 404);
    }
    if (url.startsWith("/setup-api/coding-agent/runs")) return json({ runs });
    if (url.startsWith("/setup-api/coding-agent/team?id=")) {
      const team = teams.find((x) => x.id === q.get("id"));
      return team ? json({ team }) : json({ error: "no such team" }, 404);
    }
    if (url.startsWith("/setup-api/coding-agent/team")) return json({ teams });
    if (url.startsWith("/setup-api/coding-agent/projects")) return json({ directory: "/srv/projects", projects: [SITE, SHOP] });
    if (url.startsWith("/setup-api/coding-agent/tree?") && q.get("file")) {
      return json({ file: { path: q.get("file"), content: "<!doctype html>\n<h1>Hi</h1>\n", size: 28, truncated: false, binary: false } });
    }
    if (url.startsWith("/setup-api/coding-agent/tree?")) {
      return json({ listing: { path: q.get("path") ?? "", truncated: false, entries: [
        { name: "src", type: "directory", size: null, modified: null },
        { name: "index.html", type: "file", size: 120, modified: null },
      ] } });
    }
    if (url.startsWith("/setup-api/coding-agent/git?")) {
      if (url.includes("changes=1")) {
        return json({
          changes: { available: true, truncated: false, additions: 4, deletions: 1, files: [{ path: "index.html", status: "modified", additions: 4, deletions: 1 }] },
          log: [{ sha: "abc1234def5678", subject: "Add a dark mode toggle", date: NOW - 60_000 }, { sha: "0123456789abcdef", subject: "Initial commit", date: NOW - 86_400_000 }],
        });
      }
      if (q.get("diff")) return json({ diff: { path: q.get("diff"), text: "--- a/index.html\n+++ b/index.html\n@@ -1 +1 @@\n-<h1>Hi</h1>\n+<h1>Hello</h1>\n", binary: false, truncated: false } });
      return json({ git: { branch: "master", commits: 12, remote: "git@github.com:owner/site.git", lastCommit: { subject: "Add a dark mode toggle", date: NOW - 60_000 } } });
    }
    if (url === "/setup-api/coding-agent/git") return json({ installed: true, connected: true, login: "owner", loginCommand: "gh auth login" });
    if (url.startsWith("/setup-api/coding-agent/artifacts")) {
      if ((q.get("file") ?? "").endsWith("report.md")) return new Response("# Result\n\nThe toggle works.", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
      return json({ error: "There is no such artifact.", kind: "not_found" }, 404);
    }
    if (url === "/setup-api/coding-agent/settings?project=site&kind=codeProject") {
      return json({ projectProofPack: { project: "site", kind: "codeProject", publish: "summary", screens: true, command: null, timeoutSec: 300, publishModes: ["summary", "detailed", "none"], minTimeoutSec: 10, maxTimeoutSec: 900, maxCommandChars: 300 } });
    }
    if (url === "/setup-api/users/me") return json({ user: null });
    if (init?.method && init.method !== "GET") return json({ ok: true });
    return json({ error: "unexpected" }, 404);
  }));
}

async function openProject() {
  fireEvent.click(await screen.findByTestId("coding-agent-project-open-site"));
  return screen.findByTestId("coding-agent-project-page");
}

async function openTeam() {
  const project = await openProject();
  fireEvent.click(await within(project).findByTestId(`coding-agent-live-open-team-${TEAM.id}`));
  return screen.findByTestId("coding-agent-team-page");
}

/** The live run is its team's: its page is one press from the team's. The settled one is a row in Done. */
async function openRun(id: string) {
  if (id === LIVE.id) fireEvent.click(within(await openTeam()).getByTestId("coding-team-task-open-t2"));
  else {
    await openProject();
    fireEvent.click(await screen.findByTestId("coding-overview-done-open"));
    fireEvent.click(await screen.findByTestId(`coding-agent-details-${id}`));
  }
  return screen.findByTestId("coding-agent-run-page");
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearDesks();
});

describe("the Coding Agent app draws no inputs but its message boxes (the 2026-10-30 rule)", () => {
  it("the projects, and everything that is finished", async () => {
    stubBox();
    render(<CodingAgentApp />);
    expect(await screen.findByTestId("coding-agent-project-site")).toBeInTheDocument();
    expect(every()).toEqual([]);
    fireEvent.click(screen.getByTestId("coding-agent-finished-open"));
    await screen.findByTestId(`coding-agent-run-row-${DONE.id}`);
    expect(every()).toEqual([]);
  });

  it("a project's page: the overview, then Files with a file open, then Changes with a commit chosen", async () => {
    stubBox();
    render(<CodingAgentApp />);
    const page = await openProject();
    // The team at work is a row, the live run is inside it — the states that once came with a task box.
    await within(page).findByTestId(`coding-agent-live-team-${TEAM.id}`);
    fireEvent.click(screen.getByTestId("coding-overview-done-open"));
    await within(page).findByTestId(`coding-agent-run-row-${DONE.id}`);
    expect(fields()).toEqual([]);
    // The one message box, whole and once: the named exception is really there.
    expect(every().sort()).toEqual(MESSAGE_BOX);

    fireEvent.click(screen.getByTestId("coding-pane-context"));
    fireEvent.click(await screen.findByTestId("coding-project-context-files"));
    const files = await screen.findByTestId("coding-agent-project-files");
    const inFiles = () => files.querySelectorAll(FIELDS).length;
    const tree = await screen.findByTestId("coding-agent-file-tree");
    fireEvent.click(await within(tree).findByTestId("coding-agent-tree-index.html"));
    // The viewer is read-only: the shared editor without `onChange` draws no textarea.
    await screen.findByTestId("coding-agent-file-view");
    await waitFor(() => expect(screen.getByTestId("coding-agent-file-view")).toHaveTextContent("Hi"));
    expect(inFiles()).toBe(0);

    fireEvent.click(screen.getByTestId("coding-agent-workspace-changes"));
    await screen.findByTestId("coding-agent-change-label");
    // Newer / Older stand where the commit <select> used to.
    await waitFor(() => expect(screen.getByTestId("coding-agent-change-older")).toBeInTheDocument());
    expect(screen.queryByTestId("coding-agent-change-picker")).toBeNull();
    expect(inFiles()).toBe(0);
  });

  it("a live run's page, on each tab of its live card", async () => {
    stubBox();
    render(<CodingAgentApp />);
    const page = await openRun(LIVE.id);
    expect(page).toHaveAttribute("data-live", "true");
    await within(page).findByTestId("coding-agent-live-card");
    expect(fields()).toEqual([]);
    for (const tab of ["terminal", "browser", "timeline"]) {
      fireEvent.click(within(page).getByTestId(`coding-agent-live-tab-${tab}`));
      expect(fields()).toEqual([]);
    }
    // Steering is the message to this very run: the other named exception, once.
    expect(every().sort()).toEqual([...MESSAGE_BOX.slice(0, 2), ...JOB_BOX, MESSAGE_BOX[2]]);
    expect(within(page).getByTestId("coding-tell-text")).toBeInTheDocument();
    // The acceptance card is text and a button until the owner asks to edit.
    expect(within(page).getByTestId("coding-agent-acceptance-edit")).toBeInTheDocument();
  });

  it("the named exception: a live run's acceptance list takes fields only after the owner taps Edit checks", async () => {
    stubBox();
    render(<CodingAgentApp />);
    const page = await openRun(LIVE.id);
    expect(fields()).toEqual([]);
    fireEvent.click(within(page).getByTestId("coding-agent-acceptance-edit"));
    expect(fields().length).toBeGreaterThan(0);
    fireEvent.click(within(page).getByTestId("coding-agent-acceptance-edit-cancel"));
    expect(fields()).toEqual([]);
  });

  it("a settled run's page: result, what changed, the worktree line, the commit and the PR", async () => {
    stubBox();
    render(<CodingAgentApp />);
    const page = await openRun(DONE.id);
    await within(page).findByTestId("coding-agent-summary");
    await within(page).findByTestId("coding-agent-run-changed");
    // The proof pack card: every section, the screenshots and the links are text, pictures and links.
    const proof = within(page).getByTestId("coding-run-proof-pack");
    for (const key of ["finishSteps", "acceptance", "diff", "screens", "custom"]) expect(within(proof).getByTestId(`coding-run-proof-section-${key}`)).toBeInTheDocument();
    expect(within(proof).getByTestId("coding-run-proof-reason-custom")).toHaveTextContent("the project set no proof command");
    // The folds opened too: the run id with its copy button is text and a button.
    await openFolds(page);
    expect(within(page).getByTestId("coding-agent-run-more")).toHaveTextContent(DONE.id);
    expect(fields()).toEqual([]);
  });

  it("the named exception: a project's Proof pack fold takes fields only after the owner taps Change", async () => {
    stubBox();
    render(<CodingAgentApp />);
    fireEvent.click(await screen.findByTestId("coding-agent-settings-open"));
    await openAdvanced();
    const fold = await screen.findByTestId("coding-project-proof-pack");
    const inFold = () => fold.querySelectorAll("input, textarea, select").length;
    fireEvent.click(within(fold).getByTestId("coding-project-proof-pack-open"));
    // Unfolded and read: what is published and the screenshots are buttons.
    await within(fold).findByTestId("coding-project-proof-publish-summary");
    expect(inFold()).toBe(0);
    fireEvent.click(within(fold).getByTestId("coding-project-proof-command-change"));
    expect(inFold()).toBeGreaterThan(0);
    fireEvent.click(within(fold).getByTestId("coding-project-proof-command-cancel"));
    expect(inFold()).toBe(0);
  });

  it("a team's page: the chart, the tasks, the PR card and Details", async () => {
    stubBox();
    render(<CodingAgentApp />);
    const page = await openTeam();
    await within(page).findByTestId("coding-team-task-t1");
    expect(within(page).getAllByTestId("coding-team-diagram")).toHaveLength(1);
    await openFolds(page);
    expect(within(page).getByTestId("coding-team-branch")).toBeVisible();
    expect(fields()).toEqual([]);
  });

  it("the named exception: Settings keeps its fields, which is also how this file knows it is looking", async () => {
    stubBox();
    render(<CodingAgentApp />);
    fireEvent.click(await screen.findByTestId("coding-agent-settings-open"));
    await screen.findByTestId("coding-agent-settings-advanced-open");
    await openFolds();
    await waitFor(() => expect(fields().length).toBeGreaterThan(0));
  });
});
