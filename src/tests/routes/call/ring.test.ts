import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The assistant rings the owner (TASK-4064): /setup-api/call/ring, its reply and settings, and /setup-api/call/state. */

const { store, owner, harness, hermesTurns, hermesCalling, inject, append, readiness, Unavailable } = vi.hoisted(() => ({
  store: new Map<string, unknown>(), owner: vi.fn(), harness: vi.fn(), hermesTurns: vi.fn(), hermesCalling: vi.fn(), inject: vi.fn(), append: vi.fn(), readiness: vi.fn(),
  Unavailable: class extends Error { constructor(message: string, readonly requestSent = false) { super(message); } },
}));
vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/tmp/clawbox-ring-test",
  get: async (key: string) => structuredClone(store.get(key)),
  set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)); },
}));
vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: owner }));
vi.mock("@/lib/mcp-token", () => ({ verifyAssistantMcpBearer: (header: string | null) => header === "Bearer assistant" }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: harness }));
vi.mock("@/lib/harness/transcript-store", () => ({ appendTranscript: append }));
vi.mock("@/lib/harness/hermes-live-turn", () => ({ liveTurnKeys: () => hermesTurns().map((sessionKey: string) => ({ sessionKey, startedAt: 1, turnId: "t" })), turnsCalling: (tool: RegExp) => hermesCalling(tool) }));
vi.mock("@/lib/openclaw-gateway-ws", () => ({ gatewayWsActiveSessions: async () => ({ mainSessionKey: "agent:main:main", sessionKeys: [] }), gatewayWsSessionCall: inject, GatewayWsUnavailableError: Unavailable }));
vi.mock("@/lib/call/readiness", () => ({ readCallReadiness: readiness }));

import { POST as REPLY } from "@/app/setup-api/call/ring/reply/route";
import { GET as RINGING, POST as RING } from "@/app/setup-api/call/ring/route";
import { GET as SETTINGS, POST as SAVE } from "@/app/setup-api/call/ring/settings/route";
import { GET as STATE } from "@/app/setup-api/call/state/route";
import { createSessionCookie } from "@/lib/auth";
import { callOver, holdCall, resetOpenCalls } from "@/lib/call/open-calls";
import { spokenTurnFacts } from "@/lib/call/engine";
import { armRingsLeftBehind, RING_MS } from "@/lib/call/ring";
import { DEFAULT_RING_SETTINGS, inQuietHours, type RingSettings } from "@/lib/call/ring-rules";

const SITE = { host: "box.example", origin: "https://box.example" };
const url = (path: string) => `https://box.example/setup-api/call/${path}`;
const page = (path: string, body?: unknown, headers: Record<string, string> = SITE) => new Request(url(path), body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
const BACKUP = { about: "The backup has failed twice.", topic: "nightly backup", kind: "urgent" };
/** A conversation as OpenClaw's plugin names it. */
const named = (key: string) => `${crypto.createHmac("sha256", "assistant").update(`call_end ${key}`).digest("hex")} ${key}`;
const MAIN = named("agent:main:main");
const ring = async (over: Partial<typeof BACKUP> = {}, authorization = "Bearer assistant", conversation = MAIN) => {
  const res = await RING(page("ring", { ...BACKUP, ...over, conversation }, { host: "box.example", authorization }));
  return { status: res.status, ...(await res.json()) };
};
const ringing = async () => (await (await RINGING(page("ring"))).json()).ring as { id: string; about: string; name: string } | null;
const reply = async (id: string, said: string, by = "page-1") => {
  const res = await REPLY(page("ring/reply", { id, reply: said, by }));
  return { status: res.status, ...(await res.json()) };
};
const state = async (conversation = MAIN) => (await STATE(new Request(url(`state?conversation=${encodeURIComponent(conversation)}`), { headers: { authorization: "Bearer assistant" } }))).json();
const allow = (over: Partial<RingSettings> = {}) => store.set("call_ring", { ...DEFAULT_RING_SETTINGS, enabled: true, ...over });
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 11, 28, 12, 0) });
  store.clear();
  resetOpenCalls();
  owner.mockReset().mockResolvedValue(true);
  harness.mockReset().mockResolvedValue("openclaw");
  hermesTurns.mockReset().mockReturnValue([]);
  hermesCalling.mockReset().mockReturnValue([]);
  inject.mockReset().mockResolvedValue({ ok: true });
  append.mockReset().mockResolvedValue(true);
  readiness.mockReset().mockResolvedValue({ engine: "simple", reason: null, assistantName: "Crabby" });
});
afterEach(() => { vi.useRealTimers(); });

describe("whether the assistant may ring", () => {
  it("does not while the owner has not turned it on, and nothing reaches a page", async () => {
    expect(await (await SETTINGS(page("ring/settings"))).json()).toEqual({ enabled: false, kinds: { urgent: true, job_done: true, good_news: true }, perDay: 2, quietFrom: "23:00", quietTo: "08:00" });
    expect(await ring()).toEqual({ status: 200, ringing: false, reason: "off" });
    expect(await ringing()).toBeNull();
    expect(await state()).toEqual({ state: "none" });
  });

  it("rings the owner's pages when it may", async () => {
    allow();
    expect(await ring()).toEqual({ status: 200, ringing: true, seconds: RING_MS / 1000 });
    expect(await ringing()).toMatchObject({ about: BACKUP.about, name: "Crabby" });
    expect(await state()).toEqual({ state: "ringing", about: BACKUP.about });
    expect(await ring({ topic: "disk", about: "The disk is full." })).toMatchObject({ ringing: false, reason: "ringing" });
  });

  it.each([
    ["for a kind the owner does not want", { kinds: { urgent: false, job_done: true, good_news: true } }, "kind_off"],
    ["in quiet hours", { quietFrom: "11:30", quietTo: "12:30" }, "quiet"],
    ["in quiet hours over midnight", { quietFrom: "20:00", quietTo: "12:01" }, "quiet"],
  ])("does not %s", async (_when, settings, reason) => {
    allow(settings);
    expect(await ring()).toMatchObject({ ringing: false, reason });
    expect(await ringing()).toBeNull();
  });

  it("keeps the hours to the minute, and has none when both are the same", () => {
    const at = (hour: number, minute: number) => new Date(2026, 11, 28, hour, minute);
    const night = { quietFrom: "23:00", quietTo: "08:00" };
    expect([at(22, 59), at(23, 0), at(3, 0), at(7, 59), at(8, 0)].map((now) => inQuietHours(now, night))).toEqual([false, true, true, true, false]);
    expect(inQuietHours(at(8, 0), { quietFrom: "08:00", quietTo: "08:00" })).toBe(false);
  });

  it("rings once for one thing, under another name or in other words too", async () => {
    allow({ perDay: 10 });
    await ring();
    await pass(RING_MS);
    expect(await ring({ about: "It failed a third time." })).toMatchObject({ reason: "repeat" });
    expect(await ring({ topic: "something else", about: "the backup has FAILED twice" })).toMatchObject({ reason: "repeat" });
    expect(await ring({ topic: "disk", about: "The disk is full." })).toMatchObject({ ringing: true });
  });

  it("stops at the day's limit, missed calls counted, and starts again the next day", async () => {
    allow();
    for (const topic of ["one", "two"]) {
      expect(await ring({ topic, about: topic })).toMatchObject({ ringing: true });
      await pass(RING_MS);
    }
    expect(await ring({ topic: "three", about: "three" })).toMatchObject({ ringing: false, reason: "limit" });
    await pass(24 * 60 * 60_000);
    expect(await ring({ topic: "three", about: "three" })).toMatchObject({ ringing: true });
  });

  it("does not ring into an open call, or where no call could be made, also while the box is still finding out", async () => {
    allow();
    readiness.mockResolvedValue({ engine: null, reason: "no_engine", assistantName: null });
    expect(await ring()).toMatchObject({ reason: "no_engine" });
    readiness.mockResolvedValue({ engine: null, reason: null, pending: true, assistantName: null });
    expect(await ring()).toMatchObject({ reason: "no_engine" });
    void holdCall("call-laptop-1", "main", null, new AbortController().signal);
    expect(await ring()).toMatchObject({ reason: "in_call" });
    expect(await state()).toEqual({ state: "running" });
  });

  it("does not ring while the call that was just answered is still opening", async () => {
    allow({ perDay: 5 });
    await ring();
    const { id } = (await ringing())!;
    await reply(id, "answer");
    const other = { topic: "disk", about: "The disk is full." };
    expect(await ring(other)).toMatchObject({ reason: "in_call" });
    // No call after all.
    await reply(id, "failed");
    expect(await ring(other)).toMatchObject({ ringing: true });
    const next = (await ringing())!;
    await reply(next.id, "answer");
    // That one came up, and was over soon.
    await pass(1_000);
    void holdCall("call-laptop-1", "main", null, new AbortController().signal);
    callOver("call-laptop-1", null);
    expect(await ring({ topic: "shop", about: "The shop has its first order." })).toMatchObject({ ringing: true });
  });

  it("stops ringing when the owner starts a call, and no other screen can answer into that one", async () => {
    allow();
    await ring();
    const { id } = (await ringing())!;
    void holdCall("call-laptop-1", "main", null, new AbortController().signal);
    expect(await reply(id, "answer")).toMatchObject({ status: 409 });
    expect(await ringing()).toBeNull();
    await pass();
    expect(inject).toHaveBeenCalledTimes(1);
    callOver("call-laptop-1", null);
    expect(await state()).toMatchObject({ last: { outcome: "missed", inChat: true } });
  });

  it("ends for good when the owner switches calls off while it rings, and the text still reaches the chat", async () => {
    allow();
    await ring();
    const { id } = (await ringing())!;
    const save = (enabled: boolean) => SAVE(page("ring/settings", { ...DEFAULT_RING_SETTINGS, enabled }));
    expect((await save(false)).status).toBe(200);
    // Another screen still shows it.
    expect(await reply(id, "answer")).toMatchObject({ status: 409 });
    await save(true);
    expect(await ringing()).toBeNull();
    await pass();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(await state()).toMatchObject({ state: "missed", last: { inChat: true } });
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 8, 10, 14])("nothing rings once calls are off, also when it was asked for in that moment (%i)", async (steps) => {
    allow();
    const asked = ring();
    for (let i = 0; i < steps; i++) await Promise.resolve();
    await SAVE(page("ring/settings", { ...DEFAULT_RING_SETTINGS, enabled: false }));
    await asked;
    expect(await ringing()).toBeNull();
  });

  it("two asked for at once ring once", async () => {
    allow();
    const both = await Promise.all([ring(), ring({ topic: "disk", about: "The disk is full." })]);
    expect(both.map((one) => one.ringing)).toEqual([true, false]);
  });
});

describe("what comes of it", () => {
  const ringId = async () => { allow(); await ring(); return (await ringing())!.id; };

  it.each([["later", "later"], ["decline", "declined"], ["answer", "answered"]])("%s: it stops ringing and the text is in the chat once", async (said, outcome) => {
    const id = await ringId();
    expect(await reply(id, said)).toEqual({ status: 200, about: BACKUP.about });
    await pass();
    expect(await ringing()).toBeNull();
    expect(inject.mock.calls).toEqual([["chat.inject", null, { message: BACKUP.about }]]);
    expect(await state()).toMatchObject({ state: "none", last: { about: BACKUP.about, outcome, inChat: true } });
    // The other screen, a moment later: there is no call left to open.
    expect(await reply(id, "answer", "page-2")).toMatchObject({ status: 409, code: "ring_over" });
  });

  it("a page that did not hear the yes to its Answer may ask again; another page can neither answer nor take it back", async () => {
    const id = await ringId();
    await reply(id, "answer");
    await pass();
    for (const said of ["answer", "failed"]) expect(await reply(id, said, "page-2")).toMatchObject({ status: 409 });
    expect(await reply(id, "answer")).toEqual({ status: 200, about: BACKUP.about });
    await pass();
    expect(await state()).toMatchObject({ last: { outcome: "answered" } });
    // Not into a call that was started since.
    void holdCall("call-laptop-1", "main", null, new AbortController().signal);
    expect(await reply(id, "answer")).toMatchObject({ status: 409 });
    expect(inject).toHaveBeenCalledTimes(1);
  });

  it("an Answer whose call could not be opened is not told as answered, and only an Answer can be taken back", async () => {
    const id = await ringId();
    expect(await reply(id, "failed")).toMatchObject({ status: 409 });
    await reply(id, "answer");
    await pass();
    expect(await reply(id, "failed")).toMatchObject({ status: 200 });
    await pass();
    expect(await state()).toMatchObject({ state: "none", last: { outcome: "not_opened", inChat: true } });
    expect(inject).toHaveBeenCalledTimes(1);
    expect(await reply(id, "failed")).toMatchObject({ status: 409 });
  });

  it("missed: nobody has to ask for the text to reach the chat, and it cannot be answered after", async () => {
    const id = await ringId();
    await pass(RING_MS + 1_000);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(await reply(id, "answer")).toMatchObject({ status: 409 });
    expect(await state()).toMatchObject({ state: "missed", last: { outcome: "missed", inChat: true } });
    // They have talked since: it is no news any more.
    void holdCall("call-laptop-1", "main", null, new AbortController().signal);
    callOver("call-laptop-1", null);
    expect(await state()).toMatchObject({ state: "none", last: { outcome: "missed" } });
  });

  it("on Hermes the text goes into the box's own transcript", async () => {
    harness.mockResolvedValue("hermes");
    await reply(await ringId(), "decline");
    await pass();
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ role: "assistant", text: BACKUP.about }));
    expect(inject).not.toHaveBeenCalled();
  });

  it("does not say the text is in the chat when it is not, and puts it there once the gateway is back", async () => {
    inject.mockRejectedValueOnce(new Unavailable("starting")).mockRejectedValueOnce(new Unavailable("starting"));
    await reply(await ringId(), "later");
    await pass();
    expect(await state()).toMatchObject({ last: { inChat: false } });
    // Nobody has a page open.
    await pass(130_000);
    expect(inject).toHaveBeenCalledTimes(3);
    expect(await state()).toMatchObject({ last: { inChat: true } });
  });

  it("after a restart of the box the text still reaches the chat, with nobody asking", async () => {
    await ringId();
    // The timers of the run before are gone.
    vi.clearAllTimers();
    armRingsLeftBehind();
    await pass(RING_MS + 1_000);
    expect(inject.mock.calls).toEqual([["chat.inject", null, { message: BACKUP.about }]]);
    expect(await state()).toMatchObject({ state: "missed", last: { inChat: true } });
  });

  it("tries again when nothing was sent, because the box did not know where to", async () => {
    const id = await ringId();
    harness.mockRejectedValueOnce(new Error("busy"));
    await reply(id, "later");
    await pass(61_000);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(await state()).toMatchObject({ last: { inChat: true } });
  });

  it.each([
    ["the gateway may have taken it", () => inject.mockRejectedValue(new Error("timeout"))],
    ["the line was lost after it was sent", () => inject.mockRejectedValue(new Unavailable("closed", true))],
    ["the box was stopped before it heard", () => inject.mockReturnValue(new Promise(() => {}))],
  ])("never writes it twice when %s", async (_why, arrange) => {
    arrange();
    await reply(await ringId(), "later");
    await pass(120_000);
    await ringing();
    await pass();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(await state()).toMatchObject({ last: { inChat: false } });
  });
});

describe("whose it is", () => {
  it("only the assistant rings and asks, only the owner sees, answers and allows", async () => {
    allow();
    expect(await ring({}, "Bearer coding-run")).toMatchObject({ status: 403, code: "assistant_only" });
    expect((await STATE(new Request(url("state")))).status).toBe(403);
    owner.mockResolvedValue(false);
    for (const res of [await RINGING(page("ring")), await REPLY(page("ring/reply", { id: "x", reply: "answer" })), await SETTINGS(page("ring/settings")), await SAVE(page("ring/settings", DEFAULT_RING_SETTINGS))]) expect(res.status).toBe(403);
    owner.mockResolvedValue(true);
    const elsewhere = { host: "box.example", origin: "https://evil.example" };
    expect((await REPLY(page("ring/reply", { id: "x", reply: "answer" }, elsewhere))).status).toBe(403);
    expect((await SAVE(page("ring/settings", { ...DEFAULT_RING_SETTINGS, enabled: true }, elsewhere))).status).toBe(403);
  });

  it("a signed-in user neither sees nor answers nor allows it, with the cookies people really have; the owner does (TASK-4077)", async () => {
    const SV = "a1b2c3d4e5f60718";
    vi.stubEnv("SESSION_SECRET", "a".repeat(64));
    const real = await vi.importActual<typeof import("@/lib/owner-session")>("@/lib/owner-session");
    owner.mockImplementation(real.hasOwnerSession);
    store.set("clawbox_users", [{ username: "alice", sv: SV, createdAt: "2026-12-01T10:00:00.000Z" }]);
    const as = (identity?: { u: string; sv: string }) => ({ ...SITE, cookie: `clawbox_session=${createSessionCookie(3600, "a".repeat(64), 0, identity)}` });
    const [alice, theOwner] = [as({ u: "alice", sv: SV }), as()];
    allow();
    await ring();
    expect(await real.personSession(page("ring", undefined, alice)), "signed in, as the other half of this test needs").toEqual({ username: "alice", isOwner: false });
    const shown = await (await RINGING(page("ring", undefined, theOwner))).json();
    expect(shown.ring).toMatchObject({ about: BACKUP.about });
    const seen = await RINGING(page("ring", undefined, alice));
    expect([seen.status, await seen.json()]).toEqual([403, { error: expect.any(String), code: "owner_only" }]);
    for (const said of ["answer", "later", "decline", "failed"]) {
      expect((await REPLY(page("ring/reply", { id: shown.ring.id, reply: said, by: "page-1" }, alice))).status).toBe(403);
    }
    expect((await SETTINGS(page("ring/settings", undefined, alice))).status).toBe(403);
    expect((await SAVE(page("ring/settings", DEFAULT_RING_SETTINGS, alice))).status).toBe(403);
    expect(await state(), "it still rings").toEqual({ state: "ringing", about: BACKUP.about });
    expect((await REPLY(page("ring/reply", { id: shown.ring.id, reply: "answer", by: "page-1" }, theOwner))).status).toBe(200);
    vi.unstubAllEnvs();
  });

  it("a user's own call neither stops the owner's ring nor counts as the owner's (TASK-4077)", async () => {
    allow({ perDay: 5 });
    void holdCall("call-alice-1", "agent:main:clawbox-user-alice", "alice", new AbortController().signal);
    expect(await ring()).toMatchObject({ ringing: true });
    const { id } = (await ringing())!;
    expect(await reply(id, "answer")).toMatchObject({ status: 200 });
    callOver("call-alice-1", "alice");
    expect(await ring({ topic: "disk", about: "The disk is full." }), "the owner's is still opening").toMatchObject({ reason: "in_call" });
  });

  it("asked for by a user it does not ring, and they hear of no call but their own; a schedule rings and hears of nobody's (TASK-4077)", async () => {
    allow({ perDay: 5 });
    const alice = named("agent:main:clawbox-user-alice");
    expect(await ring({}, undefined, alice)).toEqual({ status: 200, ringing: false, reason: "not_owner" });
    expect(await ringing()).toBeNull();
    const nightly = named("agent:main:cron:nightly");
    expect(await ring({}, undefined, nightly)).toMatchObject({ ringing: true });
    expect(await state(alice)).toEqual({ state: "none" });
    expect(await state(nightly)).toEqual({ state: "asker_unknown" });
    expect(await state(`${"0".repeat(64)} agent:main:main`), "a name without the box's mark").toEqual({ state: "asker_unknown" });
    void holdCall("call-alice-1", "agent:main:clawbox-user-alice", "alice", new AbortController().signal);
    expect(await state(alice)).toEqual({ state: "running" });
    expect(await state()).toEqual({ state: "ringing", about: BACKUP.about });
  });

  it("on Hermes, with two people talking, tells the state to the one whose turn has that tool out, and to nobody when that is not one (TASK-4107)", async () => {
    allow();
    harness.mockResolvedValue("hermes");
    hermesTurns.mockReturnValue(["desktop", "desktop-user-alice"]);
    void holdCall("call-alice-1", "desktop-user-alice", "alice", new AbortController().signal);
    for (const [calling, answer] of [[["desktop-user-alice"], "running"], [["desktop"], "none"], [["desktop", "desktop-user-alice"], "asker_unknown"], [[], "asker_unknown"]] as const) {
      hermesCalling.mockImplementation((tool: RegExp) => (tool.test("mcp__clawbox__call_state") && !tool.test("mcp__clawbox__call_end") ? calling : []));
      const told = state("");
      await pass(250);
      expect(await told, calling.join(" ")).toEqual({ state: answer });
    }
  });

  it("on Hermes, which names no conversation, goes by whose turn is running (TASK-4077)", async () => {
    allow();
    harness.mockResolvedValue("hermes");
    hermesTurns.mockReturnValue(["desktop-user-alice"]);
    expect(await ring({}, undefined, "")).toMatchObject({ ringing: false, reason: "not_owner" });
    hermesTurns.mockReturnValue(["desktop-user-alice", "desktop-user-bob"]);
    expect(await ring({}, undefined, ""), "one user or the other").toMatchObject({ ringing: false, reason: "not_owner" });
    hermesTurns.mockReturnValue(["desktop"]);
    expect(await ring({}, undefined, "")).toMatchObject({ ringing: true });
    expect(await state("")).toMatchObject({ state: "ringing" });
    hermesTurns.mockReturnValue(["desktop-user-alice"]);
    expect(await state("")).toEqual({ state: "none" });
  });

  it("takes one short line, a kind and a topic, and no address", async () => {
    allow();
    expect(await ring({ about: " " })).toMatchObject({ status: 400 });
    expect(await ring({ about: "x".repeat(121) })).toMatchObject({ status: 400 });
    expect(await ring({ kind: "advert" })).toMatchObject({ status: 400 });
    await ring({ about: "The backup\nhas failed." });
    expect(await ringing()).toMatchObject({ about: "The backup has failed." });
  });

  it("a line full of quotation marks reaches the assistant whole", async () => {
    allow();
    await ring({ about: `${'"a\\"'.repeat(28)} failed.` });
    const { about } = (await ringing())!;
    expect(about).toMatch(/ failed\.$/);
    expect(spokenTurnFacts(about)).toMatchObject({ youRangTheOwnerAbout: about });
  });

  it("stores settings as they were sent, or not at all", async () => {
    const wanted = { ...DEFAULT_RING_SETTINGS, enabled: true, perDay: 3, quietFrom: "22:00" };
    expect(await (await SAVE(page("ring/settings", wanted))).json()).toEqual(wanted);
    for (const wrong of [null, {}, { ...wanted, perDay: 0 }, { ...wanted, quietTo: "8:00" }, { ...wanted, kinds: { urgent: true } }]) {
      expect((await SAVE(page("ring/settings", wrong))).status).toBe(400);
    }
    expect(store.get("call_ring")).toEqual(wanted);
  });
});
