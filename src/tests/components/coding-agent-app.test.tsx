/**
 * The Coding Agent app (src/components/CodingAgentApp.tsx), opened from the
 * desktop icon of the same name.
 *
 * The app shows the owner whether the agent is on, what a run needs and what
 * recent runs did, using the real English strings so a missing key fails
 * here rather than on screen. The switch and the other settings live in
 * Settings → Coding Agent now (coding-agent-settings-panel.test.tsx); the
 * app only links there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { renderOnProjects as render } from "@/tests/helpers/coding-app";
import { openAdvanced, openFolds } from "@/tests/helpers/open-folds";
import { translations } from "@/lib/translations";
import CodingAgentApp, { installedAppId } from "@/components/CodingAgentApp";
import { clearDesks } from "@/components/coding/desk";
import { CHAT_MESSAGE_EVENT, CODING_AGENT_CHANGED_EVENT, CODING_DECISION_CHANGED_EVENT, CODING_RUN_STARTED_EVENT, NEW_APP_EVENT, OPEN_CHAT_EVENT, OPEN_CODING_DECISION_EVENT, OPEN_CODING_RUN_EVENT, OPEN_CODING_TEAM_EVENT } from "@/lib/ui-events";

// One stable `t`, as the real hook provides (it is memoised on the locale
// table) — a fresh function per render would be a different contract.
const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
// xterm never renders in jsdom; the run page only needs to know it embedded one.
vi.mock("@/components/TerminalApp", () => ({
  default: ({ initialCommand }: { initialCommand?: string }) => <div data-testid="terminal-mock" data-command={initialCommand ?? ""} />,
}));

vi.mock("@/lib/i18n", () => ({
  useT: () => ({ locale: "en", t }),
}));
// noVNC never connects in jsdom; the run page only needs to know it embedded
// the screen, and that it embedded it as a picture (view-only, no paste).
vi.mock("@/components/VNCApp", () => ({
  default: ({ viewOnly, pasteButton }: { viewOnly?: boolean; pasteButton?: string }) => (
    <div data-testid="vnc-mock" data-view-only={String(Boolean(viewOnly))} data-paste={pasteButton ?? "overlay"} />
  ),
}));

const READY = { ready: true, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, problems: [] as string[] };
const NOT_READY = {
  ready: false, wrapperInstalled: true, claudeInstalled: false, clawaiConnected: true,
  problems: ["Claude Code is not installed on this ClawBox. Run: sudo bash install.sh --step coding_harness"],
};

const RUN = {
  id: "run-k3x9q2ab",
  task: "Add a dark mode toggle",
  directory: "/home/clawbox/clawbox/data/code-projects/site",
  projectId: "site",
  source: "agent",
  status: "completed",
  startedAt: Date.now() - 90_000,
  completedAt: Date.now() - 5_000,
  summary: "Added the toggle in index.html. Verify by opening the page.",
  error: null,
  numTurns: 4,
  filesTouched: ["index.html"],
  permissionDenials: 1,
  progress: [],
};

const PROJECT = {
  folder: "site",
  directory: "/home/clawbox/Projects/site",
  kind: "folder",
  name: "My Site",
  lastCommit: { subject: "Coding agent: add a dark mode toggle", date: Date.now() - 3 * 3600_000 },
  onDesktop: true,
  latestRun: null,
};

/**
 * Leave the wizard's intro. The button is behind the paid-plan gate, whose own
 * poll has to answer before it is anything but disabled — `useClawboxLogin`
 * starts every mount at "not signed in" and only the first tick settles it.
 */
async function leaveWizardIntro() {
  const enable = await screen.findByTestId("coding-agent-wizard-enable");
  await waitFor(() => expect(enable).not.toBeDisabled());
  fireEvent.click(enable);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

let posts: { url: string; body: unknown }[];
/** Every git-block read, query string included — which project it asked about. */
let gitReads: string[];
/** Every page of older runs asked for, query string included. */
let olderReads: string[];

/** The device, as far as this component can tell. */
/** Past the GitHub step, onto the project folder. */
async function passGithubStep() {
  fireEvent.click(screen.getByTestId("coding-agent-wizard-next"));
  await screen.findByTestId("coding-agent-wizard-folder");
}

function stubFetch(
  // `setupComplete` defaults to true: every test below is about a box whose
  // owner has been through the wizard, which is also what the route answers
  // for any box with the switch on. Pass false to get the wizard itself.
  status: { enabled: boolean; readiness: typeof READY | typeof NOT_READY; setupComplete?: boolean },
  runsArg: unknown[] = [],
  opts: {
    artifacts?: Record<string, string>; projects?: unknown[]; projectsDir?: string | null; transcriptPath?: string;
    git?: { branch: string | null; commits: number; remote: string | null; lastCommit: { subject: string; date: number } | null };
    /** The GitHub account, as GET /setup-api/coding-agent/git answers without a query. */
    github?: Record<string, unknown>;
    /** The project's root listing, as the tree route answers it. */
    tree?: { entries: { name: string; type: "file" | "directory"; size: number | null; modified: string | null }[] };
    /** What changed, as `git?…&changes=1` answers it. */
    changes?: Record<string, unknown>;
    /** The delete route's preview, as `GET projects/delete?folder=…` answers it. */
    deletePreview?: Record<string, unknown>;
    /** The older runs "keep everything" kept, as `runs?history=1&project=` pages them. */
    older?: unknown[];
    /** The decision inbox, as GET /setup-api/coding-agent/decisions?status=all lists it — read on every call, so a test may change it. */
    decisions?: unknown[];
    /** …and what it says their runs and teams are called. */
    decisionNames?: Record<string, unknown>;
  } = {},
) {
  let runs = runsArg;
  posts = [];
  gitReads = [];
  olderReads = [];
  const projects = {
    directory: opts.projectsDir === undefined ? "/home/clawbox/Projects" : opts.projectsDir,
    projects: opts.projects ?? [],
  };
  // POST enable moves the device on — a fixture where finishing the wizard
  // left `setupComplete` false would keep the wizard on screen and could never
  // show that the home page comes back. Held as OVERRIDES rather than copies
  // so a test that mutates the object it passed in (as the CODING_AGENT_CHANGED
  // one does) still steers the answer.
  let enabledPosted: boolean | null = null;
  let setupCompletePosted: boolean | null = null;
  // undefined until a post carries the field; null is a posted "clear it".
  let directoryPosted: string | null | undefined;
  const isEnabled = () => enabledPosted ?? status.enabled;
  const payload = () => ({
    enabled: isEnabled(),
    ready: isEnabled() && status.readiness.ready,
    readiness: status.readiness,
    running: 0,
    harnessCommand: "claude-ds",
    maxTaskChars: 4000,
    // The harness self-test now runs in the owner's OWN project folder, so a
    // fixture with no default folder is a box that legitimately refuses to
    // start it. Mirrors the projects payload above, and the tests that mean
    // "nothing is set" pass projectsDir: null and get that here too.
    defaultDirectory: directoryPosted !== undefined
      ? directoryPosted
      : (opts.projectsDir === undefined ? "/home/clawbox/Projects" : opts.projectsDir),
    setupComplete: setupCompletePosted ?? status.setupComplete ?? true,
    effort: "ultracode",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
    reviewPass: false,
  });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.startsWith("/setup-api/coding-agent/status")) return json(payload());
    if (url === "/setup-api/coding-agent/history") return json({ usage: { pullRequests: 0 } });
    // The wizard's first step is behind the paid-plan gate (owner's decision,
    // 2026-09-14), so every box in this suite is on a paid plan. `flash` is
    // the plan marketed as Pro — the internal names are off by one.
    if (url === "/setup-api/ai-models/status") {
      return json({ clawaiConfigured: true, clawaiAccountTier: "flash" });
    }
    if (url.startsWith("/setup-api/coding-agent/runs") && init?.method === "DELETE") {
      posts.push({ url: "/setup-api/coding-agent/runs", body: "DELETE" });
      const before = runs.length;
      // The device keeps a run still in flight, whatever was asked.
      runs = runs.filter((r) => (r as { status?: string }).status === "running");
      return json({ cleared: before - runs.length });
    }
    if (url.startsWith("/setup-api/coding-agent/runs?history=1")) {
      const q = new URL(url, "http://box").searchParams;
      olderReads.push(url);
      const all = opts.older ?? [];
      const offset = Number(q.get("offset") ?? "0");
      return json({ runs: all.slice(offset, offset + Number(q.get("limit") ?? "20")), total: all.length, offset });
    }
    if (url.startsWith("/setup-api/coding-agent/runs")) return json({ runs });
    // Removing a project folder — BEFORE the listing below, whose `startsWith`
    // would otherwise swallow it. The removal answers the re-read listing the
    // way the real route does, so what the list shows afterwards is the box's
    // answer and not the component's own optimism.
    if (url.startsWith("/setup-api/coding-agent/projects/delete")) {
      if (init?.method === "DELETE") {
        const body = JSON.parse(String(init.body)) as { folder: string };
        posts.push({ url: "/setup-api/coding-agent/projects/delete", body });
        projects.projects = (projects.projects as { folder?: string }[]).filter((p) => p.folder !== body.folder);
        return json({
          ok: true,
          folder: body.folder,
          trashPath: `/home/clawbox/clawbox/data/deleted-projects/${body.folder}--20260913T120000Z`,
          retentionDays: 30,
          retentionMax: 10,
          secretsRemoved: [],
          metadataKeptFor: null,
          prunedEarly: [],
          runsKept: 0,
          projects: projects.projects,
          projectsDirectory: projects.directory,
        });
      }
      const folder = new URL(url, "http://localhost").searchParams.get("folder") ?? "";
      return json(opts.deletePreview ?? {
        folder,
        kind: "folder",
        directory: `/home/clawbox/Projects/${folder}`,
        size: { bytes: 2048, files: 7, truncated: false },
        unsaved: { dirty: [], dirtyCount: 0, dirtyTruncated: false, unpushed: 0, stashes: 0, ignored: [], ignoredCount: 0, ignoredTruncated: false, worktrees: [], notARepository: false, any: false },
        liveRuns: [],
        secretNames: [],
        runCount: 0,
        retentionDays: 30,
        retentionMax: 10,
        trashCount: 0,
        wouldPurge: [],
        refusal: null,
      });
    }
    if (url.startsWith("/setup-api/coding-agent/projects")) return json(projects);
    if (url.startsWith("/setup-api/coding-agent/tree?")) {
      return json({ listing: { path: "", truncated: false, ...(opts.tree ?? { entries: [] }) } });
    }
    if (url.startsWith("/setup-api/coding-agent/git?")) {
      // The route answers `{ git }` for the one project the query names, and
      // `{ changes, log }` when the workspace's Changes tab asks.
      gitReads.push(url);
      if (url.includes("changes=1")) {
        return json({ changes: opts.changes ?? { available: true, truncated: false, additions: 0, deletions: 0, files: [] }, log: [] });
      }
      return json({ git: opts.git ?? { branch: null, commits: 0, remote: null, lastCommit: null } });
    }
    if (url === "/setup-api/coding-agent/git" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { action?: string };
      posts.push({ url, body });
      // Create PR: the branch's pull request, opened on GitHub.
      if (body.action === "pr") return json({ number: 12, url: "https://github.com/yalexx/site/pull/12", existing: false, branch: "clawbox/run-1", base: "master" });
      // A backup: the folder is pushed, private, to a repo named after it.
      return json({ repo: "owner/site", created: true });
    }
    if (url === "/setup-api/coding-agent/git") {
      return json(opts.github ?? { installed: false, connected: false, login: null, loginCommand: "gh auth login" });
    }
    if (url === "/setup-api/coding-agent/start" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { runId?: string };
      posts.push({ url, body });
      runs = runs.map((r) => {
        const run = r as { id?: string };
        return run.id === body.runId ? { ...run, status: "running", completedAt: null } : r;
      });
      return json({ started: true, run: runs.find((r) => (r as { id?: string }).id === body.runId) }, 202);
    }
    if (url.startsWith("/setup-api/coding-agent/artifacts")) {
      // The route serves every non-image as text/plain, whatever it holds.
      const file = new URL(url, "http://box").searchParams.get("file") ?? "";
      const text = opts.artifacts?.[file];
      if (text === undefined) return json({ error: "There is no such artifact.", kind: "not_found" }, 404);
      return new Response(text, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (url === "/setup-api/coding-agent/stop" && init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return json({ run: { ...RUN, status: "stopped" } });
    }
    if (url === "/setup-api/coding-agent/worktree" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { runId: string };
      posts.push({ url, body });
      // The route answers the re-read record; the card redraws from THAT
      // rather than waiting for the next poll.
      runs = (runs as { id: string; worktree?: { removed: boolean } | null }[]).map(
        (r) => (r.id === body.runId && r.worktree ? { ...r, worktree: { ...r.worktree, removed: true } } : r),
      );
      return json({ run: (runs as { id: string }[]).find((r) => r.id === body.runId) });
    }
    if (url === "/setup-api/code" && init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return json({ success: true });
    }
    if (url === "/setup-api/coding-agent/browse" && init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return json({ root: "/home/clawbox", path: "/home/clawbox/Projects/harness-test", parent: "/home/clawbox/Projects", entries: [] });
    }
    if (url === "/setup-api/coding-agent/enable" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push({ url, body });
      if (typeof body.enabled === "boolean") enabledPosted = body.enabled;
      if (typeof body.setupComplete === "boolean") setupCompletePosted = body.setupComplete;
      // Held like the other overrides: the real route re-reads persisted state,
      // so a later post that says nothing about the folder keeps the saved one.
      if ("defaultDirectory" in body) directoryPosted = body.defaultDirectory as string | null;
      // The route answers the whole status, re-read after the change.
      return json(payload());
    }
    if (url === "/setup-api/coding-agent/claude-install" && init?.method === "POST") {
      posts.push({ url, body: null });
      return json(payload());
    }
    if (url === "/setup-api/coding-agent/message" && init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return json({ delivery: "after_tool_call" });
    }
    if (url === "/setup-api/coding-agent/run" && init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      // The started run is in the listing from the next poll on, as the
      // runner's record is on the box — carrying its transcript path when the
      // test says Claude Code has opened the file by then.
      const started = { ...RUN, id: "run-smoke001", status: "running", completedAt: null, transcriptPath: opts.transcriptPath ?? null };
      runs = [started, ...runs];
      return json({ started: true, run: started }, 202);
    }
    if (url.startsWith("/setup-api/coding-agent/decisions") && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { id: string; choice: string };
      posts.push({ url: "/setup-api/coding-agent/decisions", body });
      const list = (opts.decisions ?? []) as Record<string, unknown>[];
      const at = list.findIndex((d) => d.id === body.id);
      if (at < 0) return json({ error: "There is no such decision in the inbox.", code: "not_found" }, 404);
      list[at] = { ...list[at], status: "closed", closedAt: Date.now(), closedReason: "answered", answer: { choiceId: body.choice, text: null, by: "owner", via: "app", name: null, at: Date.now() } };
      return json({ decision: list[at], already: false });
    }
    if (url.startsWith("/setup-api/coding-agent/decisions")) return json({ decisions: opts.decisions ?? [], names: opts.decisionNames });
    return json({ error: "unexpected" }, 404);
  }));
}

beforeEach(() => {
  posts = [];
  gitReads = [];
  // What was half-written, or open, in a project is kept for as long as the app is loaded.
  clearDesks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The runs list is behind a button now — open it the way a person would. */
/** The runs list is OPEN by default now — this only waits for it. */
/** A code project the RUN fixture belongs to — runs live on project pages now. */
const SITE_PROJECT = { ...PROJECT, kind: "codeProject" };

/** Back to the first page: the projects. */
async function toHome() {
  await waitFor(() => expect(screen.queryByTestId("coding-agent-new") ?? screen.queryByTestId("coding-agent-settings-open") ?? screen.queryByTestId("coding-agent-panel-back")).not.toBeNull());
  // A file, a team, a run, its project: never more levels than this.
  for (let up = 0; up < 4 && screen.queryByTestId("coding-agent-panel-back"); up++) fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
  await screen.findByTestId("coding-agent-settings-open");
}

/**
 * What were pages in the sidebar: the projects are the first page, the
 * settings are behind its gear, and everything that is finished is a fold at
 * its end. Before setup the wizard still has the settings beside it.
 */
async function toPage(id: "projects" | "finished" | "settings") {
  if (screen.queryByTestId("coding-agent-panel-nav-settings")) { fireEvent.click(screen.getByTestId(`coding-agent-panel-nav-${id}`)); return; }
  await toHome();
  if (id === "settings") fireEvent.click(screen.getByTestId("coding-agent-settings-open"));
  if (id === "finished") unfold("coding-agent-finished-open");
}

/** Opens a fold, once. */
function unfold(testId: string) {
  const button = screen.getByTestId(testId);
  if (button.getAttribute("aria-expanded") !== "true") fireEvent.click(button);
}

/** A project's page, from its line on the first page. */
async function openProject(folder: string) {
  await toPage("projects");
  fireEvent.click(await screen.findByTestId(`coding-agent-project-open-${folder}`));
  return screen.findByTestId("coding-agent-project-page");
}

/** A run is listed in its project's overview; what is over stands in its Done fold. */
async function openRuns() {
  if (!screen.queryByTestId("coding-agent-project-page")) await openProject("site");
  await screen.findByTestId("coding-overview");
  await openDone();
}

/** The project's folder: its files, what changed, and where the work is kept. A page of its Context. */
async function openFiles() {
  fireEvent.click(await screen.findByTestId("coding-pane-context"));
  fireEvent.click(await screen.findByTestId("coding-project-context-files"));
  await screen.findByTestId("coding-agent-workspace");
}

/** Opens a run from its row in the overview: what is not finished stands under Working, the rest under Ready or Done. */
async function openRow(id: string) {
  const pane = await screen.findByTestId("coding-overview");
  const row = await waitFor(() => {
    const found = pane.querySelector(`[data-testid="coding-agent-details-${id}"], [data-testid="coding-agent-live-open-run-${id}"]`);
    if (!found) throw new Error(`no row of ${id}`);
    return found;
  });
  fireEvent.click(row);
}

/** The message box's menu: the two ways into the chat's Create card. */
async function moreWays() {
  fireEvent.click(await screen.findByTestId("coding-write-more"));
  return screen;
}

async function openDone() {
  await screen.findByTestId("coding-overview");
  if (screen.queryByTestId("coding-overview-done-open")) unfold("coding-overview-done-open");
}

describe("CodingAgentApp", () => {
  it("says whether the agent is on, as the route said, and offers no switch of its own", async () => {
    stubFetch({ enabled: false, readiness: READY });
    render(<CodingAgentApp />);
    const off = await screen.findByTestId("coding-agent-state");
    expect(off).toHaveTextContent(translations.en["codingAgent.app.off"]);
    // The switch is on the settings page; a second one here would be a second
    // place to get the consent wrong. The way to it is one press.
    expect(within(off).getByTestId("coding-agent-off-settings")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-folder")).not.toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-effort")).not.toBeInTheDocument();
  });

  describe("first-run setup", () => {
    it("shows the wizard instead of the home page until setup is finished", async () => {
      // A box with no folder and no consent has nothing the home page can
      // offer — every button on it would name something that cannot happen.
      stubFetch({ enabled: false, readiness: READY, setupComplete: false });
      render(<CodingAgentApp />);
      expect(await screen.findByTestId("coding-agent-wizard")).toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-projects-section")).toBeNull();
      expect(screen.queryByTestId("coding-agent-new")).toBeNull();
    });

    it("starts the steps from the Enable button, GitHub first", async () => {
      stubFetch({ enabled: false, readiness: READY, setupComplete: false });
      render(<CodingAgentApp />);
      await leaveWizardIntro();
      expect(screen.getByTestId("coding-agent-wizard-github")).toBeInTheDocument();
      // GitHub is what a run pushes with, not what it needs to start, so the
      // step can be passed without an account.
      fireEvent.click(screen.getByTestId("coding-agent-wizard-next"));
    });

    it("asks for no effort, and says what the default and Ultracode cost", async () => {
      stubFetch({ enabled: false, readiness: READY, setupComplete: false });
      render(<CodingAgentApp />);
      await leaveWizardIntro();
      await passGithubStep();
      // One fewer first-run decision (SCA C3): a run starts at the box's own
      // default, and the Settings page is where the level is changed.
      expect(screen.queryByTestId("coding-agent-wizard-effort-ultracode")).toBeNull();
      expect(screen.queryByTestId("coding-agent-wizard-effort-low")).toBeNull();
      // The owner is still told what the heavier levels cost, before a bill does.
      expect(screen.getByTestId("coding-agent-wizard-cost").textContent)
        .toBe(translations.en["codingAgent.wizardEffortCost"]);
    });

    it("inside our Android app that line does not recommend a plan (TASK-4053)", async () => {
      vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 15; wv) ClawBoxApp/1.0.0");
      stubFetch({ enabled: false, readiness: READY, setupComplete: false });
      render(<CodingAgentApp />);
      await leaveWizardIntro();
      await passGithubStep();
      expect(screen.getByTestId("coding-agent-wizard-cost").textContent).toBe(translations.en["codingAgent.app.effortAbout"]);
    });

    it("saves the folder, the review pass and the switch in ONE post, and marks setup done", async () => {
      stubFetch({ enabled: false, readiness: READY, setupComplete: false });
      render(<CodingAgentApp />);
      await leaveWizardIntro();
      await passGithubStep();
      // The proposed folder is shown as text (2026-10-30: no typed path); the
      // picker is the one way to change it, and Next saves what is shown.
      expect(screen.getByTestId("coding-agent-wizard-folder")).toHaveTextContent("/home/clawbox/Projects");
      fireEvent.click(screen.getByTestId("coding-agent-wizard-next-harness"));
      await waitFor(() => expect(posts.some((p) => p.url === "/setup-api/coding-agent/enable")).toBe(true));
      const post = posts.find((p) => p.url === "/setup-api/coding-agent/enable");
      // The switch goes on here so the offered test run has an agent to run
      // on — and setup is declared UNFINISHED in the same post. Without that
      // explicit false the box has no flag, `enabled` stands in for one, and
      // the app decides setup is complete the moment the switch goes on: the
      // last step appeared for about a second and was replaced by the home
      // page.
      expect(post!.body).toEqual({
        defaultDirectory: "/home/clawbox/Projects",
        reviewPass: false,
        enabled: true,
        setupComplete: false,
      });
      // The browser question stands between this save and the last step, and
      // is a post of its own — the settings above are one post, not four.
      fireEvent.click(await screen.findByTestId("coding-agent-wizard-browser-skip"));
      expect(await screen.findByTestId("coding-agent-wizard-try-chat")).toBeInTheDocument();
    });

    it("finishes on Skip without starting a run", async () => {
      stubFetch({ enabled: false, readiness: READY, setupComplete: false });
      render(<CodingAgentApp />);
      await leaveWizardIntro();
      await passGithubStep();
      fireEvent.click(screen.getByTestId("coding-agent-wizard-next-harness"));
      fireEvent.click(await screen.findByTestId("coding-agent-wizard-browser-skip"));
      fireEvent.click(await screen.findByTestId("coding-agent-wizard-harness-skip"));
      // Three writes: the settings, the browser answer, then the flag.
      await waitFor(() => expect(
        posts.filter((p) => p.url === "/setup-api/coding-agent/enable").length,
      ).toBe(3));
      // The test is an offer, not a gate: skipping completes setup and starts
      // nothing.
      expect(posts.find((p) => p.url === "/setup-api/coding-agent/run")).toBeUndefined();
      expect(posts.at(-1)!.body).toEqual({ setupComplete: true });
      expect(await screen.findByTestId("coding-agent-projects-empty-panel")).toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-wizard")).toBeNull();
    });

    it("hands the first run to the chat and finishes when the owner asks for it", async () => {
      // "Try it in the chat" (2026-10-30): the wizard starts no run itself.
      // The chat is handed the one message that asks the assistant for the
      // smoke run, and the run then appears as a card there.
      stubFetch({ enabled: false, readiness: READY, setupComplete: false });
      const heard: string[] = [];
      const onMessage = (e: Event) => heard.push((e as CustomEvent<{ text: string }>).detail.text);
      window.addEventListener(CHAT_MESSAGE_EVENT, onMessage);
      try {
        render(<CodingAgentApp />);
        await leaveWizardIntro();
        await passGithubStep();
        fireEvent.click(screen.getByTestId("coding-agent-wizard-next-harness"));
        fireEvent.click(await screen.findByTestId("coding-agent-wizard-browser-skip"));
        fireEvent.click(await screen.findByTestId("coding-agent-wizard-try-chat"));
        await waitFor(() => expect(posts.at(-1)!.body).toEqual({ setupComplete: true }));
        await waitFor(() => expect(heard).toHaveLength(1));
        // The message names the scratch folder by its BARE name — the run
        // resolver reads that as "inside the default project folder" — and
        // calls the task a smoke test, so the brief does not inflate it.
        expect(heard[0]).toContain("\"harness-test\"");
        expect(heard[0]).toContain("smoke test");
        expect(heard[0]).toContain("coding_agent_run");
        // Nothing was posted to the run or browse routes from the app.
        expect(posts.some((p) => p.url === "/setup-api/coding-agent/run")).toBe(false);
        expect(posts.some((p) => p.url === "/setup-api/coding-agent/browse")).toBe(false);
        // ...and setup completes, landing the owner on home, the wizard gone.
        expect(await screen.findByTestId("coding-agent-projects-empty-panel")).toBeInTheDocument();
        expect(screen.queryByTestId("coding-agent-wizard")).toBeNull();
      } finally {
        window.removeEventListener(CHAT_MESSAGE_EVENT, onMessage);
      }
    });
  });

  it("opens its own embedded settings page from the Settings button, and comes back", async () => {
    // The settings moved INTO this app (the owner asked for them back): the
    // button flips to an in-app page hosting the full settings panel — no
    // desktop event, no navigation — and Back returns to the home list.
    stubFetch({ enabled: true, readiness: READY });
    const sections: string[] = [];
    const onSection = (e: Event) => sections.push((e as CustomEvent<{ section: string }>).detail.section);
    window.addEventListener("clawbox:open-settings-section", onSection);
    try {
      render(<CodingAgentApp />);
      // On, the first page has nothing to say about it.
      await screen.findByTestId("coding-agent-settings-open");
      expect(screen.queryByTestId("coding-agent-state")).toBeNull();
      await toPage("settings");
      expect(await screen.findByTestId("coding-agent-embedded-settings")).toBeInTheDocument();
      // Nothing was dispatched at the desktop — the page is ours now.
      expect(sections).toEqual([]);
      fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
      expect(screen.queryByTestId("coding-agent-embedded-settings")).toBeNull();
    } finally {
      window.removeEventListener("clawbox:open-settings-section", onSection);
    }
  });

  it("uses the same embedded settings on /app/coding — no navigation needed anymore", async () => {
    // Before the move this had to be a real link to /app/settings, because
    // the standalone page had no desktop listening. The panel ships inside
    // the app now, so the phone gets the same button and the same page.
    stubFetch({ enabled: true, readiness: READY });
    window.history.pushState({}, "", "/app/coding");
    try {
      render(<CodingAgentApp />);
      const button = await screen.findByTestId("coding-agent-settings-open");
      expect(button.tagName).toBe("BUTTON");
      fireEvent.click(button);
      expect(await screen.findByTestId("coding-agent-embedded-settings")).toBeInTheDocument();
    } finally {
      window.history.pushState({}, "", "/");
    }
  });

  it("expands a project into its own page: project data, git block, and only its runs", async () => {
    // The home list stays clean: a project's history lives on the project's
    // page, and runs that belong to no listed project stay on home.
    const project = { ...PROJECT, kind: "codeProject", directory: "/home/clawbox/clawbox/data/code-projects/site" };
    const inRun = { ...RUN, id: "run-inproj1", task: "inside the project" };
    const outRun = { ...RUN, id: "run-outside1", task: "somewhere else", projectId: null, directory: "/tmp/elsewhere" };
    const git = {
      branch: "main", commits: 7, remote: "git@github.com:owner/site.git",
      lastCommit: { subject: "Coding agent: add a dark mode toggle", date: Date.now() - 3600_000 },
    };
    stubFetch({ enabled: true, readiness: READY }, [inRun, outRun], { projects: [project], git });
    render(<CodingAgentApp />);

    // Home lists the projects; a run stands in its project's overview. What is
    // finished anywhere is one fold away, the stranger's too.
    await screen.findByTestId("coding-agent-project-site");
    expect(screen.queryByTestId("coding-agent-runs-toggle")).toBeNull();
    expect(screen.queryByText("inside the project")).toBeNull();
    expect(screen.queryByText("somewhere else")).toBeNull();
    await toPage("finished");
    expect(await screen.findByText("inside the project")).toBeInTheDocument();
    expect(screen.getByText("somewhere else")).toBeInTheDocument();

    await openProject("site");
    expect(await screen.findByTestId("coding-agent-project-page")).toBeInTheDocument();
    // The overview lists the project's runs and not the stranger.
    const overview = await screen.findByTestId("coding-overview");
    expect(screen.getByTestId("coding-pane-overview")).toHaveAttribute("aria-selected", "true");
    await openDone();
    expect(await within(overview).findByText("inside the project")).toBeInTheDocument();
    expect(screen.queryByText("somewhere else")).toBeNull();
    // Nothing is read of the folder until it is asked for.
    expect(gitReads).toEqual([]);

    // The git block is with the folder's files, in the Context. It shows what
    // the route answered — branch, commit count, origin — and a code project is
    // asked about by its id, not its folder.
    await openFiles();
    const gitInfo = await screen.findByTestId("coding-agent-git-info");
    await waitFor(() => expect(gitInfo.textContent).toContain("main"));
    expect(gitInfo.textContent).toContain(t("codingAgent.gitCommits", { n: 7 }));
    // The remote is drawn as the repository's PAGE, not the push URL, and
    // beside it the way to a pull request for the branch the project is on.
    const github = within(gitInfo).getByTestId("coding-agent-project-github");
    expect(github).toHaveAttribute("href", "https://github.com/owner/site");
    expect(github.textContent).toContain("owner/site");
    expect(gitInfo.textContent).not.toContain("git@github.com");
    expect(gitInfo.textContent).not.toContain(translations.en["codingAgent.gitNoRemote"]);
    expect(within(gitInfo).getByTestId("coding-agent-project-create-pr")).toBeInTheDocument();
    expect(within(gitInfo).queryByTestId("coding-agent-project-github-backup")).toBeNull();
    expect(gitReads.filter((url) => !url.includes("changes=1"))).toEqual(["/setup-api/coding-agent/git?projectId=site"]);
    // The git line is three facts: no subject.
    expect(gitInfo.textContent).not.toContain("Coding agent: add a dark mode toggle");

    await toPage("projects");
    expect(screen.queryByTestId("coding-agent-project-page")).toBeNull();
    expect(screen.getByTestId("coding-agent-projects")).toBeInTheDocument();
  });

  it("shows nothing about runs on home when every run is filed under a project", async () => {
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await toPage("projects");
    await screen.findByTestId("coding-agent-project-site");
    expect(screen.queryByTestId("coding-agent-runs-toggle")).toBeNull();
  });

  it("re-reads the device when Settings says it saved something", async () => {
    // The switch is another window now. Before the move the chip and the
    // switch were one component and could not disagree; the signal is what
    // keeps them agreeing across the split.
    const status = { enabled: false, readiness: READY };
    stubFetch(status);
    render(<CodingAgentApp />);
    expect(await screen.findByTestId("coding-agent-state")).toHaveTextContent(translations.en["codingAgent.app.off"]);

    status.enabled = true;
    window.dispatchEvent(new Event(CODING_AGENT_CHANGED_EVENT));
    await waitFor(() => expect(screen.queryByTestId("coding-agent-state")).toBeNull());
  });

  it("carries no explanatory prose in the panel body", async () => {
    // The panel read like documentation; the owner asked for it stripped.
    // Labels stay, paragraphs go.
    stubFetch({ enabled: false, readiness: READY });
    render(<CodingAgentApp />);
    await screen.findByRole("heading", { name: translations.en["codingAgent.app.projects"] });
    expect(screen.queryByText(/open the Terminal app and run claude-ds/)).not.toBeInTheDocument();
    expect(screen.queryByText(/works in the background inside a project folder/)).not.toBeInTheDocument();
  });

  it("says what the test task does in a sentence under it, with no question mark to press", async () => {
    stubFetch({ enabled: true, readiness: READY });
    render(<CodingAgentApp />);
    await toPage("settings");
    await openAdvanced("check");
    const tools = await screen.findByTestId("coding-agent-owner-tools");
    expect(within(tools).getByText(translations.en["codingAgent.app.testAbout"])).toBeInTheDocument();
    expect(within(tools).getByTestId("coding-agent-harness-test")).toBeInTheDocument();
  });

  it("says nothing at all about readiness when the harness is fine", async () => {
    // A row that always reads "Ready" never tells the owner anything. The
    // checklist earns its space only when something is actually missing.
    stubFetch({ enabled: true, readiness: READY });
    render(<CodingAgentApp />);
    await screen.findByRole("heading", { name: translations.en["codingAgent.app.projects"] });
    expect(screen.queryByText(translations.en["codingAgent.claudeCode"])).not.toBeInTheDocument();
    expect(screen.queryByText(/ready/i)).not.toBeInTheDocument();
  });

  it("names only what is missing, in ONE row, and how to fix it", async () => {
    stubFetch({ enabled: true, readiness: NOT_READY });
    render(<CodingAgentApp />);
    // Claude Code is the missing one; the checks that are fine are not named.
    const line = await screen.findByTestId("coding-agent-readiness-line");
    expect(line.textContent).toBe(t("codingAgent.notReady", { what: `${t("codingAgent.claudeCode")} · ${t("codingAgent.missing")}` }));
    expect(line.textContent).not.toContain(translations.en["codingAgent.clawai"]);
    expect(screen.getByRole("alert").textContent).toMatch(/Claude Code is not installed/);
    // The harness is fine here, so it is not named either — the row only
    // ever says what is actually wrong. And Settings is one tap away.
    expect(line.textContent).not.toContain(translations.en["codingAgent.harness"]);
    fireEvent.click(screen.getByTestId("coding-agent-readiness-settings"));
    expect(await screen.findByTestId("coding-agent-embedded-settings")).toBeInTheDocument();
  });

  /**
   * A trial ClawBox (TASK-3379): its ClawBox AI comes with the claim, so while
   * the token is on its way the app says it is getting ready — one calm line,
   * no checklist, no amber sign-in sentence, no way to a sign-in.
   */
  describe("on a trial ClawBox whose ClawBox AI is still on its way", () => {
    const SIGNED_OUT = {
      ready: false, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: false,
      problems: ["ClawBox AI is not connected. Open Settings → AI and sign in to ClawBox AI first."],
    };

    it("says it is setting up ClawBox AI, and nothing else", async () => {
      stubFetch({
        enabled: true,
        readiness: { ...SIGNED_OUT, clawaiPending: true, problems: ["ClawBox AI is still being set up on this trial ClawBox. Try again in a minute."] } as typeof NOT_READY,
      });
      render(<CodingAgentApp />);
      const row = await screen.findByTestId("coding-agent-readiness-pending");
      expect(row).toHaveAttribute("role", "status");
      expect(row).toHaveTextContent(t("ai.settingUp", { provider: t("codingAgent.clawai") }));
      expect(screen.queryByTestId("coding-agent-readiness-line")).toBeNull();
      expect(screen.queryByTestId("coding-agent-readiness-settings")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(document.body.textContent).not.toMatch(/sign in/i);
    });

    it("keeps an Anthropic default's own missing key in view: the ClawBox AI token will not connect it", async () => {
      const anthropicMissing = "Your Anthropic account is not connected. Open the Coding Agent app → Settings and save an Anthropic API key, or run `claude` in the Terminal app and sign in.";
      stubFetch({
        enabled: true,
        readiness: {
          ...SIGNED_OUT,
          clawaiPending: true,
          problems: [anthropicMissing],
          providers: [
            { id: "clawbox-ai", ready: false, problems: ["ClawBox AI is still being set up on this trial ClawBox. Try again in a minute."] },
            { id: "anthropic", ready: false, problems: [anthropicMissing] },
          ],
        } as typeof NOT_READY,
      });
      render(<CodingAgentApp />);
      expect(await screen.findByTestId("coding-agent-readiness-line")).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(anthropicMissing);
      expect(screen.queryByTestId("coding-agent-readiness-pending")).toBeNull();
    });

    it("still says it is setting up where ClawBox AI is the default and its token all that is missing", async () => {
      const pending = "ClawBox AI is still being set up on this trial ClawBox. Try again in a minute.";
      stubFetch({
        enabled: true,
        readiness: {
          ...SIGNED_OUT,
          clawaiPending: true,
          problems: [pending],
          providers: [{ id: "clawbox-ai", ready: false, problems: [pending] }, { id: "anthropic", ready: false, problems: ["Your Anthropic account is not connected."] }],
        } as typeof NOT_READY,
      });
      render(<CodingAgentApp />);
      expect(await screen.findByTestId("coding-agent-readiness-pending")).toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-readiness-line")).toBeNull();
    });

    it("a physical box with no token is unchanged: not connected, and the way to Settings", async () => {
      stubFetch({ enabled: true, readiness: SIGNED_OUT as typeof NOT_READY });
      render(<CodingAgentApp />);
      const line = await screen.findByTestId("coding-agent-readiness-line");
      expect(line.textContent).toBe(t("codingAgent.notReady", { what: `${t("codingAgent.clawai")} · ${t("codingAgent.notConnected")}` }));
      expect(screen.getByTestId("coding-agent-readiness-settings")).toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-readiness-pending")).toBeNull();
    });

    const statusReads = () => vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => input.toString().startsWith("/setup-api/coding-agent/status")).length;
    const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

    it("re-reads the status while it is setting up, and the line goes by itself once the token lands", async () => {
      // An open window had nothing that re-read the box, so a visitor who
      // opened the app before the claim's token landed kept the spinner for
      // as long as the window stayed open. No event, no visibility change here.
      vi.useFakeTimers();
      try {
        const box = {
          enabled: true,
          readiness: { ...SIGNED_OUT, clawaiPending: true, problems: ["ClawBox AI is still being set up on this trial ClawBox. Try again in a minute."] } as typeof NOT_READY,
        };
        stubFetch(box);
        render(<CodingAgentApp />);
        await advance(50);
        expect(screen.getByTestId("coding-agent-readiness-pending")).toBeInTheDocument();
        const mounted = statusReads();

        await advance(5_000);
        expect(statusReads()).toBe(mounted + 1);
        expect(screen.getByTestId("coding-agent-readiness-pending")).toBeInTheDocument();

        // The claim's token lands: the box answers ready.
        box.readiness = READY;
        await advance(5_000);
        expect(screen.queryByTestId("coding-agent-readiness-pending")).toBeNull();
        expect(screen.queryByTestId("coding-agent-readiness-line")).toBeNull();

        // With the flag gone the reads stop.
        const settled = statusReads();
        await advance(60_000);
        expect(statusReads()).toBe(settled);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a physical box with no token reads nothing more on its own over the same time", async () => {
      vi.useFakeTimers();
      try {
        stubFetch({ enabled: true, readiness: SIGNED_OUT as typeof NOT_READY });
        render(<CodingAgentApp />);
        await advance(50);
        expect(screen.getByTestId("coding-agent-readiness-line")).toBeInTheDocument();
        const mounted = statusReads();

        await advance(70_000);
        expect(statusReads()).toBe(mounted);
        expect(screen.getByTestId("coding-agent-readiness-line")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /**
   * A box whose `claude` went missing installs it again by itself (TASK-3412):
   * one calm line while that runs, re-read until it is done, and after a
   * failed attempt why, with a Retry.
   */
  describe("a box installing a missing claude again", () => {
    const INSTALLING = {
      ...NOT_READY,
      claudeRepair: { state: "installing" as const },
      problems: ["Installing the coding tool (Claude Code) on this ClawBox, about a minute. Try again once it is done."],
    };
    const FAILED = {
      ...NOT_READY,
      claudeRepair: { state: "failed" as const, reason: "download" as const, retryAt: Date.now() + 300_000 },
      problems: ["The coding tool (Claude Code) could not be installed on this ClawBox: the installer could not be downloaded."],
    };
    const statusReads = () => vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => input.toString().startsWith("/setup-api/coding-agent/status")).length;
    const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

    it("says it is installing the coding tool, in one calm line and nothing else", async () => {
      stubFetch({ enabled: true, readiness: INSTALLING as typeof NOT_READY });
      render(<CodingAgentApp />);
      const row = await screen.findByTestId("coding-agent-claude-installing");
      expect(row).toHaveAttribute("role", "status");
      expect(row).toHaveTextContent(t("codingAgent.claudeInstalling"));
      expect(screen.queryByTestId("coding-agent-readiness-line")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(document.body.textContent).not.toContain("sudo bash install.sh");
    });

    it("re-reads the status meanwhile, and the line goes once claude is back", async () => {
      vi.useFakeTimers();
      try {
        const box = { enabled: true, readiness: INSTALLING as typeof NOT_READY };
        stubFetch(box);
        render(<CodingAgentApp />);
        await advance(50);
        expect(screen.getByTestId("coding-agent-claude-installing")).toBeInTheDocument();
        const mounted = statusReads();

        await advance(5_000);
        expect(statusReads()).toBe(mounted + 1);

        box.readiness = READY;
        await advance(5_000);
        expect(screen.queryByTestId("coding-agent-claude-installing")).toBeNull();
        expect(screen.queryByTestId("coding-agent-readiness-line")).toBeNull();

        const settled = statusReads();
        await advance(60_000);
        expect(statusReads()).toBe(settled);
      } finally {
        vi.useRealTimers();
      }
    });

    it("after a failed attempt says why, and Retry asks the box to try now", async () => {
      stubFetch({ enabled: true, readiness: FAILED as typeof NOT_READY });
      render(<CodingAgentApp />);
      const line = await screen.findByTestId("coding-agent-readiness-line");
      expect(line.textContent).toBe(t("codingAgent.notReady", {
        what: `${t("codingAgent.claudeCode")} · ${t("codingAgent.claudeInstallFailed", { reason: t("codingAgent.claudeInstallReasonDownload") })}`,
      }));
      expect(screen.queryByTestId("coding-agent-claude-installing")).toBeNull();
      fireEvent.click(screen.getByTestId("coding-agent-claude-retry"));
      await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/coding-agent/claude-install", body: null }));
    });

    it("reads the status again once the backoff is over, so the box's next attempt starts and shows", async () => {
      vi.useFakeTimers();
      try {
        const box = { enabled: true, readiness: { ...FAILED, claudeRepair: { ...FAILED.claudeRepair, retryAt: Date.now() + 60_000 } } as typeof NOT_READY };
        stubFetch(box);
        render(<CodingAgentApp />);
        await advance(50);
        const mounted = statusReads();
        await advance(50_000);
        expect(statusReads()).toBe(mounted);

        box.readiness = INSTALLING as typeof NOT_READY;
        await advance(20_000);
        expect(statusReads()).toBeGreaterThan(mounted);
        expect(screen.getByTestId("coding-agent-claude-installing")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks again a beat later when the read past the backoff fails, one read a beat, until one answers", async () => {
      vi.useFakeTimers();
      try {
        const box = { enabled: true, readiness: { ...FAILED, claudeRepair: { ...FAILED.claudeRepair, retryAt: Date.now() + 60_000 } } as typeof NOT_READY };
        stubFetch(box);
        const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
        let statusFails = 0;
        vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
          if (statusFails > 0 && input.toString().startsWith("/setup-api/coding-agent/status")) {
            statusFails -= 1;
            throw new TypeError("Failed to fetch");
          }
          return answer(input, init);
        });
        render(<CodingAgentApp />);
        await advance(50);
        const mounted = statusReads();

        // The read past `retryAt` fails: the connection dropped.
        statusFails = 1;
        await advance(65_000);
        expect(statusFails).toBe(0);
        expect(statusReads()).toBe(mounted + 1);

        // Nothing else happens on the page, and it asks again a beat later:
        // one read, not two.
        box.readiness = INSTALLING as typeof NOT_READY;
        await advance(5_000);
        expect(statusReads()).toBe(mounted + 2);
        expect(screen.getByTestId("coding-agent-claude-installing")).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it("gives up a read past the backoff that never answers after half a minute, then asks again", async () => {
      vi.useFakeTimers();
      try {
        const box = { enabled: true, readiness: { ...FAILED, claudeRepair: { ...FAILED.claudeRepair, retryAt: Date.now() + 60_000 } } as typeof NOT_READY };
        stubFetch(box);
        const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
        let statusHangs = 0;
        vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
          if (statusHangs > 0 && input.toString().startsWith("/setup-api/coding-agent/status")) {
            statusHangs -= 1;
            // A box that never answers: as with a real fetch, only the caller's abort ends it.
            return new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
            });
          }
          return answer(input, init);
        });
        render(<CodingAgentApp />);
        await advance(50);
        const mounted = statusReads();

        // The read past `retryAt` never answers; the beats meanwhile add none behind it.
        statusHangs = 1;
        await advance(65_000);
        expect(statusHangs).toBe(0);
        expect(statusReads()).toBe(mounted + 1);
        await advance(25_000);
        expect(statusReads()).toBe(mounted + 1);

        // Half a minute after it went out it is given up, with nothing on the
        // page, and the next beat asks again.
        box.readiness = INSTALLING as typeof NOT_READY;
        await advance(10_000);
        expect(statusReads()).toBeGreaterThan(mounted + 1);
        expect(screen.getByTestId("coding-agent-claude-installing")).toBeInTheDocument();
        expect(document.body.textContent).not.toContain(t("codingAgent.loadFailed"));
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks again a beat later when a hidden page's read on the way back fails", async () => {
      vi.useFakeTimers();
      let visibility = "visible";
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
      try {
        const box = { enabled: true, readiness: { ...FAILED, claudeRepair: { ...FAILED.claudeRepair, retryAt: Date.now() + 60_000 } } as typeof NOT_READY };
        stubFetch(box);
        const answer = vi.mocked(globalThis.fetch).getMockImplementation()!;
        let statusFails = 0;
        vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
          if (statusFails > 0 && input.toString().startsWith("/setup-api/coding-agent/status")) {
            statusFails -= 1;
            throw new TypeError("Failed to fetch");
          }
          return answer(input, init);
        });
        render(<CodingAgentApp />);
        await advance(50);

        // Hidden when the backoff ends: it reads nothing.
        visibility = "hidden";
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        const hidden = statusReads();
        await advance(70_000);
        expect(statusReads()).toBe(hidden);

        // Back in view, its one read fails: the connection dropped.
        statusFails = 1;
        visibility = "visible";
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        await advance(50);
        expect(statusFails).toBe(0);
        expect(statusReads()).toBe(hidden + 1);

        // Nothing else happens on the page, and it asks again a beat later.
        box.readiness = INSTALLING as typeof NOT_READY;
        await advance(5_000);
        expect(statusReads()).toBe(hidden + 2);
        expect(screen.getByTestId("coding-agent-claude-installing")).toBeInTheDocument();
      } finally {
        delete (document as unknown as Record<string, unknown>).visibilityState;
        vi.useRealTimers();
      }
    });

    it("offers no Retry on a box that predates the install, whose claude is just missing", async () => {
      stubFetch({ enabled: true, readiness: NOT_READY });
      render(<CodingAgentApp />);
      const line = await screen.findByTestId("coding-agent-readiness-line");
      expect(line.textContent).toBe(t("codingAgent.notReady", { what: `${t("codingAgent.claudeCode")} · ${t("codingAgent.missing")}` }));
      expect(screen.queryByTestId("coding-agent-claude-retry")).toBeNull();
    });
  });

  /**
   * The state nothing on the box could describe: everything installed,
   * everything connected, and runs dying on arrival because the model the
   * harness asks for is not one this plan can have.
   */
  describe("the harness itself", () => {
    const HARNESS_BROKEN = {
      ready: false, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, harnessHealthy: false,
      problems: ["The coding harness on this ClawBox is not ready: it could not get a model to answer."],
    };

    it("is the row's subject when every check above it is ticked", async () => {
      stubFetch({ enabled: true, readiness: HARNESS_BROKEN });
      render(<CodingAgentApp />);
      const line = await screen.findByTestId("coding-agent-readiness-line");
      expect(line.textContent).toBe(t("codingAgent.notReady", { what: `${t("codingAgent.harness")} · ${t("codingAgent.harnessNotReady")}` }));
      // The three that look at the disk are all fine, which is exactly why
      // this needed a check of its own rather than a line in someone else's.
      expect(line.textContent).not.toContain(translations.en["codingAgent.claudeCode"]);
      expect(line.textContent).not.toContain(translations.en["codingAgent.wrapper"]);
      expect(screen.getByRole("alert").textContent).toMatch(/could not get a model to answer/);
    });

    it("claims nothing on a server that predates the field", async () => {
      // An older device answers no harnessHealthy at all. Absent must read as
      // healthy: inventing a failure the box never reported would be worse
      // than the silence it replaced.
      stubFetch({ enabled: true, readiness: NOT_READY });
      render(<CodingAgentApp />);
      const line = await screen.findByTestId("coding-agent-readiness-line");
      expect(line.textContent).toContain(translations.en["codingAgent.claudeCode"]);
      expect(line.textContent).not.toContain(translations.en["codingAgent.harness"]);
    });

    it("offers a way out, because a refusal nobody can retry is a dead end", async () => {
      // The fault expires on its own and a completed run drops it — neither
      // helps the owner who has JUST signed in again or changed plan and is
      // being told to wait out a clock for a problem that is already gone.
      stubFetch({ enabled: true, readiness: HARNESS_BROKEN });
      render(<CodingAgentApp />);
      fireEvent.click(await screen.findByTestId("coding-agent-harness-retry"));
      await waitFor(() => expect(posts).toContainEqual({
        url: "/setup-api/coding-agent/enable", body: { clearHarnessFault: true },
      }));
    });

    it("offers it for nothing else, since no other row is clearable from here", async () => {
      // The other rows name something to install or a plan to connect. A
      // button that re-read the same disk would only say no again.
      stubFetch({ enabled: true, readiness: NOT_READY });
      render(<CodingAgentApp />);
      await screen.findByTestId("coding-agent-readiness-line");
      expect(screen.queryByTestId("coding-agent-harness-retry")).toBeNull();
    });

    it("says on the run's page that the device is at fault, above the line the harness printed", async () => {
      const dead = {
        ...RUN,
        id: "run-harness01",
        status: "failed",
        summary: null,
        failureKind: "harness_not_ready",
        error: "The coding harness on this ClawBox is not ready: it could not get a model to answer."
          + "\n\nWhat the harness reported: [claude-code:unrecognized_model] {\"model\":\"deepseek-v4-flash[1m]\"}",
      };
      stubFetch({ enabled: true, readiness: READY }, [dead], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-harness01");
      const page = await screen.findByTestId("coding-agent-run-page");
      // The owner's own language first...
      expect(within(page).getByTestId("coding-agent-run-harness-not-ready"))
        .toHaveTextContent(t("codingAgent.harnessNotReadyDetail"));
      // ...and the model that was refused still there for whoever has to
      // look into it.
      expect(within(page).getByTestId("coding-agent-run-error")).toHaveTextContent("deepseek-v4-flash[1m]");
    });

    it("adds nothing to an ordinary failure of the work", async () => {
      const dead = { ...RUN, id: "run-ordinary1", status: "failed", summary: null, error: "Stopped after 60 turns without finishing." };
      stubFetch({ enabled: true, readiness: READY }, [dead], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-ordinary1");
      const page = await screen.findByTestId("coding-agent-run-page");
      expect(within(page).queryByTestId("coding-agent-run-harness-not-ready")).toBeNull();
      expect(within(page).getByTestId("coding-agent-run-error")).toHaveTextContent("Stopped after 60 turns");
    });
  });

  describe("recent runs", () => {
    it("opens a project on its conversation with the overview beside it — teams and runs in groups — then Context, never a toggle, and no input but the message box", async () => {
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openProject("site");
      const page = await screen.findByTestId("coding-agent-project-page");
      const talk = screen.getByTestId("coding-talk"), overview = await screen.findByTestId("coding-overview");
      expect(talk).not.toHaveAttribute("hidden");
      // Two pages beside the conversation, the overview first and by default;
      // no Setup tab and no Team tab — a team is a row and a page of its own.
      const tabs = screen.getAllByRole("tab");
      expect(tabs).toEqual(["overview", "context"].map((id) => screen.getByTestId(`coding-pane-${id}`)));
      expect(tabs[0]).toHaveAttribute("aria-selected", "true");
      expect(screen.queryByTestId("coding-agent-workspace-team")).toBeNull();
      expect(screen.queryByTestId("coding-agent-workspace-setup")).toBeNull();
      await openDone();
      expect(await within(overview).findByText("Add a dark mode toggle")).toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-runs-toggle")).toBeNull();
      // The hand-offs into the chat, and the one primary.
      const more = await moreWays();
      expect(more.getByTestId("coding-agent-project-start-run")).toBeInTheDocument();
      expect(more.getByTestId("coding-agent-project-start-team")).toBeInTheDocument();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      // The other page keeps the overview mounted but hidden.
      fireEvent.click(screen.getByTestId("coding-pane-context"));
      expect(overview.closest("[role=tabpanel]")).toHaveAttribute("hidden");
      // The project's conversation is where the owner writes (the approved
      // project page); nothing else on the page is an input.
      const box = screen.getByTestId("coding-write");
      expect([...page.querySelectorAll("input, textarea, select")].filter((el) => !box.contains(el))).toHaveLength(0);
      // Delete is not on the page: it is the last thing in the project's own settings.
      expect(within(page).queryByTestId("coding-agent-delete-site")).toBeNull();
    });

    it("hands a new run or a new team to the chat's Create card on this project, for what the message box has no field for", async () => {
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
      const seen: unknown[] = [];
      const handler = (e: Event) => seen.push((e as CustomEvent).detail);
      window.addEventListener(NEW_APP_EVENT, handler);
      try {
        render(<CodingAgentApp />);
        await openProject("site");
        await screen.findByTestId("coding-agent-project-page");
        fireEvent.click((await moreWays()).getByTestId("coding-agent-project-start-run"));
        fireEvent.click((await moreWays()).getByTestId("coding-agent-project-start-team"));
        expect(seen).toEqual([
          expect.objectContaining({ project: SITE_PROJECT.directory }),
          expect.objectContaining({ project: SITE_PROJECT.directory, team: true }),
        ]);
        expect((seen[0] as { team?: boolean }).team).toBeFalsy();
      } finally {
        window.removeEventListener(NEW_APP_EVENT, handler);
      }
    });

    it("pages the list rather than showing an unbounded history", async () => {
      const many = Array.from({ length: 23 }, (_, i) => ({ ...RUN, id: `run-${String(i).padStart(8, "0")}`, task: `task number ${i}` }));
      stubFetch({ enabled: true, readiness: READY }, many, { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      const list = within(await screen.findByTestId("coding-agent-runs"));
      expect(list.getByText("task number 0")).toBeInTheDocument();
      expect(list.queryByText("task number 10")).not.toBeInTheDocument();

      const more = screen.getByTestId("coding-agent-runs-more");
      expect(more.textContent).toContain("13");
      fireEvent.click(more);
      expect(list.getByText("task number 10")).toBeInTheDocument();
      expect(list.queryByText("task number 20")).not.toBeInTheDocument();
    });

    it("shows the project's older runs on request — a page at a time, this folder's alone — and says when there are none", async () => {
      // "keep everything" kept 25 runs past the live thirty for this folder;
      // the Runs tab lists them only when asked (SCA2 C1 folded the Run
      // history page into it).
      const older = Array.from({ length: 25 }, (_, i) => ({ ...RUN, id: `run-older${String(i).padStart(3, "0")}`, task: `older task ${i}`, startedAt: RUN.startedAt - (i + 1) * 60_000 }));
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT], older });
      render(<CodingAgentApp />);
      await openRuns();
      const overview = within(screen.getByTestId("coding-overview"));
      expect(overview.getByText("Add a dark mode toggle")).toBeInTheDocument();
      expect(screen.queryByText("older task 0")).not.toBeInTheDocument();
      // Nothing read until asked.
      expect(olderReads).toEqual([]);

      const show = screen.getByTestId("coding-agent-show-older");
      expect(show).toHaveTextContent(t("codingAgent.history.showOlder"));
      fireEvent.click(show);
      expect(await overview.findByText("older task 0")).toBeInTheDocument();
      expect(overview.getByText("older task 19")).toBeInTheDocument();
      expect(overview.queryByText("older task 20")).not.toBeInTheDocument();
      // Asked for this folder's runs, with their evidence, newest first after the live list.
      expect(olderReads).toHaveLength(1);
      const q = new URL(olderReads[0], "http://box").searchParams;
      expect(q.get("project")).toBe(SITE_PROJECT.directory);
      expect(q.get("offset")).toBe("0");
      expect(q.get("artifacts")).toBe("1");
      const rows = screen.getAllByTestId(/^coding-agent-run-row-/).map((el) => el.getAttribute("data-run-id"));
      expect(rows[0]).toBe(RUN.id);
      expect(rows[1]).toBe("run-older000");
      // The remaining five, then nothing more to show.
      expect(screen.getByTestId("coding-agent-show-older").textContent).toContain("(5)");
      fireEvent.click(screen.getByTestId("coding-agent-show-older"));
      expect(await overview.findByText("older task 24")).toBeInTheDocument();
      expect(new URL(olderReads[1], "http://box").searchParams.get("offset")).toBe("20");
      await waitFor(() => expect(screen.queryByTestId("coding-agent-show-older")).not.toBeInTheDocument());
      expect(screen.queryByTestId("coding-agent-older-empty")).not.toBeInTheDocument();
    });

    it("says why there are no older runs, once it has asked", async () => {
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      fireEvent.click(screen.getByTestId("coding-agent-show-older"));
      expect(await screen.findByTestId("coding-agent-older-empty")).toHaveTextContent(t("codingAgent.history.olderEmpty", { count: 30 }));
      expect(screen.queryByTestId("coding-agent-show-older")).not.toBeInTheDocument();
      // The rail has no Run history entry any more: the page is gone.
      expect(screen.queryByTestId("coding-agent-sidebar-history")).not.toBeInTheDocument();
    });

    it("opens on the button, with the outcome and the summary on demand", async () => {
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      expect(await within(screen.getByTestId("coding-overview")).findByText("Add a dark mode toggle")).toBeInTheDocument();
      expect(screen.getByTestId("coding-agent-status-run-k3x9q2ab")).toHaveTextContent(translations.en["codingAgent.statusCompleted"]);
      // When, for how long and how many files: the steps are the page's own business.
      expect(screen.getByTestId("coding-agent-run-meta-run-k3x9q2ab")).toHaveTextContent(t("codingAgent.app.files", { n: 1 }));
      expect(within(screen.getByTestId("coding-overview")).queryByText(/Added the toggle/)).not.toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-summary")).toBeNull();

      await openRow("run-k3x9q2ab");
      expect(await within(await screen.findByTestId("coding-agent-run-page")).findByText(/Added the toggle/)).toBeInTheDocument();
    });

    it("says a run is in flight on the project itself, without the run being opened", async () => {
      stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, status: "running", completedAt: null, summary: null }], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openProject("site");
      await screen.findByTestId("coding-agent-project-page");
      expect(await screen.findByTestId("coding-agent-project-pill")).toHaveTextContent(t("codingAgent.app.atWork"));
    });

    it("offers Stop only for a running run and posts its id", async () => {
      stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, status: "running", completedAt: null, summary: null }], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      const stop = await screen.findByRole("button", { name: t("codingAgent.app.stopNamed", { task: RUN.task }) });
      fireEvent.click(stop);
      await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/coding-agent/stop", body: { runId: "run-k3x9q2ab" } }));
    });

    it("clears the history from the settings page, but only after a question", async () => {
      stubFetch({ enabled: true, readiness: READY }, [RUN]);
      render(<CodingAgentApp />);
      await toPage("settings");
      await openAdvanced("reset");
      const clear = await screen.findByTestId("coding-agent-clear");
      expect(clear).toHaveTextContent(translations.en["codingAgent.clearRuns"]);

      // The press only asks: history is not something to lose to a mis-tap.
      fireEvent.click(clear);
      expect(screen.getByRole("alertdialog")).toHaveAccessibleName(translations.en["codingAgent.app.clearAsk"]);
      expect(posts).toEqual([]);

      fireEvent.click(screen.getByTestId("coding-agent-clear-yes"));
      await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/coding-agent/runs", body: "DELETE" }));
    });

    it("offers nothing to clear when there is no history", async () => {
      stubFetch({ enabled: true, readiness: READY }, []);
      render(<CodingAgentApp />);
      await toPage("settings");
      await openAdvanced("reset");
      // Disabled rather than removed: the owner-tools row is three equal
      // columns, and a button that vanishes leaves a hole in it. A confirmed
      // tap still cannot answer with nothing, which is what this pins.
      expect(await screen.findByTestId("coding-agent-clear")).toBeDisabled();
    });

    it("offers to clear a history of pull requests with no task and no GitHub account", async () => {
      stubFetch({ enabled: true, readiness: READY }, []);
      const rest = globalThis.fetch;
      const summary = { mode: "standard", liveKept: 30, counts: { live: 0, older: 0 }, usage: { pullRequests: 120, total: 120 }, disk: { freeBytes: null, totalBytes: null, minFreeBytes: 0, low: false }, transcripts: [] };
      vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) =>
        String(url).endsWith("/coding-agent/history") ? Promise.resolve(Response.json(summary)) : rest(url, init));
      render(<CodingAgentApp />);
      await toPage("settings");
      await openAdvanced("reset");
      await waitFor(() => expect(screen.getByTestId("coding-agent-clear")).toBeEnabled());
    });

    it("offers Clear when the box could not say whether there is a history", async () => {
      stubFetch({ enabled: true, readiness: READY }, []);
      const rest = globalThis.fetch;
      vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) =>
        String(url) === "/setup-api/coding-agent/history" ? Promise.resolve(Response.json({ error: "Could not read the run history" }, { status: 500 })) : rest(url, init));
      render(<CodingAgentApp />);
      await toPage("settings");
      await openAdvanced("reset");
      await waitFor(() => expect(screen.getByTestId("coding-agent-clear")).toBeEnabled());
    });

    it("goes by the latest answer about the history, not by the last to arrive", async () => {
      stubFetch({ enabled: true, readiness: READY }, []);
      const rest = globalThis.fetch;
      const answers: ((bytes: number) => void)[] = [];
      vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) =>
        String(url) === "/setup-api/coding-agent/history"
          ? new Promise<Response>((done) => { answers.push((bytes) => done(Response.json({ usage: { pullRequests: bytes } }))); })
          : rest(url, init));
      render(<CodingAgentApp />);
      await toPage("settings");
      await openAdvanced("reset");
      const asked = answers.length;
      act(() => { window.dispatchEvent(new Event(CODING_AGENT_CHANGED_EVENT)); });
      await waitFor(() => expect(answers.length).toBeGreaterThan(asked));
      await act(async () => { answers.slice(asked).forEach((say) => say(120)); });
      await waitFor(() => expect(screen.getByTestId("coding-agent-clear")).toBeEnabled());
      await act(async () => { answers.slice(0, asked).forEach((say) => say(0)); await new Promise((r) => setTimeout(r, 20)); });
      expect(screen.getByTestId("coding-agent-clear")).toBeEnabled();
    });

    it("offers nothing to clear when only drafts and paused runs are left — the route keeps every one of them", async () => {
      // Before this the button stayed up over a list of held runs, and the
      // confirmed second tap cleared nothing at all, with nothing said.
      stubFetch({ enabled: true, readiness: READY }, [
        { ...RUN, id: "run-draft001", status: "draft", completedAt: null, summary: null },
        { ...RUN, id: "run-paused01", status: "paused", completedAt: null, summary: null },
      ]);
      render(<CodingAgentApp />);
      await toPage("settings");
      await openAdvanced("reset");
      // Held runs are not history: the route keeps every one of them, so the
      // button is disabled rather than offering a tap that clears nothing.
      expect(await screen.findByTestId("coding-agent-clear")).toBeDisabled();
    });

    it("clears nothing on a no, and leaves no question behind when the page is left", async () => {
      stubFetch({ enabled: true, readiness: READY }, [RUN]);
      render(<CodingAgentApp />);
      await toPage("settings");
      await openAdvanced("reset");
      fireEvent.click(await screen.findByTestId("coding-agent-clear"));
      fireEvent.click(within(screen.getByRole("alertdialog")).getByText(translations.en.cancel));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(posts).toEqual([]);

      await toPage("projects");
      await toPage("settings");
      await openAdvanced("reset");
      expect(await screen.findByTestId("coding-agent-clear")).toBeInTheDocument();
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(posts).toEqual([]);
    });

    it("shows no duration on a draft — its clock has not started", async () => {
      // A draft's startedAt is when it was drafted (the runner overwrites it
      // at start), so "0 turns · 0 files changed · 52m" read as a run that
      // had been going for an hour. The "updated" line already says its age.
      const draft = {
        ...RUN, id: "run-draft001", status: "draft", completedAt: null, summary: null,
        // All zero, as the server drafts them: nothing has run yet.
        numTurns: 0, filesTouched: [], permissionDenials: 0,
        effort: "max", lastActivityAt: Date.now() - 3600_000,
      };
      stubFetch({ enabled: true, readiness: READY }, [draft], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      expect(await screen.findByTestId("coding-agent-live-status-run-draft001")).toHaveTextContent(translations.en["codingAgent.statusDraft"]);
      expect(screen.queryByText(/0 turns/)).not.toBeInTheDocument();
      expect(screen.queryByText(/files changed/)).not.toBeInTheDocument();
      // Nor the effort it was drafted at: settings are read when it starts.
      expect(screen.getByTestId("coding-agent-live-meta-run-draft001").textContent)
        .toBe(`${translations.en["codingAgent.shape.one"]} · ${translations.en["codingAgent.startedByAgent"]}`);
    });

    it("offers the terminal only once the run has a session — one paused before Claude Code announced it has nothing to resume", async () => {
      const noSession = { ...RUN, id: "run-paused01", status: "paused", completedAt: null, summary: null, sessionId: null };
      const session = "61400ab6-0da9-4feb-8ad5-b547239c1367";
      const withSession = { ...RUN, id: "run-paused02", status: "paused", completedAt: null, summary: null, sessionId: session };
      stubFetch({ enabled: true, readiness: READY }, [noSession, withSession], { projects: [SITE_PROJECT] });
      const opened: string[] = [];
      const onTerminal = (e: Event) => opened.push((e as CustomEvent<{ command: string }>).detail.command);
      window.addEventListener("clawbox:open-terminal", onTerminal);
      try {
        render(<CodingAgentApp />);
        await openRuns();
        // The terminal control is the run page's (2026-10-30: a row carries
        // Stop alone). The session-less run's page offers none — the button
        // only ran `cd`.
        await openRow("run-paused01");
        const first = await screen.findByTestId("coding-agent-run-page");
        expect(within(first).queryByTestId("coding-agent-terminal-run-paused01")).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId("coding-pane-back"));
        await openRow("run-paused02");
        const terminal = await screen.findByTestId("coding-agent-terminal-run-paused02");
        fireEvent.click(terminal);
        // The id is quoted like the paths: run metadata typed into a shell.
        expect(opened).toEqual([`cd '${RUN.directory}' && claude-ds --resume '${session}'`]);
      } finally {
        window.removeEventListener("clawbox:open-terminal", onTerminal);
      }
    });

    it("resumes an Anthropic run on Anthropic — the wrapper's default would look in ~/.claude-ds and find no such session", async () => {
      const session = "1dd8db8b-5c1e-4f0a-9d2b-3e4f5a6b7c8d";
      const anthropic = { ...RUN, id: "run-anthro01", provider: "anthropic", sessionId: session };
      stubFetch({ enabled: true, readiness: READY }, [anthropic], { projects: [SITE_PROJECT] });
      const opened: string[] = [];
      const onTerminal = (e: Event) => opened.push((e as CustomEvent<{ command: string }>).detail.command);
      window.addEventListener("clawbox:open-terminal", onTerminal);
      try {
        render(<CodingAgentApp />);
        await openRuns();
        await openRow("run-anthro01");
        fireEvent.click(await screen.findByTestId("coding-agent-terminal-run-anthro01"));
        expect(opened).toEqual([`cd '${RUN.directory}' && CLAUDE_DS_PROVIDER=anthropic claude-ds --resume '${session}'`]);
      } finally {
        window.removeEventListener("clawbox:open-terminal", onTerminal);
      }
    });

    it("labels a review pass with the run it reviewed, and a tap opens that run's page", async () => {
      // The record carries reviewOf but the row used to read as an ordinary
      // run whose task was a wall of the fixed review text.
      const reviewed = { ...RUN, id: "run-reviewed1" };
      const review = {
        ...RUN, id: "run-review001", reviewOf: "run-reviewed1", summary: "Nothing real was found.",
        task: "Automatic review pass. Adversarially review the work you just delivered in this folder: read the diff of your last commit",
      };
      stubFetch({ enabled: true, readiness: READY }, [review, reviewed], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      // The row names the pass; the relation chips are the run page's
      // (2026-10-30), so the review run's page is where the chip is.
      // It is the box's own follow-up, so it waits behind the tick for those.
      expect(screen.queryByTestId("coding-agent-run-row-run-review001")).toBeNull();
      fireEvent.click(await screen.findByTestId("coding-agent-show-own"));
      expect(await within(screen.getByTestId("coding-overview")).findByText(t("codingAgent.app.secondLook", { task: RUN.task }))).toBeInTheDocument();
      expect(screen.queryByText(/Adversarially review/)).not.toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-review-of")).toBeNull();
      await openRow("run-review001");
      const reviewPage = await screen.findByTestId("coding-agent-run-page");
      expect(reviewPage).toHaveAttribute("data-run-id", "run-review001");
      const chip = within(reviewPage).getByTestId("coding-agent-review-of");
      expect(chip).toHaveTextContent(t("codingAgent.app.openAbout"));
      expect(chip.tagName).toBe("BUTTON");

      expect(within(reviewPage).queryByText(/Added the toggle/)).not.toBeInTheDocument();
      fireEvent.click(chip);
      // The reviewed run's own page, its summary on it — and its reviewer
      // one tap away again.
      const page = await screen.findByTestId("coding-agent-run-page");
      expect(page).toHaveAttribute("data-run-id", "run-reviewed1");
      expect(await within(page).findByText(/Added the toggle/)).toBeInTheDocument();
      fireEvent.click(within(page).getByTestId("coding-agent-reviewed-by"));
      expect((await screen.findByTestId("coding-agent-run-page"))).toHaveAttribute("data-run-id", "run-review001");
      expect(await within(screen.getByTestId("coding-agent-run-page")).findByText(/Nothing real was found/)).toBeInTheDocument();
    });

    it("shows a QUEUED run with its place in line and a Cancel — no Stop, no clock", async () => {
      const queued = {
        ...RUN, id: "run-queued01", status: "queued", completedAt: null, summary: null,
        numTurns: 0, filesTouched: [], permissionDenials: 0, queued: { at: Date.now(), position: 2 },
      };
      stubFetch({ enabled: true, readiness: READY }, [queued], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      expect(await screen.findByTestId("coding-agent-live-status-run-queued01")).toHaveTextContent(translations.en["codingAgent.statusQueued"]);
      expect(screen.getByTestId("coding-agent-live-status-run-queued01")).toHaveTextContent(t("codingAgent.queuePosition", { n: 2 }));
      expect(screen.queryByText(/0 turns/)).not.toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-stop-run-queued01")).toBeNull();
      // Named for its run, so two queued runs' buttons are told apart by a screen reader.
      expect(screen.getByTestId("coding-agent-cancel-queued-run-queued01")).toHaveAttribute("aria-label", t("codingAgent.app.cancelNamed", { task: RUN.task }));
      fireEvent.click(screen.getByTestId("coding-agent-cancel-queued-run-queued01"));
      await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/coding-agent/stop", body: { runId: "run-queued01" } }));
    });

    it("a queued run whose next round waits for a slot keeps the steps it did on its page (TASK-4084)", async () => {
      const waiting = { ...RUN, id: "run-waiting1", status: "queued", numTurns: 12, maxTurns: 200, queued: { at: Date.now(), position: 1, round: true } };
      stubFetch({ enabled: true, readiness: READY }, [waiting], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-waiting1");
      const page = await screen.findByTestId("coding-agent-run-page");
      expect(within(page).getByTestId("coding-agent-stat-steps").textContent).toContain("12 / 200");
    });

    it("tells the desktop when it starts a drafted run, so an open chat looks for it", async () => {
      const draft = { ...RUN, id: "run-draft001", status: "draft", completedAt: null, summary: null };
      stubFetch({ enabled: true, readiness: READY }, [draft], { projects: [SITE_PROJECT] });
      let heard = 0;
      const onStarted = () => { heard += 1; };
      window.addEventListener(CODING_RUN_STARTED_EVENT, onStarted);
      try {
        render(<CodingAgentApp />);
        await openRuns();
        // Start is the run page's control as well as its row's.
        await openRow("run-draft001");
        fireEvent.click(await within(await screen.findByTestId("coding-agent-run-page")).findByTestId("coding-agent-start-run-draft001"));
        await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/coding-agent/start", body: { runId: "run-draft001" } }));
        await waitFor(() => expect(heard).toBe(1));
      } finally {
        window.removeEventListener(CODING_RUN_STARTED_EVENT, onStarted);
      }
    });

    it("opens on the projects, and has a way up only where there is a level above", async () => {
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      expect(await screen.findByTestId("coding-agent-projects-section")).toBeInTheDocument();
      // One first page, so no list of pages beside it: what they held is here,
      // the settings behind the gear and everything finished in a fold.
      expect(screen.getByTestId("coding-agent-panel").closest(".k-app")).toHaveAttribute("data-one");
      for (const id of ["now", "finished", "settings"]) expect(screen.queryByTestId(`coding-agent-panel-nav-${id}`)).toBeNull();
      expect(screen.getByTestId("coding-agent-settings-open")).toHaveAccessibleName(t("codingAgent.openSettings"));
      expect(screen.getByTestId("coding-agent-finished-open")).toHaveAttribute("aria-expanded", "false");
      // No way up from the first page: there is no level above it.
      expect(screen.queryByTestId("coding-agent-panel-back")).toBeNull();
      // The project's line opens its page, which names it and leads back to the list.
      const page = await openProject("site");
      expect(within(page).getByRole("heading", { level: 2, name: new RegExp(SITE_PROJECT.name) })).toBeInTheDocument();
      expect(screen.getByTestId("coding-talk")).toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-workspace-team")).toBeNull();
      expect(screen.getByTestId("coding-agent-panel-back")).toHaveTextContent(t("codingAgent.app.projects"));
      fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
      expect(screen.queryByTestId("coding-agent-project-page")).toBeNull();
      expect(await screen.findByTestId("coding-agent-projects-section")).toBeInTheDocument();
    });

    it("shows a Pause's answer as soon as the runs read lands, without waiting for the projects read", async () => {
      // The four reads used to be awaited as one, and the projects read is a
      // `git log` per project — seconds on a busy box — so the page kept
      // saying RUNNING long after Pause had answered (the sweep of 2026-09-07).
      const live = { ...RUN, id: "run-live0001", status: "running", completedAt: null };
      stubFetch({ enabled: true, readiness: READY }, [live], { projects: [SITE_PROJECT] });
      const inner = globalThis.fetch;
      let state = "running";
      let releaseProjects: (() => void) | null = null;
      let projectsHeld = false;
      const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = input.toString();
        if (url === "/setup-api/coding-agent/pause") { state = "paused"; projectsHeld = true; return json({ run: { ...live, status: state } }); }
        if (url.startsWith("/setup-api/coding-agent/runs")) return json({ runs: [{ ...live, status: state, completedAt: state === "paused" ? 900 : null }] });
        if (url.startsWith("/setup-api/coding-agent/projects") && projectsHeld) {
          await new Promise<void>((resolve) => { releaseProjects = resolve; });
        }
        return inner(input, init);
      }));
      try {
        render(<CodingAgentApp />);
        await openRuns();
        await openRow("run-live0001");
        const page = await screen.findByTestId("coding-agent-run-page");
        expect(within(page).getByTestId("coding-agent-run-status").textContent).toMatch(/running/i);

        fireEvent.click(within(page).getByTestId("coding-agent-pause-run-live0001"));
        // PAUSED while the projects read is still held.
        await waitFor(() => expect(within(page).getByTestId("coding-agent-run-status").textContent).toMatch(/paused/i));
        expect(releaseProjects).not.toBeNull();
        (releaseProjects as unknown as () => void)();
        await waitFor(() => expect(screen.queryByTestId("coding-agent-action-error")).toBeNull());
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("draws a refused action's sentence above the run's page, and brings it on screen", async () => {
      // Drawn under the whole page, a refused Resume sat below the timeline,
      // the summary and the evidence, off the screen the owner had just
      // clicked on — nothing appeared to happen (2026-09-06).
      const paused = { ...RUN, id: "run-paused02", status: "paused", completedAt: 900 };
      stubFetch({ enabled: true, readiness: READY }, [paused], { projects: [SITE_PROJECT] });
      const inner = globalThis.fetch;
      const sentence = "The folder this run worked in is gone (/home/clawbox/Projects/gone), so it cannot be resumed. Start a new run instead.";
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => (
        input.toString() === "/setup-api/coding-agent/resume"
          ? new Response(JSON.stringify({ error: sentence, kind: "not_found" }), { status: 404, headers: { "content-type": "application/json" } })
          : inner(input, init)
      )));
      const scrolled = vi.fn();
      Element.prototype.scrollIntoView = scrolled;
      try {
        render(<CodingAgentApp />);
        await openRuns();
        await openRow("run-paused02");
        const page = await screen.findByTestId("coding-agent-run-page");
        fireEvent.click(within(page).getByTestId("coding-agent-resume-run-paused02"));

        const banner = await screen.findByTestId("coding-agent-action-error");
        expect(banner).toHaveTextContent(sentence);
        // Above the page's content in document order, not after it.
        expect(banner.compareDocumentPosition(page) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(scrolled).toHaveBeenCalled();
      } finally {
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
        vi.unstubAllGlobals();
      }
    });

    /**
     * WHY a run is paused, on the one screen that offers to un-pause it.
     *
     * A run refused because this box's daily picture allowance was spent
     * settles exactly like a pause the owner asked for, and the card said the
     * same eight words either way. Resume was then the owner's only move, and
     * it bought the same refusal.
     */
    describe("a paused run's reason", () => {
      const pausedRun = (pauseReason: unknown) => ({
        ...RUN, id: "run-paused03", status: "paused", completedAt: 900, sessionId: "sess-1", pauseReason,
      });

      async function openPaused(pauseReason: unknown) {
        stubFetch({ enabled: true, readiness: READY }, [pausedRun(pauseReason)], { projects: [SITE_PROJECT] });
        render(<CodingAgentApp />);
        await openRuns();
        await openRow("run-paused03");
        return screen.findByTestId("coding-agent-run-page");
      }

      it("says which allowance ran out and when it comes back, beside the Resume it qualifies", async () => {
        const page = await openPaused({
          kind: "allowance",
          meter: "images",
          resetsAt: "2026-09-13T00:00:00.000Z",
          message: "You have used up today's ClawBox AI pictures.",
        });
        const banner = within(page).getByTestId("coding-agent-pause-reason");
        expect(banner).toHaveTextContent("the daily image allowance is used up");
        // The hour, in UTC — the zone the allowance is actually counted in.
        expect(banner).toHaveTextContent("00:00 UTC");
        // Resume stays exactly where it was: the allowance does come back,
        // and this explains when rather than taking the way out away.
        expect(within(page).getByTestId("coding-agent-resume-run-paused03")).toBeInTheDocument();
      });

      it("offers no hour when the far side never named one", async () => {
        const page = await openPaused({ kind: "allowance", meter: "speech", resetsAt: null, message: "out" });
        const banner = within(page).getByTestId("coding-agent-pause-reason");
        expect(banner).toHaveTextContent("the speech allowance is used up");
        expect(banner).toHaveTextContent("Resume it once the allowance is back");
        // An invented hour is worse than none: the owner would plan around it.
        expect(banner.textContent).not.toMatch(/UTC/);
      });

      it("names a spent ClawBox AI chat allowance and the moment it frees up, in the owner's clock", async () => {
        // A rolling window, days away: the sentence carries the day and the
        // local time, never the bare "HH:MM UTC" the per-day meters use.
        const resetsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
        const page = await openPaused({ kind: "allowance", meter: "weekly", resetsAt, message: "Weekly token allowance used up." });
        const banner = within(page).getByTestId("coding-agent-pause-reason");
        expect(banner).toHaveTextContent("this week's ClawBox AI chat allowance is used up");
        const d = new Date(resetsAt);
        const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
        expect(banner).toHaveTextContent(`It frees up at`);
        expect(banner.textContent).toContain(hhmm);
        expect(banner.textContent).not.toMatch(/UTC/);
        expect(within(page).getByTestId("coding-agent-resume-run-paused03")).toBeInTheDocument();
      });

      it("tells a burst refusal apart from a spent week", async () => {
        const page = await openPaused({ kind: "allowance", meter: "burst", resetsAt: null, message: "burst" });
        const banner = within(page).getByTestId("coding-agent-pause-reason");
        expect(banner).toHaveTextContent("the ClawBox AI 5-hour burst limit is reached");
        expect(banner).toHaveTextContent("Resume it once the allowance is back");
      });

      it("explains nothing when the owner paused it themselves", async () => {
        // They know why. The card keeps the wording it has always had.
        const page = await openPaused({ kind: "owner" });
        expect(within(page).queryByTestId("coding-agent-pause-reason")).toBeNull();
        expect(within(page).getByTestId("coding-agent-resume-run-paused03")).toBeInTheDocument();
      });

      it("explains nothing for a record written before the reason was kept", async () => {
        const page = await openPaused(undefined);
        expect(within(page).queryByTestId("coding-agent-pause-reason")).toBeNull();
      });
    });

    it("embeds the live terminal on a running run's page once its tab is picked, and keeps the log once it settled", async () => {
      const live = { ...RUN, status: "running", completedAt: null, summary: null, transcriptPath: "/home/clawbox/.claude-ds/projects/x/s.jsonl", progress: ["$ npm test"] };
      stubFetch({ enabled: true, readiness: READY }, [live], { projects: [SITE_PROJECT] });
      const { unmount } = render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      await screen.findByTestId("coding-agent-run-page");
      // Not mounted until asked for: a PTY and a tail on every live run page
      // was the cost, and most pages never open it.
      expect(screen.queryByTestId("coding-agent-run-terminal")).toBeNull();
      fireEvent.click(screen.getByTestId("coding-agent-live-tab-terminal"));
      const terminal = await screen.findByTestId("coding-agent-run-terminal");
      expect(within(terminal).getByTestId("terminal-mock")).toHaveAttribute("data-command", expect.stringContaining("coding-run-preview"));
      // The timeline is live; a run with no closing message yet draws no
      // Summary card (2026-10-30: the result is a settled run's first card,
      // and an empty one on a live page was a card saying nothing).
      const timeline = screen.getByTestId("coding-agent-run-activity");
      expect(timeline).toHaveAttribute("data-live", "true");
      expect(screen.queryByText(t("codingAgent.summaryTitle"))).toBeNull();
      // The floating "Live view" is gone from the page's controls.
      expect(screen.queryByTestId("coding-agent-live-run-k3x9q2ab")).toBeNull();
      unmount();

      stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, progress: ["$ npm test"] }], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      await screen.findByTestId("coding-agent-run-page");
      expect(screen.queryByTestId("coding-agent-run-terminal")).toBeNull();
      const settled = await screen.findByTestId("coding-agent-run-activity");
      expect(settled).not.toHaveAttribute("data-live");
      // The chat card's chips: a command line is a command chip.
      expect(within(settled).getByTestId("coding-agent-run-activity-steps").querySelector("li")).toHaveAttribute("data-kind", "command");
    });

    it("says when each step happened — beside every step, in full when a step is opened — when the record carries the times", async () => {
      const startedAt = RUN.startedAt;
      const run = { ...RUN, progress: ["$ bun install", "Writing app.js"], progressAt: [startedAt + 12_000, startedAt + 3 * 60_000 + 5_000] };
      stubFetch({ enabled: true, readiness: READY }, [run], { projects: [SITE_PROJECT] });
      const { unmount } = render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      const steps = await screen.findByTestId("coding-agent-run-activity-steps");
      const rows = steps.querySelectorAll("li");
      expect(rows).toHaveLength(2);
      const buttons = within(steps).getAllByTestId("coding-agent-run-activity-step");
      expect(buttons[0].getAttribute("title")).toMatch(/\+12s$/);
      expect(buttons[1].getAttribute("title")).toMatch(/\+3m 5s$/);
      expect(buttons[1].getAttribute("title")).toMatch(/\d{1,2}:\d{2}:\d{2}/);
      // The clock is on every step, not behind a hover — and it is a clock,
      // the way a log prints one, with the distance from the start behind it.
      const times = within(steps).getAllByTestId("coding-agent-run-activity-time");
      const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
      expect(times.map((el) => el.textContent)).toEqual([clock(startedAt + 12_000), clock(startedAt + 3 * 60_000 + 5_000)]);
      expect(times.map((el) => el.getAttribute("title"))).toEqual(["+12s", "+3m 5s"]);
      expect(times[0]).toHaveAttribute("datetime", new Date(startedAt + 12_000).toISOString());
      expect(times[0].className).not.toContain("opacity-0");
      // A step opens on a click: the clock in full, its kind, its whole line; and closes again.
      expect(rows[0]).not.toHaveAttribute("data-expanded");
      fireEvent.click(buttons[0]);
      expect(rows[0]).toHaveAttribute("data-expanded", "true");
      expect(buttons[0]).toHaveAttribute("aria-expanded", "true");
      const detail = within(rows[0] as HTMLElement).getByTestId("coding-agent-run-activity-detail");
      expect(detail.textContent).toContain(translations.en["codingAgent.stepKind.command"]);
      expect(detail.textContent).toContain("$ bun install");
      expect(detail.textContent).toMatch(/\+12s/);
      fireEvent.click(buttons[0]);
      expect(rows[0]).not.toHaveAttribute("data-expanded");
      unmount();

      // A record from before the times: the steps, and no clock to invent.
      stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, progress: ["$ bun install"] }], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      const bare = await screen.findByTestId("coding-agent-run-activity-steps");
      expect(within(bare).getAllByTestId("coding-agent-run-activity-step")[0]).not.toHaveAttribute("title");
      expect(within(bare).queryByTestId("coding-agent-run-activity-time")).toBeNull();
    });

    it("opens the run from anywhere on its row, but not from its one control: Resume while it is held; stop, the terminal and backup are the page's", async () => {
      const paused = { ...RUN, id: "run-rowpause", status: "paused", sessionId: "sess-1" };
      stubFetch({ enabled: true, readiness: READY }, [paused], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      const row = await screen.findByTestId("coding-agent-live-run-run-rowpause");
      // ONE control on the row: what a held run waits for. The rest is the page's.
      expect(within(row).getByTestId("coding-agent-resume-run-rowpause")).toHaveAttribute("aria-label", t("codingAgent.app.resumeNamed", { task: RUN.task }));
      expect(within(row).queryByTestId("coding-agent-terminal-run-rowpause")).toBeNull();
      expect(within(row).queryByTestId("coding-agent-stop-run-rowpause")).toBeNull();
      expect(within(row).queryByTestId("coding-agent-backup-run-rowpause")).toBeNull();
      // The way in is the run's own name, and its button covers the whole line.
      const details = within(row).getByTestId("coding-agent-live-open-run-run-rowpause");
      expect(details.tagName).toBe("BUTTON");
      expect(details).toHaveTextContent(RUN.task);
      // A click on the control does not open the run…
      fireEvent.click(within(row).getByTestId("coding-agent-resume-run-rowpause"));
      expect(screen.queryByTestId("coding-agent-run-page")).toBeNull();
      // …a click on its name does, and the page carries the controls.
      fireEvent.click(details);
      const page = await screen.findByTestId("coding-agent-run-page");
      for (const id of ["resume", "stop", "terminal"]) expect(within(page).getByTestId(`coding-agent-${id}-run-rowpause`)).toBeInTheDocument();
    });

    it("carries no control on a settled run's row — backup is the page's once GitHub is connected and the run has a commit", async () => {
      const done = { ...RUN, id: "run-rowdone", commit: "caea00d" };
      stubFetch({ enabled: true, readiness: READY }, [done], { projects: [SITE_PROJECT], github: { installed: true, connected: true, login: "yalexx", loginCommand: "gh auth login" } });
      render(<CodingAgentApp />);
      await openRuns();
      const row = await screen.findByTestId("coding-agent-run-row-run-rowdone");
      expect(within(row).queryByTestId("coding-agent-backup-run-rowdone")).toBeNull();
      expect(within(row).queryByTestId("coding-agent-stop-run-rowdone")).toBeNull();
      expect(within(row).getAllByRole("button")).toHaveLength(1);
      fireEvent.click(within(row).getByTestId("coding-agent-details-run-rowdone"));
      const page = await screen.findByTestId("coding-agent-run-page");
      expect(await within(page).findByTestId("coding-agent-backup-run-rowdone")).toBeInTheDocument();
    });

    it("marks a running run as busy and counts the tokens up rather than jumping", async () => {
      const running = { ...RUN, status: "running", tokensUsed: 26_000, numTurns: 0 };
      stubFetch({ enabled: true, readiness: READY }, [running], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      expect(await screen.findByTestId("coding-agent-live-status-run-k3x9q2ab")).toHaveAttribute("data-tone", "busy");
      await openRow("run-k3x9q2ab");
      expect(await screen.findByTestId("coding-agent-run-status")).toHaveAttribute("data-tone", "busy");
      const tokens = screen.getByTestId("coding-agent-stat-tokens");
      expect(tokens).toHaveAttribute("data-value", "26000");
      expect(tokens.textContent).toBe("26k");
      // Every run has its chart (TASK-4032), one that works alone too; the Now
      // line is what the page opens on. And the Steps tile prints no 0 while
      // the CLI has not reported its turns.
      const now = screen.getByTestId("coding-agent-run-now"), chart = screen.getByTestId("coding-agent-run-diagram");
      expect(within(chart).getAllByTestId("coding-agent-node")).toHaveLength(1);
      expect(within(chart).getByTestId("coding-agent-run-diagram-shape")).toHaveTextContent(t("codingAgent.shapeWhy.one"));
      expect(now.compareDocumentPosition(chart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByTestId("coding-agent-stat-steps").textContent).toContain(t("codingAgent.statNone"));
      expect(screen.getByTestId("coding-agent-stat-steps").textContent).not.toContain("0");
    });

    it("draws every agent on the run's page as the chart — the run itself, the helpers still out, and the ones back — and no second list", async () => {
      const run = {
        ...RUN, status: "running", completedAt: null, summary: null,
        subagentsTotal: 3, subagentsActive: 1, subagentsByType: { explorer: 1, reviewer: 2 },
        activeSubagents: [{ type: "reviewer", description: "Review the toggle", startedAt: Date.now() - 65_000 }],
        subagents: [
          { type: "explorer", description: "Map the components folder", startedAt: Date.now() - 300_000, endedAt: Date.now() - 240_000, refused: false },
          { type: "reviewer", description: "A workflow the CLI refused", startedAt: Date.now() - 200_000, endedAt: Date.now() - 199_000, refused: true },
        ],
      };
      stubFetch({ enabled: true, readiness: READY }, [run], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      // The chart draws the run itself and its three helpers — the one still
      // out at work, the refused one rejected, the explorer done. Nothing
      // lists them a second time: the Agents card under it is gone.
      const helpers = await screen.findByTestId("coding-agent-run-helpers");
      const chart = within(helpers).getByTestId("coding-agent-run-diagram");
      expect(chart).toHaveAttribute("data-shape", "run");
      const nodes = within(chart).getAllByTestId("coding-agent-node");
      expect(nodes.map((n) => [n.getAttribute("data-role"), n.getAttribute("data-state")])).toEqual([
        ["run", "working"], ["helper", "done"], ["helper", "rejected"], ["helper", "working"],
      ]);
      expect(nodes[0]).toHaveAttribute("data-current", "true");
      expect(screen.queryByTestId("coding-agent-run-agents")).toBeNull();
      // One column (2026-10-30): no rail, no grid, the figures once as tiles,
      // the looked-up facts in a closed Details fold — and the stale id of the
      // old details row is still nowhere.
      expect(screen.queryByTestId("coding-agent-run-rail")).toBeNull();
      expect(screen.getAllByTestId("coding-agent-run-figures")).toHaveLength(1);
      expect(screen.getByTestId("coding-agent-run-more")).not.toHaveAttribute("open");
      expect(screen.queryByTestId("coding-agent-run-details")).toBeNull();
      // The solo run's figures are the page's tiles alone: no chips and no
      // legend over the chart.
      expect(within(chart).queryByTestId("coding-agent-diagram-figures")).toBeNull();
      expect(within(chart).queryByTestId("coding-agent-run-diagram-legend")).toBeNull();
      // A helper's errand opens on its node, where the roster row used to say it.
      fireEvent.click(nodes[3]);
      expect(within(screen.getByTestId("coding-agent-node-panel")).getByTestId("coding-agent-node-panel-now")).toHaveTextContent("Review the toggle");
    });

    it("reads an empty figure as a state rather than as a dash, and carries no zero nobody acts on", async () => {
      const fresh = { ...RUN, status: "running", completedAt: null, commit: null, tokensUsed: 0, permissionDenials: 0, deniedActions: [] };
      stubFetch({ enabled: true, readiness: READY }, [fresh], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      const figures = await screen.findByTestId("coding-agent-run-figures");
      const details = screen.getByTestId("coding-agent-run-more");
      expect(within(details).getByTestId("coding-agent-stat-commit").textContent).toContain(t("codingAgent.statNone"));
      expect(figures.textContent).not.toContain("—");
      expect(details.textContent).not.toContain("—");
      // Nothing was refused, so Details carries no figure about it — the
      // refusal card is where a refusal is spelled out.
      expect(within(details).queryByTestId("coding-agent-stat-denied")).toBeNull();
    });

    it("opens a run's own page from its row: figures, summary, files and evidence, and Back returns", async () => {
      const run = {
        ...RUN,
        tokensUsed: 1_317_787, thinkingTokens: 658, subagentsTotal: 3, subagentsByType: { explorer: 2, reviewer: 1 },
        modelsUsed: ["deepseek-v4-flash[1m]", "deepseek-v4-flash"], commit: "caea00d",
        deniedActions: ["Bash: curl http://example"],
        todos: [{ content: "Wire the toggle", status: "completed" }, { content: "Test it", status: "in_progress", activeForm: "Testing it" }],
        artifacts: [
          { name: "after.png", bytes: 100, kind: "image" },
          { name: "report.md", bytes: 20, kind: "markdown" },
          { name: "intro.wav", bytes: 4096, kind: "audio" },
        ],
      };
      stubFetch({ enabled: true, readiness: READY }, [run], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      const page = await screen.findByTestId("coding-agent-run-page");
      expect(page).toHaveAttribute("data-run-id", "run-k3x9q2ab");
      expect(screen.getByTestId("coding-agent-run-title").textContent).toBe("Add a dark mode toggle");
      // The four figures a run is watched BY are tiles; the ones looked up
      // once — the models, the commit — are in the closed Details fold.
      const figures = screen.getByTestId("coding-agent-run-figures").textContent ?? "";
      expect(figures).toContain("1.3M");
      expect(figures).not.toContain("deepseek");
      const details = screen.getByTestId("coding-agent-run-more").textContent ?? "";
      expect(details).toContain("caea00d");
      expect(details).toMatch(/deepseek-v4-flash\[1m\].*deepseek-v4-flash/);
      // The helpers are nodes of the chart, so nothing repeats them as a
      // breakdown nobody could act on.
      expect(details).not.toContain("2× explorer");
      expect(figures).not.toContain("2× explorer");
      expect(screen.getByTestId("coding-agent-summary").textContent).toContain("Added the toggle");
      // The settled page says WHAT CHANGED: the files, the commit and the way
      // to its diff — under the result, as the owner ordered the page.
      expect(screen.getByTestId("coding-agent-stat-files").textContent).toContain("1");
      const changed = screen.getByTestId("coding-agent-run-changed");
      expect(within(changed).getByTestId("coding-agent-run-changed-files").textContent).toContain("index.html");
      expect(within(changed).getByTestId("coding-agent-run-commit").textContent).toContain("caea00d");
      expect(within(changed).getByTestId("coding-agent-run-see-diff")).toBeInTheDocument();
      expect(screen.getByTestId("coding-agent-summary").compareDocumentPosition(changed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByTestId("coding-agent-run-plan").textContent).toContain("Testing it");
      expect(screen.getByTestId("coding-agent-denied").textContent).toContain("curl http://example");
      expect(screen.getByRole("link", { name: "after.png" })).toHaveAttribute("href", expect.stringContaining("file=after.png"));
      // A clip the run spoke, named by its file: several players can sit in
      // this list, and three unlabelled ones tell a screen-reader user nothing
      // about which is which.
      expect(within(screen.getByTestId("coding-agent-artifact-audio")).getByLabelText("intro.wav")).toBeInTheDocument();
      // No Report button: the report is the Summary card (below), and the
      // file itself is a plain link in the evidence list.
      expect(screen.queryByTestId("coding-agent-run-report")).toBeNull();
      expect(screen.getByRole("link", { name: "report.md" })).toHaveAttribute("href", expect.stringContaining("file=report.md"));
      // The project it belongs to is the header's title, one tap away, and
      // Back is the way out; the pill that repeated it in the status row is gone.
      expect(screen.getByTestId("coding-agent-crumb-project").textContent).toContain(SITE_PROJECT.name);
      expect(screen.queryByTestId("coding-agent-run-project")).toBeNull();
      fireEvent.click(screen.getByTestId("coding-pane-back"));
      expect(screen.queryByTestId("coding-agent-run-page")).toBeNull();
      expect(await screen.findByTestId("coding-agent-project-page")).toBeInTheDocument();
    });

    it("opens on the run the desktop handed it — the finish card's button — cold and while already open", async () => {
      const other = { ...RUN, id: "run-other001", task: "Something else entirely" };
      stubFetch({ enabled: true, readiness: READY }, [RUN, other], { projects: [SITE_PROJECT] });
      // Cold: the card fired before this window mounted.
      (window as Window & { __clawboxPendingCodingRun?: string }).__clawboxPendingCodingRun = "run-other001";
      render(<CodingAgentApp />);
      expect(await screen.findByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", "run-other001");
      expect(screen.getByTestId("coding-agent-run-title").textContent).toBe("Something else entirely");
      // Already open: the event alone re-points it.
      act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: "run-k3x9q2ab" } })); });
      expect(await screen.findByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", "run-k3x9q2ab");
    });

    /**
     * killRunLeftovers refuses a HELD run on purpose: a paused run is still
     * the owner's to resume, and what it left listening is the very thing the
     * resume carries on against. The page recorded the leftovers all the same
     * and offered the button, so the only thing it could ever do was show that
     * refusal.
     */
    it("offers to end a settled run's leftovers, and never a paused run's", async () => {
      const paused = { ...RUN, id: "run-paused01", status: "paused", completedAt: null, leftover: true };
      stubFetch({ enabled: true, readiness: READY }, [paused], { projects: [SITE_PROJECT] });
      const { unmount } = render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-paused01");
      const page = await screen.findByTestId("coding-agent-run-page");
      // Resume and Stop are the ways out of a paused run; "End it" is not one.
      expect(within(page).getByTestId("coding-agent-resume-run-paused01")).toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-run-leftover")).toBeNull();
      expect(screen.queryByTestId("coding-agent-kill-run-paused01")).toBeNull();
      unmount();

      stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, leftover: true }], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow(`${RUN.id}`);
      await screen.findByTestId("coding-agent-run-page");
      expect(await screen.findByTestId("coding-agent-run-leftover")).toBeInTheDocument();
      expect(screen.getByTestId(`coding-agent-kill-${RUN.id}`)).toBeInTheDocument();
    });

    /**
     * A run's own copy of the project, when the settle left it on disk — a
     * merge that conflicted, a project the owner had moved, a pull request
     * still open. The card names the BRANCH, because that is where the work
     * remains once the files are gone, and the button is the owner's answer to
     * a copy they no longer need.
     */
    it("offers to remove a settled run's copy of the project, and says where its work stays", async () => {
      const worktree = {
        path: "/home/clawbox/Projects/site/.clawbox/worktrees/run-k3x9q2ab",
        branch: "clawbox/run-k3x9q2ab",
        base: "main",
        project: "/home/clawbox/Projects/site",
        removed: false,
      };
      stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, worktree }], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow(`${RUN.id}`);
      await screen.findByTestId("coding-agent-run-page");
      const card = await screen.findByTestId("coding-agent-run-worktree");
      expect(card.textContent).toContain("clawbox/run-k3x9q2ab");

      fireEvent.click(screen.getByTestId(`coding-agent-worktree-remove-${RUN.id}`));
      await waitFor(() => {
        expect(posts).toContainEqual({ url: "/setup-api/coding-agent/worktree", body: { runId: RUN.id } });
      });
      // Once the copy is gone the button goes with it — but the line stays,
      // because the work is still on the branch and not in the project.
      await waitFor(() => { expect(screen.queryByTestId(`coding-agent-worktree-remove-${RUN.id}`)).toBeNull(); });
      expect(screen.getByTestId("coding-agent-run-worktree").textContent).toContain("clawbox/run-k3x9q2ab");
    });

    /**
     * The run page's half of "where is the work": the settle removes the copy
     * and keeps the branch, so for unmerged work the page draws the line
     * WITHOUT a copy on disk — the branch and the reason, nothing to press.
     * The card itself is covered in coding-run-worktree-card.test.tsx.
     */
    it("says where a settled run's unmerged work is once its copy is gone, and offers nothing to press", async () => {
      const worktree = {
        path: "/home/clawbox/Projects/site/.clawbox/worktrees/run-k3x9q2ab",
        branch: "clawbox/run-k3x9q2ab",
        base: "main",
        project: "/home/clawbox/Projects/site",
        removed: true,
        branchRemoved: false,
        result: { kind: "unmerged", reason: "dirty", detail: "the project folder has uncommitted changes of its own" },
      };
      stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, worktree }], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow(`${RUN.id}`);
      await screen.findByTestId("coding-agent-run-page");
      const card = await screen.findByTestId("coding-agent-run-worktree");
      expect(card.getAttribute("data-state")).toBe("dirty");
      expect(card.textContent).toContain(translations.en["codingAgent.worktreeUnmergedDirty"]
        .replaceAll("{branch}", worktree.branch).replaceAll("{base}", worktree.base));
      expect(within(card).queryByRole("button")).toBeNull();
      expect(screen.queryByTestId(`coding-agent-worktree-remove-${RUN.id}`)).toBeNull();
    });

    it("draws no such line for a run whose work was merged home and whose copy is gone", async () => {
      const worktree = {
        path: "/home/clawbox/Projects/site/.clawbox/worktrees/run-k3x9q2ab",
        branch: "clawbox/run-k3x9q2ab",
        base: "main",
        project: "/home/clawbox/Projects/site",
        removed: true,
        branchRemoved: false,
        result: { kind: "merged", reason: null, detail: null, base: "main", commit: "9f1c0ab3d4e5f60718293a4b5c6d7e8f90a1b2c3" },
      };
      stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, worktree }], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow(`${RUN.id}`);
      await screen.findByTestId("coding-agent-run-page");
      // The timeline already says "merged into main"; a line under the title
      // saying it again was one of the things this pass took off the page.
      expect(screen.queryByTestId("coding-agent-run-worktree")).toBeNull();
    });

    it("shows no such card for a run that worked in the project folder itself, or one still going", async () => {
      const worktree = {
        path: "/home/clawbox/Projects/site/.clawbox/worktrees/run-live0001",
        branch: "clawbox/run-live0001",
        base: "main",
        project: "/home/clawbox/Projects/site",
        removed: false,
      };
      const live = { ...RUN, id: "run-live0001", status: "running", completedAt: null, worktree };
      stubFetch({ enabled: true, readiness: READY }, [live, { ...RUN, worktree: null }], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      // A live run's copy is not the owner's to remove — Stop is that gesture.
      await openRow("run-live0001");
      await screen.findByTestId("coding-agent-run-page");
      expect(screen.queryByTestId("coding-agent-run-worktree")).toBeNull();
    });

    it("says when there is nothing to show yet", async () => {
      stubFetch({ enabled: true, readiness: READY }, [], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      expect(await screen.findByTestId("coding-agent-runs-empty")).toHaveTextContent(t("codingAgent.app.noneHere"));
      expect(screen.queryByRole("button", { name: translations.en["codingAgent.stop"] })).not.toBeInTheDocument();
    });
  });
});

describe("the harness self-test", () => {
  // Since 2026-10-30 the owner tool is a hand-off: the app no longer posts
  // to `browse` and `run` and opens a terminal on the transcript; it hands
  // the chat the one message that asks the assistant for the smoke run.
  it("hands the canned smoke run to the chat, and asks the box for nothing", async () => {
    stubFetch({ enabled: true, readiness: READY }, []);
    const heard: string[] = [];
    const onMessage = (e: Event) => heard.push((e as CustomEvent<{ text: string }>).detail.text);
    window.addEventListener(CHAT_MESSAGE_EVENT, onMessage);
    try {
      render(<CodingAgentApp />);
      await toPage("settings");
      await openAdvanced("check");
      const button = await screen.findByTestId("coding-agent-harness-test");
      expect(button).toHaveTextContent(translations.en["codingAgent.harnessTest"]);
      expect(translations.en["codingAgent.harnessTest"]).toBe("Try it in the chat");
      fireEvent.click(button);
      expect(heard).toHaveLength(1);
      // The scratch folder by its BARE name — the run resolver reads that as
      // "inside the default project folder", so the default stays the one
      // place that decides where "inside" is — and the task names itself a
      // smoke test, so the brief's "complete, polished app" bar does not
      // inflate it into a real feature build.
      expect(heard[0]).toContain("\"harness-test\"");
      expect(heard[0]).toContain("smoke test");
      expect(heard[0]).toContain("coding_agent_run");
      expect(posts.some((p) => p.url === "/setup-api/coding-agent/browse")).toBe(false);
      expect(posts.some((p) => p.url === "/setup-api/coding-agent/run")).toBe(false);
    } finally {
      window.removeEventListener(CHAT_MESSAGE_EVENT, onMessage);
    }
  });

  it("is offered while a run is already in flight — the chat queues, the app starts nothing", async () => {
    stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, status: "running", completedAt: null }]);
    render(<CodingAgentApp />);
    await toPage("settings");
    await openAdvanced("check");
    expect(await screen.findByTestId("coding-agent-harness-test")).toBeEnabled();
  });

  it("is not offered while the agent is switched off — there is nothing to hand the chat", async () => {
    stubFetch({ enabled: false, readiness: READY }, []);
    render(<CodingAgentApp />);
    await toPage("settings");
    await openAdvanced("check");
    expect(await screen.findByTestId("coding-agent-harness-test")).toBeDisabled();
  });
});

describe("the summary and the report", () => {
  /** What a run's closing message looks like — with what an agent must never
   *  get to run on the owner's screen. */
  const REPORT = [
    "## What I built",
    "",
    "**index.html** with a toggle.",
    "",
    "| File | Change |",
    "|---|---|",
    "| index.html | added the toggle |",
    "",
    "See [the docs](https://example.com/docs).",
    "",
    "<img src=x onerror=alert(1)>",
    "<script>alert(1)</script>",
  ].join("\n");
  const REPORT_ARTIFACT = { name: "report.md", bytes: REPORT.length, kind: "markdown" };
  const TEXT_ARTIFACT = { name: "tests.txt", bytes: 12, kind: "text" };

  async function openDetails() {
    await openRuns();
    await openRow("run-k3x9q2ab");
  }

  it("draws the summary as markdown, not as hashes", async () => {
    stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, summary: "## What I built\n\n**index.html** with a toggle." }], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openDetails();
    const summary = await screen.findByTestId("coding-agent-summary");
    expect(summary.querySelector("h2")?.textContent).toBe("What I built");
    expect(summary.querySelector("strong")?.textContent).toBe("index.html");
    expect(summary.textContent).not.toContain("##");
    expect(summary.textContent).not.toContain("**");
  });

  it("drops hostile agent-written HTML, and sends links to a new tab", async () => {
    stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, summary: REPORT }], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openDetails();
    const summary = await screen.findByTestId("coding-agent-summary");
    expect(summary.querySelector("script")).toBeNull();
    expect(summary.querySelector("[onerror]")).toBeNull();
    expect(summary.querySelector("img")).toBeNull();
    expect(summary.textContent).not.toContain("alert(1)");
    expect(summary.querySelector("table")).not.toBeNull();
    const link = summary.querySelector("a");
    expect(link).toHaveAttribute("href", "https://example.com/docs");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link?.getAttribute("rel")).toContain("noopener");
  });

  it("draws report.md — the run's own report — as the summary, over the record's shorter one", async () => {
    stubFetch(
      { enabled: true, readiness: READY },
      [{ ...RUN, summary: "Short.", artifacts: [REPORT_ARTIFACT, TEXT_ARTIFACT] }],
      { artifacts: { "report.md": REPORT }, projects: [SITE_PROJECT] },
    );
    render(<CodingAgentApp />);
    await openDetails();
    const summary = await screen.findByTestId("coding-agent-summary");
    await waitFor(() => expect(summary).toHaveAttribute("data-source", "report"));
    expect(summary.querySelector("h2")?.textContent).toBe("What I built");
    expect(summary.querySelector("table")).not.toBeNull();
    // A script or an event handler in the report never reaches the page.
    expect(summary.querySelector("script")).toBeNull();
    expect(summary.querySelector("[onerror]")).toBeNull();
    expect(summary.textContent).not.toContain("alert(1)");
    expect(summary.textContent).not.toContain("Short.");
    // The files stay plain links to the route.
    expect(screen.getByRole("link", { name: "tests.txt" })).toHaveAttribute("href", expect.stringContaining("file=tests.txt"));
    expect(screen.getByRole("link", { name: "report.md" })).toHaveAttribute("href", expect.stringContaining("file=report.md"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the record's summary when the report cannot be read", async () => {
    stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, summary: "The record's own words.", artifacts: [REPORT_ARTIFACT] }], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openDetails();
    const summary = await screen.findByTestId("coding-agent-summary");
    expect(summary.textContent).toContain("The record's own words.");
    await new Promise((r) => setTimeout(r, 30));
    expect(summary).toHaveAttribute("data-source", "summary");
    expect(summary.textContent).toContain("The record's own words.");
  });
});

describe("projects", () => {
  it("lists each project with its name, last commit and badges, and opens the desktop app", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], {
      projects: [
        PROJECT,
        { ...PROJECT, folder: "scratch", name: "scratch", lastCommit: null, onDesktop: false,
          latestRun: { id: "run-k3x9q2ab", status: "running", task: "x", startedAt: Date.now(), completedAt: null } },
      ],
    });
    const apps: string[] = [];
    const onApp = (e: Event) => apps.push((e as CustomEvent<{ appId: string }>).detail.appId);
    window.addEventListener("clawbox:open-app", onApp);
    try {
      render(<CodingAgentApp />);
      await toPage("projects");
      await screen.findByTestId("coding-agent-projects");
      // No runs in this list: they live on each project's page, and on Now and Finished.
      expect(screen.queryByTestId("coding-agent-runs-toggle")).not.toBeInTheDocument();

      const site = screen.getByTestId("coding-agent-project-site");
      expect(site.textContent).toContain("My Site");
      // The row says WHEN, not what the last commit was: the subject moved
      // to the project page's git line (lean home, 2026-10-28).
      expect(site.textContent).not.toContain("Coding agent: add a dark mode toggle");
      expect(site.textContent).toContain("3h ago");
      expect(site.textContent).toContain(translations.en["codingAgent.onDesktop"]);
      expect(site.textContent).not.toContain(translations.en["codingAgent.app.atWork"]);

      const scratch = screen.getByTestId("coding-agent-project-scratch");
      expect(scratch.textContent).toContain(translations.en["codingAgent.noCommits"]);
      expect(scratch.textContent).toContain(translations.en["codingAgent.app.atWork"]);
      expect(scratch.textContent).not.toContain(translations.en["codingAgent.onDesktop"]);
      // A folder of the owner's is not labelled; only a code project is (below).
      expect(site.textContent).not.toContain(translations.en["codingAgent.codeProject"]);
      // No Open on the row (2026-10-30): a row's job is to open the project's
      // page, where Open lives — and exists only for a project the desktop knows.
      expect(screen.queryByTestId("coding-agent-open-site")).not.toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-open-scratch")).not.toBeInTheDocument();
      fireEvent.click(within(site).getByTestId("coding-agent-project-open-site"));
      await screen.findByTestId("coding-agent-project-page");
      // The id the DESKTOP matches on — page.tsx registers a deployed web app
      // as `installed-<folder>`. The bare folder name opened nothing.
      fireEvent.click(screen.getByTestId("coding-agent-project-open"));
      expect(apps).toEqual([installedAppId("site")]);
      expect(apps).toEqual(["installed-site"]);
    } finally {
      window.removeEventListener("clawbox:open-app", onApp);
    }
  });

  it("lists six projects and the rest behind Show all (N), which becomes Show fewer", async () => {
    // The owner's ask of 2026-10-30: "when we have many projects we need to
    // scroll a lot — don't show all of them initially".
    const seven = Array.from({ length: 7 }, (_, i) => ({
      ...PROJECT, folder: `p${i}`, directory: `/home/clawbox/Projects/p${i}`, name: `Project ${i}`, onDesktop: false,
      lastCommit: { subject: "x", date: Date.now() - (i + 1) * 3600_000 },
    }));
    stubFetch({ enabled: true, readiness: READY }, [], { projects: seven });
    render(<CodingAgentApp />);
    await toPage("projects");
    await screen.findByTestId("coding-agent-projects");
    expect(screen.getAllByTestId(/^coding-agent-project-p\d$/)).toHaveLength(6);
    expect(screen.queryByTestId("coding-agent-project-p6")).toBeNull();
    const more = screen.getByTestId("coding-agent-projects-more");
    expect(more.textContent).toBe(t("codingAgent.showAllProjects", { count: 7 }));
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(screen.getAllByTestId(/^coding-agent-project-p\d$/)).toHaveLength(7);
    expect(more.textContent).toBe(t("codingAgent.showFewerProjects"));
    expect(more).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(more);
    expect(screen.getAllByTestId(/^coding-agent-project-p\d$/)).toHaveLength(6);
  });

  it("offers no Show all for six projects or fewer, and lists a project at work first", async () => {
    const six = Array.from({ length: 6 }, (_, i) => ({
      ...PROJECT, folder: `p${i}`, directory: `/home/clawbox/Projects/p${i}`, name: `Project ${i}`, onDesktop: false,
      lastCommit: { subject: "x", date: Date.now() - (i + 1) * 3600_000 },
      // The oldest by commit has a run at work: it comes first.
      latestRun: i === 5 ? { id: "run-k3x9q2ab", status: "running", task: "x", startedAt: Date.now(), completedAt: null } : null,
    }));
    stubFetch({ enabled: true, readiness: READY }, [], { projects: six });
    render(<CodingAgentApp />);
    await toPage("projects");
    await screen.findByTestId("coding-agent-projects");
    expect(screen.queryByTestId("coding-agent-projects-more")).toBeNull();
    const names = screen.getAllByTestId(/^coding-agent-project-p\d$/).map((el) => el.getAttribute("data-testid"));
    expect(names[0]).toBe("coding-agent-project-p5");
    expect(names.slice(1)).toEqual(["coding-agent-project-p0", "coding-agent-project-p1", "coding-agent-project-p2", "coding-agent-project-p3", "coding-agent-project-p4"]);
  });

  it("lists a code project — where the New app wizard's handoff lands — and says which it is", async () => {
    // The same name as a folder of the owner's: both rows stand.
    const codeProject = {
      ...PROJECT, kind: "codeProject", directory: "/home/clawbox/clawbox/data/code-projects/site",
      name: "Pomodoro timer", lastCommit: null, onDesktop: false,
    };
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [PROJECT, codeProject] });
    render(<CodingAgentApp />);
    await toPage("projects");
    const rows = await screen.findAllByTestId("coding-agent-project-site");
    expect(rows).toHaveLength(2);
    expect(rows[1].textContent).toContain("Pomodoro timer");
    expect(rows[1].textContent).toContain(translations.en["codingAgent.codeProject"]);
    expect(rows[0].textContent).not.toContain(translations.en["codingAgent.codeProject"]);
  });

  it("draws a project's picture at icon size, not at the width of the row", async () => {
    // InstalledAppIcon's <img> fills whatever box it is handed — it was
    // written for the desktop's colour tiles, where the picture is meant to
    // reach the edge — so the box has to come from the caller. Without one the
    // icon was a bare flex item at 100% of the row, and the name and the chips
    // were pushed onto the line below it.
    const withIcon = { ...PROJECT, iconUrl: "/setup-api/apps/icon/site?v=2" };
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [withIcon] });
    render(<CodingAgentApp />);
    await toPage("projects");

    const icon = await screen.findByAltText(PROJECT.name);
    expect(icon).toHaveClass("w-full", "h-full");
    // The box is the mark's, 32 px in the app's own sheet (coding.css, .co-mark), clipped to its corners.
    expect(icon.parentElement).toHaveClass("co-mark");
    expect(icon.parentElement).not.toHaveAttribute("data-big");

    // The project's own page shows the same picture larger, beside its name.
    await openProject("site");
    await screen.findByTestId("coding-agent-project-page");
    expect((await screen.findByAltText(PROJECT.name)).parentElement).toHaveAttribute("data-big");
  });

  it("keeps a project's line to a name, when it changed and a chevron — the folder is text in the project page's Files header", async () => {
    // The home list is the way IN: what a row carries is what tells the
    // projects apart. The folder path is the project page's, one tap
    // further, as TEXT (the copy button went with the inputs, 2026-10-30).
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [PROJECT] });
    render(<CodingAgentApp />);
    await toPage("projects");
    const row = await screen.findByTestId("coding-agent-project-site");
    expect(screen.queryByTestId("coding-agent-copy-site")).toBeNull();
    expect(row.textContent).not.toContain(PROJECT.directory);
    fireEvent.click(within(row).getByTestId("coding-agent-project-open-site"));
    await screen.findByTestId("coding-agent-project-page");
    expect(screen.queryByTestId("coding-agent-project-copy")).toBeNull();
    await openFiles();
    expect(screen.getByTestId("coding-agent-workspace-files")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("coding-agent-project-path")).toHaveTextContent(PROJECT.directory);
  });

  it("opens a project from the keyboard: its name is a real button, reached with Tab", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [PROJECT] });
    render(<CodingAgentApp />);
    await toPage("projects");
    const open = await screen.findByTestId("coding-agent-project-open-site");
    // A native button answers Enter and Space by itself, so no key handler can be forgotten.
    expect(open.tagName).toBe("BUTTON");
    expect(open).not.toHaveAttribute("tabindex", "-1");
    expect(open).toHaveAccessibleName(PROJECT.name);
    fireEvent.click(open);
    expect(await screen.findByTestId("coding-agent-project-page")).toBeInTheDocument();
  });

  it("files a run pointed at a code project under that project only, never under the folder holding it", async () => {
    // The run worked in the owner's folder AND carries the code project's
    // id: by directory it is the folder's, by id the code project's. It
    // belongs to one page, and the id is the stronger claim.
    const run = { ...RUN, directory: PROJECT.directory };
    const codeProject = { ...PROJECT, kind: "codeProject", directory: "/home/clawbox/clawbox/data/code-projects/site", name: "Pomodoro timer" };
    stubFetch({ enabled: true, readiness: READY }, [run], { projects: [PROJECT, codeProject] });
    render(<CodingAgentApp />);
    await toPage("projects");
    const rows = await screen.findAllByTestId("coding-agent-project-open-site");

    fireEvent.click(rows[0]);
    await screen.findByTestId("coding-agent-project-page");
    await openDone();
    expect(screen.queryByText(RUN.task)).toBeNull();
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));

    fireEvent.click(screen.getAllByTestId("coding-agent-project-open-site")[1]);
    await screen.findByTestId("coding-agent-project-page");
    await openDone();
    expect(await within(screen.getByTestId("coding-overview")).findByText(RUN.task)).toBeInTheDocument();
  });

  it("re-reads the git block when the project's last commit changes, and not otherwise", async () => {
    // The block was read once when the page opened, so after a run committed
    // it kept the old count while the run row below said "Committed as …".
    // The projects poll already surfaces the new commit; the block follows it.
    const project = { ...PROJECT, kind: "codeProject", directory: "/home/clawbox/clawbox/data/code-projects/site" };
    const git = { branch: "main", commits: 1, remote: null, lastCommit: { subject: "first", date: Date.now() - 3600_000 } };
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [project], git });
    render(<CodingAgentApp />);
    await openProject("site");
    await openFiles();
    await waitFor(() => expect(gitReads).toHaveLength(1));

    // A re-read of the box with nothing new is not a git read.
    window.dispatchEvent(new Event(CODING_AGENT_CHANGED_EVENT));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(gitReads).toHaveLength(1);

    project.lastCommit = { subject: "Coding agent: add a footer", date: Date.now() };
    git.commits = 2;
    git.lastCommit = project.lastCommit;
    window.dispatchEvent(new Event(CODING_AGENT_CHANGED_EVENT));
    await waitFor(() => expect(gitReads).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId("coding-agent-git-info").textContent).toContain(t("codingAgent.gitCommits", { n: 2 })));
  });

  it("re-reads the git block after a backup, so the remote line follows the push", async () => {
    const git: { branch: string | null; commits: number; remote: string | null; lastCommit: { subject: string; date: number } | null } = {
      branch: "main", commits: 1, remote: null, lastCommit: { subject: "first", date: Date.now() - 3600_000 },
    };
    stubFetch({ enabled: true, readiness: READY }, [], {
      projects: [PROJECT], git,
      github: { installed: true, connected: true, login: "yalexx", loginCommand: "gh auth login" },
    });
    render(<CodingAgentApp />);
    await openProject("site");
    await openFiles();
    const backup = await screen.findByTestId("coding-agent-project-github-backup");
    await waitFor(() => expect(gitReads).toHaveLength(1));
    expect(screen.getByTestId("coding-agent-git-info").textContent).toContain(translations.en["codingAgent.gitNoRemote"]);

    git.remote = "git@github.com:yalexx/site.git";
    fireEvent.click(backup);
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/coding-agent/git", body: { directory: PROJECT.directory } }));
    await waitFor(() => expect(gitReads).toHaveLength(2));
    // The remote is drawn as the repository's page, and the quiet Back up
    // gives way to the GitHub link and Create PR.
    await waitFor(() => expect(within(screen.getByTestId("coding-agent-git-info")).getByTestId("coding-agent-project-github")).toHaveAttribute("href", "https://github.com/yalexx/site"));
    expect(screen.queryByTestId("coding-agent-project-github-backup")).toBeNull();
    expect(screen.getByTestId("coding-agent-project-create-pr")).toBeInTheDocument();
  });

  it("opens a pull request from the project page for the branch it is on, and links it afterwards", async () => {
    const git = { branch: "clawbox/run-1", commits: 3, remote: "https://github.com/yalexx/site.git", lastCommit: { subject: "Add the toggle", date: Date.now() - 60_000 } };
    stubFetch({ enabled: true, readiness: READY }, [], {
      projects: [PROJECT], git,
      github: { installed: true, connected: true, login: "yalexx", loginCommand: "gh auth login" },
    });
    const toasts: string[] = [];
    const onToast = (e: Event) => toasts.push(String((e as CustomEvent<{ message?: string }>).detail?.message ?? ""));
    window.addEventListener("clawbox:toast", onToast);
    try {
      render(<CodingAgentApp />);
      await openProject("site");
      await openFiles();
      const create = await screen.findByTestId("coding-agent-project-create-pr");
      expect(screen.queryByTestId("coding-agent-project-github-backup")).toBeNull();
      fireEvent.click(create);
      await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/coding-agent/git", body: { directory: PROJECT.directory, action: "pr" } }));
      const link = await screen.findByTestId("coding-agent-project-pr");
      expect(link).toHaveAttribute("href", "https://github.com/yalexx/site/pull/12");
      expect(link.textContent).toContain(t("codingAgent.viewPr", { n: 12 }));
      expect(screen.queryByTestId("coding-agent-project-create-pr")).toBeNull();
      expect(toasts).toEqual([t("codingAgent.prOpened", { n: 12 })]);
    } finally {
      window.removeEventListener("clawbox:toast", onToast);
    }
  });

  it("says in words when there are none, naming the folder it looked in", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [] });
    render(<CodingAgentApp />);
    await toPage("projects");
    const empty = await screen.findByTestId("coding-agent-projects-empty");
    expect(empty.textContent).toBe(t("codingAgent.noProjects", { folder: "/home/clawbox/Projects" }));
    expect(screen.queryByTestId("coding-agent-projects")).not.toBeInTheDocument();
  });

  it("says to choose a folder when none is set", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [], projectsDir: null });
    render(<CodingAgentApp />);
    await toPage("projects");
    const empty = await screen.findByTestId("coding-agent-projects-empty");
    expect(empty.textContent).toBe(translations.en["codingAgent.projectFolderUnset"]);
  });
});

describe("the New app hand-off", () => {
  it("opens the chat with the New app card instead of hosting a second form", async () => {
    // The card composes ONE message for the assistant, so it belongs in the
    // conversation that carries the reply. The same form used to live here as
    // well, so two windows asked for a new app and only one could show what
    // came back. (The card's own behaviour is covered by
    // new-app-wizard-card.test.tsx.)
    stubFetch({ enabled: true, readiness: READY });
    const events: string[] = [];
    const onNewApp = () => events.push(NEW_APP_EVENT);
    window.addEventListener(NEW_APP_EVENT, onNewApp);
    try {
      render(<CodingAgentApp />);
      await toPage("projects");
      fireEvent.click(await screen.findByTestId("coding-agent-new"));
      expect(events).toEqual([NEW_APP_EVENT]);
      expect(screen.queryByTestId("coding-agent-new-card")).toBeNull();
      expect(screen.queryByTestId("coding-agent-new-name")).toBeNull();
    } finally {
      window.removeEventListener(NEW_APP_EVENT, onNewApp);
    }
  });
});

describe("the workspace, the breadcrumb and the live view", () => {
  const LIVE = { ...RUN, status: "running", completedAt: null, summary: null, transcriptPath: "/home/clawbox/.claude-ds/projects/x/s.jsonl", progress: ["$ npm test"] };

  it("carries the project's files and changes in its Context, and reads the changes only once that tab is opened", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], {
      projects: [SITE_PROJECT],
      tree: { entries: [{ name: "src", type: "directory", size: null, modified: null }, { name: "index.html", type: "file", size: 120, modified: null }] },
      changes: { available: true, truncated: false, additions: 4, deletions: 0, files: [{ path: "index.html", status: "modified", additions: 4, deletions: 0 }] },
    });
    render(<CodingAgentApp />);
    await openProject("site");
    await openFiles();
    const tree = await screen.findByTestId("coding-agent-file-tree");
    await within(tree).findByTestId("coding-agent-tree-index.html");
    expect(within(tree).getByTestId("coding-agent-tree-src")).toBeInTheDocument();
    // The git block read once; the Changes tab has not asked yet.
    await waitFor(() => expect(gitReads).toEqual(["/setup-api/coding-agent/git?projectId=site"]));

    fireEvent.click(screen.getByTestId("coding-agent-workspace-changes"));
    await screen.findByTestId("coding-agent-change-index.html");
    expect(gitReads).toContain("/setup-api/coding-agent/git?projectId=site&changes=1");
    expect(screen.getByTestId("coding-agent-change-totals").textContent).toContain(t("codingAgent.filesChanged", { n: 1 }));
  });

  it("names the run's project on its page as a button, and Back leads to the project, even for a run handed in from outside", async () => {
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await screen.findByTestId("coding-agent-projects-section");
    // Handed in the way the chat's card and the finish card do it: no
    // project page was opened first.
    const handIn = async () => {
      act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: RUN.id } })); });
      return screen.findByTestId("coding-agent-run-page");
    };
    const page = await handIn();
    expect(within(page).getByTestId("coding-agent-crumb-project").textContent).toBe(SITE_PROJECT.name);
    // It stands in its project's own page, beside the conversation; Back says where it goes, in words everyone can see.
    expect(screen.getByTestId("coding-agent-project-page")).toContainElement(page);
    expect(screen.getByRole("heading", { level: 2, name: SITE_PROJECT.name })).toBeInTheDocument();
    expect(screen.getByTestId("coding-pane-back")).toHaveTextContent(t("codingAgent.app.overview"));
    fireEvent.click(screen.getByTestId("coding-pane-back"));
    expect(screen.queryByTestId("coding-agent-run-page")).toBeNull();
    expect(await screen.findByTestId("coding-agent-project-page")).toBeInTheDocument();
    // The project's name is the other way there.
    fireEvent.click(within(await handIn()).getByTestId("coding-agent-crumb-project"));
    expect(screen.queryByTestId("coding-agent-run-page")).toBeNull();
    expect(await screen.findByTestId("coding-agent-project-page")).toBeInTheDocument();
    // And the project page's way back is the list of projects.
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    expect(screen.queryByTestId("coding-agent-project-page")).toBeNull();
    expect(await screen.findByTestId("coding-agent-project-site")).toBeInTheDocument();
  });

  it("leads back to the list a run was opened from, and says which", async () => {
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await toPage("finished");
    fireEvent.click(await screen.findByTestId(`coding-agent-details-${RUN.id}`));
    await screen.findByTestId("coding-agent-run-page");
    const back = screen.getByTestId("coding-agent-panel-back");
    expect(back).toHaveTextContent(t("codingAgent.app.projects"));
    fireEvent.click(back);
    // The list stands open, as it was left.
    expect(await screen.findByTestId(`coding-agent-run-row-${RUN.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-project-page")).toBeNull();
  });

  it("names the settings as the page it is on, and the first page is one press away", async () => {
    stubFetch({ enabled: true, readiness: READY });
    render(<CodingAgentApp />);
    await toPage("settings");
    await screen.findByTestId("coding-agent-embedded-settings");
    expect(screen.getByRole("heading", { level: 2, name: t("codingAgent.openSettings") })).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-settings-open")).toBeNull();
    expect(screen.getByTestId("coding-agent-panel-back")).toHaveTextContent(t("codingAgent.app.projects"));
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    expect(screen.queryByTestId("coding-agent-embedded-settings")).toBeNull();
    expect(await screen.findByTestId("coding-agent-settings-open")).toBeInTheDocument();
  });

  it("offers only Get started and Settings before setup: no page that has nothing to show yet", async () => {
    stubFetch({ enabled: false, readiness: READY, setupComplete: false }, [], { projects: [] });
    render(<CodingAgentApp />);
    expect(await screen.findByTestId("coding-agent-wizard")).toBeInTheDocument();
    expect(screen.getByTestId("coding-agent-panel-nav-projects")).toHaveTextContent(t("codingAgent.app.start"));
    expect(screen.getByTestId("coding-agent-panel-nav-settings")).toBeInTheDocument();
    expect(screen.getByTestId("coding-agent-panel-nav-projects")).not.toHaveTextContent(t("codingAgent.app.projects"));
    expect(screen.queryByTestId("coding-agent-projects-empty-panel")).toBeNull();
    expect(screen.queryByTestId("coding-agent-finished")).toBeNull();
    // Nothing above the wizard: no way up.
    expect(screen.queryByTestId("coding-agent-panel-back")).toBeNull();
  });

  it("opens a narrow window on the projects, and their settings one press away and back", async () => {
    const wide = window.innerWidth;
    window.innerWidth = 390;
    try {
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      expect(await screen.findByTestId("coding-agent-projects-section")).toBeInTheDocument();
      expect(screen.queryByTestId("coding-agent-panel-nav-settings")).toBeNull();
      // One first page: no list of pages behind it, so its Back is not shown (kit/app.css).
      const app = screen.getByTestId("coding-agent-panel").closest(".k-app");
      expect(app).toHaveAttribute("data-one");
      expect(app).not.toHaveAttribute("data-deep");
      fireEvent.click(screen.getByTestId("coding-agent-settings-open"));
      expect(await screen.findByTestId("coding-agent-embedded-settings")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
      expect(await screen.findByTestId("coding-agent-projects-section")).toBeInTheDocument();
    } finally {
      window.innerWidth = wide;
    }
  });

  it("shows a few of a run's pictures and the whole evidence list only on request", async () => {
    const pictures = Array.from({ length: 6 }, (_, i) => ({ name: `step-${i + 1}.png`, bytes: 100, kind: "image" as const }));
    const run = { ...RUN, artifacts: [...pictures, { name: "report.md", bytes: 20, kind: "markdown" as const }, { name: "intro.wav", bytes: 4096, kind: "audio" as const }] };
    stubFetch({ enabled: true, readiness: READY }, [run], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    const card = await screen.findByTestId("coding-agent-artifacts");
    // Folded: four thumbnails, no clip, no file list, and the count on the button.
    expect(card).toHaveAttribute("data-folded", "true");
    expect(card.querySelectorAll("img")).toHaveLength(4);
    expect(screen.queryByTestId("coding-agent-artifact-audio")).toBeNull();
    expect(within(card).queryByText("report.md")).toBeNull();
    const toggle = screen.getByTestId("coding-agent-artifacts-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.textContent).toBe(t("codingAgent.artifactsShowAll", { n: 8 }));
    // Unfolded: everything.
    fireEvent.click(toggle);
    expect(card).not.toHaveAttribute("data-folded");
    expect(card.querySelectorAll("img")).toHaveLength(6);
    expect(within(screen.getByTestId("coding-agent-artifact-audio")).getByLabelText("intro.wav")).toBeInTheDocument();
    expect(within(card).getByText("report.md")).toBeInTheDocument();
    expect(toggle.textContent).toBe(t("codingAgent.artifactsShowFewer"));
    fireEvent.click(toggle);
    expect(card).toHaveAttribute("data-folded", "true");
  });

  it("folds mixed evidence by count, not by kind — a clip and a report among the first four are shown", async () => {
    const run = { ...RUN, artifacts: [
      { name: "intro.wav", bytes: 4096, kind: "audio" as const },
      { name: "report.md", bytes: 20, kind: "markdown" as const },
      { name: "a.png", bytes: 100, kind: "image" as const },
      { name: "b.png", bytes: 100, kind: "image" as const },
      { name: "c.png", bytes: 100, kind: "image" as const },
      { name: "notes.txt", bytes: 10, kind: "text" as const },
    ] };
    stubFetch({ enabled: true, readiness: READY }, [run], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    const card = await screen.findByTestId("coding-agent-artifacts");
    expect(card).toHaveAttribute("data-folded", "true");
    // The file name stands under each picture.
    expect(within(card).getByTestId("coding-agent-artifact-images")).toHaveTextContent("a.png");
    expect(within(screen.getByTestId("coding-agent-artifact-audio")).getByLabelText("intro.wav")).toBeInTheDocument();
    expect(within(card).getByText("report.md")).toBeInTheDocument();
    expect(card.querySelectorAll("img")).toHaveLength(2);
    expect(within(card).queryByText("notes.txt")).toBeNull();
    fireEvent.click(screen.getByTestId("coding-agent-artifacts-toggle"));
    expect(card.querySelectorAll("img")).toHaveLength(3);
    expect(within(card).getByText("notes.txt")).toBeInTheDocument();
  });

  it("shows a live run as three tabs — the timeline first with the working line, then the terminal, then the browser with Open VNC — and none of it once settled", async () => {
    stubFetch({ enabled: true, readiness: READY }, [{ ...LIVE, tokensUsed: 332_000 }], { projects: [SITE_PROJECT] });
    const apps: string[] = [];
    const onApp = (e: Event) => apps.push((e as CustomEvent<{ appId: string }>).detail.appId);
    window.addEventListener("clawbox:open-app", onApp);
    const { unmount } = render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    await screen.findByTestId("coding-agent-run-page");
    const card = await screen.findByTestId("coding-agent-live-card");
    // The timeline, first and selected. The chat's working line — the dots
    // alone — sits on the Now line above the card (2026-10-30); the tokens
    // and the clock are the page's tiles, once each.
    expect(card).toHaveAttribute("data-tab", "timeline");
    expect(screen.getByTestId("coding-agent-live-tab-timeline")).toHaveAttribute("aria-selected", "true");
    const working = within(screen.getByTestId("coding-agent-run-now")).getByTestId("coding-agent-progress-run-k3x9q2ab");
    expect(within(working).getByRole("progressbar", { name: t("codingAgent.chatWorking") })).toBeInTheDocument();
    expect(working).not.toHaveTextContent(t("codingAgent.tokensWord"));
    expect(screen.getByTestId("coding-agent-stat-tokens").textContent).toBe("332k");
    // Only one pane shows: neither the terminal nor the browser is mounted
    // until its tab is picked.
    expect(screen.queryByTestId("coding-agent-run-terminal")).toBeNull();
    expect(screen.queryByTestId("coding-agent-browser-preview")).toBeNull();
    expect(screen.queryByTestId("coding-agent-live-row")).toBeNull();
    // Open in Terminal is one of the page's controls, whichever tab is up.
    expect(screen.getByTestId("coding-agent-run-terminal-open")).toBeInTheDocument();
    // The terminal tab: the transcript.
    fireEvent.click(screen.getByTestId("coding-agent-live-tab-terminal"));
    expect(card).toHaveAttribute("data-tab", "terminal");
    expect(screen.getByTestId("coding-agent-run-terminal")).not.toHaveAttribute("hidden");
    expect(within(screen.getByTestId("coding-agent-run-terminal")).getByTestId("terminal-mock")).toHaveAttribute("data-command", expect.stringContaining("coding-run-preview"));
    expect(screen.getByTestId("coding-agent-run-terminal-open")).toBeInTheDocument();
    // The browser tab: a view-only picture, and Open VNC opens the VNC app.
    // The terminal, once picked, stays mounted and hidden: it typed its
    // command once, and a remount would tail from the top.
    fireEvent.click(screen.getByTestId("coding-agent-live-tab-browser"));
    expect(screen.getByTestId("coding-agent-run-terminal").closest("[role=tabpanel]")).toHaveAttribute("hidden");
    const preview = screen.getByTestId("coding-agent-browser-preview");
    const screenMock = within(preview).getByTestId("vnc-mock");
    expect(screenMock).toHaveAttribute("data-view-only", "true");
    expect(screenMock).toHaveAttribute("data-paste", "hidden");
    fireEvent.click(screen.getByTestId("coding-agent-open-vnc"));
    expect(apps).toEqual(["vnc"]);
    // No Watch live on the page, no separate Live view.
    expect(screen.queryByTestId("coding-agent-terminal-run-k3x9q2ab")).toBeNull();
    expect(screen.queryByTestId("coding-agent-run-live-view")).toBeNull();
    window.removeEventListener("clawbox:open-app", onApp);
    unmount();

    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    await screen.findByTestId("coding-agent-run-page");
    expect(screen.queryByTestId("coding-agent-live-card")).toBeNull();
    expect(screen.queryByTestId("coding-agent-browser-preview")).toBeNull();
    expect(screen.queryByTestId("coding-agent-run-live-view")).toBeNull();
  });

});

/**
 * What the UI sweep found on the run page: steps that were dropped without a
 * word, a Back button that landed on someone else's project, a chip claiming
 * the owner is needed with the reason nowhere on the box, an Open that did
 * nothing at all on the standalone page, and figures no locale could read.
 */
describe("CodingAgentApp — the run page's honesty", () => {
  const started = Date.now() - 60 * 60_000;
  const PROGRESS = Array.from({ length: 60 }, (_, i) => `Editing Scene-${i}.tsx`);

  it("draws every recorded step, and counts what it draws", async () => {
    const long = {
      ...RUN,
      startedAt: started,
      progress: PROGRESS,
      progressAt: PROGRESS.map((_, i) => started + i * 30_000),
    };
    stubFetch({ enabled: true, readiness: READY }, [long], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    const timeline = await screen.findByTestId("coding-agent-run-activity");
    const steps = timeline.querySelectorAll("ol > li");
    // 40 of the 60, starting at "+28m 59s", is what the owner used to get.
    expect(steps).toHaveLength(60);
    expect(steps[0].getAttribute("data-at")).toBe(String(started));
    const first = within(timeline).getAllByTestId("coding-agent-run-activity-time")[0];
    expect(first.textContent).toBe(new Date(started).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }));
    expect(first).toHaveAttribute("title", "+0s");
    expect(timeline).toHaveTextContent("60");
  });

  it("goes back to the first page from a run that belongs to none, not to the project opened before it", async () => {
    const orphan = {
      ...RUN,
      id: "run-orphan01",
      projectId: null,
      directory: "/home/clawbox/Projects/site/.clawbox/worktrees/t1-1",
      task: "Your task (t1 of 3): Create a new images/ folder",
    };
    stubFetch({ enabled: true, readiness: READY }, [RUN, orphan], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    // The owner visits a project first — the stale folder that used to win.
    await openProject("site");
    await screen.findByTestId("coding-agent-project-page");
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: "run-orphan01" } })); });
    const page = await screen.findByTestId("coding-agent-run-page");
    expect(page).toHaveAttribute("data-run-id", "run-orphan01");
    // No project crumb: this run belongs to none.
    expect(screen.queryByTestId("coding-agent-crumb-project")).toBeNull();
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    expect(await screen.findByTestId("coding-agent-projects-section")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-project-page")).toBeNull();
  });

  it("says WHY a pull request needs the owner, instead of hiding it in a tooltip nothing can reach", async () => {
    const detail = "Nothing was committed, so there is no pull request to open.";
    const blocked = {
      ...RUN,
      pr: {
        phase: "blocked", number: null, url: null, branch: "clawbox/run-k3x9q2ab", base: "main",
        checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail, startedAt: started, endedAt: started + 1000,
      },
    };
    stubFetch({ enabled: true, readiness: READY }, [blocked], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    await screen.findByTestId("coding-agent-run-page");
    const chip = screen.getByTestId(`coding-agent-pr-${RUN.id}`);
    // Not an <a> without an href, and not deaf to the pointer either.
    expect(chip.tagName).toBe("SPAN");
    expect(chip.className).not.toContain("pointer-events-none");
    // The reason stands on the page itself, not under the pointer.
    expect(screen.getByTestId(`coding-agent-pr-detail-${RUN.id}`)).toHaveTextContent(detail);
  });

  it("keeps the chip a link once GitHub has given it one, with no detail line", async () => {
    const opened = {
      ...RUN,
      pr: {
        phase: "merged", number: 12, url: "https://github.com/yalexx/site/pull/12", branch: "clawbox/run-1", base: "main",
        checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: null, startedAt: started, endedAt: started + 1000,
      },
    };
    stubFetch({ enabled: true, readiness: READY }, [opened], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    await screen.findByTestId("coding-agent-run-page");
    const chip = screen.getByTestId(`coding-agent-pr-${RUN.id}`);
    expect(chip.tagName).toBe("A");
    expect(chip).toHaveAttribute("href", "https://github.com/yalexx/site/pull/12");
    expect(screen.queryByTestId(`coding-agent-pr-detail-${RUN.id}`)).toBeNull();
  });

  /**
   * The review loop on the run's page.
   *
   * The chip alone cannot carry it: "needs you" is the same three words for a
   * pull request nobody looked at and for one three rounds could not clear,
   * and the difference is the whole point of the cap.
   */
  describe("the review loop", () => {
    const reviewing = (over: Record<string, unknown> = {}) => ({
      ...RUN,
      pr: {
        phase: "review", number: 12, url: "https://github.com/yalexx/site/pull/12", branch: "clawbox/run-1", base: "beta",
        checks: { total: 0, passed: 0, failed: 0, pending: 0 }, detail: null, startedAt: started, endedAt: null, reviewOk: true,
      },
      review: {
        prNumber: 12,
        url: "https://github.com/yalexx/site/pull/12",
        base: "beta",
        round: 1,
        maxRounds: 3,
        state: "polling",
        checks: [
          { name: "tests", state: "pass", url: null },
          { name: "build", state: "fail", url: null },
        ],
        unresolvedThreads: 2,
        reviewDecision: "CHANGES_REQUESTED",
        lastPolledAt: started + 1000,
        roundStartedAt: started,
        detail: null,
        fixRunId: null,
        ...over,
      },
    });

    async function openReviewedRun(run: unknown) {
      stubFetch({ enabled: true, readiness: READY }, [run], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      await screen.findByTestId("coding-agent-run-page");
    }

    it("says which round it is on, what the checks say and how much is unanswered", async () => {
      await openReviewedRun(reviewing());
      const card = screen.getByTestId("coding-agent-review");
      expect(card).toHaveAttribute("data-state", "polling");
      expect(within(card).getByTestId("coding-agent-review-round").textContent).toBe(t("codingAgent.reviewRound", { round: 1, max: 3 }));
      expect(within(card).getByTestId("coding-agent-review-checks").textContent).toContain("1 passed, 1 failed, 0 pending");
      expect(within(card).getByTestId("coding-agent-review-threads").textContent).toContain("2 unresolved comments");
      expect(within(card).getByTestId("coding-agent-review-changes")).toBeInTheDocument();
      // …and the chip counts the rounds rather than the checks while the loop
      // owns the pull request.
      expect(screen.getByTestId(`coding-agent-pr-${RUN.id}`).textContent).toContain("Look 1 of 3");
      // No cap card on a change the cap never stopped (TASK-3448).
      expect(screen.queryByTestId("coding-agent-fix-cap")).toBeNull();
    });

    it("says plainly that three rounds did not clear it, rather than only 'needs you'", async () => {
      const detail = "3 review rounds did not clear it. Still open: 1 failing check (build). The pull request is waiting for you.";
      await openReviewedRun({
        ...reviewing({ state: "needs_owner", round: 3, detail }),
        pr: { ...reviewing().pr, phase: "blocked", detail, endedAt: started + 5000 },
      });
      const card = screen.getByTestId("coding-agent-review");
      expect(card).toHaveAttribute("data-state", "needs_owner");
      expect(within(card).getByTestId("coding-agent-review-detail").textContent).toBe(detail);
      expect(card.textContent).toContain(translations.en["codingAgent.reviewState.needsOwner"]);
    });

    it("shows where the fix-round cap stopped the change: the count, the reason and the three choices (TASK-3448)", async () => {
      const detail = "2 review rounds did not clear it — still open: 1 failing check. Your call: one more round, accept it as it is, or stop.";
      await openReviewedRun({
        ...reviewing({ state: "needs_owner", round: 2, maxRounds: 2, detail }),
        pr: { ...reviewing().pr, phase: "blocked", detail, endedAt: started + 5000 },
        fixRounds: {
          used: 2, max: 2, bySource: { review_loop: 2 },
          stop: { source: "review_loop", rounds: 2, max: 2, openPoint: "Still open: 1 failing check.", taskId: null, at: started + 5000 },
        },
      });
      const card = screen.getByTestId("coding-agent-fix-cap");
      expect(card).toHaveAttribute("data-source", "review_loop");
      expect(card.textContent).toContain(translations.en["codingAgent.fixCap.title"]);
      expect(within(card).getByTestId("coding-agent-fix-cap-count").textContent).toBe("2 of 2 tries used");
      expect(within(card).getByTestId("coding-agent-fix-cap-reason").textContent).toBe(translations.en["codingAgent.fixCap.source.reviewLoop"]);
      expect(within(card).getByTestId("coding-agent-fix-cap-choices").textContent).toBe(translations.en["codingAgent.fixCap.choices"]);
      // The loop's own card still carries the sentence the assistant relays.
      expect(within(screen.getByTestId("coding-agent-review")).getByTestId("coding-agent-review-detail").textContent).toBe(detail);
    });

    it("shows a stop a finish step caused on a run with no review loop (TASK-3448)", async () => {
      await openReviewedRun({
        ...RUN,
        fixRounds: {
          used: 1, max: 1, bySource: { finish_step: 1 },
          stop: { source: "finish_step", rounds: 1, max: 1, openPoint: "The build step failed.", taskId: null, at: started + 5000 },
        },
      });
      const card = screen.getByTestId("coding-agent-fix-cap");
      expect(within(card).getByTestId("coding-agent-fix-cap-count").textContent).toBe("1 of 1 tries used");
      expect(within(card).getByTestId("coding-agent-fix-cap-reason").textContent).toBe(translations.en["codingAgent.fixCap.source.finishStep"]);
    });

    it("shows a run in its finish steps as finishing, each step's result — not judged too — and the advisory verdict (TASK-3760)", async () => {
      await openReviewedRun({
        ...RUN,
        status: "finishing",
        completedAt: started + 5000,
        finishSteps: {
          verdict: "failed",
          checkedAt: started + 5000,
          steps: [
            { id: "node-lint", name: "Lint", command: "node_modules/.bin/eslint './a.ts'", result: "pass", reason: "checked the 1 changed file only; problems elsewhere are pre-existing, not in changed files", durationMs: 900, output: "" },
            { id: "node-test", name: "Tests", command: "npm test", result: "fail", reason: "it exited 1", durationMs: 1200, output: "FAIL a.test.ts" },
            { id: "node-build", name: "Build", command: "npm run build", result: "not_judged", reason: "not run yet", durationMs: 0, output: "" },
          ],
        },
      });
      expect(screen.getByTestId("coding-agent-run-status").textContent).toContain(translations.en["codingAgent.statusFinishing"]);
      const card = screen.getByTestId("coding-run-finish-steps");
      expect(card).toHaveAttribute("data-state", "failed");
      expect(within(card).getByTestId("coding-run-finish-steps-verdict").textContent).toBe(translations.en["codingAgent.finishStepsVerdictFailed"]);
      expect(within(card).getByTestId("coding-run-finish-step-node-build")).toHaveAttribute("data-result", "not_judged");
      expect(within(card).getByTestId("coding-run-finish-step-node-build").textContent).toContain(translations.en["codingAgent.finishStepResultNotJudged"]);
      expect(within(card).getByTestId("coding-run-finish-step-node-lint").textContent).toContain("pre-existing, not in changed files");
    });

    const lintStep = { id: "node-lint", name: "Lint", command: "npm run lint", durationMs: 0, output: "" };

    it("never heads a round with no pass and no failure as passed: it reads not judged (TASK-3760)", async () => {
      await openReviewedRun({
        ...RUN,
        finishSteps: { verdict: "passed", checkedAt: started + 5000, steps: [{ ...lintStep, result: "not_judged", reason: "npm is not installed on this box" }] },
      });
      const card = screen.getByTestId("coding-run-finish-steps");
      expect(card).toHaveAttribute("data-state", "not_judged");
      expect(within(card).getByTestId("coding-run-finish-steps-verdict").textContent).toBe(translations.en["codingAgent.finishStepResultNotJudged"]);
    });

    it("heads a round still running with no verdict at all (TASK-3760)", async () => {
      const step = lintStep;
      await openReviewedRun({
        ...RUN,
        status: "finishing",
        finishSteps: { verdict: "passed", checkedAt: started + 5000, steps: [{ ...step, result: "pass", reason: null }, { ...step, id: "node-test", result: "not_judged", reason: "not run yet" }] },
      });
      const running = screen.getByTestId("coding-run-finish-steps");
      expect(running).toHaveAttribute("data-state", "running");
      expect(within(running).queryByTestId("coding-run-finish-steps-verdict")).toBeNull();
    });

    it("shows a pull request the loop cleared as green and ready, not as a problem", async () => {
      const detail = "Everything is green and nothing is unresolved. Merge it when you are ready.";
      await openReviewedRun({
        ...reviewing({ state: "clean", detail, checks: [{ name: "tests", state: "pass", url: null }], unresolvedThreads: 0, reviewDecision: null }),
        pr: { ...reviewing().pr, phase: "blocked", detail, endedAt: started + 5000 },
      });
      const chip = screen.getByTestId(`coding-agent-pr-${RUN.id}`);
      expect(chip.textContent).toContain(translations.en["codingAgent.prClean"]);
      // Green, not the amber every other "blocked" pull request wears.
      expect(chip.querySelector(".k-tag")).toHaveAttribute("data-tone", "good");
    });

    it("points at the round that is working, and names the run a round belongs to", async () => {
      const fix = {
        ...RUN,
        id: "run-fix00001",
        reviewLoopOf: RUN.id,
        task: "Your pull request #12 is open and it is not ready to merge.",
        pr: null,
        review: null,
      };
      stubFetch(
        { enabled: true, readiness: READY },
        [fix, { ...reviewing({ state: "working", fixRunId: "run-fix00001" }) }],
        { projects: [SITE_PROJECT] },
      );
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      await screen.findByTestId("coding-agent-run-page");
      // From the origin's card to the round that is fixing it…
      fireEvent.click(screen.getByTestId("coding-agent-review-fix-run"));
      expect(await screen.findByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", "run-fix00001");
      // …and the round says whose pull request it is answering.
      expect(screen.getByTestId("coding-agent-run-title")).toHaveTextContent(t("codingAgent.app.answering", { task: RUN.task }));
      fireEvent.click(screen.getByTestId("coding-agent-review-loop-of"));
      expect(await screen.findByTestId("coding-agent-run-page")).toHaveAttribute("data-run-id", RUN.id);
    });

    it("draws no review card at all for a run that never had a loop", async () => {
      await openReviewedRun({ ...RUN, pr: null, review: null });
      expect(screen.queryByTestId("coding-agent-review")).toBeNull();
    });
  });

  it("navigates to the app on the standalone page, where nothing listens for the open-app event", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, pathname: "/app/coding", assign });
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [SITE_PROJECT] });
    const opened: string[] = [];
    const onApp = (e: Event) => opened.push((e as CustomEvent<{ appId: string }>).detail.appId);
    window.addEventListener("clawbox:open-app", onApp);
    try {
      render(<CodingAgentApp />);
      await openProject("site");
      fireEvent.click(await screen.findByTestId("coding-agent-project-open"));
      expect(assign).toHaveBeenCalledWith("/app/installed-site");
      expect(opened).toEqual([]);
    } finally {
      window.removeEventListener("clawbox:open-app", onApp);
    }
  });

  it("still opens a desktop window when there IS a desktop", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [SITE_PROJECT] });
    const opened: string[] = [];
    const onApp = (e: Event) => opened.push((e as CustomEvent<{ appId: string }>).detail.appId);
    window.addEventListener("clawbox:open-app", onApp);
    try {
      render(<CodingAgentApp />);
      await openProject("site");
      fireEvent.click(await screen.findByTestId("coding-agent-project-open"));
      expect(opened).toEqual(["installed-site"]);
    } finally {
      window.removeEventListener("clawbox:open-app", onApp);
    }
  });

  it("lets a figure wrap rather than clipping the model name and the thinking hint", async () => {
    const rich = { ...RUN, modelsUsed: ["deepseek-v4-flash[1m]"], tokensUsed: 120_000, thinkingTokens: 28_854 };
    stubFetch({ enabled: true, readiness: READY }, [rich], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    const figures = await screen.findByTestId("coding-agent-run-figures");
    // Nothing in the grid is cut with an ellipsis any more…
    expect(figures.querySelectorAll(".truncate")).toHaveLength(0);
    const details = screen.getByTestId("coding-agent-run-more");
    expect(details.querySelectorAll(".truncate")).toHaveLength(0);
    const model = within(details).getByText("deepseek-v4-flash[1m]");
    expect(model).toHaveTextContent("deepseek-v4-flash[1m]");
    // …and what it thought is a line of its own, whole, needing no hover.
    expect(within(details).getByText(t("codingAgent.thinking", { n: 28_854 }))).toBeInTheDocument();
  });

  it("names the run's own model first and a helper's as a helper's", async () => {
    const run = { ...RUN, model: "claude-opus-5-6", requestedModel: "claude-opus-5-6", modelsUsed: ["claude-haiku-5-5", "claude-opus-5-6"], subagentsTotal: 1 };
    stubFetch({ enabled: true, readiness: READY }, [run], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    fireEvent.click(await screen.findByTestId("coding-agent-details-run-k3x9q2ab"));
    const models = await screen.findByTestId("coding-agent-stat-models");
    expect(models.querySelector(".k-mono")).toHaveTextContent(/^claude-opus-5-6$/);
    expect(within(models).getByTestId("coding-agent-stat-other-models")).toHaveTextContent(`${t("codingAgent.statHelpers")}: claude-haiku-5-5`);
  });

  it("does not tick a run that did not finish", async () => {
    const helper = { type: "explorer", description: "read the folder", startedAt: started, endedAt: started + 4_000, refused: false };
    const failed = { ...RUN, status: "failed", error: "Could not start claude-ds: spawn /usr/bin/setpriv ENOENT", subagents: [helper], subagentsTotal: 1 };
    stubFetch({ enabled: true, readiness: READY }, [failed], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    await screen.findByTestId("coding-agent-run-page");
    const main = within(await screen.findByTestId("coding-agent-run-diagram")).getAllByTestId("coding-agent-node")[0];
    expect(main).toHaveAttribute("data-role", "run");
    expect(main).toHaveAttribute("data-state", "failed");
  });

  it("ticks one that did", async () => {
    const helper = { type: "explorer", description: "read the folder", startedAt: started, endedAt: started + 4_000, refused: false };
    stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, subagents: [helper], subagentsTotal: 1 }], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-k3x9q2ab");
    await screen.findByTestId("coding-agent-run-page");
    const main = within(await screen.findByTestId("coding-agent-run-diagram")).getAllByTestId("coding-agent-node")[0];
    expect(main).toHaveAttribute("data-role", "run");
    expect(main).toHaveAttribute("data-state", "done");
  });

  /**
   * A run is done when the deliverable exists.
   *
   * The card is the only thing on the page that says WHAT a run that gave up
   * was missing — its status chip says "Gave up" and its error repeats the
   * reason, but neither names the bar. And the Resume button has to be there:
   * a `gave_up` run's session is intact, so carrying on in it is the one thing
   * that helps, and without the button the only way on was a fresh run that
   * would start the task over.
   */
  describe("the deliverable", () => {
    const HELD_TO_FILES = {
      ...RUN,
      id: "run-deliv001",
      deliverable: { kind: "paths", paths: ["app.js", "index.html"] },
    };

    async function openRun(id: string) {
      render(<CodingAgentApp />);
      await openRuns();
      await openRow(`${id}`);
      return screen.findByTestId("coding-agent-run-page");
    }

    it("says what the run had to leave behind, and that it is there", async () => {
      const met = {
        ...HELD_TO_FILES,
        deliverableCheck: { ok: true, missing: null, checkedAt: Date.now() },
        attempts: [{ startedAt: 1, endedAt: 2, reason: null }],
      };
      stubFetch({ enabled: true, readiness: READY }, [met], { projects: [SITE_PROJECT] });
      const page = await openRun(met.id);
      const card = within(page).getByTestId("coding-agent-deliverable");
      expect(card).toHaveAttribute("data-state", "met");
      expect(within(card).getByTestId("coding-agent-deliverable-what"))
        .toHaveTextContent("app.js, index.html");
      expect(within(card).getByTestId("coding-agent-deliverable-verdict"))
        .toHaveTextContent(translations.en["codingAgent.deliverableMet"]);
    });

    it("names what is MISSING on a run that gave up, and offers Resume", async () => {
      const gaveUp = {
        ...HELD_TO_FILES,
        id: "run-deliv002",
        status: "gave_up",
        resumable: true,
        deliverableCheck: { ok: false, missing: "app.js was not created.", checkedAt: Date.now() },
        attempts: [
          { startedAt: 1, endedAt: 2, reason: "app.js was not created." },
          { startedAt: 3, endedAt: 4, reason: "app.js was not created." },
          { startedAt: 5, endedAt: 6, reason: "app.js was not created." },
        ],
        error: "app.js was not created. After 3 attempts the deliverable is still not there, so this is not finished. Resume it to carry on in the same session.",
      };
      stubFetch({ enabled: true, readiness: READY }, [gaveUp], { projects: [SITE_PROJECT] });
      const page = await openRun(gaveUp.id);

      const card = within(page).getByTestId("coding-agent-deliverable");
      expect(card).toHaveAttribute("data-state", "missing");
      expect(within(card).getByTestId("coding-agent-deliverable-verdict"))
        .toHaveTextContent("app.js was not created.");
      // No "n of max attempts" line: the box has no attempt budget since SCA A2,
      // and the gave-up reason already says how many goes it took.
      expect(within(card).queryByTestId("coding-agent-deliverable-attempts")).toBeNull();
      // Its own word, not "Did not finish" (which reads as a broken box) and not
      // "Stopped" (which is the owner's own gesture).
      expect(within(page).getByTestId("coding-agent-run-status"))
        .toHaveTextContent(translations.en["codingAgent.statusGaveUp"]);
      // The one thing that helps.
      expect(within(page).getByTestId(`coding-agent-resume-${gaveUp.id}`)).toBeInTheDocument();
      // And NOT Stop: the run is already settled, so `stopRun` returns it
      // unchanged — a control that does nothing, beside the one that works.
      expect(within(page).queryByTestId(`coding-agent-stop-${gaveUp.id}`)).toBeNull();
    });

    it("resumes it in place when that button is pressed", async () => {
      const gaveUp = {
        ...HELD_TO_FILES,
        id: "run-deliv003",
        status: "gave_up",
        resumable: true,
        deliverableCheck: { ok: false, missing: "app.js was not created.", checkedAt: Date.now() },
        attempts: [{ startedAt: 1, endedAt: 2, reason: "app.js was not created." }],
      };
      stubFetch({ enabled: true, readiness: READY }, [gaveUp], { projects: [SITE_PROJECT] });
      const real = globalThis.fetch as typeof fetch;
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (input.toString() === "/setup-api/coding-agent/resume") {
          posts.push({ url: "/setup-api/coding-agent/resume", body: JSON.parse(String(init?.body)) });
          return json({ run: { ...gaveUp, status: "running", completedAt: null } });
        }
        return real(input, init);
      }));
      const page = await openRun(gaveUp.id);
      fireEvent.click(within(page).getByTestId(`coding-agent-resume-${gaveUp.id}`));
      await waitFor(() => {
        expect(posts.some((p) => p.url === "/setup-api/coding-agent/resume")).toBe(true);
      });
      expect(posts.find((p) => p.url === "/setup-api/coding-agent/resume")?.body)
        .toMatchObject({ runId: gaveUp.id });
    });

    it("says it has not been checked rather than claiming a verdict it does not have", async () => {
      // A live run, or one from a server that predates the check: the bar is a
      // fact about the run from the moment it starts, the verdict is not.
      const live = { ...HELD_TO_FILES, id: "run-deliv004", status: "running", completedAt: null, deliverableCheck: null, attempts: [{ startedAt: 1, endedAt: null, reason: null }] };
      stubFetch({ enabled: true, readiness: READY }, [live], { projects: [SITE_PROJECT] });
      const page = await openRun(live.id);
      const card = within(page).getByTestId("coding-agent-deliverable");
      expect(card).toHaveAttribute("data-state", "pending");
      expect(within(card).getByTestId("coding-agent-deliverable-verdict"))
        .toHaveTextContent(translations.en["codingAgent.deliverablePending"]);
    });

    it("draws no card at all for a run nobody held to anything", async () => {
      // Which is most runs. A card saying "nothing was required" would be noise
      // on every page.
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
      const page = await openRun(RUN.id);
      expect(within(page).queryByTestId("coding-agent-deliverable")).toBeNull();
    });

    it("names a pull request and a command in the owner's words, not the wire's", async () => {
      const byPr = { ...RUN, id: "run-deliv005", deliverable: { kind: "pr" } };
      stubFetch({ enabled: true, readiness: READY }, [byPr], { projects: [SITE_PROJECT] });
      const page = await openRun(byPr.id);
      expect(within(page).getByTestId("coding-agent-deliverable-what"))
        .toHaveTextContent(translations.en["codingAgent.deliverablePr"]);
    });
  });

  /**
   * The checks that define done (src/lib/coding-acceptance.ts): each one with
   * its evidence kind and the checker's result and evidence, beside the
   * deliverable; the owner edits the list through the acceptance route while
   * the checker has not looked yet; a run without a record looks as before.
   */
  describe("the acceptance checks", () => {
    const LIST = {
      minFiles: 3,
      given: false,
      checks: [
        { id: "c1", text: "npm test passes", evidence: "test", origin: "agent" },
        { id: "c2", text: "The home page shows the dark mode toggle", evidence: "screenshot", origin: "agent" },
        { id: "c3", text: "curl /health answers ok", evidence: "command", origin: "agent" },
      ],
      state: "ready",
      results: [] as { id: string; result: string; evidence: string; checkedAt: number }[],
      rounds: 0,
      fixRounds: 0,
      checkerRunId: null as string | null,
      checkedAt: null as number | null,
      note: null as string | null,
      chain: null,
      checkout: null,
    };

    async function openRun(id: string) {
      render(<CodingAgentApp />);
      await openRuns();
      await openRow(`${id}`);
      return screen.findByTestId("coding-agent-run-page");
    }

    it("draws nothing for a run without a list, so its page is what it was", async () => {
      stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, acceptance: null }], { projects: [SITE_PROJECT] });
      const page = await openRun(RUN.id);
      expect(within(page).queryByTestId("coding-agent-acceptance")).toBeNull();
    });

    describe("accepting it as it is (TASK-4087)", () => {
      const results = [{ id: "c1", result: "pass", evidence: "ok", checkedAt: 1 }, { id: "c2", result: "fail", evidence: "No toggle", checkedAt: 1 }];
      const failed = { ...RUN, id: "run-accept01", status: "gave_up", resumable: true, error: "Acceptance checks still failing.", acceptance: { ...LIST, state: "failed", rounds: 2, fixRounds: 1, checkedAt: 1, results } };

      it("is one button beside Resume, asks for a reason that may stay empty, and posts it", async () => {
        stubFetch({ enabled: true, readiness: READY }, [failed], { projects: [SITE_PROJECT] });
        const real = globalThis.fetch as typeof fetch;
        const sent: unknown[] = [];
        vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
          if (input.toString() !== "/setup-api/coding-agent/acceptance") return real(input, init);
          sent.push(JSON.parse(String(init?.body)));
          return json({ ok: true, run: failed });
        }));
        const page = await openRun(failed.id);
        expect(within(page).getByTestId(`coding-agent-resume-${failed.id}`)).toBeInTheDocument();
        fireEvent.click(within(page).getByTestId(`coding-agent-accept-${failed.id}`));
        let dialog = screen.getByTestId("coding-agent-accept-dialog");
        expect(dialog).toHaveTextContent(t("codingAgent.acceptAbout"));
        fireEvent.click(within(dialog).getByTestId("coding-agent-accept-confirm"));
        await waitFor(() => expect(screen.queryByTestId("coding-agent-accept-dialog")).toBeNull());
        fireEvent.click(within(page).getByTestId(`coding-agent-accept-${failed.id}`));
        dialog = screen.getByTestId("coding-agent-accept-dialog");
        fireEvent.change(within(dialog).getByTestId("coding-agent-accept-reason"), { target: { value: "The toggle is in the menu" } });
        fireEvent.click(within(dialog).getByTestId("coding-agent-accept-confirm"));
        await waitFor(() => expect(sent).toEqual([{ runId: failed.id, accept: true }, { runId: failed.id, accept: true, reason: "The toggle is in the menu" }]));
      });

      it("is not offered for a run that gave up on something else, or is not over", async () => {
        stubFetch({ enabled: true, readiness: READY }, [{ ...failed, acceptance: null }], { projects: [SITE_PROJECT] });
        const page = await openRun(failed.id);
        expect(within(page).getByTestId(`coding-agent-resume-${failed.id}`)).toBeInTheDocument();
        expect(within(page).queryByTestId(`coding-agent-accept-${failed.id}`)).toBeNull();
      });

      it.each([["owner", "codingAgent.acceptedByYou"], ["assistant", "codingAgent.acceptedByAssistant"]] as const)("reads Finished, accepted by the %s, with the reason and the failed check still on the page", async (by, key) => {
        const taken = { ...failed, status: "completed", error: null, resumable: false, acceptance: { ...failed.acceptance, state: "accepted", accepted: { by, reason: "The toggle is in the menu", at: Date.now() - 120_000 } } };
        stubFetch({ enabled: true, readiness: READY }, [taken], { projects: [SITE_PROJECT] });
        const page = await openRun(taken.id);
        const status = within(page).getByTestId("coding-agent-run-status");
        expect(status).toHaveTextContent(t("codingAgent.statusCompleted"));
        expect(status).toHaveTextContent(t(key));
        const card = within(page).getByTestId("coding-agent-acceptance");
        expect(within(card).getByTestId("coding-agent-acceptance-accepted")).toHaveTextContent("The toggle is in the menu");
        expect(within(card).getByTestId("coding-agent-acceptance-accepted")).toHaveTextContent(/2 ?m/);
        expect(within(card).getByTestId("coding-agent-acceptance-check-c2")).toHaveTextContent(t("codingAgent.acceptanceResultFail"));
        expect(within(card).getByTestId("coding-agent-acceptance-found-c2")).toHaveTextContent("No toggle");
        expect(within(page).queryByTestId(`coding-agent-resume-${taken.id}`)).toBeNull();
        expect(within(page).queryByTestId(`coding-agent-accept-${taken.id}`)).toBeNull();
      });
    });

    it("shows each check's evidence kind, result and the checker's evidence, a screenshot it filed, the fix round and the checker", async () => {
      const at = Date.now();
      const failed = {
        ...RUN,
        id: "run-acc00001",
        status: "gave_up",
        resumable: true,
        deliverable: { kind: "paths", paths: ["app.js"] },
        deliverableCheck: { ok: true, missing: null, checkedAt: at },
        acceptance: {
          ...LIST,
          state: "failed",
          rounds: 2,
          fixRounds: 1,
          checkerRunId: "run-checker2",
          checkedAt: at,
          results: [
            { id: "c1", result: "pass", evidence: "npm test: 12 passed", checkedAt: at },
            { id: "c2", result: "fail", evidence: "No toggle on the page; saved home.png", checkedAt: at },
            { id: "c3", result: "unverified", evidence: "Nothing listens on the port", checkedAt: at },
            { id: "deliverable", result: "pass", evidence: "app.js is there", checkedAt: at },
          ],
        },
      };
      const checker = {
        ...RUN, id: "run-checker2", acceptanceOf: "run-acc00001", task: "Acceptance check of run-acc00001. Check each of these",
        artifacts: [{ name: "home.png", bytes: 2048, kind: "image" }],
      };
      stubFetch({ enabled: true, readiness: READY }, [checker, failed], { projects: [SITE_PROJECT] });
      const page = await openRun(failed.id);
      const card = within(page).getByTestId("coding-agent-acceptance");
      expect(card).toHaveAttribute("data-state", "failed");
      expect(within(card).getByTestId("coding-agent-acceptance-state")).toHaveTextContent(t("codingAgent.acceptanceStateFailed"));
      const c1 = within(card).getByTestId("coding-agent-acceptance-check-c1");
      expect(c1).toHaveAttribute("data-result", "pass");
      expect(c1).toHaveTextContent("npm test passes");
      expect(within(c1).getByTestId("coding-agent-acceptance-evidence-c1")).toHaveTextContent(t("codingAgent.acceptanceEvidenceTest"));
      expect(c1).toHaveTextContent(t("codingAgent.acceptanceResultPass"));
      expect(within(c1).getByTestId("coding-agent-acceptance-found-c1")).toHaveTextContent(t("codingAgent.acceptanceCheckerSaid", { evidence: "npm test: 12 passed" }));
      const c2 = within(card).getByTestId("coding-agent-acceptance-check-c2");
      expect(c2).toHaveAttribute("data-result", "fail");
      expect(within(c2).getByTestId("coding-agent-acceptance-evidence-c2")).toHaveTextContent(t("codingAgent.acceptanceEvidenceScreenshot"));
      // The screenshot the evidence names, from the checker's own evidence folder.
      expect(within(c2).getByTestId("coding-agent-acceptance-shot-c2"))
        .toHaveAttribute("href", "/setup-api/coding-agent/artifacts?runId=run-checker2&file=home.png");
      const c3 = within(card).getByTestId("coding-agent-acceptance-check-c3");
      expect(c3).toHaveAttribute("data-result", "unverified");
      expect(c3).toHaveTextContent(t("codingAgent.acceptanceResultUnverified"));
      // No picture named, no link.
      expect(within(c3).queryByTestId("coding-agent-acceptance-shot-c3")).toBeNull();
      // The deliverable, judged by the box, is one of the rows.
      expect(within(card).getByTestId("coding-agent-acceptance-check-deliverable")).toHaveTextContent(t("codingAgent.acceptanceDeliverable"));
      expect(within(card).getByTestId("coding-agent-acceptance-fix-rounds")).toHaveTextContent(t("codingAgent.acceptanceFixRounds", { n: 1 }));
      const chip = within(card).getByTestId("coding-agent-acceptance-checker");
      expect(chip).toHaveTextContent(t("codingAgent.acceptanceCheckedBy", { id: "run-checker2" }));
      expect(chip.tagName).toBe("BUTTON");
      // A settled run's list is not the owner's to edit any more.
      expect(within(card).queryByTestId("coding-agent-acceptance-edit")).toBeNull();
    });

    it("links a screenshot its checker filed when both runs came in through Show older", async () => {
      const at = RUN.startedAt - 120_000;
      const builder = {
        ...RUN, id: "run-acc0000c", status: "gave_up", resumable: true, startedAt: at,
        acceptance: {
          ...LIST, state: "failed", rounds: 1, checkerRunId: "run-checker4", checkedAt: at,
          results: [
            { id: "c1", result: "pass", evidence: "npm test: 12 passed", checkedAt: at },
            { id: "c2", result: "fail", evidence: "No toggle on the page; saved home.png", checkedAt: at },
            { id: "c3", result: "pass", evidence: "ok", checkedAt: at },
          ],
        },
      };
      const checker = {
        ...RUN, id: "run-checker4", acceptanceOf: "run-acc0000c", startedAt: at + 1_000, task: "Acceptance check of run-acc0000c. Check each of these",
        artifacts: [{ name: "home.png", bytes: 2048, kind: "image" }],
      };
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT], older: [checker, builder] });
      render(<CodingAgentApp />);
      await openRuns();
      fireEvent.click(screen.getByTestId("coding-agent-show-older"));
      await openRow(`${builder.id}`);
      const page = await screen.findByTestId("coding-agent-run-page");
      const c2 = within(within(page).getByTestId("coding-agent-acceptance")).getByTestId("coding-agent-acceptance-check-c2");
      expect(within(c2).getByTestId("coding-agent-acceptance-shot-c2")).toHaveAttribute("href", expect.stringContaining("run-checker4"));
    });

    it("says it in one quiet line when every check passed, like a met deliverable", async () => {
      const at = Date.now();
      const passed = {
        ...RUN,
        id: "run-acc00002",
        acceptance: {
          ...LIST, state: "passed", rounds: 1, checkerRunId: "run-checker3", checkedAt: at,
          results: LIST.checks.map((c) => ({ id: c.id, result: "pass", evidence: "ok", checkedAt: at })),
        },
      };
      stubFetch({ enabled: true, readiness: READY }, [passed], { projects: [SITE_PROJECT] });
      const page = await openRun(passed.id);
      const line = within(page).getByTestId("coding-agent-acceptance");
      expect(line.tagName).toBe("P");
      expect(line).toHaveAttribute("data-state", "passed");
      expect(within(line).getByTestId("coding-agent-acceptance-verdict")).toHaveTextContent(t("codingAgent.acceptanceAllPassed", { n: 3 }));
      expect(within(line).queryByTestId("coding-agent-acceptance-checks")).toBeNull();
    });

    it("says why a drafted list was not checked: the run was below the owner's size", async () => {
      const small = { ...RUN, id: "run-acc00003", filesTouched: ["index.html"], acceptance: { ...LIST } };
      stubFetch({ enabled: true, readiness: READY }, [small], { projects: [SITE_PROJECT] });
      const page = await openRun(small.id);
      const card = within(page).getByTestId("coding-agent-acceptance");
      expect(within(card).getByTestId("coding-agent-acceptance-state")).toHaveTextContent(t("codingAgent.acceptanceStateUnchecked"));
      expect(within(card).getByTestId("coding-agent-acceptance-why")).toHaveTextContent(t("codingAgent.acceptanceBelowSize", { files: 1, min: 3 }));
      expect(within(card).getByTestId("coding-agent-acceptance-check-c1")).toHaveAttribute("data-result", "pending");
    });

    it("says why a list was not checked in the record's own words", async () => {
      const stopped = {
        ...RUN, id: "run-acc00004", status: "stopped",
        acceptance: { ...LIST, given: true, state: "unchecked", note: "the run was stopped first" },
      };
      stubFetch({ enabled: true, readiness: READY }, [stopped], { projects: [SITE_PROJECT] });
      const page = await openRun(stopped.id);
      const card = within(page).getByTestId("coding-agent-acceptance");
      expect(card).toHaveAttribute("data-state", "unchecked");
      expect(within(card).getByTestId("coding-agent-acceptance-why")).toHaveTextContent(t("codingAgent.acceptanceNotChecked", { reason: "the run was stopped first" }));
    });

    it("says NOT CHECKED, never passed, on a completed run whose list was refused twice (TASK-3513)", async () => {
      const refused = {
        ...RUN, id: "run-acc00005", filesTouched: ["a.js", "b.js", "c.js"],
        acceptance: { ...LIST, checks: [], state: "unchecked", drafts: 2, note: "its acceptance checks were refused again: Each acceptance check is one line of at most 300 characters" },
      };
      stubFetch({ enabled: true, readiness: READY }, [refused], { projects: [SITE_PROJECT] });
      const page = await openRun(refused.id);
      const card = within(page).getByTestId("coding-agent-acceptance");
      expect(card).toHaveAttribute("data-state", "unchecked");
      expect(within(card).getByTestId("coding-agent-acceptance-state")).toHaveTextContent(t("codingAgent.acceptanceStateUnchecked"));
      expect(within(card).getByTestId("coding-agent-acceptance-why")).toHaveTextContent("refused again");
      expect(card).not.toHaveTextContent(t("codingAgent.acceptanceStatePassed"));
      expect(within(card).queryByTestId("coding-agent-acceptance-verdict")).toBeNull();
    });

    it("flags a change outside the checks on a passed run instead of the one quiet line (TASK-3515)", async () => {
      const at = Date.now();
      const flagged = {
        ...RUN, id: "run-acc00006",
        acceptance: {
          ...LIST, state: "passed", rounds: 1, checkerRunId: "run-checker6", checkedAt: at,
          results: LIST.checks.map((c) => ({ id: c.id, result: "pass", evidence: "ok", checkedAt: at })),
          outside: [{ file: "src/retry.ts", change: "adds a retry loop the review pass wrote" }],
        },
      };
      stubFetch({ enabled: true, readiness: READY }, [flagged], { projects: [SITE_PROJECT] });
      const page = await openRun(flagged.id);
      const card = within(page).getByTestId("coding-agent-acceptance");
      expect(card.tagName).toBe("DIV");
      expect(within(card).queryByTestId("coding-agent-acceptance-verdict")).toBeNull();
      const outside = within(card).getByTestId("coding-agent-acceptance-outside");
      expect(outside).toHaveTextContent(t("codingAgent.acceptanceOutside"));
      expect(within(outside).getByTestId("coding-agent-acceptance-outside-0")).toHaveTextContent("src/retry.ts — adds a retry loop the review pass wrote");
    });

    it("opens a fresh editor for each run: one run's unsaved edit never carries over to another run's list", async () => {
      const a = { ...RUN, id: "run-acc0000a", status: "running", completedAt: null, acceptance: { ...LIST } };
      const b = {
        ...RUN, id: "run-acc0000b", status: "running", completedAt: null,
        acceptance: { ...LIST, checks: [{ id: "c1", text: "the CLI prints its version", evidence: "command", origin: "agent" }] },
      };
      stubFetch({ enabled: true, readiness: READY }, [a, b], { projects: [SITE_PROJECT] });
      const page = await openRun(a.id);
      fireEvent.click(within(within(page).getByTestId("coding-agent-acceptance")).getByTestId("coding-agent-acceptance-edit"));
      fireEvent.change(within(page).getByRole("textbox", { name: t("codingAgent.acceptanceCheckLabel", { n: 1 }) }), { target: { value: "an edit made on run A" } });
      act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: b.id } })); });
      await waitFor(() => expect(screen.getByTestId("coding-agent-run-page")).toHaveTextContent("run-acc0000b"));
      const card = within(screen.getByTestId("coding-agent-run-page")).getByTestId("coding-agent-acceptance");
      expect(within(card).queryByTestId("coding-agent-acceptance-editor")).toBeNull();
      expect(card).toHaveTextContent("the CLI prints its version");
      expect(card).not.toHaveTextContent("an edit made on run A");
    });

    it("lets the owner edit the list of a running run its checker has not looked at, saved through the acceptance route", async () => {
      let live = {
        ...RUN, id: "run-acc00005", status: "running", completedAt: null,
        acceptance: { ...LIST },
      };
      stubFetch({ enabled: true, readiness: READY }, [live], { projects: [SITE_PROJECT] });
      const real = globalThis.fetch as typeof fetch;
      const sent: unknown[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = input.toString();
        if (url === "/setup-api/coding-agent/acceptance" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { runId: string; checks: { text: string; evidence: string }[] };
          sent.push(body);
          if (body.checks.some((c) => c.text.includes("\u0007"))) {
            return json({ error: "Each acceptance check is one line of at most 300 characters.", kind: "invalid", code: "bad_text" }, 400);
          }
          live = { ...live, acceptance: { ...LIST, given: true, checks: body.checks.map((c, i) => ({ id: `c${i + 1}`, text: c.text, evidence: c.evidence, origin: "owner" })) } };
          return json({ ok: true, run: live });
        }
        if (url.startsWith("/setup-api/coding-agent/runs")) return json({ runs: [live] });
        return real(input, init);
      }));
      const page = await openRun(live.id);
      const card = within(page).getByTestId("coding-agent-acceptance");
      fireEvent.click(within(card).getByTestId("coding-agent-acceptance-edit"));
      const editor = within(card).getByTestId("coding-agent-acceptance-editor");
      expect((within(editor).getByRole("textbox", { name: t("codingAgent.acceptanceCheckLabel", { n: 1 }) }) as HTMLInputElement).value).toBe("npm test passes");
      // Edit one, remove one, add one with its own evidence kind.
      fireEvent.change(within(editor).getByRole("textbox", { name: t("codingAgent.acceptanceCheckLabel", { n: 1 }) }), { target: { value: "npm test passes with no skipped tests" } });
      fireEvent.click(within(editor).getByTestId("coding-agent-acceptance-edit-remove-2"));
      fireEvent.click(within(editor).getByTestId("coding-agent-acceptance-edit-add"));
      fireEvent.change(within(editor).getByRole("textbox", { name: t("codingAgent.acceptanceCheckLabel", { n: 3 }) }), { target: { value: "README.md names the toggle" } });
      fireEvent.change(within(editor).getByRole("combobox", { name: t("codingAgent.acceptanceEvidenceLabel", { n: 3 }) }), { target: { value: "file" } });
      fireEvent.click(within(editor).getByTestId("coding-agent-acceptance-edit-save"));
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toEqual({
        runId: "run-acc00005",
        checks: [
          { text: "npm test passes with no skipped tests", evidence: "test" },
          { text: "The home page shows the dark mode toggle", evidence: "screenshot" },
          { text: "README.md names the toggle", evidence: "file" },
        ],
      });
      // The list is re-read and drawn as the box now holds it.
      await waitFor(() => expect(within(screen.getByTestId("coding-agent-acceptance")).queryByTestId("coding-agent-acceptance-editor")).toBeNull());
      await waitFor(() => expect(screen.getByTestId("coding-agent-acceptance-check-c3")).toHaveTextContent("README.md names the toggle"));

      // A refusal is shown in the owner's words, by its code, and the editor stays open.
      fireEvent.click(screen.getByTestId("coding-agent-acceptance-edit"));
      fireEvent.change(screen.getByRole("textbox", { name: t("codingAgent.acceptanceCheckLabel", { n: 1 }) }), { target: { value: "bell \u0007 here" } });
      fireEvent.click(screen.getByTestId("coding-agent-acceptance-edit-save"));
      expect(await screen.findByTestId("coding-agent-acceptance-error")).toHaveTextContent(t("codingAgent.acceptanceRefusedBadText"));
      expect(screen.getByTestId("coding-agent-acceptance-editor")).toBeInTheDocument();
    });

    it("offers no editor once the checker is at work, and names the checker", async () => {
      const checking = {
        ...RUN, id: "run-acc00006", status: "running", completedAt: null,
        acceptance: { ...LIST, state: "checking", rounds: 1, checkerRunId: "run-checker6" },
      };
      stubFetch({ enabled: true, readiness: READY }, [checking], { projects: [SITE_PROJECT] });
      const page = await openRun(checking.id);
      const card = within(page).getByTestId("coding-agent-acceptance");
      expect(within(card).getByTestId("coding-agent-acceptance-state")).toHaveTextContent(t("codingAgent.acceptanceStateChecking"));
      expect(within(card).queryByTestId("coding-agent-acceptance-edit")).toBeNull();
      // Not on the box any more: plain text, not a button.
      expect(within(card).getByTestId("coding-agent-acceptance-checker").tagName).toBe("SPAN");
    });

    it("titles the checker's own run as its run's follow-up, the way a review pass is", async () => {
      const checked = { ...RUN, id: "run-acc00007" };
      const checker = { ...RUN, id: "run-checker7", acceptanceOf: "run-acc00007", task: "Acceptance check of run-acc00007. Check each of these against the finished work" };
      stubFetch({ enabled: true, readiness: READY }, [checker, checked], { projects: [SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openRuns();
      fireEvent.click(await screen.findByTestId("coding-agent-show-own"));
      expect(await screen.findByText(t("codingAgent.app.checking", { task: RUN.task }))).toBeInTheDocument();
      expect(screen.queryByText(/Check each of these/)).not.toBeInTheDocument();
      await openRow("run-checker7");
      const page = await screen.findByTestId("coding-agent-run-page");
      const chip = within(page).getByTestId("coding-agent-acceptance-of");
      expect(chip).toHaveTextContent(t("codingAgent.app.openAbout"));
      expect(chip.tagName).toBe("BUTTON");
    });
  });

  describe("removing a project folder", () => {
    /** A folder project of the owner's, which is the kind the list offers Delete on. */
    const SHOP = { ...PROJECT, folder: "shop", directory: "/home/clawbox/Projects/shop", name: "My Shop" };

    /** The project's gear opens the settings on it; Delete is at the end of them, under Advanced. */
    async function openDelete(folder: string) {
      await openProject(folder);
      fireEvent.click(screen.getByTestId("coding-agent-project-settings"));
      await screen.findByTestId("coding-agent-embedded-settings");
      await openAdvanced();
      await screen.findByTestId(`coding-agent-delete-${folder}`);
    }

    it("offers Delete in the project's own settings, not on its row — a row's job is to open it", async () => {
      stubFetch({ enabled: true, readiness: READY }, [], { projects: [SHOP, SITE_PROJECT] });
      render(<CodingAgentApp />);
      await toPage("projects");
      await screen.findByTestId("coding-agent-projects");
      for (const folder of ["shop", "site"]) {
        expect(screen.queryByTestId(`coding-agent-delete-${folder}`)).toBeNull();
        expect(screen.queryByTestId(`coding-agent-publish-${folder}`)).toBeNull();
      }
      await openDelete("shop");
      const button = screen.getByTestId("coding-agent-delete-shop");
      expect(button).toHaveTextContent(translations.en["codingAgent.delete.row"]);
      expect(screen.queryByTestId("coding-agent-delete-site")).toBeNull();
    });

    it("opens the dialog over the page, naming the folder and its size", async () => {
      stubFetch({ enabled: true, readiness: READY }, [], { projects: [SHOP] });
      render(<CodingAgentApp />);
      await openDelete("shop");
      fireEvent.click(screen.getByTestId("coding-agent-delete-shop"));

      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(t("codingAgent.delete.title", { name: "My Shop" }))).toBeInTheDocument();
      expect((await screen.findByTestId("coding-agent-delete-facts")).textContent)
        .toContain(t("codingAgent.delete.whatIsThere", { size: "2.0 KB", files: 7 }));
    });

    it("drops the row and says where the folder went", async () => {
      stubFetch({ enabled: true, readiness: READY }, [], { projects: [SHOP, SITE_PROJECT] });
      render(<CodingAgentApp />);
      await openDelete("shop");
      fireEvent.click(screen.getByTestId("coding-agent-delete-shop"));
      await screen.findByTestId("coding-agent-delete-facts");
      // Two taps, no typed name: the first arms and names the project.
      fireEvent.click(screen.getByTestId("coding-agent-delete-confirm"));
      expect(screen.getByTestId("coding-agent-delete-confirm")).toHaveTextContent(t("codingAgent.delete.really", { name: "My Shop" }));
      expect(posts.filter((p) => p.url === "/setup-api/coding-agent/projects/delete")).toEqual([]);
      fireEvent.click(screen.getByTestId("coding-agent-delete-confirm"));

      // The project's page behind the question is gone with it, and the list no longer has it.
      expect(await screen.findByTestId("coding-agent-delete-close")).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByTestId("coding-agent-project-page")).toBeNull());
      expect(screen.queryByTestId("coding-agent-project-shop")).toBeNull();
      expect(posts.filter((p) => p.url === "/setup-api/coding-agent/projects/delete"))
        .toEqual([{ url: "/setup-api/coding-agent/projects/delete", body: { folder: "shop", kind: "folder", confirm: "shop", force: false, purgeOldest: false } }]);
      // The other project is untouched.
      expect(screen.getByTestId("coding-agent-project-site")).toBeInTheDocument();

      // And the path stays on the list after the dialog closes — it is the undo.
      fireEvent.click(screen.getByTestId("coding-agent-delete-close"));
      const line = await screen.findByTestId("coding-agent-project-removed");
      expect(line.textContent).toContain("/home/clawbox/clawbox/data/deleted-projects/shop--20260913T120000Z");
      fireEvent.click(screen.getByTestId("coding-agent-project-removed-dismiss"));
      expect(screen.queryByTestId("coding-agent-project-removed")).toBeNull();
    });

    it("renders a run whose project is gone, and says that is why", async () => {
      // The record is kept when the folder goes, so its page still has to read.
      // RUN is filed against the code project `site`; with no such project in
      // the listing, the page says so rather than drawing a run that appears to
      // belong nowhere — which is also what a team worker looks like.
      //
      // Reached the way the chat's card and the desktop's finish card reach
      // a run whatever project it belonged to: the hand-off event (no project
      // row lists it, and the sidebar that did is gone).
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SHOP] });
      render(<CodingAgentApp />);
      await screen.findByTestId("coding-agent-projects-section");
      act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: RUN.id } })); });

      const page = await screen.findByTestId("coding-agent-run-page");
      expect(within(page).getByTestId("coding-agent-run-project-gone"))
        .toHaveTextContent(t("codingAgent.delete.projectGone", { folder: "site" }));
      // The page names the run alone, there being no project to name.
      expect(screen.queryByTestId("coding-agent-crumb-project")).toBeNull();
      // The run itself still renders in full.
      expect(within(page).getByTestId("coding-agent-run-title")).toHaveTextContent("Add a dark mode toggle");
    });

    it("says nothing about a missing project for a run that belongs to one", async () => {
      stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
      const page = await openRunFromProject(RUN.id);
      expect(within(page).queryByTestId("coding-agent-run-project-gone")).toBeNull();
      expect(screen.getByTestId("coding-agent-crumb-project")).toHaveTextContent(SITE_PROJECT.name);
    });

    it("does not call the Test-harness scratch project removed", async () => {
      // listProjects keeps `harness-test` OUT of the listing on purpose, so its
      // smoke run matches no row BY DESIGN. Reading that as "its project was
      // removed" claimed a folder was gone that the box had just made.
      const smoke = { ...RUN, id: "run-smoke0002", projectId: "harness-test", directory: "/home/clawbox/clawbox/data/code-projects/harness-test" };
      stubFetch({ enabled: true, readiness: READY }, [smoke], { projects: [SHOP] });
      render(<CodingAgentApp />);
      await screen.findByTestId("coding-agent-projects-section");
      act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: smoke.id } })); });
      const page = await screen.findByTestId("coding-agent-run-page");
      expect(within(page).queryByTestId("coding-agent-run-project-gone")).toBeNull();
    });

    async function openRunFromProject(id: string) {
      render(<CodingAgentApp />);
      await openRuns();
      await openRow(`${id}`);
      return screen.findByTestId("coding-agent-run-page");
    }
  });
});

/**
 * The live poll (every 5 s while a run works or a pull request waits on its
 * checks). It used to run all four reads on every tick with nothing in flight
 * checked: the GitHub one is `gh auth status` — a process and a round trip to
 * api.github.com, 720 an hour — and on a busy box or with github.com silent
 * (gh waits up to a minute) the reads piled up a dozen deep. What the owner
 * SEES still moves every 5 s: the status, the runs and the projects (a row's
 * live dot, the icon a run draws in its first seconds).
 */
describe("the live poll", () => {
  const LIVE = { ...RUN, id: "run-live0009", status: "running", completedAt: null, summary: null };
  /** A settled board, as the team list answers it (the fields the app and its charts read). */
  const TEAM_DONE = {
    id: "team-done00001", goal: "Ship the toggle", projectId: "site", directory: PROJECT.directory, source: "agent", status: "done",
    plannerRunId: null, branch: null, base: null, runs: [], tasks: [], log: [{ ts: RUN.startedAt, actor: "planner", type: "note", message: "planned", payload: null }],
    alerts: 0, error: null, shape: null, repoMap: null, singleRun: false, dynamic: false, lastLeadAt: 0, finalReview: null, pr: null,
    createdAt: RUN.startedAt, updatedAt: RUN.startedAt, finishedAt: RUN.completedAt,
  };
  let visibility: DocumentVisibilityState = "visible";
  const reads = (url: string) => vi.mocked(globalThis.fetch).mock.calls
    .filter(([input, init]) => input.toString() === url && (init?.method ?? "GET") === "GET").length;
  const runsReads = () => vi.mocked(globalThis.fetch).mock.calls
    .filter(([input]) => input.toString().startsWith("/setup-api/coding-agent/runs?limit=30")).length;
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    // jsdom's own getter is on Document.prototype; the instance override goes.
    delete (document as unknown as Record<string, unknown>).visibilityState;
  });

  it("reads the runs, the status and the projects every tick, and GitHub once a minute", async () => {
    stubFetch({ enabled: true, readiness: READY }, [LIVE], { projects: [PROJECT] });
    render(<CodingAgentApp />);
    await advance(50);
    expect(reads("/setup-api/coding-agent/git")).toBe(1);
    expect(runsReads()).toBe(1);

    await advance(55_000);
    expect(runsReads()).toBe(12);
    expect(reads("/setup-api/coding-agent/status")).toBe(12);
    expect(reads("/setup-api/coding-agent/projects")).toBe(12);
    // The mount's read, and nothing more inside the minute.
    expect(reads("/setup-api/coding-agent/git")).toBe(1);

    await advance(5_000);
    expect(reads("/setup-api/coding-agent/git")).toBe(2);
    expect(runsReads()).toBe(13);
  });

  it("reads the settled runs and teams slim on a tick and keeps the text it already holds", async () => {
    // A settled run with progress lines on screen, a live run that keeps the
    // poll going. The box answers a tick (`slim=1`) with the settled run's
    // lines emptied — what a settled record costs every 5 s otherwise — and
    // the page must keep drawing the lines it read in full on mount.
    // Filed under the folder project the fixture lists (`runBelongsTo`).
    const settled = { ...RUN, projectId: null, directory: PROJECT.directory, progress: ["Wrote the toggle into index.html"], progressAt: [RUN.startedAt + 1000] };
    stubFetch({ enabled: true, readiness: READY }, [settled, LIVE], { projects: [PROJECT] });
    const whole = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/coding-agent/runs?") && url.includes("slim=1")) {
        return json({ runs: [{ ...settled, slim: true, progress: [], progressAt: [] }, LIVE] });
      }
      if (url === "/setup-api/coding-agent/team") return json({ teams: [TEAM_DONE] });
      if (url === "/setup-api/coding-agent/team?slim=1") return json({ teams: [{ ...TEAM_DONE, slim: true, log: [] }] });
      return whole(input, init);
    }));
    render(<CodingAgentApp />);
    await advance(50);
    // Under the fake timers no `findBy` can wait, so each step is a click and
    // a flush: the project's page, its Done fold, the settled run's page.
    fireEvent.click(screen.getByTestId("coding-agent-project-open-site"));
    await advance(50);
    fireEvent.click(screen.getByTestId("coding-overview-done-open"));
    await advance(50);
    fireEvent.click(screen.getByTestId(`coding-agent-details-${RUN.id}`));
    await advance(50);
    screen.getByTestId("coding-agent-run-page");
    expect(screen.getByText(/Wrote the toggle into index\.html/)).toBeInTheDocument();
    const urls = () => vi.mocked(globalThis.fetch).mock.calls.map(([input]) => input.toString());
    expect(urls().filter((u) => u.startsWith("/setup-api/coding-agent/runs?") && u.includes("slim=1"))).toHaveLength(0);
    expect(urls()).toContain("/setup-api/coding-agent/team");

    await advance(5_100);
    expect(urls().filter((u) => u.startsWith("/setup-api/coding-agent/runs?") && u.includes("slim=1"))).toHaveLength(1);
    expect(urls()).toContain("/setup-api/coding-agent/team?slim=1");
    expect(screen.getByText(/Wrote the toggle into index\.html/)).toBeInTheDocument();
  });

  it("reads everything whole at once when a tick brings a held live run back settled", async () => {
    // Two runs live; one settles while the other keeps the poll ticking. Its
    // final progress lines are not in the slim tick, so the app reads whole
    // right away rather than at the poll's end (which the other run holds off).
    const ending = { ...RUN, id: "run-ending001", status: "running", completedAt: null, summary: null, progress: ["Writing"] };
    stubFetch({ enabled: true, readiness: READY }, [ending, LIVE], { projects: [PROJECT] });
    const whole = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let settled = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/coding-agent/runs?") && url.includes("slim=1")) {
        return json({ runs: [settled ? { ...ending, status: "completed", completedAt: Date.now(), summary: "done", progress: [], slim: true } : ending, LIVE] });
      }
      if (url.startsWith("/setup-api/coding-agent/runs?") && settled) {
        return json({ runs: [{ ...ending, status: "completed", completedAt: Date.now(), summary: "done", progress: ["Writing", "Wrote done.txt"] }, LIVE] });
      }
      return whole(input, init);
    }));
    render(<CodingAgentApp />);
    await advance(50);
    const wholeReads = () => vi.mocked(globalThis.fetch).mock.calls.map(([i]) => i.toString()).filter((u) => u.startsWith("/setup-api/coding-agent/runs?limit=30") && !u.includes("slim=1")).length;
    expect(wholeReads()).toBe(1);
    // A tick with nothing settling reads slim only.
    await advance(5_100);
    expect(wholeReads()).toBe(1);
    // The run settles; the next tick sees it and a whole read follows at once.
    settled = true;
    await advance(5_100);
    expect(wholeReads()).toBe(2);
    // And it is not asked for again by the tick after that.
    await advance(5_100);
    expect(wholeReads()).toBe(2);
  });

  it("keeps GitHub's minute on the box's own clock when its wall clock steps back", async () => {
    // The box has no RTC and its clock steps at NTP sync. Timed on the wall
    // clock, a step back an hour stopped the live poll re-reading GitHub for
    // that hour while every other read kept its 5 s.
    stubFetch({ enabled: true, readiness: READY }, [LIVE], { projects: [PROJECT] });
    render(<CodingAgentApp />);
    await advance(50);
    expect(reads("/setup-api/coding-agent/git")).toBe(1);
    vi.setSystemTime(Date.now() - 60 * 60_000);
    await advance(60_000);
    expect(reads("/setup-api/coding-agent/git")).toBe(2);
  });

  it("re-reads GitHub at once when Settings says something changed, live poll or not", async () => {
    stubFetch({ enabled: true, readiness: READY }, [LIVE], { projects: [PROJECT] });
    render(<CodingAgentApp />);
    await advance(50);
    await advance(10_000);
    expect(reads("/setup-api/coding-agent/git")).toBe(1);
    act(() => { window.dispatchEvent(new CustomEvent(CODING_AGENT_CHANGED_EVENT)); });
    await advance(0);
    expect(reads("/setup-api/coding-agent/git")).toBe(2);
  });

  it("starts no read on the clock while the previous one of the same kind is still on its way", async () => {
    stubFetch({ enabled: true, readiness: READY }, [LIVE], { projects: [PROJECT] });
    const inner = globalThis.fetch;
    let hold = false;
    const held: Array<() => void> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (hold && input.toString() === "/setup-api/coding-agent/projects") {
        await new Promise<void>((resolve) => { held.push(resolve); });
      }
      return inner(input, init);
    }));
    render(<CodingAgentApp />);
    await advance(50);
    // The box gets slow: the projects read stops answering for half a minute.
    hold = true;
    await advance(30_000);
    expect(held).toHaveLength(1);
    // The runs kept moving meanwhile.
    expect(runsReads()).toBe(7);
    held.splice(0).forEach((release) => release());
    hold = false;
    await advance(5_000);
    expect(reads("/setup-api/coding-agent/projects")).toBe(3);
  });

  it("reads nothing on the clock while the page is hidden, and everything on the way back", async () => {
    stubFetch({ enabled: true, readiness: READY }, [LIVE], { projects: [PROJECT] });
    render(<CodingAgentApp />);
    await advance(50);
    const before = runsReads();
    visibility = "hidden";
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await advance(120_000);
    expect(runsReads()).toBe(before);
    expect(reads("/setup-api/coding-agent/git")).toBe(1);

    visibility = "visible";
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await advance(0);
    expect(runsReads()).toBe(before + 1);
    expect(reads("/setup-api/coding-agent/git")).toBe(2);
    expect(reads("/setup-api/coding-agent/projects")).toBe(2);
  });
});

/**
 * The run page as ONE column (2026-10-30): the chat composes, the app shows.
 * What is pinned: a live run steers through the chat composer — a draft, not
 * a send; a settled run offers Continue in the chat, which opens the Create
 * card on the run's project; and the page carries no text input at all.
 */
describe("the run page's hand-offs to the chat", () => {
  const LIVE_RUN = { ...RUN, status: "running", completedAt: null, summary: null, sessionId: "sess-1", transcriptPath: "/srv/clawbox/transcripts/run-k3x9q2ab.jsonl" };

  it("tells a live run something from its own page, through the message route, and starts nothing in the chat", async () => {
    stubFetch({ enabled: true, readiness: READY }, [LIVE_RUN], { projects: [SITE_PROJECT] });
    const opens: unknown[] = [];
    const sends: unknown[] = [];
    const onOpen = (e: Event) => opens.push((e as CustomEvent).detail);
    const onSend = (e: Event) => sends.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_CHAT_EVENT, onOpen);
    window.addEventListener(CHAT_MESSAGE_EVENT, onSend);
    try {
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      const page = await screen.findByTestId("coding-agent-run-page");
      expect(page).toHaveAttribute("data-live", "true");
      // Its one text box is the message to this very run (the approved project
      // page); it took the place of the way through the chat's composer.
      const tell = within(page).getByTestId("coding-tell-text");
      expect(page.querySelectorAll("input, textarea, select")).toHaveLength(1);
      expect(tell).toHaveAccessibleName();
      expect(within(page).getByTestId("coding-tell-send")).toBeDisabled();
      fireEvent.change(tell, { target: { value: "Use the house orange" } });
      fireEvent.click(within(page).getByTestId("coding-tell-send"));
      await waitFor(() => expect(posts.filter((p) => p.url.includes("/message"))).toEqual([{ url: "/setup-api/coding-agent/message", body: { runId: RUN.id, text: "Use the house orange" } }]));
      // Taken: the box is empty again, and the page says when the run reads it.
      await waitFor(() => expect(screen.getByTestId("coding-tell-text")).toHaveValue(""));
      expect(screen.getByTestId("coding-tell-said")).not.toBeEmptyDOMElement();
      expect(opens).toEqual([]);
      expect(sends).toEqual([]);
      // A live run has nothing to continue yet.
      expect(screen.queryByTestId("coding-agent-run-continue-chat")).toBeNull();
    } finally {
      window.removeEventListener(OPEN_CHAT_EVENT, onOpen);
      window.removeEventListener(CHAT_MESSAGE_EVENT, onSend);
    }
  });

  it("offers a settled run Continue in the chat — the Create card on its project — and no Message, no inputs", async () => {
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
    const cards: unknown[] = [];
    const onCard = (e: Event) => cards.push((e as CustomEvent).detail);
    window.addEventListener(NEW_APP_EVENT, onCard);
    try {
      render(<CodingAgentApp />);
      await openRuns();
      await openRow("run-k3x9q2ab");
      const page = await screen.findByTestId("coding-agent-run-page");
      expect(page).toHaveAttribute("data-live", "false");
      expect(page.querySelectorAll("input, textarea, select")).toHaveLength(0);
      expect(screen.queryByTestId("coding-tell")).toBeNull();
      expect(screen.queryByTestId("coding-agent-run-now")).toBeNull();
      const cont = screen.getByTestId("coding-agent-run-continue-chat");
      expect(cont.textContent).toContain(t("codingAgent.continueInChat"));
      fireEvent.click(cont);
      expect(cards).toEqual([{ project: SITE_PROJECT.directory }]);
    } finally {
      window.removeEventListener(NEW_APP_EVENT, onCard);
    }
  });

  it("puts why it stopped directly under the status on a failed run, and the refusals of a finished one further down", async () => {
    const failed = { ...RUN, id: "run-failed01", status: "failed", error: "The model refused.", deniedActions: ["Bash: rm -rf /"] };
    const done = { ...RUN, id: "run-done0001", deniedActions: ["Bash: curl http://example"] };
    stubFetch({ enabled: true, readiness: READY }, [failed, done], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow("run-failed01");
    let page = await screen.findByTestId("coding-agent-run-page");
    const error = within(page).getByTestId("coding-agent-run-error");
    const head = within(page).getByTestId("coding-agent-run-head");
    // Error right after the status block, before anything else.
    expect(head.nextElementSibling).toBe(error);
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await openRuns();
    await openRow("run-done0001");
    page = await screen.findByTestId("coding-agent-run-page");
    expect(within(page).queryByTestId("coding-agent-run-error")).toBeNull();
    // It finished with one refusal: that is further down the page, not under the status.
    const doneHead = within(page).getByTestId("coding-agent-run-head");
    expect(doneHead.nextElementSibling?.querySelector('[data-testid="coding-agent-denied"]') ?? null).toBeNull();
    expect(within(page).getByTestId("coding-agent-denied")).toBeInTheDocument();
  });
});

describe("the whole task", () => {
  /**
   * The rest of a long task opens in a dialog of its own, drawn as Markdown
   * (src/components/CodingTaskDialog.tsx) — not unfolded as raw text inside
   * the header card, which is what "Show the whole task" used to do.
   */
  it("opens the whole task in a dialog from the run's page, and closes it again", async () => {
    const long = { ...RUN, task: "Add a dark mode toggle\n\n## What is left\n\n1. Read the settings page\n2. Add the switch" };
    stubFetch({ enabled: true, readiness: READY }, [long], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow(`${RUN.id}`);
    const page = await screen.findByTestId("coding-agent-run-page");
    // The title is the first line; the rest is behind the button, not on the page.
    expect(within(page).getByTestId("coding-agent-run-title").textContent).toBe("Add a dark mode toggle");
    expect(screen.queryByTestId("coding-agent-task-dialog")).toBeNull();
    // A real button in words (the owner's "needs better visibility",
    // 2026-10-30), not the 11-px line it used to be.
    const open = within(page).getByTestId("coding-agent-run-task-open");
    expect(open.tagName).toBe("BUTTON");
    expect(open.textContent).toContain(t("codingAgent.fullTask"));
    fireEvent.click(open);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("Add a dark mode toggle");
    expect(within(within(dialog).getByTestId("coding-agent-task-dialog-body")).getByRole("heading", { name: "What is left" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByTestId("coding-agent-task-dialog-close"));
    await waitFor(() => { expect(screen.queryByTestId("coding-agent-task-dialog")).toBeNull(); });
  });

  it("offers no such button for a one-line task", async () => {
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await openRuns();
    await openRow(`${RUN.id}`);
    const page = await screen.findByTestId("coding-agent-run-page");
    expect(within(page).queryByTestId("coding-agent-run-task-open")).toBeNull();
    // …and the title is plain text, not a button to nothing.
    expect(within(page).getByTestId("coding-agent-run-title").querySelector("button")).toBeNull();
  });
});

describe("a ClawBox app's project", () => {
  it("marks the app on its page and offers no Store button anywhere — publishing is a sentence in the chat (app_publish)", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], {
      projects: [
        { ...PROJECT, app: { name: "My Site", description: null, kind: "webapp", port: null } },
        { ...PROJECT, folder: "scratch", directory: "/home/clawbox/Projects/scratch", name: "scratch", app: null },
      ],
    });
    render(<CodingAgentApp />);
    await toPage("projects");
    await screen.findByTestId("coding-agent-projects");
    // The home row carries no badge (lean home, 2026-10-28); the page does.
    expect(screen.queryByTestId("coding-agent-app-chip-site")).not.toBeInTheDocument();
    await openProject("scratch");
    await screen.findByTestId("coding-agent-project-page");
    expect(screen.queryByTestId("coding-agent-app-chip-scratch")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    await openProject("site");
    await screen.findByTestId("coding-agent-project-page");
    expect(screen.getByTestId("coding-agent-app-chip-site")).toBeInTheDocument();
    // The Store dialog and its glyph went with the inputs (2026-10-30).
    expect(screen.queryByTestId("coding-agent-publish-site")).toBeNull();
    expect(screen.queryByTestId("store-publish-dialog")).toBeNull();
    expect(screen.queryByText(/ClawBox Store/)).toBeNull();
  });
});

/**
 * A run that hit a ceiling — the step limit, the cost ceiling — settles
 * failed AND resumable: the session did real work and ran out of room. The
 * page offers Continue, a continuation of the run through the same POST the
 * Fix CI card makes, and draws the steps against the ceiling they hit.
 */
describe("a run that hit a ceiling", () => {
  const CEILING = {
    ...RUN,
    id: "run-ceiling01",
    status: "failed",
    resumable: true,
    numTurns: 200,
    maxTurns: 200,
    summary: null,
    error: "Stopped at the step limit (200 of 200) without finishing. Press Continue to carry on in the same session with a fresh limit, or split the work.",
  };

  async function openRun(id: string) {
    render(<CodingAgentApp />);
    await openRuns();
    await openRow(`${id}`);
    return screen.findByTestId("coding-agent-run-page");
  }

  it("draws the steps against the ceiling and offers Continue, which starts a continuation of the run", async () => {
    stubFetch({ enabled: true, readiness: READY }, [CEILING], { projects: [SITE_PROJECT] });
    const real = globalThis.fetch as typeof fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (input.toString() === "/setup-api/coding-agent/run" && init?.method === "POST") {
        posts.push({ url: "/setup-api/coding-agent/run", body: JSON.parse(String(init.body)) });
        return json({ run: { ...CEILING, id: "run-ceiling02", status: "running", completedAt: null, error: null, numTurns: 0 } });
      }
      return real(input, init);
    }));
    const page = await openRun(CEILING.id);
    expect(within(page).getByTestId("coding-agent-stat-steps").textContent).toContain("200 / 200");
    expect(within(page).getByTestId("coding-agent-run-error")).toHaveTextContent("Press Continue");
    // Continue, and no Stop: the run is settled.
    const button = within(page).getByTestId(`coding-agent-continue-${CEILING.id}`);
    expect(button).toHaveTextContent(translations.en["codingAgent.continueRun"]);
    expect(within(page).queryByTestId(`coding-agent-stop-${CEILING.id}`)).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(posts.some((p) => p.url === "/setup-api/coding-agent/run")).toBe(true));
    const body = posts.find((p) => p.url === "/setup-api/coding-agent/run")?.body as Record<string, unknown>;
    expect(body).toMatchObject({ resumeRunId: CEILING.id });
    expect(typeof body.task).toBe("string");
    expect(body).not.toHaveProperty("fixCi");
  });

  it("offers nothing to a failure the session cannot take", async () => {
    const dead = { ...CEILING, id: "run-ceiling03", resumable: false, numTurns: 12, error: "Claude Code reported an error." };
    stubFetch({ enabled: true, readiness: READY }, [dead], { projects: [SITE_PROJECT] });
    const page = await openRun(dead.id);
    expect(within(page).queryByTestId(`coding-agent-continue-${dead.id}`)).toBeNull();
    expect(within(page).getByTestId("coding-agent-stat-steps").textContent).toContain("12 / 200");
  });
});

/**
 * A project's Context tab (TASK-4034): read only once it is opened, and handing
 * the notes to the chat as the page always did. What it does by itself is
 * coding-project-context.test.tsx. The tools a project's tasks may use are in
 * the one gear, on the project it was pressed on.
 */
describe("the project's context and its gear", () => {
  function stubContext(notes: string) {
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT, { ...PROJECT, folder: "shop", name: "My Shop", directory: "/srv/projects/shop" }] });
    const real = globalThis.fetch as typeof fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/coding-agent/mcp-servers?")) {
        return json({ selected: ["clawbox", "github"], options: [{ id: "clawbox", kind: "clawbox", usable: true }, { id: "github", kind: "harness", harness: "openclaw", transport: "stdio", usable: true }], unreadable: [] });
      }
      if (url.startsWith("/setup-api/coding-agent/project-instructions?")) return json({ project: "site", instructions: "Use tabs.", maxChars: 8000 });
      if (url.startsWith("/setup-api/coding-agent/run-notes?")) return json({ notes, maxChars: 4000, file: ".clawbox/run-notes.md" });
      return real(input, init);
    }));
    return () => vi.mocked(globalThis.fetch).mock.calls.map(([input]) => input.toString());
  }

  it("reads the context once its tab is opened, and Ask to change hands a prompt that names the project to the chat", async () => {
    const urls = stubContext("- The tests run with: bun run test\n");
    const seen: string[] = [];
    const handler = (e: Event) => seen.push((e as CustomEvent<{ text: string }>).detail.text);
    window.addEventListener(CHAT_MESSAGE_EVENT, handler);
    try {
      render(<CodingAgentApp />);
      const page = await openProject("site");
      expect(urls().some((u) => u.includes("/run-notes?") || u.includes("/project-instructions"))).toBe(false);
      fireEvent.click(within(page).getByTestId("coding-pane-context"));
      expect(await screen.findByTestId("coding-project-instructions-text")).toHaveValue("Use tabs.");
      expect(await screen.findByTestId("coding-run-notes-body")).toHaveTextContent("The tests run with: bun run test");
      expect(urls().filter((u) => u.includes("/run-notes?"))).toEqual([`/setup-api/coding-agent/run-notes?projectId=${SITE_PROJECT.folder}`]);
      fireEvent.click(screen.getByTestId("coding-run-notes-ask"));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain(SITE_PROJECT.name);
      expect(seen[0]).toContain(`${SITE_PROJECT.directory}/.clawbox/run-notes.md`);
      // Files and changes are a page of it.
      fireEvent.click(screen.getByTestId("coding-project-context-files"));
      expect(screen.getByTestId("coding-agent-workspace-files")).toHaveAttribute("aria-selected", "true");
    } finally {
      window.removeEventListener(CHAT_MESSAGE_EVENT, handler);
    }
  });

  it("opens the settings from the project's gear, its tools under Advanced on that project, and Back leads to it", async () => {
    const urls = stubContext("");
    render(<CodingAgentApp />);
    const page = await openProject("shop");
    fireEvent.click(within(page).getByTestId("coding-agent-project-settings"));
    await screen.findByTestId("coding-agent-embedded-settings");
    expect(screen.queryByTestId("coding-agent-settings-project")).toBeNull();
    await openAdvanced();
    const pick = screen.getByTestId("coding-agent-settings-project-pick") as HTMLSelectElement;
    expect(pick.value).toBe("/srv/projects/shop");
    // The checklist is the owner's consent: read and drawn only when it is unfolded.
    expect(urls().some((u) => u.includes("/mcp-servers"))).toBe(false);
    fireEvent.click(screen.getByTestId("coding-project-tools-change"));
    await waitFor(() => expect(urls().some((u) => u.includes("/mcp-servers?project=shop"))).toBe(true));
    fireEvent.change(pick, { target: { value: SITE_PROJECT.directory } });
    await waitFor(() => expect(urls().some((u) => u.includes("/mcp-servers?project=site"))).toBe(true));

    fireEvent.click(screen.getByTestId("coding-agent-panel-back"));
    expect(await screen.findByTestId("coding-agent-project-page")).toHaveTextContent("My Shop");
  });

  it("lists a team of this project under Working — before what is finished, its tasks counted, Stop on the row — and its row opens the Team page beside the conversation, whose Back leads to the overview", async () => {
    const team = {
      id: "team-live000001", goal: "Ship the toggle and the settings drawer", projectId: "site", directory: SITE_PROJECT.directory, source: "agent", status: "working",
      plannerRunId: null, branch: null, base: null, runs: [],
      tasks: [
        { task_id: "t1", task_description: "Settings drawer", assigned_to: null, status: "complete", result: "done", depends_on: [], review: { verdict: "accepted", notes: "", at: RUN.startedAt }, attempts: 1 },
        { task_id: "t2", task_description: "Toggle", assigned_to: null, status: "in_progress", result: null, depends_on: [], review: null, attempts: 1 },
      ],
      log: [], alerts: 0, error: null, shape: null, repoMap: null, singleRun: false, dynamic: false, lastLeadAt: 0, finalReview: null, pr: null,
      createdAt: RUN.startedAt - 1000, updatedAt: RUN.startedAt - 1000, finishedAt: null,
    };
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
    const real = globalThis.fetch as typeof fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/coding-agent/team") && !url.includes("/stop")) return json({ teams: [team] });
      if (url === "/setup-api/coding-agent/team/stop" && init?.method === "POST") {
        posts.push({ url, body: JSON.parse(String(init.body)) });
        return json({ team: { ...team, status: "stopped" } });
      }
      return real(input, init);
    }));
    render(<CodingAgentApp />);
    await openProject("site");
    await screen.findByTestId("coding-agent-project-page");
    const row = await screen.findByTestId("coding-agent-live-team-team-live000001");
    await openDone();
    // Before the settled run, though older: live first.
    const rows = Array.from(screen.getByTestId("coding-overview").querySelectorAll("li[data-item]")).map((li) => li.getAttribute("data-testid"));
    expect(rows).toEqual(["coding-agent-live-team-team-live000001", `coding-agent-run-row-${RUN.id}`]);
    expect(within(row).getByTestId("coding-agent-live-status-team-live000001")).toHaveTextContent(translations.en["codingAgent.team.status.working"]);
    expect(row).toHaveTextContent(t("codingAgent.app.parts", { done: 1, total: 2 }));
    expect(row).toHaveTextContent("Ship the toggle and the settings drawer");
    // Stop on the row posts the team's id and does not open anything.
    fireEvent.click(within(row).getByTestId("coding-team-row-stop-team-live000001"));
    await waitFor(() => expect(posts.some((p) => p.url === "/setup-api/coding-agent/team/stop")).toBe(true));
    expect(posts.find((p) => p.url === "/setup-api/coding-agent/team/stop")?.body).toEqual({ id: "team-live000001" });
    expect(screen.queryByTestId("coding-pane-item")).toBeNull();
    // The row itself opens the team's own page: no Team tab.
    expect(screen.queryByTestId("coding-agent-workspace-team")).toBeNull();
    fireEvent.click(within(row).getByText("Ship the toggle and the settings drawer"));
    const page = await screen.findByTestId("coding-agent-team-page");
    expect(page).toHaveAttribute("data-team-id", "team-live000001");
    expect(screen.getByTestId("coding-pane-item")).toContainElement(page);
    expect(within(page).getByTestId("coding-team-status")).toHaveTextContent(translations.en["codingAgent.team.status.working"]);
    expect(within(page).getByTestId("coding-team-task-t1")).toBeInTheDocument();
    expect(within(page).getAllByTestId("coding-team-diagram")).toHaveLength(1);
    // The way back says where it leads: the overview of the project it stands in.
    expect(screen.getByRole("heading", { level: 2, name: SITE_PROJECT.name })).toBeInTheDocument();
    expect(screen.getByTestId("coding-pane-back")).toHaveTextContent(t("codingAgent.app.overview"));
    fireEvent.click(screen.getByTestId("coding-pane-back"));
    expect(await screen.findByTestId("coding-agent-project-page")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-team-page")).toBeNull();
  });
});

describe("the Team page in the app (redesign step 5)", () => {
  const TEAM = {
    id: "team-live000001", goal: "Ship the toggle and the settings drawer", projectId: "site", directory: SITE_PROJECT.directory, source: "agent", status: "working",
    plannerRunId: "run-plan00001", branch: null, base: null,
    runs: [{ id: "run-plan00001", role: "planner", taskId: null }, { id: RUN.id, role: "worker", taskId: "t2" }],
    agents: { planner: 1, workers: 1, reviewers: 0, total: 2 },
    tasks: [
      { task_id: "t1", task_description: "Settings drawer", assigned_to: null, status: "complete", result: "done", depends_on: [], review: { verdict: "accepted", notes: "", at: RUN.startedAt }, attempts: 1 },
      { task_id: "t2", task_description: "Toggle", assigned_to: RUN.id, status: "in_progress", result: null, depends_on: [], review: null, attempts: 1 },
    ],
    log: [], alerts: 0, error: null, shape: null, repoMap: null, singleRun: false, dynamic: false, finalReview: null, pr: null,
    createdAt: RUN.startedAt - 1000, updatedAt: RUN.startedAt, finishedAt: null,
  };
  /** The team list beside the suite's stub; `teams` is what the box answers. */
  function stubTeams(teams: unknown[]) {
    const real = globalThis.fetch as typeof fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.startsWith("/setup-api/coding-agent/team?id=")) {
        const id = decodeURIComponent(url.split("id=")[1]);
        const team = teams.find((x) => (x as { id: string }).id === id);
        return team ? json({ team }) : json({ error: "no such team" }, 404);
      }
      if (url.startsWith("/setup-api/coding-agent/team") && !url.includes("/stop")) return json({ teams });
      return real(input, init);
    }));
  }

  it("draws a team at work as one row of its project's overview, its agents small on it, and the row opens the Team page with the one large chart", async () => {
    const member = { ...RUN, status: "running", completedAt: null, team: { id: TEAM.id, role: "worker", taskId: "t2" } };
    stubFetch({ enabled: true, readiness: READY }, [member], { projects: [SITE_PROJECT] });
    stubTeams([TEAM]);
    render(<CodingAgentApp />);
    await openProject("site");
    const card = await screen.findByTestId(`coding-agent-live-team-${TEAM.id}`);
    expect(screen.getByTestId("coding-agent-live-agents")).toHaveAttribute("data-live", "1");
    expect(within(card).getByTestId("coding-agent-mark")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-team-diagram")).toBeNull();
    // The member run is drawn inside its team only, never as a row of its own.
    expect(screen.queryByTestId(`coding-agent-live-run-${RUN.id}`)).toBeNull();
    fireEvent.click(within(card).getByTestId(`coding-agent-live-open-team-${TEAM.id}`));
    const page = await screen.findByTestId("coding-agent-team-page");
    expect(page).toHaveAttribute("data-team-id", TEAM.id);
    expect(within(page).getByTestId("coding-team-stop")).toBeInTheDocument();
    // One rendering of the chart, whatever is beside it.
    expect(screen.getAllByTestId("coding-team-diagram")).toHaveLength(1);
  });

  it("gives a member run's page a chip to its team and no team chart; a run opened from the Team page goes back to the team", async () => {
    const member = { ...RUN, status: "running", completedAt: null, team: { id: TEAM.id, role: "worker", taskId: "t2" } };
    stubFetch({ enabled: true, readiness: READY }, [member], { projects: [SITE_PROJECT] });
    stubTeams([TEAM]);
    render(<CodingAgentApp />);
    // Handed in on its own: the run page, with the chip and without the chart.
    await openProject("site");
    await screen.findByTestId("coding-agent-project-page");
    const handIn = () => act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: RUN.id } })); });
    handIn();
    const runPage = await screen.findByTestId("coding-agent-run-page");
    expect(within(runPage).queryByTestId("coding-agent-run-helpers")).toBeNull();
    expect(within(runPage).queryByTestId("coding-agent-run-diagram")).toBeNull();
    const chip = within(runPage).getByTestId("coding-agent-run-team");
    expect(chip.tagName).toBe("BUTTON");
    expect(chip).toHaveTextContent(t("codingAgent.team.roleWorker", { task: "t2" }));
    // Back from a run opened from the PROJECT leads to the project's overview.
    fireEvent.click(screen.getByTestId("coding-pane-back"));
    await screen.findByTestId("coding-agent-project-page");
    expect(screen.queryByTestId("coding-agent-run-page")).toBeNull();
    // The chip opens the Team page…
    handIn();
    fireEvent.click(await screen.findByTestId("coding-agent-run-team"));
    const teamPage = await screen.findByTestId("coding-agent-team-page");
    // …whose task row opens the member's run, and Back from there returns to the team.
    fireEvent.click(within(teamPage).getByTestId("coding-team-task-open-t2"));
    await screen.findByTestId("coding-agent-run-page");
    expect(screen.getByTestId("coding-pane-back")).toHaveTextContent(t("codingAgent.app.team"));
    fireEvent.click(screen.getByTestId("coding-pane-back"));
    expect(await screen.findByTestId("coding-agent-team-page")).toHaveAttribute("data-team-id", TEAM.id);
    // From the team the way back leaves it for the project.
    fireEvent.click(screen.getByTestId("coding-pane-back"));
    expect(await screen.findByTestId("coding-agent-project-page")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-team-page")).toBeNull();
  });

  it("a decision about an open team waits in the project's overview one step back, with no chip to the project it is in", async () => {
    const entry = {
      id: "dec-team0001", key: "team:team-live000001:pr", kind: "merge", reason: "teamPrLeftOpen", params: { prNumber: 41 },
      runId: null, teamId: TEAM.id, taskId: null, projectId: "site", ask: "Pull request #41 of the team is left open.", unblocks: "", askedBy: "box",
      choices: [{ id: "checkAgain", label: "Check again", recommended: true }, { id: "leave", label: "Leave it" }], freeText: false,
      status: "open", createdAt: Date.now(), closedAt: null, closedReason: null, answer: null, outcome: null, effect: "team",
    };
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT], decisions: [entry] });
    stubTeams([TEAM]);
    render(<CodingAgentApp meta={{ teamId: TEAM.id }} />);
    const page = await screen.findByTestId("coding-agent-team-page");
    // The question about the open team is answered on its page, and stands nowhere else meanwhile.
    const asked = await screen.findAllByTestId("coding-decision-entry");
    expect(asked).toHaveLength(1);
    expect(page.closest("[data-testid=coding-pane-item]")).toContainElement(asked[0]);
    expect(within(asked[0]).queryByTestId("coding-decision-open-project")).toBeNull();
    // One step back it waits in the overview, which is the project's own: nothing there leads to it.
    fireEvent.click(screen.getByTestId("coding-pane-back"));
    const inbox = within(await screen.findByTestId("coding-overview")).getByTestId("coding-decision-inbox");
    expect(screen.getAllByTestId("coding-decision-entry")).toHaveLength(1);
    expect(within(inbox).getByTestId("coding-decision-entry")).toHaveTextContent(/Pull request #41 of team/);
    expect(within(inbox).queryByTestId("coding-decision-open-project")).toBeNull();
    expect(await screen.findByTestId("coding-agent-project-page")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-team-page")).toBeNull();
  });

  it("opens the Team page for the window's meta.teamId on mount, and for the hand-off event on a window already up — a team the list lacks read by id", async () => {
    const older = { ...TEAM, id: "team-older00001", status: "done", goal: "An older goal" };
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
    stubTeams([TEAM, older]);
    render(<CodingAgentApp meta={{ teamId: TEAM.id }} />);
    const page = await screen.findByTestId("coding-agent-team-page");
    expect(page).toHaveAttribute("data-team-id", TEAM.id);
    // Handed in from outside: it stands in the project the team works in, and Back leads to that project's overview.
    expect(await screen.findByRole("heading", { level: 2, name: SITE_PROJECT.name })).toBeInTheDocument();
    expect(screen.getByTestId("coding-pane-back")).toHaveTextContent(t("codingAgent.app.overview"));
    // A window already up hears the event and swaps to that team's page.
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_TEAM_EVENT, { detail: { teamId: "team-older00001" } })); });
    await waitFor(() => expect(screen.getByTestId("coding-agent-team-page")).toHaveAttribute("data-team-id", "team-older00001"));
    expect(screen.getByTestId("coding-team-status")).toHaveTextContent(translations.en["codingAgent.team.status.done"]);
    expect(screen.getByTestId("coding-team-goal")).toHaveTextContent("An older goal");
    // Nothing on a finished team's page is an input.
    expect(screen.getByTestId("coding-agent-team-page").querySelectorAll("input, textarea, select")).toHaveLength(0);
    // A team the list of 20 no longer carries: the page reads it by id, and says when the box has none by that id.
    stubTeams([TEAM]);
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_TEAM_EVENT, { detail: { teamId: "team-gone000001" } })); });
    await waitFor(() => expect(screen.getByTestId("coding-agent-team-page")).toHaveAttribute("data-team-id", "team-gone000001"));
    expect(await screen.findByTestId("coding-team-gone")).toBeInTheDocument();
  });

  it("a team handed off over a question the list does not have yet stays open once it has it: the team is the latest ask", async () => {
    const asked = { id: "dec-late0001", key: "review:run-k3x9q2ab", kind: "merge", reason: "reviewClean", params: { prNumber: 12, round: 1, maxRounds: 3 }, runId: RUN.id, teamId: null, taskId: null, projectId: "site", ask: "Merge it now?", unblocks: "", askedBy: "box", choices: [{ id: "mergeNow", label: "Merge now", recommended: true }], freeText: false, status: "open", createdAt: 1, closedAt: null, closedReason: null, answer: null, outcome: null, effect: "reviewLoop" };
    const answer: { decisions: unknown[] } = { decisions: [] };
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT], get decisions() { return answer.decisions; } });
    stubTeams([TEAM]);
    render(<CodingAgentApp />);
    await screen.findByText(SITE_PROJECT.name);
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_DECISION_EVENT, { detail: { decisionId: asked.id } })); });
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_TEAM_EVENT, { detail: { teamId: TEAM.id } })); });
    await screen.findByTestId("coding-agent-team-page");
    answer.decisions = [asked];
    act(() => { window.dispatchEvent(new CustomEvent(CODING_DECISION_CHANGED_EVENT)); });
    // The question is on the list by now, and its project is known.
    const reads = () => vi.mocked(fetch).mock.calls.filter(([u]) => String(u).startsWith("/setup-api/coding-agent/decisions")).length, before = reads();
    act(() => { window.dispatchEvent(new CustomEvent(CODING_DECISION_CHANGED_EVENT)); });
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(screen.getByTestId("coding-agent-team-page")).toHaveAttribute("data-team-id", TEAM.id);
  });

  it("a run handed off over a team still waiting for the lists stays open once they are in: the run is the latest ask", async () => {
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT] });
    stubTeams([TEAM]);
    // The first teams read is slow: the team stays pending while the run is handed off.
    const answer = globalThis.fetch as typeof fetch;
    let releaseTeams: (() => void) | null = null;
    let held = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (!held && input.toString().startsWith("/setup-api/coding-agent/team")) {
        held = true;
        await new Promise<void>((resolve) => { releaseTeams = resolve; });
      }
      return answer(input, init);
    }));
    render(<CodingAgentApp meta={{ teamId: TEAM.id }} />);
    await waitFor(() => expect(releaseTeams).not.toBeNull());
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId: RUN.id } })); });
    await act(async () => { releaseTeams?.(); await new Promise((r) => setTimeout(r, 50)); });
    // The lists are in: one page or the other is drawn.
    await waitFor(() => expect(screen.queryByTestId("coding-agent-run-page") ?? screen.queryByTestId("coding-agent-team-page")).not.toBeNull());
    expect(screen.queryByTestId("coding-agent-team-page")).toBeNull();
    expect(screen.getByTestId("coding-agent-run-page")).toBeInTheDocument();
  });

  it("shows one sentence and Ask in the chat on a home where nothing has ever run — no drawing", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [] });
    const seen: unknown[] = [];
    const handler = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener(NEW_APP_EVENT, handler);
    try {
      render(<CodingAgentApp />);
      const empty = await screen.findByTestId("coding-agent-projects-empty-panel");
      expect(empty).toHaveTextContent(t("codingAgent.app.noProjects"));
      // The one button to press: the header does not offer the same thing twice.
      expect(screen.getAllByTestId("coding-agent-new")).toHaveLength(1);
      expect(empty.querySelector("svg")).toBeNull();
      fireEvent.click(within(empty).getByTestId("coding-agent-new"));
      expect(seen).toHaveLength(1);
    } finally {
      window.removeEventListener(NEW_APP_EVENT, handler);
    }
  });
});

describe("the decision inbox face", () => {
  const OPEN = {
    id: "dec-open0001",
    key: "review:run-k3x9q2ab",
    kind: "merge",
    reason: "reviewClean",
    params: { prNumber: 12, round: 1, maxRounds: 3 },
    runId: "run-k3x9q2ab",
    teamId: null,
    taskId: null,
    projectId: "site",
    ask: "The pull request #12 of run run-k3x9q2ab is green and nothing on it is unresolved. Merge it now?",
    unblocks: "Merging lands the run's work on its base branch.",
    askedBy: "box",
    choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, { id: "leave", label: "Leave it open" }],
    freeText: false,
    status: "open",
    createdAt: Date.now() - 60_000,
    closedAt: null,
    closedReason: null,
    answer: null,
    outcome: null,
    effect: "reviewLoop",
  };
  const CLOSED = {
    ...OPEN,
    id: "dec-closed01",
    key: "deliverable:run-older001",
    status: "closed",
    closedAt: Date.now() - 3_600_000,
    closedReason: "superseded",
  };

  afterEach(() => {
    delete (window as Window & { __clawboxPendingCodingDecision?: unknown }).__clawboxPendingCodingDecision;
  });

  it("marks the project with what waits, shows the open ones first in its overview, and an answer clears the mark", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], { decisions: [OPEN, CLOSED], projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    const waits = t("codingAgent.app.waits", { n: 1 });
    await waitFor(() => expect(screen.getByTestId("coding-agent-project-site")).toHaveTextContent(waits));
    // The question is in its project, not on the first page as well.
    expect(screen.queryByTestId("coding-decision-entry")).toBeNull();
    await openProject("site");
    const inbox = await screen.findByTestId("coding-decision-inbox");
    expect(within(inbox).getByRole("heading", { name: `${t("codingAgent.app.waiting")} 1` })).toBeInTheDocument();
    // The answered ones wait in a fold at the end.
    openFolds(inbox);
    expect(within(inbox).getAllByTestId("coding-decision-entry").map((e) => e.getAttribute("data-status"))).toEqual(["open", "closed"]);

    // Answered here: one POST, and the mark goes.
    fireEvent.click(within(inbox).getByTestId("coding-decision-choice-mergeNow"));
    await waitFor(() => expect(posts.filter((p) => p.url === "/setup-api/coding-agent/decisions")).toEqual([
      { url: "/setup-api/coding-agent/decisions", body: { id: "dec-open0001", choice: "mergeNow", text: null, via: "app" } },
    ]));
    await toPage("projects");
    await waitFor(() => expect(screen.getByTestId("coding-agent-project-site")).not.toHaveTextContent(waits));
  });

  it("counts a question of work that is in no listed project on the first page, and answers it on the page over all projects", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], { decisions: [OPEN] });
    render(<CodingAgentApp />);
    const line = await screen.findByTestId("coding-waits");
    expect(line).toHaveTextContent(t("codingAgent.app.waits", { n: 1 }));
    expect(screen.queryByTestId("coding-decision-entry")).toBeNull();
    fireEvent.click(line);
    const page = await screen.findByTestId("coding-solved");
    expect(within(page).getAllByTestId("coding-decision-entry")).toHaveLength(1);
    fireEvent.click(within(page).getByTestId("coding-decision-choice-leave"));
    await waitFor(() => expect(posts.filter((p) => p.url === "/setup-api/coding-agent/decisions")).toEqual([
      { url: "/setup-api/coding-agent/decisions", body: { id: "dec-open0001", choice: "leave", text: null, via: "app" } },
    ]));
  });

  it("re-reads the inbox when the desktop hears an entry opened — an idle window has no poll of its own", async () => {
    const decisions: unknown[] = [];
    stubFetch({ enabled: true, readiness: READY }, [], { decisions, projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    const row = await screen.findByTestId("coding-agent-project-site");
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).startsWith("/setup-api/coding-agent/decisions"))).toBe(true));
    expect(row).not.toHaveTextContent(t("codingAgent.app.waits", { n: 1 }));

    decisions.push(OPEN);
    act(() => { window.dispatchEvent(new Event(CODING_DECISION_CHANGED_EVENT)); });
    await waitFor(() => expect(screen.getByTestId("coding-agent-project-site")).toHaveTextContent(t("codingAgent.app.waits", { n: 1 })));
    await openProject("site");
    expect(screen.getByTestId("coding-decision-entry")).toBeInTheDocument();
  });

  it("says a failed read of the inbox, with a Retry — never that nothing waits — and the Retry reads it again", async () => {
    const answer: { decisions?: unknown } = { decisions: "not a list" };
    stubFetch({ enabled: true, readiness: READY }, [], answer as { decisions?: unknown[] });
    render(<CodingAgentApp />);
    // It has no project to stand in: the first page says it, once.
    expect(await screen.findByTestId("coding-decision-read-failed")).toHaveTextContent(translations.en["codingAgent.decisions.readFailed"]);
    expect(screen.queryByTestId("coding-decision-none")).toBeNull();
    expect(screen.queryByTestId("coding-waits")).toBeNull();
    answer.decisions = [];
    fireEvent.click(screen.getByTestId("coding-decision-retry"));
    // Read again and nothing waits: the page has nothing to say about it.
    await waitFor(() => expect(screen.queryByTestId("coding-decision-read-failed")).toBeNull());
    expect(screen.queryByTestId("coding-decision-open")).toBeNull();
  });

  it("a decision handed off over another project still waiting to open stays on the inbox: the decision is the latest ask", async () => {
    (window as Window & { __clawboxPendingCodingDecision?: unknown }).__clawboxPendingCodingDecision = "dec-open0001";
    const SHOP = { ...PROJECT, folder: "shop", name: "My Shop", directory: "/srv/projects/shop" };
    stubFetch({ enabled: true, readiness: READY }, [], { decisions: [OPEN], projects: [SITE_PROJECT, SHOP] });
    render(<CodingAgentApp meta={{ projectId: "shop" }} />);
    expect(await screen.findByTestId("coding-decision-inbox")).toBeInTheDocument();
    // Once the projects are read, the parked project does not take the window off the question.
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).startsWith("/setup-api/coding-agent/projects"))).toBe(true));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(within(screen.getByTestId("coding-solved")).getByTestId("coding-decision-entry")).toHaveAttribute("data-focused", "true");
    expect(screen.queryByTestId("coding-agent-project-page")).toBeNull();
    expect(screen.queryByText("My Shop")).toBeNull();
  });

  it("lands on the inbox at the entry the desktop's card handed off, in an open window and on a cold open", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], { decisions: [OPEN] });
    const { unmount } = render(<CodingAgentApp />);
    // From wherever the window is.
    await toPage("settings");
    await screen.findByTestId("coding-agent-embedded-settings");
    act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_DECISION_EVENT, { detail: { decisionId: "dec-open0001" } })); });
    const inbox = await screen.findByTestId("coding-decision-inbox");
    await waitFor(() => expect(within(inbox).getByTestId("coding-decision-entry")).toHaveAttribute("data-focused", "true"));
    unmount();

    (window as Window & { __clawboxPendingCodingDecision?: unknown }).__clawboxPendingCodingDecision = "dec-open0001";
    render(<CodingAgentApp />);
    expect(await screen.findByTestId("coding-decision-inbox")).toBeInTheDocument();
    // Taken once: the slot is empty for the next window.
    expect((window as Window & { __clawboxPendingCodingDecision?: unknown }).__clawboxPendingCodingDecision).toBeUndefined();
  });
});

describe("what a read that failed says, and what stays in reach", () => {
  /** One route answers this instead of the stub, while `on`. */
  function instead(path: string, answer: () => Response | Promise<Response>) {
    const box = globalThis.fetch;
    const held = { on: true, asked: 0 };
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (held.on && !init?.method && input.toString().startsWith(path)) { held.asked += 1; return answer(); }
      return box(input, init);
    }));
    return held;
  }
  const handOff = (runId: string) => act(() => { window.dispatchEvent(new CustomEvent(OPEN_CODING_RUN_EVENT, { detail: { runId } })); });

  it("keeps the settings in reach while the app's own read of the box fails or is still out", async () => {
    stubFetch({ enabled: true, readiness: READY });
    instead("/setup-api/coding-agent/status", () => json({ error: "no" }, 500));
    render(<CodingAgentApp />);
    await screen.findByTestId("coding-agent-unread");
    await toPage("settings");
    expect(await screen.findByTestId("coding-agent-settings-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-unread")).toBeNull();
  });

  it("says that what stands there may be old when a later read fails, until one works again", async () => {
    stubFetch({ enabled: true, readiness: READY });
    render(<CodingAgentApp />);
    await screen.findByRole("heading", { name: translations.en["codingAgent.app.projects"] });
    expect(screen.queryByTestId("coding-agent-stale")).toBeNull();
    const down = instead("/setup-api/coding-agent/status", () => json({ error: "no" }, 500));
    act(() => { window.dispatchEvent(new Event(CODING_AGENT_CHANGED_EVENT)); });
    const stale = await screen.findByTestId("coding-agent-stale");
    expect(stale).toHaveTextContent(t("codingAgent.app.noAnswer"));
    down.on = false;
    fireEvent.click(within(stale).getByRole("button", { name: t("codingAgent.app.again") }));
    await waitFor(() => expect(screen.queryByTestId("coding-agent-stale")).toBeNull());
  });

  it("calls an older task gone only when the box says so; a read that failed can be asked again", async () => {
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [SITE_PROJECT] });
    let answer: () => Response | Promise<Response> = () => json({ error: "no" }, 500);
    instead("/setup-api/coding-agent/runs?id=", () => answer());
    render(<CodingAgentApp />);
    await screen.findByRole("heading", { name: translations.en["codingAgent.app.projects"] });
    handOff("run-old00001");
    const unread = await screen.findByTestId("coding-agent-run-unread");
    expect(screen.queryByTestId("coding-agent-run-gone")).toBeNull();
    // No answer at all is no word about the task either.
    answer = () => Promise.reject(new TypeError("offline"));
    fireEvent.click(within(unread).getByRole("button", { name: t("codingAgent.app.again") }));
    await waitFor(() => expect(screen.getByTestId("coding-agent-run-unread")).toBeInTheDocument());
    answer = () => json({ run: { ...RUN, id: "run-old00001", task: "An older task" } });
    fireEvent.click(within(await screen.findByTestId("coding-agent-run-unread")).getByRole("button", { name: t("codingAgent.app.again") }));
    expect((await screen.findAllByText("An older task")).length).toBeGreaterThan(0);

    answer = () => json({ error: "There is no coding run with that id.", kind: "not_found" }, 404);
    handOff("run-old00002");
    expect(await screen.findByTestId("coding-agent-run-gone")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-agent-run-unread")).toBeNull();
  });

  it("lets a project's older tasks be shown again after another project's pushed them out", async () => {
    const run = (id: string, folder: string) => ({ ...RUN, id: `run-${id}`, task: `task ${id}`, projectId: folder, directory: `/home/clawbox/clawbox/data/code-projects/${folder}`, startedAt: RUN.startedAt - 3_600_000 });
    const SHOP = { ...SITE_PROJECT, folder: "shop", name: "My Shop", directory: "/home/clawbox/Projects/shop" };
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT, SHOP] });
    const older: Record<string, unknown[]> = {
      [SITE_PROJECT.directory]: Array.from({ length: 3 }, (_, i) => run(`site${i}`, "site")),
      [SHOP.directory]: Array.from({ length: 100 }, (_, i) => run(`shop${i}`, "shop")),
    };
    const box = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const q = new URL(input.toString(), "http://box").searchParams;
      if (!q.has("history")) return box(input, init);
      const all = older[q.get("project") ?? ""] ?? [], offset = Number(q.get("offset"));
      return json({ runs: all.slice(offset, offset + Number(q.get("limit"))), total: all.length, offset });
    }));
    render(<CodingAgentApp />);
    const activity = async (folder: string) => { await openProject(folder); await openDone(); await screen.findByTestId("coding-agent-show-older"); };
    await activity("site");
    fireEvent.click(screen.getByTestId("coding-agent-show-older"));
    const list = () => within(screen.getByTestId("coding-overview"));
    await list().findByText("task site2");
    expect(screen.queryByTestId("coding-agent-show-older")).toBeNull();
    // A hundred of the shop's: as many as the window holds.
    await activity("shop");
    for (let page = 1; page <= 5; page += 1) {
      fireEvent.click(screen.getByTestId("coding-agent-show-older"));
      await list().findByText(`task shop${page * 20 - 1}`);
    }
    await activity("site");
    expect(list().queryByText("task site2")).toBeNull();
    fireEvent.click(screen.getByTestId("coding-agent-show-older"));
    expect(await list().findByText("task site2")).toBeInTheDocument();
  });

  it("keeps the search over a list that got shorter than a search is offered for: it still narrows the list", async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ ...SITE_PROJECT, folder: `p${i}`, name: `Project ${i}`, directory: `/home/clawbox/Projects/p${i}` }));
    const all = [...many, ...many.map((p) => ({ ...p, folder: `${p.folder}b`, name: `${p.name} b`, directory: `${p.directory}b` }))];
    const projects = { directory: "/home/clawbox/Projects", projects: all };
    stubFetch({ enabled: true, readiness: READY }, [], { projects: all });
    instead("/setup-api/coding-agent/projects", () => json(projects));
    render(<CodingAgentApp />);
    await toPage("projects");
    const find = await screen.findByTestId("coding-agent-find-project");
    fireEvent.change(find.matches("input") ? find : find.querySelector("input")!, { target: { value: "Project 3" } });
    await waitFor(() => expect(screen.getByTestId("coding-agent-projects").children).toHaveLength(2));
    projects.projects = many;
    act(() => { window.dispatchEvent(new Event(CODING_AGENT_CHANGED_EVENT)); });
    await waitFor(() => expect(screen.getByTestId("coding-agent-projects").children).toHaveLength(1));
    expect(screen.getByTestId("coding-agent-find-project")).toBeInTheDocument();
  });

  it("gives the live tabs of two windows ids of their own", async () => {
    stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, status: "running", completedAt: null, summary: null }], { projects: [SITE_PROJECT] });
    render(<><CodingAgentApp /><CodingAgentApp /></>);
    await waitFor(() => expect(screen.getAllByRole("heading", { name: translations.en["codingAgent.app.projects"] })).toHaveLength(2));
    handOff(RUN.id);
    const tabs = await waitFor(() => { const both = screen.getAllByTestId("coding-agent-live-tab-browser"); expect(both).toHaveLength(2); return both; });
    expect(tabs[0].id).not.toBe(tabs[1].id);
  });
});

describe("what a task is called (TASK-4089)", () => {
  const BRIEF = "TASK-4078, repo ID-Robots/clawbox, base origin/beta (tip a03209764 or newer)";
  const NAMED = { ...RUN, task: `${BRIEF}\n\nMake the login page remember people.`, title: "Login remembers you", subtitle: "So nobody types a password every morning", acceptanceOf: null, reviewLoopOf: null };
  const row = async (id = RUN.id) => { await openRuns(); return screen.findByTestId(`coding-agent-run-row-${id}`); };

  it("is its title and subtitle, in the overview and on its page, where the whole brief stays one press away", async () => {
    stubFetch({ enabled: true, readiness: READY }, [NAMED], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    const line = await row();
    expect(line).toHaveTextContent("Login remembers you");
    expect(line).toHaveTextContent("So nobody types a password every morning");
    expect(line).not.toHaveTextContent(/TASK-4078|ID-Robots|a03209764/);
    fireEvent.click(screen.getByTestId(`coding-agent-details-${RUN.id}`));
    const page = await screen.findByTestId("coding-agent-run-page");
    expect(within(page).getByTestId("coding-agent-run-title").textContent).toBe("Login remembers you");
    expect(within(page).getByTestId("coding-agent-run-subtitle").textContent).toBe("So nobody types a password every morning");
    fireEvent.click(within(page).getByTestId("coding-agent-run-task-open"));
    expect(await screen.findByTestId("coding-agent-task-dialog-body")).toHaveTextContent(BRIEF);
  });

  it.each([
    ["only names a card, a repo and a commit", BRIEF, t("codingAgent.untitled")],
    ["goes on after them", `${BRIEF}\n\nMake the login page remember people.`, "Make the login page remember people."],
  ])("is readable, and never nothing, for a run without a title whose brief %s", async (_what, task, title) => {
    stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, task }], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    const open = within(await row()).getByTestId(`coding-agent-details-${RUN.id}`);
    expect(open.textContent).toBe(title);
    fireEvent.click(open);
    const page = await screen.findByTestId("coding-agent-run-page");
    expect(within(page).getByTestId("coding-agent-run-title").textContent).toBe(title);
    expect(within(page).getByTestId("coding-agent-run-task-open")).toBeInTheDocument();
  });

  it("is found in the history by its title, its subtitle and its card number", async () => {
    const others = Array.from({ length: 7 }, (_, i) => ({ ...RUN, id: `run-other00${i}`, task: `Something else ${i}` }));
    stubFetch({ enabled: true, readiness: READY }, [NAMED, ...others], { projects: [SITE_PROJECT] });
    render(<CodingAgentApp />);
    await toPage("finished");
    const box = await screen.findByTestId("coding-agent-find");
    for (const word of ["TASK-4078", "remembers", "every morning"]) {
      fireEvent.change(box.matches("input") ? box : within(box).getByRole("searchbox"), { target: { value: word } });
      await waitFor(() => expect(screen.getByTestId("coding-agent-runs").querySelectorAll("[data-run-id]")).toHaveLength(1));
      expect(screen.getByTestId(`coding-agent-run-row-${RUN.id}`)).toHaveTextContent("Login remembers you");
    }
  });

  it("is what a question about it says, in quotes, with the subtitle under it", async () => {
    const box = {
      id: "dec-open0001", key: "review:x", kind: "merge", reason: "reviewClean", params: { prNumber: 12, round: 1, maxRounds: 3 }, runId: RUN.id, teamId: null, taskId: null, projectId: "site",
      ask: `The pull request #12 of run ${RUN.id} is green.`, unblocks: "", askedBy: "box", choices: [{ id: "mergeNow", label: "Merge now", recommended: true }], freeText: false,
      status: "open", createdAt: Date.now() - 60_000, closedAt: null, closedReason: null, answer: null, outcome: null, effect: "reviewLoop",
    };
    const asked = { ...box, id: "dec-open0002", key: "question:x", kind: "question", reason: "runQuestion", params: {}, ask: "Which colour?", askedBy: "agent", choices: [{ id: "reply", label: "Reply", recommended: true }], freeText: true };
    stubFetch({ enabled: true, readiness: READY }, [NAMED], { projects: [SITE_PROJECT], decisions: [box, asked] });
    render(<CodingAgentApp />);
    await openProject("site");
    const inbox = await screen.findByTestId("coding-decision-inbox");
    await waitFor(() => expect(within(inbox).getByTestId("coding-decision-ask")).toHaveTextContent("“Login remembers you”"));
    expect(inbox).toHaveTextContent("“Login remembers you” asks:");
    expect(within(inbox).getAllByTestId("coding-decision-about").map((x) => x.textContent)).toEqual(["So nobody types a password every morning", "So nobody types a password every morning"]);
    expect(inbox).not.toHaveTextContent(/TASK-4078|run-k3x9q2ab/);
  });

  it("is what a question says about a run and a team the lists no longer reach (TASK-4089)", async () => {
    const entry = {
      id: "dec-open0001", key: "question:x", kind: "question", reason: "runQuestion", params: {}, runId: "run-older0001", teamId: null, taskId: null, projectId: null,
      ask: "Which colour?", unblocks: "", askedBy: "agent", choices: [{ id: "reply", label: "Reply", recommended: true }], freeText: true,
      status: "open", createdAt: Date.now() - 60_000, closedAt: null, closedReason: null, answer: null, outcome: null, effect: "tellRun",
    };
    stubFetch({ enabled: true, readiness: READY }, [RUN], { projects: [SITE_PROJECT], decisions: [entry, { ...entry, id: "dec-open0002", key: "question:y", runId: "run-older0002" }], decisionNames: { "run-older0001": { title: "The shop opens", subtitle: "People can buy" }, "run-older0002": { title: "" } } });
    render(<CodingAgentApp />);
    fireEvent.click(await screen.findByTestId("coding-waits"));
    const inbox = await screen.findByTestId("coding-decision-inbox");
    await waitFor(() => expect(inbox).toHaveTextContent("“The shop opens” asks:"));
    expect(inbox).toHaveTextContent("People can buy");
    expect(inbox).toHaveTextContent(`“${t("codingAgent.untitled")}” asks:`);
    expect(inbox).not.toHaveTextContent(/run-older/);
  });

  it("is what a question of a listed checker says about a run the lists no longer reach", async () => {
    const entry = {
      id: "dec-open0001", key: "question:x", kind: "question", reason: "runQuestion", params: {}, runId: RUN.id, teamId: null, taskId: null, projectId: null,
      ask: "Which colour?", unblocks: "", askedBy: "agent", choices: [{ id: "reply", label: "Reply", recommended: true }], freeText: true,
      status: "open", createdAt: Date.now() - 60_000, closedAt: null, closedReason: null, answer: null, outcome: null, effect: "tellRun",
    };
    stubFetch({ enabled: true, readiness: READY }, [{ ...RUN, acceptanceOf: "run-older0001" }], { projects: [SITE_PROJECT], decisions: [entry], decisionNames: { [RUN.id]: { title: "The shop opens", subtitle: "People can buy" } } });
    render(<CodingAgentApp />);
    await openProject("site");
    await waitFor(() => expect(screen.getByTestId("coding-decision-inbox")).toHaveTextContent("“The shop opens” asks:"));
    expect(screen.getByTestId("coding-decision-inbox")).toHaveTextContent("People can buy");
    expect(screen.getByTestId("coding-decision-inbox")).not.toHaveTextContent(/run-older/);
  });

  it("is a team's too, on its line and on its page", async () => {
    const team = {
      id: "team-live000001", goal: `${BRIEF}\n\nBuild the shop`, title: "People can order online", subtitle: "Until now they had to call", projectId: "site", directory: SITE_PROJECT.directory, source: "agent", status: "done",
      plannerRunId: null, branch: null, base: null, runs: [], agents: { planner: 1, workers: 1, reviewers: 0, total: 2 }, tasks: [], log: [], alerts: 0, error: null, shape: null, repoMap: null, singleRun: false, dynamic: false,
      finalReview: null, pr: null, createdAt: RUN.startedAt, updatedAt: RUN.startedAt, finishedAt: RUN.startedAt,
    };
    stubFetch({ enabled: true, readiness: READY }, [], { projects: [SITE_PROJECT] });
    const real = globalThis.fetch as typeof fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => (input.toString().startsWith("/setup-api/coding-agent/team") ? json(input.toString().includes("?id=") ? { team } : { teams: [team] }) : real(input, init))));
    render(<CodingAgentApp />);
    await openRuns();
    const line = await screen.findByTestId(`coding-team-row-${team.id}`);
    expect(line).toHaveTextContent("People can order online");
    expect(line).toHaveTextContent("Until now they had to call");
    fireEvent.click(screen.getByTestId(`coding-team-row-open-${team.id}`));
    expect((await screen.findByTestId("coding-team-goal")).textContent).toBe("People can order online");
    expect(screen.getByTestId("coding-team-subtitle").textContent).toBe("Until now they had to call");
    fireEvent.click(screen.getByTestId("coding-team-goal-open"));
    expect(await screen.findByTestId("coding-agent-task-dialog-body")).toHaveTextContent(BRIEF);
  });
});
