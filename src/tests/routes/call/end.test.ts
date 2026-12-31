import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** GET and POST /setup-api/call/live, the page's side of an open call, and POST /setup-api/call/end and /pause, the assistant's. */

type Person = { username: string; isOwner: boolean };
const OWNER: Person = { username: "clawbox", isOwner: true };
const ALICE: Person = { username: "alice", isOwner: false };
const BOB: Person = { username: "bob", isOwner: false };
/** Whose session cookie the next request of a page carries; null for none. */
const person = vi.fn<() => Person | null>();
const orgMode = vi.fn();
const harness = vi.fn();
/** The conversations with a turn running, on Hermes and as OpenClaw's gateway says. */
const hermesTurns = vi.fn<() => string[]>();
/** Of those on Hermes, the ones whose turn has a tool about calls out, asked for by its name. */
const hermesCalling = vi.fn<(tool: RegExp) => string[]>();
const gatewayTurns = vi.fn<() => Promise<string[]>>();
vi.mock("@/lib/owner-session", () => ({ personSession: async () => person() }));
vi.mock("@/lib/org-mode-server", () => ({ readOrgModeStrict: async () => orgMode() }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => harness() }));
vi.mock("@/lib/harness/hermes-live-turn", () => ({ liveTurnKeys: () => hermesTurns().map((sessionKey) => ({ sessionKey, startedAt: 1, turnId: "t" })), turnsCalling: (tool: RegExp) => hermesCalling(tool) }));
vi.mock("@/lib/openclaw-gateway-ws", () => ({ gatewayWsActiveSessions: async () => ({ mainSessionKey: "agent:main:main", sessionKeys: await gatewayTurns() }) }));
vi.mock("@/lib/mcp-token", () => ({ verifyAssistantMcpBearer: (header: string | null) => header === "Bearer assistant" }));

import { POST as END } from "@/app/setup-api/call/end/route";
import { GET, POST } from "@/app/setup-api/call/live/route";
import { POST as PAUSE } from "@/app/setup-api/call/pause/route";
import { CALL_END_WAIT_MS, CALL_GRACE_MS, CALL_HOLD_MS, CALL_JUST_ENDED_MS, resetOpenCalls } from "@/lib/call/open-calls";

const LAPTOP = "call-laptop-1";
const PHONE = "call-phone-1";
const SITE = { host: "box.example", origin: "https://box.example" };

/** One request of a page that is in a call; `answer` once the box has answered it. */
function hold(callId: string, headers: Record<string, string> = {}, sessionKey = "agent:main:main") {
  const page = new AbortController();
  const asked = { answer: undefined as { end?: boolean; pause?: boolean; code?: string } | undefined, leave: () => page.abort() };
  void GET(new Request(`https://box.example/setup-api/call/live?callId=${callId}&sessionKey=${encodeURIComponent(sessionKey)}`, { headers: { ...SITE, ...headers }, signal: page.signal }))
    .then(async (res) => { asked.answer = await res.json(); });
  return asked;
}
const over = (callId: string, stays?: unknown) => POST(new Request("https://box.example/setup-api/call/live", { method: "POST", headers: SITE, body: JSON.stringify({ callId, stays }) }));
/** A conversation as OpenClaw's plugin names it. */
const named = (key: string) => `${crypto.createHmac("sha256", "assistant").update(`call_end ${key}`).digest("hex")} ${key}`;
function end(authorization = "Bearer assistant", conversation = named("agent:main:main")) {
  const asked = { status: 0, answer: undefined as Record<string, unknown> | undefined };
  void END(new Request("https://box.example/setup-api/call/end", { method: "POST", headers: { host: "box.example", authorization }, body: JSON.stringify({ conversation }) }))
    .then(async (res) => { asked.status = res.status; asked.answer = await res.json(); });
  return asked;
}
function pause(authorization = "Bearer assistant", conversation = named("agent:main:main")) {
  const asked = { status: 0, answer: undefined as Record<string, unknown> | undefined };
  void PAUSE(new Request("https://box.example/setup-api/call/pause", { method: "POST", headers: { host: "box.example", authorization }, body: JSON.stringify({ conversation }) }))
    .then(async (res) => { asked.status = res.status; asked.answer = await res.json(); });
  return asked;
}
const says = (callId: string, word: Record<string, unknown>) => POST(new Request("https://box.example/setup-api/call/live", { method: "POST", headers: SITE, body: JSON.stringify({ callId, ...word }) }));
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  resetOpenCalls();
  person.mockReset().mockReturnValue(OWNER);
  orgMode.mockReset().mockReturnValue(false);
  harness.mockReset().mockReturnValue("openclaw");
  hermesTurns.mockReset().mockReturnValue([]);
  hermesCalling.mockReset().mockReturnValue([]);
  gatewayTurns.mockReset().mockResolvedValue([]);
});
afterEach(() => { vi.useRealTimers(); });

describe("ending the call that is up", () => {
  it("asks its page at once and says so only after the page's own word", async () => {
    const page = hold(LAPTOP);
    await pass();
    const asked = end();
    await pass();
    expect(page.answer).toEqual({ end: true });
    expect(asked.answer, "nothing is confirmed yet").toBeUndefined();
    await pass(2_000);
    expect(asked.answer).toBeUndefined();
    await over(LAPTOP);
    await pass();
    expect(asked.answer).toEqual({ ended: true, already: false });
  });

  it("takes nothing but the page's plain word for the end", async () => {
    hold(LAPTOP);
    await pass();
    const asked = end();
    await pass();
    for (const stays of ["true", false, null, 1]) expect((await over(LAPTOP, stays)).status).toBe(400);
    await pass();
    expect(asked.answer).toBeUndefined();
  });

  it("reaches a page that is between two requests with its next one", async () => {
    const first = hold(LAPTOP);
    await pass(CALL_HOLD_MS);
    expect(first.answer).toEqual({ end: false });
    const asked = end();
    await pass(1_000);
    const next = hold(LAPTOP);
    await pass();
    expect(next.answer).toEqual({ end: true });
    await over(LAPTOP);
    await pass();
    expect(asked.answer).toEqual({ ended: true, already: false });
  });

  it("still reaches the page for a second request when the first has run out of time", async () => {
    const lost = hold(LAPTOP);
    await pass();
    lost.leave();
    await pass();
    const first = end();
    await pass(6_000);
    const second = end();
    await pass(CALL_END_WAIT_MS - 6_000);
    expect(first.answer).toEqual({ ended: false, reason: "not_confirmed" });
    const back = hold(LAPTOP);
    await pass();
    expect(back.answer).toEqual({ end: true });
    await over(LAPTOP);
    await pass();
    expect(second.answer).toEqual({ ended: true, already: false });
  });

  it("does not claim an end the page never confirmed, and does not end the call behind the owner's back later", async () => {
    hold(LAPTOP);
    await pass();
    const asked = end();
    await pass(CALL_END_WAIT_MS);
    expect(asked.answer).toEqual({ ended: false, reason: "not_confirmed" });
    const later = hold(LAPTOP);
    await pass(100);
    expect(later.answer).toBeUndefined();
  });

  it("still takes the word of a page whose goodbye was a long one, whoever else asks meanwhile", async () => {
    hold(LAPTOP);
    await pass();
    const asked = end();
    await pass(CALL_GRACE_MS + 1_000);
    hold(PHONE);
    await over(LAPTOP);
    await pass();
    expect(asked.answer).toEqual({ ended: true, already: false });
  });

  it("says at once that the page keeps its call after a mere goodbye, and can ask it again", async () => {
    hold(LAPTOP);
    await pass();
    const asked = end();
    await pass();
    await over(LAPTOP, true);
    const page = hold(LAPTOP);
    await pass();
    expect(asked.answer).toEqual({ ended: false, reason: "only_goodbye" });
    expect(page.answer, "it is still up, and not asked twice").toBeUndefined();
    const again = end();
    await pass();
    expect(page.answer).toEqual({ end: true });
    await over(LAPTOP);
    await pass();
    expect(again.answer).toEqual({ ended: true, already: false });
  });

  it("ends neither of two calls on two screens", async () => {
    const laptop = hold(LAPTOP);
    const phone = hold(PHONE);
    await pass();
    const asked = end();
    await pass();
    expect(asked.answer).toEqual({ ended: false, reason: "several_calls" });
    expect([laptop.answer, phone.answer]).toEqual([undefined, undefined]);
    // The phone's call over, the laptop's is the one there is.
    await over(PHONE);
    end();
    await pass();
    expect(laptop.answer).toEqual({ end: true });
  });
});

describe("pausing the call that is up (TASK-4112)", () => {
  it("asks its page at once, says so after the page's own word, and leaves the call to be ended", async () => {
    const page = hold(LAPTOP);
    await pass();
    const asked = pause();
    await pass();
    expect(page.answer).toEqual({ end: false, pause: true });
    expect(asked.answer).toBeUndefined();
    for (const paused of ["true", false, 1]) expect((await says(LAPTOP, { paused })).status).toBe(400);
    expect((await says(LAPTOP, { paused: true })).status).toBe(200);
    const held = hold(LAPTOP);
    await pass();
    expect(asked.answer).toEqual({ paused: true });
    expect(held.answer, "still up, and not asked twice").toBeUndefined();
    const ended = end();
    await pass();
    expect(held.answer).toEqual({ end: true });
    await over(LAPTOP);
    await pass();
    expect(ended.answer).toEqual({ ended: true, already: false });
  });

  it.each<[string, () => Promise<unknown>, string]>([
    ["a page that has nothing to pause yet", () => says(LAPTOP, { stays: true }), "not_now"],
    ["a call that ends instead", () => over(LAPTOP), "no_call"],
    ["a page that says nothing", () => pass(CALL_END_WAIT_MS), "not_confirmed"],
  ])("does not claim a pause of %s", async (_what, word, reason) => {
    hold(LAPTOP);
    await pass();
    const asked = pause();
    await pass();
    await word();
    await pass();
    expect(asked.answer).toEqual({ paused: false, reason });
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["paused", { paused: true }, { paused: true }],
    ["not paused", { stays: true }, { paused: false, reason: "not_now" }],
  ])("leaves an end that is asked for before the page's word on the pause (%s) to be brought to the page", async (_what, word, answer) => {
    const page = hold(LAPTOP);
    await pass();
    const asked = pause();
    await pass();
    expect(page.answer).toEqual({ end: false, pause: true });
    const ended = end();
    await pass(200);
    await says(LAPTOP, word);
    await pass();
    expect(asked.answer).toEqual(answer);
    expect(ended.answer, "nothing is confirmed yet").toBeUndefined();
    const next = hold(LAPTOP);
    await pass();
    expect(next.answer).toEqual({ end: true });
    await over(LAPTOP);
    await pass();
    expect(ended.answer).toEqual({ ended: true, already: false });
  });

  it("asked for again does not take the place of an end the page has not got yet", async () => {
    hold(LAPTOP);
    await pass();
    pause();
    await pass();
    const ended = end();
    const again = pause();
    await pass();
    await says(LAPTOP, { paused: true });
    const next = hold(LAPTOP);
    await pass();
    expect(next.answer).toEqual({ end: true });
    // The end refused, for the owner had only said goodbye: no answer to a pause.
    await over(LAPTOP, true);
    await pass();
    expect(ended.answer).toEqual({ ended: false, reason: "only_goodbye" });
    expect(again.answer).toEqual({ paused: true });
  });

  it("is for the assistant's own bearer, one call, and the call of who asks", async () => {
    const stranger = pause("Bearer run");
    const none = pause();
    await pass();
    expect([stranger.status, none.answer]).toEqual([403, { paused: false, reason: "no_call" }]);
    const laptop = hold(LAPTOP);
    const phone = hold(PHONE);
    await pass();
    const several = pause();
    const alices = pause("Bearer assistant", named("agent:main:clawbox-user-alice"));
    await pass();
    expect([several.answer, alices.answer]).toEqual([{ paused: false, reason: "several_calls" }, { paused: false, reason: "no_call" }]);
    expect([laptop.answer, phone.answer]).toEqual([undefined, undefined]);
  });
});

describe("no call", () => {
  it("is said when there never was one", async () => {
    const asked = end();
    await pass();
    expect(asked).toMatchObject({ status: 200, answer: { ended: false, reason: "no_call" } });
  });

  it("is told apart from one that ended a moment ago, for a minute", async () => {
    hold(LAPTOP);
    await pass();
    await over(LAPTOP);
    const soon = end();
    await pass(CALL_JUST_ENDED_MS);
    expect(soon.answer).toEqual({ ended: true, already: true });
    const later = end();
    await pass();
    expect(later.answer).toEqual({ ended: false, reason: "no_call" });
  });

  it("is what a page that went away without a word leaves after a minute; until then its end is one nobody confirmed", async () => {
    const page = hold(LAPTOP);
    await pass();
    page.leave();
    await pass(CALL_GRACE_MS + 1);
    const soon = end();
    await pass();
    expect(soon.answer).toEqual({ ended: false, reason: "not_confirmed" });
    await pass(CALL_JUST_ENDED_MS);
    const later = end();
    await pass();
    expect(later.answer).toEqual({ ended: false, reason: "no_call" });
  });
});

describe("a call that is over", () => {
  it("is not brought back by a request of its page that arrives late, whether the box knew of it or not", async () => {
    hold(LAPTOP);
    await pass();
    await over(LAPTOP);
    await over("call-tablet-1");
    for (const callId of [LAPTOP, "call-tablet-1"]) {
      const late = hold(callId);
      await pass();
      expect(late.answer).toEqual({ end: false });
    }
    const none = end();
    await pass();
    expect(none.answer).toEqual({ ended: true, already: true });
    // For a minute, with no other call ending meanwhile.
    await pass(CALL_JUST_ENDED_MS + 1);
    const known = hold(LAPTOP);
    await pass();
    expect(known.answer).toBeUndefined();
    await over(LAPTOP);
    const next = hold(PHONE);
    await pass();
    const asked = end();
    await pass();
    expect(next.answer).toEqual({ end: true });
    await over(PHONE);
    await pass();
    expect(asked.answer).toEqual({ ended: true, already: false });
  });
});

describe("a page that went silent", () => {
  const ask = async (ms = 0) => { const asked = end(); await pass(ms); return asked.answer; };

  it("is not covered by the confirmed end of the call before it, however often the assistant asks", async () => {
    hold(LAPTOP);
    await pass();
    await over(LAPTOP);
    hold(PHONE);
    await pass();
    expect(await ask(CALL_END_WAIT_MS)).toEqual({ ended: false, reason: "not_confirmed" });
    expect(await ask()).toEqual({ ended: false, reason: "not_confirmed" });
    await pass(CALL_JUST_ENDED_MS);
    expect(await ask()).toEqual({ ended: false, reason: "no_call" });
  });

  it("nor by that of a call on another screen that ended after it", async () => {
    const phone = hold(PHONE);
    hold(LAPTOP);
    await pass();
    phone.leave();
    await pass(CALL_GRACE_MS + 1);
    await over(LAPTOP);
    expect(await ask()).toEqual({ ended: false, reason: "not_confirmed" });
  });

  it("is believed when its word comes after all, and is asked again when it comes back", async () => {
    const lost = hold(LAPTOP);
    await pass();
    lost.leave();
    await pass(CALL_GRACE_MS + 1);
    const back = hold(LAPTOP);
    await pass();
    const asked = end();
    await pass();
    expect(back.answer).toEqual({ end: true });
    await pass(CALL_END_WAIT_MS);
    expect(asked.answer).toEqual({ ended: false, reason: "not_confirmed" });
    expect(await ask()).toEqual({ ended: false, reason: "not_confirmed" });
    await over(LAPTOP);
    expect(await ask()).toEqual({ ended: true, already: true });
  });
});

const keyOf = ({ username }: Person) => `agent:main:clawbox-user-${username}`;

describe("each person's own call (TASK-4077)", () => {
  /** The owner's laptop and alice's phone are in a call each. */
  const both = async () => {
    const owners = hold(LAPTOP);
    await pass();
    person.mockReturnValue(ALICE);
    const alices = hold(PHONE, {}, keyOf(ALICE));
    await pass();
    return { owners, alices };
  };
  const NO_CALL = { ended: false, reason: "no_call" };

  it("is ended by asking for it, by a user as by the owner, and the other's goes on", async () => {
    const { owners, alices } = await both();
    const asked = end(undefined, named(keyOf(ALICE)));
    await pass();
    expect([alices.answer, owners.answer]).toEqual([{ end: true }, undefined]);
    await over(PHONE);
    await pass();
    expect(asked.answer).toEqual({ ended: true, already: false });
    end();
    await pass();
    expect(owners.answer).toEqual({ end: true });
  });

  it("is nothing another person's assistant can end or learn of, up or just over", async () => {
    const { owners, alices } = await both();
    for (const key of [keyOf(BOB), `agent:main:clawbox-utab-00112233aabb-bob`]) {
      const asked = end(undefined, named(key));
      await pass();
      expect(asked.answer).toEqual(NO_CALL);
    }
    await over(PHONE);
    for (const key of [keyOf(BOB), keyOf(ALICE)]) {
      const asked = end(undefined, named(key));
      await pass();
      expect(asked.answer).toEqual(key === keyOf(ALICE) ? { ended: true, already: true } : NO_CALL);
    }
    expect([owners.answer, alices.answer]).toEqual([undefined, { end: false }]);
  });

  it("takes no word about it from another person's page", async () => {
    const { owners } = await both();
    await over(LAPTOP);
    await over(LAPTOP, true);
    const taken = hold(LAPTOP, {}, keyOf(ALICE));
    await pass();
    expect([taken.answer, owners.answer]).toEqual([{ end: false }, undefined]);
    end();
    await pass();
    expect(owners.answer).toEqual({ end: true });
  });

  it("has room however many calls somebody else's pages hold", async () => {
    person.mockReturnValue(BOB);
    for (let i = 0; i < 10; i++) hold(`call-of-bob-${i}`, {}, keyOf(BOB));
    await pass();
    person.mockReturnValue(ALICE);
    const alices = hold(PHONE, {}, keyOf(ALICE));
    await pass();
    expect(alices.answer).toBeUndefined();
  });

  it.each(["hermes", "openclaw"])("is not ended by naming its conversation, which a model may write (%s)", async (runtime) => {
    harness.mockReturnValue(runtime);
    const { owners, alices } = await both();
    hermesTurns.mockReturnValue(["desktop-user-bob"]);
    gatewayTurns.mockResolvedValue([keyOf(BOB)]);
    const bobs = named(keyOf(BOB)).split(" ")[0];
    for (const forged of [keyOf(ALICE), "desktop-user-alice", "desktop", "agent:main:main", `${bobs} ${keyOf(ALICE)}`, `${"0".repeat(64)} agent:main:main`]) {
      const asked = end(undefined, forged);
      await pass();
      expect(asked.answer, forged).toEqual(runtime === "hermes" ? { ended: false, reason: "asker_unknown" } : NO_CALL);
    }
    expect([owners.answer, alices.answer]).toEqual([undefined, undefined]);
  });

  it.each(["hermes", "openclaw"])("without a named conversation (%s) is that of the one person with a turn running, and of nobody when there are two", async (runtime) => {
    harness.mockReturnValue(runtime);
    const main = runtime === "hermes" ? "desktop" : "agent:main:main";
    const alice = runtime === "hermes" ? "desktop-user-alice" : keyOf(ALICE);
    const running = (...keys: string[]) => { hermesTurns.mockReturnValue(keys); gatewayTurns.mockResolvedValue(keys); };
    const { owners, alices } = await both();
    running(main, alice);
    const unclear = end(undefined, "");
    await pass(300);
    expect(unclear.answer).toEqual({ ended: false, reason: "asker_unknown" });
    expect([owners.answer, alices.answer]).toEqual([undefined, undefined]);
    // The owner's Telegram has no turn the box can see on Hermes.
    running(...(runtime === "hermes" ? [] : ["agent:main:telegram:direct:1"]));
    end(undefined, "");
    await pass();
    expect([owners.answer, alices.answer]).toEqual([{ end: true }, undefined]);
    person.mockReturnValue(OWNER);
    await over(LAPTOP);
    person.mockReturnValue(ALICE);
    running(alice);
    end(undefined, "");
    await pass();
    expect(alices.answer).toEqual({ end: true });
  });

  it("is ended by asking for it in that call while helpers and a schedule of the same assistant run (TASK-4107)", async () => {
    const { owners, alices } = await both();
    gatewayTurns.mockResolvedValue(["agent:main:subagent:1f2e", "agent:main:cron:job:run:1", "agent:main:main"]);
    const asked = end();
    await pass();
    expect([owners.answer, alices.answer]).toEqual([{ end: true }, undefined]);
    person.mockReturnValue(OWNER);
    await over(LAPTOP);
    await pass();
    expect(asked.answer).toEqual({ ended: true, already: false });
  });

  it.each([
    ["the owner's", ["desktop"]],
    ["Alice's", ["desktop-user-alice"]],
    ["both", ["desktop", "desktop-user-alice"]],
    ["nobody's", []],
  ])("on Hermes, with two people talking, is nobody's to end, whosever tool Hermes says is out and however late it says so: %s (TASK-4107)", async (_, later) => {
    harness.mockReturnValue("hermes");
    const { owners, alices } = await both();
    hermesTurns.mockReturnValue(["desktop", "desktop-user-alice", "desktop-1f2e"]);
    // The owner's is out when Alice's request comes in; the word on hers takes longer than any wait here.
    const began = Date.now();
    hermesCalling.mockImplementation(() => (Date.now() - began >= 400 ? later : ["desktop"]));
    const asked = end(undefined, "");
    await pass(600);
    expect(asked.answer).toEqual({ ended: false, reason: "asker_unknown" });
    expect([owners.answer, alices.answer]).toEqual([undefined, undefined]);
  });

  it("on Hermes, with one person talking, is ended without a wait, a background run of the same assistant or not", async () => {
    harness.mockReturnValue("hermes");
    const { owners, alices } = await both();
    hermesTurns.mockReturnValue(["desktop", "desktop-1f2e"]);
    end(undefined, "");
    await pass();
    expect([owners.answer, alices.answer]).toEqual([{ end: true }, undefined]);
  });

  it("on Hermes is not ended on a user's turn alone while the owner is in a call too, who may be the one asking from Telegram", async () => {
    harness.mockReturnValue("hermes");
    const { owners, alices } = await both();
    hermesTurns.mockReturnValue(["desktop-user-alice"]);
    const asked = end(undefined, "");
    await pass();
    expect(asked.answer).toEqual({ ended: false, reason: "asker_unknown" });
    expect([owners.answer, alices.answer]).toEqual([undefined, undefined]);
  });

  it("is not ended by a run nobody talks in, whose name does not say who started it", async () => {
    const { owners, alices } = await both();
    for (const key of ["agent:main:subagent:1f2e", "agent:main:cron:job:run:1", "agent:main:dashboard:1f2e", "agent:main:main:heartbeat"]) {
      for (const conversation of [named(key), ""]) {
        gatewayTurns.mockResolvedValue([key]);
        const asked = end(undefined, conversation);
        await pass();
        expect(asked.answer, key).toEqual({ ended: false, reason: "asker_unknown" });
      }
    }
    expect([owners.answer, alices.answer]).toEqual([undefined, undefined]);
  });

  it.each(["agent:main:main", "agent:main:clawbox-00112233aabb", "agent:main:telegram:direct:1", "agent:main:telegram:default:direct:1", "agent:main:main:thread:7"])("is ended for the owner from %s", async (key) => {
    const { owners, alices } = await both();
    end(undefined, named(key));
    await pass();
    expect([owners.answer, alices.answer]).toEqual([{ end: true }, undefined]);
  });

  it("is not ended when the gateway cannot say who has a turn running, or names nobody", async () => {
    const { owners, alices } = await both();
    gatewayTurns.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce([]);
    for (let i = 0; i < 2; i++) {
      const asked = end(undefined, "");
      await pass();
      expect(asked.answer).toEqual({ ended: false, reason: "asker_unknown" });
    }
    expect([owners.answer, alices.answer]).toEqual([undefined, undefined]);
  });
});

describe("who may ask", () => {
  it("only the assistant ends a call from here", async () => {
    const page = hold(LAPTOP);
    await pass();
    const asked = end("Bearer coding-run");
    await pass();
    expect(asked).toMatchObject({ status: 403, answer: { code: "assistant_only" } });
    expect(page.answer).toBeUndefined();
  });

  it("only a signed-in page, from this box and in a conversation of its own, has a call; no member of staff's", async () => {
    person.mockReturnValue(null);
    const stranger = hold(LAPTOP);
    await pass();
    expect(stranger.answer).toMatchObject({ code: "not_allowed" });
    expect((await over(LAPTOP)).status).toBe(403);
    person.mockReturnValue(ALICE);
    for (const key of ["agent:main:main", keyOf(BOB), ""]) {
      const elsewhere = hold(LAPTOP, {}, key);
      await pass();
      expect(elsewhere.answer, key).toMatchObject({ code: "not_your_chat" });
    }
    orgMode.mockReturnValue(true);
    const staff = hold(LAPTOP, {}, keyOf(ALICE));
    await pass();
    expect(staff.answer).toMatchObject({ code: "not_allowed" });
    person.mockReturnValue(OWNER);
    const elsewhere = hold(LAPTOP, { origin: "https://evil.example" });
    await pass();
    expect(elsewhere.answer).toMatchObject({ code: "cross_origin" });
    const asked = end();
    await pass();
    expect(asked.answer).toEqual({ ended: false, reason: "no_call" });
  });

  it("refuses a call without an id", async () => {
    const page = hold("x");
    await pass();
    expect(page.answer).toMatchObject({ code: "bad_request" });
    expect((await over("../../x")).status).toBe(400);
  });
});
