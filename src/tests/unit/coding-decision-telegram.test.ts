/**
 * The decision inbox's chat leg (src/lib/coding-decision-notify.ts): ONE
 * Telegram message per new entry, with the entry's choices as one row of
 * buttons, through the shared fan-out (src/lib/owner-telegram.ts) and its new
 * `buttons` option — the Bot API with the harness's own token on BOTH
 * editions, plain text where buttons cannot go.
 *
 * Every channel is mocked: the Bot API is a stubbed `fetch`, `hermes send` is
 * a mock, and the tokens are placeholders shaped like Telegram's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecisionEntry } from "@/lib/coding-decision-state";

const configGet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: configGet,
}));

const pushPendingAction = vi.hoisted(() => vi.fn(async () => ({ id: "x", ts: 1 })));
vi.mock("@/lib/pending-actions", () => ({ pushPendingAction }));

const getActiveHarness = vi.hoisted(() => vi.fn());
vi.mock("@/lib/harness", () => ({
  getActiveHarness,
  getActiveHarnessSource: vi.fn(async () => ({ active: "openclaw", defaulted: false, edition: "openclaw", locked: true })),
  getEdition: vi.fn(() => "openclaw"),
}));

const readHermesApprovedUsers = vi.hoisted(() => vi.fn());
const notifyHermesTelegramUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/hermes-telegram", () => ({ readHermesApprovedUsers, notifyHermesTelegramUser }));

const readTelegramAllowFrom = vi.hoisted(() => vi.fn());
vi.mock("@/lib/openclaw-config", () => ({ readTelegramAllowFrom, readConfigStrict: vi.fn(async () => ({})) }));

const readActiveTelegramBot = vi.hoisted(() => vi.fn());
vi.mock("@/lib/telegram-bot-identity", () => ({ readActiveTelegramBot }));

// The phone leg (TASK-3704); src/tests/unit/web-push.test.ts covers the send itself.
const notifyOwnerPhones = vi.hoisted(() => vi.fn());
vi.mock("@/lib/web-push", () => ({ notifyOwnerPhones }));

const getRun = vi.hoisted(() => vi.fn<(id: string) => { title?: string; task?: string; reviewOf?: string } | null>(() => null));
vi.mock("@/lib/coding-agent", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-agent")>()), getRun }));

const loadBoard = vi.hoisted(() => vi.fn<(id: string) => { title?: string } | null>(() => null));
vi.mock("@/lib/coding-team-board", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/coding-team-board")>()), loadBoard }));

import { announceDecision, announceDecisionClosed, decisionChatMessage } from "@/lib/coding-decision-notify";
import { fixRoundsOutDecision, normalizeOpenDecision, reviewDecision, runQuestionDecision, teamFixRoundsOutDecision, teamQuestionDecision, teamUnlandedDecision } from "@/lib/coding-decision-state";

const TOKEN = "123456:AAbbCCddEEffGG-hh_ii";
const SECRET_QUESTION = "Should I paste the key sk-live-DO-NOT-LEAK into config.js?";

function entry(input = reviewDecision({
  runId: "run-k3x9q2ab", projectId: "site", prNumber: 12, base: "main", round: 1, maxRounds: 3, reason: "reviewClean",
}), over: Partial<DecisionEntry> = {}): DecisionEntry {
  const fields = normalizeOpenDecision(input);
  if (!fields) throw new Error("not an entry");
  return { ...fields, id: "dec-abcd1234", createdAt: 1_700_000_000_000, ...over };
}

interface Sent { url: string; body: { chat_id: string; text: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } } }

/** The Bot API, recorded. `refuseButtons` answers 400 to a message that carries a keyboard. */
function stubTelegram(opts: { refuseButtons?: boolean } = {}): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Sent["body"];
    sent.push({ url: String(url), body });
    const refused = opts.refuseButtons && body.reply_markup !== undefined;
    return new Response(JSON.stringify({ ok: !refused }), { status: refused ? 400 : 200 });
  }));
  return sent;
}

const saved = process.env.CLAWBOX_CODING_AGENT_TELEGRAM;

beforeEach(() => {
  delete process.env.CLAWBOX_CODING_AGENT_TELEGRAM;
  configGet.mockReset().mockResolvedValue(undefined);
  pushPendingAction.mockClear();
  getActiveHarness.mockReset().mockResolvedValue("openclaw");
  readHermesApprovedUsers.mockReset().mockResolvedValue([]);
  notifyHermesTelegramUser.mockReset().mockResolvedValue(true);
  readTelegramAllowFrom.mockReset().mockResolvedValue(["6001"]);
  readActiveTelegramBot.mockReset().mockResolvedValue({ token: TOKEN, known: true });
  notifyOwnerPhones.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (saved === undefined) delete process.env.CLAWBOX_CODING_AGENT_TELEGRAM;
  else process.env.CLAWBOX_CODING_AGENT_TELEGRAM = saved;
});

/** The entry's tap secret, as openDecision hands it over (newDecisionTapSecret). */
const SECRET = "AbCdEfGhIjKlMnOp_-0123Yz";

const MERGE_ROW = [
  { text: "Merge now", callback_data: `clawbox-decision:dec-abcd1234:0:${SECRET}` },
  { text: "Leave it open", callback_data: `clawbox-decision:dec-abcd1234:1:${SECRET}` },
];

describe("a new entry on OpenClaw", () => {
  it("is ONE Telegram message with the choices as one row of buttons, recommended first, beside the desktop card", async () => {
    const sent = stubTelegram();
    await announceDecision(entry(), SECRET);
    expect(pushPendingAction).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(sent[0].body.chat_id).toBe("6001");
    expect(sent[0].body.text).toContain("The pull request #12 of run run-k3x9q2ab is green");
    expect(sent[0].body.text).toContain("Merging lands the run's work on main.");
    expect(sent[0].body.reply_markup).toEqual({ inline_keyboard: [MERGE_ROW] });
    expect(readActiveTelegramBot).toHaveBeenCalledWith("openclaw");
  });

  it("a change stopped at the fix-round cap carries One more round and Leave, in the box's own words (TASK-3449)", async () => {
    const sent = stubTelegram();
    await announceDecision(entry(fixRoundsOutDecision({ runId: "run-k3x9q2ab", projectId: "site", rounds: 2, max: 2 })), SECRET);
    await announceDecision(entry(teamFixRoundsOutDecision({ teamId: "team-k3x9q2ab", projectId: "site", taskId: "t2", rounds: 2, max: 2 })), SECRET);
    expect(sent).toHaveLength(2);
    expect(sent[0].body.text).toContain("Run run-k3x9q2ab stopped at the fix-round cap: 2 fix rounds of 2 did not clear it.");
    expect(sent[1].body.text).toContain("Coding team team-k3x9q2ab stopped at the fix-round cap: task t2 used 2 fix rounds of 2");
    for (const one of sent) {
      expect(one.body.reply_markup).toEqual({ inline_keyboard: [[
        { text: "One more round", callback_data: `clawbox-decision:dec-abcd1234:0:${SECRET}` },
        { text: "Leave it to me", callback_data: `clawbox-decision:dec-abcd1234:1:${SECRET}` },
      ]] });
    }
  });

  it("falls back to plain text that says where to answer when the buttons are refused", async () => {
    const sent = stubTelegram({ refuseButtons: true });
    await announceDecision(entry(), SECRET);
    expect(sent).toHaveLength(2);
    expect(sent[1].body.reply_markup).toBeUndefined();
    expect(sent[1].body.text).toContain("Choices: Merge now · Leave it open.");
    expect(sent[1].body.text).toContain("Answer in the Coding Agent app, or tell your assistant what you choose.");
  });

  it("with no bot connected, is the desktop card alone — no send, no error", async () => {
    const sent = stubTelegram();
    readActiveTelegramBot.mockResolvedValue({ token: null, known: true });
    await expect(announceDecision(entry(), SECRET)).resolves.toBeUndefined();
    expect(pushPendingAction).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
  });

  it("never rejects, whatever the channel throws — each failure on its own", async () => {
    // The bot lookup fails, the harness is found: the lookup was reached.
    stubTelegram();
    readActiveTelegramBot.mockRejectedValue(new Error("EACCES"));
    await expect(announceDecision(entry(), SECRET)).resolves.toBeUndefined();
    expect(readActiveTelegramBot).toHaveBeenCalled();
    expect(pushPendingAction).toHaveBeenCalledTimes(1);
    // The harness cannot be read.
    vi.clearAllMocks();
    getActiveHarness.mockRejectedValue(new Error("lock unreadable"));
    await expect(announceDecision(entry(), SECRET)).resolves.toBeUndefined();
    expect(pushPendingAction).toHaveBeenCalledTimes(1);
    // The desktop post fails: the chat leg still goes.
    vi.clearAllMocks();
    getActiveHarness.mockResolvedValue("openclaw");
    readActiveTelegramBot.mockResolvedValue({ token: TOKEN, known: true });
    const sent = stubTelegram();
    vi.mocked(pushPendingAction).mockRejectedValueOnce(new Error("ring full"));
    await expect(announceDecision(entry(), SECRET)).resolves.toBeUndefined();
    expect(sent).toHaveLength(1);
  });
});

describe("a new entry on Hermes", () => {
  beforeEach(() => {
    getActiveHarness.mockResolvedValue("hermes");
    readHermesApprovedUsers.mockResolvedValue([{ id: "7001", name: "Sam" }]);
  });

  it("goes through the Bot API with Hermes' OWN token, since `hermes send` cannot carry buttons", async () => {
    const sent = stubTelegram();
    await announceDecision(entry(), SECRET);
    expect(readActiveTelegramBot).toHaveBeenCalledWith("hermes");
    expect(notifyHermesTelegramUser).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0].body.chat_id).toBe("7001");
    expect(sent[0].body.reply_markup).toEqual({ inline_keyboard: [MERGE_ROW] });
  });

  it("falls back to `hermes send` in plain text when Hermes' token cannot be read", async () => {
    const sent = stubTelegram();
    readActiveTelegramBot.mockResolvedValue({ token: null, known: false });
    await announceDecision(entry(), SECRET);
    expect(sent).toHaveLength(0);
    expect(notifyHermesTelegramUser).toHaveBeenCalledTimes(1);
    const [to, text] = notifyHermesTelegramUser.mock.calls[0] as [string, string];
    expect(to).toBe("7001");
    expect(text).toContain("Answer in the Coding Agent app, or tell your assistant what you choose.");
  });

  it("with nobody paired, sends nothing and does not fail", async () => {
    const sent = stubTelegram();
    readHermesApprovedUsers.mockResolvedValue([]);
    await expect(announceDecision(entry(), SECRET)).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(notifyHermesTelegramUser).not.toHaveBeenCalled();
    expect(pushPendingAction).toHaveBeenCalledTimes(1);
  });
});

describe("the owner's switch for the Coding Agent's Telegram notices", () => {
  it("off in the environment: desktop only, on either edition", async () => {
    process.env.CLAWBOX_CODING_AGENT_TELEGRAM = "off";
    const sent = stubTelegram();
    await announceDecision(entry(), SECRET);
    getActiveHarness.mockResolvedValue("hermes");
    readHermesApprovedUsers.mockResolvedValue([{ id: "7001" }]);
    await announceDecision(entry(), SECRET);
    expect(sent).toHaveLength(0);
    expect(notifyHermesTelegramUser).not.toHaveBeenCalled();
    expect(pushPendingAction).toHaveBeenCalledTimes(2);
  });

  it("off as the preference: desktop only", async () => {
    configGet.mockImplementation(async (key: string) => (key === "pref:ui_coding_agent_telegram_notify" ? false : undefined));
    const sent = stubTelegram();
    await announceDecision(entry(), SECRET);
    expect(sent).toHaveLength(0);
    expect(pushPendingAction).toHaveBeenCalledTimes(1);
  });
});

describe("an entry about a run that has a title (TASK-4089)", () => {
  afterEach(() => { getRun.mockReset().mockReturnValue(null); });

  it("names a look at another run by that run's title, as the inbox does", async () => {
    getRun.mockImplementation((id) => (id === "run-a1b2c3d4" ? { title: "Login remembers you", task: "Do it." } : { reviewOf: "run-a1b2c3d4", task: "DO-NOT-LEAK" }));
    const sent = stubTelegram();
    await announceDecision(entry(runQuestionDecision({ runId: "run-k3x9q2ab", projectId: "site", text: SECRET_QUESTION })));
    expect((pushPendingAction.mock.calls as unknown as Array<[{ title?: string }]>)[0][0].title).toBe("Login remembers you");
    expect(sent[0].body.text).toContain('run "Login remembers you" (run-k3x9q2ab)');
  });

  it("names it by that title, in quotes beside its id, on the desktop and in Telegram, whoever asks", async () => {
    getRun.mockReturnValue({ title: "Login remembers you", task: "TASK-12: DO-NOT-LEAK" });
    const sent = stubTelegram();
    await announceDecision(entry(), SECRET);
    await announceDecision(entry(runQuestionDecision({ runId: "run-k3x9q2ab", projectId: "site", text: SECRET_QUESTION })));
    const told = [...sent.map((s) => s.body.text), ...(pushPendingAction.mock.calls as unknown as Array<[{ message: string; title: string }]>).map(([n]) => { expect(n.title).toBe("Login remembers you"); return n.message; })];
    expect(told).toHaveLength(4);
    for (const text of told) {
      expect(text).toContain('run "Login remembers you" (run-k3x9q2ab)');
      expect(text).not.toContain("DO-NOT-LEAK");
    }
  });

  it("names what is asked by the team where it is about one of a team's runs, whoever asks: a run of a team has no title of its own", async () => {
    loadBoard.mockReturnValue({ title: "The shop opens" });
    const sent = stubTelegram(), both = { teamId: "team-k3x9q2ab", projectId: "site", runId: "run-k3x9q2ab" };
    const unlanded = entry(teamUnlandedDecision({ ...both, branch: "clawbox/run-k3x9q2ab" }));
    await announceDecision(unlanded, SECRET);
    await announceDecisionClosed({ ...unlanded, status: "closed", closedReason: "superseded" });
    await announceDecision(entry(teamQuestionDecision({ ...both, taskId: "t1", text: SECRET_QUESTION })));
    const notices = (pushPendingAction.mock.calls as unknown as Array<[{ message: string; title: string }]>).map(([n]) => n);
    expect(notices.map((n) => n.title)).toEqual(["The shop opens", "The shop opens", "The shop opens"]);
    for (const text of [...sent.map((s) => s.body.text), ...notices.map((n) => n.message)]) expect(text).toContain('team "The shop opens" (team-k3x9q2ab)');
    loadBoard.mockReset().mockReturnValue(null);
  });

  it("names it by its id alone when it has none, never by its brief, and when the record cannot be read", async () => {
    getRun.mockReturnValueOnce({ task: "TASK-12: DO-NOT-LEAK" });
    const sent = stubTelegram();
    await announceDecision(entry(), SECRET);
    getRun.mockImplementation(() => { throw new Error("no store"); });
    await announceDecision(entry(), SECRET);
    for (const s of sent) expect(s.body.text).toContain("of run run-k3x9q2ab is green");
    expect(sent).toHaveLength(2);
  });
});

describe("an entry the agent asked", () => {
  const question = () => entry(runQuestionDecision({ runId: "run-k3x9q2ab", projectId: "site", text: SECRET_QUESTION }));

  it("is a fixed sentence naming the run — no model words, no buttons — on OpenClaw", async () => {
    const sent = stubTelegram();
    await announceDecision(question());
    expect(sent).toHaveLength(1);
    expect(sent[0].body.reply_markup).toBeUndefined();
    expect(sent[0].body.text).toContain("run run-k3x9q2ab");
    expect(sent[0].body.text).not.toContain("DO-NOT-LEAK");
    expect(sent[0].body.text).not.toContain("config.js");
  });

  it("and the same on Hermes, through `hermes send`", async () => {
    getActiveHarness.mockResolvedValue("hermes");
    readHermesApprovedUsers.mockResolvedValue([{ id: "7001" }]);
    const sent = stubTelegram();
    await announceDecision(question());
    expect(sent).toHaveLength(0);
    const [, text] = notifyHermesTelegramUser.mock.calls[0] as [string, string];
    expect(text).toContain("run run-k3x9q2ab");
    expect(text).not.toContain("DO-NOT-LEAK");
  });
});

describe("once per entry", () => {
  it("an entry re-opened because its answer failed is not said in chat again — the desktop card only", async () => {
    const sent = stubTelegram();
    const reopened = entry(undefined, {
      answer: { choiceId: "mergeNow", text: null, by: "owner", via: "telegram", name: null, at: 1_700_000_100_000 },
      outcome: { ok: false, detail: "GitHub said no.", at: 1_700_000_100_500 },
    });
    await announceDecision(reopened);
    expect(pushPendingAction).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
    expect(notifyOwnerPhones).not.toHaveBeenCalled();
  });
});

describe("the phone leg (TASK-3704)", () => {
  it("pushes a new entry to the owner's phones by its id alone, beside the chat and the desktop", async () => {
    const sent = stubTelegram();
    await announceDecision(entry(runQuestionDecision({ runId: "run-k3x9q2ab", projectId: "site", text: SECRET_QUESTION })), SECRET);
    expect(notifyOwnerPhones).toHaveBeenCalledTimes(1);
    expect(notifyOwnerPhones).toHaveBeenCalledWith("decision", "dec-abcd1234");
    expect(JSON.stringify(notifyOwnerPhones.mock.calls)).not.toContain("DO-NOT-LEAK");
    expect(sent).toHaveLength(1);
  });

  it("is not behind the Telegram switch, and a push that fails costs neither the entry's other notices nor the caller", async () => {
    process.env.CLAWBOX_CODING_AGENT_TELEGRAM = "off";
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    await announceDecision(entry(), SECRET);
    expect(notifyOwnerPhones).toHaveBeenCalledWith("decision", "dec-abcd1234");

    delete process.env.CLAWBOX_CODING_AGENT_TELEGRAM;
    notifyOwnerPhones.mockRejectedValue(new Error("no internet"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sent = stubTelegram();
    await expect(announceDecision(entry(), SECRET)).resolves.toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(pushPendingAction).toHaveBeenCalledTimes(2);
  });
});

describe("the buttons", () => {
  it("leave out a choice a tap cannot answer, keep every other choice's index, and stay under 64 bytes", () => {
    const withReply = entry({
      key: "test:reply", kind: "question", reason: "teamQuestion", ask: "Which branch should the team land on?",
      unblocks: "The team waits for it.", askedBy: "box", freeText: true,
      choices: [{ id: "reply", label: "Reply", recommended: true }, { id: "leave", label: "Leave it" }],
    });
    const msg = decisionChatMessage(withReply, SECRET);
    expect(msg.buttons).toEqual([{ text: "Leave it", callback_data: `clawbox-decision:dec-abcd1234:1:${SECRET}` }]);
    expect(msg.text).toContain("A typed answer goes in the Coding Agent app.");
    for (const b of decisionChatMessage(entry(), SECRET).buttons) expect(Buffer.byteLength(b.callback_data)).toBeLessThan(64);
  });
});
