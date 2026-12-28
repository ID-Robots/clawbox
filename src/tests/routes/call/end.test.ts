import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** GET and POST /setup-api/call/live, the page's side of an open call, and POST /setup-api/call/end, the assistant's. */

const owner = vi.fn();
vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: (...a: unknown[]) => owner(...a) }));
vi.mock("@/lib/mcp-token", () => ({ verifyAssistantMcpBearer: (header: string | null) => header === "Bearer assistant" }));

import { POST as END } from "@/app/setup-api/call/end/route";
import { GET, POST } from "@/app/setup-api/call/live/route";
import { CALL_END_WAIT_MS, CALL_GRACE_MS, CALL_HOLD_MS, CALL_JUST_ENDED_MS, resetOpenCalls } from "@/lib/call/open-calls";

const LAPTOP = "call-laptop-1";
const PHONE = "call-phone-1";
const SITE = { host: "box.example", origin: "https://box.example" };

/** One request of a page that is in a call; `answer` once the box has answered it. */
function hold(callId: string, headers: Record<string, string> = {}) {
  const page = new AbortController();
  const asked = { answer: undefined as { end?: boolean; code?: string } | undefined, leave: () => page.abort() };
  void GET(new Request(`https://box.example/setup-api/call/live?callId=${callId}&sessionKey=agent%3Amain%3Amain`, { headers: { ...SITE, ...headers }, signal: page.signal }))
    .then(async (res) => { asked.answer = await res.json(); });
  return asked;
}
const over = (callId: string, stays?: unknown) => POST(new Request("https://box.example/setup-api/call/live", { method: "POST", headers: SITE, body: JSON.stringify({ callId, stays }) }));
function end(authorization = "Bearer assistant") {
  const asked = { status: 0, answer: undefined as Record<string, unknown> | undefined };
  void END(new Request("https://box.example/setup-api/call/end", { method: "POST", headers: { host: "box.example", authorization }, body: "{}" }))
    .then(async (res) => { asked.status = res.status; asked.answer = await res.json(); });
  return asked;
}
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  resetOpenCalls();
  owner.mockReset().mockResolvedValue(true);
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

describe("who may ask", () => {
  it("only the assistant ends a call from here", async () => {
    const page = hold(LAPTOP);
    await pass();
    const asked = end("Bearer coding-run");
    await pass();
    expect(asked).toMatchObject({ status: 403, answer: { code: "assistant_only" } });
    expect(page.answer).toBeUndefined();
  });

  it("only the owner's signed-in page, from this box, has a call", async () => {
    owner.mockResolvedValue(false);
    const stranger = hold(LAPTOP);
    await pass();
    expect(stranger.answer).toMatchObject({ code: "owner_only" });
    expect((await over(LAPTOP)).status).toBe(403);
    owner.mockResolvedValue(true);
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
