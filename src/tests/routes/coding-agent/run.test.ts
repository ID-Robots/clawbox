/**
 * POST /setup-api/coding-agent/run — starting a run.
 *
 * Pins the status vocabulary the MCP layer depends on: 409 (never 403 or 500)
 * while the owner's switch is off or the harness is busy, because
 * mcp/lib/errors.ts maps 409 to CONFLICT / do-not-retry and everything else
 * to "the device needs a restart" or "retry once". Also that the route is
 * gated in-handler (a 401 without a session, no first-boot carve-out), that
 * it answers 202 at once rather than waiting for the run, and that it labels
 * who asked — the owner's cookie or the agent's bearer.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";

const startRun = vi.hoisted(() => vi.fn());
// The route starts through the queue (startOrQueueRun); a start it does not
// queue is the start the cases below script on `startRun`.
const startOrQueueRun = vi.hoisted(() => vi.fn());
// The run records on the box (a refused hand-off keeps a folder a held run names): none unless a case says so.
const listRuns = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-agent", async () => {
  const actual = await vi.importActual<typeof import("@/lib/coding-agent")>("@/lib/coding-agent");
  return { ...actual, startRun, startOrQueueRun, listRuns };
});

// The owner's-stop hold (coding-team.ts ownerStopRefusal, tested there):
// nothing held unless a case says so.
const hold = vi.hoisted(() => ({
  ownerStopWorkForRun: vi.fn(),
  ownerStopRefusal: vi.fn(),
  releaseOwnerStopHold: vi.fn(),
}));
vi.mock("@/lib/coding-team", () => hold);

// Which chat asked (coding-agent-notify.ts, tested there): none unless a case says so.
const chat = vi.hoisted(() => ({ findChatOrigin: vi.fn(), recordRunChatOrigin: vi.fn(), forgetRunChatOrigin: vi.fn() }));
vi.mock("@/lib/coding-agent-notify", async () => ({
  ...(await vi.importActual<typeof import("@/lib/coding-agent-notify")>("@/lib/coding-agent-notify")),
  ...chat,
}));

// The local chat model making room (local-ai-runtime.ts, tested there).
const localAi = vi.hoisted(() => ({ standByLocalChatModelSoon: vi.fn() }));
vi.mock("@/lib/local-ai-runtime", async () => ({
  ...(await vi.importActual<typeof import("@/lib/local-ai-runtime")>("@/lib/local-ai-runtime")),
  ...localAi,
}));

// A hand-off from the local chat model (local-handoff.ts, tested there): not unless a case says so.
const handoff = vi.hoisted(() => ({ chatOnLocalModel: vi.fn(), settleLocalHandoff: vi.fn(), holdForOwner: vi.fn(), takeTurnNote: vi.fn(), localModelOnBox: vi.fn() }));
// The rule a refused hand-off's folder goes by is the real one: it reads the run records mocked above.
vi.mock("@/lib/local-handoff", async () => ({
  dropHandoffFolder: (await vi.importActual<typeof import("@/lib/local-handoff")>("@/lib/local-handoff")).dropHandoffFolder,
  ...handoff,
}));

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";

let POST: (req: Request) => Promise<Response>;
let CodingAgentError: typeof import("@/lib/coding-agent").CodingAgentError;
let ProviderChoiceError: typeof import("@/lib/coding-agent").ProviderChoiceError;
let MAX_TASK_CHARS: number;
let session: SessionFixture;
let restore: () => void;

const RUN = { id: "run-k3x9q2ab", status: "running", directory: "/home/clawbox/clawbox/data/code-projects/site", projectId: "site" };

function req(init: { auth?: "cookie" | "bearer" | "none"; body?: unknown; raw?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const auth = init.auth ?? "cookie";
  if (auth === "cookie") headers.Cookie = session.cookie;
  if (auth === "bearer") headers.Authorization = `Bearer ${MCP_TOKEN}`;
  return new Request("http://localhost/setup-api/coding-agent/run", {
    method: "POST",
    headers,
    body: init.raw ?? JSON.stringify(init.body ?? { task: "Add a dark mode toggle", projectId: "site" }),
  });
}

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  vi.resetModules();
  vi.clearAllMocks();
  startRun.mockResolvedValue(RUN);
  listRuns.mockReturnValue([]);
  hold.ownerStopWorkForRun.mockImplementation(async (input: { task: string; resumeRunId: string | null }) => ({ directory: "/home/clawbox/clawbox/data/code-projects/site", text: input.task, runId: input.resumeRunId }));
  hold.ownerStopRefusal.mockReturnValue(null);
  chat.findChatOrigin.mockResolvedValue(null);
  localAi.standByLocalChatModelSoon.mockResolvedValue(true);
  handoff.chatOnLocalModel.mockResolvedValue(false);
  handoff.holdForOwner.mockResolvedValue(null);
  handoff.takeTurnNote.mockResolvedValue(null);
  handoff.localModelOnBox.mockResolvedValue(false);
  startOrQueueRun.mockImplementation(async (input: unknown) => ({ run: await startRun(input), queued: false }));
  const lib = await import("@/lib/coding-agent");
  CodingAgentError = lib.CodingAgentError;
  ProviderChoiceError = lib.ProviderChoiceError;
  MAX_TASK_CHARS = lib.MAX_TASK_CHARS;
  const route = await import("@/app/setup-api/coding-agent/run/route");
  POST = route.POST;
});

afterEach(() => {
  session.cleanup();
  restore();
});

describe("the gate", () => {
  it("is 401 without a session, and starts nothing", async () => {
    const res = await POST(req({ auth: "none" }));
    expect(res.status).toBe(401);
    expect(startRun).not.toHaveBeenCalled();
  });

  it("is 401 during the first-boot window too — there is no bootstrap carve-out", async () => {
    session.cleanup();
    session = installSessionFixture({ passwordConfigured: false });
    const res = await POST(req({ auth: "none" }));
    expect(res.status).toBe(401);
  });

  it("accepts the agent's bearer and labels the run as the agent's", async () => {
    const res = await POST(req({ auth: "bearer" }));
    expect(res.status).toBe(202);
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ source: "agent", projectId: "site" }));
  });

  it("hands on the title and subtitle that were sent, and never refuses a run over them (TASK-4089)", async () => {
    await POST(req({ auth: "bearer", body: { task: "TASK-12: login", projectId: "site", title: "Login remembers you", subtitle: "So nobody types a password" } }));
    expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Login remembers you", subtitle: "So nobody types a password" }));
    expect((await POST(req({ auth: "bearer", body: { task: "TASK-12: login", projectId: "site", title: { a: 1 } } }))).status).toBe(202);
  });

  it("labels a run started from the owner's browser as the owner's", async () => {
    const res = await POST(req({ auth: "cookie" }));
    expect(res.status).toBe(202);
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ source: "owner" }));
  });
});

describe("the memory the local chat model holds (TASK-3583)", () => {
  it("has the local model stand by soon once a cloud run has started", async () => {
    startRun.mockResolvedValue({ ...RUN, provider: "anthropic" });
    expect((await POST(req({ auth: "bearer" }))).status).toBe(202);
    expect(localAi.standByLocalChatModelSoon).toHaveBeenCalledTimes(1);
    expect(localAi.standByLocalChatModelSoon).toHaveBeenCalledWith();
  });

  it("does it for a queued cloud run too, which starts within minutes", async () => {
    startOrQueueRun.mockResolvedValueOnce({ run: { ...RUN, provider: "clawbox-ai", status: "queued" }, queued: true });
    expect((await POST(req({ auth: "bearer" }))).status).toBe(202);
    expect(localAi.standByLocalChatModelSoon).toHaveBeenCalledTimes(1);
  });

  it("leaves it for a run on the box's own engine and a refused one", async () => {
    startRun.mockResolvedValue({ ...RUN, provider: "local" });
    expect((await POST(req({ auth: "bearer" }))).status).toBe(202);
    startRun.mockRejectedValueOnce(new CodingAgentError("not_ready", "Connect an account first."));
    expect((await POST(req({ auth: "bearer" }))).status).not.toBe(202);
    expect(localAi.standByLocalChatModelSoon).not.toHaveBeenCalled();
  });

  it("starts the run all the same when the stand-by fails", async () => {
    startRun.mockResolvedValue({ ...RUN, provider: "openai" });
    localAi.standByLocalChatModelSoon.mockRejectedValueOnce(new Error("probe failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await POST(req({ auth: "bearer" }))).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not stand the local model by"), "probe failed");
    warn.mockRestore();
  });
});

describe("a hand-off from the local chat model (TASK-3583)", () => {
  it("asks the turn's own model by its task, and the box's chat model only without its note (TASK-3660 P2)", async () => {
    await POST(req({ auth: "bearer", body: { task: "Build a cube" } }));
    expect(handoff.takeTurnNote).toHaveBeenCalledWith("Build a cube", undefined);
    expect(handoff.chatOnLocalModel).toHaveBeenCalledWith();
    // By the note id the runtime set in the call.
    await POST(req({ auth: "bearer", body: { task: "Build a cube", turnNote: "0011223344556677" } }));
    expect(handoff.takeTurnNote).toHaveBeenLastCalledWith("Build a cube", "0011223344556677");
    handoff.chatOnLocalModel.mockClear();
    handoff.takeTurnNote.mockResolvedValueOnce({ local: true });
    handoff.settleLocalHandoff.mockResolvedValue(null);
    await POST(req({ auth: "bearer", body: { task: "Build a cube" } }));
    expect(handoff.chatOnLocalModel).not.toHaveBeenCalled();
    expect(handoff.settleLocalHandoff).toHaveBeenCalledTimes(1);
  });

  describe("the turn note fails closed (TASK-3660 P2)", () => {
    const TASK = "Make report.html in payroll-2026";
    const CARD = { error: "Nothing has started: the owner is asked on the ClawBox desktop first.", code: "owner_confirm" };
    let root: string;
    let restoreRoot: () => void;
    // The note a runtime leaves for one call, named and written as the plugins do.
    const plant = async (local: boolean, at: number, call: string) => {
      const { turnNotesDir, turnNoteName } = await vi.importActual<typeof import("@/lib/local-handoff")>("@/lib/local-handoff");
      fs.mkdirSync(turnNotesDir(), { recursive: true });
      fs.writeFileSync(path.join(turnNotesDir(), `${turnNoteName(TASK)}.${call}.json`), JSON.stringify({ local, at }));
    };
    beforeEach(async () => {
      restoreRoot = saveEnv("CLAWBOX_ROOT");
      root = fs.mkdtempSync(path.join(os.tmpdir(), "run-turn-notes-"));
      process.env.CLAWBOX_ROOT = root;
      // The real reader, over real files: only the guard's answer is scripted.
      const { takeTurnNote } = await vi.importActual<typeof import("@/lib/local-handoff")>("@/lib/local-handoff");
      handoff.takeTurnNote.mockImplementation(takeTurnNote);
      handoff.holdForOwner.mockResolvedValue(CARD);
      // A box with the on-device model, where any turn could be a local one.
      handoff.localModelOnBox.mockResolvedValue(true);
    });
    afterEach(() => {
      restoreRoot();
      fs.rmSync(root, { recursive: true, force: true });
    });

    it("raises the owner's card over a stale local:false note, even on a box whose chat is a cloud model", async () => {
      handoff.localModelOnBox.mockResolvedValue(false);
      await plant(false, Date.now() - 30 * 60_000, "a1b2c3d4e5f60718");
      const res = await POST(req({ auth: "bearer", body: { task: TASK, turnNote: "a1b2c3d4e5f60718" } }));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ kind: "owner_confirm" });
      expect(handoff.holdForOwner).toHaveBeenCalledWith(expect.objectContaining({ task: TASK }));
      expect(startRun).not.toHaveBeenCalled();
    });

    it("raises it over a sole fresh local:false note another call of the same task left (round 6)", async () => {
      // A cloud call's note, left when the route refused that call before taking it: the only note there is.
      await plant(false, Date.now(), "8899aabbccddeeff");
      // A call that carries no note id of its own (a local call whose note was lost).
      expect((await POST(req({ auth: "bearer", body: { task: TASK } }))).status).toBe(409);
      // One whose id names no note — never the other call's — even on a box whose chat is a cloud model.
      handoff.localModelOnBox.mockResolvedValue(false);
      expect((await POST(req({ auth: "bearer", body: { task: TASK, turnNote: "0011223344556677" } }))).status).toBe(409);
      expect(handoff.holdForOwner).toHaveBeenCalledTimes(2);
      expect(fs.readdirSync(path.join(root, "data", "handoff-turns"))).toHaveLength(1);
      expect(startRun).not.toHaveBeenCalled();
    });

    it("raises it with no note at all on a box with the on-device model, or with one that cannot be read", async () => {
      expect((await POST(req({ auth: "bearer", body: { task: TASK } }))).status).toBe(409);
      // No note on a box without it: no turn there can be a local one (a caller that is no chat runtime).
      handoff.localModelOnBox.mockResolvedValue(false);
      expect((await POST(req({ auth: "bearer", body: { task: TASK } }))).status).toBe(202);
      await plant(false, Date.now(), "0011223344556677");
      const { turnNotesDir, turnNoteName } = await vi.importActual<typeof import("@/lib/local-handoff")>("@/lib/local-handoff");
      fs.writeFileSync(path.join(turnNotesDir(), `${turnNoteName(TASK)}.ffeeddccbbaa9988.json`), "{not json");
      expect((await POST(req({ auth: "bearer", body: { task: TASK, turnNote: "ffeeddccbbaa9988" } }))).status).toBe(409);
      expect(handoff.holdForOwner).toHaveBeenCalledTimes(2);
    });

    it("honours this call's own fresh cloud note once: no card, the run starts, and the note is gone", async () => {
      await plant(false, Date.now(), "0011223344556677");
      expect((await POST(req({ auth: "bearer", body: { task: TASK, turnNote: "0011223344556677" } }))).status).toBe(202);
      expect(handoff.holdForOwner).not.toHaveBeenCalled();
      expect(startRun).toHaveBeenCalledTimes(1);
      // Taken: the next call with that id has no note, and is asked about.
      expect((await POST(req({ auth: "bearer", body: { task: TASK, turnNote: "0011223344556677" } }))).status).toBe(409);
    });
  });

  it("starts no run when the owner must be asked first, and says so (TASK-3660 GUARD)", async () => {
    handoff.chatOnLocalModel.mockResolvedValue(true);
    handoff.settleLocalHandoff.mockResolvedValue({ ok: true, projectId: null, directory: "/home/clawbox/Projects/payroll-2026", provider: "clawbox-ai", model: undefined });
    handoff.holdForOwner.mockResolvedValue({ error: "Nothing has started: the owner is asked on the ClawBox desktop first.", code: "owner_confirm" });
    const res = await POST(req({ auth: "bearer", body: { task: "Make report.html in payroll-2026", effort: "high" } }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ kind: "owner_confirm", code: "owner_confirm", error: expect.stringContaining("Nothing has started") });
    expect(handoff.holdForOwner).toHaveBeenCalledWith(expect.objectContaining({ task: "Make report.html in payroll-2026", directory: "/home/clawbox/Projects/payroll-2026", provider: "clawbox-ai", effort: "high" }));
    expect(startRun).not.toHaveBeenCalled();
    // Work the owner stopped is refused as it was, never turned into a card.
    handoff.holdForOwner.mockClear();
    hold.ownerStopRefusal.mockReturnValueOnce({ message: "The owner stopped coding team team-k3x9q2ab on this work.", kind: "busy", code: "owner_stopped" });
    expect(await (await POST(req({ auth: "bearer", body: { task: "Make report.html in payroll-2026" } }))).json()).toMatchObject({ code: "owner_stopped" });
    expect(handoff.holdForOwner).not.toHaveBeenCalled();
    // A folder the owner need not be asked about: the run goes ahead as before.
    handoff.holdForOwner.mockResolvedValue(null);
    expect((await POST(req({ auth: "bearer", body: { task: "Build a landing page" } }))).status).toBe(202);
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it("runs where and on what the hand-off settles", async () => {
    handoff.chatOnLocalModel.mockResolvedValue(true);
    handoff.settleLocalHandoff.mockResolvedValue({ ok: true, projectId: null, directory: "/home/clawbox/Projects/build-a-cube", provider: "clawbox-ai", model: undefined });
    const res = await POST(req({ auth: "bearer", body: { task: "Build a cube", provider: "local" } }));
    expect(res.status).toBe(202);
    expect(handoff.settleLocalHandoff).toHaveBeenCalledWith({ task: "Build a cube", projectId: undefined, directory: undefined, provider: "local", model: undefined });
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ directory: "/home/clawbox/Projects/build-a-cube", projectId: null, provider: "clawbox-ai" }));
  });

  it("refuses in the hand-off's words and starts nothing", async () => {
    handoff.chatOnLocalModel.mockResolvedValue(true);
    handoff.settleLocalHandoff.mockResolvedValue({ ok: false, error: "connect Claude, Codex or ClawBox AI in the Coding Agent app", code: "no_cloud_provider" });
    const res = await POST(req({ auth: "bearer", body: { task: "Build a cube" } }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "no_cloud_provider", error: expect.stringContaining("Coding Agent app") });
    expect(startRun).not.toHaveBeenCalled();
  });

  it("refuses a provider the box does not have before the hand-off, and keeps the fallback for none", async () => {
    handoff.chatOnLocalModel.mockResolvedValue(true);
    const res = await POST(req({ auth: "bearer", body: { task: "Build a cube", provider: "bogus" } }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ kind: "invalid", code: "provider", error: expect.stringContaining("Unknown provider") });
    expect(handoff.settleLocalHandoff).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
    handoff.settleLocalHandoff.mockResolvedValue({ ok: true, projectId: null, directory: "/home/clawbox/Projects/build-a-cube", provider: "clawbox-ai", model: undefined });
    expect((await POST(req({ auth: "bearer", body: { task: "Build a cube", provider: "" } }))).status).toBe(202);
    expect(handoff.settleLocalHandoff).toHaveBeenCalledTimes(1);
  });

  it("runs a request the hand-off leaves as it came (null) exactly as asked", async () => {
    handoff.chatOnLocalModel.mockResolvedValue(true);
    handoff.settleLocalHandoff.mockResolvedValue(null);
    expect((await POST(req({ auth: "bearer", body: { task: "Make it spin faster", resumeRunId: "run-1", model: "some-model" } }))).status).toBe(202);
    expect(handoff.settleLocalHandoff).toHaveBeenLastCalledWith(expect.objectContaining({ resumeRunId: "run-1", provider: undefined, model: "some-model" }));
    expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({ resumeRunId: "run-1", provider: undefined, model: "some-model" }));
    // Under the local-only AI lock: an explicit local run in a folder the box has reaches the local runner.
    expect((await POST(req({ auth: "bearer", body: { task: "Build a cube", provider: "local", directory: "site" } }))).status).toBe(202);
    expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "local", directory: "site" }));
  });

  describe("the folder it made (TASK-3614)", () => {
    let base: string;
    let made: string;
    const ask = () => POST(req({ auth: "bearer", body: { task: "Build a cube" } }));
    beforeEach(() => {
      base = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-folder-"));
      made = path.join(base, "build-a-cube");
      fs.mkdirSync(made);
      handoff.chatOnLocalModel.mockResolvedValue(true);
      handoff.settleLocalHandoff.mockResolvedValue({ ok: true, projectId: null, directory: made, provider: "clawbox-ai", model: undefined, madeFolder: made });
    });
    afterEach(() => {
      fs.rmSync(base, { recursive: true, force: true });
    });

    it("is removed while empty when the run is refused", async () => {
      startRun.mockRejectedValueOnce(new CodingAgentError("disabled", "The coding agent is switched off."));
      expect((await ask()).status).toBe(409);
      expect(fs.existsSync(made)).toBe(false);
    });

    it("is removed when another card refuses the request, and kept for the card that holds it (TASK-3660)", async () => {
      handoff.holdForOwner.mockResolvedValueOnce({ error: "Nothing has started: the owner is already being asked.", code: "owner_confirm", busy: true });
      expect((await ask()).status).toBe(409);
      expect(fs.existsSync(made)).toBe(false);
      fs.mkdirSync(made);
      handoff.holdForOwner.mockResolvedValueOnce({ error: "Nothing has started: the owner is asked first.", code: "owner_confirm" });
      expect((await ask()).status).toBe(409);
      expect(fs.existsSync(made)).toBe(true);
      // The card remembers it, to drop it on No or expiry (round 9).
      expect(handoff.holdForOwner).toHaveBeenLastCalledWith(expect.objectContaining({ directory: made, madeFolder: made }));
      // Not asked at all: refused, and the folder goes too.
      handoff.holdForOwner.mockRejectedValueOnce(new Error("no desktop"));
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await ask()).status).toBe(500);
      logged.mockRestore();
      expect(fs.existsSync(made)).toBe(false);
      expect(startRun).not.toHaveBeenCalled();
    });

    it("is removed when the owner's stop holds the run", async () => {
      hold.ownerStopRefusal.mockReturnValueOnce({ message: "The owner stopped a coding team on this work.", kind: "busy", code: "owner_stopped" });
      expect(await (await ask()).json()).toMatchObject({ code: "owner_stopped" });
      expect(startRun).not.toHaveBeenCalled();
      expect(fs.existsSync(made)).toBe(false);
    });

    it("is kept once something is in it", async () => {
      fs.writeFileSync(path.join(made, "index.html"), "<p>hi</p>");
      startRun.mockRejectedValueOnce(new CodingAgentError("disabled", "The coding agent is switched off."));
      expect((await ask()).status).toBe(409);
      expect(fs.existsSync(path.join(made, "index.html"))).toBe(true);
    });

    it("is kept for a run that was admitted, started or queued", async () => {
      expect((await ask()).status).toBe(202);
      startOrQueueRun.mockResolvedValueOnce({ run: { ...RUN, status: "queued", directory: made }, queued: true });
      expect(await (await ask()).json()).toMatchObject({ queued: true });
      expect(fs.existsSync(made)).toBe(true);
    });

    it("is kept when a run another request queued names it", async () => {
      listRuns.mockReturnValue([{ ...RUN, id: "run-q2x7p4ab", status: "queued", directory: made }]);
      startRun.mockRejectedValueOnce(new CodingAgentError("invalid", "That experience block is malformed."));
      expect((await ask()).status).toBe(400);
      expect(fs.existsSync(made)).toBe(true);
    });
  });

  it("answers a named account that is not ready as the start's readiness check does: 409 not_ready (TASK-3614)", async () => {
    handoff.chatOnLocalModel.mockResolvedValue(true);
    handoff.settleLocalHandoff.mockResolvedValue({ ok: false, error: "Your Anthropic account is not connected.", code: "not_ready" });
    const res = await POST(req({ auth: "bearer", body: { task: "Build a cube", provider: "anthropic" } }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({ error: "Your Anthropic account is not connected.", kind: "not_ready" });
    expect(startRun).not.toHaveBeenCalled();
  });

  it("answers a hand-off that fails on the disk with a JSON 500, before any run", async () => {
    handoff.chatOnLocalModel.mockResolvedValue(true);
    handoff.settleLocalHandoff.mockRejectedValueOnce(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await POST(req({ auth: "bearer", body: { task: "Build a cube" } }));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("EACCES") });
    expect(startRun).not.toHaveBeenCalled();
    expect(logged).toHaveBeenLastCalledWith("[coding-agent/run] hand-off failed:", "EACCES");
    // A code that is not one of the known ones is never written to the log as it came.
    handoff.settleLocalHandoff.mockRejectedValueOnce(Object.assign(new Error("odd"), { code: "EACCES\n[coding-agent/run] forged line" }));
    expect((await POST(req({ auth: "bearer", body: { task: "Build a cube" } }))).status).toBe(500);
    expect(logged).toHaveBeenLastCalledWith("[coding-agent/run] hand-off failed:", "error");
    logged.mockRestore();
  });

  it("asks the hand-off about a resume naming no provider, and runs it on the provider it settles", async () => {
    handoff.chatOnLocalModel.mockResolvedValue(true);
    handoff.settleLocalHandoff.mockResolvedValue({ ok: true, projectId: null, directory: null, provider: "clawbox-ai", model: undefined });
    expect((await POST(req({ auth: "bearer", body: { task: "Make it spin faster", resumeRunId: "run-1" } }))).status).toBe(202);
    expect(handoff.settleLocalHandoff).toHaveBeenCalledWith(expect.objectContaining({ resumeRunId: "run-1", provider: undefined }));
    expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({ resumeRunId: "run-1", provider: "clawbox-ai", directory: null, projectId: null }));
  });

  it("leaves a cloud model's call and the owner's own click as they were", async () => {
    expect((await POST(req({ auth: "bearer", body: { task: "Fix it" } }))).status).toBe(202);
    handoff.chatOnLocalModel.mockResolvedValue(true);
    expect((await POST(req({ auth: "cookie", body: { task: "Fix it", projectId: "site" } }))).status).toBe(202);
    expect(handoff.settleLocalHandoff).not.toHaveBeenCalled();
  });
});

describe("the chat that asked (TASK-2132)", () => {
  const ORIGIN = { harness: "openclaw", key: "agent:main:clawbox-abc123def456", at: 1 };

  it("records the agent's run under the id it is started with, before the start", async () => {
    chat.findChatOrigin.mockResolvedValue(ORIGIN);
    startRun.mockImplementation(async (input: { runId: string }) => {
      // A run that fails at once ends inside the start: its chat must already be known.
      expect(chat.recordRunChatOrigin).toHaveBeenCalledWith(input.runId, ORIGIN);
      return { ...RUN, id: input.runId };
    });
    const res = await POST(req({ auth: "bearer" }));
    expect(res.status).toBe(202);
    expect(chat.recordRunChatOrigin).toHaveBeenCalledTimes(1);
  });

  it("hands the start the chat that asked, for its record (TASK-3059): the tab's key, `main` for the main conversation, none for no chat", async () => {
    chat.findChatOrigin.mockResolvedValueOnce({ ...ORIGIN, sole: true });
    await POST(req({ auth: "bearer" }));
    expect(startOrQueueRun).toHaveBeenLastCalledWith(expect.objectContaining({ originSessionKey: ORIGIN.key }));
    chat.findChatOrigin.mockResolvedValueOnce({ ...ORIGIN, key: null, sole: true });
    await POST(req({ auth: "bearer" }));
    expect(startOrQueueRun).toHaveBeenLastCalledWith(expect.objectContaining({ originSessionKey: "main" }));
    await POST(req({ auth: "cookie", body: { task: "Add a dark mode toggle", projectId: "site", originSessionKey: "main" } }));
    expect(startOrQueueRun).toHaveBeenLastCalledWith(expect.objectContaining({ originSessionKey: null }));
  });

  it("leaves the run to the Coding Agent app when the box only guessed the chat — several busy, or none it could see (TASK-3060)", async () => {
    chat.findChatOrigin.mockResolvedValueOnce(ORIGIN);
    await POST(req({ auth: "bearer" }));
    expect(startOrQueueRun).toHaveBeenLastCalledWith(expect.objectContaining({ originSessionKey: null }));
    // The finish notice still goes to the guessed chat, as before.
    expect(chat.recordRunChatOrigin).toHaveBeenCalledWith(expect.any(String), ORIGIN);
  });

  it("tells no chat when several owner chats were busy: the finish notice never goes to one picked by recency (TASK-3660)", async () => {
    chat.findChatOrigin.mockResolvedValueOnce({ ...ORIGIN, sole: false });
    const res = await POST(req({ auth: "bearer" }));
    expect(res.status).toBe(202);
    expect(startOrQueueRun).toHaveBeenLastCalledWith(expect.objectContaining({ originSessionKey: null }));
    expect(chat.recordRunChatOrigin).not.toHaveBeenCalled();
  });

  it("asks nothing for the owner's own start, and records nothing when no chat asked", async () => {
    await POST(req({ auth: "cookie" }));
    expect(chat.findChatOrigin).not.toHaveBeenCalled();
    await POST(req({ auth: "bearer" }));
    expect(chat.findChatOrigin).toHaveBeenCalledTimes(1);
    expect(chat.recordRunChatOrigin).not.toHaveBeenCalled();
    expect(chat.forgetRunChatOrigin).not.toHaveBeenCalled();
  });

  it("forgets the record of a start the route refused — the refusal was the tool's answer", async () => {
    chat.findChatOrigin.mockResolvedValue(ORIGIN);
    startRun.mockRejectedValue(new CodingAgentError("invalid", "That folder does not exist."));
    const res = await POST(req({ auth: "bearer" }));
    expect(res.status).toBe(400);
    const [runId] = chat.recordRunChatOrigin.mock.calls[0];
    expect(chat.forgetRunChatOrigin).toHaveBeenCalledWith(runId);
  });
});

describe("a team the owner stopped", () => {
  it("refuses the agent's run on its work 409 owner_stopped, before any start is announced", async () => {
    const { OwnerStoppedTeamError } = await import("@/lib/coding-agent");
    hold.ownerStopRefusal.mockReturnValueOnce(new OwnerStoppedTeamError("team-stop0001", "The owner stopped coding team team-stop0001 on this work."));
    const res = await POST(req({ auth: "bearer", body: { task: "Finish it", projectId: "site", resumeRunId: "run-aaaaaaaa" } }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "The owner stopped coding team team-stop0001 on this work.", kind: "busy", code: "owner_stopped" });
    expect(hold.ownerStopWorkForRun).toHaveBeenCalledWith({ task: "Finish it", projectId: "site", directory: null, resumeRunId: "run-aaaaaaaa" });
    expect(hold.ownerStopRefusal).toHaveBeenCalledWith({ directory: "/home/clawbox/clawbox/data/code-projects/site", text: "Finish it", runId: "run-aaaaaaaa" });
    expect(startOrQueueRun).not.toHaveBeenCalled();
    expect(hold.releaseOwnerStopHold).not.toHaveBeenCalled();
  });

  it("never holds the owner's run; the agent's run once the user asked again starts, and lifts the hold", async () => {
    expect((await POST(req({ auth: "cookie" }))).status).toBe(202);
    expect(hold.ownerStopWorkForRun).not.toHaveBeenCalled();
    expect((await POST(req({ auth: "bearer", body: { task: "Finish it", projectId: "site", userAskedAgain: true } }))).status).toBe(202);
    expect(hold.ownerStopRefusal).not.toHaveBeenCalled();
    expect(hold.releaseOwnerStopHold).toHaveBeenCalledWith({ directory: "/home/clawbox/clawbox/data/code-projects/site", text: "Finish it", runId: null });
  });

  it("lifts no hold for a start that failed", async () => {
    startRun.mockRejectedValueOnce(new CodingAgentError("busy", "A coding run is already in progress."));
    expect((await POST(req({ auth: "bearer", body: { task: "Finish it", projectId: "site", userAskedAgain: true } }))).status).toBe(409);
    expect(hold.releaseOwnerStopHold).not.toHaveBeenCalled();
  });
});

describe("the answer", () => {
  it("is 202 with the run record, at once", async () => {
    const res = await POST(req());
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ started: true, queued: false, run: RUN });
  });

  it("passes the folder and resume id through untouched", async () => {
    await POST(req({ body: { task: "t", directory: "/home/clawbox/projects/x", resumeRunId: "run-aaaaaaaa" } }));
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({
      task: "t", directory: "/home/clawbox/projects/x", resumeRunId: "run-aaaaaaaa", projectId: null,
    }));
  });
});

describe("refusals the agent must be able to tell apart", () => {
  it("answers 409 with the kind while the switch is off", async () => {
    startRun.mockRejectedValue(new CodingAgentError("disabled", "switched off"));
    const res = await POST(req());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "switched off", kind: "disabled" });
  });

  it("answers 409 when the harness is not ready or busy", async () => {
    startRun.mockRejectedValueOnce(new CodingAgentError("not_ready", "no token"));
    expect((await POST(req())).status).toBe(409);
    startRun.mockRejectedValueOnce(new CodingAgentError("busy", "one already"));
    const res = await POST(req());
    expect(res.status).toBe(409);
    expect((await res.json()).kind).toBe("busy");
  });

  it("answers 404 for a missing project and 400 for a bad folder", async () => {
    startRun.mockRejectedValueOnce(new CodingAgentError("not_found", "no project"));
    expect((await POST(req())).status).toBe(404);
    startRun.mockRejectedValueOnce(new CodingAgentError("invalid", "outside home"));
    expect((await POST(req())).status).toBe(400);
  });

  it("rejects an empty task and an oversized one before touching the runner", async () => {
    expect((await POST(req({ body: { task: "   ", projectId: "site" } }))).status).toBe(400);
    expect((await POST(req({ body: { task: "x".repeat(MAX_TASK_CHARS + 1), projectId: "site" } }))).status).toBe(413);
    expect((await POST(req({ raw: "nope" }))).status).toBe(400);
    expect(startRun).not.toHaveBeenCalled();
  });

  it("turns an unexpected failure into a 500 with a plain message", async () => {
    startRun.mockRejectedValue(new Error("spawn EACCES"));
    const res = await POST(req());
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("spawn EACCES");
  });
});

/**
 * WHICH ACCOUNT PAYS. The route does not decide — `startRun` does, from the
 * owner's stored default — so what is pinned here is that a caller's choice
 * arrives UNTOUCHED (a route that coerced it would be a second, quieter
 * validator beside src/lib/coding-provider.ts) and that the refusals keep the
 * status codes the MCP layer reads.
 */
describe("provider and model", () => {
  it("passes both through exactly as the caller sent them", async () => {
    await POST(req({ body: { task: "Do the thing", projectId: "site", provider: "anthropic", model: "claude-sonnet-5" } }));
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", model: "claude-sonnet-5" }));
  });

  it("passes `undefined` when the caller named neither, so the owner's default stands", async () => {
    // NOT a default invented here: this process would be guessing, and a
    // guess that disagreed with the stored setting would silently move a run
    // onto the wrong bill.
    await POST(req());
    const input = startRun.mock.calls[0][0] as { provider?: unknown; model?: unknown };
    expect(input.provider).toBeUndefined();
    expect(input.model).toBeUndefined();
  });

  it("hands a junk provider to the runner rather than filtering it out", async () => {
    // The refusal belongs to the one validator. Dropping the field here would
    // turn "that provider does not exist" into a run on the default — the
    // caller's mistake, silently honoured as something else.
    await POST(req({ body: { task: "t", projectId: "site", provider: "openai" } }));
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ provider: "openai" }));
  });

  it("answers 400 when the runner refuses the pair", async () => {
    startRun.mockRejectedValueOnce(new CodingAgentError("invalid", "Unknown provider. Use one of: clawbox-ai, anthropic."));
    const res = await POST(req({ body: { task: "t", projectId: "site", provider: "openai" } }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/clawbox-ai, anthropic/);
  });

  it("marks a refused pair with a code, so a caller can tell it from a refused folder", async () => {
    // Both are 400 `kind: "invalid"`, and they want opposite advice: the folder
    // refusal says "use another folder", the pair refusal says "leave the
    // folder alone". Without the code the MCP tool gave the folder advice to a
    // caller whose folder was fine.
    startRun.mockRejectedValueOnce(new ProviderChoiceError('ClawBox AI chooses its own model; name a model only with the "anthropic" provider.'));
    const res = await POST(req({ body: { task: "t", projectId: "site", model: "claude-opus-5" } }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.kind).toBe("invalid");
    expect(body.code).toBe("provider");
  });

  it("leaves a folder refusal without a code", async () => {
    startRun.mockRejectedValueOnce(new CodingAgentError("invalid", "That folder holds credentials."));
    const res = await POST(req({ body: { task: "t", directory: "/home/clawbox/clawbox/data" } }));
    expect(res.status).toBe(400);
    expect(await res.json()).not.toHaveProperty("code");
  });

  it("answers 409 — never 403 or 500 — when that account is not connected", async () => {
    // mcp/lib/errors.ts maps 409 to CONFLICT / do-not-retry. Anything else
    // reads as "the device needs a restart", and the agent retries a refusal
    // only the owner can clear.
    startRun.mockRejectedValueOnce(new CodingAgentError("not_ready", "Your Anthropic account is not connected."));
    const res = await POST(req({ body: { task: "t", projectId: "site", provider: "anthropic" } }));
    expect(res.status).toBe(409);
    expect((await res.json()).kind).toBe("not_ready");
  });
});

/**
 * The deliverable the caller may set.
 *
 * The route's whole job here is to hand the field to the ONE reader and to say
 * WHO asked — the owner's cookie or the agent's bearer — because that is what
 * decides whether a `command` deliverable is allowed. A route that validated
 * the deliverable itself would be a second opinion beside the draft route's.
 */
describe("the deliverable", () => {
  it("passes it through untouched, so one reader judges it", async () => {
    await POST(req({ body: { task: "t", projectId: "site", deliverable: { kind: "paths", paths: ["app.js"] } } }));
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({
      deliverable: { kind: "paths", paths: ["app.js"] },
      source: "owner",
    }));
  });

  it("labels a BEARER caller as the agent, which is what refuses a command", async () => {
    // `source` is derived from the owner's cookie and never from the body, so a
    // caller cannot declare itself the owner to get a command deliverable.
    await POST(req({ auth: "bearer", body: { task: "t", projectId: "site", deliverable: { kind: "command", command: "true" }, source: "owner" } }));
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ source: "agent" }));
  });

  it("carries the runner's own reason through as a 400 when it refuses one", async () => {
    // The reason is the actionable half: "only the owner can set a command
    // deliverable" and "that path is not relative" need different fixes, and a
    // bare "the device rejected an argument" tells the caller neither.
    startRun.mockRejectedValueOnce(new CodingAgentError("invalid", "Only the owner can set a command deliverable."));
    const res = await POST(req({ auth: "bearer", body: { task: "t", projectId: "site", deliverable: { kind: "command", command: "true" } } }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Only the owner can set a command deliverable.", kind: "invalid" });
  });

  it("sends no deliverable at all when the body names none", async () => {
    await POST(req({ body: { task: "t", projectId: "site" } }));
    expect(startRun.mock.calls[0][0].deliverable).toBeUndefined();
  });
});

/**
 * The acceptance checks the caller may give (src/lib/coding-acceptance.ts):
 * passed through to the one reader, with who asked from the session — never
 * from the body — and the reader's code carried back on a refusal.
 */
describe("the acceptance checks", () => {
  const CHECKS = [{ text: "npm test passes", evidence: "test" }];

  it("passes them through untouched, beside the deliverable", async () => {
    await POST(req({ auth: "bearer", body: { task: "t", projectId: "site", acceptance: CHECKS, source: "owner" } }));
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ acceptance: CHECKS, source: "agent" }));
  });

  it("sends none when the body names none — the builder drafts them", async () => {
    await POST(req({ body: { task: "t", projectId: "site" } }));
    expect("acceptance" in startRun.mock.calls[0][0]).toBe(false);
  });

  it("answers a refused list 400 with the reader's code", async () => {
    const lib = await import("@/lib/coding-agent");
    startRun.mockRejectedValueOnce(new lib.AcceptanceChoiceError("bad_text", "Each acceptance check is one line."));
    const res = await POST(req({ body: { task: "t", projectId: "site", acceptance: [{ text: "a\nb", evidence: "test" }] } }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Each acceptance check is one line.", kind: "invalid", code: "bad_text" });
  });
});

describe("the files a run is given", () => {
  it("hands the caller's paths to startRun untouched, so one reader decides what this box copies", async () => {
    const paths = ["/home/clawbox/.openclaw/media/tool-image-generation/a.png", "/nowhere/b.png"];
    const res = await POST(req({ auth: "bearer", body: { task: "Use these four pictures", projectId: "site", inputs: paths } }));
    expect(res.status).toBe(202);
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ inputs: paths }));
  });

  it("sends nothing when the caller named nothing, so an absent list stays absent", async () => {
    await POST(req({ body: { task: "Add a dark mode toggle", projectId: "site" } }));
    expect(startRun.mock.calls[0][0].inputs).toBeUndefined();
  });
});

describe("a run beyond the limit", () => {
  it("is QUEUED, not refused: 202 with the queued record and its place, for the bearer as for the owner", async () => {
    const queuedRun = { ...RUN, status: "queued", queued: { at: 1, position: 2 } };
    startOrQueueRun.mockResolvedValueOnce({ run: queuedRun, queued: true });
    const res = await POST(req({ auth: "bearer" }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ started: false, queued: true, run: queuedRun });
    expect(startOrQueueRun).toHaveBeenCalledWith(expect.objectContaining({ source: "agent" }));
  });

  it("answers a start that was not queued as it always did", async () => {
    expect(await (await POST(req())).json()).toEqual({ started: true, queued: false, run: RUN });
  });
});

describe("a Fix CI continuation", () => {
  it("passes fixCi through only as true — what failed is the box's to append", async () => {
    await POST(req({ body: { task: "Fix the failing CI checks.", resumeRunId: "run-k3x9q2ab", fixCi: true } }));
    expect(startOrQueueRun).toHaveBeenLastCalledWith(expect.objectContaining({ resumeRunId: "run-k3x9q2ab", fixCi: true }));
    await POST(req({ body: { task: "Carry on.", resumeRunId: "run-k3x9q2ab", fixCi: "yes" } }));
    expect(startOrQueueRun.mock.calls[startOrQueueRun.mock.calls.length - 1][0]).not.toHaveProperty("fixCi");
  });
});

/**
 * `effort` — the per-request override of the owner's effort setting
 * (2026-10-30, the Create card's Ultracode toggle): one of the levels the app
 * offers, refused HERE with a `code` when it is not, and never invented.
 */
describe("effort", () => {
  it("passes an offered level through to the runner", async () => {
    await POST(req({ body: { task: "Do the thing", projectId: "site", effort: "ultracode" } }));
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ effort: "ultracode" }));
    await POST(req({ body: { task: "Do the thing", projectId: "site", effort: "low" } }));
    expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({ effort: "low" }));
  });

  it("sends none when the caller named none, so the owner's setting decides", async () => {
    await POST(req({ body: { task: "t", projectId: "site" } }));
    expect(startRun.mock.calls[0][0]).not.toHaveProperty("effort");
    await POST(req({ body: { task: "t", projectId: "site", effort: null } }));
    expect(startRun.mock.calls[1][0]).not.toHaveProperty("effort");
  });

  it("refuses a level this box does not offer with 400, a code and the list, before the runner is asked", async () => {
    for (const effort of ["MEDIUM", "ULTRACODE", "turbo", 3, true]) {
      startRun.mockClear();
      const res = await POST(req({ body: { task: "t", projectId: "site", effort } }));
      expect(res.status, String(effort)).toBe(400);
      const body = await res.json();
      expect(body).toMatchObject({ kind: "invalid", code: "effort" });
      expect(body.error).toMatch(/low, medium, high, xhigh, max, ultracode/);
      expect(startRun).not.toHaveBeenCalled();
    }
  });
});
