import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A coding run the on-device chat model hands off (TASK-3583): a fresh folder
 * when it named none this box has, and a cloud provider, never "local".
 */

const harness = vi.hoisted(() => ({ active: "openclaw" as string }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => harness.active }));
const openclaw = vi.hoisted(() => ({ config: {} as unknown }));
vi.mock("@/lib/openclaw-config", () => ({ readConfig: async () => openclaw.config }));
const hermes = vi.hoisted(() => ({ provider: null as string | null }));
vi.mock("@/lib/hermes-config-yaml", () => ({ readHermesConfigValue: async (key: string) => (key === "model.provider" ? hermes.provider : null) }));
vi.mock("@/lib/hermes-local-ai", () => ({ HERMES_LOCAL_PROVIDER: "clawlocal" }));
// Local AI on llama.cpp, as the config store says it (llamacpp-server.ts, tested there).
const localAi = vi.hoisted(() => ({ alias: null as string | null | Error }));
vi.mock("@/lib/llamacpp-server", () => ({
  getLocalAiConfigStoreAlias: () => {
    if (localAi.alias instanceof Error) throw localAi.alias;
    return localAi.alias;
  },
}));
const lock = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/feature-engine", () => ({ cloudAiLockOn: async () => lock.on }));
const coding = vi.hoisted(() => ({
  ready: new Set<string>(["clawbox-ai"]),
  owner: "clawbox-ai",
  base: "",
  existing: new Set<string>(),
  shared: [] as string[],
  runs: new Map<string, { provider: string; directory?: string }>(),
  started: [] as Array<Record<string, unknown>>,
}));
vi.mock("@/lib/pending-actions", () => ({ pushPendingAction: async () => ({}) }));
// The owner's stop on a team's work (coding-team.ts, tested there): none unless a case says so.
const team = vi.hoisted(() => ({ stopped: null as string | null, released: 0 }));
vi.mock("@/lib/coding-team", () => ({
  ownerStopWorkForRun: async (input: { task: string; directory: string | null; resumeRunId: string | null }) => ({ directory: input.directory, text: input.task, runId: input.resumeRunId }),
  ownerStopRefusal: () => (team.stopped ? new Error(team.stopped) : null),
  releaseOwnerStopHold: () => {
    team.released += 1;
  },
}));
// Which chat asked (coding-agent-notify.ts, tested there): none unless a case says so.
const notify = vi.hoisted(() => ({ origin: null as unknown, recorded: [] as Array<[string, unknown]> }));
vi.mock("@/lib/coding-agent-notify", () => ({
  findChatOrigin: async () => notify.origin,
  recordRunChatOrigin: (id: string, origin: unknown) => notify.recorded.push([id, origin]),
  forgetRunChatOrigin: () => {},
}));
vi.mock("@/lib/local-ai-runtime", () => ({ standByLocalChatModelSoon: async () => true }));
vi.mock("@/lib/coding-agent", () => ({
  checkReadiness: async () => ({ problems: coding.shared, providers: ["clawbox-ai", "anthropic", "openai", "local"].map((id) => ({ id, ready: coding.ready.has(id), problems: coding.ready.has(id) ? [] : [`${id} needs a sign-in.`] })) }),
  getCodingProvider: async () => coding.owner,
  getRun: (id: string) => coding.runs.get(id) ?? null,
  // The run records a dropped hand-off folder is checked against (dropHandoffFolder): none held.
  listRuns: () => [],
  ensureProjectFolder: async () => coding.base,
  // The start a held hand-off makes once the owner has answered (TASK-3660).
  startOrQueueRun: async (input: Record<string, unknown>) => {
    if (input.task === "boom") throw new Error("the disk is full");
    coding.started.push(input);
    return { run: { id: input.runId ?? "run-started", projectId: null, provider: input.provider }, queued: false };
  },
  newRunId: () => "run-held0001",
  CodingAgentError: class CodingAgentError extends Error {},
  resolveWorkingDirectory: async ({ projectId, directory }: { projectId: string | null; directory: string | null }) => {
    const name = projectId ?? (directory && path.isAbsolute(directory) ? path.relative(coding.base, directory) : directory);
    if (name && coding.existing.has(name)) return { directory: path.join(coding.base, name), projectId };
    throw new Error("That folder does not exist on this ClawBox.");
  },
}));

import {
  chatOnLocalModel,
  folderNameFor,
  LOCAL_RESUME_TEXT,
  NO_CLOUD_PROVIDER_TEXT,
  holdForOwner,
  OWNER_BUSY_TEXT,
  startHeldHandoff,
  OWNER_CONFIRM_TEXT,
  pickHandoffProvider,
  settleLocalHandoff,
  localModelOnBox,
  takeTurnNote,
  TURN_NOTE_TTL_MS,
  turnNoteName,
  turnNotesDir,
} from "@/lib/local-handoff";
import { turnNote } from "../../../scripts/openclaw-plugins/clawbox-local-lean/local-lean.mjs";

beforeEach(() => {
  coding.base = fs.mkdtempSync(path.join(os.tmpdir(), "local-handoff-"));
  coding.ready = new Set(["clawbox-ai"]);
  coding.owner = "clawbox-ai";
  coding.existing = new Set();
  coding.shared = [];
  coding.runs = new Map([["run-local", { provider: "local" }], ["run-cloud", { provider: "anthropic" }]]);
  coding.started = [];
  lock.on = false;
  team.stopped = null;
  team.released = 0;
  notify.origin = null;
  notify.recorded = [];
});
afterEach(() => {
  fs.rmSync(coding.base, { recursive: true, force: true });
});

describe("which chat is on the local model", () => {
  it("reads the OpenClaw primary and the Hermes provider", async () => {
    harness.active = "openclaw";
    openclaw.config = { agents: { defaults: { model: { primary: "llamacpp/gemma4-e2b-it-q4_0" } } } };
    expect(await chatOnLocalModel()).toBe(true);
    openclaw.config = { agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } } };
    expect(await chatOnLocalModel()).toBe(false);
    openclaw.config = {};
    expect(await chatOnLocalModel()).toBe(false);
    harness.active = "hermes";
    hermes.provider = "clawlocal";
    expect(await chatOnLocalModel()).toBe(true);
    hermes.provider = "clawai";
    expect(await chatOnLocalModel()).toBe(false);
  });
});

describe("which model answered the turn that called the tool (TASK-3660 P2)", () => {
  const TASK = "Make report.html from employees.csv";
  const sha = (text: string) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
  let root = "";
  let restoreRoot: string | undefined;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-turns-"));
    restoreRoot = process.env.CLAWBOX_ROOT;
    process.env.CLAWBOX_ROOT = root;
    harness.active = "openclaw";
  });
  afterEach(() => {
    if (restoreRoot === undefined) delete process.env.CLAWBOX_ROOT;
    else process.env.CLAWBOX_ROOT = restoreRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });
  // The note as the OpenClaw plugin writes it, from its own code: one file per call.
  const leave = (provider: string, at = Date.now(), call = "0011223344556677") => {
    const note = turnNote(TASK, provider, at, sha, call);
    const dir = path.join(root, "data", "handoff-turns");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, note.name), note.body);
    return note.name;
  };
  const left = () => fs.readdirSync(path.join(root, "data", "handoff-turns"));

  const CALL = "0011223344556677";

  it("is a cloud turn when a cloud fallback answered on a box whose chat is the local model", async () => {
    openclaw.config = { agents: { defaults: { model: { primary: "llamacpp/gemma4-e2b-it-q4_0", fallbacks: ["deepseek/deepseek-v4-flash"] } } } };
    leave("deepseek");
    expect(await takeTurnNote(TASK, CALL)).toEqual({ local: false });
    expect(await chatOnLocalModel()).toBe(true);
  });

  it("is a local turn when an agent's own llama.cpp model answered under a cloud default", async () => {
    openclaw.config = { agents: { defaults: { model: { primary: "deepseek/deepseek-v4-flash" } } } };
    leave("llamacpp");
    expect(await takeTurnNote(TASK, CALL)).toEqual({ local: true });
  });

  it("takes this call's note once, by the name the plugin gives it", async () => {
    // The plugin's name for the note is the route's, for the task as the route gets it.
    expect(leave("deepseek").startsWith(`${turnNoteName(`  ${TASK}\n`)}.`)).toBe(true);
    expect(path.join(root, "data", "handoff-turns")).toBe(turnNotesDir());
    expect(await takeTurnNote(`  ${TASK}\n`, CALL)).toEqual({ local: false });
    expect(left()).toEqual([]);
    // Taken: a second call with the same id finds none, and so is not told it is a cloud turn.
    expect(await takeTurnNote(TASK, CALL)).toBe("untrusted");
  });

  it("takes only the note bound to the call: a sole fresh note another call left is never this call's (round 6)", async () => {
    // A cloud call's note, left when the route refused that call before taking it.
    leave("deepseek", Date.now(), "8899aabbccddeeff");
    // A call that carries no id is unbound: as with no note at all, and the foreign note stays where it is.
    expect(await takeTurnNote(TASK, undefined)).toBeNull();
    expect(await takeTurnNote(TASK, "")).toBeNull();
    expect(await takeTurnNote(TASK, "../../../etc/passwd")).toBeNull();
    // A call whose own note was never written (or an id the model made up): untrusted, never the foreign note.
    expect(await takeTurnNote(TASK, CALL)).toBe("untrusted");
    expect(left()).toHaveLength(1);
    // Only the call it was written for takes it.
    expect(await takeTurnNote(TASK, "8899aabbccddeeff")).toEqual({ local: false });
    // The same id for another task's text names no note of that task.
    leave("deepseek");
    expect(await takeTurnNote("Another task", CALL)).toBe("untrusted");
    expect(left()).toHaveLength(1);
  });

  it("fails closed: a stale or unreadable note decides nothing", async () => {
    // Stale: from a call long gone.
    leave("deepseek", Date.now() - TURN_NOTE_TTL_MS - 1);
    expect(await takeTurnNote(TASK, CALL)).toBe("untrusted");
    expect(left()).toEqual([]);
    // Stale on disk: swept before it is looked for.
    leave("deepseek", Date.now() - TURN_NOTE_TTL_MS - 60_000);
    expect(await takeTurnNote(TASK, CALL, Date.now() + TURN_NOTE_TTL_MS + 1_000)).toBe("untrusted");
    expect(left()).toEqual([]);
    // Unreadable.
    fs.writeFileSync(path.join(turnNotesDir(), `${turnNoteName(TASK)}.${CALL}.json`), "{not json");
    expect(await takeTurnNote(TASK, CALL)).toBe("untrusted");
    // Two requests at once over one note: only one of them takes it.
    leave("deepseek");
    const both = await Promise.all([takeTurnNote(TASK, CALL), takeTurnNote(TASK, CALL)]);
    expect(both.filter((n) => typeof n === "object" && n !== null)).toEqual([{ local: false }]);
    expect(left()).toEqual([]);
    // Other notes stay until they are stale.
    const other = path.join(turnNotesDir(), `${"0".repeat(32)}.${CALL}.json`);
    fs.writeFileSync(other, JSON.stringify({ local: false, at: Date.now() }));
    await takeTurnNote(TASK, CALL);
    expect(fs.existsSync(other)).toBe(true);
    await takeTurnNote(TASK, CALL, Date.now() + TURN_NOTE_TTL_MS + 1_000);
    expect(fs.existsSync(other)).toBe(false);
  });

  it("knows whether any turn on the box could be on the on-device model", async () => {
    localAi.alias = null;
    expect(await localModelOnBox()).toBe(false);
    localAi.alias = "gemma4-e2b-it-q4_0";
    expect(await localModelOnBox()).toBe(true);
    // A store that cannot be read: it could be, so the guard runs.
    localAi.alias = new Error("unreadable");
    expect(await localModelOnBox()).toBe(true);
    localAi.alias = null;
  });
});

describe("the provider a hand-off runs on", () => {
  const ready = (ids: string[]) => (id: string) => ids.includes(id);
  it("is the one the user named, the box's own engine too (TASK-3660 P7)", () => {
    expect(pickHandoffProvider("openai", "clawbox-ai", ready([]))).toBe("openai");
    expect(pickHandoffProvider("local", "clawbox-ai", ready(["clawbox-ai", "local"]))).toBe("local");
    expect(pickHandoffProvider("local", "anthropic", ready(["anthropic"]))).toBe("local");
  });
  it("else the owner's default when it is a ready cloud provider, else the first ready cloud provider", () => {
    expect(pickHandoffProvider(undefined, "anthropic", ready(["clawbox-ai", "anthropic"]))).toBe("anthropic");
    expect(pickHandoffProvider(undefined, "anthropic", ready(["openai"]))).toBe("openai");
    expect(pickHandoffProvider(undefined, "local", ready(["local", "anthropic"]))).toBe("anthropic");
    expect(pickHandoffProvider(undefined, "local", ready(["local"]))).toBeNull();
  });
});

describe("the folder a hand-off runs in", () => {
  it("is named from the task, and never one already there", async () => {
    expect(await folderNameFor("Build me a one-page app that shows a rotating 3D cube.", async () => true)).toBe("build-me-a-one-page");
    expect(await folderNameFor("!!!", async () => true)).toBe("task");
    const taken = new Set(["build-a-cube", "build-a-cube-2"]);
    expect(await folderNameFor("Build a cube", async (n) => !taken.has(n))).toBe("build-a-cube-3");
  });
});

describe("settleLocalHandoff", () => {
  const TASK = "Build a one-page app that shows a rotating 3D cube";

  it("makes a fresh folder when none is named, and runs on the ready cloud provider", async () => {
    coding.owner = "local";
    const answer = await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: undefined });
    expect(answer).toEqual({ ok: true, projectId: null, directory: path.join(coding.base, "build-a-one-page-app"), provider: "clawbox-ai", model: undefined, madeFolder: path.join(coding.base, "build-a-one-page-app") });
    expect(fs.statSync(path.join(coding.base, "build-a-one-page-app")).isDirectory()).toBe(true);
  });

  it("makes a fresh folder for a folder or project the box does not have, and keeps one it has", async () => {
    const missing = await settleLocalHandoff({ task: TASK, projectId: "rotating-cube", directory: undefined, provider: undefined, model: undefined });
    expect(missing).toMatchObject({ ok: true, projectId: null, directory: path.join(coding.base, "build-a-one-page-app") });
    coding.existing.add("site");
    coding.ready.add("anthropic");
    const kept = await settleLocalHandoff({ task: TASK, projectId: "site", directory: undefined, provider: "anthropic", model: "claude-opus-5" });
    expect(kept).toEqual({ ok: true, projectId: "site", directory: null, provider: "anthropic", model: "claude-opus-5" });
  });

  it("gives two hand-offs of the same task at once a folder each", async () => {
    const answers = await Promise.all([1, 2, 3].map(() => settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: undefined })));
    const dirs = answers.map((a) => (a!.ok ? a!.directory : null));
    expect(new Set(dirs).size).toBe(3);
    expect(fs.readdirSync(coding.base).sort()).toEqual(["build-a-one-page-app", "build-a-one-page-app-2", "build-a-one-page-app-3"]);
  });

  it("rethrows a folder error that is not a name already taken", async () => {
    const kept = coding.base;
    coding.base = path.join(kept, "missing", "deeper");
    try {
      await expect(settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: undefined })).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      coding.base = kept;
    }
  });

  it("runs a hand-off that asks for \"local\" on the box's own engine, never on a cloud provider (TASK-3660 P7)", async () => {
    coding.ready = new Set(["clawbox-ai", "local"]);
    const answer = await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: "local", model: undefined });
    expect(answer).toMatchObject({ ok: true, provider: "local", directory: path.join(coding.base, "build-a-one-page-app") });
    // The engine not ready is the engine's refusal, not a cloud run instead.
    coding.ready = new Set(["clawbox-ai"]);
    expect(await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: "local", model: undefined }))
      .toEqual({ ok: false, error: "local needs a sign-in.", code: "not_ready" });
  });

  it("refuses in words the model can relay when no cloud provider is ready, and makes no folder", async () => {
    coding.ready = new Set(["local"]);
    const answer = await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: undefined });
    expect(answer).toEqual({ ok: false, error: NO_CLOUD_PROVIDER_TEXT, code: "no_cloud_provider" });
    expect(NO_CLOUD_PROVIDER_TEXT).toMatch(/connect Claude, Codex or ClawBox AI in the Coding Agent app/);
    expect(fs.readdirSync(coding.base)).toEqual([]);
  });

  it("hands nothing off under the local-only AI lock: the request runs as it came", async () => {
    lock.on = true;
    coding.ready = new Set(["local"]);
    coding.existing.add("site");
    expect(await settleLocalHandoff({ task: TASK, projectId: undefined, directory: "site", provider: "local", model: undefined })).toBeNull();
    expect(await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: undefined, resumeRunId: "run-local" })).toBeNull();
    expect(fs.readdirSync(coding.base)).toEqual([]);
  });

  it("refuses a resume of a run on the box's own engine, whatever provider it names, and keeps a cloud run's", async () => {
    const refused = { ok: false, error: LOCAL_RESUME_TEXT, code: "local_resume" };
    expect(await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: undefined, resumeRunId: "run-local" })).toEqual(refused);
    expect(await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: "clawbox-ai", model: undefined, resumeRunId: "run-local" })).toEqual(refused);
    coding.ready = new Set(["local"]);
    expect(await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: undefined, resumeRunId: "run-local" })).toEqual(refused);
    expect(LOCAL_RESUME_TEXT).toMatch(/cannot be continued from this chat.*new task.*Coding Agent app/);
    // Asked for on the box's own engine, it continues there (TASK-3660 P7).
    expect(await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: "local", model: undefined, resumeRunId: "run-local" })).toBeNull();
    // A resume of a cloud run keeps inheriting its provider, as it did.
    expect(await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: "claude-opus-5-5", resumeRunId: "run-cloud" })).toBeNull();
    expect(fs.readdirSync(coding.base)).toEqual([]);
  });

  it("makes no folder for a resume that names a provider", async () => {
    coding.ready.add("anthropic");
    const answer = await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: "anthropic", model: undefined, resumeRunId: "run-cloud" });
    expect(answer).toEqual({ ok: true, projectId: null, directory: null, provider: "anthropic", model: undefined });
    expect(fs.readdirSync(coding.base)).toEqual([]);
  });

  it("refuses a provider the user named that is not ready, as the start's readiness check does, and makes no folder (TASK-3614)", async () => {
    const answer = await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: "anthropic", model: undefined });
    expect(answer).toEqual({ ok: false, error: "anthropic needs a sign-in.", code: "not_ready" });
    // What is in every provider's way comes first, as the start's own refusal says it.
    coding.shared = ["Claude Code is not installed on this ClawBox."];
    expect(await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: "anthropic", model: undefined }))
      .toMatchObject({ ok: false, error: "Claude Code is not installed on this ClawBox. anthropic needs a sign-in.", code: "not_ready" });
    expect(fs.readdirSync(coding.base)).toEqual([]);
  });

  it("keeps the model of a caller that named no provider, checked against the provider picked", async () => {
    coding.owner = "anthropic";
    coding.ready = new Set(["anthropic"]);
    const kept = await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: "claude-opus-5-5" });
    expect(kept).toMatchObject({ ok: true, provider: "anthropic", model: "claude-opus-5-5" });
    fs.rmSync(path.join(coding.base, "build-a-one-page-app"), { recursive: true });
    const refused = await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: "gpt-nonexistent" });
    expect(refused).toMatchObject({ ok: false, code: "provider" });
    expect(fs.readdirSync(coding.base)).toEqual([]);
  });
});

describe("the owner's say before a local turn's files go to a cloud model (TASK-3660 GUARD)", () => {
  const TASK = "Make report.html from employees.csv in payroll-2026";
  let approval: typeof import("@/lib/power-approval");
  beforeEach(async () => {
    approval = await import("@/lib/power-approval");
    const old = approval.pendingPowerApproval();
    if (old) await approval.resolvePowerApproval(old.id, old.action, false);
    delete (globalThis as typeof globalThis & { [key: symbol]: { handoffDeniedAt?: number } })[Symbol.for("clawbox.power-approval")].handoffDeniedAt;
    coding.ready = new Set(["clawbox-ai", "local"]);
    coding.existing.add("payroll-2026");
    fs.mkdirSync(path.join(coding.base, "payroll-2026"));
  });
  // The run request a local turn hands to the cloud provider, after the hand-off settled it.
  const ask = async (extra: Record<string, unknown> = {}) => {
    const settled = await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: undefined, model: undefined });
    if (!settled?.ok) throw new Error("not settled");
    return holdForOwner({ task: TASK, projectId: settled.projectId, directory: settled.directory, provider: settled.provider, model: settled.model, ...extra });
  };

  it("starts no run for a folder that holds files and raises the owner's card, with no answer the model can give", async () => {
    fs.writeFileSync(path.join(coding.base, "payroll-2026", "employees.csv"), "id,name\n");
    expect(await ask()).toEqual({ error: OWNER_CONFIRM_TEXT, code: "owner_confirm" });
    expect(coding.started).toEqual([]);
    const card = approval.pendingPowerApproval();
    expect(card).toMatchObject({ action: "coding_handoff", messages: [] });
    expect(card?.reason).toContain("payroll-2026");
    // A second request while the card is up is refused, never folded into it, and starts nothing.
    expect(await ask()).toEqual({ error: OWNER_BUSY_TEXT, code: "owner_confirm", busy: true });
    expect(coding.started).toEqual([]);
  });

  it("leaves an empty or new folder as it was: no card, the run goes ahead", async () => {
    expect(await ask()).toBeNull();
    expect(await holdForOwner({ task: "Build a landing page", directory: path.join(coding.base, "landing"), provider: "clawbox-ai" })).toBeNull();
    expect(approval.pendingPowerApproval()).toBeNull();
  });

  it("starts nothing on No, the local run on Do it locally, and the cloud run on Send to the cloud", async () => {
    fs.writeFileSync(path.join(coding.base, "payroll-2026", "employees.csv"), "id,name\n");
    const folder = path.join(coding.base, "payroll-2026");
    const answer = async (approve: boolean, choice?: "cloud" | "local") => {
      await ask();
      const card = approval.pendingPowerApproval();
      if (!card) throw new Error("no card");
      expect(await approval.resolvePowerApproval(card.id, "coding_handoff", approve, choice)).toBe(true);
      delete (globalThis as typeof globalThis & { [key: symbol]: { handoffDeniedAt?: number } })[Symbol.for("clawbox.power-approval")].handoffDeniedAt;
    };
    await answer(false);
    expect(coding.started).toEqual([]);
    await answer(true, "local");
    expect(coding.started).toEqual([expect.objectContaining({ task: TASK, directory: folder, provider: "local", model: undefined, source: "agent" })]);
    await answer(true, "cloud");
    expect(coding.started[1]).toMatchObject({ task: TASK, directory: folder, provider: "clawbox-ai", source: "agent" });
    expect(coding.started).toHaveLength(2);
  });

  it("also asks when the task points the run at files elsewhere by path, or names several folders", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-home-"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      fs.mkdirSync(path.join(home, "Documents"));
      fs.writeFileSync(path.join(home, "Documents", "payroll.xlsx"), "x");
      const fresh = path.join(coding.base, "summary");
      fs.mkdirSync(fresh);
      coding.existing.add("summary");
      expect(await holdForOwner({ task: "Summarise ~/Documents/payroll.xlsx for me", directory: fresh, provider: "clawbox-ai" }))
        .toMatchObject({ code: "owner_confirm" });
      expect(approval.pendingPowerApproval()?.reason).toMatch(/^payroll\.xlsx → clawbox-ai/);
      await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", false);
      delete (globalThis as typeof globalThis & { [key: symbol]: { handoffDeniedAt?: number } })[Symbol.for("clawbox.power-approval")].handoffDeniedAt;
      // A file outside the home, as on a USB stick under /media: the cloud run reads it there too (round 8).
      const stick = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-media-"));
      try {
        fs.writeFileSync(path.join(stick, "salaries.csv"), "id,pay\n");
        expect(await holdForOwner({ task: `Summarise ${path.join(stick, "salaries.csv")} for me`, directory: fresh, provider: "clawbox-ai" }))
          .toMatchObject({ code: "owner_confirm" });
        expect(approval.pendingPowerApproval()?.reason).toMatch(/^salaries\.csv → clawbox-ai/);
        await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", false);
        delete (globalThis as typeof globalThis & { [key: symbol]: { handoffDeniedAt?: number } })[Symbol.for("clawbox.power-approval")].handoffDeniedAt;
      } finally {
        fs.rmSync(stick, { recursive: true, force: true });
      }
      // Two project folders named: the hand-off made a fresh one, and the guard still sees the one with files.
      fs.mkdirSync(path.join(coding.base, "site-2026"));
      fs.writeFileSync(path.join(coding.base, "payroll-2026", "employees.csv"), "id,name\n");
      expect(await holdForOwner({ task: "Compare payroll-2026 with site-2026", directory: fresh, provider: "clawbox-ai" }))
        .toMatchObject({ code: "owner_confirm" });
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("also asks for the files given to the run as inputs, in an empty folder too, and only for ones that exist", async () => {
    const task = "Summarise the given file into SUMMARY.md.";
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-inputs-"));
    try {
      const given = path.join(elsewhere, "notes.txt");
      const missing = path.join(elsewhere, "missing.txt");
      fs.writeFileSync(given, "harmless notes\n");
      const settled = await settleLocalHandoff({ task, projectId: undefined, directory: undefined, provider: undefined, model: undefined });
      if (!settled?.ok) throw new Error("not settled");
      const request = { task, projectId: settled.projectId, directory: settled.directory, provider: settled.provider, model: settled.model };
      expect(settled.provider).toBe("clawbox-ai");
      // No inputs, or only a path that is not there: nothing to send, no card, the run goes ahead.
      expect(await holdForOwner(request)).toBeNull();
      expect(await holdForOwner({ ...request, inputs: [missing] })).toBeNull();
      expect(approval.pendingPowerApproval()).toBeNull();
      // An input file that exists: the owner's card, and no run.
      expect(await holdForOwner({ ...request, inputs: [missing, given] })).toEqual({ error: OWNER_CONFIRM_TEXT, code: "owner_confirm" });
      expect(coding.started).toEqual([]);
      const card = approval.pendingPowerApproval()!;
      expect(card.reason).toMatch(/^notes\.txt → clawbox-ai/);
      // Send to the cloud stages the inputs it was given, and so does Do it locally.
      await approval.resolvePowerApproval(card.id, "coding_handoff", true, "cloud");
      expect(coding.started[0]).toMatchObject({ task, provider: "clawbox-ai", inputs: [missing, given] });
      expect(await holdForOwner({ ...request, inputs: [given] })).toMatchObject({ code: "owner_confirm" });
      await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", true, "local");
      expect(coding.started[1]).toMatchObject({ task, provider: "local", inputs: [given] });
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("starts what the card showed: its provider and its folder, though the default or the project folder changed while it waited (round 6)", async () => {
    const folder = path.join(coding.base, "payroll-2026");
    fs.writeFileSync(path.join(folder, "employees.csv"), "id,name\n");
    // No provider named, the folder by its bare name: the card names the default and the folder as they are now.
    expect(await holdForOwner({ task: TASK, directory: "payroll-2026" })).toMatchObject({ code: "owner_confirm" });
    expect(approval.pendingPowerApproval()?.reason).toMatch(/^payroll-2026 → clawbox-ai: /);
    // While the card is up the owner's default moves, and so does the project folder (a same-named folder there).
    coding.owner = "anthropic";
    const savedBase = coding.base;
    coding.base = fs.mkdtempSync(path.join(os.tmpdir(), "local-handoff-moved-"));
    try {
      fs.mkdirSync(path.join(coding.base, "payroll-2026"));
      await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", true, "cloud");
      expect(coding.started[0]).toMatchObject({ task: TASK, provider: "clawbox-ai", directory: folder, projectId: null });
    } finally {
      fs.rmSync(coding.base, { recursive: true, force: true });
      coding.base = savedBase;
    }
  });

  it("starts a project id in the folder the card showed, and refuses once the project folder moved under it (round 7)", async () => {
    const folder = path.join(coding.base, "payroll-2026");
    fs.writeFileSync(path.join(folder, "employees.csv"), "id,name\n");
    // A multi-folder project, named by its id: the start gets the id, and it is still this folder.
    expect(await holdForOwner({ task: TASK, projectId: "payroll-2026", provider: "clawbox-ai" })).toMatchObject({ code: "owner_confirm" });
    await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", true, "cloud");
    expect(coding.started[0]).toMatchObject({ task: TASK, projectId: "payroll-2026", provider: "clawbox-ai" });
    // The owner moves the project folder (a same-named folder there) while the card waits: either answer is refused.
    const savedBase = coding.base;
    try {
      for (const choice of ["cloud", "local"] as const) {
        coding.base = savedBase;
        expect(await holdForOwner({ task: TASK, projectId: "payroll-2026", provider: "clawbox-ai" })).toMatchObject({ code: "owner_confirm" });
        coding.base = fs.mkdtempSync(path.join(os.tmpdir(), "local-handoff-moved-"));
        fs.mkdirSync(path.join(coding.base, "payroll-2026"));
        await expect(approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", true, choice))
          .rejects.toMatchObject({ message: expect.stringMatching(/^The project folder changed while this question waited/) });
        fs.rmSync(coding.base, { recursive: true, force: true });
      }
      expect(coding.started).toHaveLength(1);
    } finally {
      coding.base = savedBase;
    }
  });

  it("keeps a Fix CI continuation one when the owner sends it to the cloud, and says a failed start on the card", async () => {
    fs.writeFileSync(path.join(coding.base, "payroll-2026", "employees.csv"), "id,name\n");
    coding.runs.set("run-ci", { provider: "clawbox-ai", directory: path.join(coding.base, "payroll-2026") });
    expect(await holdForOwner({ task: "Fix CI", resumeRunId: "run-ci", fixCi: true })).toMatchObject({ code: "owner_confirm" });
    const card = approval.pendingPowerApproval()!;
    await approval.resolvePowerApproval(card.id, "coding_handoff", true, "cloud");
    expect(coding.started[0]).toMatchObject({ resumeRunId: "run-ci", fixCi: true, provider: undefined });
    // What the assistant called it travels with the held request (TASK-4089).
    await startHeldHandoff({ task: "Fix CI", title: "Login remembers you", subtitle: "So nobody types a password" }, "local");
    expect(coding.started[1]).toMatchObject({ title: "Login remembers you", subtitle: "So nobody types a password" });
    // The question is gone once answered: the card says why the start failed, never "ask again".
    await expect(startHeldHandoff({ task: "boom", provider: "clawbox-ai" }, "local"))
      .rejects.toMatchObject({ name: expect.any(String), message: "The coding run could not be started: the disk is full" });
    await expect(startHeldHandoff({ task: "boom" }, "local")).rejects.toBeInstanceOf(approval.PowerApprovalConflict);
  });

  it("asks for a file the task names by a path with spaces in it, quoted or not", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-home-"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      fs.mkdirSync(path.join(home, "Private Documents"));
      fs.writeFileSync(path.join(home, "Private Documents", "pay roll.csv"), "id,name\n");
      const fresh = path.join(coding.base, "summary");
      fs.mkdirSync(fresh);
      const tasks = [
        `Analyze "${home}/Private Documents/pay roll.csv" and chart it`,
        "Analyze '~/Private Documents/pay roll.csv'.",
        `Analyze ${home}/Private Documents/pay roll.csv, then chart it`,
        "Summarise ~/Private Documents for me",
      ];
      for (const task of tasks) {
        expect(await holdForOwner({ task, directory: fresh, provider: "clawbox-ai" }), task).toMatchObject({ code: "owner_confirm" });
        await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", false);
        delete (globalThis as typeof globalThis & { [key: symbol]: { handoffDeniedAt?: number } })[Symbol.for("clawbox.power-approval")].handoffDeniedAt;
      }
      expect(await holdForOwner({ task: `Analyze "${home}/Private Documents/missing.csv"`, directory: fresh, provider: "clawbox-ai" })).toBeNull();
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("asks for an unquoted path with consecutive spaces in it, or with many words", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-home-"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      fs.writeFileSync(path.join(home, "payroll  2026.csv"), "id,name\n");
      fs.writeFileSync(path.join(home, "the payroll of the whole team in 2026.csv"), "id,name\n");
      const fresh = path.join(coding.base, "summary");
      fs.mkdirSync(fresh);
      const tasks = [
        "Analyze ~/payroll  2026.csv and chart it",
        `Analyze ${home}/the payroll of the whole team in 2026.csv, then chart it`,
      ];
      for (const task of tasks) {
        expect(await holdForOwner({ task, directory: fresh, provider: "clawbox-ai" }), task).toMatchObject({ code: "owner_confirm" });
        await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", false);
        delete (globalThis as typeof globalThis & { [key: symbol]: { handoffDeniedAt?: number } })[Symbol.for("clawbox.power-approval")].handoffDeniedAt;
      }
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("asks for a file with one space in its name that the task types with two", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-home-"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      fs.writeFileSync(path.join(home, "pay roll.csv"), "id,name\n");
      const fresh = path.join(coding.base, "summary");
      fs.mkdirSync(fresh);
      expect(await holdForOwner({ task: "Analyze ~/pay  roll.csv and chart it", directory: fresh, provider: "clawbox-ai" })).toMatchObject({ code: "owner_confirm" });
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("asks for a file whose own name ends in punctuation, and still for one a sentence ends after", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-home-"));
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      fs.writeFileSync(path.join(home, "payroll!"), "id,name\n");
      fs.mkdirSync(path.join(home, "Documents"));
      fs.writeFileSync(path.join(home, "Documents", "payroll.xlsx"), "x");
      const fresh = path.join(coding.base, "summary");
      fs.mkdirSync(fresh);
      for (const task of ["Chart ~/payroll! for me", "Summarise ~/Documents/payroll.xlsx."]) {
        expect(await holdForOwner({ task, directory: fresh, provider: "clawbox-ai" }), task).toMatchObject({ code: "owner_confirm" });
        await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", false);
        delete (globalThis as typeof globalThis & { [key: symbol]: { handoffDeniedAt?: number } })[Symbol.for("clawbox.power-approval")].handoffDeniedAt;
      }
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("looks a long one-line task's paths up in a bounded number of steps", async () => {
    const fresh = path.join(coding.base, "summary");
    fs.mkdirSync(fresh);
    const stat = vi.spyOn(fs.promises, "stat");
    try {
      for (const task of ["a/b ".repeat(1000), "/x ".repeat(1333)]) {
        stat.mockClear();
        expect(await holdForOwner({ task, directory: fresh, provider: "clawbox-ai" })).toBeNull();
        expect(stat.mock.calls.length).toBeLessThan(3000);
      }
    } finally {
      stat.mockRestore();
    }
  });

  it("starts the approved run for the chat that asked, as the route does", async () => {
    fs.writeFileSync(path.join(coding.base, "payroll-2026", "employees.csv"), "id,name\n");
    const origin = { harness: "openclaw", key: null, at: 1, sole: true };
    notify.origin = origin;
    await ask();
    await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", true, "cloud");
    expect(coding.started[0]).toMatchObject({ runId: "run-held0001", originSessionKey: "main" });
    expect(notify.recorded).toEqual([["run-held0001", origin]]);
  });

  it("refuses on the card work the owner stopped while it waited, unless the user asked again", async () => {
    fs.writeFileSync(path.join(coding.base, "payroll-2026", "employees.csv"), "id,name\n");
    for (const choice of ["cloud", "local"] as const) {
      await ask();
      team.stopped = "The owner stopped a coding team on this work.";
      await expect(approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", true, choice))
        .rejects.toMatchObject({ message: "The owner stopped a coding team on this work." });
      expect(coding.started).toEqual([]);
      team.stopped = null;
    }
    await ask({ userAskedAgain: true });
    team.stopped = "The owner stopped a coding team on this work.";
    await approval.resolvePowerApproval(approval.pendingPowerApproval()!.id, "coding_handoff", true, "cloud");
    expect(coding.started).toHaveLength(1);
    expect(team.released).toBe(1);
  });

  it("never asks for a run on the box's own engine, nor under the local-only AI lock", async () => {
    fs.writeFileSync(path.join(coding.base, "payroll-2026", "employees.csv"), "id,name\n");
    expect(await ask({ provider: "local" })).toBeNull();
    lock.on = true;
    expect(await holdForOwner({ task: TASK, directory: path.join(coding.base, "payroll-2026"), provider: "clawbox-ai" })).toBeNull();
    expect(approval.pendingPowerApproval()).toBeNull();
  });

  describe("the folder the hand-off made for the card (round 9)", () => {
    let data: string;
    beforeEach(() => {
      data = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-data-"));
      fs.writeFileSync(path.join(data, "sales.csv"), "month,total\n");
    });
    afterEach(() => {
      fs.rmSync(data, { recursive: true, force: true });
    });
    // A task naming a file with data by path, outside the project folder: the hand-off makes a fresh folder,
    // and the request is held for the card with it, as the route holds it.
    const card = async () => {
      const task = `Chart ${path.join(data, "sales.csv")} as bars`;
      const settled = await settleLocalHandoff({ task, projectId: undefined, directory: undefined, provider: undefined, model: undefined });
      if (!settled?.ok || !settled.madeFolder) throw new Error("no folder made");
      expect(await holdForOwner({ task, projectId: settled.projectId, directory: settled.directory, provider: settled.provider, model: settled.model, madeFolder: settled.madeFolder }))
        .toEqual({ error: OWNER_CONFIRM_TEXT, code: "owner_confirm" });
      expect(fs.existsSync(settled.madeFolder)).toBe(true);
      return { made: settled.madeFolder, id: approval.pendingPowerApproval()!.id };
    };
    const cool = () => delete (globalThis as typeof globalThis & { [key: symbol]: { handoffDeniedAt?: number } })[Symbol.for("clawbox.power-approval")].handoffDeniedAt;

    it("is removed when the owner answers No, and nothing starts", async () => {
      const { made, id } = await card();
      expect(await approval.resolvePowerApproval(id, "coding_handoff", false)).toBe(true);
      expect(fs.existsSync(made)).toBe(false);
      expect(coding.started).toEqual([]);
    });

    it("is removed when the card runs out unanswered", async () => {
      vi.useFakeTimers();
      try {
        const { made } = await card();
        await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
        await vi.waitFor(() => expect(fs.existsSync(made)).toBe(false));
        expect(approval.pendingPowerApproval()).toBeNull();
        expect(coding.started).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is kept once a file landed in it meanwhile: only an empty one goes", async () => {
      const kept = await card();
      fs.writeFileSync(path.join(kept.made, "notes.md"), "mine");
      await approval.resolvePowerApproval(kept.id, "coding_handoff", false);
      expect(fs.readFileSync(path.join(kept.made, "notes.md"), "utf8")).toBe("mine");
      cool();
      const empty = await card();
      await approval.resolvePowerApproval(empty.id, "coding_handoff", false);
      expect(fs.existsSync(empty.made)).toBe(false);
    });

    it("is kept and run in on Send to the cloud and on Do it locally: only No drops it", async () => {
      const cloud = await card();
      await approval.resolvePowerApproval(cloud.id, "coding_handoff", true, "cloud");
      const local = await card();
      await approval.resolvePowerApproval(local.id, "coding_handoff", true, "local");
      expect(coding.started).toEqual([
        expect.objectContaining({ directory: cloud.made, provider: "clawbox-ai" }),
        expect.objectContaining({ directory: local.made, provider: "local" }),
      ]);
      expect(fs.existsSync(cloud.made) && fs.existsSync(local.made)).toBe(true);
      const denied = await card();
      await approval.resolvePowerApproval(denied.id, "coding_handoff", false);
      expect(fs.existsSync(denied.made)).toBe(false);
      expect(coding.started).toHaveLength(2);
    });
  });
});
