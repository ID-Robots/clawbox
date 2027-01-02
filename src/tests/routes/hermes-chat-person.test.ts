import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A chat turn of a person who is not the owner, on a home box that runs Hermes
 * (TASK-4301): it runs on a Hermes profile of their own — on the dashboard, for
 * a slash command and on the CLI — and nowhere when that profile or its guard
 * is missing. What they ask about earlier is read from their own record. The
 * owner's turn is what it was before.
 */

const openTurnMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
const slashMock = vi.hoisted(() => vi.fn());
const appendMock = vi.hoisted(() => vi.fn());
const readMock = vi.hoisted(() => vi.fn());
const ensureMock = vi.hoisted(() => vi.fn());
const guardMock = vi.hoisted(() => vi.fn());
const storedMock = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({
  owner: false,
  organisation: false as boolean | null,
  homes: [] as Array<string | undefined>,
  owned: new Set<string>(),
  /** Session ids kept in the store that is being read, by its home. */
  stored: {} as Record<string, string[]>,
  home: undefined as string | undefined,
}));

vi.mock("@/lib/hermes-dashboard-turn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-dashboard-turn")>()),
  openDashboardTurn: openTurnMock,
}));
vi.mock("@/lib/hermes-slash-exec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-slash-exec")>()),
  runHermesSlashCommand: slashMock,
}));
vi.mock("child_process", () => ({ spawn: spawnMock }));
vi.mock("@/lib/harness/transcript-store", () => ({ appendTranscript: appendMock, clearTranscript: vi.fn(async () => undefined), readTranscript: readMock, transcriptClears: () => 0, noteTranscriptReset: vi.fn() }));
vi.mock("@/lib/harness/hermes-turn-record", () => ({
  withHermesStateHome: async (home: string | undefined, fn: () => unknown) => {
    state.homes.push(home);
    state.home = home;
    return await fn();
  },
  hermesSessionStored: storedMock,
  readHermesTurn: vi.fn(async () => null),
  readHermesUsageMarks: async () => new Set<string>(),
  readHermesBillingProvider: vi.fn(async () => ""),
}));
vi.mock("@/lib/harness/media-root", () => ({
  resolveInMediaRoot: vi.fn(async (p: string) => p),
  chatMediaRoot: vi.fn(async () => mediaRoot),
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
  readOrgModeStrict: vi.fn(async () => state.organisation),
}));
vi.mock("@/lib/chat-media-owners", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-media-owners")>()),
  recordMediaOwner: vi.fn(),
  isMediaOwnedBy: vi.fn((username: string, real: string) => username === "maria" && state.owned.has(real)),
}));
vi.mock("@/lib/hermes-staff-profile", () => ({
  ensurePersonHermesProfile: ensureMock,
  ensureStaffHermesProfile: vi.fn(async () => null),
  staffGuardLoaded: guardMock,
  staffHermesProfilePaths: vi.fn(() => null),
}));
vi.mock("@/lib/chat-scope-server", () => ({
  transcriptKeyFor: vi.fn(async () => (state.owner
    ? { ok: true, key: "desktop", principal: { username: "owner", isOwner: true } }
    : { ok: true, key: "desktop-user-maria", principal: { username: "maria", isOwner: false } })),
  hermesSessionFor: vi.fn((_who: unknown, id: string) => id),
  noteHermesSession: vi.fn(),
}));
vi.mock("@/lib/user-limits-server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  admitUserTurn: vi.fn(async () => ({ ok: true })),
}));

import { POST } from "@/app/setup-api/hermes/chat/route";

const HOME = "/h/.hermes/profiles/clawbox-person-maria";
const THEIRS = { profile: "clawbox-person-maria", home: HOME, folder: `${HOME}/workspace` };
const OLD = "20261201_100000_aaaaaa";
const NEW = "20270102_100000_bbbbbb";

const post = (body: Record<string, unknown>) => POST(new Request("http://localhost/setup-api/hermes/chat", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json" },
  body: JSON.stringify(body),
}));
const prompts: string[] = [];
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), "person-media-"));
afterAll(() => fs.rmSync(mediaRoot, { recursive: true, force: true }));
const nothingRan = () => {
  expect(openTurnMock).not.toHaveBeenCalled();
  expect(slashMock).not.toHaveBeenCalled();
  expect(spawnMock).not.toHaveBeenCalled();
  expect(appendMock).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  prompts.length = 0;
  state.owner = false;
  state.organisation = false;
  state.homes.length = 0;
  state.owned.clear();
  state.stored = { [HOME]: [NEW] };
  ensureMock.mockResolvedValue(THEIRS);
  guardMock.mockResolvedValue(true);
  readMock.mockResolvedValue([]);
  storedMock.mockImplementation(async (id: string) => (state.stored[state.home ?? "owner"] ?? []).includes(id));
  openTurnMock.mockImplementation(async (req: { text: string }) => {
    prompts.push(req.text);
    return { sessionId: NEW, model: "", provider: "", run: async () => ({ text: "Hello.", reasoning: "", status: "complete" }), close() {} };
  });
  slashMock.mockResolvedValue({ output: "ok", sessionId: NEW, sessionModel: "", sessionProvider: "" });
  spawnMock.mockImplementation(() => {
    throw new Error("spawn stops here");
  });
});

describe("a person who is not the owner", () => {
  it("is answered from a profile of their own, whose record is the one that is read", async () => {
    expect((await post({ message: "what did we talk about?" })).status).toBe(200);
    expect(ensureMock).toHaveBeenCalledWith("maria");
    expect(openTurnMock.mock.calls[0][0]).toMatchObject({ profile: THEIRS.profile, cwd: THEIRS.folder });
    expect(openTurnMock.mock.calls[0][0].denyApprovals).toBeUndefined();
    expect(new Set(state.homes)).toEqual(new Set([HOME]));
  });

  it("is there on the CLI too, and for a command", async () => {
    openTurnMock.mockResolvedValue(null);
    await post({ message: "hello" }).catch(() => undefined);
    expect((spawnMock.mock.calls[0][1] as string[]).slice(0, 2)).toEqual(["--profile=clawbox-person-maria", "chat"]);
    await post({ message: "/reasoning high" });
    expect(slashMock).toHaveBeenCalledWith(expect.objectContaining({ command: "/reasoning high", profile: THEIRS.profile }));
  });

  it.each(["/sessions", "/resume", "/save", "/export", "/background look at it", "/cron list", "/profile default", "/memory", "/insights", "/some-skill now"])(
    "%j, which runs beside the tools, is refused before it is recorded or run", async (message) => {
      const res = await post({ message });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("person_command_refused");
      nothingRan();
    });

  it("has no turn, never the owner's profile, while theirs cannot be had or is not guarded", async () => {
    ensureMock.mockResolvedValue(null);
    const unprepared = await post({ message: "hello" });
    expect([unprepared.status, (await unprepared.json()).code]).toEqual([503, "person_profile_unavailable"]);
    ensureMock.mockResolvedValue(THEIRS);
    guardMock.mockResolvedValue(false);
    const unguarded = await post({ message: "hello" });
    expect([unguarded.status, (await unguarded.json()).code]).toEqual([503, "person_profile_unavailable"]);
    guardMock.mockResolvedValue(true);
    state.organisation = null;
    const unread = await post({ message: "hello" });
    expect([unread.status, (await unread.json()).code]).toEqual([503, "org_mode_unknown"]);
    nothingRan();
  });

  it("goes on with a conversation from before the update, told only what was said in their own", async () => {
    readMock.mockResolvedValue([
      { role: "user", text: "My dog is called Rex.", timestamp: 1 },
      { role: "assistant", text: "A good name.", timestamp: 2 },
    ]);
    expect((await post({ message: "what is my dog called?", sessionId: OLD })).status).toBe(200);
    // The session of that id lies in the owner's store: it is not opened.
    expect(openTurnMock.mock.calls[0][0].sessionId).toBeUndefined();
    expect(readMock.mock.calls.map((call) => call[1])).toEqual(["desktop-user-maria"]);
    expect(openTurnMock.mock.calls[0][0].note).toContain("The person: My dog is called Rex.\nYou: A good name.");
    expect(prompts[0]).toBe("what is my dog called?");
    // Recorded as it was written.
    expect(appendMock.mock.calls[0][0]).toMatchObject({ role: "user", text: "what is my dog called?" });

    // One of their own profile goes on as it is.
    await post({ message: "and my cat?", sessionId: NEW });
    expect(openTurnMock.mock.calls[1][0].sessionId).toBe(NEW);
    expect(openTurnMock.mock.calls[1][0].note).toBeUndefined();
  });

  it("has only their own files read into the conversation", async () => {
    const file = (name: string) => path.join(mediaRoot, "chat-attachments", name);
    for (const name of ["mine.pdf", "mine.png"]) state.owned.add(file(name));
    await post({ message: "read these", documentPaths: [file("owners.pdf"), file("mine.pdf")] });
    expect(prompts[0]).toContain("mine.pdf");
    expect(prompts[0]).not.toContain("owners.pdf");
    openTurnMock.mockResolvedValue(null);
    await post({ message: "look", imagePaths: [file("owners.png"), file("mine.png")] }).catch(() => undefined);
    const argv = (spawnMock.mock.calls[0][1] as string[]).join(" ");
    expect(argv).toContain("mine.png");
    expect(argv).not.toContain("owners.png");
  });
});

describe("the owner", () => {
  beforeEach(() => {
    state.owner = true;
    state.stored = { owner: [OLD] };
  });

  it("has the turn they had: the box's profile, no folder named, every command, nothing put ahead of the message", async () => {
    await post({ message: "hello", sessionId: OLD, model: "claude-opus", provider: "anthropic" });
    const { text, signal, onPrompt, onOpenFailure, ...args } = openTurnMock.mock.calls[0][0];
    expect([signal, onPrompt, onOpenFailure].every(Boolean)).toBe(true);
    expect(args).toEqual({ model: "claude-opus", provider: "anthropic", sessionId: OLD });
    expect(text).toBe("hello");
    expect(state.homes.every((home) => home === undefined)).toBe(true);
    await post({ message: "/history" });
    expect(slashMock.mock.calls[0][0].profile).toBeUndefined();
    openTurnMock.mockResolvedValue(null);
    await post({ message: "hello" }).catch(() => undefined);
    expect((spawnMock.mock.calls[0][1] as string[])[0]).toBe("chat");
    expect([ensureMock, guardMock, storedMock, readMock].map((mock) => mock.mock.calls.length)).toEqual([0, 0, 0, 0]);
  });

  it("is not asked for the organisation switch to have it", async () => {
    state.organisation = null;
    expect((await post({ message: "hello" })).status).toBe(200);
  });
});
