import type { Project, Run } from "@/components/coding/model";
import type { TeamTaskView, TeamView } from "@/components/CodingTeamPage";
import type { DecisionEntry } from "@/lib/coding-decision-state";
import type { FinishStepOutcome } from "@/lib/coding-finish-steps";
import type { RunAcceptance } from "@/lib/coding-acceptance";
import type { PrState } from "@/lib/coding-pr-state";
import type { AppAsk } from "./app-boxes";

/** The Coding Agent's pretend box: the tasks, teams, questions and projects on it (TASK-3907). Invented, all of it. */

const SECOND = 1_000, MIN = 60 * SECOND, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const HOME = "/home/clawbox";
export const FOLDER = `${HOME}/Projects`;
const OWN_PROJECTS = `${HOME}/clawbox/data/code-projects`;
export type Say = (en: string, bg: string) => string;
export const sayIn = (locale: string): Say => (en, bg) => (locale === "bg" ? bg : en);

export const repoOf = (folder: string) => `https://github.com/example/${folder}`;
export const placeOf = (folder: string) => (folder === "plant-watch" || folder === "pantry-list" ? `${OWN_PROJECTS}/${folder}` : `${FOLDER}/${folder}`);

/** A task still at work: what it has yet to write down, how long that takes, and how it ends. */
export interface Job { lines: string[]; ms: number; helper?: { type: string; description: string }; steps?: FinishStepOutcome[]; end: Partial<Run> }

export function newRun(more: Partial<Run> & Pick<Run, "id" | "task">): Run {
  return {
    directory: placeOf("garden-planner"), projectId: null, source: "owner", status: "completed", startedAt: Date.now(), completedAt: null, summary: null, error: null, numTurns: 0, maxTurns: 200,
    filesTouched: [], permissionDenials: 0, denials: [], deniedActions: [], progress: [], progressAt: [], effort: "high", provider: "clawbox-ai", model: "claude-sonnet-5-6", modelsUsed: ["claude-sonnet-5-6"],
    subagentsActive: 0, subagentsTotal: 0, subagents: [], activeSubagents: [], thinkingTokens: 0, tokensUsed: 0, sessionId: `session-${more.id}`, todos: [], artifacts: [], messages: [], ...more,
  };
}

/** The same moment of a task is always the same record: `spent` is how long it has worked since the page was opened. */
export function workedOn(run: Run, job: Job, spent: number): Run {
  const share = Math.min(1, spent / job.ms), now = Date.now();
  const todos = run.todos ?? [], undone = todos.findIndex((step) => step.status !== "completed"), from = undone < 0 ? todos.length : undone;
  const at = Math.min(todos.length, from + Math.floor(share * (todos.length - from)));
  const lines = job.lines.slice(0, Math.ceil(share * job.lines.length));
  const helping = Boolean(job.helper) && share >= 0.15 && share < 0.6, helped = Boolean(job.helper) && share >= 0.6;
  const began = now - spent + 0.15 * job.ms;
  return {
    ...run,
    todos: todos.map((step, i) => ({ ...step, status: i < at ? "completed" : i === at ? "in_progress" : "pending" })),
    progress: [...run.progress, ...lines], progressAt: [...(run.progressAt ?? []), ...lines.map((_, i) => Math.round(now - spent + (i / job.lines.length) * job.ms))],
    numTurns: run.numTurns + lines.length * 2, tokensUsed: (run.tokensUsed ?? 0) + Math.round(spent * 0.9), lastActivityAt: now,
    ...(job.helper ? {
      subagentsTotal: (run.subagentsTotal ?? 0) + (helping || helped ? 1 : 0), subagentsActive: helping ? 1 : 0,
      subagentsByType: { ...run.subagentsByType, ...(helping || helped ? { [job.helper.type]: (run.subagentsByType?.[job.helper.type] ?? 0) + 1 } : {}) },
      activeSubagents: helping ? [{ ...job.helper, startedAt: began }] : [],
      subagents: [...(run.subagents ?? []), ...(helped ? [{ ...job.helper, startedAt: began, endedAt: now - spent + 0.6 * job.ms, refused: false }] : [])],
    } : {}),
  };
}

const spread = (from: number, until: number, count: number) => Array.from({ length: count }, (_, i) => Math.round(from + ((until - from) * i) / Math.max(1, count - 1)));
const steps = (contents: string[], done: number, live = true) => contents.map((content, i) => ({ content, activeForm: content, status: i < done ? "completed" : i === done && live ? "in_progress" : "pending" }));
const passed = (say: Say, files: number): FinishStepOutcome[] => [
  { id: "tests", name: "Tests", command: "npm test", result: "pass", reason: null, durationMs: 6_400, output: `${files * 4} passed` },
  { id: "lint", name: "Lint", command: "npx eslint .", result: "pass", reason: null, durationMs: 3_100, output: "" },
  { id: "git-identity", name: "Commit identity", command: "", result: "pass", reason: say("The commits carry this box's name.", "Записаното е с името на тази кутия."), durationMs: 40, output: "" },
];
const accepted = (texts: string[], how: "pass" | "fail" = "pass"): RunAcceptance => ({
  minFiles: 3, given: false, state: how === "pass" ? "passed" : "failed", rounds: 1, fixRounds: 0, drafts: 1, outside: [], checkerRunId: null, checkedAt: Date.now() - DAY, note: null, chain: null, checkout: null,
  checks: texts.map((text, i) => ({ id: `c${i + 1}`, text, evidence: i === 0 ? "screenshot" : "test", origin: "agent" })),
  results: texts.map((_, i) => ({ id: `c${i + 1}`, result: how === "fail" && i === texts.length - 1 ? "fail" : "pass", evidence: i === 0 ? "phone.png" : "npm test", checkedAt: Date.now() - DAY })),
});
export function pullRequest(folder: string, number: number, phase: PrState["phase"], more: Partial<PrState> = {}): PrState {
  return { phase, number, url: `${repoOf(folder)}/pull/${number}`, branch: `clawbox/task-${number}`, base: "main", checks: { total: 4, passed: phase === "waiting" ? 1 : 4, failed: 0, pending: phase === "waiting" ? 3 : 0 }, detail: null, startedAt: Date.now() - DAY, endedAt: phase === "merged" ? Date.now() - DAY + 9 * MIN : null, reviewOk: true, foundBy: "opened", ...more };
}
const proof = (...names: [string, number][]) => names.map(([name, bytes]) => ({ name, bytes, kind: name.endsWith(".png") ? "image" as const : name.endsWith(".md") ? "markdown" as const : "text" as const }));

/** The task Live Activity shows too: at work when the page is opened, done a few minutes later. */
function watering(say: Say, now: number): { run: Run; job: Job } {
  const began = now - 6 * MIN;
  const lines = ["Started with claude-sonnet-5-6", "Working in its own copy of the project on clawbox/watering-diary, forked from main", "Thinking…", "Read index.html", "Read src/watering.js", "Read config.yaml", "Plan: 5 tasks, 0 done", "Write src/diary.js", "Edit src/watering.js", "Bash npm test", "Edit index.html"];
  return {
    run: newRun({
      id: "run-watering", status: "running", startedAt: began, lastActivityAt: now, numTurns: 31, tokensUsed: 214_000, thinkingTokens: 18_200,
      task: say("Add a watering diary to the garden planner\n\nFor every bed: when it was watered, how much, and by whom. The last seven days on the first page. It has to work on a phone with wet hands, so big buttons.", "Дневник за поливане в градинския планер\n\nЗа всяка леха: кога е поливана, с колко и от кого. Последните седем дни на първата страница. Трябва да става от телефон с мокри ръце, значи големи бутони."),
      directory: `${placeOf("garden-planner")}/.clawbox/worktrees/run-watering`,
      worktree: { path: `${placeOf("garden-planner")}/.clawbox/worktrees/run-watering`, branch: "clawbox/watering-diary", base: "main", project: placeOf("garden-planner"), removed: false },
      todos: steps([say("Read how the planner keeps its beds", "Прочита как планерът пази лехите"), say("Keep a diary for every bed", "Дневник за всяка леха"), say("Show the last seven days", "Показва последните седем дни"), say("Make the buttons big enough for wet hands", "Прави бутоните големи за мокри ръце"), say("Test it on a phone screen", "Пробва го на екран на телефон")], 2),
      filesTouched: ["src/diary.js", "src/watering.js", "index.html"], progress: lines, progressAt: spread(began, now - 30 * SECOND, lines.length),
      subagentsTotal: 1, subagentsByType: { Explore: 1 }, subagents: [{ type: "Explore", description: say("Find where the beds are saved", "Намира къде се пазят лехите"), startedAt: began + MIN, endedAt: began + 3 * MIN, refused: false }],
      messages: [{ id: "m1", at: began + 2 * MIN, text: say("Please write the amounts in litres.", "Пиши количествата в литри, моля."), deliveredAt: began + 2 * MIN + 20 * SECOND, via: "mid_turn" }],
      artifacts: proof(["phone.png", 184_000]),
    }),
    job: {
      ms: 4 * MIN, helper: { type: "Test", description: say("Try the diary with a week of entries", "Пробва дневника с една седмица записи") },
      lines: ["Edit style.css", "Bash npm test", "Sub-agent started (Test): try the diary with a week of entries", "Edit src/diary.js", "Write tests/diary.test.js", "Sub-agent finished (Test)", "Bash npm test", "mcp__clawbox__browser_view_local", "Committed as 5d1f0ce", "Running 3 finish steps"],
      steps: passed(say, 4),
      end: {
        summary: say("The planner has a watering diary now.\n\n- Every bed keeps when it was watered, how many litres and by whom.\n- The first page shows the last seven days.\n- The buttons are 56 px high, so a wet thumb hits them.\n\nTested with 24 checks and on a phone-sized screen.", "Планерът вече има дневник за поливане.\n\n- Всяка леха пази кога е поливана, с колко литра и от кого.\n- Първата страница показва последните седем дни.\n- Бутоните са високи 56 px и се уцелват с мокър палец.\n\nПроверено с 24 теста и на екран с размер на телефон."),
        filesTouched: ["src/diary.js", "src/watering.js", "index.html", "style.css", "tests/diary.test.js"], commit: "5d1f0ce", artifacts: proof(["phone.png", 184_000], ["diary.png", 201_000], ["report.md", 1_900]),
        pr: pullRequest("garden-planner", 16, "merged", { startedAt: now, endedAt: now }),
        acceptance: accepted([say("A bed watered today is on the first page", "Леха, поливана днес, е на първата страница"), say("The amount is in litres", "Количеството е в литри"), say("A week without watering says so", "Седмица без поливане се казва ясно")]),
      },
    },
  };
}

export interface CodingRecords { runs: Run[]; jobs: Record<string, Job>; teams: TeamPlan[]; decisions: DecisionEntry[]; projects: Project[] }

/** What is on the box when the page is opened. */
export function codingRecords({ state, locale }: Pick<AppAsk, "state" | "locale">): CodingRecords {
  const say = sayIn(locale), now = Date.now();
  if (state === "new") return { runs: [], jobs: {}, teams: [], decisions: [], projects: [] };
  const live = watering(say, now), attention = state === "attention";
  const plant = placeOf("plant-watch"), pantry = placeOf("pantry-list");
  const own = { plant: { directory: plant, projectId: "plant-watch" }, pantry: { directory: pantry, projectId: "pantry-list" } };
  const settled: Run[] = [
    newRun({
      id: "run-frostday", task: say("Warn me on evenings with frost", "Предупреждение за вечери със слана"), startedAt: now - DAY - 3 * HOUR, completedAt: now - DAY - 3 * HOUR + 17 * MIN, numTurns: 44, tokensUsed: 268_000, thinkingTokens: 21_000,
      summary: say("The planner looks at the forecast at six in the evening. When the night will be colder than 2 degrees it sends one message, with the beds that need a cover.\n\nIf the forecast cannot be read, it says that instead of staying quiet.", "Планерът гледа прогнозата в шест вечерта. Ако нощта ще е под 2 градуса, праща едно съобщение с лехите, които трябва да се покрият.\n\nАко прогнозата не може да се прочете, казва го, вместо да мълчи."),
      filesTouched: ["src/frost.js", "src/garden.js", "config.yaml", "tests/frost.test.js", "README.md"], commit: "9b04e7a", pr: pullRequest("garden-planner", 14, "merged"), finishSteps: { verdict: "passed", steps: passed(say, 5), checkedAt: now - DAY - 3 * HOUR + 16 * MIN },
      acceptance: accepted([say("A cold night sends one message", "Студена нощ праща едно съобщение"), say("A warm night sends nothing", "Топла нощ не праща нищо"), say("An unread forecast is said", "Непрочетена прогноза се казва")]),
      todos: steps([say("Read the forecast", "Чете прогнозата"), say("Choose the beds to cover", "Избира лехите за покриване"), say("Send one message", "Праща едно съобщение")], 3, false),
      artifacts: proof(["message.png", 96_000], ["phone.png", 184_000], ["report.md", 2_300], ["tests.txt", 1_100]),
      progress: ["Started with claude-sonnet-5-6", "Read src/garden.js", "Bash npm test", "Write src/frost.js", "Edit config.yaml", "Write tests/frost.test.js", "Bash npm test", "Committed as 9b04e7a", "Opened pull request #14 into main", "Merged into the base branch", "Finished: completed"], progressAt: spread(now - DAY - 3 * HOUR, now - DAY - 3 * HOUR + 17 * MIN, 11),
    }),
    newRun({
      id: "run-pantry01", ...own.pantry, task: say("Sort the pantry by what runs out first", "Килерът подреден по това, което свършва първо"), startedAt: now - 2 * DAY, completedAt: now - 2 * DAY + 11 * MIN, numTurns: 27, tokensUsed: 131_000,
      summary: say("The list starts with what runs out first. Things without a date are at the end, under their own title.", "Списъкът започва с това, което свършва първо. Нещата без дата са накрая, под отделно заглавие."),
      filesTouched: ["app.js", "index.html"], commit: "c71a2f0", finishSteps: { verdict: "passed", steps: passed(say, 2), checkedAt: now - 2 * DAY + 11 * MIN }, artifacts: proof(["list.png", 140_000]),
      progress: ["Started with claude-sonnet-5-6", "Read app.js", "Edit app.js", "Edit index.html", "Bash npm test", "Committed as c71a2f0", "Finished: completed"], progressAt: spread(now - 2 * DAY, now - 2 * DAY + 11 * MIN, 7),
    }),
    newRun({
      id: "run-iconset1", ...own.plant, task: say("Draw a small picture for every plant", "Малка рисунка за всяко растение"), status: "stopped", startedAt: now - 3 * DAY, completedAt: now - 3 * DAY + 6 * MIN, numTurns: 12, tokensUsed: 58_000, resumable: true,
      summary: say("Stopped by you after the first four of eleven plants.", "Спряна от вас след първите четири от единайсет растения."), filesTouched: ["pictures/basil.svg", "pictures/fig.svg", "pictures/mint.svg", "pictures/tomato.svg"],
      todos: steps([say("List the plants", "Изброява растенията"), say("Draw them", "Рисува ги"), say("Put them in the list", "Слага ги в списъка")], 1), progress: ["Started with claude-sonnet-5-6", "Read plants.json", "Write pictures/basil.svg", "Write pictures/fig.svg", "Stop requested", "Finished: stopped"], progressAt: spread(now - 3 * DAY, now - 3 * DAY + 6 * MIN, 6),
    }),
    newRun({
      id: "run-barcode1", ...own.pantry, task: say("Read the barcode with the phone's camera", "Чете баркода с камерата на телефона"), status: "failed", startedAt: now - 4 * DAY, completedAt: now - 4 * DAY + 21 * MIN, numTurns: 60, tokensUsed: 402_000, resumable: true,
      error: say("The camera needs a secure address, and this page is opened without one. The rest is written; try again when the box has a name of its own.", "Камерата иска защитен адрес, а тази страница се отваря без него. Останалото е написано; опитайте пак, когато кутията има свое име."),
      filesTouched: ["scan.js", "index.html"], permissionDenials: 1, deniedActions: ["Bash npm install zebra-scan"], denials: [{ text: "Bash npm install zebra-scan", rule: "Bash(npm install *)", refusal: null }],
      progress: ["Started with claude-sonnet-5-6", "Read index.html", "Write scan.js", "Bash npm install zebra-scan", "Finished: failed"], progressAt: spread(now - 4 * DAY, now - 4 * DAY + 21 * MIN, 5),
    }),
  ];
  const old: [string, string, "garden" | "plant" | "pantry"][] = [
    ["Put the beds in the order they are in the garden", "Лехите в реда, в който са в градината", "garden"], ["A dark look for the evening", "Тъмен вид за вечерта", "plant"], ["Add a shopping list", "Списък за пазаруване", "pantry"],
    ["Show how much water the week took", "Колко вода е отишла за седмицата", "garden"], ["Remember who gave me each plant", "Кой ми е дал всяко растение", "plant"], ["Two shelves instead of one", "Два рафта вместо един", "pantry"],
    ["Make the first page load faster on an old phone, and keep the pictures sharp", "Първата страница да се отваря по-бързо на стар телефон, а снимките да останат ясни", "garden"], ["Fix the date on the last watering", "Поправена дата на последното поливане", "plant"],
  ];
  const older = Array.from({ length: 47 }, (_, i) => {
    const [en, bg, where] = old[i % old.length], started = now - (5 + i) * DAY - (i % 7) * HOUR;
    return newRun({ id: `run-old${String(10_000 + i)}`, ...(where === "garden" ? {} : own[where]), task: say(en, bg) + (i < old.length ? "" : ` (${1 + Math.floor(i / old.length)})`), status: i % 9 === 4 ? "failed" : i % 13 === 6 ? "stopped" : "completed", startedAt: started, completedAt: started + (4 + (i % 11)) * MIN, numTurns: 9 + i, tokensUsed: 40_000 + i * 3_100, filesTouched: ["index.html", "app.js"].slice(0, 1 + (i % 2)), summary: i % 9 === 4 ? null : say("Done and checked.", "Готово и проверено."), error: i % 9 === 4 ? say("It could not finish: two tests still failed.", "Не успя: два теста още падаха.") : null, progress: ["Started with claude-sonnet-5-6", `Finished: ${i % 9 === 4 ? "failed" : i % 13 === 6 ? "stopped" : "completed"}`], progressAt: [started, started + 4 * MIN], commit: i % 9 === 4 ? null : `a${(0x31c80 + i * 977).toString(16)}` });
  });
  const waiting: Run[] = attention ? [
    newRun({
      id: "run-printed1", task: say("Make a page I can print for the shed", "Страница, която да разпечатам за бараката"), status: "paused", pauseReason: { kind: "owner" }, startedAt: now - 52 * MIN, numTurns: 19, tokensUsed: 88_000, resumable: true, filesTouched: ["print.css"],
      todos: steps([say("Lay the beds on one page", "Лехите на една страница"), say("Add the seeds for each", "Семената за всяка"), say("Try it on paper", "Проба на хартия")], 1),
      denials: [{ text: "Bash lp print.pdf", rule: "Bash(lp *)", refusal: null }], deniedActions: ["Bash lp print.pdf"], permissionDenials: 1,
      progress: ["Started with claude-sonnet-5-6", "Read index.html", "Write print.css", "Paused — resume to continue"], progressAt: spread(now - 52 * MIN, now - 31 * MIN, 4),
    }),
    newRun({
      id: "run-seedlist", task: say("Bring in the seed list from last year", "Внасяне на миналогодишния списък със семена"), startedAt: now - 5 * HOUR, completedAt: now - 5 * HOUR + 23 * MIN, numTurns: 38, tokensUsed: 190_000, filesTouched: ["src/seeds.js", "seeds.csv", "tests/seeds.test.js"], commit: "e20b9d4",
      summary: say("All 84 seeds are in. Six had no year, and are marked.", "Внесени са всичките 84 вида семена. Шест нямаха година и са отбелязани."), pr: pullRequest("garden-planner", 15, "waiting", { checks: { total: 4, passed: 4, failed: 0, pending: 0 }, startedAt: now - 4 * HOUR }),
      review: { prNumber: 15, url: `${repoOf("garden-planner")}/pull/15`, base: "main", round: 1, maxRounds: 3, state: "clean", checks: [{ name: "tests", state: "pass", url: null }, { name: "lint", state: "pass", url: null }] as NonNullable<Run["review"]>["checks"], unresolvedThreads: 0, reviewDecision: "APPROVED", lastPolledAt: now - 12 * MIN, roundStartedAt: now - 4 * HOUR, detail: null, fixRunId: null, fixMode: null, fixDetail: null },
      artifacts: proof(["seeds.png", 122_000]), finishSteps: { verdict: "passed", steps: passed(say, 3), checkedAt: now - 5 * HOUR + 22 * MIN }, progress: ["Started with claude-sonnet-5-6", "Write src/seeds.js", "Bash npm test", "Committed as e20b9d4", "Opened pull request #15 into main", "Finished: completed"], progressAt: spread(now - 5 * HOUR, now - 5 * HOUR + 23 * MIN, 6),
    }),
    newRun({
      id: "run-moisture", ...own.plant, task: say("Read the moisture sensor in the greenhouse", "Чете датчика за влага в оранжерията"), startedAt: now - 7 * HOUR, completedAt: now - 7 * HOUR + 14 * MIN, numTurns: 33, tokensUsed: 141_000, filesTouched: ["sensor.js"], commit: "77af310", summary: say("The sensor is read every ten minutes.", "Датчикът се чете на всеки десет минути."),
      pr: pullRequest("plant-watch", 7, "blocked", { checks: { total: 3, passed: 2, failed: 1, pending: 0 } }), ci: { prNumber: 7, checks: ["tests"], tests: [say("a wet sensor reads 100", "мокър датчик показва 100")], files: ["sensor.js"], excerpt: "expected 100, received 97\n  at tests/sensor.test.js:18", unread: [], attempt: 0, fixRunId: null },
      progress: ["Started with claude-sonnet-5-6", "Write sensor.js", "Committed as 77af310", "CI failed on pull request #7: tests", "Finished: completed"], progressAt: spread(now - 7 * HOUR, now - 7 * HOUR + 14 * MIN, 5),
    }),
    newRun({ id: "run-calendar", task: say("Put the sowing days in my calendar", "Дните за сеитба в календара ми"), status: "queued", queued: { at: now - 4 * MIN, position: 1 }, startedAt: now - 4 * MIN, progress: ["Queued — number 1 in line for a slot"], progressAt: [now - 4 * MIN] }),
    newRun({ id: "run-compost1", ...own.plant, task: say("Work out how much compost each bed needs", "Колко компост трябва на всяка леха"), status: "draft", startedAt: now - 2 * HOUR, progress: ["Drafted — start it when ready"], progressAt: [now - 2 * HOUR] }),
  ] : [];
  const runs = [live.run, ...waiting, ...settled, ...older];
  const last = (belongs: (run: Run) => boolean) => { const run = runs.find(belongs); return run ? { id: run.id, status: run.status, task: run.task, startedAt: run.startedAt, completedAt: run.completedAt } : null; };
  const project = (folder: string, name: string, subject: string | null, date: number, more: Partial<Project> = {}): Project => ({ folder, directory: placeOf(folder), kind: "folder", name, lastCommit: subject ? { subject, date } : null, onDesktop: false, iconUrl: null, latestRun: last((run) => (run.projectId ?? (run.worktree?.project ?? run.directory).slice(FOLDER.length + 1)) === folder), app: null, ...more });
  return {
    runs, jobs: { [live.run.id]: live.job },
    teams: [
      ...(attention ? [teamPlan("helps", say("Let a neighbour water the garden while I am away", "Съсед да полива градината, докато ме няма"), "garden-planner", neighbour(say), 34 * SECOND)] : []),
      teamPlan("phone", say("A phone layout and reminders for Plant Watch", "Изглед за телефон и напомняния за Plant Watch"), "plant-watch", phoneWork(say), Infinity, now - 6 * DAY),
    ],
    decisions: [
      ...(attention ? [
        decision("dec-seedlst1", { kind: "merge", reason: "reviewClean", params: { prNumber: 15 }, runId: "run-seedlist", projectId: null, ask: "Pull request #15 is green and nothing on it is unresolved. Merge it now?", unblocks: "Merging lands the run's work on its base branch.", choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, { id: "leave", label: "Leave it to me" }], effect: "reviewLoop", createdAt: now - 12 * MIN }),
        decision("dec-printed1", { kind: "question", reason: "runQuestion", runId: "run-printed1", askedBy: "agent", ask: say("Should the page for the shed show the prices of the seeds too, or only the names and the dates? With the prices it takes two sheets.", "Да има ли на страницата за бараката и цените на семената, или само имената и датите? С цените стават два листа."), unblocks: "Your answer goes to the run as its next message.", choices: [{ id: "reply", label: "Send reply", recommended: true }], freeText: true, effect: "tellRun", createdAt: now - 31 * MIN }),
      ] : []),
      { ...decision("dec-frostday", { kind: "merge", reason: "reviewClean", params: { prNumber: 14 }, runId: "run-frostday", ask: "Pull request #14 is green and nothing on it is unresolved. Merge it now?", unblocks: "Merging lands the run's work on its base branch.", choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, { id: "leave", label: "Leave it to me" }], effect: "reviewLoop", createdAt: now - DAY - 2 * HOUR }), status: "closed", closedAt: now - DAY - HOUR, closedReason: "answered", answer: { choiceId: "mergeNow", text: null, by: "owner", via: "app", name: null, at: now - DAY - HOUR }, outcome: { ok: true, detail: null, at: now - DAY - HOUR } },
    ],
    projects: [
      project("garden-planner", say("Garden planner", "Градински планер"), say("Warn on evenings with frost", "Предупреждение за вечери със слана"), now - DAY, { app: { name: say("Garden planner", "Градински планер"), description: say("Beds, seeds and what to do this week", "Лехи, семена и какво има за вършене тази седмица"), kind: "web", port: 4311 } }),
      project("plant-watch", "Plant Watch", say("Phone layout", "Изглед за телефон"), now - 6 * DAY, { kind: "codeProject", onDesktop: true, app: { name: "Plant Watch", description: null, kind: "web", port: null } }),
      project("pantry-list", "Pantry List", say("Sort by what runs out first", "Подредба по това, което свършва първо"), now - 2 * DAY, { kind: "codeProject", onDesktop: true, app: { name: "Pantry List", description: null, kind: "web", port: null } }),
      project("old-experiments", "old-experiments", null, 0),
    ],
  };
}

function decision(id: string, more: Partial<DecisionEntry> & Pick<DecisionEntry, "kind" | "reason" | "ask" | "unblocks" | "choices">): DecisionEntry {
  return { id, key: `demo:${id}`, params: {}, runId: null, teamId: null, taskId: null, projectId: null, askedBy: "box", freeText: false, status: "open", createdAt: Date.now(), closedAt: null, closedReason: null, answer: null, outcome: null, effect: "none", ...more };
}

// ─── Teams: a planner, then each part made and looked over, one after another ───

interface Part { text: string; result: string; notes: string }
export interface TeamPlan { id: string; tag: string; goal: string; folder: string; parts: Part[]; createdAt: number; /** How far it is when the page is opened; Infinity for one that is done. */ before: number; stoppedAt: number | null }
const PLAN = 14 * SECOND, WORK = 42 * SECOND, LOOK = 14 * SECOND, LAST = 10 * SECOND;

export const teamPlan = (tag: string, goal: string, folder: string, parts: Part[], before = 0, createdAt = Date.now() - before): TeamPlan => ({ id: `team-${tag}001`, tag, goal, folder, parts, createdAt, before, stoppedAt: null });
const neighbour = (say: Say): Part[] => [
  { text: say("A link for the neighbour that shows only the watering", "Връзка за съседа, която показва само поливането"), result: say("The link opens one page with today's beds and nothing else.", "Връзката отваря една страница с днешните лехи и нищо друго."), notes: say("Checked: the rest of the planner is closed to it.", "Проверено: останалото от планера е затворено за нея.") },
  { text: say("A tick for every bed that was watered", "Отметка за всяка полята леха"), result: say("A tick is saved at once and shown on the first page.", "Отметката се записва веднага и се вижда на първата страница."), notes: say("Checked with two people ticking at the same time.", "Проверено с двама души, които отмятат едновременно.") },
  { text: say("One message in the evening with what was not watered", "Едно съобщение вечер с това, което не е полято"), result: say("At eight in the evening, and only when something was missed.", "В осем вечерта и само ако нещо е пропуснато."), notes: say("Checked: a day without a miss sends nothing.", "Проверено: ден без пропуск не праща нищо.") },
];
const phoneWork = (say: Say): Part[] => [
  { text: say("Lay the plants out in one column on a phone", "Растенията в една колона на телефон"), result: say("One column under 600 px, two above.", "Една колона под 600 px, две над това."), notes: say("Looks right at 360 and 390.", "Изглежда добре на 360 и 390.") },
  { text: say("Remind me at eight in the morning", "Напомняне в осем сутринта"), result: say("One reminder a day, with the names of the plants.", "По едно напомняне на ден, с имената на растенията."), notes: say("Checked with a day that has nothing to water.", "Проверено с ден, в който няма какво да се полива.") },
];
/** What a team started in the chat is split into: the demo knows the goal, not the project. */
export const plainParts = (say: Say): Part[] => [
  { text: say("Read the project and agree on the first part", "Чете проекта и уточнява първата част"), result: say("The first part is in and tested.", "Първата част е готова и проверена."), notes: say("Accepted.", "Прието.") },
  { text: say("Make the rest and join it to the first part", "Прави останалото и го свързва с първата част"), result: say("Both parts work together.", "Двете части работят заедно."), notes: say("Accepted.", "Прието.") },
];

/** The team and its runs as `spent` ms have left them. */
export function teamAt(plan: TeamPlan, spent: number): { team: TeamView; runs: Run[] } {
  const { tag, parts, createdAt } = plan, now = Date.now(), over = Number.isFinite(spent) ? spent : PLAN + parts.length * (WORK + LOOK) + LAST;
  const at = (ms: number) => createdAt + ms, stopped = plan.stoppedAt !== null, whole = PLAN + parts.length * (WORK + LOOK) + LAST;
  const own = plan.folder === "plant-watch" || plan.folder === "pantry-list", directory = placeOf(plan.folder);
  const member = (id: string, role: "planner" | "worker" | "reviewer", taskId: string | null, task: string, from: number, until: number): Run | null => over < from ? null : newRun({
    id, task, directory, projectId: own ? plan.folder : null, source: "agent", team: { id: plan.id, role, taskId }, modelRole: role, model: role === "worker" ? "claude-sonnet-5-6" : "claude-opus-5-6", modelsUsed: [role === "worker" ? "claude-sonnet-5-6" : "claude-opus-5-6"],
    status: over >= until ? "completed" : stopped ? "stopped" : "running", startedAt: at(from), completedAt: over >= until ? at(until) : stopped ? at(over) : null, lastActivityAt: Math.min(now, at(until)), numTurns: 4 + Math.round((Math.min(over, until) - from) / 4_000), tokensUsed: Math.round((Math.min(over, until) - from) * 1.6),
    progress: ["Thinking…", role === "worker" ? "Edit index.html" : "Read README.md", ...(role === "worker" ? ["Bash npm test"] : []), ...(over >= until ? ["Finished: completed"] : [])], progressAt: spread(at(from), Math.min(now, at(Math.min(over, until))), (role === "worker" ? 3 : 2) + (over >= until ? 1 : 0)), filesTouched: role === "worker" && over >= until ? ["index.html", "app.js"] : [],
  });
  const runs: Run[] = [], tasks: TeamTaskView[] = [], log: TeamView["log"] = [{ ts: createdAt, actor: { kind: "owner" }, type: "team_created", message: `Team created for: ${plan.goal.split("\n")[0]}` }];
  const note = (ms: number, kind: string, id: string | undefined, type: string, task: string | undefined, message: string) => { if (over >= ms) log.push({ ts: at(ms), actor: { kind, ...(id ? { id } : {}) }, type, ...(task ? { task_id: task } : {}), message }); };
  const add = (run: Run | null) => { if (run) runs.push(run); };
  add(member(`run-${tag}pl1`, "planner", null, plan.goal, 1_500, PLAN));
  parts.forEach((part, i) => {
    const id = `t${i + 1}`, from = PLAN + i * (WORK + LOOK), made = from + WORK, seen = made + LOOK, worker = `run-${tag}w0${i + 1}`, reviewer = `run-${tag}r0${i + 1}`;
    add(member(worker, "worker", id, part.text, from, made));
    add(member(reviewer, "reviewer", id, part.text, made, seen));
    if (over >= PLAN) tasks.push({ task_id: id, task_description: part.text, assigned_to: over >= from ? worker : null, status: over >= seen ? "complete" : over >= from ? (stopped ? "failed" : "in_progress") : stopped ? "retired" : "pending", result: over >= made ? part.result : null, depends_on: i ? [`t${i}`] : [], review: over >= seen ? { verdict: "accepted", notes: part.notes, at: at(seen) } : null, attempts: over >= from ? 1 : 0, reviewRunId: over >= made ? reviewer : null, origin: "plan" });
    note(PLAN, "planner", undefined, "task", id, `Task ${id}: ${part.text}`); note(from, "lead", undefined, "task", id, `Task ${id} assigned to ${worker} (attempt 1)`); note(made, "worker", worker, "result", id, `Task ${id} result: ${part.result}`); note(seen, "reviewer", undefined, "review", id, `Task ${id} accepted: ${part.notes}`);
  });
  const status = over >= whole ? "done" : stopped ? "stopped" : over < PLAN ? "planning" : over >= whole - LAST ? "reviewing" : "working";
  log.sort((a, b) => a.ts - b.ts);
  if (status === "done" || status === "stopped") log.push({ ts: at(over), actor: { kind: "lead" }, type: "team_status", message: `Team → ${status}` });
  const tokens = runs.reduce((sum, run) => sum + (run.tokensUsed ?? 0), 0), of = (role: string) => runs.filter((run) => run.team?.role === role);
  return {
    runs,
    team: {
      id: plan.id, goal: plan.goal, projectId: own ? plan.folder : null, directory, status, plannerRunId: `run-${tag}pl1`, branch: `clawbox/team-${tag}`, base: "main", tasks, log, alerts: 0, error: null, createdAt, updatedAt: Math.min(now, at(over)), dynamic: true, fixRoundCap: 3, fixCap: null,
      agents: { planner: 1, workers: parts.length, reviewers: parts.length, leads: 0, total: 1 + 2 * parts.length }, shape: over >= PLAN ? { parallelism: 1, review: "each", rationale: "" } : null, advice: null, repoMap: over >= PLAN ? { files: ["index.html", "app.js", "style.css"], entryPoints: ["index.html"], testCommands: ["npm test"], gotchas: [] } : null,
      finalReview: status === "done" ? { verdict: "accepted", notes: parts.at(-1)!.notes, at: at(whole) } : null,
      metrics: { plannerRuns: 1, workerRuns: of("worker").length, reviewerRuns: of("reviewer").length, leadRuns: 0, tasksPlanned: tasks.length, tasksAdded: 0, tasksRetired: 0, tasksAcceptedFirstTry: tasks.filter((task) => task.status === "complete").length, tasksRejected: 0, tokensUsed: tokens, tokensByRole: { planner: of("planner").reduce((sum, run) => sum + (run.tokensUsed ?? 0), 0), worker: of("worker").reduce((sum, run) => sum + (run.tokensUsed ?? 0), 0), reviewer: of("reviewer").reduce((sum, run) => sum + (run.tokensUsed ?? 0), 0), lead: 0 }, wallMs: over },
      runs: runs.map((run) => ({ id: run.id, role: run.team!.role, taskId: run.team!.taskId, tokens: run.tokensUsed, provider: "clawbox-ai", model: run.model, modelRole: run.modelRole })),
      pr: null,
    },
  };
}
