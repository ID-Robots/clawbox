/**
 * What the pretend box of /holiday-demo answers to Coding Agent, until it has a
 * file of its own (`app-boxes.ts` is asked first, TASK-3907). All of it invented;
 * nothing reaches a server, and a reload starts over.
 */

import type { CommitSummary, FileDiff, GitChanges } from "@/lib/coding-git";
import type { TreeFile, TreeListing } from "@/lib/coding-project-tree";

type Body = Record<string, unknown>;
const json = (body: unknown, status = 200) => Response.json(body, { status });
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const HOME = "/home/clawbox/Projects";

export function appsBox() {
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
  let runs: ReturnType<typeof run>[] = [
    run("run-tide", "tide-table", "Show high and low water for the week, and the next one in big letters", "running", 6 * MINUTE, null, { todos: [{ content: "Read the tide data", status: "completed" }, { content: "Draw the week", status: "in_progress" }, { content: "Try it on a phone", status: "pending" }] }),
    run("run-plant", "plant-watch", "Remind me which plants want water today", "completed", 3 * HOUR, 11 * MINUTE, { summary: "Plant Watch now opens on today's list, driest first. Open it from the desktop." }),
    run("run-pantry", "pantry-list", "Add a search box to the pantry list", "completed", DAY, 6 * MINUTE, { summary: "There is a search box at the top; it finds things by name and by shelf." }),
  ];
  const latest = (project: string) => { const one = runs.find((r) => r.projectId === project); return one ? { id: one.id, status: one.status, task: one.task, startedAt: one.startedAt, completedAt: one.completedAt } : null; };
  const project = (folder: string, name: string, subject: string, days: number) => ({ folder, directory: `${HOME}/${folder}`, kind: "folder", name, lastCommit: { subject, date: ago(days * DAY) }, onDesktop: folder !== "tide-table", iconUrl: null, latestRun: latest(folder), app: { name, description: null, kind: "webapp", port: null } });
  let projects = [project("tide-table", "Tide Table", "Draw the week", 0), project("plant-watch", "Plant Watch", "Open on today's list", 0.2), project("pantry-list", "Pantry List", "Search by name and shelf", 1)];
  let coding = {
    enabled: true, planGate: { allowed: true, plan: "pro", reason: null }, defaultDirectory: HOME, suggestedDirectory: HOME, ready: true, running: 1, reviewPass: true, acceptanceChecks: true, acceptanceMinFiles: 3, autoPr: false, prBodyIncludesTask: "full", autoMerge: false, maxParallelRuns: 3, minMaxParallelRuns: 1, maxMaxParallelRuns: 6, historyRetention: "standard", historyLiveKept: 200,
    readiness: { ready: true, wrapperInstalled: true, claudeInstalled: true, clawaiConnected: true, anthropicConnected: false, anthropicSource: null, codexInstalled: true, openaiConnected: false, openaiSource: null, capabilityDropAvailable: true, problems: [], providers: [] },
    generateMedia: false, finishSteps: true, realBrowser: true, teamDynamic: true, teamsAtOnce: 1, minTeamsAtOnce: 1, maxTeamsAtOnce: 3, teamsPerProject: "one", fixRounds: 2, minFixRounds: 0, maxFixRounds: 5, fixRoundsByProject: {}, reviewBots: [], defaultReviewBots: [], allowRules: [], maxAllowRules: 50, injectSecrets: true, gitAuthorName: null, gitAuthorEmail: null, maxGitAuthorChars: 120, harnessCommand: "", maxTaskChars: 8000,
    provider: "clawbox-ai", providers: ["clawbox-ai", "anthropic", "openai"], connectedProviders: ["clawbox-ai"], cloudAiLocked: false, localEngineModel: null, effort: "high", effortLevels: ["low", "medium", "high"], roleModels: [], roleModelMap: {}, projectFolders: [HOME], maxTurns: 200, runIdleTimeoutMs: 600_000, setupComplete: true,
  };


  // ── What a project holds, and what was changed in it ──
  const FILES: Record<string, string> = {
    "index.html": '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8">\n    <title>Sample</title>\n    <link rel="stylesheet" href="style.css">\n  </head>\n  <body>\n    <main id="app"></main>\n    <script src="app.js"></script>\n  </body>\n</html>\n',
    "style.css": "main {\n  max-width: 640px;\n  margin: 0 auto;\n  font: 16px/1.5 system-ui;\n}\n", "app.js": 'const app = document.getElementById("app");\n\nfunction draw(list) {\n  app.replaceChildren(...list.map((one) => {\n    const row = document.createElement("p");\n    row.textContent = one.name;\n    return row;\n  }));\n}\n\ndraw([{ name: "First" }, { name: "Second" }]);\n',
    "README.md": "# Sample project\n\nMade for this demo.\n",
  };
  const diffOf = (path: string): FileDiff => ({ path, truncated: false, binary: false, diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,4 +1,6 @@\n ${(FILES[path] ?? "").split("\n")[0]}\n+// Shows the next one in big letters\n+// and the week under it\n` });
  const changed: GitChanges = { files: [{ path: "app.js", status: "modified", additions: 38, deletions: 6 }, { path: "style.css", status: "modified", additions: 12, deletions: 2 }], additions: 50, deletions: 8, truncated: false, available: true };
  const log: CommitSummary[] = [["Open on today's list", 5 * HOUR], ["Bigger letters on a phone", DAY], ["First version", 6 * DAY]].map(([subject, from], i) => ({ sha: String(i + 3).repeat(40), subject: String(subject), date: ago(Number(from)) }));

  let secrets = [{ name: "TIDE_API_KEY", scope: "tide-table", createdAt: ago(20 * DAY), updatedAt: ago(20 * DAY), inject: true, readable: true }];
  let clean = { enabled: true, retentionDays: 14 };
  let lastPass = { at: ago(9 * HOUR), removed: 2, trashed: 0, pruned: 1, failed: 0, kept: 1, freedBytes: 184_000_000 };
  let rules: unknown[] = [];
  const folders = new Map<string, { folder: string; base?: string }[]>();
  const picked = new Map<string, string[]>();
  let github = { connected: true, login: "sample", available: true };
  let claude = { connected: false, hasKey: false, hasLogin: false, source: null as string | null };
  let gpt = { connected: false, hasKey: false, hasLogin: false, source: null as string | null, status: "disconnected", limitedUntil: null, codexInstalled: true, login: null as object | null };
  let n = 0;
  const settle = (id: string, more: Body) => { runs = runs.map((one) => (one.id === id ? { ...one, ...more } : one)); return runs.find((one) => one.id === id) ?? null; };
  /** A run started here works for a while and ends well, so that its page can be watched. */
  const begin = (task: string, folder: string) => {
    const id = `run-demo-${++n}`, at = Date.now();
    const one = { ...run(id, folder, task, "running", 0, null, { todos: [{ content: "Read what is there", status: "in_progress" }, { content: "Write it", status: "pending" }, { content: "Try it", status: "pending" }], numTurns: 1, tokensUsed: 4_200, filesTouched: [], commandsRun: 0 }), startedAt: at, progress: ["Read index.html"], progressAt: [at] };
    runs = [one, ...runs];
    setTimeout(() => { if (runs.some((r) => r.id === id && r.status === "running")) settle(id, { todos: [{ content: "Read what is there", status: "completed" }, { content: "Write it", status: "in_progress" }, { content: "Try it", status: "pending" }], numTurns: 6, tokensUsed: 31_000, filesTouched: ["app.js"], progress: ["Read index.html", "Edit app.js"], progressAt: [at, at + 9_000] }); }, 9_000);
    setTimeout(() => { if (runs.some((r) => r.id === id && r.status === "running")) settle(id, { status: "completed", completedAt: Date.now(), todos: [], numTurns: 11, tokensUsed: 52_000, filesTouched: ["app.js", "style.css"], commandsRun: 3, summary: "Done. This is what the end of a run looks like in this demo; nothing was built." }); }, 26_000);
    return one;
  };
  const says = () => ({ ...coding, allowRules: rules, running: runs.filter((one) => one.status === "running").length });

  /** Null: not one of these apps' questions. */
  return async (method: string, url: URL, body: Body = {}): Promise<Response | null> => {
    const q = url.searchParams, get = method === "GET";
    if (!url.pathname.startsWith("/setup-api/coding-agent/")) return null;
    if (!get) await new Promise((go) => setTimeout(go, 450));
    const id = String(body.runId ?? body.id ?? q.get("runId") ?? q.get("id") ?? "");
    const project = String(body.project ?? q.get("project") ?? (String(q.get("directory") ?? body.directory ?? "").split("/").pop() || projects[0]?.folder));
    switch (url.pathname.slice("/setup-api/coding-agent/".length)) {
      case "status": return json(says());
      case "enable": case "settings": { const { apply: _apply, ...patch } = body; void _apply; coding = { ...coding, ...patch, ready: patch.enabled !== false }; return json(says()); }
      case "reset": runs = []; return json({ ...says(), clearedRuns: 3 });
      case "runs":
        if (!get) { runs = runs.filter((one) => one.status === "running"); return json({ ok: true, cleared: 2 }); }
        return json(id ? { run: runs.find((one) => one.id === id) ?? null, runs: runs.filter((one) => one.id === id) } : { runs: q.get("history") ? [] : runs, starting: [], total: 0, hasMore: false });
      case "run": { const was = runs.find((one) => one.id === body.resumeRunId); return json({ run: begin(was ? was.task : String(body.task ?? "Something new"), was?.projectId ?? (String(body.projectId ?? body.directory ?? "").split("/").pop() || "tide-table")) }, 202); }
      case "stop": case "kill": return json({ run: settle(id, { status: "stopped", completedAt: Date.now(), todos: [] }) });
      case "pause": return json({ run: settle(id, { status: "paused", resumable: true, pauseReason: null }) });
      case "resume": case "start": return json({ run: settle(id, { status: "running", resumable: false, completedAt: null }) });
      case "message": return json({ ok: true, delivered: true });
      case "acceptance": case "draft": case "worktree": return json({ ok: true, run: runs.find((one) => one.id === id) ?? null });
      case "projects": return json({ directory: HOME, projects });
      case "projects/delete": {
        const one = projects.find((p) => p.folder === (body.folder ?? q.get("folder"))) ?? projects[0];
        if (get) return json({ folder: one.folder, kind: "folder", name: one.name, directory: one.directory, size: { bytes: 412_000, files: 9, truncated: false }, unsaved: { dirty: [], dirtyCount: 0, dirtyTruncated: false, unpushed: 0, stashes: 0, reason: null }, liveRuns: [], secretNames: [], runCount: 1, retentionDays: 30, retentionMax: 20, trashCount: 0, wouldPurge: [], refusal: null });
        projects = projects.filter((p) => p !== one);
        return json({ ok: true, folder: one.folder, trashed: true, trashPath: `~/.trash/${one.folder}`, retentionDays: 30 });
      }
      case "projects/desktop": projects = projects.map((one) => (one.directory === body.directory ? { ...one, onDesktop: true } : one)); return json({ ok: true, folder: project, url: "about:blank" });
      case "project-folders": {
        const now = folders.get(project) ?? [], folder = String(body.folder ?? "");
        if (!get) folders.set(project, body.action === "remove" ? now.filter((one) => one.folder !== folder) : [...now, { folder }]);
        return json({ project, folders: folders.get(project) ?? [] });
      }
      case "mcp-servers": if (!get) picked.set(project, Array.isArray(body.servers) ? body.servers.map(String) : Array.isArray(body.selected) ? body.selected.map(String) : []); return json({ selected: picked.get(project) ?? [], unreadable: [], options: [{ id: "clawbox", kind: "clawbox", transport: "stdio", usable: true }, { id: "home-assistant", kind: "harness", harness: "openclaw", transport: "http", usable: true }] });
      case "team": return json({ teams: [] });
      case "team/stop": return json({ team: null });
      case "git": {
        if (!get) { if (body.action === "disconnect") github = { ...github, connected: false, login: "" }; return json({ ...github, ok: true }); }
        if (!q.has("projectId") && !q.has("directory") && !q.has("project")) return json(github);
        if (q.has("changes")) return json({ changes: changed, log });
        if (q.has("diff")) return json({ diff: diffOf(q.get("diff") ?? "app.js") });
        return json({ git: { branch: "main", commits: 14, remote: null, lastCommit: { subject: log[0].subject, date: log[0].date } } });
      }
      case "github-login": if (body.action === "poll" || body.action === "status") { github = { ...github, connected: true, login: "sample" }; return json({ status: "connected", ...github }); } return json({ userCode: "DEMO-1234", verificationUri: "https://github.com/login/device", expiresIn: 900, interval: 5, status: "pending" });
      case "tree": {
        const file = q.get("file") ?? (get ? null : String(body.path ?? ""));
        if (!get && file) FILES[file] = String(body.content ?? "");
        if (file) return FILES[file] === undefined ? json({ error: "No such file in the project" }, 404) : json({ file: { path: file, content: FILES[file], size: FILES[file].length, truncated: false, binary: false } satisfies TreeFile });
        return json({ listing: { path: "", truncated: false, entries: Object.entries(FILES).map(([name, text]) => ({ name, type: "file", size: text.length, modified: iso(5 * HOUR) })) } satisfies TreeListing });
      }
      case "secrets": {
        if (method === "DELETE") secrets = secrets.filter((one) => one.name !== (body.name ?? q.get("name")));
        else if (!get && typeof body.injectSecrets === "boolean") coding = { ...coding, injectSecrets: body.injectSecrets };
        else if (!get && typeof body.name === "string") secrets = [...secrets.filter((one) => one.name !== body.name), { name: body.name, scope: String(body.scope ?? "global"), createdAt: Date.now(), updatedAt: Date.now(), inject: body.inject !== false, readable: true }];
        return json({ secrets, max: 50, maxValueChars: 8000, injectSecrets: coding.injectSecrets });
      }
      case "secrets/import": return json({ keys: [], names: [] });
      case "permissions": if (!get) { rules = method === "DELETE" ? [] : Array.isArray(body.allowRules) ? body.allowRules : body.rule ? [...rules, body.rule] : rules; return json(says()); } return json({ allowRules: rules, maxAllowRules: 50, sharedInputsDir: `${HOME}/.inputs` });
      case "history": return json({ mode: coding.historyRetention, liveKept: 200, counts: { live: runs.length, older: 41 }, usage: { runsFile: 480_000, olderRuns: 3_100_000, evidence: 12_400_000, inputs: 900_000, streams: 5_200_000, transcripts: 18_000_000, total: 40_080_000, truncated: false }, disk: { freeBytes: 441_000_000_000, totalBytes: 503_000_000_000, minFreeBytes: 2_000_000_000, low: false }, transcripts: [] });
      case "janitor": {
        if (!get && body.action === "clean") { lastPass = { at: Date.now(), removed: 1, trashed: 0, pruned: 0, failed: 0, kept: 1, freedBytes: 22_000_000 }; return json({ result: lastPass, lastPass }); }
        if (!get) { clean = { ...clean, ...body as typeof clean }; return json({ settings: clean }); }
        return json({ settings: clean, limits: { minRetentionDays: 1, maxRetentionDays: 90 }, lastPass, running: false, ...(q.has("plan") ? { plan: { projectFolder: HOME, entries: [{ path: `${HOME}/tide-table-copy`, kind: "copy", branch: "week-view", action: "trash", reason: "merged", idleDays: 21 }, { path: `${HOME}/plant-watch-wt`, kind: "worktree", branch: "bigger-letters", action: "keep", reason: "recent", idleDays: 2 }] } } : {}) });
      }
      case "anthropic": if (!get) claude = method === "DELETE" ? { connected: false, hasKey: false, hasLogin: false, source: null } : { connected: true, hasKey: true, hasLogin: false, source: "key" }; coding = { ...coding, connectedProviders: ["clawbox-ai", ...(claude.connected ? ["anthropic"] : []), ...(gpt.connected ? ["openai"] : [])] }; return json({ ...claude, verified: claude.connected });
      case "openai": if (!get) gpt = method === "DELETE" ? { ...gpt, connected: false, hasKey: false, source: null, status: "disconnected" } : { ...gpt, connected: true, hasKey: true, source: "key", status: "connected" }; return json({ ...gpt, verified: gpt.connected });
      case "claude-install": return json({ ok: true, success: true });
      case "decisions": return json({ decisions: [], items: [], open: 0 });
      case "run-notes": return json({ notes: [] });
      default: return null;
    }
  };
}
