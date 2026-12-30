import { expect, test } from "./helpers/coverage";
import { installClawboxMocks } from "./helpers/clawbox";

// The Coding Agent app's project page and run page, on a real desktop against
// a mocked device: one conversation with its message box, the overview beside
// it, the project's files and changes in its Context, and a live run opened in
// the same pane with its timeline, terminal and browser. The routes the workspace reads are answered here
// rather than in the shared helper, because this is the only spec that walks
// them and the helper's device has no projects on purpose.

const PROJECT = {
  folder: "site",
  directory: "/home/clawbox/projects/site",
  kind: "folder",
  name: "My Site",
  lastCommit: { subject: "Coding agent: add a dark mode toggle", date: Date.now() - 3600_000 },
  onDesktop: false,
  latestRun: null,
};

const RUN = {
  id: "run-e2e00001",
  task: "Add a dark mode toggle",
  directory: PROJECT.directory,
  projectId: null,
  source: "agent",
  status: "running",
  startedAt: Date.now() - 60_000,
  completedAt: null,
  summary: null,
  error: null,
  numTurns: 2,
  filesTouched: [],
  permissionDenials: 0,
  progress: ["$ npm test"],
  transcriptPath: "/home/clawbox/.claude-ds/projects/x/s.jsonl",
};

/** Every save the editor sent, as the route's PUT received it. */
const saves: unknown[] = [];

test.beforeEach(async ({ page }) => {
  await installClawboxMocks(page, {
    initialSetup: {
      setup_complete: true,
      wifi_configured: true,
      update_completed: true,
      password_configured: true,
      local_ai_configured: true,
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
      ai_model_configured: true,
      telegram_configured: false,
    },
  });
  // Registered after the helper's catch-all, so these answer first. The
  // helper's device has the agent switched off and its setup unfinished,
  // which lands the app on its wizard; this one is on, ready and set up.
  await page.route("**/setup-api/coding-agent/status*", (route) =>
    route.fulfill({ json: {
      enabled: true, ready: true, running: 0, setupComplete: true,
      readiness: { ready: true, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, problems: [] },
      harnessCommand: "claude-ds", maxTaskChars: 4000, defaultDirectory: "/home/clawbox/projects",
      effort: "ultracode", effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"], reviewPass: false,
    } }));
  await page.route("**/setup-api/coding-agent/projects*", (route) =>
    route.fulfill({ json: { directory: "/home/clawbox/projects", projects: [PROJECT] } }));
  await page.route("**/setup-api/coding-agent/runs*", (route) => route.fulfill({ json: { runs: [RUN] } }));
  await page.route("**/setup-api/coding-agent/tree*", (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { file: string; content: string };
      saves.push(body);
      return route.fulfill({ json: { file: { path: body.file, size: body.content.length } } });
    }
    const file = url.searchParams.get("file");
    if (file !== null) {
      return route.fulfill({ json: { file: { path: file, content: "<h1>Hi</h1>\n<p>there</p>\n", size: 24, truncated: false, binary: false } } });
    }
    const p = url.searchParams.get("path") ?? "";
    const entries = p === ""
      ? [{ name: "src", type: "directory", size: null, modified: null }, { name: "index.html", type: "file", size: 24, modified: null }]
      : [{ name: "app.js", type: "file", size: 3, modified: null }];
    return route.fulfill({ json: { listing: { path: p, truncated: false, entries } } });
  });
  await page.route("**/setup-api/coding-agent/git?*", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("diff")) {
      return route.fulfill({ json: { diff: { path: "index.html", diff: "@@ -1 +1 @@\n-<h1>Hello</h1>\n+<h1>Hi</h1>", truncated: false, binary: false } } });
    }
    if (url.searchParams.has("changes")) {
      return route.fulfill({ json: {
        changes: { available: true, truncated: false, additions: 1, deletions: 1, files: [{ path: "index.html", status: "modified", additions: 1, deletions: 1 }] },
        log: [{ sha: "a".repeat(40), subject: "Coding agent: add a dark mode toggle", date: Date.now() - 3600_000 }],
      } });
    }
    return route.fulfill({ json: { git: { branch: "main", commits: 3, remote: null, lastCommit: PROJECT.lastCommit } } });
  });
});

test("a project's page carries its conversation and overview, its files read-only and its changes, and a run opens beside the conversation with its live view", async ({ page }) => {
  saves.length = 0;
  const told: unknown[] = [];
  await page.route("**/setup-api/coding-agent/message", (route) => { told.push(route.request().postDataJSON()); return route.fulfill({ json: { delivery: "after_tool_call" } }); });
  await page.goto("/");
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  await page.getByTestId("shelf-app-coding").click();
  const win = page.getByTestId("chrome-window-coding");
  await expect(win).toBeVisible();

  // The app opens on what is running now, the projects one tab away: a lean row, no folder path on it.
  await expect(win.getByTestId("coding-tab-now")).toHaveAttribute("aria-selected", "true");
  await win.getByTestId("coding-tab-projects").click();
  const row = win.getByTestId("coding-agent-project-site");
  await expect(row).toContainText("My Site");
  await expect(row).not.toContainText(PROJECT.directory);
  await row.click();

  // The project page: the conversation, and the overview beside it with the run at work.
  const project = win.getByTestId("coding-agent-project-page");
  await expect(project).toBeVisible();
  await expect(project.getByRole("heading", { name: "My Site" })).toBeVisible();
  await expect(win.getByTestId("coding-talk")).toBeVisible();
  await expect(win.getByTestId("coding-pane-overview")).toHaveAttribute("aria-selected", "true");
  await expect(win.getByTestId("coding-agent-live-run-run-e2e00001")).toBeVisible();
  // Its one message box says what Send does before it is pressed; a word to the
  // run at work goes to that run, and a half-written one stays.
  const box = win.getByTestId("coding-write-text");
  await box.fill("Use the darker orange");
  await expect(win.getByTestId("coding-write-says")).toContainText("Send starts one agent");
  await win.getByTestId("coding-write-way").selectOption("tell:run-e2e00001");
  await box.press("Enter");
  await expect.poll(() => told).toEqual([{ runId: "run-e2e00001", text: "Use the darker orange" }]);
  await expect(box).toHaveValue("");
  await box.fill("And the footer");

  // The files and the changes are a page of the Context, with where the work is kept.
  await win.getByTestId("coding-pane-context").click();
  await win.getByTestId("coding-project-context-files").click();
  await expect(win.getByTestId("coding-agent-git-info")).toContainText("main");
  await expect(win.getByTestId("coding-agent-workspace-files")).toHaveAttribute("aria-selected", "true");
  // The folder is text in the Files header — no copy button, no input.
  await expect(win.getByTestId("coding-agent-project-path")).toContainText(PROJECT.directory);
  const tree = win.getByTestId("coding-agent-file-tree");
  await expect(tree.getByTestId("coding-agent-tree-src")).toBeVisible();
  await tree.getByTestId("coding-agent-tree-src").click();
  await expect(tree.getByTestId("coding-agent-tree-src/app.js")).toBeVisible();
  await tree.getByTestId("coding-agent-tree-index.html").click();
  await expect(win.getByTestId("coding-agent-file-view")).toContainText("<p>there</p>");
  // The file opens READ-ONLY, coloured as HTML: no textarea, no Save — the
  // Files app edits (Open in Files), and the tree route's PUT is never sent.
  const editor = win.getByTestId("coding-agent-file-editor");
  await expect(editor).toHaveAttribute("data-language", "markup");
  await expect(editor.locator(".tok-tag").first()).toBeVisible();
  await expect(win.getByTestId("coding-agent-file-editor-input")).toHaveCount(0);
  await expect(win.getByTestId("coding-agent-file-save")).toHaveCount(0);
  await expect(win.getByTestId("coding-agent-open-in-files")).toBeVisible();
  expect(saves).toEqual([]);

  // Changes: the working tree while the run works, stepped with Newer / Older
  // rather than a picker.
  await win.getByTestId("coding-agent-workspace-changes").click();
  await expect(win.getByTestId("coding-agent-change-totals")).toContainText("Files changed: 1");
  await expect(win.getByTestId("coding-agent-change-label")).toContainText("Uncommitted changes");
  await expect(win.getByTestId("coding-agent-change-newer")).toBeDisabled();
  await expect(win.getByTestId("coding-agent-change-older")).toBeEnabled();
  await expect(win.getByTestId("coding-agent-change-picker")).toHaveCount(0);
  await win.getByTestId("coding-agent-change-index.html").click();
  const diff = win.getByTestId("coding-agent-diff");
  await expect(diff).toContainText("+<h1>Hi</h1>");
  await expect(diff.locator("[data-diff-line=del]")).toHaveText("-<h1>Hello</h1>");

  // The run, from the overview, opens in the same pane: the conversation stays beside it.
  await win.getByTestId("coding-pane-back").click();
  await win.getByTestId("coding-pane-overview").click();
  await win.getByTestId("coding-agent-live-open-run-run-e2e00001").click();
  const runPage = win.getByTestId("coding-agent-run-page");
  await expect(runPage).toBeVisible();
  await expect(win.getByTestId("coding-agent-crumb-project")).toHaveText("My Site");
  await expect(box).toBeVisible();
  await expect(box).toHaveValue("And the footer");
  // The live card: the timeline first, the terminal and the browser one tab away.
  const liveCard = win.getByTestId("coding-agent-live-card");
  await expect(liveCard).toHaveAttribute("data-tab", "timeline");
  await expect(win.getByTestId("coding-agent-run-activity")).toBeVisible();
  await win.getByTestId("coding-agent-live-tab-terminal").click();
  await expect(win.getByTestId("coding-agent-run-terminal")).toBeVisible();
  await win.getByTestId("coding-agent-live-tab-browser").click();
  await expect(win.getByTestId("coding-agent-browser-preview")).toBeVisible();
  await expect(win.getByTestId("coding-agent-open-vnc")).toBeVisible();

  // The way back leads to the overview, and from the project to the projects.
  await win.getByTestId("coding-pane-back").click();
  await expect(runPage).toHaveCount(0);
  await expect(win.getByTestId("coding-overview")).toBeVisible();

  // A conversation longer than the window scrolls by itself: nothing in it stretches the frame around it.
  for (let i = 0; i < 8; i++) { await box.fill("What works now?"); await win.getByTestId("coding-write-send").click(); }
  const log = win.getByTestId("coding-talk-log");
  await expect.poll(() => log.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(200);
  expect(await win.locator(".k-frame").evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);

  await win.getByTestId("coding-agent-panel-back").click();
  await expect(win.getByTestId("coding-agent-project-site")).toBeVisible();
});
