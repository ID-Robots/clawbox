import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { FakeClawboxAiLive, LIVE_BASE } from "@/tests/helpers/fake-clawbox-ai-live";

/** /setup-api/call/clawbox-ai/{state,start,end}: the box's half of a live call on its ClawBox AI plan. */

const TOKEN = "claw_box_token_for_tests";
const OFFER = "v=0\r\no=- 1 2 IN IP4 192.0.2.7\r\ns=private-sdp\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

const OWNER = { username: "clawbox", isOwner: true };
const ALICE = { username: "alice", isOwner: false };
const BOB = { username: "bob", isOwner: false };
const person = vi.fn();
const token = vi.fn();
const store = new Map<string, unknown>();
/** A test makes one read of the lock slow. */
const lockRead = vi.fn(async () => {});
vi.mock("@/lib/chat-scope-server", () => ({ callPrincipalOf: async () => person() }));
vi.mock("@/lib/harness/credentials", () => ({ resolveClawaiEntitlementToken: async () => token() }));
vi.mock("@/lib/config-store", () => ({
  get: async (key: string) => store.get(key),
  getKnown: async (key: string) => {
    if (key === "ai_cloud_lock") await lockRead();
    return { value: store.get(key), known: true };
  },
  set: async (key: string, value: unknown) => { store.set(key, value); },
}));

import { POST as endRoute } from "@/app/setup-api/call/clawbox-ai/end/route";
import { POST as startRoute } from "@/app/setup-api/call/clawbox-ai/start/route";
import { GET as stateRoute } from "@/app/setup-api/call/clawbox-ai/state/route";
import { readClawboxAiLive, resetClawboxAiLive } from "@/lib/call/clawbox-ai-live";
import { CLAWBOX_AI_CALL_GONE_MS } from "@/lib/call/engine";
import { admitChatRequest, forgetChatRequests } from "@/lib/user-limits";

let service: FakeClawboxAiLive;
const said: string[] = [];

const headers = (extra: Record<string, string> = {}) => ({ host: "box.example", origin: "https://box.example", ...extra });
const url = (path: string) => `https://box.example/setup-api/call/clawbox-ai/${path}`;
/** Everything the browser gets is kept, to look for the token in. */
const heard = async (res: Response) => {
  const text = await res.clone().text();
  said.push(text, JSON.stringify([...res.headers]));
  return res;
};
const start = async (body = OFFER, extra: Record<string, string> = {}, signal?: AbortSignal) =>
  heard(await startRoute(new NextRequest(url("start"), { method: "POST", headers: headers({ "content-type": "application/sdp", ...extra }), body, signal })));
const end = async (id: unknown, extra: Record<string, string> = {}) =>
  heard(await endRoute(new Request(url("end"), { method: "POST", headers: headers({ "content-type": "application/json", ...extra }), body: JSON.stringify({ id }) })));
const state = async (call?: string, extra: Record<string, string> = {}) =>
  heard(await stateRoute(new Request(url(`state${call ? `?callId=${call}` : ""}`), { headers: { host: "box.example", ...extra } })));
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** What the service does arrives there, and no answer comes back, until the returned function is called. */
const loseAnswers = () => {
  const real = service.fetch;
  let down = true;
  vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof real>) => {
    const answer = await real(...args);
    if (down) throw new TypeError("fetch failed");
    return answer;
  }));
  return () => { down = false; };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("CLAWBOX_AI_PROXY_URL", `${LIVE_BASE}/`);
  resetClawboxAiLive();
  store.clear();
  lockRead.mockClear();
  said.length = 0;
  person.mockReturnValue(OWNER);
  token.mockReturnValue(TOKEN);
  service = new FakeClawboxAiLive(TOKEN);
  vi.stubGlobal("fetch", vi.fn(service.fetch));
  // The real one keeps its own clock.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(new DOMException("timed out", "TimeoutError")), ms);
    return limit.signal;
  });
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { said.push(args.map(String).join(" ")); });
  }
});
afterEach(() => {
  resetClawboxAiLive();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  // Whatever a test did: neither the token nor the page's offer left the box's server.
  expect(said.join("\n")).not.toContain(TOKEN);
  expect(said.join("\n")).not.toContain("private-sdp");
});

describe("who may ask", () => {
  it("is whoever may call, on this box's own page, for all three", async () => {
    person.mockReturnValue(null);
    for (const res of [await start(), await end("lc_1"), await state()]) expect(res.status).toBe(403);
    person.mockReturnValue(OWNER);
    const elsewhere = { origin: "https://evil.example" };
    for (const res of [await start(OFFER, elsewhere), await end("lc_1", elsewhere), await state(undefined, elsewhere)]) expect(res.status).toBe(403);
    expect(service.requests).toEqual([]);
  });

  it("sends an offer on only if it is SDP of at most 64 KB, and never past the owner's other choice or the local-only lock", async () => {
    expect((await start(OFFER, { "content-type": "application/json" })).status).toBe(415);
    expect((await start("{}")).status).toBe(400);
    expect((await start(`v=0${"a".repeat(64 * 1024)}`)).status).toBe(413);
    for (const chosen of ["simple", "openclaw-live"]) {
      store.set("call_engine", chosen);
      const res = await start();
      expect([res.status, (await res.json()).code]).toEqual([409, "engine_off"]);
    }
    store.clear();
    store.set("ai_cloud_lock", true);
    expect((await start()).status).toBe(409);
    expect(service.requests).toEqual([]);
  });
});

describe("a call of a user of the box (TASK-4077)", () => {
  it("is theirs alone: nobody else ends it, keeps it up or is told its id", async () => {
    person.mockReturnValue(ALICE);
    expect((await start()).status).toBe(201);
    for (const other of [BOB, OWNER]) {
      person.mockReturnValue(other);
      for (const res of [await end("lc_1"), await state("lc_1")]) expect([res.status, (await res.json()).code]).toEqual([403, "not_your_call"]);
      expect((await (await state()).json()).live).toMatchObject({ call: null });
    }
    expect(service.ends).toEqual([]);
    person.mockReturnValue(ALICE);
    expect((await (await state("lc_1")).json()).live.call).toMatchObject({ id: "lc_1" });
    expect((await end("lc_1")).status).toBe(200);
  });

  it("stays theirs over a restart of the box's server: the page that still asks about it", async () => {
    person.mockReturnValue(ALICE);
    await start();
    resetClawboxAiLive();
    expect((await (await state("lc_1")).json()).live.call).toMatchObject({ id: "lc_1" });
    person.mockReturnValue(BOB);
    expect((await end("lc_1")).status).toBe(403);
  });

  it("is not placed once their right to call is gone while the offer was arriving", async () => {
    person.mockReturnValueOnce(ALICE).mockReturnValue(null);
    expect((await start()).status).toBe(403);
    expect(service.starts).toEqual([]);
  });

  it("does not go out for a user at the owner's chat limit, whatever their page asked before; the owner has none", async () => {
    forgetChatRequests();
    store.set("user_limits", { chatPerMinute: 1, chatPerHour: 0 });
    for (const username of ["alice", "clawbox"]) admitChatRequest(username, { chatPerMinute: 1, chatPerHour: 0 });
    person.mockReturnValue(ALICE);
    const res = await start();
    expect([res.status, await res.json()]).toEqual([429, { error: "The chat limit is reached.", code: "chat_limit", detail: expect.stringMatching(/^You have reached your chat limit on this ClawBox: 1 message a minute\./) }]);
    expect(service.starts).toEqual([]);
    // Starting one counts as nothing: only what is asked in it does.
    person.mockReturnValue(BOB);
    for (let i = 0; i < 2; i++) {
      const started = await start();
      expect(started.status).toBe(201);
      expect((await end((await started.json()).id)).status).toBe(200);
    }
    person.mockReturnValue(OWNER);
    expect((await start()).status).toBe(201);
    forgetChatRequests();
  });
});

describe("a start", () => {
  it("goes to the service once, with the box's own token, and the page gets the answer and the id alone", async () => {
    const res = await start();
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ id: "lc_1", sdp: "v=0 the answer" });
    expect(service.starts).toEqual([{ method: "POST", path: "live/sessions", type: "application/sdp", body: OFFER, authorised: true }]);
  });

  it.each([
    [429, "usage_limit", 429, "limit"],
    [403, "upgrade_required", 429, "limit_reached"],
    [403, "trial_ai_cap_reached", 429, "limit_reached"],
    [409, "live_call_active", 409, "call_active"],
    [403, "linked_box_required", 403, "clawai_sign_in"],
    [403, "invalid_token", 403, "clawai_sign_in"],
    [403, "box_token_required", 403, "clawai_sign_in"],
    [403, "email_not_verified", 403, "email_unconfirmed"],
    [429, "live_calls_per_hour", 503, "try_later"],
    [429, "rate_limit_exceeded", 503, "try_later"],
    [503, "metering_unavailable", 503, "try_later"],
    [503, "live_unavailable", 503, "try_later"],
    [404, "not_found", 503, "try_later"],
    [418, "constructor", 503, "try_later"],
  ])("refused with %s %s is not sent again, and says %s %s to the page", async (status, code, told, meaning) => {
    service.refusal = { status, code };
    const res = await start();
    expect(res.status).toBe(told);
    const body = await res.json();
    expect(body.code).toBe(meaning);
    // The day the minutes come back is the service's own number.
    expect(body.detail).toBe(meaning === "limit" ? "2026-12-31T00:00:00.000Z" : undefined);
    await pass(120_000);
    expect(service.starts).toHaveLength(1);
    expect(service.ends).toEqual([]);
  });

  it("names no day for used up minutes that come back on none", async () => {
    service.refusal = { status: 429, code: "usage_limit" };
    service.resetsAt = null;
    expect((await (await start()).json()).code).toBe("limit_reached");
  });

  it("that timed out is never repeated: the service is asked, and the call it opened is ended", async () => {
    service.before = (method) => (method === "POST" ? new Promise(() => {}) : undefined);
    const waiting = start();
    await pass(20_000);
    expect((await (await waiting).json()).code).toBe("try_later");
    await pass(0);
    expect(service.of("GET", "live/sessions")).toHaveLength(1);
    expect(service.ends.map((request) => request.path)).toEqual(["live/sessions/lc_1/end"]);
    expect(service.call).toBeNull();
    await pass(120_000);
    expect(service.starts).toHaveLength(1);
  });

  it("without an answer goes on being looked for while the service does not say", async () => {
    const back = loseAnswers();
    expect((await start()).status).toBe(503);
    await pass(10_000);
    expect(service.call).not.toBeNull();
    // Pressed again meanwhile: nothing is started on top of it.
    const again = start();
    await pass(5_000);
    expect((await (await again).json()).code).toBe("try_later");
    back();
    await pass(15_000);
    expect(service.call).toBeNull();
    expect(service.starts).toHaveLength(1);
  });

  it("is still looked for when the service cannot be reached for minutes", async () => {
    const back = loseAnswers();
    expect((await start()).status).toBe(503);
    await pass(5 * 60_000);
    expect(service.call).not.toBeNull();
    back();
    await pass(60_000);
    expect(service.call).toBeNull();
    expect(service.starts).toHaveLength(1);
  });

  it.each([408, 429])("is still looked for while the service answers %i for minutes", async (status) => {
    const back = loseAnswers();
    expect((await start()).status).toBe(503);
    back();
    const real = globalThis.fetch;
    let busy = true;
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof real>) => (busy ? new Response("{}", { status }) : real(...args))));
    await pass(5 * 60_000);
    busy = false;
    await pass(60_000);
    expect(service.call).toBeNull();
    expect(service.starts).toHaveLength(1);
  });

  it("that is lost does not end the call another page is in", async () => {
    const { id } = await (await start()).json();
    await state(id);
    const back = loseAnswers();
    expect((await start()).status).toBe(503);
    back();
    await pass(30_000);
    expect(service.call?.id).toBe(id);
    expect(service.ends).toEqual([]);
  });

  it("that waited for a lost one does not go out once the owner has turned the local-only lock on", async () => {
    const back = loseAnswers();
    expect((await start()).status).toBe(503);
    const again = start();
    await pass(1_000);
    store.set("ai_cloud_lock", true);
    back();
    await pass(5_000);
    const res = await again;
    expect([res.status, (await res.json()).code]).toEqual([409, "no_engine"]);
    expect(service.starts).toHaveLength(1);
  });

  it("is ended, and its answer kept from the page, when the lock is turned on while the service answers", async () => {
    service.before = (method, path) => { if (method === "POST" && !path.endsWith("/end")) store.set("ai_cloud_lock", true); };
    const res = await start();
    const body = await res.json();
    expect([res.status, body.code, body.sdp]).toEqual([409, "no_engine", undefined]);
    await pass(0);
    expect(service.starts).toHaveLength(1);
    expect(service.ends).toHaveLength(1);
  });

  it("does not go out on top of one that was lost while the lock was being read", async () => {
    let read = () => {};
    lockRead.mockImplementationOnce(async () => {}).mockImplementationOnce(() => new Promise<void>((resolve) => { read = resolve; }));
    const slow = start();
    await pass(0);
    expect(lockRead).toHaveBeenCalledTimes(2);
    loseAnswers();
    expect((await start()).status).toBe(503);
    read();
    expect((await (await slow).json()).code).toBe("try_later");
    expect(service.starts).toHaveLength(1);
  });

  it("goes on being looked for while the service has a call it cannot name yet", async () => {
    service.before = (method) => (method === "POST" ? new Promise(() => {}) : undefined);
    const state = service.state.bind(service);
    let named = false;
    service.state = () => ({ ...state(), ...(named ? {} : { call: null }) });
    const waiting = start();
    await pass(20_000);
    expect((await (await waiting).json()).code).toBe("try_later");
    await pass(5_000);
    expect(service.call).not.toBeNull();
    named = true;
    await pass(15_000);
    expect(service.call).toBeNull();
    expect(service.starts).toHaveLength(1);
  });

  it("answered to a page that has gone is ended at once", async () => {
    const page = new AbortController();
    service.before = (method, path) => { if (method === "POST" && !path.endsWith("/end")) page.abort(); };
    await start(OFFER, {}, page.signal);
    await pass(0);
    expect(service.ends).toHaveLength(1);
    expect(service.call).toBeNull();
  });

  it("needs a ClawBox AI token: an owner's own key in that slot is not sent anywhere", async () => {
    token.mockReturnValue("sk-owners-own-deepseek-key");
    expect((await (await start()).json()).code).toBe("clawai_sign_in");
    expect(service.requests).toEqual([]);
  });
});

describe("an end", () => {
  const open = async () => (await (await start()).json()).id as string;

  it("is sent when the page says so, and is asked for again on 202 by the box alone until it is over", async () => {
    service.endsAfter = 3;
    const id = await open();
    const res = await end(id);
    expect([res.status, await res.json()]).toEqual([202, { status: "ending" }]);
    expect(service.ends).toHaveLength(1);
    await pass(2_000);
    expect(service.ends).toHaveLength(2);
    await pass(60_000);
    expect(service.ends).toHaveLength(4);
    expect(service.call).toBeNull();
    await pass(600_000);
    expect(service.ends).toHaveLength(4);
  });

  it("is waited for by the next start, as after a short pause: the service has one call at a time", async () => {
    service.endsAfter = 1;
    const id = await open();
    expect((await end(id)).status).toBe(202);
    const next = start();
    await pass(1_900);
    expect(service.requests.filter((request) => /live\/sessions$/.test(request.path) && request.method === "POST")).toHaveLength(1);
    await pass(500);
    expect((await next).status).toBe(201);
  });

  it("is asked for as long as the service may need to confirm it", async () => {
    service.endsAfter = 200;
    await end(await open());
    await pass(110 * 60_000);
    expect(service.call).toBeNull();
  });

  it("is asked for again when the service was not reached", async () => {
    const id = await open();
    const real = service.fetch;
    let failures = 2;
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof real>) => { if (failures-- > 0) throw new TypeError("fetch failed"); return real(...args); }));
    expect((await end(id)).status).toBe(202);
    await pass(10_000);
    expect(service.call).toBeNull();
  });

  it("goes out under the local-only lock too, and says 200 when it is over", async () => {
    const id = await open();
    store.set("ai_cloud_lock", true);
    const res = await end(id);
    expect([res.status, await res.json()]).toEqual([200, { status: "ended" }]);
  });

  it("is sent with the token the call was opened with, after another sign-in", async () => {
    const id = await open();
    token.mockReturnValue("claw_another_account");
    await end(id);
    expect(service.ends[0].authorised).toBe(true);
    expect(service.call).toBeNull();
  });

  it("is sent by the box for a page that is gone, and not for one that still asks", async () => {
    const id = await open();
    for (let i = 0; i < 8; i++) {
      await state(id);
      await pass(15_000);
    }
    expect(service.ends).toEqual([]);
    await pass(CLAWBOX_AI_CALL_GONE_MS);
    expect(service.ends.map((request) => request.path)).toEqual([`live/sessions/${id}/end`]);
  });

  it("is sent sooner for a page that never took the answer", async () => {
    await open();
    await pass(36_000);
    expect(service.call).toBeNull();
  });

  it("is sent once the owner turns the local-only lock on during a call", async () => {
    const id = await open();
    await state(id);
    store.set("ai_cloud_lock", true);
    expect(await (await state(id)).json()).toEqual({ live: null, locked: true }); // the page hangs up on it
    await pass(5_000);
    expect(service.call).toBeNull();
  });

  it("is sent for a call left over from before the box's server was restarted, unless its page still asks", async () => {
    const id = await open();
    resetClawboxAiLive();
    await state(id);
    await pass(CLAWBOX_AI_CALL_GONE_MS - 10_000);
    expect(service.ends).toEqual([]);
    await pass(20_000);
    expect(service.call).toBeNull();
  });

  it("is asked on for a few made-up ids only while the service does not answer, and always for the call that is open", async () => {
    const id = await open();
    resetClawboxAiLive();
    let tries: string[] = [];
    const real = service.fetch;
    let down = true;
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof real>) => { tries.push(String(args[0])); if (down) throw new TypeError("fetch failed"); return real(...args); }));
    for (let i = 0; i < 30; i++) {
      expect((await end(`made_up_${i}`)).status).toBe(202);
      await state(`asked_${i}`);
    }
    tries = [];
    await pass(31_000);
    expect(new Set(tries.filter((path) => path.endsWith("/end"))).size).toBe(8);
    down = false;
    await pass(3 * 60_000); // the service names the open call again, and nobody's page asks for it
    await state();
    await pass(CLAWBOX_AI_CALL_GONE_MS + 10_000);
    expect(service.ends.some((request) => request.path.includes(id))).toBe(true);
    expect(service.call).toBeNull();
  });

  it("takes no address for an id", async () => {
    for (const id of ["../sessions", "lc_1/end?x", "", 7, null]) expect((await end(id)).status).toBe(400);
    expect((await end("a".repeat(2_000))).status).toBe(413);
    expect((await state("..%2Fx")).status).toBe(400);
    expect(service.requests).toEqual([]);
  });
});

describe("what is left", () => {
  it("is the service's own count, before and during a call", async () => {
    service.creditSeconds = 120;
    const before = (await (await state()).json()).live;
    expect(before).toEqual({ available: true, reason: null, resetsAt: "2026-12-31T00:00:00.000Z", planSeconds: 780, creditSeconds: 120, nextCallSeconds: 900, call: null });
    const { id } = await (await start()).json();
    service.planSeconds = 480;
    await pass(30_000);
    const during = (await (await state(id)).json()).live;
    // Held, left of the plan and the credits; the call's own length is further off.
    expect(during.call).toEqual({ id, secondsLeft: 300 + 480 + 120, capped: false });
    service.planSeconds = 9_000;
    await pass(15_000);
    expect((await (await state(id)).json()).live.call).toEqual({ id, secondsLeft: 2000 - 45, capped: true });
  });

  it.each([
    ["no such address", () => { service.on = false; }],
    ["a service in trouble", () => { service.before = () => { throw new Error("down"); }; }],
    ["another answer than the contract's", () => { service.state = () => ({}) as ReturnType<FakeClawboxAiLive["state"]>; }],
  ])("is nothing with %s", async (_what, break_) => {
    break_();
    expect(await readClawboxAiLive({ waitMs: 1_000 })).toBeUndefined();
    expect(await (await state()).json()).toEqual({ live: null });
  });

  it("asks an address that is not there once an hour", async () => {
    service.on = false;
    await readClawboxAiLive({ waitMs: 1_000 });
    await pass(59 * 60_000);
    await readClawboxAiLive({ waitMs: 1_000 });
    expect(service.requests).toHaveLength(1);
    await pass(60_000);
    await readClawboxAiLive({ waitMs: 1_000 });
    expect(service.requests).toHaveLength(2);
  });
});
