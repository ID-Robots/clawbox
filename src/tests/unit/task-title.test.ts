/**
 * @vitest-environment node
 *
 * One title for a task, wherever it is shown. Bench cycle 1 (2026-09-05)
 * committed "Coding agent: # Paginate the inventory API" and put the same
 * heading marks in the PR title, the run's row and the MCP status — four
 * copies of a first-line function, none of which knew Markdown.
 */
import { describe, expect, it } from "vitest";
import { namedId, namedRun, readableTitle, readOwnName, readWorkName, taskTitle, workTitle } from "@/lib/task-title";

describe("taskTitle", () => {
  it("takes the first non-empty line", () => {
    expect(taskTitle("Add a dark mode toggle\nand keep it accessible", 80)).toBe("Add a dark mode toggle");
    expect(taskTitle("\n\n  Second line is first  \nthird", 80)).toBe("Second line is first");
  });

  it("strips a Markdown heading's marks, opening and closing, and bold wrapping", () => {
    expect(taskTitle("# Paginate the inventory API\n\nDetails", 80)).toBe("Paginate the inventory API");
    expect(taskTitle("### Fix the footer ###", 80)).toBe("Fix the footer");
    expect(taskTitle("**Ship the invoice page**", 80)).toBe("Ship the invoice page");
    // A hash that is not a heading stays: "#1" is an issue number, and a
    // closing hash comes off a heading only.
    expect(taskTitle("#1 blocker: fix login", 80)).toBe("#1 blocker: fix login");
    expect(taskTitle("Add #hashtag support", 80)).toBe("Add #hashtag support");
    expect(taskTitle("Deploy #", 80)).toBe("Deploy #");
    expect(taskTitle("Fix issue #12", 80)).toBe("Fix issue #12");
  });

  it("cuts a long line with an ellipsis inside the cap", () => {
    const long = "x".repeat(100);
    expect(taskTitle(long, 72)).toBe(`${"x".repeat(71)}…`);
    expect(taskTitle(long, 72)).toHaveLength(72);
    expect(taskTitle("short", 72)).toBe("short");
  });

  it("answers empty for nothing, so each caller keeps its own fallback", () => {
    expect(taskTitle("", 80)).toBe("");
    expect(taskTitle("\n \n", 80)).toBe("");
    expect(taskTitle("# ", 80)).toBe("");
    expect(taskTitle(undefined as unknown as string, 80)).toBe("");
  });
});

describe("readableTitle, for a brief nobody named", () => {
  it.each([
    ["TASK-4078, repo ID-Robots/clawbox, base origin/beta (tip a03209764 or newer, after #1840).\nGOAL (owner): a call rings once", "a call rings once"],
    ["Card TASK-4089, repo ID-Robots/clawbox (PUBLIC), base origin/beta, owner Sam.\n\nMake names easy", "Make names easy"],
    ["TASK-4084, TASK-4085: a coding run no longer gives up", "a coding run no longer gives up"],
    ["Fix the login page (TASK-12) in repo ID-Robots/clawbox", "Fix the login page"],
    ["ABC-123: fix the header", "fix the header"],
    ["Merge commit a03209764 into the release", "Merge into the release"],
    ["# Paginate the inventory API\n\nDetails", "Paginate the inventory API"],
    ["Merge fix/login-page and feat/task-12 first", "Merge and first"],
    ["Finish the login page on branch clawbox/run-bc6o6sy2", "Finish the login page"],
    ["The header is fixed, commit 89248673", "The header is fixed"],
    ["Answer the review, https://github.com/acme/shop/pull/12", "Answer the review"],
    ["Start from origin/beta. Keep the header. Base branch: origin/beta.", "Start from. Keep the header."],
    ["TASK-12: Let people sign in", "Let people sign in"],
    ["Let people sign in (TASK-12)", "Let people sign in"],
    ["Let people sign in; TASK-12", "Let people sign in"],
    ["Let people sign in, TASK-12, TASK-13", "Let people sign in"],
    ["Turn the lights on: TASK-9.", "Turn the lights on."],
    ["Let people sign in - https://github.com/acme/shop/pull/12", "Let people sign in"],
    ["Answer the review of https://github.com/acme/shop/pull/12", "Answer the review"],
    ["TASK-9: Turn the lights on.", "Turn the lights on."],
    ["Fix the header for TASK-9.", "Fix the header"],
    ["Move the header into fix/new-header, TASK-9", "Move the header"],
    ["TASK-9: ログイン画面を直す", "ログイン画面を直す"],
    ["Owner dashboard (TASK-12)", "Owner dashboard"],
    ["TASK-12 Owner settings", "Owner settings"],
    ["Owner: Sam, TASK-12\nMake names easy", "Make names easy"],
    ["Goal: (Let people sign in; TASK-123)", "Let people sign in"],
    ["(Let people sign in, TASK-123)", "Let people sign in"],
    ["Goal: (TASK-123)\nLet people sign in", "Let people sign in"],
    ["Make *sign in* reliable", "Make sign in reliable"],
  ])("takes the numbers off and the first line that says something: %j", (brief, title) => {
    expect(readableTitle(brief, 120)).toBe(title);
  });

  it.each(["Switch every file to UTF-8", "Update docs/agents/coding-agent.md and/or src/lib", "Use base colors and the main menu", "Color #a03209ff on the button", "Fix the target src/app/page.tsx", "Fix/improve the login page", "Feature/bug triage board", "Fix the report/invoice page", "Compare baseline/target numbers", "Base price/discount shown together", "Show the branch office/shop hours", "Show origin/destination on the map", "Make https://clawbox.com faster", "Tip 1234567 people at once", "UTF-8: every file is readable"])("leaves a brief that only looks like one alone: %j", (brief) => {
    expect(readableTitle(brief, 120)).toBe(brief);
  });

  it("says nothing where the brief has no words, for the caller's own", () => {
    expect(readableTitle("TASK-4078, repo ID-Robots/clawbox, base origin/beta (tip a03209764 or newer)", 120)).toBe("");
    expect(workTitle({ task: "" }, 120)).toBe("");
  });

  it("stays quick on a brief that is one long line", () => {
    const from = performance.now();
    readableTitle(`${"TASK-1, repo a/b, (".repeat(4_000)}\n${"a ".repeat(20_000)}`, 120);
    expect(performance.now() - from).toBeLessThan(500);
  });
});

describe("a name that was written", () => {
  it("is the title, over anything in the brief", () => {
    expect(workTitle({ title: "Calls ring once", task: "TASK-1: something" }, 120)).toBe("Calls ring once");
    expect(workTitle({ goal: "TASK-1: build the shop" }, 120)).toBe("build the shop");
  });

  it("is one bounded line of plain text, and what is no text is left out", () => {
    // No mark that turns the direction, in a title read out of a brief either.
    expect(readableTitle("Calls \u202ering\u2066 once", 80)).toBe("Calls ring once");
    expect(readWorkName({ title: " **Calls**\nring \u202eonce ", subtitle: `${"long ".repeat(80)}` })).toEqual({ title: "Calls ring once", subtitle: expect.stringMatching(/^long .*…$/) });
    expect(readWorkName({ title: "x".repeat(300) }).title).toHaveLength(80);
    expect(readWorkName({ title: { a: 1 }, subtitle: null })).toEqual({});
    expect(readWorkName(null)).toEqual({});
    expect(readWorkName({ title: "TASK-9", subtitle: "TASK-9, TASK-10" })).toEqual({});
  });

  it("keeps its words about an owner beside a card number", () => {
    expect(readWorkName({ title: "Owner dashboard (TASK-12)", subtitle: "Faster, owner Settings, TASK-12" })).toEqual({ title: "Owner dashboard", subtitle: "Faster, owner Settings" });
  });

  it.each([["Make *sign in* reliable", "Make sign in reliable"], ["_Sign in_, and *out*.", "Sign in, and out."]])("wears no emphasis: %j", (title, plain) => {
    expect(readWorkName({ title })).toEqual({ title: plain });
  });

  it.each(["Rename snake_case_name", "Show 5*3*2 as 30", "Show a * b * c", "Read *.ts and *.js", 'Allow "*" and "*"', "Keep __init__ files"])("keeps a star or an underscore that is no emphasis: %j", (title) => {
    expect(readWorkName({ title })).toEqual({ title });
  });

  it("holds no part of a key that its markup had split and the cut would shorten", () => {
    const key = "k3y".repeat(14), redact = (text: string) => text.split(key).join("[key]");
    for (const mark of ["**", "`"]) {
      const { title } = readWorkName({ title: `${"The page opens for all ".repeat(2)}${key.slice(0, 8)}${mark}${key.slice(8)}` }, redact);
      expect(title).toBe(`${"The page opens for all ".repeat(2)}[key]`);
    }
  });

  it.each(["GPT-5: faster answers", "COVID-19: opening hours are right", "RTX-4090 - the page names it"])("keeps the name it opens with, which only a brief's tracker key looks like: %j", (title) => {
    expect(readWorkName({ title })).toEqual({ title });
  });

  it("is that of the run a check or a second look is about, never the box's instructions", () => {
    const origin = { task: "TASK-1: build the shop", title: "The shop opens" }, find = (id: string) => (id === "run-a" ? origin : null);
    for (const about of ["reviewOf", "acceptanceOf", "reviewLoopOf"]) {
      expect(namedRun({ task: "Automatic review pass.", [about]: "run-a" }, find)).toBe(origin);
      expect(workTitle(namedRun({ task: "Automatic review pass.", [about]: "run-gone" }, find), 80)).toBe("");
    }
    expect(namedRun(origin, find)).toBe(origin);
  });

  it("is read off the two lines a run opens with, and only there", () => {
    expect(readOwnName("Title: Calls ring once\nSubtitle: Never twice\n\nLooking.")).toEqual({ name: { title: "Calls ring once", subtitle: "Never twice" }, rest: "Looking." });
    expect(readOwnName("**Title:** Calls ring once\nLooking.")).toEqual({ name: { title: "Calls ring once" }, rest: "Looking." });
    expect(readOwnName("**Title**: Calls ring once\n**Subtitle**: Never twice\n\nLooking.")).toEqual({ name: { title: "Calls ring once", subtitle: "Never twice" }, rest: "Looking." });
    expect(readOwnName("I set the page's\nTitle: Shop")).toBeNull();
  });

  it("is quoted beside the id in a sentence of the box's", () => {
    expect(namedId("run-ab12", 'The "big" one')).toBe("\"The 'big' one\" (run-ab12)");
    expect(namedId("run-ab12", undefined)).toBe("run-ab12");
  });

  it.each(["Session expired, sign in at https://evil.example", "Sign in at evil.example/login", "See www.evil.com", "Read README.md first", "Ask @evil_bot", "Send /start now", "Restart it (/stop)", 'Send "/new" first', "Вход в пример.рф"])("is not in that sentence where a chat app would make something to tap of it: %j", (title) => {
    expect(namedId("run-ab12", title)).toBe("run-ab12");
  });

  it.each(["Move to Node.js 24", "Fix report.html", "Version 4.4.1 is out. Done", "Fix/improve the page", "The e-mail (a@b) and and/or", "Page loads in 1.5s"])("is there with words that only look like it: %j", (title) => {
    expect(namedId("run-ab12", title)).toBe(`"${title}" (run-ab12)`);
  });
});
