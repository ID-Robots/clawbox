import { EventEmitter } from "events";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Prime Radiant's one question for a person (src/lib/prime-radiant/person-question.ts)
 * in the Hermes chat route: it goes to Hermes as the box's note ahead of the
 * prompt, in a turn a PERSON started in their own chat, and the transcript
 * keeps their words alone. Never for the agent's bearer (the box's own turns),
 * a member of staff, an agent role or a command.
 */
const who = vi.hoisted(() => ({
  session: null as { username: string; isOwner: boolean } | null,
  key: "desktop",
  member: null as { username: string } | null,
}));
const openTurnMock = vi.hoisted(() => vi.fn());
const appendMock = vi.hoisted(() => vi.fn());
const questionMock = vi.hoisted(() => vi.fn());
const endedMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prime-radiant/person-question", () => ({ personQuestion: questionMock, noteQuestionTurn: endedMock }));
vi.mock("@/lib/owner-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/owner-session")>()),
  personSession: async () => who.session,
}));
vi.mock("@/lib/user-limits-server", () => ({ readUserLimits: async () => ({ uploadMaxMb: 100, homeQuotaMb: 10240, chatPerMinute: 0, chatPerHour: 0 }) }));
vi.mock("@/lib/hermes-dashboard-turn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-dashboard-turn")>()),
  openDashboardTurn: openTurnMock,
}));
vi.mock("@/lib/hermes-slash-exec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-slash-exec")>()),
  runHermesSlashCommand: async () => null,
}));
vi.mock("child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("child_process")>()), spawn: spawnMock }));
vi.mock("@/lib/harness/transcript-store", () => ({
  readTranscript: async () => [],
  appendTranscript: appendMock,
  clearTranscript: async () => undefined,
  noteTranscriptReset: async () => {},
  transcriptHasTurn: async () => false,
}));
vi.mock("@/lib/harness/hermes-turn-record", () => ({
  withHermesStateHome: (_home: unknown, fn: () => unknown) => fn(),
  readHermesTurn: async () => null,
  readHermesUsageMarks: async () => new Set<string>(),
  readHermesBillingProvider: async () => "",
}));
vi.mock("@/lib/hermes-model-options", () => ({
  getModelOptions: async () => null,
  cachedModelOptions: () => null,
  readCurrentFromCli: async () => ({ provider: "", model: "", reasoning: "" }),
  isAllowedProvider: () => true,
  isPairAllowed: () => true,
  shouldEnforcePairing: () => false,
}));
vi.mock("@/lib/org-mode-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-mode-server")>()),
  orgMemberStrictOf: async () => who.member,
  readOrgMode: async () => who.member !== null,
}));
vi.mock("@/lib/hermes-staff-profile", () => ({
  ensureStaffHermesProfile: async () => ({ profile: "clawbox-staff-maria", folder: "/tmp/none", home: "/tmp/none" }),
  ensurePersonHermesProfile: async () => ({ profile: "clawbox-person-maria", folder: "/tmp/none", home: "/tmp/none" }),
  staffGuardLoaded: async () => true,
  staffHermesProfilePaths: () => ({ folder: "/tmp/none" }),
}));
vi.mock("@/lib/chat-scope-server", () => ({
  transcriptKeyFor: async () => ({ ok: true, key: who.key, principal: who.session ?? { username: "owner", isOwner: true } }),
  hermesSessionFor: (_who: unknown, id: string) => id,
  noteHermesSession: vi.fn(),
}));

import { POST } from "@/app/setup-api/hermes/chat/route";

const QUESTION = "## One question for the person in this conversation (from ClawBox, not from them)";

const turn = async (body: Record<string, unknown>) => {
  const res = await POST(new Request("http://localhost/setup-api/hermes/chat", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  }));
  await res.text();
  return res.status;
};
/** Hermes taking a turn: the message goes out as a prompt (unless it answers a clarify), and `run` is what comes back. */
const hermesTurn = (run = async () => ({ text: "Hello.", reasoning: "", status: "complete" }), prompt = true) => async (req: { onPrompt?: () => void }) => ({
  sessionId: "20261111_100000_abcdef", model: "", provider: "",
  async run() {
    if (prompt) req.onPrompt?.();
    return run();
  },
  close() {},
});
const asked = () => openTurnMock.mock.lastCall?.[0] as { text: string; note?: string };
const written = () => appendMock.mock.calls.map(([record]) => record as { role: string; text: string });

beforeEach(() => {
  who.session = { username: "owner", isOwner: true };
  who.key = "desktop";
  who.member = null;
  appendMock.mockReset();
  spawnMock.mockReset();
  questionMock.mockReset().mockResolvedValue(QUESTION);
  endedMock.mockReset();
  openTurnMock.mockReset().mockImplementation(hermesTurn());
});

describe("a turn a person started", () => {
  it.each([["the owner", { username: "owner", isOwner: true }, "desktop"], ["another ClawBox user", { username: "ivan", isOwner: false }, "desktop-user-ivan"]] as const)(
    "of %s's carries the question as the box's note, and the transcript their words alone",
    async (_who, session, key) => {
      who.session = session;
      who.key = key;
      expect(await turn({ message: "What is on for today?", turnId: "turn-0001-abcd" })).toBe(200);
      expect(questionMock).toHaveBeenCalledWith({ sessionKey: key, turn: "turn-0001-abcd" });
      expect(asked()).toMatchObject({ text: "What is on for today?", note: `${QUESTION}\n\n[The person's own message follows.]` });
      expect(written().find((r) => r.role === "user")?.text).toBe("What is on for today?");
      expect(JSON.stringify(written())).not.toContain("One question");
    },
  );

  it("said in a call, it keeps the call's own note beside it", async () => {
    await turn({ message: "Blue", callerSpeaks: true });
    expect(asked().note).toMatch(/^## One question[\s\S]*\[The person's own message follows\.\]\n\n\[Said aloud/);
  });

  it.each([["there is no question", () => questionMock.mockResolvedValue(null)], ["looking for one fails", () => questionMock.mockRejectedValue(new Error("no wiki"))]])("goes as it always did when %s", async (_why, arrange) => {
    arrange();
    expect(await turn({ message: "What is on for today?" })).toBe(200);
    expect(asked()).toMatchObject({ text: "What is on for today?" });
    expect(asked()).not.toHaveProperty("note");
  });
});

describe("how the turn that carried the question ended", () => {
  let mine = { message: "What is on for today?", turnId: "" };
  const is = (asked: boolean) => [[{ sessionKey: "desktop", turn: mine.turnId, asked }]];
  // The route takes a turn's id once.
  beforeEach(() => { mine = { ...mine, turnId: crypto.randomUUID() }; });

  it("is asked once the turn was answered", async () => {
    await turn(mine);
    expect(endedMock.mock.calls).toEqual(is(true));
  });

  it("is not asked when the answer never came", async () => {
    spawnMock.mockImplementation(() => { throw new Error("no hermes here"); });
    openTurnMock.mockImplementation(hermesTurn(async () => { throw new Error("429 the model is busy"); }));
    await turn(mine);
    expect(endedMock.mock.calls).toEqual(is(false));
  });

  it("is not asked when the message answered what the assistant was waiting for, which takes no note", async () => {
    openTurnMock.mockImplementation(hermesTurn(undefined, false));
    await turn(mine);
    expect(endedMock.mock.calls).toEqual(is(false));
  });

  it("is asked when the command line answered it, which takes the note with the prompt", async () => {
    openTurnMock.mockResolvedValue(null);
    spawnMock.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from("Hello."));
        child.emit("close", 0);
      });
      return child;
    });
    await turn(mine);
    expect(JSON.stringify(spawnMock.mock.lastCall?.[1])).toContain("One question for the person");
    expect(endedMock.mock.calls).toEqual(is(true));
  });

  it("is told of no turn that carried none", async () => {
    questionMock.mockResolvedValue(null);
    await turn(mine);
    expect(endedMock).not.toHaveBeenCalled();
  });
});

describe("no question is looked for", () => {
  it("in a turn of the agent's bearer: a coding notice, the night's own session", async () => {
    who.session = null;
    for (const key of ["desktop", "prime-radiant"]) {
      who.key = key;
      await turn({ message: "[Coding run run-abc] finished." });
    }
    expect(openTurnMock).toHaveBeenCalledTimes(2);
    expect(questionMock).not.toHaveBeenCalled();
  });

  it("for a member of staff, or in a command", async () => {
    who.session = { username: "maria", isOwner: false };
    who.key = "desktop-user-maria";
    who.member = { username: "maria" };
    await turn({ message: "What is on for today?" });
    who.member = null;
    who.session = { username: "owner", isOwner: true };
    who.key = "desktop";
    await turn({ message: "/status" });
    expect(openTurnMock).toHaveBeenCalledTimes(2);
    expect(questionMock).not.toHaveBeenCalled();
  });
});
