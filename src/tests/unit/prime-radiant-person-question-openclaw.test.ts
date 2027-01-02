/**
 * An open question's whole way to a person on OpenClaw, with nothing of ours
 * replaced: the night's batch, the assistant's `cannot`, two days of silence,
 * then the turns of a person through the plugin's own hooks and the real
 * person-question route behind them, over a real vault, settings file, config
 * store and state database. Only the clock, the network between the two and the
 * core are the test's.
 */
import fs from "fs";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const box = vi.hoisted(() => {
  const root = `${process.env.TMPDIR || "/tmp"}/prime-radiant-openclaw-${process.pid}`;
  Object.assign(process.env, { CLAWBOX_ROOT: root, CLAWBOX_USER: "maria", CLAWBOX_MCP_TOKEN: "test-bearer-0123456789", OPENCLAW_HOME: `${root}/home` });
  return { root };
});

import plugin from "../../../scripts/openclaw-plugins/clawbox-prime-radiant-question/index.mjs";
import { POST } from "@/app/setup-api/prime-radiant/person-question/route";
import { openclawUserMainKey } from "@/lib/chat-scope";
import { deletePage, fileAsSaid, fileYes, MORNING, pageSays, rewordSide, setOutbound, twoOpenQuestions, TWO_DAYS_LATER } from "../helpers/prime-radiant-person-story";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const MAIN = "agent:main:main";
const TAB = "agent:main:clawbox-m1abc";
const BOB = openclawUserMainKey(MAIN, "bob");
const HOUR = 3_600_000;

type Hook = (event: unknown, ctx: unknown) => Promise<{ appendSystemContext?: string } | undefined>;
const hooks = new Map<string, Hook>();
let sent = 0;
let items: { lamp: string; stove: string };

/** One message of a person's as the core runs it; `end`: how the run ended (an answer, unless said). What the agent was told. */
async function turn(sessionKey: string, options: { key?: string; end?: Record<string, unknown> | null } = {}): Promise<string | undefined> {
  const runId = options.key ?? `run-${++sent}`;
  const message = { role: "user", content: "What is on for today?" };
  const ctx = { trigger: "user", channel: "webchat", messageProvider: "webchat", sessionKey, runId, modelProviderId: "clawai" };
  const built = await hooks.get("before_prompt_build")?.({ currentUserMessage: message.content, currentUserMessageId: `${runId}:user`, messages: [] }, ctx);
  if (options.end !== null) {
    await hooks.get("agent_end")?.({ success: true, messages: [message, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Nothing today." }] }], ...options.end }, ctx);
  }
  return built?.appendSystemContext;
}

beforeEach(async () => {
  fs.rmSync(box.root, { recursive: true, force: true });
  fs.mkdirSync(path.join(box.root, "data"), { recursive: true });
  fs.writeFileSync(path.join(box.root, "data", "config.json"), JSON.stringify({ clawbox_users: [{ username: "bob", createdAt: "2026-01-01T00:00:00.000Z", sv: "0123456789abcdef" }], ui_language_by_user: { bob: "de" } }));
  vi.stubEnv("PRIME_RADIANT_DIR", path.join(box.root, "data", "prime-radiant"));
  vi.useFakeTimers({ toFake: ["Date"], now: MORNING });
  // The gateway's HTTP call lands in the route itself, bearer and all.
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    expect(new URL(url).pathname).toBe("/setup-api/prime-radiant/person-question");
    return POST(new Request(url, init));
  });
  hooks.clear();
  plugin.register({ on: (name: string, fn: Hook) => hooks.set(name, fn) });
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  fs.rmSync(box.root, { recursive: true, force: true });
});

describe("what the assistant could not settle, on OpenClaw", () => {
  it("is asked of the page's owner with the switch on, once that day over all their chats, and the one it left after two days", async () => {
    items = await twoOpenQuestions("maria");
    // Off, as it is by default.
    expect(await turn(MAIN)).toBeUndefined();
    setOutbound(true);
    const asked = await turn(MAIN);
    expect(asked).toContain("## One question for the person in this conversation");
    expect(asked).toContain(`Question: ${JSON.stringify("Still true? “The lamp needs two keys.” (The lamp)")}`);
    expect(asked).toContain(items.lamp);
    // The same day: nothing in another chat, and in this one only which question is open.
    expect(await turn(TAB)).toBeUndefined();
    expect(await turn(MAIN)).toMatch(/^## The question you asked earlier[\s\S]*Do not ask it again/);
    expect(await turn(BOB)).toBeUndefined();
    // The next day the other one is still the assistant's; two days after it was sent it is a person's.
    vi.setSystemTime(MORNING.getTime() + 24 * HOUR);
    expect(await turn(TAB)).toBeUndefined();
    vi.setSystemTime(TWO_DAYS_LATER);
    expect(await turn(TAB)).toContain(`Question: ${JSON.stringify("Still true? “The stove needs two keys.” (The stove)")}`);
    setOutbound(false);
    for (const chat of [MAIN, TAB]) expect(await turn(chat)).toBeUndefined();
  });

  it("is asked of another user of the box in their own chat and language", async () => {
    items = await twoOpenQuestions("Bob");
    setOutbound(true);
    expect(await turn(MAIN)).toBeUndefined();
    expect(await turn(BOB)).toContain("Stimmt das noch? „The lamp needs two keys.“ (The lamp)");
  });

  it("is asked of them by the agent that is theirs (TASK-4317), and by no other person's", async () => {
    items = await twoOpenQuestions("Bob");
    setOutbound(true);
    expect(await turn("agent:clawbox-person-maria:clawbox-user-bob")).toBeUndefined();
    expect(await turn("agent:clawbox-person-bob:clawbox-user-bob")).toContain("(The lamp)");
  });

  it("is never turned into the other side's once its page is gone: the later turn settles nothing, and that side's owner is asked", async () => {
    items = await twoOpenQuestions("maria", "Bob");
    setOutbound(true);
    expect(await turn(MAIN)).toContain(`"${items.lamp}", action pick, candidate 1, confirm true`);
    expect(await turn(MAIN)).toContain(`"${items.lamp}", action pick, candidate 1, confirm true`);
    deletePage("lamp");
    const later = await turn(MAIN);
    expect(later).toContain(`(review item ${items.lamp}). The wiki has changed since`);
    expect(later).not.toMatch(/action pick|own_answer|confirm true/);
    const bobs = await turn(BOB);
    expect(bobs).toContain("Stimmt das noch? „The lamp needs three keys.“ (Notes on the lamp)");
    expect(bobs).toContain(`"${items.lamp}", action pick, candidate 2, confirm true`);
    expect((await fileYes(items.lamp, 2)).item).toMatchObject({ status: "resolved", resolution: { by: "owner", via: "assistant" } });
    for (const chat of [MAIN, BOB]) expect(await turn(chat)).toBeUndefined();
  });

  it("is asked about the side that still stands once the other was reworded, with a yes that leaves the new words alone, on every later turn", async () => {
    items = await twoOpenQuestions("maria", "Bob");
    setOutbound(true);
    await rewordSide("lamp", false, "maria", "The lamp opens with one key.");
    expect(await turn(MAIN)).toBeUndefined();
    const yes = `- Yes: prime_radiant_claim_verify with id "acme-sales/lamp/b", page "concepts/lamp-notes.md", confirm true, then prime_radiant_review_resolve with id "${items.lamp}", action dismiss, confirm true.`;
    // Its first turn fails; the next one asks the same, and the one after knows it is open still.
    const bobs = [await turn(BOB, { end: { messages: [{ role: "assistant", stopReason: "error", content: [] }] } }), await turn(BOB)];
    for (const told of bobs) {
      expect(told).toContain("Stimmt das noch? „The lamp needs three keys.“ (Notes on the lamp)");
      expect(told).toContain('"answers":[{"number":2,"text":"The lamp needs three keys."}]');
      expect(told).toContain(yes);
      expect(told).not.toMatch(/two keys|one key|action pick|own_answer/);
    }
    const later = await turn(BOB);
    expect(later).toMatch(/^## The question you asked earlier/);
    expect(later).toContain(yes);
    expect(await fileAsSaid(later, "Yes")).toEqual(["claim_verify", "action dismiss"]);
    expect(pageSays("lamp")).toContain("The lamp opens with one key.");
    expect(pageSays("lamp")).not.toContain("status: verified");
    expect(pageSays("lamp-notes")).toContain("status: verified");
    for (const chat of [MAIN, BOB]) expect(await turn(chat)).toBeUndefined();
  });

  it("is withdrawn when the other side was reworded after it was asked: its yes was to be a pick", async () => {
    items = await twoOpenQuestions("maria", "Bob");
    setOutbound(true);
    expect(await turn(MAIN)).toContain(`"${items.lamp}", action pick, candidate 1, confirm true`);
    await rewordSide("lamp", true, "Bob", "The lamp opens with one key.");
    const later = await turn(MAIN);
    expect(later).toContain(`(review item ${items.lamp}). The wiki has changed since`);
    expect(later).not.toMatch(/claim_verify|action (?:pick|dismiss)|confirm true/);
    expect(await turn(BOB)).toBeUndefined();
  });

  it("is not lost with a turn whose model failed: the box's own re-send of the message asks it", async () => {
    items = await twoOpenQuestions("maria");
    setOutbound(true);
    expect(await turn(MAIN, { end: { messages: [{ role: "user", content: "What is on for today?" }, { role: "assistant", stopReason: "error", content: [] }] } })).toContain(items.lamp);
    const again = await turn(MAIN, { key: "clawbox-swap-0123456789abcdef" });
    expect(again).toContain("## One question for the person in this conversation");
    expect(again).toContain(items.lamp);
    expect(await turn(MAIN)).toMatch(/^## The question you asked earlier/);
    expect(await turn(TAB)).toBeUndefined();
  });

  it("is not lost when the box answers after the plugin stopped waiting", async () => {
    items = await twoOpenQuestions("maria");
    setOutbound(true);
    const direct = globalThis.fetch;
    // The route does its work, and its answer reaches nobody.
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      await direct(url, { ...init, signal: undefined });
      if (!("asked" in JSON.parse(init.body as string))) throw new DOMException("The operation timed out.", "TimeoutError");
      return Response.json({ noted: true });
    });
    expect(await turn(MAIN)).toBeUndefined();
    vi.stubGlobal("fetch", direct);
    expect(await turn(TAB)).toContain(items.lamp);
  });
});
