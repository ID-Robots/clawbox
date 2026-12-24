import { applyOps, blankDoc, type CanvasContent, type ClawdleDoc, type History } from "@/lib/clawdle/model";

/**
 * What the pretend box of /holiday-demo answers to the apps that have no file of
 * their own yet (`app-boxes.ts` is asked first, TASK-3907): Coding Agent, Live
 * activity, the browser windows and Clawdle. All of it invented;
 * nothing reaches a server, and a reload starts over.
 */

type Body = Record<string, unknown>;
const json = (body: unknown, status = 200) => Response.json(body, { status });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const HOME = "~/Projects";

function drawing(): ClawdleDoc {
  const doc = blankDoc("garden-plan", { title: "Garden plan", width: 960, height: 560 });
  const box = (id: string, x: number, y: number, width: number, height: number, color: string) => ({ op: "add", object: { id, type: "rect", rect: { x, y, width, height }, color, strokeWidth: 4 } });
  const word = (id: string, x: number, y: number, text: string) => ({ op: "add", object: { id, type: "text", at: { x, y }, text, color: "#111827", strokeWidth: 4, fontSize: 26 } });
  const ops = [box("bed", 80, 90, 360, 180, "#16a34a"), word("bed-name", 110, 130, "Tomatoes"), box("shed", 560, 90, 300, 220, "#ea580c"), word("shed-name", 600, 130, "Shed"), box("path", 80, 340, 780, 90, "#2563eb"), word("path-name", 110, 372, "Path, 80 cm")];
  const done = applyOps(doc, ops);
  return done.ok ? done.doc : doc;
}

/** The one drawing: for the window that asks, and for the line (`EventSource`) that window follows it on. */
const canvas = { doc: null as ClawdleDoc | null, history: undefined as History<CanvasContent> | undefined, lines: new Set<DrawingLine>() };
const canvasNow = () => ({ doc: (canvas.doc ??= drawing()), canUndo: !!canvas.history?.past.length, canRedo: !!canvas.history?.future.length });
export class DrawingLine {
  readyState = 1;
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  private heard = new Map<string, Set<(e: MessageEvent) => void>>();
  constructor(readonly url: string) { canvas.lines.add(this); setTimeout(() => { this.onopen?.(new Event("open")); this.tell(); }, 30); }
  tell(): void { for (const cb of this.heard.get("doc") ?? []) cb(new MessageEvent("doc", { data: JSON.stringify(canvasNow()) })); }
  addEventListener(name: string, cb: (e: MessageEvent) => void): void { this.heard.set(name, (this.heard.get(name) ?? new Set()).add(cb)); }
  removeEventListener(name: string, cb: (e: MessageEvent) => void): void { this.heard.get(name)?.delete(cb); }
  close(): void { this.readyState = 2; canvas.lines.delete(this); }
}

export function appsBox(harness: "openclaw" | "hermes") {
  const start = Date.now();
  const ago = (ms: number) => start - ms;
  const iso = (ms: number) => new Date(ago(ms)).toISOString();

  // ── Coding Agent ──
  const run = (id: string, project: string, task: string, status: string, from: number, took: number | null, more: Body = {}) => ({
    id, task, directory: `${HOME}/${project}`, projectId: project, source: "agent", status, startedAt: ago(from), completedAt: took === null ? null : ago(from - took), sessionId: `demo-${id}`, model: "deepseek-v4-flash", provider: "clawbox-ai", requestedModel: null, modelRole: null, anthropicAccount: null, accountSwitches: [],
    summary: null, error: null, numTurns: 24, filesTouched: ["index.html", "style.css", "app.js"], commandsRun: 11, reviewOf: null, acceptanceOf: null, team: null, readOnly: false, extraBrief: null, pr: null, review: null, reviewLoopOf: null, reviewRound: null, permissionDenials: 0, deniedActions: [], denials: [], worktreeHints: 0, allowRules: [], inputs: null, secretNames: [],
    effort: "high", subagentsActive: 0, activeSubagents: [], subagents: [], subagentsTotal: 0, commit: null, headAtStart: null, subagentsByType: {}, modelsUsed: ["deepseek-v4-flash"], maxTurns: 200, tokensUsed: 184_200, tokenBreakdown: { input: 160_000, output: 24_200, cacheRead: 0, cacheWrite: 0 }, spawnTokens: [], thinkingTokens: 0, lastActivityAt: Date.now(), retries: 0,
    resumable: false, failureKind: null, pauseReason: null, progress: ["Read index.html", "Edit app.js", "Bash npm test"], progressAt: [ago(from - 60_000), ago(from - 120_000), ago(from - 180_000)], todos: [], exitCode: 0, media: { images: 0, audio: 0 }, reviewPass: false, acceptance: null, visual: null, mediaGenerated: { images: 0, audio: 0 }, pgid: null, unit: null, streamOffset: 0, leftover: false, commitError: null, worktree: null, deliverable: null, deliverableCheck: null, finishSteps: null, attempts: [], messages: [], artifacts: [], ...more,
  });
  const runs = [
    run("run-tide", "tide-table", "Show high and low water for the week, and the next one in big letters", "running", 6 * MINUTE, null, { todos: [{ content: "Read the tide data", status: "completed" }, { content: "Draw the week", status: "in_progress" }, { content: "Try it on a phone", status: "pending" }] }),
    run("run-plant", "plant-watch", "Remind me which plants want water today", "completed", 3 * HOUR, 11 * MINUTE, { summary: "Plant Watch now opens on today's list, driest first. Open it from the desktop." }),
    run("run-pantry", "pantry-list", "Add a search box to the pantry list", "completed", DAY, 6 * MINUTE, { summary: "There is a search box at the top; it finds things by name and by shelf." }),
  ];
  const latest = (project: string) => { const one = runs.find((r) => r.projectId === project); return one ? { id: one.id, status: one.status, task: one.task, startedAt: one.startedAt, completedAt: one.completedAt } : null; };
  const project = (folder: string, name: string, subject: string, days: number) => ({ folder, directory: `${HOME}/${folder}`, kind: "folder", name, lastCommit: { subject, date: ago(days * DAY) }, onDesktop: folder !== "tide-table", iconUrl: null, latestRun: latest(folder), app: { name, description: null, kind: "webapp", port: null } });
  const projects = [project("tide-table", "Tide Table", "Draw the week", 0), project("plant-watch", "Plant Watch", "Open on today's list", 0.2), project("pantry-list", "Pantry List", "Search by name and shelf", 1)];
  const coding = {
    enabled: true, planGate: { allowed: true, plan: "pro", reason: null }, defaultDirectory: HOME, suggestedDirectory: HOME, ready: true, running: 1, reviewPass: true, acceptanceChecks: true, acceptanceMinFiles: 3, autoPr: false, prBodyIncludesTask: "full", autoMerge: false, maxParallelRuns: 3, minMaxParallelRuns: 1, maxMaxParallelRuns: 6, historyRetention: "keep", historyLiveKept: 200,
    readiness: { ready: true, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, anthropicConnected: false, anthropicSource: null, codexInstalled: true, openaiConnected: false, openaiSource: null, capabilityDropAvailable: true, problems: [], providers: [] },
    generateMedia: false, finishSteps: true, realBrowser: true, teamDynamic: true, teamsAtOnce: 1, minTeamsAtOnce: 1, maxTeamsAtOnce: 3, teamsPerProject: "one", fixRounds: 2, minFixRounds: 0, maxFixRounds: 5, fixRoundsByProject: {}, reviewBots: [], defaultReviewBots: [], allowRules: [], maxAllowRules: 50, injectSecrets: true, gitAuthorName: null, gitAuthorEmail: null, maxGitAuthorChars: 120, harnessCommand: "", maxTaskChars: 8000,
    provider: "clawbox-ai", providers: ["clawbox-ai", "anthropic", "openai"], connectedProviders: ["clawbox-ai"], cloudAiLocked: false, localEngineModel: null, effort: "high", effortLevels: ["low", "medium", "high"], roleModels: [], roleModelMap: {}, projectFolders: [HOME], maxTurns: 200, runIdleTimeoutMs: 600_000, setupComplete: true,
  };

  /** Null: not one of these apps' questions. */
  return async (method: string, url: URL, body: Body): Promise<Response | null> => {
    const path = url.pathname, q = url.searchParams, get = method === "GET";
    if (path === "/setup-api/clawdle" || path.startsWith("/setup-api/clawdle/")) {
      const { doc } = canvasNow();
      if (path.endsWith("/ops")) {
        const done = applyOps(doc, body.ops, { history: canvas.history });
        if (!done.ok) return json({ error: "That cannot be drawn." }, 400);
        canvas.doc = done.doc;
        canvas.history = done.history;
        for (const line of canvas.lines) line.tell();
        return json({ rev: done.doc.rev, applied: done.applied });
      }
      return json(path === "/setup-api/clawdle" ? { current: doc.id, canvases: [{ id: doc.id, title: doc.title, updatedAt: ago(HOUR), objects: doc.objects.length }], doc } : canvasNow());
    }
    switch (path) {
      case "/setup-api/coding-agent/status": return json(coding);
      case "/setup-api/coding-agent/runs": { const id = q.get("id"); return json(id ? { run: runs.find((one) => one.id === id) ?? null, runs: runs.filter((one) => one.id === id) } : { runs: q.get("history") ? [] : runs, starting: [] }); }
      case "/setup-api/coding-agent/projects": return json({ directory: HOME, projects });
      case "/setup-api/coding-agent/team": return json({ teams: [] });
      case "/setup-api/coding-agent/git": return json(q.has("project") || q.has("directory") ? { branch: "main", commits: 14, remote: null, lastCommit: { subject: "Open on today's list", date: ago(5 * HOUR) } } : { connected: true, login: "sample", available: true });
      case "/setup-api/coding-agent/decisions": return json({ decisions: [], items: [], open: 0 });
      case "/setup-api/coding-agent/run-notes": return json({ notes: [] });

      case "/setup-api/activity": return json({ runtime: harness, sources: { gateway: "ok", coding: "ok", tasks: "ok", automations: "ok" }, rows: [
        { id: "coding:run-tide", kind: "coding", runtime: harness, agent: "deepseek-v4-flash", title: "Tide Table: show high and low water for the week", state: "running", step: "Drawing the week", startedAt: ago(6 * MINUTE), stop: { kind: "run", runId: "run-tide" } },
        { id: "automations:morning", kind: "automation", runtime: harness, agent: "main", title: "Morning summary", state: "running", step: "Reading the calendar", startedAt: ago(40_000), stop: null },
      ] });

      case "/setup-api/browser/manage": return json({ chromium: { installed: true, path: "google-chrome", version: "148.0", serviceSafe: true }, browser: { running: true, cdpReady: true, shared: true }, sharedWithAssistant: true, enabled: true, alwaysOn: false, ownProfile: false, setupComplete: true, autoOpen: false, startUrl: "https://example.com" });
      // There is no second screen behind a page of a demo: the window says so, as it does on a box without one.
      case "/setup-api/vnc": return json({ available: false, error: "This demo has no remote screen to show. On a ClawBox it stands here." });
      default: return null;
    }
  };
}
