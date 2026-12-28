import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hermesUserMainKey, openclawUserMainKey } from "@/lib/chat-scope";
import { resetDesktopLines } from "@/lib/desktop-line";

// TASK-4062: the two ends of the line to an open desktop. The page's end is a
// signed-in person's, the assistant's end is its bearer's, and a command only
// ever reaches a desktop of the person whose turn asked.

const h = vi.hoisted(() => ({
  person: null as null | { username: string; isOwner: boolean },
  users: { value: undefined as unknown, known: true },
  org: null as unknown,
  harness: "openclaw",
  turns: [] as string[],
  stopped: [] as string[],
  turnsFail: false,
}));

vi.mock("@/lib/owner-session", () => ({ personSession: async () => h.person }));
vi.mock("@/lib/mcp-token", () => ({ verifyAssistantMcpBearer: (header: string | null) => header === "Bearer test-assistant" }));
vi.mock("@/lib/config-store", async (original) => ({ ...(await original<typeof import("@/lib/config-store")>()), getKnown: async () => h.users }));
vi.mock("@/lib/owner-username", () => ({ ownerUsername: () => "clawbox" }));
vi.mock("@/lib/org-mode-server", () => ({ readOrgMode: async () => h.org }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => h.harness }));
vi.mock("@/lib/harness/hermes-live-turn", () => ({ liveTurnKeys: () => h.turns.map((sessionKey) => ({ sessionKey })), stoppedTurnKeys: () => h.stopped }));
vi.mock("@/lib/openclaw-gateway-ws", () => ({
  gatewayWsActiveSessions: async () => {
    if (h.turnsFail) throw new Error("gateway not reachable");
    return { sessionKeys: h.turns };
  },
  gatewayWsStoppedSessions: async () => h.stopped,
}));

const { POST: line } = await import("@/app/setup-api/desktop/line/route");
const { POST: act } = await import("@/app/setup-api/desktop/act/route");

const post = (path: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  new Request(`http://clawbox.local/setup-api/desktop/${path}`, {
    method: "POST", body: JSON.stringify(body), signal,
    headers: { "content-type": "application/json", host: "clawbox.local", ...headers },
  });
const asks = (body: unknown, bearer = "Bearer test-assistant") => act(post("act", body, { authorization: bearer }));

const OWNER = { username: "clawbox", isOwner: true };
const IVAN = { username: "ivan", isOwner: false };
const MARIA = { username: "maria", isOwner: false };
const user = (username: string) => ({ username, createdAt: "2026-01-01T00:00:00.000Z", sv: "0123456789abcdef" });

/** A desktop of `who` that is open and does what it is told; `moved` counts what reached it. */
function desktop(who: typeof OWNER, desk: string) {
  const gone = new AbortController();
  const state = { moved: 0, leave: () => gone.abort() };
  void (async () => {
    let done: unknown;
    while (!gone.signal.aborted) {
      h.person = who;
      const answered = line(post("line", { desk, name: `${who.username}'s screen`, phone: false, hidden: false, idleMs: 0, done }, {}, gone.signal));
      const handed = await (await answered).json() as { id?: string; command?: { action: string } };
      if (handed.id) state.moved += 1;
      done = handed.id ? { id: handed.id, result: { ok: true, did: `${who.username}: ${handed.command?.action}` } } : undefined;
    }
  })();
  return state;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

let open: { leave: () => void }[] = [];
beforeEach(() => {
  resetDesktopLines();
  Object.assign(h, { person: null, users: { value: undefined, known: true }, org: null, harness: "openclaw", turns: [], stopped: [], turnsFail: false });
  open = [];
});
afterEach(() => { for (const one of open) one.leave(); resetDesktopLines(); });

describe("who may use the line", () => {
  it("takes a desktop from a signed-in person's own page only", async () => {
    expect((await line(post("line", { desk: "desk-one1" }))).status).toBe(403);
    h.person = OWNER;
    expect((await line(post("line", { desk: "desk-one1", hidden: true }, { origin: "http://evil.example" }))).status).toBe(403);
    expect((await line(post("line", { desk: "x" }))).status).toBe(400);
    const res = await line(post("line", { desk: "desk-one1", hidden: true }, { origin: "http://clawbox.local" }));
    expect([res.status, await res.json()]).toEqual([200, {}]);
  });

  it("takes a command from the assistant only", async () => {
    h.person = OWNER;
    expect((await act(post("act", { action: "look" }))).status).toBe(403);
    expect((await asks({ action: "look" }, "Bearer a-coding-run")).status).toBe(403);
    expect((await asks({ action: "approve" })).status).toBe(400);
  });
});

describe("whose desktop moves", () => {
  it("answers with what the page did, and that none is open when none is", async () => {
    expect(await (await asks({ action: "chat_open" })).json()).toMatchObject({ ok: false, code: "no_desktop", message: expect.stringContaining("nothing was moved") });
    open.push(desktop(OWNER, "desk-owner"));
    await settle();
    expect(await (await asks({ action: "chat_open" })).json()).toEqual({ ok: true, did: "clawbox: chat_open", desktop: "clawbox's screen", others: [] });
  });

  it.each([
    ["openclaw", openclawUserMainKey("agent:main:main", "ivan")],
    ["hermes", hermesUserMainKey("ivan")],
  ])("on %s, moves the desktop of the person whose turn is running and no other", async (harness, key) => {
    h.harness = harness;
    h.users = { value: [user("ivan"), user("maria")], known: true };
    h.turns = [key];
    const [owner, ivan, maria] = [desktop(OWNER, "desk-owner"), desktop(IVAN, "desk-ivan"), desktop(MARIA, "desk-maria")];
    open.push(owner, ivan, maria);
    await settle();
    expect(await (await asks({ action: "minimize_all" })).json()).toMatchObject({ ok: true, did: "ivan: minimize_all", others: [] });
    await settle();
    expect([owner.moved, ivan.moved, maria.moved]).toEqual([0, 1, 0]);
  });

  it("moves nothing when that person has no desktop open, whoever else has", async () => {
    h.users = { value: [user("ivan"), user("maria")], known: true };
    h.turns = [openclawUserMainKey("agent:main:main", "ivan")];
    const [owner, maria] = [desktop(OWNER, "desk-owner"), desktop(MARIA, "desk-maria")];
    open.push(owner, maria);
    await settle();
    expect(await (await asks({ action: "minimize_all" })).json()).toMatchObject({ ok: false, code: "no_desktop" });
    expect([owner.moved, maria.moved]).toEqual([0, 0]);
  });

  it("moves nothing when two people are talking, or when that cannot be told", async () => {
    h.users = { value: [user("ivan"), user("maria")], known: true };
    h.turns = [openclawUserMainKey("agent:main:main", "ivan"), openclawUserMainKey("agent:main:main", "maria")];
    const [ivan, maria] = [desktop(IVAN, "desk-ivan"), desktop(MARIA, "desk-maria")];
    open.push(ivan, maria);
    await settle();
    expect(await (await asks({ action: "chat_close" })).json()).toMatchObject({ ok: false, code: "whose_desktop" });
    h.turnsFail = true;
    expect(await (await asks({ action: "chat_close" })).json()).toMatchObject({ ok: false, code: "whose_desktop" });
    expect([ivan.moved, maria.moved]).toEqual([0, 0]);
  });

  it.each([
    ["openclaw", (name: string) => openclawUserMainKey("agent:main:main", name)],
    ["hermes", hermesUserMainKey],
  ])("on %s, moves nobody's desktop for a call that may be a stopped turn's, and does when nobody else was stopped", async (harness, keyOf) => {
    h.harness = harness;
    h.users = { value: [user("ivan"), user("maria")], known: true };
    const [owner, ivan, maria] = [desktop(OWNER, "desk-owner"), desktop(IVAN, "desk-ivan"), desktop(MARIA, "desk-maria")];
    open.push(owner, ivan, maria);
    await settle();
    // Ivan pressed Stop: his last call is taken neither for Maria's, who is talking, nor for the owner's.
    h.stopped = [keyOf("ivan")];
    for (const turns of [[keyOf("maria")], []]) {
      h.turns = turns;
      expect(await (await asks({ action: "minimize_all" })).json()).toMatchObject({ ok: false, code: "whose_desktop" });
    }
    expect([owner.moved, ivan.moved, maria.moved]).toEqual([0, 0, 0]);
    // His own next turn is his.
    h.turns = [keyOf("ivan")];
    expect(await (await asks({ action: "minimize_all" })).json()).toMatchObject({ did: "ivan: minimize_all" });
  });

  it("takes a turn of a channel or a job as the owner's, and an organisation's box as the owner's", async () => {
    h.users = { value: [user("ivan")], known: true };
    h.turns = ["agent:main:telegram:direct:1"];
    const owner = desktop(OWNER, "desk-owner");
    open.push(owner);
    await settle();
    expect(await (await asks({ action: "menu_open" })).json()).toMatchObject({ did: "clawbox: menu_open" });
    h.org = { orgId: "org" };
    h.turns = [openclawUserMainKey("agent:main:main", "ivan")];
    expect(await (await asks({ action: "menu_close" })).json()).toMatchObject({ did: "clawbox: menu_close" });
  });
});
