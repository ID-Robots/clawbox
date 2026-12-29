import crypto from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hermesUserMainKey, openclawUserMainKey, userTabKeyFor } from "@/lib/chat-scope";
import { resetDesktopLines } from "@/lib/desktop-line";
import { HermesAdapter } from "@/lib/harness/hermes-adapter";
import { OpenClawGatewayAdapter } from "@/lib/harness/openclaw-gateway-adapter";
import type { HarnessCapabilities } from "@/lib/harness/transport";
import { setThisDesktop } from "@/lib/this-desktop";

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
  /** Hermes: whose turn has a desktop tool out, one answer an ask; the last one stays. */
  calling: [[]] as string[][],
  turnsFail: false,
}));

vi.mock("@/lib/owner-session", () => ({ personSession: async () => h.person }));
vi.mock("@/lib/mcp-token", () => ({ verifyAssistantMcpBearer: (header: string | null) => header === "Bearer test-assistant" }));
vi.mock("@/lib/config-store", async (original) => ({ ...(await original<typeof import("@/lib/config-store")>()), getKnown: async () => h.users }));
vi.mock("@/lib/owner-username", () => ({ ownerUsername: () => "clawbox" }));
vi.mock("@/lib/org-mode-server", () => ({ readOrgMode: async () => h.org }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => h.harness }));
vi.mock("@/lib/harness/hermes-live-turn", () => ({ liveTurnKeys: () => h.turns.map((sessionKey) => ({ sessionKey })), stoppedTurnKeys: () => h.stopped, turnsCalling: () => (h.calling.length > 1 ? h.calling.shift() : h.calling[0]) }));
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

/** The mark OpenClaw's plugin puts on a call (`signedConversation` in clawbox-local-lean). */
const marked = (key: string, bearer = "test-assistant") => `${crypto.createHmac("sha256", bearer).update(`call_end ${key}`).digest("hex")} ${key}`;

/** A desktop of `who` that is open and does what it is told; `moved` counts what reached it. */
function desktop(who: typeof OWNER, desk: string, idleMs = 0) {
  const gone = new AbortController();
  const state = { moved: 0, leave: () => gone.abort() };
  void (async () => {
    let done: unknown;
    while (!gone.signal.aborted) {
      h.person = who;
      const answered = line(post("line", { desk, name: `${who.username}'s screen`, phone: false, hidden: false, idleMs, done }, {}, gone.signal));
      const handed = await (await answered).json() as { id?: string; command?: { action: string } };
      if (handed.id) state.moved += 1;
      done = handed.id ? { id: handed.id, result: { ok: true, did: `${who.username}: ${handed.command?.action}` } } : undefined;
    }
  })();
  return state;
}
/** A page's word that `who` sends a turn in `key` from that desktop, or speaks in a call there; null: from a page that is none (its half: desktop-spoken-here.test.tsx, use-call.test.tsx). */
const says = async (who: typeof OWNER, key: string, desk: string | null) => {
  h.person = who;
  expect((await line(post("line", { desk, spoke: key }))).status).toBe(200);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

let open: { leave: () => void }[] = [];
beforeEach(() => {
  resetDesktopLines();
  Object.assign(h, { person: null, users: { value: undefined, known: true }, org: null, harness: "openclaw", turns: [], stopped: [], calling: [[]], turnsFail: false });
  open = [];
});
afterEach(() => { for (const one of open) one.leave(); resetDesktopLines(); setThisDesktop(null); vi.unstubAllGlobals(); });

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

  // TASK-4107: the owner's live call was refused for a minute because somebody else's chat ran beside it.
  it.each([
    ["the live call of the owner", "agent:main:main", [OWNER, "kiosk"]],
    ["a chat of Ivan's", openclawUserMainKey("agent:main:main", "ivan"), [IVAN, "desk-ivan"]],
  ] as const)("on openclaw, with two people talking, moves the desktop used last of the one who asked: %s", async (_, conversation, [asker]) => {
    h.users = { value: [user("ivan")], known: true };
    h.turns = ["agent:main:main", openclawUserMainKey("agent:main:main", "ivan")];
    // The owner sits at a laptop that shows this box's desktop; the box's own screen is on as well.
    const kiosk = desktop(OWNER, "desk-kiosk", 1_000);
    const own = desktop(OWNER, "desk-own-screen", 600_000);
    const ivan = desktop(IVAN, "desk-ivan");
    open.push(kiosk, own, ivan);
    await settle();
    expect(await (await asks({ action: "chat_open", conversation: marked(conversation) })).json()).toMatchObject({ ok: true, did: `${asker.username}: chat_open` });
    await settle();
    expect([kiosk.moved, own.moved, ivan.moved]).toEqual(asker === OWNER ? [1, 0, 0] : [0, 0, 1]);
  });

  // The owner's rule: "several desktops open = only that one", the one he talks from.
  describe.each([
    ["openclaw", "agent:main:main"],
    ["hermes", "desktop"],
  ])("on %s, one person with two desktops open", (harness, key) => {
    let laptop: ReturnType<typeof desktop>, monitor: ReturnType<typeof desktop>;
    /** A command from the turn that runs in `from`. */
    const command = async (action: string, from = key) => {
      h.turns = harness === "hermes" ? [from] : [];
      h.calling = [harness === "hermes" ? [from] : []];
      return (await asks({ action, target: action === "open_tab" ? "map" : undefined, ...(harness === "openclaw" ? { conversation: marked(from) } : {}) })).json();
    };
    const moved = async () => { await settle(); return [laptop.moved, monitor.moved]; };
    beforeEach(async () => {
      h.harness = harness;
      // The monitor was touched a second ago, the laptop ten minutes ago.
      open.push(laptop = desktop(OWNER, "desk-laptop", 600_000), monitor = desktop(OWNER, "desk-monitor", 1_000));
      await settle();
    });

    it("moves the one the chat is on, though the other was touched later", async () => {
      await says(OWNER, key, "desk-laptop");
      expect(await command("open_tab")).toMatchObject({ ok: true, did: "clawbox: open_tab" });
      expect(await moved()).toEqual([1, 0]);
      // Another chat of the same person, on the other desktop, moves that one.
      await says(OWNER, `${key}-two`, "desk-monitor");
      expect(await command("open_tab", `${key}-two`)).toMatchObject({ ok: true });
      expect(await command("open_tab")).toMatchObject({ ok: true });
      expect(await moved()).toEqual([2, 1]);
      // The same chat, now written in on the other desktop.
      await says(OWNER, key, "desk-monitor");
      expect(await command("open_tab")).toMatchObject({ ok: true });
      expect(await moved()).toEqual([2, 2]);
    });

    it("moves the one the live call is on, though the other was touched later", async () => {
      // The call begins on the laptop, over a chat that was written in on the monitor.
      await says(OWNER, key, "desk-monitor");
      await says(OWNER, key, "desk-laptop");
      expect(await command("open_tab")).toMatchObject({ ok: true, did: "clawbox: open_tab" });
      expect(await moved()).toEqual([1, 0]);
      // A line typed on the monitor meanwhile moves the monitor, and the next word spoken the laptop again.
      await says(OWNER, key, "desk-monitor");
      expect(await command("open_tab")).toMatchObject({ ok: true });
      await says(OWNER, key, "desk-laptop");
      expect(await command("open_tab")).toMatchObject({ ok: true });
      expect(await moved()).toEqual([2, 1]);
    });

    it("moves the one a turn is sent from, however slow that page's word is on its way", async () => {
      await says(OWNER, key, "desk-monitor");
      // The laptop's page: its word is held on the way, and the turn's command comes the moment the turn is out.
      let arrive = () => {};
      const way = new Promise<void>((resolve) => { arrive = resolve; });
      vi.stubGlobal("window", {});
      vi.stubGlobal("fetch", async (_: string, init: RequestInit) => { await way; h.person = OWNER; return line(post("line", JSON.parse(String(init.body)))); });
      setThisDesktop("desk-laptop");
      let answer: unknown;
      const goesOut = async () => { answer = await command("open_tab"); return Response.json({ text: "Done." }); };
      const adapter = harness === "openclaw"
        ? new OpenClawGatewayAdapter({} as HarnessCapabilities, { request: goesOut, sessionKey: () => key } as unknown as ConstructorParameters<typeof OpenClawGatewayAdapter>[1])
        : new HermesAdapter({} as HarnessCapabilities, () => ({ sessionKey: key, devicePairing: {}, modelsReady: true }) as unknown as ReturnType<ConstructorParameters<typeof HermesAdapter>[1]>, goesOut as unknown as typeof fetch);
      const turn = adapter.sendTurn({ text: "Open the Map", attachments: [], idempotencyKey: "turn-0001" });
      await settle();
      expect(answer).toBeUndefined();
      arrive();
      await turn;
      expect(answer).toMatchObject({ ok: true, did: "clawbox: open_tab" });
      expect(await moved()).toEqual([1, 0]);
    });

    it("moves nothing when that one was closed or went to the background, and says so", async () => {
      const third = async (body: object) => { h.person = OWNER; await line(post("line", { desk: "desk-away-now", ...body })); };
      await says(OWNER, key, "desk-away-now");
      await third({ hidden: true });
      expect(await command("open_tab")).toMatchObject({ ok: false, code: "in_background", message: expect.stringContaining("nothing was moved") });
      await third({ gone: true });
      expect(await command("open_tab")).toEqual({ ok: false, code: "no_desktop", message: "The ClawBox desktop this chat or call was on has been closed, so nothing was moved." });
      expect(await moved()).toEqual([0, 0]);
    });

    it("moves the one used last when it is not known where it was said: a channel, or a chat on a page that is no desktop", async () => {
      await says(OWNER, key, "desk-laptop");
      const channel = harness === "openclaw" ? `${key} telegram` : "";
      expect(await (channel ? command("open_tab", channel) : (async () => { h.turns = []; h.calling = [[]]; return (await asks({ action: "open_tab", target: "map" })).json(); })())).toMatchObject({ ok: true });
      expect(await moved()).toEqual([0, 1]);
      await says(OWNER, key, null);
      expect(await command("open_tab")).toMatchObject({ ok: true });
      expect(await moved()).toEqual([0, 2]);
    });
  });

  it("on hermes, takes the one turn that runs for the asking one when Hermes does not say, and moves nothing when chats on two desktops ask", async () => {
    h.harness = "hermes";
    const [laptop, monitor] = [desktop(OWNER, "desk-laptop", 600_000), desktop(OWNER, "desk-monitor", 1_000)];
    open.push(laptop, monitor);
    await settle();
    await says(OWNER, "desktop", "desk-laptop");
    await says(OWNER, "desktop-two", "desk-monitor");
    h.turns = ["desktop"];
    expect(await (await asks({ action: "menu_open" })).json()).toMatchObject({ ok: true });
    h.turns = ["desktop", "desktop-two"];
    h.calling = [["desktop", "desktop-two"]];
    expect(await (await asks({ action: "menu_open" })).json()).toMatchObject({ ok: false, code: "whose_desktop", message: expect.stringContaining("nothing was moved") });
    await settle();
    expect([laptop.moved, monitor.moved]).toEqual([1, 0]);
  });

  it("takes nobody's word on another person's conversation", async () => {
    h.users = { value: [user("ivan")], known: true };
    const [laptop, monitor, ivan] = [desktop(OWNER, "desk-laptop", 600_000), desktop(OWNER, "desk-monitor", 1_000), desktop(IVAN, "desk-ivan")];
    open.push(laptop, monitor, ivan);
    await settle();
    await says(OWNER, "agent:main:main", "desk-laptop");
    await says(IVAN, "agent:main:main", "desk-monitor");
    expect(await (await asks({ action: "menu_open", conversation: marked("agent:main:main") })).json()).toMatchObject({ did: "clawbox: menu_open" });
    // Nor is another person's desktop his to be closed, or to be moved by a claim to it.
    h.person = IVAN;
    await line(post("line", { desk: "desk-laptop", gone: true }));
    expect(await (await asks({ action: "menu_open", conversation: marked("agent:main:main") })).json()).toMatchObject({ did: "clawbox: menu_open" });
    await says(OWNER, "agent:main:main", "desk-ivan");
    expect(await (await asks({ action: "menu_open", conversation: marked("agent:main:main") })).json()).toMatchObject({ ok: false, code: "no_desktop" });
    await settle();
    expect([laptop.moved, monitor.moved, ivan.moved]).toEqual([2, 0, 0]);
  });

  it("believes no name without the box's mark, and none that does not say who asks", async () => {
    h.users = { value: [user("ivan")], known: true };
    h.turns = ["agent:main:main", openclawUserMainKey("agent:main:main", "ivan")];
    const [owner, ivan] = [desktop(OWNER, "desk-owner"), desktop(IVAN, "desk-ivan")];
    open.push(owner, ivan);
    await settle();
    // Written by a model, marked with another key, a sub-agent's run, nothing at all.
    for (const conversation of ["agent:main:main", marked("agent:main:main", "guessed"), marked("agent:main:subagent:1"), "", undefined]) {
      expect(await (await asks({ action: "chat_open", conversation })).json(), String(conversation)).toMatchObject({ ok: false, code: "whose_desktop" });
    }
    expect([owner.moved, ivan.moved]).toEqual([0, 0]);
  });

  it("on hermes, with two people talking, moves the desktop of the one whose turn has the tool out, and nobody's when that is not one", async () => {
    h.harness = "hermes";
    h.users = { value: [user("ivan"), user("maria")], known: true };
    const [ivanKey, mariaKey] = [hermesUserMainKey("ivan"), hermesUserMainKey("maria")];
    h.turns = [mariaKey, ivanKey];
    const [ivan, maria] = [desktop(IVAN, "desk-ivan"), desktop(MARIA, "desk-maria")];
    open.push(ivan, maria);
    await settle();
    h.calling = [[ivanKey]];
    expect(await (await asks({ action: "menu_open" })).json()).toMatchObject({ did: "ivan: menu_open" });
    // Hermes' word on it can come a moment after the call itself.
    h.calling = [[]];
    setTimeout(() => { h.calling = [[mariaKey]]; }, 100);
    expect(await (await asks({ action: "menu_open" })).json()).toMatchObject({ did: "maria: menu_open" });
    // Ivan's is out already then: still hers, or nobody's while both have one.
    for (const [later, answer] of [[[mariaKey], { did: "maria: menu_open" }], [[mariaKey, ivanKey], { ok: false, code: "whose_desktop" }]] as const) {
      h.calling = [[ivanKey]];
      setTimeout(() => { h.calling = [[...later]]; }, 100);
      expect(await (await asks({ action: "menu_open" })).json()).toMatchObject(answer);
    }
    for (const calling of [[ivanKey, mariaKey], []]) {
      h.calling = [calling];
      expect(await (await asks({ action: "menu_open" })).json()).toMatchObject({ ok: false, code: "whose_desktop" });
    }
    // Ivan pressed Stop while his call was on its way: it moves nothing.
    h.turns = [mariaKey];
    h.stopped = [ivanKey];
    h.calling = [[ivanKey]];
    expect(await (await asks({ action: "menu_open" })).json()).toMatchObject({ ok: false, code: "whose_desktop" });
    // Nor while another chat of Ivan's goes on.
    h.turns = [mariaKey, userTabKeyFor(ivanKey, "0123456789ab")!];
    expect(await (await asks({ action: "menu_open" })).json()).toMatchObject({ ok: false, code: "whose_desktop" });
    await settle();
    expect([ivan.moved, maria.moved]).toEqual([1, 2]);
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
