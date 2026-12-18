/**
 * The reviewer's verdict parser: strict the way the planner's is. A verdict
 * that is not what the reviewer said is never repaired into one.
 */
import { describe, expect, it } from "vitest";
import { TEAM_TASK_CHARS } from "@/lib/coding-agent";
import { ANSWER_HEAD_CHARS, answerHead, FINAL_REVIEWER_BRIEF, MAX_NOTES_CHARS, MAX_REVIEW_FILES, parseVerdict, restsOnChecksOnly, reviewChecks, reviewerNudge, reviewerTask, REVIEWER_BRIEF, REVIEWER_NUDGE, SHELL_REVIEWER_BRIEF, withReviewChecks } from "@/lib/coding-team-reviewer";

describe("parseVerdict", () => {
  it("reads a bare object, a fenced one, and one buried in prose", () => {
    expect(parseVerdict('{"verdict":"accepted","notes":""}')).toEqual({ ok: true, verdict: { verdict: "accepted", notes: "" } });
    expect(parseVerdict('Here you go:\n```json\n{"verdict": "rejected", "notes": "index.html has no <title>"}\n```')).toEqual({ ok: true, verdict: { verdict: "rejected", notes: "index.html has no <title>" } });
    expect(parseVerdict('I looked at the files. {"verdict":"accepted","notes":"Fine, one nit: spacing."} Done.')).toEqual({ ok: true, verdict: { verdict: "accepted", notes: "Fine, one nit: spacing." } });
  });

  it("is not fooled by braces inside strings, and takes the first object that parses", () => {
    expect(parseVerdict('{"verdict":"accepted","notes":"the { in app.js is fine"}')).toMatchObject({ ok: true, verdict: { notes: "the { in app.js is fine" } });
    expect(parseVerdict('{"not":"this"} then {"verdict":"rejected","notes":"missing app.js"}')).toMatchObject({ ok: false });
  });

  it("refuses nothing, non-JSON, an unknown verdict, and a rejection without a reason", () => {
    expect(parseVerdict("")).toMatchObject({ ok: false, reason: expect.stringContaining("nothing") });
    expect(parseVerdict("looks good to me")).toMatchObject({ ok: false, reason: expect.stringContaining("no JSON object") });
    // An object inside an array is still the object the reviewer meant.
    expect(parseVerdict('[{"verdict":"accepted"}]')).toMatchObject({ ok: true, verdict: { verdict: "accepted", notes: "" } });
    expect(parseVerdict('{"verdict":"maybe","notes":"x"}')).toMatchObject({ ok: false, reason: expect.stringContaining("not accepted or rejected") });
    expect(parseVerdict('{"verdict":"rejected","notes":""}')).toMatchObject({ ok: false, reason: expect.stringContaining("without saying why") });
  });

  it("caps the notes", () => {
    const long = "x".repeat(MAX_NOTES_CHARS + 500);
    const out = parseVerdict(JSON.stringify({ verdict: "rejected", notes: long }));
    expect(out.ok && out.verdict.notes.length).toBe(MAX_NOTES_CHARS);
  });
});

describe("parseVerdict, however the answer is dressed (TASK-1323)", () => {
  it("reads a json-tagged fence before any other fence, in any case, after any prose", () => {
    const snippetFirst = 'The handler reads:\n```ts\nconst opts = { retries: 1 };\n```\nMy verdict:\n```JSON\n{"verdict": "accepted", "notes": ""}\n```';
    expect(parseVerdict(snippetFirst)).toEqual({ ok: true, verdict: { verdict: "accepted", notes: "" } });
    const quotedFirst = 'package.json has:\n```\n{"name": "site"}\n```\n\n```json\n{"verdict": "rejected", "notes": "No build script."}\n```';
    expect(parseVerdict(quotedFirst)).toEqual({ ok: true, verdict: { verdict: "rejected", notes: "No build script." } });
  });

  it("is not thrown by a stray quote in the prose before the object", () => {
    expect(parseVerdict('The worker wrote "done. {"verdict":"accepted","notes":"fine"}')).toEqual({ ok: true, verdict: { verdict: "accepted", notes: "fine" } });
    expect(parseVerdict('Checked on a 5" screen.\n\n{"verdict": "rejected", "notes": "The form overflows."}')).toEqual({ ok: true, verdict: { verdict: "rejected", notes: "The form overflows." } });
  });

  it("reads past a long answer full of code braces, and gives up — as no object, so re-asked — only on one built never to close", () => {
    const code = "if (ok) { render(form, opts".repeat(8_000);
    expect(parseVerdict(`${code}\n{"verdict":"accepted","notes":"ok"}`)).toEqual({ ok: true, verdict: { verdict: "accepted", notes: "ok" } });
    expect(parseVerdict(`${'{"a'.repeat(60_000)}\n{"verdict":"accepted","notes":"ok"}`)).toMatchObject({ ok: false, missing: true });
  });

  it("marks an answer with no object at all as missing — the one failure a re-ask can mend", () => {
    expect(parseVerdict("I reviewed it; all good.")).toEqual({ ok: false, reason: "The reviewer's answer holds no JSON object.", missing: true });
    expect(parseVerdict("  \n")).toEqual({ ok: false, reason: "The reviewer answered nothing.", missing: true });
    // A reviewer that only echoes the nudge back has still given no verdict.
    expect(parseVerdict(REVIEWER_NUDGE)).toMatchObject({ ok: false, missing: true });
    // An object that is there but wrong is what the reviewer said.
    expect(parseVerdict('{"verdict":"maybe","notes":"x"}')).not.toHaveProperty("missing");
    expect(parseVerdict('{"verdict":"rejected","notes":""}')).not.toHaveProperty("missing");
  });
});

describe("answerHead", () => {
  it("quotes the start of an answer on one line, at most ANSWER_HEAD_CHARS characters", () => {
    expect(answerHead("Looks\n\n  fine\tto me.")).toBe('"Looks fine to me."');
    expect(answerHead(null)).toBe('""');
    const head = answerHead("x".repeat(ANSWER_HEAD_CHARS * 3));
    expect(head).toBe(`"${"x".repeat(ANSWER_HEAD_CHARS - 1)}…"`);
    expect(head.length).toBe(ANSWER_HEAD_CHARS + 2);
  });
});

describe("the reviewer's brief and task", () => {
  it("tells the reviewer to change nothing and to answer only the JSON object", () => {
    expect(REVIEWER_BRIEF).toContain("Change NOTHING");
    expect(REVIEWER_BRIEF).toContain("ONLY a JSON object");
  });

  it("ends both briefs with the verdict as the last thing written, after any tool call (TASK-1323)", () => {
    for (const brief of [REVIEWER_BRIEF, FINAL_REVIEWER_BRIEF]) {
      expect(brief.endsWith("The verdict object is the LAST thing you write, after your last tool call and any team_message: no summary, sign-off or other prose follows it.")).toBe(true);
    }
    expect(REVIEWER_NUDGE).toMatch(/^Answer with the JSON verdict object only, nothing else/);
  });

  it("sends no message when the verdict is clear — the verdict is what the lead reads", () => {
    for (const brief of [REVIEWER_BRIEF, FINAL_REVIEWER_BRIEF]) {
      expect(brief).toContain("Send NO team_message when your verdict is clear");
      expect(brief).toMatch(/Only when it turns on .*sibling's output|Only when it turns on .*task's output/);
      expect(brief).toContain("a decision only the owner can take");
      expect(brief).toContain("never for progress or acknowledgements");
      expect(brief).toContain("team_message to the owner's assistant");
      expect(brief).not.toMatch(/team_message to the lead/);
    }
  });

  it("lists the task, the goal, the files and the worker's report", () => {
    const text = reviewerTask({ taskId: "t2", description: "Wire app.js", files: ["app.js", "index.html"], report: "Wired it.", goal: "Build the app" });
    expect(text).toContain("Review task t2: Wire app.js");
    expect(text).toContain("Team goal, for context: Build the app");
    expect(text).toContain("- app.js\n- index.html");
    expect(text).toContain("The worker's report:\nWired it.");
    expect(reviewerTask({ taskId: "t1", description: "d", files: [], report: "", goal: "g" })).toContain("changed no files");
  });

  it("names only so many changed files and counts the rest, and never exceeds the team's cap", () => {
    const files = Array.from({ length: MAX_REVIEW_FILES + 15 }, (_, i) => `src/file-${i}.ts`);
    const text = reviewerTask({ taskId: "t3", description: "d", files, report: "r", goal: "g" });
    expect(text).toContain(`- src/file-${MAX_REVIEW_FILES - 1}.ts`);
    expect(text).not.toContain(`- src/file-${MAX_REVIEW_FILES}.ts`);
    expect(text).toContain("… and 15 more");
    const long = reviewerTask({ taskId: "t4", description: "d", files: [], report: "x".repeat(TEAM_TASK_CHARS * 2), goal: "g" });
    expect(long.length).toBeLessThanOrEqual(TEAM_TASK_CHARS);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("the shell reviewer — the first review on a team with a branch", () => {
  it("has a shell, is told to run the checks and to link or install node_modules, and may write nothing that is kept", () => {
    expect(SHELL_REVIEWER_BRIEF).toContain("with a shell");
    expect(SHELL_REVIEWER_BRIEF).toMatch(/run the checks the task's own verification names/);
    expect(SHELL_REVIEWER_BRIEF).toContain("ln -s <project>/node_modules node_modules");
    expect(SHELL_REVIEWER_BRIEF).toContain("nothing written in this folder is kept");
    expect(SHELL_REVIEWER_BRIEF).not.toContain("Change NOTHING");
    expect(SHELL_REVIEWER_BRIEF).toContain("The verdict object is the LAST thing you write");
    // The read-only brief stays for a team in place, where the project is the only checkout.
    expect(REVIEWER_BRIEF).toMatch(/Change NOTHING/);
  });

  it("names its checkout, the branch and the project whose node_modules it may link, in the task text", () => {
    const text = reviewerTask({
      taskId: "t1", description: "Fix it", files: ["a.js"], report: "done", goal: "g",
      checkout: { folder: "/p/.clawbox/worktrees/review-t1-1", project: "/p", branch: "clawbox/team-1", base: "develop" },
    });
    expect(text).toContain("Review task t1: Fix it");
    expect(text).toContain("Your folder: /p/.clawbox/worktrees/review-t1-1 — a throwaway checkout of the team's branch clawbox/team-1, forked from develop. The project itself is at /p; if the checks need its dependencies, link them (ln -s /p/node_modules node_modules) or install them here.");
    // Without a base, none is named; without a checkout (in place), no folder line at all.
    expect(reviewerTask({ taskId: "t1", description: "d", files: [], report: "r", goal: "g", checkout: { folder: "/w", project: "/p", branch: "b", base: null } })).toContain("branch b. The project");
    expect(reviewerTask({ taskId: "t1", description: "d", files: [], report: "r", goal: "g" })).not.toContain("Your folder:");
  });
});

describe("the final reviewer's task", () => {
  const where = { branch: "clawbox/team-abcd1234", base: "master", files: ["lib/calc.ts", "README.md"], tests: null };

  it("quotes the WHOLE goal — a goal as long as the route takes — and still fits with the board's digest", async () => {
    const { FINAL_GOAL_CHARS, finalReviewerTask, finalReviewRoom } = await import("@/lib/coding-team-reviewer");
    const { MAX_TASK_CHARS } = await import("@/lib/coding-agent");
    const { MAX_DIGEST_CHARS } = await import("@/lib/coding-team-board");
    expect(FINAL_GOAL_CHARS).toBe(MAX_TASK_CHARS);
    // Eight numbered rules, the last one at the very end: the reviewer of a
    // 3,000-character goal was shown 1,200 and said so in its verdict.
    const goal = `${Array.from({ length: 8 }, (_, i) => `${i + 1}. ${"rule ".repeat(95)}`).join("\n")}\nLAST RULE: never NaN.`;
    expect(goal.length).toBeGreaterThan(3_000);
    expect(goal.length).toBeLessThanOrEqual(MAX_TASK_CHARS);
    const digest = "t1 [complete] — engine → done.";
    const text = finalReviewerTask({ goal, ...where, digest });
    expect(text).toContain(goal);
    expect(text).toContain("LAST RULE: never NaN.");
    expect(text).toContain(digest);
    expect(text.length).toBeLessThanOrEqual(TEAM_TASK_CHARS);
    // The digest keeps its full room beside the longest goal.
    expect(finalReviewRoom({ goal: "g".repeat(MAX_TASK_CHARS), ...where })).toBeGreaterThanOrEqual(MAX_DIGEST_CHARS);
  });
});

/**
 * TASK-3451: a task that holds acceptance checks has its reviewer judge them
 * beside its verdict — one run, the reviewer IS the checker. The briefs are
 * extended through a wrapper, so the constants are the briefs, byte for byte,
 * for a task with no list; the answer is read with the checker's own parser.
 */
describe("a reviewer's acceptance checks (TASK-3451)", () => {
  const checks = [
    { id: "c1", text: "npm test passes", evidence: "test" as const, origin: "agent" as const },
    { id: "c2", text: "index.html has a <title>", evidence: "file" as const, origin: "agent" as const },
  ];

  it("asks for a result and evidence per check only through the wrapper — the brief constants name no checks", () => {
    for (const brief of [REVIEWER_BRIEF, SHELL_REVIEWER_BRIEF]) expect(brief).not.toMatch(/"checks"/);
    const shell = withReviewChecks(SHELL_REVIEWER_BRIEF, true);
    expect(shell.startsWith(`${SHELL_REVIEWER_BRIEF} `)).toBe(true);
    expect(shell).toMatch(/run its test or its command, capture its screenshot/);
    expect(shell).toMatch(/"checks": \[\{"id": "c1", "result": "pass" \| "fail" \| "unverified", "evidence"/);
    expect(shell).toMatch(/A failed check rejects the task/);
    const inPlace = withReviewChecks(REVIEWER_BRIEF, false);
    expect(inPlace.startsWith(`${REVIEWER_BRIEF} `)).toBe(true);
    expect(inPlace).toMatch(/answer unverified for a check that needs a run \(a test, a command, a screenshot\)/);
    expect(inPlace).not.toMatch(/run its test/);
    expect(reviewerNudge(false)).toBe(REVIEWER_NUDGE);
    expect(reviewerNudge(true)).toMatch(/"checks": \[\{"id": "c1"/);
  });

  it("asks a reviewer in place to name its own findings apart from the checks, and reads a rejection as resting on checks only when it said so", () => {
    expect(withReviewChecks(REVIEWER_BRIEF, false)).toMatch(/If you reject, add "findings": \["…"\] to the object too: each problem you found yourself, apart from the checks[\s\S]*or \[\] when your rejection rests only on checks\.$/);
    expect(withReviewChecks(SHELL_REVIEWER_BRIEF, true)).not.toMatch(/"findings"/);
    const said = (extra: Record<string, unknown>) => `Done.\n${JSON.stringify({ verdict: "rejected", notes: "n", ...extra, checks: [] })}`;
    expect(restsOnChecksOnly(said({ findings: [] }))).toBe(true);
    expect(restsOnChecksOnly(said({ findings: ["  "] }))).toBe(true);
    expect(restsOnChecksOnly(said({ findings: ["the footer is gone"] }))).toBe(false);
    expect(restsOnChecksOnly(said({ findings: "the footer is gone" }))).toBe(false);
    expect(restsOnChecksOnly(said({ findings: [{ what: "the footer" }] }))).toBe(false);
    // The shape before the list was asked for: not said, so not resting on checks alone.
    expect(restsOnChecksOnly(said({}))).toBe(false);
    expect(restsOnChecksOnly("no object at all")).toBe(false);
  });

  it("lists the checks in the task text before the worker's report — and a task with none reads as it always did", () => {
    const base = { taskId: "t1", description: "Scaffold index.html", files: ["index.html"], report: "done", goal: "a site" };
    expect(reviewerTask({ ...base, checks: [] })).toBe(reviewerTask(base));
    const text = reviewerTask({ ...base, checks });
    expect(text).toContain("Acceptance checks — this task is done when they hold; answer a result for each beside your verdict:\n- c1 (test): npm test passes\n- c2 (file): index.html has a <title>");
    expect(text.indexOf("Acceptance checks")).toBeLessThan(text.indexOf("The worker's report"));
    expect(reviewerTask({ ...base, report: "r".repeat(TEAM_TASK_CHARS), checks })).toContain("- c2 (file): index.html has a <title>");
  });

  it("gives the file lists what is left after the task, the goal and the checks: whole paths, and how many were left out", () => {
    const five = [1, 2, 3].map((n) => ({ id: `c${n}`, text: `check ${n} must hold`, evidence: "file" as const, origin: "agent" as const }));
    const paths = Array.from({ length: 40 }, (_, i) => `src/${"p".repeat(130)}/module-${String(i).padStart(2, "0")}.ts`);
    const description = `${"d".repeat(150)} REQUIREMENT: keep the v1 API working. ${"d".repeat(1_000)}`;
    const text = reviewerTask({ taskId: "t1", description, goal: `${"g".repeat(150)} GOAL-MARK ${"g".repeat(500)}`, files: paths, strayed: paths, report: "r", checks: five });
    expect(text.length).toBeLessThanOrEqual(TEAM_TASK_CHARS);
    // The task and the goal are not cut to make room for file lists.
    expect(text).toContain("REQUIREMENT: keep the v1 API working.");
    expect(text).toContain("GOAL-MARK");
    for (const c of five) expect(text).toContain(`- ${c.id} (file): ${c.text}`);
    // The lists end on whole paths, and say how many they left out.
    const lines = text.split("\n").filter((l) => l.startsWith("- src/"));
    expect(lines.every((l) => paths.includes(l.slice(2)))).toBe(true);
    expect(text).toMatch(/- … and \d+ more/);
  });

  it("counts the paths outside the hint it left out from all of them, past the 40 it names at most", () => {
    const five = [1, 2, 3].map((n) => ({ id: `c${n}`, text: `check ${n} must hold`, evidence: "file" as const, origin: "agent" as const }));
    const files = Array.from({ length: 50 }, (_, i) => `src/${"p".repeat(130)}/module-${String(i).padStart(2, "0")}.ts`);
    const strayed = Array.from({ length: 50 }, (_, i) => `lib/${"q".repeat(130)}/helper-${String(i).padStart(2, "0")}.ts`);
    const text = reviewerTask({ taskId: "t1", description: "Add the helpers", goal: "a library", files, strayed, report: "r", checks: five });
    expect(text.length).toBeLessThanOrEqual(TEAM_TASK_CHARS);
    const named = (prefix: string, section: string) => section.split("\n").filter((l) => l.startsWith(`- ${prefix}/`)).length;
    const filesPart = text.slice(text.indexOf("Files the worker changed:"), text.indexOf("Files outside the task's hint"));
    const strayedPart = text.slice(text.indexOf("Files outside the task's hint"), text.indexOf("The worker's report"));
    expect(named("lib", strayedPart)).toBeLessThan(50);
    expect(filesPart).toContain(`- … and ${50 - named("src", filesPart)} more`);
    expect(strayedPart).toContain(`- … and ${50 - named("lib", strayedPart)} more`);
  });

  it("keeps every check whole however long the file paths are: the final cut takes file lines or the report, never a check", () => {
    const five = [1, 2, 3, 4, 5].map((n) => ({ id: `c${n}`, text: `check ${n} ${"t".repeat(285)} end${n}`, evidence: "command" as const, origin: "agent" as const }));
    const long = (prefix: string, i: number) => `${prefix}/${"deep/".repeat(45)}file-${i}.ts`;
    const text = reviewerTask({
      taskId: "t1",
      description: "d".repeat(6_000),
      goal: "g".repeat(4_000),
      files: Array.from({ length: 40 }, (_, i) => long("src", i)),
      strayed: Array.from({ length: 40 }, (_, i) => long("lib", i)),
      report: "r".repeat(3_000),
      checks: five,
    });
    expect(text.length).toBeLessThanOrEqual(TEAM_TASK_CHARS);
    for (const c of five) expect(text).toContain(`- ${c.id} (command): ${c.text}`);
  });

  it("keeps every check whole at the stored maxima: the description and the goal make room, never the checks", () => {
    const five = [1, 2, 3, 4, 5].map((n) => ({ id: `c${n}`, text: `check ${n} ${"t".repeat(280)} end${n}`, evidence: "command" as const, origin: "agent" as const }));
    const text = reviewerTask({
      taskId: "t1",
      description: "d".repeat(6_000),
      goal: "g".repeat(4_000),
      files: Array.from({ length: 50 }, (_, i) => `src/a/rather/long/path/to/module-${i}/index.ts`),
      strayed: Array.from({ length: 40 }, (_, i) => `lib/elsewhere/helper-${i}.ts`),
      report: "r".repeat(3_000),
      checkout: { folder: "/p/.clawbox/worktrees/review-t1", branch: "clawbox/team-x", base: "main", project: "/p" },
      checks: five,
    });
    expect(text.length).toBeLessThanOrEqual(TEAM_TASK_CHARS);
    for (const c of five) expect(text).toContain(`- ${c.id} (command): ${c.text}`);
    expect(text).toContain("Your folder: /p/.clawbox/worktrees/review-t1");
  });

  it("cuts nothing that fits: a long goal beside a short description reaches the reviewer whole", () => {
    const goal = `${"g".repeat(3_990)} goal-end`;
    const text = reviewerTask({
      taskId: "t1",
      description: "Add a title to index.html",
      goal,
      files: ["index.html"],
      report: "done",
      checks: [{ id: "c1", text: "index.html has a <title>", evidence: "file" as const, origin: "agent" as const }],
    });
    expect(text).toContain(`Team goal, for context: ${goal}`);
    expect(text).toContain("- c1 (file): index.html has a <title>");
  });

  it("redacts a check's evidence before bounding it, as the checker's parser does", () => {
    const secret = "sk-live-0123456789abcdefghijklmnopqrstuv";
    const answer = JSON.stringify({ verdict: "accepted", notes: "fine", checks: [
      { id: "c1", result: "pass", evidence: `${"p".repeat(590)} ${secret}` },
      { id: "c2", result: "pass", evidence: "ok" },
    ] });
    const read = reviewChecks(answer, checks, false, (text) => text.split(secret).join("[redacted]"));
    expect(read.ok).toBe(true);
    expect(JSON.stringify(read)).not.toContain(secret.slice(0, 8));
  });

  it("reads a result per check out of the same object as the verdict, with the checker's parser", () => {
    const answer = JSON.stringify({ verdict: "accepted", notes: "fine", checks: [
      { id: "c1", result: "pass", evidence: "npm test: 12 passed" },
      { id: "c2", result: "fail", evidence: "index.html has no <title>" },
    ] });
    expect(parseVerdict(answer)).toEqual({ ok: true, verdict: { verdict: "accepted", notes: "fine" } });
    expect(reviewChecks(answer, checks, false)).toEqual({ ok: true, results: [
      { id: "c1", result: "pass", evidence: "npm test: 12 passed" },
      { id: "c2", result: "fail", evidence: "index.html has no <title>" },
    ], outside: [] });
    // No results, or not one for every check: no answer — the verdict is the reviewer's alone.
    expect(reviewChecks('{"verdict":"accepted","notes":""}', checks, false)).toMatchObject({ ok: false });
    expect(reviewChecks(JSON.stringify({ verdict: "accepted", notes: "", checks: [{ id: "c1", result: "pass", evidence: "ok" }] }), checks, false)).toMatchObject({ ok: false, reason: expect.stringMatching(/did not answer for c2/) });
  });

  it("in place — a read-only reviewer — takes a check that needs a run as unverified, never a failure; a file check stands", () => {
    const answer = JSON.stringify({ verdict: "rejected", notes: "no title", checks: [
      { id: "c1", result: "fail", evidence: "could not run npm test" },
      { id: "c2", result: "fail", evidence: "index.html has no <title>" },
    ] });
    const read = reviewChecks(answer, checks, true);
    expect(read).toEqual({ ok: true, results: [
      { id: "c1", result: "unverified", evidence: "Not run: the reviewer may run nothing that writes here. It said fail: could not run npm test" },
      { id: "c2", result: "fail", evidence: "index.html has no <title>" },
    ], outside: [] });
    // With a shell, the same answer fails both.
    expect(reviewChecks(answer, checks, false)).toMatchObject({ ok: true, results: [{ result: "fail" }, { result: "fail" }] });
  });
});
