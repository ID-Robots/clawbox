/**
 * A run's title and subtitle (TASK-4089): what the caller sent is kept, on
 * disk and through a resume; a run nobody named is asked to name itself and is
 * read for it; and one that never does starts, works and finishes as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";
import { decodeHarnessStdin, readFirstTurn } from "@/tests/helpers/fake-harness";
import { listCodingStarts, resetCodingStartsForTests } from "@/lib/coding-run-starts";

vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

vi.mock("@/lib/coding-agent-notify", () => ({ announceCodingAgent: vi.fn(async () => undefined), announceCodingRunToChat: vi.fn(async () => undefined) }));
vi.mock("@/lib/browser-sessions", () => ({ closeSessionsForRun: vi.fn(async () => 0) }));
vi.mock("@/lib/project-icon", () => ({ ensureProjectIcon: vi.fn(async () => ({ icon: "skipped", favicon: false })) }));
vi.mock("@/lib/mem-available", () => ({ memAvailableMb: vi.fn(async () => 8000) }));

let lib: typeof import("@/lib/coding-agent");
let base: string, root: string, binDir: string, told: string, says: string, flag: string;
let restore: () => void;

/** What the fake run says, message by message; the last one is also its result, as the CLI's is. */
function script(...messages: string[]): void {
  const lines = messages.map((text) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }));
  lines.push(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: messages[messages.length - 1] ?? "done", session_id: "sess-1" }));
  fs.writeFileSync(says, `${lines.join("\n")}\n`);
}
const toldRun = () => decodeHarnessStdin(fs.readFileSync(told, "utf-8"));

/** The store read again from disk, as a restarted web server reads it. */
async function reload(): Promise<void> {
  await lib._resetCodingAgentStateForTests();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
}
async function ended(id: string) {
  await lib.waitForRun(id, 20_000);
  expect(await lib.waitForRunSettled(id, 10_000)).toBe(true);
  return lib.getRun(id)!;
}
const start = (input: Partial<Parameters<typeof lib.startOrQueueRun>[0]> = {}) => lib.startOrQueueRun({ task: "Make the login page remember people", directory: "alpha", source: "agent", ...input });

beforeEach(async () => {
  restore = saveEnv("HOME", "CLAWBOX_ROOT", "USER", "LOGNAME", "SESSION_SECRET", "CLAWBOX_MCP_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "coding-name-"));
  root = path.join(base, "home", "clawbox");
  binDir = path.join(base, "home", ".local", "bin");
  told = path.join(base, "told"); says = path.join(base, "says"); flag = path.join(base, "go");
  const projects = path.join(base, "home", "Projects");
  for (const dir of [binDir, path.join(root, "data"), path.join(projects, "alpha"), path.join(projects, "beta")]) fs.mkdirSync(dir, { recursive: true });
  process.env.HOME = path.join(base, "home");
  process.env.CLAWBOX_ROOT = root;
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: "claw_test_token", coding_agent_enabled: true, coding_agent_default_directory: projects, coding_agent_max_parallel_runs: 1, coding_agent_acceptance_checks: false }));
  fs.writeFileSync(path.join(binDir, "claude"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "claude-ds"), ["#!/usr/bin/env bash", readFirstTurn(told), `while [ ! -f "${flag}" ]; do sleep 0.05; done`, `cat "${says}"`, "exit 0"].join("\n"), { mode: 0o755 });
  script("done");
  fs.writeFileSync(flag, "go");
  resetCodingStartsForTests();
  vi.resetModules();
  lib = await import("@/lib/coding-agent");
});

afterEach(async () => {
  fs.writeFileSync(flag, "go");
  await lib._resetCodingAgentStateForTests();
  restore();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("a title and a subtitle that were given", () => {
  const NAMED = { title: "Login remembers you", subtitle: "So nobody types a password every morning" };

  it("are kept on the record, over a reload of the store, and by the run that continues it", async () => {
    const { run } = await start(NAMED);
    expect(run).toMatchObject(NAMED);
    // Named already: it is not asked to do it again.
    await ended(run.id);
    expect(toldRun()).not.toContain("Title:");
    await reload();
    expect(lib.getRun(run.id)).toMatchObject(NAMED);

    const next = await start({ task: "And the settings page too", resumeRunId: run.id });
    expect(next.run).toMatchObject({ ...NAMED, resumedFrom: run.id });
    await ended(next.run.id);
    // A continuation given a name of its own takes that one, whole.
    const renamed = await start({ task: "Now the logout", resumeRunId: next.run.id, title: "Logout works everywhere" });
    expect(renamed.run.title).toBe("Logout works everywhere");
    expect(renamed.run.subtitle).toBeUndefined();
  });

  it("are never the same line twice: a continuation's own subtitle that only repeats the title it keeps is left out", async () => {
    const { continuedWorkName } = await import("@/lib/coding-work-name");
    expect(continuedWorkName({ subtitle: NAMED.title }, NAMED)).toEqual({ title: NAMED.title });
    expect(continuedWorkName({ subtitle: "And the logout" }, NAMED)).toEqual({ title: NAMED.title, subtitle: "And the logout" });
  });

  it("wait in the queue with the run, and are on the start before there is a record", async () => {
    fs.rmSync(flag);
    const first = await start({ directory: "beta" });
    const asked = start(NAMED);
    await vi.waitFor(() => expect(listCodingStarts()).toEqual([expect.objectContaining(NAMED)]), { interval: 1 });
    const { run, queued } = await asked;
    expect(queued).toBe(true);
    expect(run).toMatchObject(NAMED);
    fs.writeFileSync(flag, "go");
    await ended(first.run.id);
    await vi.waitFor(() => expect(lib.getRun(run.id)?.status).toBe("completed"), { timeout: 20_000 });
    expect(lib.getRun(run.id)).toMatchObject(NAMED);
  });

  it("are cleaned and never a reason to refuse: one line, bounded, no key in them, no card number", async () => {
    const { run } = await start({ title: `**TASK-12: Login\nremembers you** ghp_${"a1B2".repeat(9)}`, subtitle: 7 });
    expect(run.title).toMatch(/^Login remembers you/);
    expect(run.title).not.toContain("ghp_");
    expect(run.subtitle).toBeUndefined();
    await ended(run.id);
  });

  it("hold no quoted password, whoever wrote them", async () => {
    const { givenWorkName, ownWorkName } = await import("@/lib/coding-work-name");
    const line = 'Update {"password": "correct horse battery staple"}', ticks = 'Set `password`: "correct horse battery staple" on the page';
    for (const title of [line, ticks]) {
      expect(givenWorkName({ title, subtitle: `Then ${title}` })).toEqual({ title: expect.stringContaining("[redacted]"), subtitle: expect.stringContaining("[redacted]") });
      expect(JSON.stringify([givenWorkName({ title, subtitle: `Then ${title}` }), ownWorkName("run-x", `Title: ${title}\nSubtitle: Then ${title}`)])).not.toMatch(/correct|horse|staple/);
    }
  });

  it("leave a report that opens with the same title whole: it was never asked for one", async () => {
    const report = `Title: ${NAMED.title}\nSubtitle: The report\n\nIt works.`;
    script(report);
    const done = await ended((await start(NAMED)).run.id);
    expect(done).toMatchObject({ ...NAMED, summary: report });
    expect(done.progress.join("\n")).toContain(`Title: ${NAMED.title}`);
  });
});

describe("a run nobody named", () => {
  it("is asked for two lines in its first message, and they become its name and nothing else", async () => {
    script("Title: Login remembers you\nSubtitle: So nobody types a password every morning\n\nI will look at the login page first.", "The login page remembers people now.");
    const { run } = await start();
    expect(run.title).toBeUndefined();
    const done = await ended(run.id);
    expect(toldRun()).toContain('"Title: …"');
    expect(done).toMatchObject({ status: "completed", title: "Login remembers you", subtitle: "So nobody types a password every morning", summary: "The login page remembers people now." });
    expect(done.progress).toContain("I will look at the login page first.");
    expect(done.progress.join("\n")).not.toContain("Title:");
    await reload();
    expect(lib.getRun(run.id)?.title).toBe("Login remembers you");
  });

  it("keeps the lines out of its result when its first message is also its last", async () => {
    script("Title: Login remembers you\nSubtitle: So nobody types a password\n\nIt already did; nothing to change.");
    const done = await ended((await start()).run.id);
    expect(done).toMatchObject({ title: "Login remembers you", summary: "It already did; nothing to change." });
    expect(done.nameAsked).toBeUndefined();
  });

  it("keeps a subtitle it was given when it says its own", async () => {
    script("Title: Login remembers you\nSubtitle: Something else\n\nOn it.", "All done.");
    const done = await ended((await start({ subtitle: "So nobody types a password" })).run.id);
    expect(done).toMatchObject({ title: "Login remembers you", subtitle: "So nobody types a password" });
  });

  it("keeps a title in its result that is not the one it named itself with", async () => {
    script("Title: Login remembers you\n\nOn it.", "Title: Ten ways to tie a knot\n\nTake a rope.");
    const done = await ended((await start()).run.id);
    expect(done).toMatchObject({ title: "Login remembers you", summary: "Title: Ten ways to tie a knot\n\nTake a rope." });
  });

  it("keeps the lines of a later report that has the same title: only its first message is the name", async () => {
    const report = "Title: Login remembers you\nSubtitle: The report\n\nIt works.";
    script("Title: Login remembers you\nSubtitle: Nobody types a password\n\nOn it.", report);
    const done = await ended((await start()).run.id);
    expect(done).toMatchObject({ title: "Login remembers you", subtitle: "Nobody types a password", summary: report });
    expect(done.progress.join("\n")).toContain("Subtitle: The report");
  });

  it("keeps the lines of a later report even where the first message was those two lines alone", async () => {
    const lines = "Title: Login remembers you\nSubtitle: Nobody types a password", report = `${lines}\n\nIt works.`;
    script(lines, report);
    const done = await ended((await start()).run.id);
    expect(done).toMatchObject({ title: "Login remembers you", subtitle: "Nobody types a password", summary: report });
  });

  it("keeps no text of that message beside the name: a quoted password in it is nowhere on the record", async () => {
    script('Title: Set {"password": "correct horse battery staple"}\n\nOn it.', "All done.");
    fs.rmSync(flag);
    const { run } = await start();
    fs.writeFileSync(says, fs.readFileSync(says, "utf-8").split("\n")[0] + "\n");
    fs.writeFileSync(flag, "go");
    await vi.waitFor(() => expect(lib.getRun(run.id)?.title).toContain("[redacted]"), { timeout: 20_000, interval: 5 });
    expect(JSON.stringify(lib.getRun(run.id))).not.toMatch(/horse/);
    await ended(run.id);
  });

  it("still takes the name when it was paused before its first word and goes on", async () => {
    fs.rmSync(flag);
    fs.writeFileSync(path.join(binDir, "claude-ds"), ["#!/usr/bin/env bash", `echo '${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" })}'`, readFirstTurn(told), `while [ ! -f "${flag}" ]; do sleep 0.05; done`, `cat "${says}"`, "exit 0"].join("\n"), { mode: 0o755 });
    script("Title: Login remembers you\nSubtitle: Nobody types a password\n\nOn it.", "All done.");
    const { run } = await start();
    await vi.waitFor(() => expect(lib.getRun(run.id)?.sessionId).toBe("sess-1"), { timeout: 20_000 });
    lib.pauseRun(run.id);
    expect(await ended(run.id)).toMatchObject({ status: "paused", nameAsked: true });
    await reload();
    fs.writeFileSync(flag, "go");
    await lib.resumeRun(run.id);
    const done = await ended(run.id);
    expect(done).toMatchObject({ status: "completed", title: "Login remembers you", subtitle: "Nobody types a password", summary: "All done." });
    expect(done.progress.join("\n")).not.toContain("Title:");
    expect(done.nameAsked).toBeUndefined();
  });

  it("is not named by a title it writes later: that one is its work, and stays in its result", async () => {
    script("I will write the post now.", "Title: Ten ways to tie a knot\n\nTake a rope.");
    const done = await ended((await start()).run.id);
    expect(done.title).toBeUndefined();
    expect(done.summary).toBe("Title: Ten ways to tie a knot\n\nTake a rope.");
  });

  it.each([
    ["never says it", ["I looked at it.", "All done."]],
    ["says it with nothing in it", ["Title: TASK-9\nSubtitle:", "All done."]],
    ["says it as something else", ["Title:", "All done."]],
  ])("starts and finishes as ever when it %s", async (_how, messages) => {
    script(...messages);
    const done = await ended((await start()).run.id);
    expect(done).toMatchObject({ status: "completed", error: null, summary: "All done." });
    expect(done.title).toBeUndefined();
  });

  it("starts even where the box's own language cannot be read", async () => {
    fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(root, "data", "config.json"), "utf-8")), "pref:ui_language": "not a language" }));
    await reload();
    const done = await ended((await start()).run.id);
    expect(done.status).toBe("completed");
    expect(toldRun()).toContain("in the language the task is written in");
  });
});
