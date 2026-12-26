"use client";

import type { Project, Run } from "@/components/coding/model";
import type { CodingStartView } from "@/lib/coding-start-phase";
import type { DecisionEntry } from "@/lib/coding-decision-state";
import { notifyCodingAgentChanged, notifyCodingDecisionChanged, notifyCodingRunStarted, notifyCodingTeamChanged } from "@/lib/ui-events";
import { appAddress } from "./app-page";
import { json, wait, type AppAsk, type AppBox } from "./app-boxes";
import { codingAccounts } from "./coding-accounts";
import { changesOf, commitsOf, diffOf, listing, oneFile, projectFiles } from "./coding-files";
import { codingRecords, FOLDER, newRun, placeOf, plainParts, pullRequest, repoOf, sayIn, teamAt, teamPlan, workedOn, type Job, type TeamPlan } from "./coding-records";

const ROUTE = "/setup-api/coding-agent";
const SECOND = 1_000;
/** After its work a task runs the project's own checks: this long, then it is done. */
const CHECKING = 9 * SECOND;

/** What a message in the chat asks for: a task, a team, or a word to a task that is there. */
export interface ChatOrder { kind: "run" | "team"; project: string; folder: string; task: string; fresh: boolean }
export interface CodingDesk {
  /** Live Activity's list of the same tasks. */
  atWork: () => Run[];
  start: (order: ChatOrder) => string;
  tell: (id: string, text: string) => "told" | "resumed" | "over" | "unknown";
  notes: (folder: string) => string;
}
let desk: CodingDesk | null = null;
/** The box the page is on; one a page. Live Activity and the chat ask it what it knows. */
export const codingDesk = () => desk;
let chat: { runs: Record<string, unknown>[] } | null = null;
/** The chat keeps the runs its own scenes start; the app lists them with the others. */
export function withChatRuns(box: { runs: Record<string, unknown>[] }): void { chat = box; }

/** The pretend box's answers for Coding Agent: its tasks move on and end, and what a button did stays done. */
export function codingBox(ask: AppAsk): AppBox {
  const { state, person, locale } = ask;
  const say = sayIn(locale);
  const mayNot = person === "member" || person === "staff";
  const here = codingRecords(ask);
  let { runs, decisions, projects } = here;
  let starting: CodingStartView[] = [];
  const teams = here.teams;
  const files = projectFiles(say);
  /** The tasks at work: what is left of each, how long it has worked, since when it works now. */
  const jobs = new Map<string, { job: Job; spent: number; since: number | null }>(Object.entries(here.jobs).map(([id, job]) => [id, { job, spent: 0, since: Date.now() }]));
  const teamClock = new Map<string, number>(teams.map((plan) => [plan.id, Date.now()]));
  /** What the desktop hears without asking for it: a finished task, an app that came. */
  const ring: Record<string, unknown>[] = [];
  const notes: Record<string, string> = state === "new" ? {} : { "garden-planner": say("- Run `npm test` before anything is written down.\n- Amounts are in litres, dates as the box writes them.\n- The beds are in `config.yaml`; do not rename them.", "- Пускай `npm test`, преди нещо да се запише.\n- Количествата са в литри, датите са както ги пише кутията.\n- Лехите са в `config.yaml`; не ги преименувай.") };
  /** What each project's tasks are told every time. */
  const orders: Record<string, string> = state === "new" ? {} : { "garden-planner": say("Write for people who garden, not for programmers.\nEvery page must be easy to read on a phone.\nNever change the watering amounts without asking.", "Пишете за хора, които се грижат за градина, не за програмисти.\nВсяка страница трябва да се чете лесно на телефон.\nНе сменяйте количествата вода, без да попитате.") };
  const accounts = codingAccounts(ask, { say, mayNot, projects: () => projects, running: () => list().filter((run) => run.status === "running").length, counts: () => ({ live: Math.min(30, runs.length), older: Math.max(0, runs.length - 30) }), forget: () => { runs = []; projects = projects.map((one) => ({ ...one, latestRun: null })); } });
  const git = new Set(state === "new" ? [] : ["garden-planner"]);
  let count = 0;
  const fresh = (kind = "run") => `${kind}-${`demo${(Date.now() % 1_679_616).toString(36)}${(count += 1).toString(36)}`.slice(0, 8).padEnd(8, "0")}`;

  const patch = (id: string, change: Partial<Run>) => { runs = runs.map((run) => (run.id === id ? { ...run, ...change } : run)); };
  const wrote = (run: Run, ...lines: string[]) => ({ progress: [...run.progress, ...lines], progressAt: [...(run.progressAt ?? []), ...lines.map(() => Date.now())] });
  const spentOn = (id: string) => { const one = jobs.get(id); return one ? one.spent + (one.since ? Date.now() - one.since : 0) : 0; };
  /** A task as it stands now; the record itself only changes when it ends or is held. */
  const seen = (run: Run): Run => {
    const one = jobs.get(run.id);
    if (!one || run.status !== "running") return run;
    const spent = spentOn(run.id), now = workedOn(run, one.job, spent);
    return spent < one.job.ms ? now : { ...now, status: "finishing", todos: (run.todos ?? []).map((step) => ({ ...step, status: "completed" })) };
  };
  const hold = (run: Run, change: Partial<Run>) => { const now = seen(run); jobs.delete(run.id); patch(run.id, { ...now, ...change }); };

  function settle(): void {
    for (const run of runs) {
      const one = jobs.get(run.id);
      if (!one || run.status !== "running" || spentOn(run.id) < one.job.ms + CHECKING) continue;
      const now = { ...seen(run), ...one.job.end };
      jobs.delete(run.id);
      patch(run.id, { ...now, status: "completed", completedAt: Date.now(), subagentsActive: 0, activeSubagents: [], finishSteps: one.job.steps ? { verdict: "passed", steps: one.job.steps, checkedAt: Date.now() } : null, ...wrote(now, "The finish steps passed", "Finished: completed"), ...(run.worktree ? { worktree: { ...run.worktree, removed: true, result: { kind: "merged" as const, base: "main" } } } : {}) });
      const folder = folderOf(run);
      projects = projects.map((one) => (one.folder === folder ? { ...one, lastCommit: { subject: run.task.split("\n")[0], date: Date.now() } } : one));
      ring.push({ id: `${run.id}-done`, ts: Date.now(), type: "coding_agent", runId: run.id, status: "completed", projectId: run.projectId, message: "" });
      // The slot is free: whoever waits longest is next.
      const next = runs.find((other) => other.status === "queued");
      if (next) begin(next.id, "Started from the queue");
    }
  }
  const teamNow = (plan: TeamPlan) => {
    const clock = teamClock.get(plan.id) ?? Date.now();
    return teamAt(plan, plan.stoppedAt ?? (Number.isFinite(plan.before) ? plan.before + Date.now() - clock : Infinity));
  };
  const talked = (): Run[] => (chat?.runs ?? []).map((run) => { const folder = String(run.projectId ?? "tool-shelf"); return newRun({ directory: placeOf(folder), ...run, projectId: null, ...(run.directory ? {} : { directory: placeOf(folder) }) } as Run); });
  /** When the history was last cleared: what a team's members had finished by then went with it. */
  let cleared = 0;
  const list = (): Run[] => {
    settle();
    return [...talked(), ...runs.map(seen), ...teams.flatMap((plan) => teamNow(plan).runs).filter((run) => !run.completedAt || run.completedAt > cleared)].sort((a, b) => b.startedAt - a.startedAt);
  };

  /** What a task without a story of its own writes down while it works. */
  const plain = (run: Run): Job => ({
    ms: 75 * SECOND, helper: { type: "Explore", description: say("Look through the project first", "Първо преглежда проекта") },
    lines: ["Thinking…", "Read README.md", "Read index.html", "Edit index.html", "Bash npm test", "Edit app.js", "Bash npm test", "mcp__clawbox__browser_view_local"],
    steps: [{ id: "tests", name: "Tests", command: "npm test", result: "pass", reason: null, durationMs: 4_200, output: "12 passed" }],
    end: { summary: say("Done, and tried in the browser. This is a demo: no file was really written.", "Готово и пробвано в браузъра. Това е демо: наистина записан файл няма."), filesTouched: ["index.html", "app.js"], commit: "e41c07b", artifacts: [{ name: "phone.png", bytes: 171_000, kind: "image" }, { name: "report.md", bytes: 900, kind: "markdown" }], ...(run.projectId || !git.has(folderOf(run)) ? {} : { pr: pullRequest(folderOf(run), 17, "merged", { startedAt: Date.now(), endedAt: Date.now() }) }) },
  });
  const plan = () => [say("Read the project", "Прочита проекта"), say("Make the change", "Прави промяната"), say("Test it", "Пробва я"), say("Look at it in the browser", "Поглежда я в браузъра")].map((content) => ({ content, activeForm: content, status: "pending" }));
  const begin = (id: string, line: string, more: Partial<Run> = {}) => {
    const run = runs.find((one) => one.id === id);
    if (!run) return;
    const next = { ...run, status: "running" as const, queued: null, pauseReason: null, startedAt: run.status === "draft" || run.status === "queued" ? Date.now() : run.startedAt, completedAt: null, todos: run.todos?.length ? run.todos : plan(), ...wrote(run, line), ...more };
    patch(id, next);
    jobs.set(id, { job: plain(next), spent: 0, since: Date.now() });
  };
  const folderOf = (run: Pick<Run, "projectId" | "directory" | "worktree">) => run.projectId ?? (run.worktree?.project ?? run.directory).replace(`${FOLDER}/`, "").split("/")[0];
  const create = (task: string, folder: string, more: Partial<Run> = {}): Run => {
    const project = projects.find((one) => one.folder === folder), own = project?.kind === "codeProject";
    const run = newRun({ id: fresh(), task, directory: project?.directory ?? placeOf(folder), projectId: own ? folder : null, status: "draft", startedAt: Date.now(), ...more });
    runs = [run, ...runs];
    begin(run.id, "Started with claude-sonnet-5-6");
    return runs.find((one) => one.id === run.id)!;
  };
  const ensure = (folder: string, name: string) => {
    if (projects.some((one) => one.folder === folder)) return;
    const project: Project = { folder, directory: placeOf(folder), kind: "folder", name, lastCommit: null, onDesktop: false, iconUrl: null, latestRun: null, app: null };
    projects = [project, ...projects];
    files[folder] = { "README.md": `# ${name}\n`, "index.html": `<!doctype html>\n<title>${name}</title>\n` };
  };

  desk = {
    atWork: () => (state === "trouble" ? [] : list().filter((run) => run.status === "running" || run.status === "finishing" || run.status === "paused")),
    start: ({ kind, project, folder, task, fresh: isNew }) => {
      if (isNew) ensure(folder, project);
      if (kind === "team") {
        const plan = teamPlan(`n${String(100 + (count += 1)).slice(-3)}x`, task, folder, plainParts(say));
        teams.unshift(plan); teamClock.set(plan.id, Date.now());
        notifyCodingTeamChanged();
        return plan.id;
      }
      const run = create(task, folder);
      notifyCodingRunStarted();
      return run.id;
    },
    tell: (id, text) => {
      const run = list().find((one) => one.id === id), mine = runs.find((one) => one.id === id);
      if (!run) return "unknown";
      if (!mine || run.status === "completed" || run.status === "failed" || run.status === "stopped") return "over";
      const messages = [...(mine.messages ?? []), { id: `m${Date.now()}`, at: Date.now(), text, deliveredAt: Date.now(), via: "mid_turn" as const }];
      if (run.status === "paused") { begin(id, "Resumed by the owner", { messages }); notifyCodingRunStarted(); return "resumed"; }
      patch(id, { messages });
      notifyCodingAgentChanged();
      return "told";
    },
    notes: (folder) => notes[folder] ?? "",
  };

  const latest = (project: Project, all: Run[]): Project => {
    const run = all.find((one) => !one.team && folderOf(one) === project.folder);
    return { ...project, latestRun: run ? { id: run.id, status: run.status, task: run.task, startedAt: run.startedAt, completedAt: run.completedAt } : null };
  };
  /** The project an address names: by its id, or by a folder in it. */
  const named = (url: URL): string => url.searchParams.get("projectId") ?? (url.searchParams.get("directory") ?? "").replace(`${FOLDER}/`, "").split("/")[0];
  const ownersOnly = () => json({ error: "Only the owner can change this.", kind: "owner_only", code: "owner_only" }, 403);
  const missing = (error: string) => json({ error, kind: "not_found", code: "not_found" }, 404);

  /** What an answered question sets going. */
  function answer(entry: DecisionEntry, choice: string, text: string | null): void {
    const run = runs.find((one) => one.id === entry.runId);
    if (!run) return;
    if (choice === "mergeNow" && run.pr) patch(run.id, { pr: { ...run.pr, phase: "merged", endedAt: Date.now() }, review: run.review ? { ...run.review, state: "merged" } : run.review, ...wrote(run, "Merged into the base branch") });
    if (choice === "reply" && text) begin(run.id, "Resumed by the owner", { messages: [...(run.messages ?? []), { id: `m${Date.now()}`, at: Date.now(), text, deliveredAt: Date.now(), via: "next_turn" }] });
    if (choice === "tryAgain" || choice === "anotherRound") begin(run.id, "Resuming the previous session");
    if (choice === "reply" || choice === "tryAgain" || choice === "anotherRound") notifyCodingRunStarted();
  }

  /** What the tasks used, per project and one by one. */
  function used() {
    const spent = list().filter((run) => (run.tokensUsed ?? 0) > 0).sort((a, b) => b.startedAt - a.startedAt);
    const row = (run: Run) => ({ project: folderOf(run) || null, directory: `${FOLDER}/${folderOf(run)}`, tokens: run.tokensUsed ?? 0 });
    const per = new Map<string, ReturnType<typeof row> & { runs: number }>();
    for (const one of spent.map(row)) { const now = per.get(one.directory); per.set(one.directory, { ...one, tokens: one.tokens + (now?.tokens ?? 0), runs: (now?.runs ?? 0) + 1 }); }
    return { projects: [...per.values()].sort((a, b) => b.tokens - a.tokens), runs: spent.map((run) => ({ ...row(run), id: run.id, task: run.task.split("\n")[0], startedAt: run.startedAt })) };
  }

  /** The buttons of one task. */
  function act(what: string, id: string): Response | null {
    const said = chat?.runs.find((one) => one.id === id);
    if (said) { said.status = { pause: "paused", resume: "running", stop: "stopped" }[what] ?? said.status; if (what === "stop") said.completedAt = Date.now(); return json({ run: said }); }
    const run = runs.find((one) => one.id === id);
    if (!run) return missing("There is no coding run with that id.");
    if (what === "pause") hold(run, { status: "paused", pauseReason: { kind: "owner" }, resumable: true, subagentsActive: 0, activeSubagents: [], ...wrote(seen(run), "Pause requested", "Paused — resume to continue") });
    else if (what === "resume") begin(id, "Resumed by the owner");
    else if (what === "start") begin(id, run.status === "queued" ? "Started from the queue" : "Started from a draft");
    else if (what === "stop") hold(run, run.status === "queued" ? { status: "stopped", queued: null, completedAt: Date.now(), ...wrote(run, "Canceled by the owner before it started") } : { status: "stopped", completedAt: Date.now(), resumable: true, subagentsActive: 0, activeSubagents: [], summary: say("Stopped by you. What it had written is still there.", "Спряна от вас. Написаното дотук е там."), ...wrote(seen(run), "Stop requested", "Finished: stopped") });
    else if (what === "kill") patch(id, { leftover: false, ...wrote(run, "The owner ended what the run had left running") });
    else if (what === "worktree" && run.worktree) patch(id, { worktree: { ...run.worktree, removed: true } });
    else return null;
    return json({ run: runs.find((one) => one.id === id) });
  }

  return async ({ method, url, body }) => {
    const { pathname, searchParams: q } = url;
    if (pathname === "/setup-api/kv" && method === "GET" && q.get("key") === "ui:pending-actions") { settle(); return ring.length ? json({ value: JSON.stringify(ring) }) : null; }
    if (!pathname.startsWith(`${ROUTE}/`)) return null;
    const path = pathname.slice(ROUTE.length + 1);
    if (path === "browse") return null; // the pretend folders are Memory Shard's box's
    await wait(method === "GET" ? 140 : 420);
    if (path === "artifacts") {
      const file = q.get("file") ?? "";
      if (file.endsWith(".md")) return new Response(say("# What was done\n\nThe change is in, and it was tried on a phone-sized screen.\n\n| Checked | Result |\n| --- | --- |\n| Tests | pass |\n| Phone screen | pass |\n\nLeft for later: nothing.\n", "# Какво е направено\n\nПромяната е вътре и е пробвана на екран с размер на телефон.\n\n| Проверено | Резултат |\n| --- | --- |\n| Тестове | минават |\n| Екран на телефон | минава |\n\nОстанало за после: нищо.\n"), { headers: { "content-type": "text/markdown" } });
      return file.endsWith(".txt") ? new Response("20 passed\n", { headers: { "content-type": "text/plain" } }) : null;
    }
    // The box that does not answer.
    if (state === "trouble") return json({ error: "The coding agent's records could not be read." }, 503);
    // What the runs used is on every run's own page, so whoever may see those may see this.
    if (path === "history" && q.get("tokens") === "1") return json(used());
    const settings = await accounts({ method, path, url, body });
    if (settings) return settings;

    const id = typeof body.runId === "string" ? body.runId : "";
    switch (path) {
      case "runs": {
        if (method === "DELETE") { if (mayNot) return ownersOnly(); const before = runs.length; cleared = Date.now(); runs = runs.filter((run) => ["running", "paused", "queued", "draft"].includes(run.status)); return json({ cleared: before - runs.length }); }
        const all = list(), one = q.get("id");
        if (one) { const run = all.find((r) => r.id === one); return run ? json({ run }) : missing("There is no coding run with that id."); }
        starting = starting.filter((start) => !all.some((run) => run.id === start.id));
        if (!q.get("history")) return json({ runs: all.slice(0, Number(q.get("limit")) || 30), starting });
        const project = q.get("project"), old = all.slice(30).filter((run) => !project || run.projectId === project || run.directory === project || folderOf(run) === project);
        const from = Number(q.get("offset")) || 0;
        return json({ runs: old.slice(from, from + (Number(q.get("limit")) || 20)), total: old.length });
      }
      case "run": {
        const last = runs.find((run) => run.id === body.resumeRunId);
        if (!last) return missing("There is no coding run with that id.");
        const next = create(last.task, folderOf(last), { source: "owner", filesTouched: last.filesTouched, ...(body.fixCi ? { task: String(body.task ?? last.task) } : {}) });
        if (body.fixCi && last.ci) patch(last.id, { ci: { ...last.ci, attempt: last.ci.attempt + 1, fixRunId: next.id } });
        patch(last.id, { resumable: false });
        return json({ started: true, queued: false, run: next }, 202);
      }
      case "pause": case "resume": case "start": case "stop": case "kill": case "worktree": return act(path, id);
      case "draft": { const gone = q.get("runId"); runs = runs.filter((run) => run.id !== gone); return json({ ok: true }); }
      case "acceptance": {
        const run = runs.find((one) => one.id === id);
        if (!run) return missing("There is no coding run with that id.");
        const checks = (Array.isArray(body.checks) ? body.checks as { text: string; evidence: "test" }[] : []).map((check, i) => ({ id: `c${i + 1}`, ...check, origin: "owner" as const }));
        patch(id, { acceptance: { minFiles: 3, given: true, checks, state: "ready", results: [], rounds: 0, fixRounds: 0, drafts: 0, outside: [], checkerRunId: null, checkedAt: null, note: null, chain: null, checkout: null } });
        return json({ ok: true, run: runs.find((one) => one.id === id) });
      }
      case "team": return json({ teams: teams.map((plan) => teamNow(plan).team).filter((team) => !q.get("id") || team.id === q.get("id")) });
      case "team/stop": {
        const plan = teams.find((one) => one.id === body.id);
        if (!plan) return missing("There is no coding team with that id.");
        plan.stoppedAt = plan.before + Date.now() - (teamClock.get(plan.id) ?? Date.now());
        return json({ team: teamNow(plan).team });
      }
      case "decisions": {
        if (method === "GET") return json({ decisions });
        const entry = decisions.find((one) => one.id === body.id);
        if (!entry) return missing("There is no such decision in the inbox.");
        if (entry.status === "closed") return json({ decision: entry, already: true });
        const now = Date.now(), choice = String(body.choice), text = typeof body.text === "string" && body.text.trim() ? body.text.trim() : null;
        const closed = { ...entry, status: "closed" as const, closedAt: now, closedReason: "answered" as const, answer: { choiceId: choice, text, by: "owner", via: "app", name: null, at: now } as DecisionEntry["answer"], outcome: { ok: true, detail: null, at: now } };
        decisions = decisions.map((one) => (one.id === entry.id ? closed : one));
        answer(entry, choice, text);
        notifyCodingDecisionChanged();
        return json({ decision: closed, already: false });
      }
      case "projects": { const all = list(); return json({ directory: accounts.directory(), projects: projects.map((one) => latest(one, all)) }); }
      case "projects/desktop": {
        const project = projects.find((one) => one.directory === body.directory);
        if (!project?.app?.port) return json({ error: say("This project does not say which door its app answers on.", "Този проект не казва на коя врата отговаря приложението му."), kind: "no_port" }, 409);
        projects = projects.map((one) => (one === project ? { ...one, onDesktop: true } : one));
        ring.push({ id: `app-${project.folder}`, ts: Date.now(), type: "register_webapp", appId: project.folder, name: project.app.name, url: appAddress(project.folder), color: "#4f9d5d" });
        return json({ ok: true, folder: project.folder, url: `/apps/${project.folder}/` });
      }
      case "projects/delete": {
        if (mayNot) return ownersOnly();
        const folder = method === "GET" ? q.get("folder") ?? "" : String(body.folder ?? "");
        const project = projects.find((one) => one.folder === folder), live = list().filter((run) => folderOf(run) === folder && run.status === "running");
        if (!project) return missing("That folder is not one of your projects.");
        const dirty = folder === "garden-planner" ? ["notes.txt"] : [], size = Object.values(files[folder] ?? {}).reduce((n, text) => n + text.length, 0);
        if (method === "GET") return json({ folder, kind: project.kind, directory: project.directory, size: { bytes: size * 90, files: Object.keys(files[folder] ?? {}).length, truncated: false }, unsaved: { dirty, dirtyCount: dirty.length, dirtyTruncated: false, unpushed: git.has(folder) ? 1 : null, stashes: 0, ignored: [], ignoredCount: 0, ignoredTruncated: false, worktrees: [], notARepository: !commitsOf(folder, say).length, any: dirty.length > 0 }, liveRuns: live.map((run) => ({ id: run.id, task: run.task })), secretNames: [], runCount: list().filter((run) => folderOf(run) === folder).length, retentionDays: 30, retentionMax: 5, trashCount: 0, wouldPurge: [], refusal: live.length ? { code: "live_runs", message: "A run is still working in this project." } : null });
        if (live.length) return json({ error: "A run is still working in this project.", kind: "live_runs", code: "live_runs" }, 409);
        projects = projects.filter((one) => one !== project);
        return json({ folder, trashPath: `${FOLDER}/.trash/${folder}`, retentionDays: 30, retentionMax: 5, secretsRemoved: [], metadataKeptFor: null, prunedEarly: [], runsKept: list().filter((run) => folderOf(run) === folder).length });
      }
      case "run-notes": {
        const folder = method === "PUT" ? named(new URL(`http://box/?${new URLSearchParams(Object.entries(body).filter(([key]) => key !== "notes").map(([key, value]) => [key, String(value)]))}`)) : named(url);
        if (method === "PUT") notes[folder] = String(body.notes ?? "").trim();
        if (method === "DELETE") delete notes[folder];
        return json({ notes: notes[folder] ?? "", maxChars: 4_000, file: ".clawbox/run-notes.md" });
      }
      case "project-instructions": {
        const project = String(body.project ?? q.get("project") ?? "");
        if (method === "PUT") orders[project] = String(body.instructions ?? "").trim();
        return json({ project, instructions: orders[project] ?? "", maxChars: 8_000 });
      }
      case "tree": {
        const held = files[named(url)] ?? {}, file = q.get("file");
        if (file) { const one = oneFile(held, file); return one ? json({ file: one }) : missing("That file is not there."); }
        const found = listing(held, q.get("path") ?? "");
        return found ? json({ listing: found }) : missing("That folder is not there.");
      }
      case "git": {
        const folder = method === "GET" ? named(url) : typeof body.projectId === "string" ? body.projectId : String(body.directory ?? "").replace(`${FOLDER}/`, "").split("/")[0];
        const log = commitsOf(folder, say), ref = q.get("ref");
        if (q.get("diff")) return json({ diff: diffOf(files[folder] ?? {}, q.get("diff")!) });
        if (q.get("changes")) { const changes = changesOf(folder, ref, list().some((run) => run.status === "running" && folderOf(run) === folder)); return json({ changes: { ...changes, available: log.length > 0 }, log }); }
        if (method === "GET") return json({ git: { branch: log.length ? "main" : null, commits: log.length, remote: git.has(folder) ? repoOf(folder) : null, lastCommit: log[0] ? { subject: log[0].subject, date: log[0].date } : null } });
        await wait(900);
        if (body.action === "pr") return json({ number: 18, url: `${repoOf(folder)}/pull/18`, existing: false });
        git.add(folder);
        return json({ repo: `example/${folder}`, url: repoOf(folder), created: true });
      }
      case "reset": {
        if (mayNot) return ownersOnly();
        const cleared = runs.length;
        runs = []; decisions = []; teams.length = 0; jobs.clear();
        accounts.reset();
        return json({ ok: true, clearedRuns: cleared });
      }
    }
    return missing("Not found");
  };
}
