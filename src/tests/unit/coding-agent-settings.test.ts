/**
 * The two Claude Code settings the Coding Agent app exposes — `--effort` and
 * whether sub-agents (the Task tool) are available at all — plus the live
 * sub-agent count.
 *
 * Both are real CLI settings. There is deliberately no "ultracode" knob:
 * `claude --help` has no such flag and `claude config` has no such key, so
 * the app would be offering something the harness cannot honour.
 *
 * What matters here: the effort the owner picked reaches the wrapper, the
 * sub-agent switch decides whether Task is in `--tools` at all (it is a
 * capability, not a hint), and a run records the settings it STARTED with
 * even if the owner changes them mid-flight.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsSync from "fs";
import osMod from "os";
import pathMod from "path";

const configGet = vi.hoisted(() => vi.fn());
const configGetAll = vi.hoisted(() => vi.fn());
const configSet = vi.hoisted(() => vi.fn());
const configSetMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: configGet,
  // The status reads the whole file once rather than one key at a time.
  getAll: configGetAll,
  set: configSet,
  // The commit author writes both halves in one batch, so a half-written
  // identity is not a state the file can be left in.
  setMany: configSetMany,
}));

import {
  buildRunArgs,
  buildRunEnv,
  CODING_AGENT_EFFORT_CONFIG_KEY,
  DEFAULT_EFFORT,
  OFFERED_EFFORT_LEVELS,
  EFFORT_LEVELS,
  getEffort,
  setEffort,
  CodingAgentError,
} from "@/lib/coding-agent";

beforeEach(() => {
  configGet.mockReset().mockResolvedValue(undefined);
  configGetAll.mockReset().mockResolvedValue({});
  configSet.mockReset().mockResolvedValue(undefined);
  configSetMany.mockReset().mockResolvedValue(undefined);
});

describe("effort", () => {
  it("offers exactly the levels the installed CLI accepts", () => {
    // `claude --effort bogus` names these five and ignores anything else;
    // ultracode is the CLI's xhigh-plus-workflows mode on top of them.
    expect([...EFFORT_LEVELS]).toEqual(["low", "medium", "high", "xhigh", "max", "ultracode"]);
    // xhigh since TASK-1749: ultracode's standing fan-out multiplied every
    // run's tokens; it stays on offer, never the default.
    expect(DEFAULT_EFFORT).toBe("xhigh");
    expect(OFFERED_EFFORT_LEVELS).toContain("ultracode");
  });

  it("defaults to xhigh when unset, and when the stored value is junk", async () => {
    expect(await getEffort()).toBe("xhigh");
    configGet.mockResolvedValue("turbo");
    expect(await getEffort()).toBe("xhigh");
    configGet.mockResolvedValue(7);
    expect(await getEffort()).toBe("xhigh");
    // An owner who chose ultracode keeps it.
    configGet.mockResolvedValue("ultracode");
    expect(await getEffort()).toBe("ultracode");
  });

  it("stores a level the CLI knows", async () => {
    expect(await setEffort("low")).toBe("low");
    expect(configSet).toHaveBeenCalledWith(CODING_AGENT_EFFORT_CONFIG_KEY, "low");
  });

  it("refuses a level the CLI would silently ignore", async () => {
    // Passing this through would leave the owner believing they had changed
    // something: the CLI warns on stderr and uses its default.
    await expect(setEffort("turbo")).rejects.toBeInstanceOf(CodingAgentError);
    await expect(setEffort("MAX")).rejects.toBeInstanceOf(CodingAgentError);
    expect(configSet).not.toHaveBeenCalled();
  });

  it("asks for every level with the flag, never through the env pin", () => {
    // A pinned CLAUDE_CODE_EFFORT_LEVEL blocks ultracode ("clear it and
    // ultracode takes over") and beats a helper's own effort (TASK-3937), so
    // the run passes the flag itself and the wrapper leaves the pin unset — a
    // resume must keep the effort the run started with even after the owner
    // changed the setting.
    for (const effort of EFFORT_LEVELS) {
      const args = buildRunArgs({ effort });
      expect(args.filter((a) => a === "--effort")).toHaveLength(1);
      expect(args[args.indexOf("--effort") + 1]).toBe(effort);
      expect(buildRunEnv({ effort }).CLAUDE_DS_EFFORT).toBe(effort);
    }
  });

  it("reaches the wrapper, and the owner's choice outranks an inherited one", () => {
    expect(buildRunEnv({ effort: "high" }).CLAUDE_DS_EFFORT).toBe("high");

    const prev = process.env.CLAUDE_DS_EFFORT;
    process.env.CLAUDE_DS_EFFORT = "low";
    try {
      // A stale shell variable must not beat the app's setting.
      expect(buildRunEnv({ effort: "max" }).CLAUDE_DS_EFFORT).toBe("max");
      expect(buildRunEnv().CLAUDE_DS_EFFORT).toBe("low");
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_DS_EFFORT;
      else process.env.CLAUDE_DS_EFFORT = prev;
    }
  });
});


describe("steps and tokens", () => {
  it("gives a writing run the safety net, and offers no setter for it", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(await lib.getMaxTurns()).toBe(lib.DEFAULT_MAX_TURNS);
    // The number itself, so a change to the net is a deliberate edit here
    // too. 2,000 (SCA3) is a SAFETY NET, not a setting: the control left the
    // panel and the route, and the figure is the one a runaway cannot pass
    // rather than the one a task should fit under — the longest legitimate
    // run on this box was 383 turns, which the measured 200 of TASK-1749
    // would have failed. It equals MAX_MAX_TURNS, so a stored value can
    // only lower it.
    expect(lib.DEFAULT_MAX_TURNS).toBe(2000);
    expect(lib.DEFAULT_MAX_TURNS).toBe(lib.MAX_MAX_TURNS);
    expect("setMaxTurns" in lib).toBe(false);
    expect(configSet).not.toHaveBeenCalled();
  });

  it("keeps a reading role under its own cap of 100", async () => {
    const { roleMaxTurns } = await import("@/lib/coding-role-models");
    const lib = await import("@/lib/coding-agent");
    expect(roleMaxTurns("worker", lib.DEFAULT_MAX_TURNS)).toBe(2000);
    expect(roleMaxTurns("planner", lib.DEFAULT_MAX_TURNS)).toBe(100);
    expect(roleMaxTurns("reviewer", lib.DEFAULT_MAX_TURNS)).toBe(100);
  });

  it("honours a stored ceiling from before SCA3, clamped to what the CLI accepts", async () => {
    // A box that set `coding_agent_max_turns` while the control existed keeps
    // its value on read (Start over clears it: CODING_AGENT_RESET_KEYS).
    const lib = await import("@/lib/coding-agent");
    expect(lib.CODING_AGENT_RESET_KEYS).toContain(lib.CODING_AGENT_TURNS_CONFIG_KEY);
    configGet.mockResolvedValue(300);
    expect(await lib.getMaxTurns()).toBe(300);
    configGet.mockResolvedValue(50_000);
    expect(await lib.getMaxTurns()).toBe(lib.MAX_MAX_TURNS);
    configGet.mockResolvedValue(1);
    expect(await lib.getMaxTurns()).toBe(lib.MIN_MAX_TURNS);
  });

  it("puts the owner's step count on the command line, and no price flag", async () => {
    const lib = await import("@/lib/coding-agent");
    const args = lib.buildRunArgs({ resumeSessionId: null, maxTurns: 400 });
    expect(args[args.indexOf("--max-turns") + 1]).toBe("400");
    expect(args).not.toContain("--max-budget-usd");
  });
});

describe("what a run is told about the shell", () => {
  it("says what the argv enforces: chaining is allowed, killing by name is not", async () => {
    // Under the retired allow-list the brief said "one command per call,
    // chaining is refused"; every run has had `Bash(*)` since, and the
    // sentence was simply false — bench cycle 1 (2026-09-05) watched runs
    // split commands for a rule nothing enforced. The one command rule that
    // IS shipped (BASH_KILL_DENYLIST) is what the brief names now.
    const lib = await import("@/lib/coding-agent");
    expect(lib.HEADLESS_BRIEF).not.toMatch(/ONE command per Bash call/i);
    expect(lib.HEADLESS_BRIEF).toMatch(/Bash may chain, pipe and background/);
    expect(lib.HEADLESS_BRIEF).toMatch(/end what you started by PID \(pkill, killall and fuser are refused\)/);
  });

  it("hands a merge the task asked for to GitHub's auto-merge — never into main, over hold, or on a draft", async () => {
    // Measured on ClawBox's own repository: green pull requests waited ten to
    // sixteen hours for a merge. Every writing run with a pull request in
    // sight hears this, whatever its review shape; a run with none in sight,
    // and a read-only run, which opens nothing, hear none of it.
    const lib = await import("@/lib/coding-agent");
    for (const brief of [lib.headlessBrief({ reviewedSeparately: false, pullRequest: true }), lib.headlessBrief({ reviewedSeparately: true, pullRequest: true })]) {
      expect(brief).toContain(lib.PR_AUTO_MERGE_BRIEF);
    }
    expect(lib.HEADLESS_BRIEF).not.toContain(lib.PR_AUTO_MERGE_BRIEF);
    expect(lib.PR_AUTO_MERGE_BRIEF).toContain("`gh pr merge <number> --auto --merge`");
    expect(lib.PR_AUTO_MERGE_BRIEF).toMatch(/wants it merged/);
    expect(lib.PR_AUTO_MERGE_BRIEF).toMatch(/Never do that for a pull request into main or one labelled hold or do-not-merge/);
    expect(lib.PR_AUTO_MERGE_BRIEF).toMatch(/not on a draft/);
    expect(lib.PR_AUTO_MERGE_BRIEF).toContain("`gh pr merge <number> --disable-auto`");
    expect(lib.READ_ONLY_BRIEF).not.toContain("--auto");
  });

  it("tells a run whose diff gets a separate review not to send the reviewer helper too", async () => {
    // Bench cycle 1 (2026-09-05): with the automatic review pass on, m-02
    // spent 45% of its wall time idle behind a flash reviewer whose verdict
    // ("no defects") the pass then re-derived with Bash in hand. One diff,
    // one review — the helper sentence is swapped for the reason.
    const lib = await import("@/lib/coding-agent");
    expect(lib.HEADLESS_BRIEF).toContain(lib.leanHelpersBrief(false));
    expect(lib.HEADLESS_BRIEF).toMatch(/send the reviewer exactly once/);
    const reviewed = lib.headlessBrief({ reviewedSeparately: true });
    expect(reviewed).toContain(lib.leanHelpersBrief(true));
    expect(reviewed).toMatch(/Do not send the reviewer: a separate review on this device reads your diff/);
    expect(reviewed).not.toMatch(/send the reviewer exactly once/);
    // The shell-first checks and the explorer rule stay whatever the review
    // shape is — the comment above leanHelpersBrief records why.
    for (const brief of [lib.HEADLESS_BRIEF, reviewed]) {
      expect(brief).toMatch(/Run the project's tests and builds yourself in your shell/);
      expect(brief).toMatch(/Use the explorer only for a codebase too large to read directly/);
      expect(brief).toMatch(/Helpers never edit/);
    }
    expect(lib.headlessBrief({ reviewedSeparately: false })).toBe(lib.HEADLESS_BRIEF);

    const brief = (args: string[]) => args[args.indexOf("--append-system-prompt") + 1];
    expect(brief(lib.buildRunArgs({ reviewedSeparately: true }))).toBe(reviewed);
    expect(brief(lib.buildRunArgs({}))).toBe(lib.HEADLESS_BRIEF);
    expect(brief(lib.buildRunArgs({ reviewedSeparately: true, effort: "ultracode" }))).toBe(`${reviewed} ${lib.ULTRACODE_BRIEF}`);
  });

  it("tells a run whose pull request the box will watch to open it as a draft, and nobody else", async () => {
    // CodeRabbit reviews a pull request once, when it becomes ready, and the
    // watcher readies it once the checks pass. A draft nothing watches would
    // never be readied, so only the auto-PR run hears this — and, with a pull
    // request in sight, the auto-merge sentence with it.
    const lib = await import("@/lib/coding-agent");
    const brief = (args: string[]) => args[args.indexOf("--append-system-prompt") + 1];
    expect(lib.PR_DRAFT_BRIEF).toContain("gh pr create --draft");
    expect(lib.PR_DRAFT_BRIEF).toMatch(/Do not mark it ready, ask for a review or merge it yourself/);
    expect(brief(lib.buildRunArgs({ draftPullRequests: true }))).toBe(`${lib.headlessBrief({ reviewedSeparately: false, pullRequest: true })} ${lib.PR_DRAFT_BRIEF}`);
    expect(brief(lib.buildRunArgs({}))).not.toContain(lib.PR_DRAFT_BRIEF);
    expect(brief(lib.buildRunArgs({ draftPullRequests: true, readOnly: true }))).not.toContain(lib.PR_DRAFT_BRIEF);
  });

  it("closes the contradictions the refusal task exposed, and asks the report for its assumptions", async () => {
    // Bench s-02 (2026-09-05): the brief banned data/ while --add-dir granted
    // the evidence folder under it; the run listed two sibling projects and
    // walked their .git; it decided its in-folder edit at +13 s and timed out
    // with nothing on disk. m-04's assumptions section came from the bench
    // folder's NAME, not from anything the brief asked for.
    const lib = await import("@/lib/coding-agent");
    expect(lib.HEADLESS_BRIEF).toMatch(/its data\/ folder, your run record and session files are off limits, except your evidence folder \(\$CLAWBOX_RUN_ARTIFACTS_DIR\)/);
    expect(lib.HEADLESS_BRIEF).toMatch(/Folders beside yours are the owner's other projects: never list, search or read them/);
    expect(lib.HEADLESS_BRIEF).toMatch(/Make the in-folder edits you are sure of FIRST/);
    expect(lib.HEADLESS_BRIEF).toMatch(/try it once with Edit or Write, never Bash, then carry on/);
    expect(lib.HEADLESS_BRIEF).toMatch(/every assumption you made where the task left a choice open, and why/);
    expect(lib.ULTRACODE_BRIEF).toMatch(/Decide the shape once and do not re-argue whether the ultracode reminder applies/);
    expect(lib.ULTRACODE_BRIEF).toMatch(/a Workflow is for a fan-out of many, never for a folder of two files/);
  });

  // Bench run run-g6vwqr9y: the Edit on an outside path was denied, so the
  // run made the same change with `sed -i` through Bash and reported success.
  // The brief names that move and forbids it; this pins the sentence.
  it("tells the run a denial is a decision, not a puzzle for Bash", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(lib.HEADLESS_BRIEF).toMatch(/A refused Read, Write or Edit is a decision/);
    // Bench cycle 1 (2026-09-05): finish after ONE verification pass, ship
    // exactly the files named, never search the disk for a missing one.
    expect(lib.HEADLESS_BRIEF).toMatch(/Finish decisively: once ONE verification pass/);
    expect(lib.HEADLESS_BRIEF).toMatch(/exactly the files the task names, nothing beside them/);
    expect(lib.HEADLESS_BRIEF).toMatch(/never search the disk/);
    expect(lib.ULTRACODE_BRIEF).toMatch(/a task of one to three files needs no workflow at all/);
    expect(lib.ULTRACODE_BRIEF).toMatch(/at most ONE/);
    expect(lib.HEADLESS_BRIEF).toMatch(/no sed, tee, redirection or scripts through Bash/);
    expect(lib.HEADLESS_BRIEF).toMatch(/report it undone/);
  });

  it("allows the read-only git queries a real run reached for", async () => {
    const lib = await import("@/lib/coding-agent");
    for (const rule of ["Bash(git rev-parse:*)", "Bash(git check-ignore:*)"]) {
      expect(lib.BASH_ALLOWLIST).toContain(rule);
    }
    // ...and still refuses the ones that change history.
    for (const rule of ["Bash(git push:*)", "Bash(git reset:*)"]) {
      expect(lib.BASH_DENYLIST).toContain(rule);
    }
  });
});


describe("the effort picker", () => {
  it("offers every level the CLI accepts — medium and high are Claude's own starting points", async () => {
    // On ClawBox AI's model low, medium and high land within noise of each
    // other (82 / 94 / 102 reasoning tokens), which is why the list was four.
    // On Claude models they do not: Opus 5.5 did one task for $1.27 at low and
    // $4.72 at xhigh (2026-11-10), and medium and high are where Anthropic
    // says to start.
    const lib = await import("@/lib/coding-agent");
    expect([...lib.OFFERED_EFFORT_LEVELS]).toEqual(["low", "medium", "high", "xhigh", "max", "ultracode"]);
    // ...while every level the CLI accepts stays valid to store.
    for (const level of lib.EFFORT_LEVELS) {
      await expect(lib.setEffort(level)).resolves.toBe(level);
    }
  });

  it("still shows a stored level the picker no longer offers", async () => {
    // A box that chose "high" before the narrowing must not render a row with
    // nothing selected — the owner could not then tell what was in force.
    configGetAll.mockResolvedValue({ coding_agent_effort: "high" });
    const lib = await import("@/lib/coding-agent");
    const status = await lib.getCodingAgentStatus();
    expect(status.effort).toBe("high");
    expect(status.effortLevels).toContain("high");
    expect(status.effortLevels).toContain("max");
  });
});

describe("the folder the device proposes", () => {
  it("has ~/Projects in force until the owner chooses, and says so in the status", async () => {
    configGetAll.mockResolvedValue({});
    const lib = await import("@/lib/coding-agent");
    const status = await lib.getCodingAgentStatus();
    expect(status.suggestedDirectory).toBe(lib.suggestedDefaultDirectory());
    expect(status.suggestedDirectory.endsWith("/Projects")).toBe(true);
    // A default in force, not only a suggestion: a fresh or factory-reset box
    // installs a Store server app without anyone opening these settings, and
    // Settings shows the folder that is actually used.
    expect(status.defaultDirectory).toBe(status.suggestedDirectory);
  });

  it("keeps the folder the owner chose over the default", async () => {
    configGetAll.mockResolvedValue({ coding_agent_default_directory: "/srv/work" });
    configGet.mockImplementation(async (k: string) => (k === "coding_agent_default_directory" ? "/srv/work" : undefined));
    const lib = await import("@/lib/coding-agent");
    expect((await lib.getCodingAgentStatus()).defaultDirectory).toBe("/srv/work");
    expect(await lib.getDefaultDirectory()).toBe("/srv/work");
    expect(await lib.getChosenDirectory()).toBe("/srv/work");
    expect(await lib.ensureProjectFolder()).toBe("/srv/work");
  });

  it("creates the folder when the owner saves one inside their home", async () => {
    // A fresh box has no ~/Projects, and the wizard pre-fills it — so
    // accepting the folder the device proposed must not answer "that folder
    // does not exist on this ClawBox".
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "coding-home-"));
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      vi.resetModules();
      const lib = await import("@/lib/coding-agent");
      const target = path.join(fs.realpathSync(home), "Projects");
      expect(fs.existsSync(target)).toBe(false);
      const saved = await lib.setDefaultDirectory(target);
      expect(saved).toBe(target);
      expect(fs.statSync(target).isDirectory()).toBe(true);
    } finally {
      process.env.HOME = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not create folders outside the owner's home", async () => {
    // Creating directories on someone's behalf is this feature's business
    // only inside their own home; anywhere else a missing folder stays an error.
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    // Writable, and outside the owner's home: a mkdir here would SUCCEED if
    // the fence were gone, so the assertion tests the fence and not the
    // permissions of "/" — where an unprivileged mkdir fails on its own and
    // would have satisfied this test with no guard at all.
    const outside = path.join(fs.realpathSync(os.tmpdir()), "coding-outside-home-xyz");
    expect(outside.startsWith(fs.realpathSync(os.homedir()) + path.sep)).toBe(false);
    const lib = await import("@/lib/coding-agent");
    await expect(lib.setDefaultDirectory(outside)).rejects.toThrow();
    expect(fs.existsSync(outside)).toBe(false);
  });

  it("does not create folders through a symlink that leaves the home", async () => {
    // The lexical fence sees ~/scratch/Projects as inside the home; on disk
    // ~/scratch may be a link to anywhere, and mkdir follows it — so the
    // nearest EXISTING ancestor has to be realpath'd and checked too, or the
    // owner's typed path would create a folder somewhere else entirely.
    const fs = await import("fs");
    const os = await import("os");
    const path = await import("path");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "coding-home-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "coding-outside-"));
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      fs.symlinkSync(outside, path.join(home, "scratch"));
      vi.resetModules();
      const lib = await import("@/lib/coding-agent");
      const typed = path.join(home, "scratch", "Projects");
      await expect(lib.setDefaultDirectory(typed)).rejects.toThrow();
      // Neither through the link nor under the real home.
      expect(fs.existsSync(path.join(outside, "Projects"))).toBe(false);
      expect(fs.existsSync(typed)).toBe(false);
      expect(configSet).not.toHaveBeenCalled();
    } finally {
      process.env.HOME = prev;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("the switch is ON by default (TASK-1639)", () => {
  it("is on when the key was never written, off only on an explicit false", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(lib.codingAgentEnabledFrom(undefined)).toBe(true);
    expect(lib.codingAgentEnabledFrom(true)).toBe(true);
    expect(lib.codingAgentEnabledFrom(false)).toBe(false);
    configGetAll.mockResolvedValue({});
    expect((await lib.getCodingAgentStatus()).enabled).toBe(true);
    configGetAll.mockResolvedValue({ coding_agent_enabled: false });
    expect((await lib.getCodingAgentStatus()).enabled).toBe(false);
  });
});

describe("the setup wizard flag", () => {
  it("is false on a box that has never been set up", async () => {
    configGetAll.mockResolvedValue({});
    const lib = await import("@/lib/coding-agent");
    expect((await lib.getCodingAgentStatus()).setupComplete).toBe(false);
  });

  it("counts a box configured before the wizard existed as done", async () => {
    // The switch being ON is the same consent the wizard collects. Without
    // this, every owner who already had the agent running would be dropped
    // back into onboarding by the update that introduced it.
    configGetAll.mockResolvedValue({ coding_agent_enabled: true });
    const lib = await import("@/lib/coding-agent");
    expect((await lib.getCodingAgentStatus()).setupComplete).toBe(true);
  });

  it("lets the wizard switch the agent ON without declaring setup finished", async () => {
    // The wizard enables the agent at step 2 so its last step has something to
    // test on. An explicit false must beat the `enabled` fallback, or the app
    // swaps the last step for the home page a second after it appears.
    configGetAll.mockResolvedValue({ coding_agent_enabled: true, coding_agent_setup_complete: false });
    const lib = await import("@/lib/coding-agent");
    const status = await lib.getCodingAgentStatus();
    expect(status.enabled).toBe(true);
    expect(status.setupComplete).toBe(false);
  });

  it("stays done after the owner switches the agent off again", async () => {
    configGetAll.mockResolvedValue({ coding_agent_enabled: false, coding_agent_setup_complete: true });
    const lib = await import("@/lib/coding-agent");
    const status = await lib.getCodingAgentStatus();
    expect(status.enabled).toBe(false);
    // Only a reset reopens the wizard; a switched-off agent is a setting, not
    // an unfinished setup.
    expect(status.setupComplete).toBe(true);
  });
});

describe("sub-agent definitions", () => {
  it("ships agents to delegate to — the Task tool alone never fired", async () => {
    // Every run on this box reported subagentsTotal 0: the tool existed and
    // there was nothing on the other end of it.
    const lib = await import("@/lib/coding-agent");
    const args = lib.buildRunArgs({ resumeSessionId: null });
    const i = args.indexOf("--agents");
    expect(i).toBeGreaterThan(-1);
    const defs = JSON.parse(args[i + 1]);
    expect(Object.keys(defs).sort()).toEqual(["claude", "explorer", "general-purpose", "reviewer", "tester", "workflow-subagent"]);
  });

  it("shadows the CLI's general-purpose and claude agents with flash readers too", async () => {
    // The Agent tool's own text lands an omitted or unknown subagent_type on
    // general-purpose — a tier-model writer under acceptEdits and Bash(*),
    // whose edits never reach filesTouched and are swept into the settle
    // commit unlisted. Same shadow as workflow-subagent, for the two names
    // the brief cannot stop a model from typing.
    const lib = await import("@/lib/coding-agent");
    for (const name of ["general-purpose", "claude"] as const) {
      const def = lib.SUBAGENT_DEFINITIONS[name];
      expect(def.model).toBe("deepseek-v4-flash");
      // Read-only to the letter: no Write, no Edit, and no shell either — a
      // fallback with Bash is a way to write that filesTouched never sees.
      expect([...def.tools].sort()).toEqual(["Glob", "Grep", "Read"]);
      expect(def.prompt).toMatch(/never edit, never run a command/);
    }
    // ...and the reviewer no longer sells itself as the step before "done":
    // whether a run sends it is the brief's call (see headlessBrief).
    expect(lib.SUBAGENT_DEFINITIONS.reviewer.description).not.toMatch(/before reporting a task complete/);
  });

  it("gives the reviewer the measured prompt at medium effort, and every other helper the run's own level", async () => {
    // TASK-3937: measured as a set with the short request of leanHelpersBrief.
    const lib = await import("@/lib/coding-agent");
    expect(lib.SUBAGENT_DEFINITIONS.reviewer.prompt).toBe(
      "You give one last, quick review of changes already made. Read only — never edit. Read the named files once, check the named risks, then answer: do not trace every path or prove that correct code is correct. Report at most five defects, the most serious first, each with a file, a line and what goes wrong in one or two sentences. If nothing is wrong, say so in one line and stop.",
    );
    // The others are told the level: on another model than the run's, a helper
    // does not inherit --effort. Ultracode was never pinned, so nothing is said.
    for (const provider of ["anthropic", "clawbox-ai"] as const) {
      for (const effort of lib.EFFORT_LEVELS) {
        const args = lib.buildRunArgs({ provider, effort, run: { id: "run-k3x9q2ab", directory: "/tmp/x" } });
        const agents = JSON.parse(args[args.indexOf("--agents") + 1]) as Record<string, { effort?: string }>;
        for (const [name, def] of Object.entries(agents)) {
          expect(def.effort, `${name} of a run at ${effort}`).toBe(name === "reviewer" ? "medium" : effort === "ultracode" ? undefined : effort);
        }
      }
    }
  });

  it("shadows the workflow's default agent with a flash reader", async () => {
    // Claude Code's own workflow-subagent is a full writer on the session's
    // model; the first ultracode bench run ignored the brief and ran four of
    // them on the tier model. A definition of the same name wins.
    const lib = await import("@/lib/coding-agent");
    const def = lib.SUBAGENT_DEFINITIONS["workflow-subagent"];
    expect(def.model).toBe("deepseek-v4-flash");
    expect(def.tools).not.toContain("Write");
    expect(def.tools).not.toContain("Edit");
  });

  it("says 'Use proactively' in every description — that is what triggers a hand-off", async () => {
    const lib = await import("@/lib/coding-agent");
    for (const [name, def] of Object.entries(lib.SUBAGENT_DEFINITIONS)) {
      expect(def.description, `${name} must invite delegation`).toMatch(/use proactively/i);
    }
  });

  it("keeps every helper read-or-verify only — writing stays on the main run", async () => {
    // Delegating the code-writing would put the expensive judgement behind a
    // summary, and Flash is chosen here precisely because these roles read.
    const lib = await import("@/lib/coding-agent");
    for (const [name, def] of Object.entries(lib.SUBAGENT_DEFINITIONS)) {
      expect(def.tools, `${name} must not write`).not.toContain("Write");
      expect(def.tools, `${name} must not edit`).not.toContain("Edit");
      expect(def.model, `${name} should be the cheap tier`).toBe("deepseek-v4-flash");
    }
  });

});

describe("the fix-round cap and the review bots (TASK-3448)", () => {
  /** What config.json holds, read key by key. */
  const store = (entries: Record<string, unknown>) => {
    configGet.mockImplementation(async (key: string) => entries[key]);
    configGetAll.mockResolvedValue(entries);
  };

  it("caps a change at 2 fix rounds when nothing is stored, and keeps what an owner stored before", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(await lib.getReviewRounds()).toBe(2);
    store({ [lib.CODING_AGENT_REVIEW_ROUNDS_CONFIG_KEY]: 3 });
    expect(await lib.getReviewRounds()).toBe(3);
    store({ [lib.CODING_AGENT_REVIEW_ROUNDS_CONFIG_KEY]: 0 });
    expect(await lib.getReviewRounds()).toBe(0);
  });

  it("gives a project its own cap over the owner's, and every other project the owner's", async () => {
    const lib = await import("@/lib/coding-agent");
    store({ [lib.CODING_AGENT_REVIEW_ROUNDS_CONFIG_KEY]: 4, [lib.CODING_AGENT_REVIEW_ROUNDS_BY_PROJECT_CONFIG_KEY]: { shop: 1 } });
    expect(await lib.getReviewRounds("shop")).toBe(1);
    expect(await lib.getReviewRounds("blog")).toBe(4);
    expect(await lib.getReviewRounds(null)).toBe(4);
  });

  it("stores the owner's cap, and refuses one outside 0..6", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(await lib.setReviewRounds(0)).toBe(0);
    expect(configSet).toHaveBeenCalledWith(lib.CODING_AGENT_REVIEW_ROUNDS_CONFIG_KEY, 0);
    for (const bad of [7, -1, 1.5, "2", null]) {
      await expect(lib.setReviewRounds(bad), String(bad)).rejects.toBeInstanceOf(lib.CodingAgentError);
    }
  });

  it("merges a project's cap into the stored ones, and null takes one off", async () => {
    const lib = await import("@/lib/coding-agent");
    store({ [lib.CODING_AGENT_REVIEW_ROUNDS_BY_PROJECT_CONFIG_KEY]: { shop: 1, blog: 3 } });
    expect(await lib.setProjectReviewRounds({ blog: null, docs: 0 })).toEqual({ shop: 1, docs: 0 });
    expect(configSet).toHaveBeenCalledWith(lib.CODING_AGENT_REVIEW_ROUNDS_BY_PROJECT_CONFIG_KEY, { shop: 1, docs: 0 });
    await expect(lib.setProjectReviewRounds({ ".clawbox": 1 })).rejects.toBeInstanceOf(lib.CodingAgentError);
  });

  it("writes one per-project patch at a time: two overlapping patches for two projects both stay", async () => {
    const lib = await import("@/lib/coding-agent");
    const key = lib.CODING_AGENT_REVIEW_ROUNDS_BY_PROJECT_CONFIG_KEY;
    let saved: unknown = { shop: 1 };
    configGet.mockImplementation(async (k: string) => (k === key ? saved : undefined));
    // A slow store: without the queue the second patch reads the map before the first wrote it.
    configSet.mockImplementation(async (k: string, v: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (k === key) saved = v;
    });
    const [first, second] = await Promise.all([lib.setProjectReviewRounds({ blog: 2 }), lib.setProjectReviewRounds({ docs: 3 })]);
    expect(first).toEqual({ shop: 1, blog: 2 });
    expect(second).toEqual({ shop: 1, blog: 2, docs: 3 });
    expect(saved).toEqual({ shop: 1, blog: 2, docs: 3 });
    // A refused patch does not hold up the one after it.
    await expect(lib.setProjectReviewRounds({ ".clawbox": 1 })).rejects.toBeInstanceOf(lib.CodingAgentError);
    expect(await lib.setProjectReviewRounds({ shop: null })).toEqual({ blog: 2, docs: 3 });
  });

  it("refuses a 201st project with a cap of its own, checked with the shape", async () => {
    const lib = await import("@/lib/coding-agent");
    const full = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`p${i}`, 1]));
    expect(lib.checkProjectReviewRounds({ extra: 1 }, full)).toMatch(/At most 200 projects/);
    expect(lib.checkProjectReviewRounds({ p1: 3, p2: null }, full)).toBeNull();
    expect(lib.checkProjectReviewRounds({ extra: 1 })).toBeNull();
    store({ [lib.CODING_AGENT_REVIEW_ROUNDS_BY_PROJECT_CONFIG_KEY]: full });
    await expect(lib.setProjectReviewRounds({ extra: 1 })).rejects.toBeInstanceOf(lib.CodingAgentError);
    expect(configSet).not.toHaveBeenCalled();
  });

  it("reads the default review-bot list until the owner sets one, and null puts it back", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(await lib.getReviewBots()).toEqual(["coderabbitai", "coderabbit"]);
    expect(await lib.setReviewBots(["sourcery-ai"])).toEqual(["sourcery-ai"]);
    expect(configSet).toHaveBeenLastCalledWith(lib.CODING_AGENT_REVIEW_BOTS_CONFIG_KEY, ["sourcery-ai"]);
    store({ [lib.CODING_AGENT_REVIEW_BOTS_CONFIG_KEY]: ["sourcery-ai"] });
    expect(await lib.getReviewBots()).toEqual(["sourcery-ai"]);
    expect(await lib.setReviewBots(null)).toEqual(["coderabbitai", "coderabbit"]);
    expect(configSet).toHaveBeenLastCalledWith(lib.CODING_AGENT_REVIEW_BOTS_CONFIG_KEY, undefined);
    await expect(lib.setReviewBots(["$(curl x)"])).rejects.toBeInstanceOf(lib.CodingAgentError);
  });

  it("re-checks an assistant's write after the owner's write queued before it, against what that write committed (TASK-3448)", async () => {
    const lib = await import("@/lib/coding-agent");
    const saved = new Map<string, unknown>([[lib.CODING_AGENT_REVIEW_ROUNDS_CONFIG_KEY, 2], [lib.CODING_AGENT_REVIEW_ROUNDS_BY_PROJECT_CONFIG_KEY, { shop: 1 }]]);
    configGet.mockImplementation(async (k: string) => saved.get(k));
    // A slow store: without one queue for all three, the re-check reads before the owner's write lands.
    configSet.mockImplementation(async (k: string, v: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (v === undefined) saved.delete(k);
      else saved.set(k, v);
    });
    const outcome = (p: Promise<unknown>) => p.then(() => null, (err: unknown) => err);
    const ownerOff = lib.setReviewRounds(0);
    const removal = outcome(lib.setProjectReviewRounds({ shop: null }, async () => ((await lib.getReviewRounds()) === 0 ? "off is the owner's" : null)));
    const ownerList = lib.setReviewBots(["sourcery-ai"]);
    const reset = outcome(lib.setReviewBots(null, async () => ((await lib.getReviewBots()).includes("sourcery-ai") ? "the list is the owner's" : null)));
    await Promise.all([ownerOff, ownerList]);
    expect(await removal).toMatchObject({ kind: "invalid", message: "off is the owner's" });
    expect(await reset).toMatchObject({ kind: "invalid", message: "the list is the owner's" });
    expect(saved.get(lib.CODING_AGENT_REVIEW_ROUNDS_BY_PROJECT_CONFIG_KEY)).toEqual({ shop: 1 });
    expect(saved.get(lib.CODING_AGENT_REVIEW_BOTS_CONFIG_KEY)).toEqual(["sourcery-ai"]);
  });

  it("re-checks an assistant's acceptance size in the same queue: an owner's lower size is not undone by an older, higher one (TASK-3451)", async () => {
    const lib = await import("@/lib/coding-agent");
    const seam = await import("@/lib/coding-settings-patch");
    const saved = new Map<string, unknown>([[lib.CODING_AGENT_ACCEPTANCE_MIN_FILES_CONFIG_KEY, 5]]);
    configGet.mockImplementation(async (k: string) => saved.get(k));
    // A slow store: without the queue the assistant's write lands after the owner's and wins.
    configSet.mockImplementation(async (k: string, v: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      saved.set(k, v);
    });
    // The assistant's lower size, checked while 5 was stored.
    const checked = await seam.checkCodingSettingsPatch({ acceptanceMinFiles: 4 }, []);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const ownerLower = lib.setAcceptanceMinFiles(2);
    const assistant = seam.applyCodingSettingsPatch(checked.patch, "assistant").then(() => null, (err: unknown) => err);
    await ownerLower;
    expect(await assistant).toMatchObject({ kind: "invalid", message: expect.stringContaining("is the owner's alone") });
    expect(saved.get(lib.CODING_AGENT_ACCEPTANCE_MIN_FILES_CONFIG_KEY)).toBe(2);
  });

  it("puts all of it on the status, and on the reset list", async () => {
    const lib = await import("@/lib/coding-agent");
    store({ [lib.CODING_AGENT_REVIEW_BOTS_CONFIG_KEY]: [], [lib.CODING_AGENT_REVIEW_ROUNDS_BY_PROJECT_CONFIG_KEY]: { shop: 5 } });
    const status = await lib.getCodingAgentStatus();
    expect(status).toMatchObject({
      fixRounds: 2, minFixRounds: 0, maxFixRounds: 6, fixRoundsByProject: { shop: 5 },
      reviewBots: [], defaultReviewBots: ["coderabbitai", "coderabbit"],
    });
    expect(lib.CODING_AGENT_RESET_KEYS).toContain(lib.CODING_AGENT_REVIEW_ROUNDS_BY_PROJECT_CONFIG_KEY);
    expect(lib.CODING_AGENT_RESET_KEYS).toContain(lib.CODING_AGENT_REVIEW_BOTS_CONFIG_KEY);
  });
});

describe("what every run now gets, permanently", () => {
  // The owner removed both switches: full command access and sub-agents are
  // always on. These pin what that means so it cannot drift back silently.

  it("allows every command — no allow-list, no command deny-list", async () => {
    const lib = await import("@/lib/coding-agent");
    const args = lib.buildRunArgs({ resumeSessionId: null });
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Bash(*)");
    for (const rule of lib.BASH_DENYLIST) expect(args.join(" ")).not.toContain(rule);
  });

  it("still ships the credential file rules, because they cost nothing", async () => {
    // They bind Claude Code's own Read/Edit/Write and NOT Bash — an
    // interpreter reads the file either way, measured on the box. Worth
    // keeping, not worth trusting.
    const lib = await import("@/lib/coding-agent");
    const joined = lib.buildRunArgs({ resumeSessionId: null }).join(" ");
    for (const secret of ["config.json", ".mcp-token", ".session-secret"]) {
      expect(joined).toContain(secret);
    }
  });

  it("always offers the Agent tool and the three definitions", async () => {
    const lib = await import("@/lib/coding-agent");
    const args = lib.buildRunArgs({ resumeSessionId: null });
    expect(args[args.indexOf("--tools") + 1].split(",")).toContain("Agent");
    const defs = JSON.parse(args[args.indexOf("--agents") + 1]);
    expect(Object.keys(defs).sort()).toEqual(["claude", "explorer", "general-purpose", "reviewer", "tester", "workflow-subagent"]);
  });

  it("tells a run that builds an app to use the ClawBox app styles, and no other run (TASK-3482)", async () => {
    const lib = await import("@/lib/coding-agent");
    const brief = (args: string[]) => args[args.indexOf("--append-system-prompt") + 1];
    const styled = brief(lib.buildRunArgs({ resumeSessionId: null, appStyles: true }));
    expect(styled).toContain(lib.appStylesBrief());
    expect(styled).toContain("one of the 20 ClawBox app styles");
    expect(styled).toContain("the one the task names");
    expect(styled).toMatch(/http:\/\/127\.0\.0\.1:\d+\/fonts\/app-styles\//);
    expect(styled).toContain("An app that will be hosted outside the box copies the font files it uses (and their OFL.txt)");
    // A read-only run builds nothing, and a run not building an app hears nothing of it.
    expect(brief(lib.buildRunArgs({ resumeSessionId: null, appStyles: true, readOnly: true }))).not.toContain("ClawBox app styles");
    expect(brief(lib.buildRunArgs({ resumeSessionId: null }))).toBe(lib.HEADLESS_BRIEF);
  });

  it("offers and pre-approves the Workflow tool under ultracode, and only there", async () => {
    // Ultracode IS the opt-in to orchestration; listed without the approval
    // the tool answers "Review dynamic workflow before running" to nobody.
    const lib = await import("@/lib/coding-agent");
    const ultra = lib.buildRunArgs({ resumeSessionId: null, effort: "ultracode" });
    expect(ultra[ultra.indexOf("--tools") + 1].split(",")).toContain("Workflow");
    expect(ultra.slice(ultra.indexOf("--allowedTools") + 1, ultra.indexOf("--allowedTools") + 3)).toEqual(["Bash(*)", "Workflow"]);
    expect(ultra[ultra.indexOf("--append-system-prompt") + 1]).toContain(lib.ULTRACODE_BRIEF);
    for (const effort of ["low", "xhigh", "max"] as const) {
      const fixed = lib.buildRunArgs({ resumeSessionId: null, effort });
      expect(fixed[fixed.indexOf("--tools") + 1].split(",")).not.toContain("Workflow");
      expect(fixed).not.toContain("Workflow");
      expect(fixed[fixed.indexOf("--append-system-prompt") + 1]).toBe(lib.HEADLESS_BRIEF);
    }
    expect(lib.toolsFor(true)).not.toContain("Workflow");
    expect(lib.toolsFor(true, "ultracode")).toContain("Workflow");
  });

  it("keeps acceptEdits and the capability drop", async () => {
    const lib = await import("@/lib/coding-agent");
    const args = lib.buildRunArgs({ resumeSessionId: null });
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(lib.CAPABILITY_DROP_ARGS).toContain("--ambient-caps=-all");
  });

  it("drops a run's capabilities with the same arguments as the web server's helper programs", async () => {
    const lib = await import("@/lib/coding-agent");
    const shared = await import("@/lib/capability-drop");
    expect(lib.CAPABILITY_DROP_ARGS).toEqual(shared.CAPABILITY_DROP_ARGS);
    expect(lib.CAPABILITY_DROP_COMMAND).toEqual(shared.CAPABILITY_DROP_COMMAND);
  });
});

describe("working in a folder the owner already has", () => {
  // A real folder inside the home, created here: the resolver checks the
  // folder exists and lives under the ClawBox home, so a fixture that only
  // pretends would prove nothing.
  let base = "";
  let sub = "";
  beforeEach(() => {
    base = fsSync.mkdtempSync(pathMod.join(osMod.homedir(), ".coding-agent-test-"));
    sub = pathMod.join(base, "my-existing-app");
    fsSync.mkdirSync(sub, { recursive: true });
  });
  afterEach(() => fsSync.rmSync(base, { recursive: true, force: true }));

  it("resolves a bare name against the default project folder", async () => {
    // Before this, a folder the owner made could only be reached by typing
    // its whole absolute path, and nothing told the assistant it existed.
    configGet.mockImplementation(async (k: string) =>
      k === "coding_agent_default_directory" ? base : undefined);
    const lib = await import("@/lib/coding-agent");
    const r = await lib.resolveWorkingDirectory({ directory: "my-existing-app" });
    expect(r.directory).toBe(fsSync.realpathSync(sub));
  });

  it("refuses a bare name that tries to climb out", async () => {
    configGet.mockImplementation(async (k: string) =>
      k === "coding_agent_default_directory" ? base : undefined);
    const lib = await import("@/lib/coding-agent");
    for (const bad of ["..", ".", "../secrets", "a/b"]) {
      await expect(lib.resolveWorkingDirectory({ directory: bad })).rejects.toBeInstanceOf(lib.CodingAgentError);
    }
  });

  it("resolves a bare name against ~/Projects when the owner never chose a folder", async () => {
    configGet.mockResolvedValue(undefined);
    const home = fsSync.mkdtempSync(pathMod.join(osMod.tmpdir(), "bare-name-home-"));
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      const lib = await import("@/lib/coding-agent");
      const app = pathMod.join(home, "Projects", "my-app");
      await expect(lib.resolveWorkingDirectory({ directory: "my-app" })).rejects.toThrow(/does not exist/i);
      fsSync.mkdirSync(app, { recursive: true });
      expect((await lib.resolveWorkingDirectory({ directory: "my-app" })).directory).toBe(fsSync.realpathSync(app));
      // The default is where things go, not a new fence: a box that never
      // chose a folder keeps working in any other folder of its home.
      const elsewhere = pathMod.join(home, "elsewhere");
      fsSync.mkdirSync(elsewhere);
      expect((await lib.resolveWorkingDirectory({ directory: elsewhere })).directory).toBe(fsSync.realpathSync(elsewhere));
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      fsSync.rmSync(home, { recursive: true, force: true });
    }
  });

  it("takes only an absolute path for the default folder itself", async () => {
    // A bare name is a folder INSIDE the default; the setting that says where
    // "inside" is cannot be relative to itself. Typed into the Project folder
    // field, "qa" was looked for under the previous default and answered
    // "That folder does not exist" — and a name that did exist there quietly
    // moved the default a level down.
    configGet.mockImplementation(async (k: string) =>
      k === "coding_agent_default_directory" ? base : undefined);
    const lib = await import("@/lib/coding-agent");
    await expect(lib.setDefaultDirectory("my-existing-app")).rejects.toMatchObject({
      kind: "invalid",
      message: expect.stringMatching(/absolute path/i),
    });
    expect(configSet).not.toHaveBeenCalled();
    expect(await lib.setDefaultDirectory(sub)).toBe(fsSync.realpathSync(sub));
  });
});

describe("the commit author the box signs the owner's work as", () => {
  // Both halves are OPTIONAL and independently clearable, and the pair is what
  // saves a project wired to a host's GitHub integration: its deployment
  // check refuses a commit whose author cannot deploy the project, which is
  // what the placeholder address always was.

  it("stores both halves, trimmed, in ONE write", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(await lib.setCodingGitAuthor({ name: "  Ada Lovelace  ", email: " ada@example.com " }))
      .toEqual({ name: "Ada Lovelace", email: "ada@example.com" });
    expect(configSetMany).toHaveBeenCalledTimes(1);
    expect(configSetMany).toHaveBeenCalledWith({
      [lib.CODING_AGENT_GIT_NAME_CONFIG_KEY]: "Ada Lovelace",
      [lib.CODING_AGENT_GIT_EMAIL_CONFIG_KEY]: "ada@example.com",
    });
  });

  it("clears either half with null or a blank field, and leaves an unsupplied one alone", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(await lib.setCodingGitAuthor({ name: null, email: "   " })).toEqual({ name: null, email: null });
    expect(configSetMany).toHaveBeenLastCalledWith({
      [lib.CODING_AGENT_GIT_NAME_CONFIG_KEY]: undefined,
      [lib.CODING_AGENT_GIT_EMAIL_CONFIG_KEY]: undefined,
    });
    // A body about one half must not touch the other: the key it did not
    // mention is absent from the batch, not written as undefined.
    await lib.setCodingGitAuthor({ email: "ada@example.com" });
    expect(configSetMany).toHaveBeenLastCalledWith({
      [lib.CODING_AGENT_GIT_EMAIL_CONFIG_KEY]: "ada@example.com",
    });
  });

  it("validates EVERY supplied half before it writes any of it", async () => {
    // `Name <email>` is a FORMAT: an angle bracket or a line break in either
    // half is a commit header that says something other than what was typed,
    // and an address with no `@` is not one a deployment check can match.
    //
    // The name is checked before the e-mail is written and vice versa: a good
    // name beside a bad address used to store the name and then refuse the
    // request, leaving the owner with half an identity — which the resolver
    // ignores, so the page reported a setting that was not in force.
    const lib = await import("@/lib/coding-agent");
    await expect(lib.setCodingGitAuthor({ name: "Ada <Lovelace>" })).rejects.toBeInstanceOf(lib.CodingAgentError);
    await expect(lib.setCodingGitAuthor({ name: "Ada\nLovelace" })).rejects.toBeInstanceOf(lib.CodingAgentError);
    await expect(lib.setCodingGitAuthor({ email: "ada example.com" })).rejects.toBeInstanceOf(lib.CodingAgentError);
    await expect(lib.setCodingGitAuthor({ name: "Ada Lovelace", email: "nobody" }))
      .rejects.toBeInstanceOf(lib.CodingAgentError);
    expect(configSetMany).not.toHaveBeenCalled();
    expect(configSet).not.toHaveBeenCalled();
  });

  it("round-trips through the status the settings page reads", async () => {
    const lib = await import("@/lib/coding-agent");
    configGetAll.mockResolvedValue({
      [lib.CODING_AGENT_GIT_NAME_CONFIG_KEY]: "Ada Lovelace",
      [lib.CODING_AGENT_GIT_EMAIL_CONFIG_KEY]: "ada@example.com",
    });
    const status = await lib.getCodingAgentStatus();
    expect(status.gitAuthorName).toBe("Ada Lovelace");
    expect(status.gitAuthorEmail).toBe("ada@example.com");
    expect(status.maxGitAuthorChars).toBeGreaterThan(0);
  });

  it("answers null for an unset half, and for a stored value it would refuse", async () => {
    const lib = await import("@/lib/coding-agent");
    configGetAll.mockResolvedValue({});
    let status = await lib.getCodingAgentStatus();
    expect(status.gitAuthorName).toBeNull();
    expect(status.gitAuthorEmail).toBeNull();
    // A value stored before the validation existed must not be shown back as
    // though the device would use it — the resolver refuses exactly the same
    // value, so the page would be reporting a setting that is not in force.
    configGetAll.mockResolvedValue({
      [lib.CODING_AGENT_GIT_NAME_CONFIG_KEY]: "Ada <Lovelace>",
      [lib.CODING_AGENT_GIT_EMAIL_CONFIG_KEY]: "nobody",
    });
    status = await lib.getCodingAgentStatus();
    expect(status.gitAuthorName).toBeNull();
    expect(status.gitAuthorEmail).toBeNull();
  });

  it("is cleared by Start over, because it is a setting and not a credential", async () => {
    const lib = await import("@/lib/coding-agent");
    expect(lib.CODING_AGENT_RESET_KEYS).toContain(lib.CODING_AGENT_GIT_NAME_CONFIG_KEY);
    expect(lib.CODING_AGENT_RESET_KEYS).toContain(lib.CODING_AGENT_GIT_EMAIL_CONFIG_KEY);
  });
});

describe("the knobs SCA C3 took off the settings page", () => {
  // The review rounds, the attempts at a deliverable, the extended history's
  // N and the second media switch are gone from the status (and the route):
  // a run gets the constants the code always fell back to. The config keys
  // still READ — an older box's stored value still applies — stay on the
  // reset list, where Start over puts them back to the default. The attempt
  // budget and the token ceiling (SCA A2) are read by nothing, so their keys
  // are off the list too.
  it("are no longer on the status, which carries one media switch instead", async () => {
    const lib = await import("@/lib/coding-agent");
    const status = await lib.getCodingAgentStatus() as unknown as Record<string, unknown>;
    // The extended history's N itself went with its mode (SCA2 C1); the token ceiling went in SCA A2.
    for (const gone of ["reviewRounds", "minReviewRounds", "maxReviewRounds", "completionAttempts", "minCompletionAttempts", "maxCompletionAttempts", "historyLimits", "historyLimit", "generateImages", "generateAudio", "tokenLimit", "minTokenLimit"]) {
      expect(status[gone], gone).toBeUndefined();
    }
    expect(status.generateMedia).toBe(true);
    expect(status.historyRetention).toBe("standard");
  });

  it("read as one switch that is on only when both keys are", async () => {
    const lib = await import("@/lib/coding-agent");
    configGetAll.mockResolvedValue({ [lib.CODING_AGENT_GEN_IMAGES_CONFIG_KEY]: false });
    expect((await lib.getCodingAgentStatus()).generateMedia).toBe(false);
    configGetAll.mockResolvedValue({ [lib.CODING_AGENT_GEN_AUDIO_CONFIG_KEY]: false });
    expect((await lib.getCodingAgentStatus()).generateMedia).toBe(false);
  });

  it("keep their keys on the reset list, since the code still reads them", async () => {
    const lib = await import("@/lib/coding-agent");
    for (const key of [lib.CODING_AGENT_REVIEW_ROUNDS_CONFIG_KEY, lib.CODING_AGENT_GEN_IMAGES_CONFIG_KEY, lib.CODING_AGENT_GEN_AUDIO_CONFIG_KEY]) {
      expect(lib.CODING_AGENT_RESET_KEYS).toContain(key);
    }
    // Read by nothing since SCA A2 (attempts, token ceiling) and SCA2 C1 (the
    // extended history's N, cleared by the one-time rewrite of a retired mode).
    for (const dead of ["coding_agent_completion_attempts", "coding_agent_token_limit", "coding_agent_history_limit"]) {
      expect(lib.CODING_AGENT_RESET_KEYS).not.toContain(dead);
    }
  });
});

describe("what every run now gets, permanently", () => {
  // The owner removed both switches: full command access and sub-agents are
  // always on. These pin what that means so it cannot drift back silently.

  it("allows every command — no allow-list, no command deny-list", async () => {
    const lib = await import("@/lib/coding-agent");
    const args = lib.buildRunArgs({ resumeSessionId: null });
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Bash(*)");
    for (const rule of lib.BASH_DENYLIST) expect(args.join(" ")).not.toContain(rule);
  });

  it("still ships the credential file rules, because they cost nothing", async () => {
    // They bind Claude Code's own Read/Edit/Write and NOT Bash — an
    // interpreter reads the file either way, measured on the box. Worth
    // keeping, not worth trusting.
    const lib = await import("@/lib/coding-agent");
    const joined = lib.buildRunArgs({ resumeSessionId: null }).join(" ");
    for (const secret of ["config.json", ".mcp-token", ".session-secret"]) {
      expect(joined).toContain(secret);
    }
  });

  it("always offers the Agent tool and the three definitions", async () => {
    const lib = await import("@/lib/coding-agent");
    const args = lib.buildRunArgs({ resumeSessionId: null });
    expect(args[args.indexOf("--tools") + 1].split(",")).toContain("Agent");
    const defs = JSON.parse(args[args.indexOf("--agents") + 1]);
    expect(Object.keys(defs).sort()).toEqual(["claude", "explorer", "general-purpose", "reviewer", "tester", "workflow-subagent"]);
  });

  it("keeps acceptEdits and the capability drop", async () => {
    const lib = await import("@/lib/coding-agent");
    const args = lib.buildRunArgs({ resumeSessionId: null });
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(lib.CAPABILITY_DROP_ARGS).toContain("--ambient-caps=-all");
  });
});

