/**
 * What stands where on a project's page, as plain questions asked of invented
 * records: the four groups (src/components/coding/groups.ts) and the talk with
 * what a message is (src/components/coding/desk.ts).
 */
import { describe, expect, it } from "vitest";
import { aboutJob, askedAbout, isBig, isQuestion, turnsOf } from "@/components/coding/desk";
import { countOf, groupNow, groupWork, helpLog, itemOfDecision, projectOfDecision, REVIEW_MS, workOf, type Item, type Work } from "@/components/coding/groups";
import type { Project, Run } from "@/components/coding/model";
import type { TeamView } from "@/components/CodingTeamPage";
import type { DecisionEntry } from "@/lib/coding-decision-state";
import { openHelpRounds, type HelpRound, type HelpRoundOutcome } from "@/lib/coding-help-rounds";

const NOW = 1_800_000_000_000, DAY = 86_400_000;
const SITE = { folder: "site", directory: "/srv/p/site", kind: "codeProject", name: "Site" } as Project;
const SHOP = { folder: "shop", directory: "/srv/p/shop", kind: "folder", name: "Shop" } as Project;
const run = (id: string, more: Partial<Run> = {}) => ({ id, task: `Task ${id}`, directory: SITE.directory, projectId: "site", source: "agent", status: "completed", startedAt: NOW - DAY, completedAt: NOW - DAY / 2, summary: null, filesTouched: [], progress: [], permissionDenials: 0, ...more }) as unknown as Run;
const team = (id: string, more: Partial<TeamView> = {}) => ({ id, goal: `Goal ${id}`, projectId: "site", directory: SITE.directory, status: "working", tasks: [], runs: [], log: [], createdAt: NOW - DAY, updatedAt: NOW - DAY / 2, ...more }) as unknown as TeamView;
const asked = (id: string, more: Partial<DecisionEntry> = {}) => ({ id, runId: null, teamId: null, projectId: null, status: "open", createdAt: NOW, ...more }) as unknown as DecisionEntry;
const work = (more: Partial<Work>): Work => ({ runs: [], teams: [], starts: [], decisions: [], projects: [SITE, SHOP], ...more });
const groups = (more: Partial<Work>, project: Project | null = SITE) => { const all = work(more); return groupWork(workOf(all, project), all, NOW); };
const ids = (items: readonly { id: string }[]) => items.map((x) => x.id);

describe("groupWork: one place for each", () => {
  it("takes what a question is about out of every other group, and gives it back once it is answered", () => {
    const r = run("run-a", { pr: { phase: "waiting", number: 7 } as never });
    const open = groups({ runs: [r], decisions: [asked("dec-a", { runId: "run-a" })] });
    expect(ids(open.waiting)).toEqual(["dec-a"]);
    expect(countOf(open)).toEqual({ waiting: 1, ready: 0, working: 0, done: 0 });
    const closed = groups({ runs: [r], decisions: [asked("dec-a", { runId: "run-a", status: "closed" })] });
    expect(closed.waiting).toEqual([]);
    expect(ids(closed.answered)).toEqual(["dec-a"]);
    expect(ids(closed.ready)).toEqual(["run-a"]);
  });

  it("calls finished work ready only while there is something to look at: not merged, not failed, not older than a week", () => {
    const is = (more: Partial<Run>) => groups({ runs: [run("run-a", more)] }).ready.length === 1;
    expect(is({ pr: { phase: "waiting", number: 7 } as never })).toBe(true);
    expect(is({ worktree: { result: { kind: "unmerged" } } as never })).toBe(true);
    expect(is({ acceptance: { state: "passed" } as never })).toBe(true);
    // Accepted as it is: finished, and nothing of it was merged. Not before that.
    expect(is({ acceptance: { state: "accepted" } as never })).toBe(true);
    expect(is({ status: "gave_up", acceptance: { state: "failed" } as never })).toBe(false);
    expect(is({ finishSteps: { verdict: "passed" } as never })).toBe(true);
    // A failed run whose pull request is open still has something to look at.
    expect(is({ status: "failed", pr: { phase: "waiting", number: 7 } as never })).toBe(true);
    expect(is({ status: "failed", pr: { phase: "blocked", number: 7 } as never })).toBe(true);
    // None was ever opened: its checks failed, or it committed nothing.
    expect(is({ status: "gave_up", pr: { phase: "blocked", number: null } as never })).toBe(false);
    expect(is({ pr: { phase: "blocked", number: null } as never })).toBe(false);
    expect(is({ pr: { phase: "opening", number: null } as never, acceptance: { state: "passed" } as never })).toBe(true);
    expect(is({})).toBe(false);
    expect(is({ status: "failed" })).toBe(false);
    expect(is({ pr: { phase: "merged" } as never })).toBe(false);
    expect(is({ finishSteps: { verdict: "passed" } as never, completedAt: NOW - REVIEW_MS })).toBe(false);
    expect(is({ finishSteps: { verdict: "failed" } as never })).toBe(false);
    // The box's own look at another run is that run's business.
    expect(is({ finishSteps: { verdict: "passed" } as never, reviewOf: "run-b" } as never)).toBe(false);
  });

  it("calls a team's work ready by the same rule: over, not merged, not turned down, not older than a week", () => {
    const is = (more: Record<string, unknown>) => groups({ teams: [team("team-a", more as never)] }).ready.length === 1;
    expect(is({ status: "done" })).toBe(true);
    expect(is({ status: "done", finalReview: { verdict: "accepted" } })).toBe(true);
    expect(is({ status: "done", finalReview: { verdict: "rejected" } })).toBe(false);
    expect(is({ status: "done", pr: { phase: "merged", number: 7 } })).toBe(false);
    expect(is({ status: "done", updatedAt: NOW - REVIEW_MS })).toBe(false);
    // A team that did not finish: only its open pull request is there to look at.
    expect(is({ status: "failed", pr: { phase: "left_open", number: 7 } })).toBe(true);
    expect(is({ status: "failed", pr: { phase: "failed", number: 7 } })).toBe(false);
    expect(is({ status: "failed" })).toBe(false);
  });

  it("keeps everything unfinished under Working, a team's members only in their team", () => {
    const g = groups({
      runs: [run("run-live", { status: "running" }), run("run-queue", { status: "queued" }), run("run-held", { status: "paused" }), run("run-draft", { status: "draft" }), run("run-member", { status: "running", team: { id: "team-a", role: "worker", taskId: "t1" } as never })],
      teams: [team("team-a"), team("team-q", { status: "queued" })],
      starts: [{ id: "run-live", projectId: "site" }, { id: "run-soon", projectId: "site" }] as never,
    });
    expect(ids(g.working.runs)).toEqual(["run-live", "run-queue", "run-held", "run-draft"]);
    expect(ids(g.working.teams)).toEqual(["team-a", "team-q"]);
    // A start whose run is listed already is that run, once.
    expect(ids(g.working.starts)).toEqual(["run-soon"]);
    expect(countOf(g).working).toBe(7);
  });

  it("keeps a run at work in sight when its team is off the list by now", () => {
    const g = groups({ runs: [run("run-late", { status: "running", team: { id: "team-gone", role: "worker", taskId: "t1" } as never }), run("run-old", { team: { id: "team-gone", role: "worker", taskId: "t1" } as never })], teams: [] });
    expect(ids(g.working.runs)).toEqual(["run-late"]);
    expect(ids(g.done.runs)).toEqual(["run-old"]);
  });

  it("counts under Done what was asked for, not the box's own looks and the members", () => {
    const g = groups({ runs: [run("run-a"), run("run-look", { reviewOf: "run-a" } as never), run("run-m", { team: { id: "team-a", role: "worker", taskId: "t1" } as never })], teams: [team("team-a", { status: "failed" as never })] });
    expect(ids(g.done.runs)).toEqual(["run-a", "run-look", "run-m"]);
    expect(countOf(g).done).toBe(2);
    // A team of one agent names its run, and the run says nothing of it: one job.
    const one = [team("team-b", { status: "failed" as never, runs: [{ id: "run-b", role: "worker", taskId: "t1" }] as never })];
    expect(countOf(groups({ runs: [run("run-b")], teams: one }), one).done).toBe(1);
  });

  it("files a question by what it is about: a member's under its team, a cleared run's under the project it names, a stranger's nowhere", () => {
    const all = work({ runs: [run("run-m", { projectId: null, directory: "/srv/copies/t1", team: { id: "team-a", role: "worker", taskId: "t1" } as never })], teams: [team("team-a")] });
    expect(itemOfDecision({ runId: "run-m", teamId: null }, all)?.id).toBe("team-a");
    expect(projectOfDecision({ runId: "run-m", teamId: null, projectId: null }, all)).toBe(SITE);
    expect(projectOfDecision({ runId: "run-gone", teamId: null, projectId: "site" }, all)).toBe(SITE);
    expect(projectOfDecision({ runId: "run-gone", teamId: null, projectId: "elsewhere" }, all)).toBeNull();
    expect(ids(groups({ decisions: [asked("dec-x", { runId: "run-gone" })] }, null).waiting)).toEqual(["dec-x"]);
    expect(groups({ decisions: [asked("dec-x", { runId: "run-gone" })] }).waiting).toEqual([]);
  });
});

describe("the talk", () => {
  const item = (r: Run): Item => ({ kind: "run", id: r.id, run: r });

  it("is read off the records, oldest first: what the owner asked, the job, and what it was told", () => {
    const told = run("run-a", { source: "owner", startedAt: 100, status: "running", messages: [{ id: "m1", from: "owner", text: "Larger", at: 150, deliveredAt: null }, { id: "m2", from: "box", text: "a note of the box", at: 160, deliveredAt: 160 }] } as never);
    const turns = turnsOf([item(told), item(run("run-b", { startedAt: 50 }))], [], (r) => r.task);
    expect(turns.map((x) => x.key)).toEqual(["job-run-b", "you-run-a", "job-run-a", "m1"]);
    expect(turns[3]).toMatchObject({ who: "you", text: "Larger", to: "Task run-a", unread: true });
  });

  it("drops this window's own copy of what is on record by now, and keeps the rest", () => {
    const said = [{ key: "s1", at: 90, who: "you" as const, text: "Build it", ref: "run-a" }, { key: "s2", at: 95, who: "box" as const, text: "Not taken", bad: true }];
    expect(turnsOf([], said, () => "").map((x) => x.key)).toEqual(["s1", "s2"]);
    expect(turnsOf([item(run("run-a", { source: "owner", startedAt: 100 }))], said, () => "").map((x) => x.key)).toEqual(["s2", "you-run-a", "job-run-a"]);
  });

  it("tells what came of a finished job by its report's first sentence, without its marks", () => {
    const of = (summary: string | null, more = {}) => (turnsOf([item(run("run-a", { summary, ...more }))], [], () => "")[0] as { text: string | null }).text;
    expect(of("# Result\n\n- **The toggle** is in the `header`.\nMore.")).toBe("The toggle is in the header.");
    // What stands in a fence is code or output, not a sentence of the report.
    expect(of("# Result\n```bash\nbun run test\n```\nAll tests pass.")).toBe("All tests pass.");
    expect(of("~~~\nconst a = 1;\n```\nmore code\n~~~\nThe sum is right.")).toBe("The sum is right.");
    expect(of("```\nnever closed")).toBeNull();
    expect(of(null)).toBeNull();
    expect(of("half done", { status: "running" })).toBeNull();
  });
});

describe("what a message is", () => {
  it("knows a question by its mark, and what a short one asks of the records, in English and Bulgarian", () => {
    expect(isQuestion("What waits on me? ")).toBe(true);
    expect(isQuestion("いつ終わる？")).toBe(true);
    expect(isQuestion("Build it")).toBe(false);
    expect(["How many tokens did it use?", "What waits on me?", "What is working?", "What is ready?", "Why is it blue?"].map(askedAbout)).toEqual(["tokens", "waits", "works", "ready", null]);
    expect(["Колко токена похарчи?", "Какво чака от мен?", "Какво работи сега?", "Кое е готово?"].map(askedAbout)).toEqual(["tokens", "waits", "works", "ready"]);
    expect(["Какво правиш?", "Кои работят?", "Аз ли решавам?"].map(askedAbout)).toEqual(["works", "works", "waits"]);
    // The same letters inside another word are another word.
    expect(["Можеш ли да направиш бутона по-голям?", "Може ли да махнеш бутона от менюто?", "Какви са правилата?", "Можеш ли да изработиш лого?", "Ще разрешиш ли бисквитките?", "Има ли подготовка?"].map(askedAbout)).toEqual([null, null, null, null, null, null]);
    expect(["What works now?", "What works?", "Does the login work?", "Which button works?"].map(askedAbout)).toEqual(["works", "works", null, null]);
    // Asked to do something, not to say something.
    for (const text of ["Can you add a status page?", "Can you remove the review section?", "Could you please finish the running text?", "Can we add a token counter?", "Можеш ли да добавиш преглед на поръчките?", "Може ли да смениш думата готово?"]) expect(askedAbout(text), text).toBeNull();
    expect(["Can you tell me what is working?", "Could you please show what is ready?", "Can I see what is ready?", "Можеш ли да ми кажеш какво работи?", "Може ли да видя кое е готово?"].map(askedAbout)).toEqual(["works", "ready", "ready", "works", "ready"]);
    // Why something is so stands in no record.
    for (const text of ["Why is the login not working?", "So why is it still running?", "Защо не работи входът?", "А защо не е готово?"]) expect(askedAbout(text), text).toBeNull();
    // A long sentence is not a question to the records, whatever words are in it.
    expect(askedAbout("Can you make the page that is ready for the shop look a little warmer?")).toBeNull();
  });

  it("sees several jobs in a list or a row of three, not in one sentence", () => {
    expect(isBig("- a page\n- a mail")).toBe(true);
    expect(isBig("Add a comment box, send a mail, list the newest ones")).toBe(true);
    expect(isBig("Make the red buttons larger and rounder")).toBe(false);
  });

  it("finds the job at work a sentence is about by one of its longer words, else none", () => {
    const jobs = [run("run-a", { task: "Draw the harbour map" }), run("run-b", { task: "Translate the menu" })];
    expect(aboutJob("Make the harbour larger", jobs)?.id).toBe("run-a");
    expect(aboutJob("Make the map larger", jobs)).toBeNull();
    // Every sentence in "Harbour guide" may say harbour: that alone names no job.
    expect(aboutJob("Make the harbour larger", jobs, "Harbour guide")).toBeNull();
    expect(aboutJob("Shorten the harbour menu entries", [run("run-c", { task: "Translate the menu entries" })], "Harbour guide")?.id).toBe("run-c");
  });

  it("finds it by a word of its title or of its brief (TASK-4089)", () => {
    const jobs = [run("run-a", { title: "Observability", task: "Build charts about errors" }), run("run-b", { title: "Visitors see the harbour", task: "TASK-7: Build observability graphs" })];
    expect(aboutJob("The charts need a smaller header", jobs)?.id).toBe("run-a");
    expect(aboutJob("Observability needs a smaller header", jobs.slice(1))?.id).toBe("run-b");
    expect(aboutJob("Make the harbour larger", jobs)?.id).toBe("run-b");
    expect(aboutJob("Translate the pricing page", [run("run-c", { title: "Translate the menu", task: "Translate the menu" })])).toBeNull();
  });

  it("does not send a new job to an agent at work for a word any job may have: what is to be done, or one between the others", () => {
    const at = (task: string) => [run("run-a", { task })];
    expect(aboutJob("Create a pricing page", at("Create a contact form"))).toBeNull();
    expect(aboutJob("Translate the pricing page", at("Translate the menu"))).toBeNull();
    expect(aboutJob("Please create a page where people should pay", at("Please create a form where visitors should write"))).toBeNull();
    expect(aboutJob("Създай страница с цени", at("Създай форма за контакт"))).toBeNull();
    expect(aboutJob("Моля те, направи страница, която трябва да е синя", at("Искам форма, която трябва да праща поща, направи я"))).toBeNull();
    for (const [said, task] of [
      ["Bitte erstelle eine Preisseite", "Bitte erstelle ein Kontaktformular"], ["Por favor quiero crear una lista de precios", "Por favor quiero crear un formulario"], ["Je voudrais ajouter une page de prix", "Je voudrais ajouter un formulaire"],
      ["Vorrei aggiungere una pagina prezzi", "Per favore, vorrei aggiungere un modulo"], ["Graag een nieuwe prijspagina maken", "Kun je graag een nieuwe kaart maken"], ["Snälla skapa en prissida", "Kan du snälla skapa ett formulär"],
    ]) expect(aboutJob(said, at(task)), said).toBeNull();
    expect(aboutJob("Bitte das Kontaktformular größer machen", at("Bitte erstelle ein Kontaktformular"))?.id).toBe("run-a");
    // A name that begins with the thing: it is the first word of both only where both say the same to do.
    expect(aboutJob("Make the harbour larger", at("Harbour map"))?.id).toBe("run-a");
    expect(aboutJob("Could you translate the pricing page", at("Translate the menu"))).toBeNull();
    for (const text of ["Let's translate the pricing page", "Hey, I'd just like you to translate the pricing page", "OK, now let us translate the pricing page next"]) expect(aboutJob(text, at("Translate the menu")), text).toBeNull();
    for (const text of ["Моля те, преведи страницата с цени", "Хайде сега да преведем страницата с цени", "Бих искал да преведи страницата с цени", "А нека преведи страницата с цени"]) expect(aboutJob(text, at("Преведи менюто")), text).toBeNull();
    // The thing itself still finds its job, also after such a word.
    expect(aboutJob("Create a larger contact form", at("Create a contact form"))?.id).toBe("run-a");
    expect(aboutJob("Направи формата за контакт по-голяма", at("Създай форма за контакт"))?.id).toBe("run-a");
  });
});

describe("helpLog: what the assistant helped with, one entry for each task", () => {
  /** Helped once for each outcome, a minute apart, the first at `from`. */
  const rounds = (from: number, ...outcomes: HelpRoundOutcome[]): HelpRound[] => outcomes.map((outcome, i) => ({ at: from + i * 60_000, open: `Wrong ${i + 1}`, guidance: `Try ${i + 1}`, outcome }));
  const stop = { source: "checker", rounds: 2, max: 2, openPoint: "It is red.", taskId: null, at: NOW } as const;
  const stuck = { status: "gave_up", fixRounds: { used: 2, max: 2, bySource: {}, stop } } as Partial<Run>;
  const only = (more: Partial<Work>) => { const log = helpLog(work(more)); expect(log).toHaveLength(1); return { ended: log[0].ended, hard: log[0].hard }; };
  const ofRun = (more: Partial<Run>) => only({ runs: [run("run-a", more)] });
  const ofTeam = (more: Record<string, unknown>, decisions: DecisionEntry[] = []) => only({ teams: [team("team-a", more as never)], decisions });

  it("makes one entry of a run or a team however often it was helped, the one helped last first, and none of the rest", () => {
    const log = helpLog(work({
      runs: [run("run-old", { helpRounds: rounds(NOW - 3 * DAY, "open", "cleared") }), run("run-never"), run("run-empty", { helpRounds: [] }), run("run-new", { helpRounds: rounds(NOW - DAY, "cleared") })],
      teams: [team("team-mid", { status: "done", helpRounds: rounds(NOW - 2 * DAY, "open", "open", "cleared") })],
    }));
    expect(log.map((x) => [x.item.id, x.rounds.length, x.ended, x.hard])).toEqual([["run-new", 1, "solved", false], ["team-mid", 3, "solved", false], ["run-old", 2, "solved", false]]);
  });

  it("calls a task hard at the limit, also once the owner was told and while it is helped again, and never before", () => {
    expect(ofRun({ ...stuck, helpRounds: rounds(NOW, "open", "open") })).toEqual({ ended: "open", hard: false });
    expect(ofRun({ ...stuck, helpRounds: rounds(NOW, "open", "open", "open") })).toEqual({ ended: "open", hard: true });
    // The count the owner's card goes by starts again here; the task is as hard as it was.
    const told = rounds(NOW, "open", "open", "owner");
    expect(openHelpRounds(told)).toEqual([]);
    expect(ofRun({ ...stuck, helpRounds: told })).toEqual({ ended: "owner", hard: true });
    expect(ofRun({ status: "running", helpRounds: rounds(NOW, "open", "open", "owner", "working") })).toEqual({ ended: "working", hard: true });
    // A round at work counts for nothing yet, and what was cleared before is over.
    expect(ofRun({ status: "running", helpRounds: rounds(NOW, "open", "open", "working") })).toEqual({ ended: "working", hard: false });
    expect(ofRun({ ...stuck, helpRounds: rounds(NOW, "open", "open", "owner", "cleared", "open") })).toEqual({ ended: "open", hard: false });
    expect(ofTeam({ status: "stopped", fixCap: stop, capWake: { at: NOW, told: true, owner: true }, helpRounds: told })).toEqual({ ended: "owner", hard: true });
  });

  it("takes it out of the hard ones once it is cleared, stopped or merged, and says which", () => {
    const told = rounds(NOW, "open", "open", "owner");
    expect(ofRun({ helpRounds: [...told, ...rounds(NOW + DAY, "cleared")] })).toEqual({ ended: "solved", hard: false });
    expect(ofRun({ status: "stopped", helpRounds: told })).toEqual({ ended: "stopped", hard: false });
    expect(ofRun({ pr: { phase: "merged" } as never, helpRounds: told })).toEqual({ ended: "merged", hard: false });
    expect(ofTeam({ status: "stopped", helpRounds: told })).toEqual({ ended: "stopped", hard: false });
    expect(ofTeam({ status: "done", pr: { phase: "merged", number: 7 }, helpRounds: told })).toEqual({ ended: "merged", hard: false });
    // The owner sent it on themselves and it was done: no round says so, the record does.
    expect(ofRun({ helpRounds: told })).toEqual({ ended: "solved", hard: false });
    expect(ofTeam({ status: "done", helpRounds: told })).toEqual({ ended: "solved", hard: false });
    // The owner kept it, or stopped it at its limit.
    expect(ofRun({ ...stuck, fixRounds: { ...stuck.fixRounds!, stop: { ...stop, ownerLeft: true } }, helpRounds: told })).toEqual({ ended: "owner", hard: false });
    expect(ofTeam({ status: "stopped", fixCap: stop, capWake: null, helpRounds: told })).toEqual({ ended: "owner", hard: false });
    // The assistant could not be told, and the owner's card is open: it is nobody's yet.
    expect(ofTeam({ status: "stopped", fixCap: stop, capWake: null, helpRounds: told }, [asked("dec-a", { teamId: "team-a" })])).toEqual({ ended: "owner", hard: true });
    // Whether anybody is asked was not read yet: nobody says the owner kept it.
    expect(helpLog({ runs: [], teams: [team("team-a", { status: "stopped", fixCap: stop, capWake: null, helpRounds: told } as never)], decisions: null })[0]).toMatchObject({ ended: "owner", hard: true });
  });

  it("is done with a run taken as it is, however often it was helped: not hard, not open", () => {
    const helped = rounds(NOW, "open", "open", "owner");
    expect(ofRun({ ...stuck, helpRounds: helped }).hard).toBe(true);
    const accepted = { status: "completed", fixRounds: { used: 2, max: 2, bySource: {}, stop: null }, acceptance: { state: "accepted" } } as Partial<Run>;
    expect(ofRun({ ...accepted, helpRounds: helped })).toEqual({ ended: "solved", hard: false });
  });

  it("goes by how a solved one stands since: merged, stopped, or at work again, and solved otherwise", () => {
    const cleared = rounds(NOW, "open", "cleared");
    expect(ofTeam({ status: "done", pr: { phase: "merged", number: 7 }, helpRounds: cleared })).toEqual({ ended: "merged", hard: false });
    expect(ofTeam({ status: "working", helpRounds: cleared })).toEqual({ ended: "working", hard: false });
    expect(ofTeam({ status: "stopped", helpRounds: cleared })).toEqual({ ended: "stopped", hard: false });
    expect(ofRun({ pr: { phase: "merged" } as never, helpRounds: cleared })).toEqual({ ended: "merged", hard: false });
    expect(ofRun({ status: "running", helpRounds: cleared })).toEqual({ ended: "working", hard: false });
    expect(ofRun({ status: "stopped", helpRounds: cleared })).toEqual({ ended: "stopped", hard: false });
    for (const status of ["gave_up", "failed", "paused"]) expect(ofRun({ status: status as never, helpRounds: cleared })).toEqual({ ended: "solved", hard: false });
  });

  it("says it is being worked on only while it is", () => {
    const told = rounds(NOW, "open", "open", "owner");
    expect(ofRun({ status: "running", helpRounds: told }).ended).toBe("working");
    expect(ofRun({ review: { state: "working" } as never, helpRounds: told }).ended).toBe("working");
    expect(ofRun({ acceptance: { state: "checking" } as never, helpRounds: told }).ended).toBe("working");
    expect(ofTeam({ status: "working", helpRounds: told }).ended).toBe("working");
    // Held halfway, or failed: nobody is at it.
    expect(ofRun({ status: "paused", helpRounds: rounds(NOW, "open", "working") }).ended).toBe("open");
    expect(ofRun({ status: "failed", helpRounds: rounds(NOW, "open") }).ended).toBe("open");
    expect(ofRun({ review: { state: "needs_owner" } as never, helpRounds: rounds(NOW, "open") }).ended).toBe("open");
    expect(ofRun({ acceptance: { state: "failed" } as never, helpRounds: rounds(NOW, "open") }).ended).toBe("open");
    expect(ofTeam({ status: "done", capWake: { at: NOW, told: true }, tasks: [{ status: "rejected" }], helpRounds: rounds(NOW, "open") }).ended).toBe("open");
  });
});

describe("groupNow: all projects at once, each run and team in one of four", () => {
  /** Which group each stands in, as the page counts them: never in two. */
  const where = (more: Partial<Work>) => {
    const g = groupNow(work(more)), part = (name: string, of: typeof g.done) => [...of.runs, ...of.teams, ...of.starts].map((x) => [x.id, name]);
    const all = [...g.waiting.map((x) => [x.item?.id ?? x.asks[0].id, "waiting"]), ...part("running", g.running), ...g.running.checked.map((x) => [x.id, "running"]), ...part("queued", g.queued), ...part("done", g.done)];
    expect(new Set(all.map(([id]) => id)).size).toBe(all.length);
    return Object.fromEntries(all);
  };

  it("puts a running, a queued, a being-checked and a finished run each where it belongs, once", () => {
    const runs = [
      run("run-live", { status: "running" }), run("run-wait", { status: "queued" }), run("run-done"),
      run("run-checked", { acceptance: { state: "checking" } as never }), run("run-looked"), run("run-look", { status: "running", reviewOf: "run-looked" }),
      run("run-steps", { status: "finishing" }), run("run-ci", { pr: { phase: "waiting", number: 7 } as never }), run("run-loop", { review: { state: "polling" } as never }),
    ];
    const g = groupNow(work({ runs }));
    expect(ids(g.running.runs)).toEqual(["run-live"]);
    expect(ids(g.queued.runs)).toEqual(["run-wait"]);
    expect(ids(g.done.runs)).toEqual(["run-done"]);
    // What the box checks by itself is still at work, and says so on its line.
    expect(ids(g.running.checked).sort()).toEqual(["run-checked", "run-ci", "run-looked", "run-loop", "run-steps"]);
    expect(g.waiting).toEqual([]);
  });

  it("gives what checks a run no line of its own, at work or over, whatever it checks", () => {
    const own = ["reviewOf", "acceptanceOf", "reviewLoopOf"] as const;
    for (const of of own) for (const status of ["running", "queued", "completed", "failed"] as const) {
      const is = where({ runs: [run("run-a"), run("run-b", { status, [of]: "run-a" })] });
      expect(is, `${of} ${status}`).toEqual({ "run-a": status === "running" || status === "queued" ? "running" : "done" });
    }
    // Between its end and its checker's start.
    expect(where({ runs: [run("run-a", { chainOpen: true })] })).toEqual({ "run-a": "running" });
    // Sent back to be fixed, it is at work again. A look at a look is the first one's too.
    expect(where({ runs: [run("run-a", { status: "running" }), run("run-b", { status: "running", acceptanceOf: "run-a" })] })).toEqual({ "run-a": "running" });
    expect(where({ runs: [run("run-a"), run("run-b", { reviewOf: "run-a" }), run("run-c", { status: "running", acceptanceOf: "run-b" })] })).toEqual({ "run-a": "running" });
    // What it checks was cleared, or names itself: still none.
    for (const status of ["running", "queued", "paused", "completed"] as const) {
      expect(where({ runs: [run("run-b", { status, reviewLoopOf: "run-old" })] }), status).toEqual({});
      expect(where({ runs: [run("run-b", { status, reviewOf: "run-b" })] }), status).toEqual({});
    }
    // What such a one asks is not lost with it: the question stands for itself.
    expect(where({ runs: [run("run-b", { status: "running", reviewOf: "run-old" })], decisions: [asked("dec-a", { runId: "run-b" })] })).toEqual({ "dec-a": "waiting" });
  });

  it("makes a team one line, with nobody in it a line beside it", () => {
    const member = run("run-m", { status: "running", team: { id: "team-a", role: "worker", taskId: "t1" } }), checker = run("run-c", { status: "running", acceptanceOf: "run-m" });
    for (const [status, group] of [["queued", "queued"], ["planning", "running"], ["working", "running"], ["reviewing", "running"], ["done", "done"], ["failed", "done"], ["stopped", "done"]] as const) {
      expect(where({ teams: [team("team-a", { status })], runs: [member, checker] }), status).toEqual({ "team-a": group });
    }
    // Its team is off the list: it stands for itself while it works.
    expect(where({ runs: [member] })).toEqual({ "run-m": "running" });
    expect(where({ runs: [{ ...member, status: "completed" }] })).toEqual({});
  });

  it("makes only a question, a stuck one and what the owner alone sets going wait for the owner", () => {
    const is = (more: Partial<Run>) => where({ runs: [run("run-a", more)] })["run-a"];
    expect(is({ status: "draft" })).toBe("waiting");
    expect(is({ status: "paused", pauseReason: { kind: "owner" } })).toBe("waiting");
    // This one the box goes on with by itself.
    expect(is({ status: "paused", pauseReason: { kind: "allowance", meter: "anthropic", resetsAt: null, message: "" } })).toBe("queued");
    expect(is({ status: "paused", pauseReason: { kind: "allowance", meter: "weekly", resetsAt: null, message: "" } })).toBe("waiting");
    // So does a team at work with a member the owner has to set going; one that is over does not.
    const held = [run("run-m", { status: "paused", team: { id: "team-a", role: "worker", taskId: null } })];
    expect(where({ teams: [team("team-a", { status: "working" })], runs: held })).toEqual({ "team-a": "waiting" });
    expect(where({ teams: [team("team-a", { status: "failed" })], runs: held })).toEqual({ "team-a": "done" });
    // A checker that is held waits for the owner too.
    expect(where({ runs: [run("run-a"), run("run-b", { status: "paused", reviewOf: "run-a" })] })).toEqual({ "run-a": "waiting" });
    const g = groupNow(work({ runs: [run("run-new", { acceptance: { state: "checking" } as never, completedAt: NOW }), run("run-ask", { status: "gave_up" }), run("run-live", { status: "running" })], decisions: [asked("dec-a", { runId: "run-ask" }), asked("dec-b", { runId: "run-live" }), asked("dec-x", { runId: "run-gone" }), asked("dec-old", { runId: "run-new", status: "closed" })] }));
    expect(g.waiting.map((x) => [x.item?.id, x.asks.map((d) => d.id)])).toEqual([[undefined, ["dec-x"]], ["run-ask", ["dec-a"]], ["run-live", ["dec-b"]]]);
    expect([g.running.runs, ids(g.running.checked), g.done.runs]).toEqual([[], ["run-new"], []]);
    // A question of a checker, or of a member, is its run's or its team's.
    expect(where({ runs: [run("run-a"), run("run-b", { reviewOf: "run-a" })], decisions: [asked("dec-a", { runId: "run-b" })] })).toEqual({ "run-a": "waiting" });
    expect(where({ teams: [team("team-a", { status: "failed" })], runs: [run("run-m", { team: { id: "team-a", role: "worker", taskId: null } })], decisions: [asked("dec-a", { runId: "run-m" })] })).toEqual({ "team-a": "waiting" });
  });

  it("puts finished work under Done, merged or not: nothing of it waits for the owner", () => {
    const pr = (phase: string) => ({ phase, number: 7 }) as never;
    for (const more of [{ pr: pr("blocked") }, { pr: pr("merged") }, { worktree: { result: { kind: "unmerged" } } as never }, { acceptance: { state: "passed" } as never }, { pr: pr("blocked"), completedAt: NOW - REVIEW_MS }]) {
      expect(where({ runs: [run("run-a", more)] }), JSON.stringify(more)).toEqual({ "run-a": "done" });
    }
    for (const phase of ["left_open", "green", "merged", "failed"]) expect(where({ teams: [team("team-a", { status: "done", pr: pr(phase) })] }), phase).toEqual({ "team-a": "done" });
    // The project's own page still calls it ready to be looked at.
    expect(ids(groups({ runs: [run("run-a", { worktree: { result: { kind: "unmerged" } } as never })], teams: [team("team-a", { status: "done", pr: pr("left_open") })] }).ready).sort()).toEqual(["run-a", "team-a"]);
  });

  it("keeps what failed, gave up or was stopped with what is over, and a refused start with it", () => {
    for (const status of ["failed", "gave_up", "stopped"] as const) expect(where({ runs: [run("run-a", { status, acceptance: { state: "checking" } as never })] })).toEqual({ "run-a": "done" });
    const start = (id: string, failedAt: number | null) => ({ id, kind: "run", task: "New", projectId: "site", directory: null, source: "owner", requestedAt: NOW, step: "checking", error: null, failedAt }) as never;
    expect(where({ starts: [start("run-new", null), start("run-no", NOW), start("run-a", null)], runs: [run("run-a", { status: "running" })] })).toEqual({ "run-new": "running", "run-no": "done", "run-a": "running" });
  });
});
