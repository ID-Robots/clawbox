import { EventEmitter } from "events";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An agent role's chat on Hermes (TASK-3711): an OWNER turn naming
 * `agent: clawbox-role-<id>` runs on that role's profile — the dashboard
 * session is created (and resumed) there, slash commands and the CLI fallback
 * carry it, and the turn's record is read from the role's own state.db. The
 * owner's tools, model and approvals are kept. A role that is not installed is
 * 404 role_not_installed; anyone but the owner 403 owner_only; an agent that is
 * no role 400 invalid_agent — all before anything is recorded or run.
 */

const openTurnMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
const appendMock = vi.hoisted(() => vi.fn());
const slashMock = vi.hoisted(() => vi.fn());
const stateHomes = vi.hoisted(() => [] as Array<string | null | undefined>);
const who = vi.hoisted(() => ({ owner: true }));
const recorded = vi.hoisted(() => ({ ids: new Set<string>(), install: 1_700_000_000_000 }));

vi.mock("@/lib/hermes-dashboard-turn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-dashboard-turn")>()),
  openDashboardTurn: openTurnMock,
}));
vi.mock("@/lib/hermes-slash-exec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-slash-exec")>()),
  runHermesSlashCommand: slashMock,
}));
vi.mock("child_process", () => ({ spawn: spawnMock }));
vi.mock("@/lib/harness/hermes-live-turn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/harness/hermes-live-turn")>();
  return { ...actual, stopLiveTurns: vi.fn(actual.stopLiveTurns) };
});
vi.mock("@/lib/harness/transcript-store", () => ({ appendTranscript: appendMock, clearTranscript: vi.fn(), transcriptHasTurn: async () => false }));
vi.mock("@/lib/harness/hermes-turn-record", () => ({
  withHermesStateHome: (home: string | null | undefined, fn: () => unknown) => {
    stateHomes.push(home);
    return fn();
  },
  readHermesTurn: vi.fn(async () => null),
  hermesSessionStored: vi.fn(async () => true),
  readHermesUsageMarks: async () => new Set<string>(),
  readHermesBillingProvider: vi.fn(async () => ""),
}));
vi.mock("@/lib/harness/media-root", () => ({
  resolveInMediaRoot: vi.fn(async (p: string) => p),
  chatMediaRoot: vi.fn(async () => `/tmp/clawbox-role-media-${process.pid}`),
  chatGeneratedImageDir: vi.fn(async () => `/tmp/clawbox-role-media-${process.pid}/chat-generated`),
  GENERATED_IMAGE_RETENTION: { maxAgeMs: 1, maxBytes: 1 },
  pruneMediaDir: vi.fn(async () => undefined),
}));
vi.mock("@/lib/hermes-model-options", () => ({
  getModelOptions: vi.fn(async () => null),
  cachedModelOptions: vi.fn(() => null),
  readCurrentFromCli: vi.fn(async () => ({ provider: "", model: "", reasoning: "" })),
  isAllowedProvider: vi.fn(() => true),
  isPairAllowed: vi.fn(() => true),
  shouldEnforcePairing: vi.fn(() => false),
}));
vi.mock("@/lib/org-mode-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-mode-server")>()),
  orgMemberStrictOf: vi.fn(async () => null),
  readOrgMode: vi.fn(async () => false),
}));
vi.mock("@/lib/owner-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/owner-session")>()),
  personSession: vi.fn(async () => (who.owner ? { username: "owner", isOwner: true } : { username: "maria", isOwner: false })),
}));
vi.mock("@/lib/chat-scope-server", () => ({
  transcriptKeyFor: vi.fn(async (_req: Request, key: unknown) => ({
    ok: true,
    key: typeof key === "string" && key ? key : "desktop",
    principal: { username: "owner", isOwner: true },
  })),
  hermesSessionFor: vi.fn((_who: unknown, id: string) => id),
  noteHermesSession: vi.fn(),
}));
// The record of installed roles (the device store's `agent_roles`).
vi.mock("@/lib/agent-roles-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-roles-server")>()),
  roleInstalledOn: vi.fn(async (id: string, runtime: string) => runtime === "hermes" && recorded.ids.has(id)),
  installedRoleRecord: vi.fn(async (id: string, runtime: string) => (
    runtime === "hermes" && recorded.ids.has(id)
      ? { runtime, agentId: `clawbox-role-${id}`, version: 1, installedAt: recorded.install }
      : null
  )),
}));

import { DELETE, POST } from "@/app/setup-api/hermes/chat/route";
import { ROLE_MARKER_FILE } from "@/lib/agent-roles-hermes";
import { roleTurnRunning, TIMED_OUT_COMMAND_HOLD_MS } from "@/lib/agent-roles-server";
import { transcriptKeyFor } from "@/lib/chat-scope-server";
import { personSession } from "@/lib/owner-session";
import { hermesSessionStored, readHermesTurn } from "@/lib/harness/hermes-turn-record";
import { clearTranscript } from "@/lib/harness/transcript-store";
import { stopLiveTurns } from "@/lib/harness/hermes-live-turn";
import { getModelOptions, isPairAllowed, readCurrentFromCli, shouldEnforcePairing } from "@/lib/hermes-model-options";

let hermesRoot: string;
let savedHome: string | undefined;
const roleHome = () => path.join(hermesRoot, "profiles", "clawbox-role-research");

function post(body: Record<string, unknown>, accept = "application/json"): Request {
  return new Request("http://localhost/setup-api/hermes/chat", {
    method: "POST",
    headers: { "content-type": "application/json", accept },
    body: JSON.stringify(body),
  });
}

function fakeTurn() {
  return {
    sessionId: "20261221_100000_abcdef",
    model: "",
    provider: "",
    async run() {
      return { text: "Here are three sources.", reasoning: "", status: "complete" };
    },
    close() {},
  };
}

/** Install the role as the installer leaves it: the profile with its marker, and the record. */
function installResearch(): void {
  fs.mkdirSync(roleHome(), { recursive: true });
  fs.writeFileSync(path.join(roleHome(), ROLE_MARKER_FILE), JSON.stringify({ roleId: "research", agentId: "clawbox-role-research", version: 1 }));
  recorded.ids.add("research");
}

beforeEach(() => {
  hermesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-chat-"));
  savedHome = process.env.HERMES_HOME;
  process.env.HERMES_HOME = hermesRoot;
  recorded.ids.clear();
  recorded.install = 1_700_000_000_000;
  who.owner = true;
  stateHomes.length = 0;
  for (const m of [openTurnMock, spawnMock, appendMock, slashMock]) m.mockReset();
  openTurnMock.mockResolvedValue(fakeTurn());
  slashMock.mockResolvedValue({ output: "ok", sessionId: "20261221_100000_abcdef", sessionModel: "", sessionProvider: "" });
});

afterEach(() => {
  // Every way out of a role turn gives its hold on the role's install back.
  expect(roleTurnRunning("research")).toBe(false);
  if (savedHome === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = savedHome;
  fs.rmSync(hermesRoot, { recursive: true, force: true });
});

describe("an owner turn with agent=clawbox-role-<id>", () => {
  it("runs on that role's profile, with the owner's model, approvals and folder", async () => {
    installResearch();
    const res = await POST(post({ message: "Find three sources on home batteries.", agent: "clawbox-role-research", sessionKey: "clawbox-role-research", model: "deepseek-v4-flash" }, "text/event-stream"));
    expect(res.status).toBe(200);
    await res.text();
    expect(openTurnMock).toHaveBeenCalledTimes(1);
    const req = openTurnMock.mock.calls[0][0];
    expect(req.profile).toBe("clawbox-role-research");
    // Not a member of staff's turn: no forced folder, approvals not denied, the composer's model kept.
    expect(req.cwd).toBeUndefined();
    expect(req.denyApprovals).toBeUndefined();
    expect(req.model).toBe("deepseek-v4-flash");
    expect(stateHomes).toEqual([roleHome()]);
  });

  it("asks only the signed-in owner for approvals: anyone else's live turn denies them (TASK-4302)", async () => {
    who.owner = false;
    await (await POST(post({ message: "clean up" }, "text/event-stream"))).text();
    expect(openTurnMock.mock.calls[0][0].denyApprovals).toBe(true);
  });

  it("resumes its session on the role's profile too", async () => {
    installResearch();
    await POST(post({ message: "And a fourth?", agent: "clawbox-role-research", sessionKey: "clawbox-role-research", sessionId: "20261221_100000_abcdef" }));
    expect(openTurnMock.mock.calls[0][0]).toMatchObject({ profile: "clawbox-role-research", sessionId: "20261221_100000_abcdef" });
  });

  it("starts a new session, transcript kept, when the one it names was the removed install's; one it cannot check is resumed", async () => {
    installResearch();
    recorded.install = new Date(2026, 11, 20, 12).getTime();
    const turn = () => POST(post({ message: "And a fourth?", agent: "clawbox-role-research", sessionKey: "clawbox-role-research", sessionId: "20261220_090000_0dd0dd" }));
    vi.mocked(hermesSessionStored).mockResolvedValueOnce(false);
    const res = await turn();
    // Asked of the role's own store.
    expect(stateHomes[0]).toBe(roleHome());
    expect(openTurnMock.mock.calls[0][0].sessionId || "").toBe("");
    // The tab goes on with the session this turn opened.
    expect((await res.json()).sessionId).toBe("20261221_100000_abcdef");
    expect(clearTranscript).not.toHaveBeenCalled();
    vi.mocked(hermesSessionStored).mockResolvedValueOnce(null);
    await turn();
    expect(openTurnMock.mock.calls[1][0].sessionId).toBe("20261220_090000_0dd0dd");
  });

  it("resumes the unstored session a slash command alone opened on this install, and not on the next one, whatever time its id says", async () => {
    installResearch();
    // The box's clock was set back since: by its start time the session is newer than both installs.
    const sessionId = "20991221_100000_abcdef";
    slashMock.mockResolvedValueOnce({ output: "Reasoning: high", sessionId, sessionModel: "", sessionProvider: "" });
    const turn = (message: string, resumed?: string) => POST(post({ message, agent: "clawbox-role-research", sessionKey: "clawbox-role-research", sessionId: resumed }));
    await turn("/reasoning high");
    vi.mocked(hermesSessionStored).mockResolvedValue(false);
    try {
      await turn("And a fourth?", sessionId);
      expect(openTurnMock.mock.calls[0][0].sessionId).toBe(sessionId);
      recorded.install += 1;
      await turn("And a fifth?", sessionId);
      expect(openTurnMock.mock.calls[1][0].sessionId || "").toBe("");
    } finally {
      vi.mocked(hermesSessionStored).mockResolvedValue(true);
    }
  });

  it("runs a slash command on the role's profile", async () => {
    installResearch();
    const res = await POST(post({ message: "/reasoning high", agent: "clawbox-role-research" }));
    expect(res.status).toBe(200);
    expect(slashMock).toHaveBeenCalledWith(expect.objectContaining({ command: "/reasoning high", profile: "clawbox-role-research" }));
  });

  it("falls back to the CLI on the role's profile", async () => {
    installResearch();
    openTurnMock.mockResolvedValue(null);
    spawnMock.mockImplementation(() => {
      throw new Error("spawn stops here");
    });
    await POST(post({ message: "hello", agent: "clawbox-role-research" })).catch(() => undefined);
    expect(spawnMock).toHaveBeenCalled();
    expect((spawnMock.mock.calls[0][1] as string[]).slice(0, 2)).toEqual(["--profile=clawbox-role-research", "chat"]);
  });

  it("adopts a picture the role drew into its own profile's image cache", async () => {
    // A box's layout: the Hermes home is ~/.hermes, which the browse root's guard refuses.
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-chat-home-"));
    const savedUserHome = process.env.HOME;
    fs.rmSync(hermesRoot, { recursive: true, force: true });
    hermesRoot = path.join(fakeHome, ".hermes");
    process.env.HOME = fakeHome;
    process.env.HERMES_HOME = hermesRoot;
    try {
      installResearch();
      const drawn = path.join(roleHome(), "cache", "images", "battery.png");
      fs.mkdirSync(path.dirname(drawn), { recursive: true });
      fs.writeFileSync(drawn, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
      vi.mocked(readHermesTurn).mockResolvedValueOnce({ text: "Here is the chart.", generatedImages: [drawn] });
      const res = await POST(post({ message: "Draw the battery prices.", agent: "clawbox-role-research", sessionKey: "clawbox-role-research" }));
      expect(res.status).toBe(200);
      // Copied into the chat's media tree and said as the picture line the bubble lifts.
      expect((await res.json()).text).toMatch(/\nMEDIA:\/tmp\/clawbox-role-media-\d+\/chat-generated\/agent-[\w-]+\.png$/);
    } finally {
      if (savedUserHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedUserHome;
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(`/tmp/clawbox-role-media-${process.pid}`, { recursive: true, force: true });
    }
  });

  it("on the CLI records the model and provider of the role's own config.yaml, which served it, not the box's", async () => {
    installResearch();
    fs.writeFileSync(path.join(roleHome(), "config.yaml"), "model:\n  default: gpt-5.6-sol\n  provider: openai\n");
    vi.mocked(readCurrentFromCli).mockResolvedValue({ provider: "clawai", model: "deepseek-v4-flash", reasoning: "" });
    openTurnMock.mockResolvedValue(null);
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
      setImmediate(() => {
        child.stderr.emit("data", Buffer.from("session_id: 20261221_100000_abcdef\n"));
        child.stdout.emit("data", Buffer.from("Here are three sources."));
        child.emit("close", 0);
      });
      return child;
    });
    try {
      const res = await POST(post({ message: "hello", agent: "clawbox-role-research" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ model: "gpt-5.6-sol", provider: "openai" });
    } finally {
      vi.mocked(readCurrentFromCli).mockResolvedValue({ provider: "", model: "", reasoning: "" });
    }
  });

  it.each([
    [{ model: "gpt-5.6-sol" }, 400],
    [{ provider: "openai" }, 409],
  ])("checks %j named alone against the role's own config.yaml, not the main profile's", async (named, mainStatus) => {
    installResearch();
    fs.writeFileSync(path.join(roleHome(), "config.yaml"), "model:\n  default: gpt-5.6-sol\n  provider: openai\n");
    const pairs = new Set(["openai/gpt-5.6-sol", "clawai/deepseek-v4-flash"]);
    vi.mocked(getModelOptions).mockResolvedValue({ current: { provider: "clawai", model: "deepseek-v4-flash" } } as never);
    vi.mocked(shouldEnforcePairing).mockReturnValue(true);
    vi.mocked(isPairAllowed).mockImplementation((_payload, provider, model) => pairs.has(`${provider}/${model}`));
    try {
      expect((await POST(post({ message: "hello", agent: "clawbox-role-research", ...named }))).status).toBe(200);
      expect(openTurnMock).toHaveBeenCalledTimes(1);
      // Without an agent the main profile's provider still decides.
      expect((await POST(post({ message: "hello", ...named }))).status).toBe(mainStatus);
      expect(openTurnMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(getModelOptions).mockResolvedValue(null as never);
      vi.mocked(shouldEnforcePairing).mockReturnValue(false);
      vi.mocked(isPairAllowed).mockReturnValue(true);
    }
  });

  it("without an agent, the owner's turn is the owner's as before", async () => {
    installResearch();
    await POST(post({ message: "hello" }));
    expect(openTurnMock.mock.calls[0][0].profile).toBeUndefined();
    expect(stateHomes).toEqual([undefined]);
  });
});

describe("a role turn holds the role's install until the turn ends", () => {
  const TURN = { message: "Find three sources.", agent: "clawbox-role-research", sessionKey: "clawbox-role-research", install: 1_700_000_000_000 };
  const held = () => roleTurnRunning("research");
  const during: boolean[] = [];
  const note = () => during.push(held());

  function streamed(body: Record<string, unknown>): Request {
    return new Request("http://localhost/setup-api/hermes/chat", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(body),
    });
  }

  beforeEach(() => {
    during.length = 0;
  });

  it("a streamed turn holds it after its Response is returned, and gives it back when it ends by itself", async () => {
    installResearch();
    let finish = () => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    openTurnMock.mockResolvedValue({
      ...fakeTurn(),
      async run() {
        await gate;
        return { text: "Here are three sources.", reasoning: "", status: "complete" };
      },
    });
    const res = await POST(streamed(TURN));
    expect(res.status).toBe(200);
    expect(held()).toBe(true);
    finish();
    // The stream closes when the live turn ends.
    expect(await res.text()).toContain("Here are three sources.");
    expect(held()).toBe(false);
  });

  it("a streamed turn the owner stops gives it back by the time the Stop answers", async () => {
    installResearch();
    openTurnMock.mockImplementation(async (req: { signal: AbortSignal }) => ({
      ...fakeTurn(),
      run: () => new Promise((_resolve, reject) => {
        req.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }),
    }));
    const res = await POST(streamed(TURN));
    expect(held()).toBe(true);
    const stop = await DELETE(new Request("http://localhost/setup-api/hermes/chat?sessionKey=clawbox-role-research", { method: "DELETE" }));
    expect(await stop.json()).toEqual({ stopped: 1 });
    expect(held()).toBe(false);
    await res.text();
  });

  it.each<[string, Record<string, unknown>, () => void, number | "threw"]>([
    ["a refusal after the admission", {}, () => {
      vi.mocked(transcriptKeyFor).mockImplementationOnce(async () => {
        note();
        return { ok: false, status: 400, error: "That is not a chat of yours.", code: "invalid_session_key" } as never;
      });
    }, 400],
    ["a throw before the turn begins", {}, () => {
      appendMock.mockImplementationOnce(async () => {
        note();
        throw new Error("EROFS: read-only file system");
      });
    }, "threw"],
    ["a typed reset", { message: "/new" }, () => {
      vi.mocked(clearTranscript).mockImplementationOnce(async () => {
        note();
      });
    }, 200],
    ["a slash command", { message: "/reasoning high" }, () => {
      slashMock.mockImplementationOnce(async () => {
        note();
        return { output: "ok", sessionId: "20261221_100000_abcdef", sessionModel: "", sessionProvider: "" };
      });
    }, 200],
    ["a settled dashboard turn", {}, () => {
      openTurnMock.mockResolvedValueOnce({
        ...fakeTurn(),
        async run() {
          note();
          return { text: "Here are three sources.", reasoning: "", status: "complete" };
        },
      });
    }, 200],
    ["the CLI's error", {}, () => {
      openTurnMock.mockResolvedValueOnce(null);
      spawnMock.mockImplementationOnce(() => {
        note();
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
        setImmediate(() => {
          child.stderr.emit("data", Buffer.from("Error: the provider refused the request\n"));
          child.emit("close", 1);
        });
        return child;
      });
    }, 502],
  ])("%s gives it back", async (_way, body, arrange, status) => {
    installResearch();
    arrange();
    const answered = await POST(post({ ...TURN, ...body })).then((res) => res.status, () => "threw" as const);
    expect(answered).toBe(status);
    expect(during).toEqual([true]);
    expect(held()).toBe(false);
  });
});

describe("a slash command ClawBox stopped waiting for keeps the role's install held a bounded while (TASK-3711)", () => {
  const TIMED_OUT = { output: "That command is still running on the box.", sessionId: "20261221_100000_abcdef", sessionModel: "", sessionProvider: "", stillRunning: true };

  async function withTimers(run: (timers: Array<() => void>) => Promise<void>) {
    const timers: Array<() => void> = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === TIMED_OUT_COMMAND_HOLD_MS) {
        timers.push(fn);
        return { unref() {} } as never;
      }
      return real(fn, ms, ...(rest as []));
    }) as never);
    try {
      await run(timers);
    } finally {
      spy.mockRestore();
    }
  }

  it("holds it after the reply, and gives it back when the bounded time is over", async () => {
    installResearch();
    slashMock.mockResolvedValue(TIMED_OUT);
    await withTimers(async (timers) => {
      const res = await POST(post({ message: "/compress", agent: "clawbox-role-research" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ text: expect.stringContaining("still running") });
      // The turn is over, and the command may still be running in the role's profile.
      expect(roleTurnRunning("research")).toBe(true);
      expect(timers).toHaveLength(1);
      timers[0]();
      expect(roleTurnRunning("research")).toBe(false);
    });
  });

  it("a command that finished in time, or a chat with no role, holds nothing past its reply", async () => {
    installResearch();
    await withTimers(async (timers) => {
      expect((await POST(post({ message: "/reasoning high", agent: "clawbox-role-research" }))).status).toBe(200);
      expect(roleTurnRunning("research")).toBe(false);
      slashMock.mockResolvedValue(TIMED_OUT);
      expect((await POST(post({ message: "/compress" }))).status).toBe(200);
      expect(roleTurnRunning("research")).toBe(false);
      expect(timers).toHaveLength(0);
    });
  });
});

describe("a role tab's typed reset and Stop name the install the tab was opened on", () => {
  const AGENT = "clawbox-role-research";
  const OLD = 1_700_000_000_000;
  const NEW = 1_700_000_900_000;
  const held = () => roleTurnRunning("research");
  const stopUrl = (query = "") => `http://localhost/setup-api/hermes/chat?sessionKey=${AGENT}${query}`;
  const stop = (query = "") => DELETE(new Request(stopUrl(query), { method: "DELETE" }));
  const code = async (res: Response) => (await res.json()).code;

  /** A streamed role turn that runs until it is aborted; resolves to its abort signal. */
  async function runningTurn(install: number, turnId?: string) {
    let signal: AbortSignal | undefined;
    openTurnMock.mockImplementation(async (req: { signal: AbortSignal }) => ({
      ...fakeTurn(),
      run: () => new Promise((_resolve, reject) => {
        signal = req.signal;
        // Stopped before it began (an early Stop): the signal never fires again.
        if (req.signal.aborted) return reject(new DOMException("aborted", "AbortError"));
        req.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }),
    }));
    const res = await POST(new Request("http://localhost/setup-api/hermes/chat", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ message: "Find three sources.", agent: AGENT, sessionKey: AGENT, install, turnId }),
    }));
    await vi.waitFor(() => expect(signal).toBeDefined());
    return { res, signal: () => signal! };
  }

  /** The role is removed and installed again: the record now names another install. */
  const reinstalled = () => {
    recorded.install = NEW;
  };

  describe("a typed /new or /reset", () => {
    it.each(["/new", "/reset", "/new Start over on batteries"])("%s from a tab opened on the install now recorded starts the fresh session", async (message) => {
      installResearch();
      const res = await POST(post({ message, agent: AGENT, sessionKey: AGENT, install: OLD }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ freshSession: true });
      expect(clearTranscript).toHaveBeenCalledWith(AGENT, { keepResets: true });
      expect(held()).toBe(false);
    });

    it.each(["/new", "/reset", "/new Start over on batteries"])("%s from a tab opened before the role was installed again is refused: nothing stopped, cleared or recorded", async (message) => {
      installResearch();
      const running = await runningTurn(NEW);
      reinstalled();
      const res = await POST(post({ message, agent: AGENT, sessionKey: AGENT, install: OLD }));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe("role_changed");
      // The replacement's turn was not stopped, its transcript not cleared, nothing written for the reset.
      expect(running.signal().aborted).toBe(false);
      expect(clearTranscript).not.toHaveBeenCalled();
      expect(appendMock).toHaveBeenCalledTimes(1);
      // Only the running turn holds the install: the refused request gave its own back.
      expect(held()).toBe(true);
      // The new tab's own reset goes through, and stops that turn.
      const mine = await POST(post({ message, agent: AGENT, sessionKey: AGENT, install: NEW }));
      expect(mine.status).toBe(200);
      expect(running.signal().aborted).toBe(true);
      expect(clearTranscript).toHaveBeenCalledWith(AGENT, { keepResets: true });
      await running.res.text();
      expect(held()).toBe(false);
    });

    it.each([undefined, null, "", "abc", -1, 1.5, "1700000000000.5"])("is refused for a tab that names no install the box can read (%j), not guessed", async (install) => {
      installResearch();
      const res = await POST(post({ message: "/new", agent: AGENT, sessionKey: AGENT, ...(install === undefined ? {} : { install }) }));
      expect(res.status).toBe(409);
      expect(await code(res)).toBe("role_changed");
      expect(clearTranscript).not.toHaveBeenCalled();
      expect(held()).toBe(false);
    });

    it("a role that is not installed is still 404 role_not_installed, whatever install it names", async () => {
      const res = await POST(post({ message: "/new", agent: AGENT, sessionKey: AGENT, install: OLD }));
      expect(res.status).toBe(404);
      expect(await code(res)).toBe("role_not_installed");
    });

    it("an ordinary turn and a slash command are not held to the install: they run as before", async () => {
      installResearch();
      reinstalled();
      expect((await POST(post({ message: "hello", agent: AGENT, sessionKey: AGENT }))).status).toBe(200);
      expect((await POST(post({ message: "/reasoning high", agent: AGENT, sessionKey: AGENT, install: OLD }))).status).toBe(200);
      expect(clearTranscript).not.toHaveBeenCalled();
    });

    it("a chat without an agent resets with no install to name", async () => {
      installResearch();
      reinstalled();
      const res = await POST(post({ message: "/new", sessionKey: "desktop" }));
      expect(res.status).toBe(200);
      expect(clearTranscript).toHaveBeenCalledWith("desktop", { keepResets: true });
    });
  });

  describe("a Stop", () => {
    it("from a tab opened on the install now recorded stops the turn", async () => {
      installResearch();
      const running = await runningTurn(OLD);
      const res = await stop(`&agent=${AGENT}&install=${OLD}`);
      expect(await res.json()).toEqual({ stopped: 1 });
      expect(running.signal().aborted).toBe(true);
      await running.res.text();
      expect(held()).toBe(false);
    });

    it("from a tab opened before the role was installed again is refused, and the replacement's turn goes on", async () => {
      installResearch();
      const running = await runningTurn(NEW);
      reinstalled();
      // The replacement's turn carries the new identity; this Stop is the old tab's, delayed — even with the old turn's own id.
      const res = await stop(`&turnId=turn-of-the-old-install&agent=${AGENT}&install=${OLD}`);
      expect(res.status).toBe(409);
      expect(await code(res)).toBe("role_changed");
      expect(running.signal().aborted).toBe(false);
      expect(held()).toBe(true);
      // The new tab's Stop works.
      expect(await (await stop(`&agent=${AGENT}&install=${NEW}`)).json()).toEqual({ stopped: 1 });
      expect(running.signal().aborted).toBe(true);
      await running.res.text();
      expect(held()).toBe(false);
    });

    it("that names the turn running now stops it, also from a tab opened on an older install", async () => {
      installResearch();
      reinstalled();
      const turnId = "6c1a9e5c-b506-40a1-a67b-4d02253b9c90";
      const running = await runningTurn(OLD, turnId);
      // …and says whose chat it is now, so closing that tab leaves the transcript.
      expect(await (await stop(`&turnId=${turnId}&agent=${AGENT}&install=${OLD}`)).json()).toEqual({ stopped: 1, roleChanged: true });
      expect(running.signal().aborted).toBe(true);
      await running.res.text();
      expect(held()).toBe(false);
    });

    it.each([
      ["from a tab opened on an older install", `&agent=${AGENT}&install=${OLD}`],
      ["of Live activity, which shows one turn", "&only=1"],
    ])("that names a turn, %s, stops that turn and no other under the key", async (_who, query) => {
      installResearch();
      reinstalled();
      const other = await runningTurn(NEW);
      const otherSignal = other.signal();
      const turnId = crypto.randomUUID();
      const mine = await runningTurn(OLD, turnId);
      expect(await (await stop(`&turnId=${turnId}${query}`)).json()).toMatchObject({ stopped: 1 });
      expect(mine.signal().aborted).toBe(true);
      expect(otherSignal.aborted).toBe(false);
      // The chat's own Stop still stops whatever runs under its key.
      expect(await (await stop(`&turnId=${turnId}&agent=${AGENT}&install=${NEW}`)).json()).toEqual({ stopped: 1 });
      expect(otherSignal.aborted).toBe(true);
      await Promise.all([mine.res.text(), other.res.text()]);
    });

    it("from an older tab that arrives before that tab's own new turn stops that turn when it comes, and no other", async () => {
      installResearch();
      reinstalled();
      const other = await runningTurn(NEW);
      const otherSignal = other.signal();
      const turnId = "5f0f6a52-1d5e-4a55-8f0e-0a3f7a1f2c11";
      expect((await stop(`&turnId=${turnId}&agent=${AGENT}&install=${OLD}`)).status).toBe(409);
      const mine = await POST(new Request("http://localhost/setup-api/hermes/chat", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ message: "Find three more.", agent: AGENT, sessionKey: AGENT, install: OLD, turnId }),
      }));
      const said = await Promise.race([mine.text(), new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 1000))]);
      const otherAborted = otherSignal.aborted;
      // Both turns end here, also when that one was not stopped.
      await stop(`&agent=${AGENT}&install=${NEW}`);
      await other.res.text();
      expect(said).toContain("event: stopped");
      expect(otherAborted).toBe(false);
    });

    it("whose turn ended while it waited to be admitted is held to the install, and the replacement's turn goes on", async () => {
      installResearch();
      const turnId = "0b8c6f0e-2b0a-4a3e-9a51-6d7b2b1f8f10";
      const old = await runningTurn(OLD, turnId);
      let replacement: Awaited<ReturnType<typeof runningTurn>> | undefined;
      vi.mocked(personSession).mockImplementationOnce(async () => {
        // Meanwhile: its own turn ends, the role is installed again, and that install answers a turn.
        await stopLiveTurns(AGENT, {});
        await old.res.text();
        reinstalled();
        replacement = await runningTurn(NEW);
        return { username: "owner", isOwner: true } as never;
      });
      const res = await stop(`&turnId=${turnId}&agent=${AGENT}&install=${OLD}`);
      expect(res.status).toBe(409);
      expect(await code(res)).toBe("role_changed");
      expect(replacement!.signal().aborted).toBe(false);
      await stop(`&agent=${AGENT}&install=${NEW}`);
      await replacement!.res.text();
    });

    it.each(["", "&install=", "&install=abc", "&install=-5"])("from a role tab that names no readable install (%j) is refused, not guessed", async (install) => {
      installResearch();
      const running = await runningTurn(OLD);
      const res = await stop(`&agent=${AGENT}${install}`);
      expect(res.status).toBe(409);
      expect(await code(res)).toBe("role_changed");
      expect(running.signal().aborted).toBe(false);
      await stop(`&agent=${AGENT}&install=${OLD}`);
      await running.res.text();
    });

    it("holds the role's install while the turns settle, and gives it back", async () => {
      installResearch();
      const during: boolean[] = [];
      vi.mocked(stopLiveTurns).mockImplementationOnce(async () => {
        during.push(held());
        return 0;
      });
      expect(await (await stop(`&agent=${AGENT}&install=${OLD}`)).json()).toEqual({ stopped: 0 });
      expect(during).toEqual([true]);
      expect(held()).toBe(false);
    });

    it("of a role that is not installed is 404, of anyone but the owner 403, naming no role id 400", async () => {
      expect((await stop(`&agent=${AGENT}&install=${OLD}`)).status).toBe(404);
      installResearch();
      who.owner = false;
      expect((await stop(`&agent=${AGENT}&install=${OLD}`)).status).toBe(403);
      who.owner = true;
      expect((await stop("&agent=main&install=1")).status).toBe(400);
    });

    it("a chat with no agent stops as before, with no install to name", async () => {
      installResearch();
      reinstalled();
      expect(await (await stop()).json()).toEqual({ stopped: 0 });
    });
  });
});

describe("refused before anything is recorded or run", () => {
  function expectNothingRan(): void {
    expect(appendMock).not.toHaveBeenCalled();
    expect(openTurnMock).not.toHaveBeenCalled();
    expect(slashMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  }

  it("404 role_not_installed for a role that is not installed", async () => {
    const res = await POST(post({ message: "hello", agent: "clawbox-role-research" }));
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("role_not_installed");
    expectNothingRan();
  });

  it("404 role_not_installed once the role is uninstalled (no record), even with a folder left", async () => {
    installResearch();
    recorded.ids.clear();
    expect((await POST(post({ message: "hello", agent: "clawbox-role-research" }))).status).toBe(404);
    expectNothingRan();
  });

  it("404 role_not_installed for a recorded role whose profile has no marker of its own", async () => {
    recorded.ids.add("research");
    fs.mkdirSync(roleHome(), { recursive: true });
    fs.writeFileSync(path.join(roleHome(), ROLE_MARKER_FILE), JSON.stringify({ roleId: "other", agentId: "clawbox-role-other" }));
    expect((await POST(post({ message: "hello", agent: "clawbox-role-research" }))).status).toBe(404);
    expectNothingRan();
  });

  it("403 owner_only for anyone but the owner", async () => {
    installResearch();
    who.owner = false;
    const res = await POST(post({ message: "hello", agent: "clawbox-role-research" }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("owner_only");
    expectNothingRan();
  });

  it.each(["clawbox-staff-maria", "main", "clawbox-role-../x", 42])("400 invalid_agent for %j", async (agent) => {
    const res = await POST(post({ message: "hello", agent }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("invalid_agent");
    expectNothingRan();
  });
});
