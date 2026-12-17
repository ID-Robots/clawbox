import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const lock = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/feature-engine", () => ({ cloudAiLockOn: async () => lock.on }));
const coding = vi.hoisted(() => ({
  ready: new Set<string>(["clawbox-ai"]),
  owner: "clawbox-ai",
  base: "",
  existing: new Set<string>(),
  shared: [] as string[],
  runs: new Map<string, { provider: string }>(),
}));
vi.mock("@/lib/coding-agent", () => ({
  checkReadiness: async () => ({ problems: coding.shared, providers: ["clawbox-ai", "anthropic", "openai", "local"].map((id) => ({ id, ready: coding.ready.has(id), problems: coding.ready.has(id) ? [] : [`${id} needs a sign-in.`] })) }),
  getCodingProvider: async () => coding.owner,
  getRun: (id: string) => coding.runs.get(id) ?? null,
  ensureProjectFolder: async () => coding.base,
  resolveWorkingDirectory: async ({ projectId, directory }: { projectId: string | null; directory: string | null }) => {
    const name = projectId ?? directory;
    if (name && coding.existing.has(name)) return { directory: path.join(coding.base, name), projectId };
    throw new Error("That folder does not exist on this ClawBox.");
  },
}));

import {
  chatOnLocalModel,
  folderNameFor,
  LOCAL_RESUME_TEXT,
  NO_CLOUD_PROVIDER_TEXT,
  pickHandoffProvider,
  settleLocalHandoff,
} from "@/lib/local-handoff";

beforeEach(() => {
  coding.base = fs.mkdtempSync(path.join(os.tmpdir(), "local-handoff-"));
  coding.ready = new Set(["clawbox-ai"]);
  coding.owner = "clawbox-ai";
  coding.existing = new Set();
  coding.shared = [];
  coding.runs = new Map([["run-local", { provider: "local" }], ["run-cloud", { provider: "anthropic" }]]);
  lock.on = false;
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

describe("the provider a hand-off runs on", () => {
  const ready = (ids: string[]) => (id: string) => ids.includes(id);
  it("is the one the user named, never local", () => {
    expect(pickHandoffProvider("openai", "clawbox-ai", ready([]))).toBe("openai");
    expect(pickHandoffProvider("local", "clawbox-ai", ready(["clawbox-ai", "local"]))).toBe("clawbox-ai");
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
    const dirs = answers.map((a) => (a.ok ? a.directory : null));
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

  it("drops a model that came with no provider the user named", async () => {
    const answer = await settleLocalHandoff({ task: TASK, projectId: undefined, directory: undefined, provider: "local", model: "local-engine" });
    expect(answer).toMatchObject({ ok: true, provider: "clawbox-ai", model: undefined });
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
