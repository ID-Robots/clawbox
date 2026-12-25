/**
 * POST /setup-api/coding-agent/decisions/chat-answer — a tap on a decision
 * button in the owner's Telegram chat, as the harness hooks hand it over.
 *
 * Through the REAL store (src/lib/coding-decisions.ts) on a temp data folder;
 * the run engine is mocked at the function an answer calls, and every chat
 * send is a mock. Pinned: the bearer is required; only a Telegram tap from an
 * approved user of THE HARNESS IT CAME IN ON, in a private chat, answers; a
 * tap in the button's namespace is always claimed (never the model's); a bad
 * or stale button answers nothing; and a second tap changes nothing and says
 * who answered.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let dataDir = "";
vi.mock("@/lib/config-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config-store")>();
  return { ...actual, get DATA_DIR() { return dataDir; } };
});
vi.mock("@/lib/pending-actions", () => ({ pushPendingAction: vi.fn(async () => ({ id: "x", ts: 1 })) }));
// The chat leg of a NEW entry is coding-decision-telegram.test.ts's; here it is silent.
vi.mock("@/lib/owner-telegram", () => ({
  notifyOwnerTelegram: vi.fn(async () => undefined),
  readApprovedTelegramNames: vi.fn(async () => ({ "6001": "Alex" })),
}));
vi.mock("@/lib/hermes-telegram", () => ({ readHermesApprovedUsers: vi.fn(async () => [{ id: "7001", name: "Sam" }]) }));
const ownerChatIds = vi.hoisted(() => vi.fn(async (harness?: string) => (harness === "hermes" ? ["7001"] : ["6001"])));
vi.mock("@/lib/email-approval", () => ({ ownerChatIds }));
const sendOwnerTelegramText = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => true));
const sendOwnerTelegramButtons = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => true));
vi.mock("@/lib/telegram-owner-send", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/telegram-owner-send")>()),
  sendOwnerTelegramText,
  sendOwnerTelegramButtons,
}));
const engine = vi.hoisted(() => ({
  getRun: vi.fn(),
  queueRunMessage: vi.fn(),
  resumeRun: vi.fn(),
  startOrQueueRun: vi.fn(),
  answerReviewDecision: vi.fn(),
}));
vi.mock("@/lib/coding-agent", () => engine);
// The plain tap secret openDecision hands the chat leg, kept here so a test can
// tap the button the box would have sent; the store holds only its hash.
const secrets = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/coding-decision-notify", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/coding-decision-notify")>()),
  announceDecision: vi.fn(async (entry: { id: string }, secret?: string | null) => { if (secret) secrets.set(entry.id, secret); }),
}));

const MCP_TOKEN = "mcp-bearer-token-for-the-hooks-0123456789";
const RUN = "run-ab12cd34";

let POST: typeof import("@/app/setup-api/coding-agent/decisions/chat-answer/route").POST;
let store: typeof import("@/lib/coding-decisions");
let state: typeof import("@/lib/coding-decision-state");
let savedToken: string | undefined;

function post(body: unknown, auth = true): Promise<Response> {
  return POST(new Request("http://127.0.0.1/setup-api/coding-agent/decisions/chat-answer", {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${MCP_TOKEN}` } : {}) },
    body: JSON.stringify(body),
  }));
}

/** A secret no entry was sent with: the right shape, the wrong value. */
const FORGED = "ForgedSecretForgedSecret";

/** The data of the button the box sent for choice `index` of `entry`. */
const button = (entry: { id: string }, index: number) => `clawbox-decision:${entry.id}:${index}:${secrets.get(entry.id)}`;

const tap = (text: string, extra: Record<string, unknown> = {}) =>
  ({ senderId: "6001", text, channel: "telegram", harness: "openclaw", isGroup: false, ...extra });

/** The reply the background answer sends, once it has. */
async function replied(times = 1): Promise<{ to: string; text: string; harness: unknown }> {
  await vi.waitFor(() => expect(sendOwnerTelegramText).toHaveBeenCalledTimes(times), { timeout: 5_000, interval: 10 });
  const [to, text, opts] = sendOwnerTelegramText.mock.calls[times - 1] as [string, string, { harness?: string }];
  return { to, text, harness: opts?.harness };
}

function openMergeEntry() {
  const entry = store.openDecision(state.reviewDecision({
    runId: RUN, projectId: "site", prNumber: 12, base: "main", round: 1, maxRounds: 3, reason: "reviewClean",
  }));
  if (!entry) throw new Error("no entry");
  return entry;
}

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-decision-chat-"));
  savedToken = process.env.CLAWBOX_MCP_TOKEN;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  vi.resetModules();
  vi.clearAllMocks();
  secrets.clear();
  engine.answerReviewDecision.mockResolvedValue({ ok: true, detail: "Merged pull request #12." });
  ({ POST } = await import("@/app/setup-api/coding-agent/decisions/chat-answer/route"));
  store = await import("@/lib/coding-decisions");
  state = await import("@/lib/coding-decision-state");
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (savedToken === undefined) delete process.env.CLAWBOX_MCP_TOKEN;
  else process.env.CLAWBOX_MCP_TOKEN = savedToken;
});

describe("who may call it", () => {
  it("requires the bearer", async () => {
    const entry = openMergeEntry();
    const res = await post(tap(`callback_data: ${button(entry, 0)}`), false);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ handled: false });
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });

  it("refuses a coding run's own token, even with the button's secret; the hooks' bearer answers the same tap (TASK-3780)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-decision-chat-root-"));
    const savedRoot = process.env.CLAWBOX_ROOT;
    process.env.CLAWBOX_ROOT = root;
    try {
      vi.resetModules();
      const { ensureMcpRunTokenFile } = await import("@/lib/mcp-token");
      ({ POST } = await import("@/app/setup-api/coding-agent/decisions/chat-answer/route"));
      store = await import("@/lib/coding-decisions");
      state = await import("@/lib/coding-decision-state");
      const runToken = fs.readFileSync(ensureMcpRunTokenFile(), "utf8").trim();
      const entry = openMergeEntry();
      const res = await POST(new Request("http://127.0.0.1/setup-api/coding-agent/decisions/chat-answer", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${runToken}` },
        body: JSON.stringify(tap(`callback_data: ${button(entry, 0)}`)),
      }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ handled: false });
      expect(store.getDecision(entry.id)?.status).toBe("open");
      expect(ownerChatIds).not.toHaveBeenCalled();

      expect(await (await post(tap(`callback_data: ${button(entry, 0)}`))).json()).toEqual({ handled: true, outcome: "answer" });
      await replied();
      expect(engine.answerReviewDecision).toHaveBeenCalledWith(RUN, "mergeNow", "the owner");
    } finally {
      if (savedRoot === undefined) delete process.env.CLAWBOX_ROOT;
      else process.env.CLAWBOX_ROOT = savedRoot;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves ordinary conversation, other channels and unknown harnesses alone", async () => {
    expect(await (await post(tap("merge it please"))).json()).toEqual({ handled: false });
    expect(await (await post(tap("clawbox-decision:dec-abcd1234:0", { channel: "whatsapp" }))).json()).toEqual({ handled: false });
    expect(await (await post(tap("clawbox-decision:dec-abcd1234:0", { harness: "other" }))).json()).toEqual({ handled: false });
    expect(ownerChatIds).not.toHaveBeenCalled();
  });
});

describe("the owner's tap", () => {
  it("answers at once, then carries the answer out and says so in the chat — recorded as the owner, via Telegram, by name", async () => {
    const entry = openMergeEntry();
    const res = await post(tap(`callback_data: ${button(entry, 0)}`));
    expect(await res.json()).toEqual({ handled: true, outcome: "answer" });
    const r = await replied();
    expect(r).toEqual({
      to: "6001",
      text: `You chose "Merge now" for run ${RUN}. Merged pull request #12.`,
      harness: "openclaw",
    });
    expect(engine.answerReviewDecision).toHaveBeenCalledWith(RUN, "mergeNow", "the owner");
    const closed = store.getDecision(entry.id);
    expect(closed?.status).toBe("closed");
    expect(closed?.answer).toMatchObject({ choiceId: "mergeNow", by: "owner", via: "telegram", name: "Alex" });
    expect(ownerChatIds).toHaveBeenCalledWith("openclaw");
  });

  it("a second tap changes nothing and says who answered, and when", async () => {
    const entry = openMergeEntry();
    await post(tap(`callback_data: ${button(entry, 0)}`));
    await replied(1);
    const res = await post(tap(`callback_data: ${button(entry, 1)}`));
    expect(await res.json()).toEqual({ handled: true, outcome: "answer" });
    const r = await replied(2);
    expect(r.text).toMatch(new RegExp(`^The decision for run ${RUN} was already answered by Alex in Telegram on .+: "Merge now"\\. Your tap changed nothing\\.$`));
    expect(engine.answerReviewDecision).toHaveBeenCalledTimes(1);
    expect(store.getDecision(entry.id)?.answer?.choiceId).toBe("mergeNow");
  });

  it("on Hermes, is weighed against HERMES' approved users and answered on Hermes' bot", async () => {
    const entry = openMergeEntry();
    // The OpenClaw owner's id is nobody on Hermes' bot.
    expect(await (await post(tap(button(entry, 0), { harness: "hermes" }))).json())
      .toEqual({ handled: true, outcome: "not_owner" });
    expect(store.getDecision(entry.id)?.status).toBe("open");
    sendOwnerTelegramText.mockClear();
    expect(await (await post(tap(button(entry, 0), { harness: "hermes", senderId: "7001", chatId: "7001" }))).json())
      .toEqual({ handled: true, outcome: "answer" });
    const r = await replied();
    expect(r.to).toBe("7001");
    expect(r.harness).toBe("hermes");
    expect(ownerChatIds).toHaveBeenCalledWith("hermes");
    expect(store.getDecision(entry.id)?.answer).toMatchObject({ choiceId: "mergeNow", via: "telegram", name: "Sam" });
  });

  it("an answer whose effect failed re-opens the entry and says so", async () => {
    engine.answerReviewDecision.mockResolvedValue({ ok: false, detail: "The pull request has a conflict." });
    const entry = openMergeEntry();
    await post(tap(button(entry, 0)));
    const r = await replied();
    expect(r.text).toBe(`You chose "Merge now" for run ${RUN}. It did not go through: The pull request has a conflict. The decision is open again in the Coding Agent's inbox.`);
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });
});

describe("refused, and still claimed", () => {
  it("a stranger: nothing answered, told so", async () => {
    const entry = openMergeEntry();
    const res = await post(tap(`callback_data: ${button(entry, 0)}`, { senderId: "9999" }));
    expect(await res.json()).toEqual({ handled: true, outcome: "not_owner" });
    const r = await replied();
    expect(r.to).toBe("9999");
    expect(r.text).toBe("Only the owner of this ClawBox can answer its decisions.");
    expect(engine.answerReviewDecision).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });

  it("a group chat, even the owner's: nothing answered", async () => {
    const entry = openMergeEntry();
    expect(await (await post(tap(`callback_data: ${button(entry, 0)}`, { isGroup: true }))).json())
      .toEqual({ handled: true, outcome: "group" });
    expect(await (await post(tap(button(entry, 0), { harness: "hermes", senderId: "7001", chatId: "-100200" }))).json())
      .toEqual({ handled: true, outcome: "group" });
    await replied(2);
    expect(engine.answerReviewDecision).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });

  it("a bad id: malformed, unknown, or a choice the entry does not have", async () => {
    const entry = openMergeEntry();
    expect(await (await post(tap("callback_data: clawbox-decision:../../etc"))).json()).toEqual({ handled: true, outcome: "answer" });
    expect((await replied(1)).text).toBe("That button is not one this ClawBox knows. Open the Coding Agent app to answer.");
    await post(tap(`callback_data: clawbox-decision:dec-zzzzzzzz:0:${FORGED}`));
    expect((await replied(2)).text).toBe("That decision is no longer in the Coding Agent's inbox.");
    await post(tap(`callback_data: ${button(entry, 7)}`));
    expect((await replied(3)).text).toBe("That button is no longer one of this decision's choices. Open the Coding Agent app to answer.");
    expect(engine.answerReviewDecision).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });

  it("a forged tap — the bearer and the owner's own sender id, but not the button the box sent — answers nothing", async () => {
    const entry = openMergeEntry();
    // The shape before the secret, and the right shape with a made-up secret.
    await post(tap(`callback_data: clawbox-decision:${entry.id}:0`));
    expect((await replied(1)).text).toBe("That button is not one this ClawBox knows. Open the Coding Agent app to answer.");
    expect(await (await post(tap(`callback_data: clawbox-decision:${entry.id}:0:${FORGED}`))).json()).toEqual({ handled: true, outcome: "answer" });
    expect((await replied(2)).text).toBe("That button is not one this ClawBox sent for that decision. Open the Coding Agent app to answer.");
    expect(engine.answerReviewDecision).not.toHaveBeenCalled();
    expect(store.getDecision(entry.id)?.status).toBe("open");
  });

  it("keeps only the secret's hash on the entry, never the secret", async () => {
    const entry = openMergeEntry();
    const secret = secrets.get(entry.id)!;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{24}$/);
    const { hashDecisionTapSecret } = await import("@/lib/coding-decision-notify");
    expect(store.getDecision(entry.id)?.tapHash).toBe(hashDecisionTapSecret(secret));
    expect(fs.readFileSync(store.decisionsPath(), "utf-8")).not.toContain(secret);
    expect(Buffer.byteLength(button(entry, 1))).toBeLessThanOrEqual(64);
  });

  it("a tap on a choice that needs typed words answers nothing", async () => {
    const entry = store.openDecision(state.runQuestionDecision({ runId: RUN, projectId: "site", text: "Which port?" }));
    await post(tap(button(entry!, 0)));
    expect((await replied()).text).toBe("That answer needs your own words: type it in the Coding Agent app, or tell your assistant.");
    expect(store.getDecision(entry!.id)?.status).toBe("open");
  });

  it("past the per-sender budget, a tap is still claimed but not answered", async () => {
    for (let i = 0; i < 30; i++) await post(tap(`callback_data: clawbox-decision:dec-zzzzzzzz:0:${FORGED}`));
    await replied(30);
    expect(await (await post(tap(`callback_data: clawbox-decision:dec-zzzzzzzz:0:${FORGED}`))).json()).toEqual({ handled: true, outcome: "answer" });
    await new Promise((r) => setTimeout(r, 50));
    expect(sendOwnerTelegramText).toHaveBeenCalledTimes(30);
  });
});
