import { applyOps, blankDoc, type CanvasContent, type ClawdleDoc, type History } from "@/lib/clawdle/model";

/**
 * What the pretend box of /holiday-demo answers to the apps beside the chat and
 * Settings (TASK-3907), so that every window opens for real. All of it invented;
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

  // ── ClawKeep ──
  const schedule = { enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0, retentionKeepLast: 14 };
  let snapshots = [
    { name: "box-backup-12", size_bytes: 1_840_220_118, last_modified_ms: ago(8 * HOUR), label: null as string | null, locked: false },
    { name: "box-backup-11", size_bytes: 1_838_004_502, last_modified_ms: ago(8 * HOUR + DAY), label: null, locked: false },
    { name: "box-backup-07", size_bytes: 1_702_118_004, last_modified_ms: ago(9 * DAY), label: "Before the new kitchen app", locked: true },
  ];
  let backingUp = 0;
  const keep = () => {
    const running = backingUp > 0 && Date.now() - backingUp < 9_000;
    if (backingUp && !running) { backingUp = 0; snapshots = [{ name: `box-backup-${12 + snapshots.length}`, size_bytes: 1_841_900_220, last_modified_ms: Date.now(), label: null, locked: false }, ...snapshots]; }
    const total = 184_000_000;
    return {
      paired: true, setupComplete: true, configured: true, server: "https://example.com", lastBackupAtMs: snapshots[0]?.last_modified_ms ?? 0, lastHeartbeatAtMs: snapshots[0]?.last_modified_ms ?? 0, lastHeartbeatStatus: running ? "running" : "idle",
      currentStep: running ? "uploading" : "", currentStepAtMs: running ? backingUp : 0, cloudBytes: snapshots.reduce((sum, one) => sum + one.size_bytes, 0), snapshotCount: snapshots.length, uploadBytesTotal: running ? total : 0, uploadBytesDone: running ? Math.min(total, ((Date.now() - backingUp) / 9_000) * total) : 0, uploadStartedAtMs: running ? backingUp : 0,
      openclawInstalled: true, daemonInstalled: true, agent: harness, archiverReady: true, backupContainsCredentials: true, schedule, nextRunAtMs: start + 5 * HOUR, scheduleArmedAtMs: ago(40 * DAY), encryptionConfigured: true, leftOutCount: 0, leftOutBytes: 0, largeArchives: [], skippedLinks: [], skippedLinkCount: 0, lastRefusal: null,
    };
  };

  // ── Hermes' skills ──
  const skills = ([["read-mail", "Read mail", "Goes through the inbox and says what matters.", "builtin"], ["day-plan", "Day plan", "Puts the day in order from your calendar.", "builtin"], ["weather-glance", "Weather Glance", "Ask about the weather anywhere and get it in one line.", "hub"], ["water-herbs", "Water the herbs", "Knows which pot is due, every third day.", "local"]] as const)
    .map(([id, name, description, origin]) => ({ id, name, description, origin, category: origin === "local" ? "home" : "everyday", source: origin === "hub" ? "official" : origin, installedAt: iso(9 * DAY), enabled: true }));

  // ── Memory Shard ──
  let indexed = ago(5 * HOUR);
  let indexing = 0;
  const memorySchedule = { enabled: true, frequency: "daily", timeOfDay: "04:00", weekday: 0 };
  const memory = () => {
    const running = indexing > 0 && Date.now() - indexing < 7_000;
    if (indexing && !running) { indexed = indexing; indexing = 0; }
    return {
      available: true, agentId: "main", provider: "local", model: "embedding-300m", location: "local", health: "healthy", semanticAvailable: true, indexIdentity: "valid", indexIdentityCode: "", requestedProvider: "local", fingerprint: "demo", enabled: true, setupComplete: true,
      planGate: { allowed: true, plan: "pro", reason: null }, sourceCount: 3, files: 214, chunks: 1_846, vectors: 1_846, pendingFiles: 2, failedItems: 0, dirty: false, indexBytes: 41_200_000, error: "", errorCode: "", lastIndexedAtMs: indexed,
      run: { status: running ? "running" : "succeeded", mode: "incremental", startedAtMs: running ? indexing : indexed - 42_000, finishedAtMs: running ? 0 : indexed, durationMs: running ? 0 : 42_000, errorCode: "", error: "", filesDone: running ? 1 : 214, filesTotal: 214 },
      schedule: memorySchedule, nextRunAtMs: start + 6 * HOUR,
    };
  };

  // ── Store ──
  const shop: [slug: string, name: string, summary: string, category: string, downloads: number][] = [
    ["weather-glance", "Weather Glance", "Ask about the weather anywhere and get it in one line.", "everyday", 48_120], ["recipe-scaler", "Recipe Scaler", "Turns a recipe for four into one for eleven.", "everyday", 31_044],
    ["pdf-reader", "PDF Reader", "Reads long documents and tells you what matters in them.", "work", 72_810], ["calendar-helper", "Calendar Helper", "Finds a free hour and writes the invitation.", "work", 40_006],
    ["plant-doctor", "Plant Doctor", "Send a photo of a leaf, hear what is wrong with it.", "home", 12_730], ["bill-reminder", "Bill Reminder", "Remembers what is due and says so in time.", "home", 18_322],
    ["language-buddy", "Language Buddy", "Ten minutes of practice a day, in your own chat.", "learning", 26_415], ["star-map", "Star Map", "What is over your house tonight.", "learning", 9_084],
  ];
  const listing = shop.map(([slug, name, summary, category, downloads], i) => ({ slug, name, summary, category, downloads, rating: 0, installs: downloads.toLocaleString("en"), developer: "Sample maker", version: `1.${i}.0`, tags: [category], channel: i % 3 ? "community" : "official", kind: "skill" }));
  const shelves = [["everyday", "Every day"], ["work", "Work"], ["home", "Home"], ["learning", "Learning"]].map(([id, name]) => ({ id, name, count: listing.filter((one) => one.category === id).length }));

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

  // ── Prime Radiant ──
  const pages = [
    ["entities/kitchen-garden.md", "Kitchen garden", "home", "Six raised beds behind the house, watered from the rain barrel.", 4], ["entities/rain-barrel.md", "Rain barrel", "home", "Holds 300 litres and fills in about a week of autumn.", 2], ["concepts/watering-plan.md", "Watering plan", "home", "Mornings only; tomatoes every day, herbs every third.", 3],
    ["entities/book-club.md", "Book club", "people", "Meets on the first Tuesday, at a different house each time.", 3], ["concepts/reading-list.md", "Reading list", "people", "What the club reads until spring, and who brings the soup.", 5], ["entities/bicycle.md", "Bicycle", "things", "Blue, 21 gears, new chain since October.", 2], ["concepts/spring-service.md", "Spring service", "things", "What to check on the bicycle before the first ride.", 3],
  ] as const;
  const entry = ([path, title, domain, summary, claims]: (typeof pages)[number], i: number) => ({ path, valid: true, title, type: path.startsWith("concepts") ? "concept" : "entity", domain, owner: "you", status: "stable", privacy: "internal", verified: i % 2 === 0, claims, summary, bodyChars: summary.length, mtimeMs: ago((i + 1) * DAY) });
  const links = [[0, 1], [0, 2], [1, 2], [3, 4], [5, 6], [2, 5]];
  const degree = (i: number) => links.filter((pair) => pair.includes(i)).length;
  const page = (path: string) => {
    const at = pages.findIndex((one) => one[0] === path);
    if (at < 0) return null;
    const one = entry(pages[at], at);
    const near = links.filter((pair) => pair.includes(at)).map((pair) => pages[pair[0] === at ? pair[1] : pair[0]][0]);
    return {
      path, valid: true, errors: null, body: `${one.summary}\n`, summary: one.summary, nodeSummary: null, verified: one.verified, backlinks: near, links: near, inIndex: true, lint: { scope: [path], checked: 1, findings: [], errors: 0, warnings: 0, ok: true },
      frontmatter: { type: one.type, title: one.title, domain: one.domain, owner: "you", status: "stable", generated: { at: iso(9 * DAY), by: "flash" }, verified: one.verified ? { at: iso(2 * DAY), by: "owner" } : null, stale_after: null, sources: ["notes.md"], privacy: "internal", checked_by: "flash", retiredClaimIds: [], claims: [{ id: `${one.domain}/${path.split("/")[1].replace(".md", "")}/what`, text: one.summary, confidence: 0.9, status: one.verified ? "verified" : "stable", updatedAt: iso(3 * DAY), evidence: [{ kind: "source", path: "notes.md" }], verified: one.verified ? { at: iso(2 * DAY), by: "owner" } : null }] },
    };
  };
  const commit = (n: number, subject: string) => ({ sha: String(n).repeat(40), subject, at: iso(n * DAY), author: "you" });
  const wiki = {
    initialised: true, vault: { path: "~/Prime Radiant", pages: pages.length, invalidPages: 0, verifiedPages: 4, claims: 22, domains: ["home", "people", "things"], truncated: false }, git: { branch: "main", head: commit(1, "Watering plan: herbs every third day"), commits: 38 }, plugin: { state: "wired", vault: "~/Prime Radiant" }, lint: { errors: 0, warnings: 1, ok: true },
    links: { pages: pages.length, median: 2, mean: 2.1, atTarget: 5, target: 2 }, starterPagesDone: true,
  };

  let shots = [{ name: "screenshot-20261220-101500.png", size: 412_880, modified: ago(3 * DAY) }];

  /** Null: not one of these apps' questions. */
  return async (method: string, url: URL, body: Body): Promise<Response | null> => {
    const path = url.pathname, q = url.searchParams, get = method === "GET";
    if (path.startsWith("/setup-api/prime-radiant/pages/")) { const one = page(decodeURIComponent(path.slice("/setup-api/prime-radiant/pages/".length))); return one ? json(one) : json({ error: "No such page" }, 404); }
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
      case "/setup-api/clawkeep": return json(keep());
      case "/setup-api/clawkeep/backup": await wait(400); backingUp = Date.now(); return json({ ok: true, started: true });
      case "/setup-api/clawkeep/schedule": Object.assign(schedule, body.schedule ?? body); await wait(300); return json({ ok: true, schedule, nextRunAtMs: start + 5 * HOUR });
      case "/setup-api/clawkeep/snapshots": return json({ snapshots });
      case "/setup-api/clawkeep/snapshots/label": snapshots = snapshots.map((one) => (one.name === body.name ? { ...one, label: String(body.label ?? "") || null } : one)); return json({ ok: true });
      case "/setup-api/clawkeep/snapshots/lock": snapshots = snapshots.map((one) => (one.name === body.name ? { ...one, locked: body.locked === true } : one)); return json({ ok: true });
      case "/setup-api/clawkeep/snapshots/delete": snapshots = snapshots.filter((one) => one.name !== body.name); return json({ ok: true });
      case "/setup-api/clawkeep/memory": return json(memory());
      case "/setup-api/clawkeep/memory/index": await wait(300); indexing = Date.now(); return json({ ok: true, started: true });
      case "/setup-api/clawkeep/memory/schedule": Object.assign(memorySchedule, body.schedule ?? body); return json({ ok: true, schedule: memorySchedule });
      case "/setup-api/clawkeep/memory/provider": return json({ source: "local", available: ["local", "cloud"], cloudAvailable: true });
      case "/setup-api/clawkeep/memory/sources": return json({ sources: [{ path: "~/Documents", files: 120 }, { path: "~/notes", files: 94 }] });

      case "/setup-api/apps/store": {
        const slug = q.get("slug");
        if (slug) { const one = listing.find((app) => app.slug === slug); return one ? json({ ...one, description: `${one.summary}\n\nA sample entry of this demo.` }) : json({ error: "Not found" }, 404); }
        const want = (q.get("q") ?? "").toLowerCase(), category = q.get("category");
        const apps = q.get("kind") === "plugin" ? [] : listing.filter((app) => (!category || app.category === category) && (!want || `${app.name} ${app.summary}`.toLowerCase().includes(want)));
        return json({ total: listing.length, categories: shelves, apps, nextCursor: null, kind: q.get("kind") ?? "all" });
      }
      case "/setup-api/apps/install": case "/setup-api/apps/uninstall": await wait(1200); return json({ success: true, ok: true });

      // Hermes has skills where OpenClaw has the store.
      case "/setup-api/hermes/skills/installed": return json({ skills, counts: { total: skills.length, builtin: 2, hub: 1, local: 1, incompatible: 0, disabled: 0, unavailable: 0 }, categories: [{ id: "everyday", count: 3 }, { id: "home", count: 1 }] });
      case "/setup-api/hermes/skills/browse": {
        const want = (q.get("q") ?? "").toLowerCase();
        const found = listing.filter((app) => `${app.name} ${app.summary}`.toLowerCase().includes(want)).map((app) => ({ id: app.slug, name: app.name, description: app.summary, source: "official", trust: "official", category: app.category }));
        const all = (id: string, label: string) => [{ id, label, count: found.length }];
        return json({ skills: found, page: 1, pageSize: 50, total: found.length, totalPages: 1, hasMore: false, facets: { sources: all("official", "Official"), providers: [], trust: all("official", "Official"), categories: [] }, categoryCoverage: 0, facetScope: "catalog", catalog: { origin: "index", skillCount: listing.length }, degraded: false });
      }
      case "/setup-api/hermes/skills/inspect": {
        const own = skills.find((one) => one.id === q.get("id")), app = listing.find((one) => one.slug === q.get("id"));
        const name = own?.name ?? app?.name;
        if (!name) return json({ error: "Not found", code: "not_found" }, 404);
        return json({ skill: { id: q.get("id"), name, description: own?.description ?? app?.summary, source: own?.source ?? "official", trust: "official", body: "A sample entry of this demo.", bodySource: "disk", bodyTruncated: false, needsRemoteDocs: false, ...(own ? { install: { origin: own.origin, supportDirs: [] } } : {}) } });
      }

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

      case "/setup-api/prime-radiant/status": case "/setup-api/prime-radiant/init": return json(wiki);
      case "/setup-api/prime-radiant/graph": return json({ revision: "1".repeat(40), truncated: false, nodes: pages.map(([id, title, domain], i) => ({ id, title, domain, degree: degree(i), links: degree(i), inbound: degree(i), sources: 1 })), edges: links.map(([a, b]) => [a, b, 1]) });
      case "/setup-api/prime-radiant/pages": { const want = (q.get("q") ?? "").toLowerCase(); const all = pages.map(entry).filter((one) => (!q.get("domain") || one.domain === q.get("domain")) && (!q.get("type") || one.type === q.get("type")) && (q.get("verified") !== "true" || one.verified) && (!want || `${one.title} ${one.summary}`.toLowerCase().includes(want))); return json({ total: all.length, pages: all }); }
      case "/setup-api/prime-radiant/search": { const want = (q.get("q") ?? "").toLowerCase(); return json({ results: pages.map(entry).filter((one) => `${one.title} ${one.summary}`.toLowerCase().includes(want)).map((one) => ({ path: one.path, title: one.title, domain: one.domain, snippet: one.summary, score: 1, verified: one.verified })) }); }
      case "/setup-api/prime-radiant/history": return json({ commits: [commit(1, "Watering plan: herbs every third day"), commit(2, "Rain barrel: how fast it fills"), commit(4, "Book club: the soup list")] });
      case "/setup-api/prime-radiant/review": return json({ items: [], total: 0, counts: { open: 0 } });
      case "/setup-api/prime-radiant/nightly": return json({ runs: [], enabled: false });
      case "/setup-api/prime-radiant/ingest": return json({ running: null, jobs: [] });
      case "/setup-api/prime-radiant/lint": return json({ scope: null, checked: pages.length, findings: [], errors: 0, warnings: 0, ok: true });

      case "/setup-api/browser/manage": return json({ chromium: { installed: true, path: "google-chrome", version: "148.0", serviceSafe: true }, browser: { running: true, cdpReady: true, shared: true }, sharedWithAssistant: true, enabled: true, alwaysOn: false, ownProfile: false, setupComplete: true, autoOpen: false, startUrl: "https://example.com" });
      // There is no second screen behind a page of a demo: the window says so, as it does on a box without one.
      case "/setup-api/vnc": return json({ available: false, error: "This demo has no remote screen to show. On a ClawBox it stands here." });
      case "/setup-api/screenshots": if (method === "DELETE") { shots = shots.filter((one) => one.name !== q.get("name")); return json({ ok: true }); } if (get && q.get("name")) return fetchPicture(); return get ? json({ files: shots }) : json({ ok: true, name: shots[0]?.name });
      case "/setup-api/screenshots/recordings": return json({ files: [] });
      default: return null;
    }
  };
}
const fetchPicture = () => new Response('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#1e2939"/></svg>', { headers: { "content-type": "image/svg+xml" } });
