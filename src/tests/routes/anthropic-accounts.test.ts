/**
 * /setup-api/anthropic/accounts — the box's Anthropic account pool (TASK-902).
 *
 * The route's own rules, with the pool mocked at its module boundary (its
 * storage and order are pinned in src/tests/unit/anthropic-accounts.test.ts):
 *
 *  - GET is readable by the owner AND the agent's MCP bearer — it is what the
 *    `anthropic_accounts` tool reads so a queue knows when to wait;
 *  - every write is the owner's alone, from the box's own pages;
 *  - a Claude account comes from the box's EXISTING sign-in flow, through the
 *    handoff file, and the handoff is consumed only once the account is stored;
 *  - nothing it answers ever carries a credential;
 *  - the test hook interrupts live runs through the runner, and marks the
 *    account itself only when there was no run to move.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import { saveEnv } from "@/tests/helpers/env";

const pool = vi.hoisted(() => ({
  describePool: vi.fn(),
  addOAuthAccount: vi.fn(),
  addApiKeyAccount: vi.fn(),
  replaceCredential: vi.fn(),
  relistLogin: vi.fn(),
  renameAccount: vi.fn(),
  reorderAccounts: vi.fn(),
  removeAccount: vi.fn(),
  clearLimit: vi.fn(),
  markLimited: vi.fn(),
  readAccounts: vi.fn(),
  setReturnToPrimary: vi.fn(),
  setPickMode: vi.fn(),
}));
vi.mock("@/lib/anthropic-accounts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/anthropic-accounts")>()),
  ...pool,
}));

const simulateAnthropicLimit = vi.hoisted(() => vi.fn());
const connectAnthropicForCoding = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/coding-agent", () => ({ simulateAnthropicLimit, connectAnthropicForCoding }));

const announceAnthropicLimit = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/coding-agent-notify", () => ({ announceAnthropicLimit }));

// The chat's half (src/lib/anthropic-gateway.ts, pinned in its own suite) and
// Settings → AI Models' "make this the default", at their module boundaries.
const gateway = vi.hoisted(() => ({ syncGatewayNow: vi.fn(), putChatOnPool: vi.fn() }));
vi.mock("@/lib/anthropic-gateway", () => gateway);
const setDefaultProvider = vi.hoisted(() => vi.fn());
const activeHarness = vi.hoisted(() => vi.fn(async (): Promise<"openclaw" | "hermes"> => "openclaw"));
vi.mock("@/lib/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness")>()),
  getActiveHarness: activeHarness,
}));
vi.mock("@/app/setup-api/providers/default/route", () => ({ POST: setDefaultProvider }));

const handoff = vi.hoisted(() => ({ readHandoffTokens: vi.fn(), clearHandoffTokens: vi.fn() }));
vi.mock("@/lib/oauth-handoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/oauth-handoff")>()),
  ...handoff,
}));

// openclaw.json as the chat's move reads it, and the removal of an override in it.
const openclaw = vi.hoisted(() => ({ readConfigStrict: vi.fn(), runOpenclawConfigUnset: vi.fn() }));
vi.mock("@/lib/openclaw-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-config")>()),
  ...openclaw,
}));

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
const ACCESS = "sk-ant-oat01-access-token-never-answered";
const REFRESH = "sk-ant-ort01-refresh-token-never-answered";

const VIEW = {
  accounts: [
    { id: "aaaaaaaa", label: "Work", email: "work@example.com", kind: "oauth", status: "limited", limitedUntil: 2_000, limitKind: "session", priority: 1, active: false, addedAt: 1, lastUsedAt: null, lastLimitedAt: 1 },
    { id: "bbbbbbbb", label: "Personal", email: "me@example.com", kind: "oauth", status: "ok", limitedUntil: null, limitKind: null, priority: 2, active: true, addedAt: 1, lastUsedAt: null, lastLimitedAt: null },
  ],
  health: { total: 2, healthy: 1, limited: 1, needsAttention: 0, allLimited: false, nextResetAt: 2_000 },
  activeAccountId: "bbbbbbbb",
  loginAvailable: false,
  gateway: { following: false, accountId: null, label: null, since: null },
  now: 1_000,
};

let GET: (req: Request) => Promise<Response>;
let POST: (req: Request) => Promise<Response>;
let session: SessionFixture;
let restore: () => void;
let fetchMock: ReturnType<typeof vi.fn>;

function req(method: "GET" | "POST", init: { body?: unknown; auth?: "cookie" | "bearer" | "none"; site?: string } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", host: "localhost" };
  const auth = init.auth ?? "cookie";
  if (auth === "cookie") headers.cookie = session.cookie;
  if (auth === "bearer") headers.authorization = `Bearer ${MCP_TOKEN}`;
  if (init.site !== undefined) headers["sec-fetch-site"] = init.site;
  return new Request("http://localhost/setup-api/anthropic/accounts", {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify(init.body ?? {}) } : {}),
  });
}

const post = (body: unknown, init: { auth?: "cookie" | "bearer" | "none"; site?: string } = {}) => POST(req("POST", { body, ...init }));

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  vi.resetModules();
  vi.clearAllMocks();
  pool.describePool.mockResolvedValue(VIEW);
  pool.addOAuthAccount.mockResolvedValue({ id: "cccccccc" });
  pool.addApiKeyAccount.mockResolvedValue({ id: "dddddddd" });
  pool.replaceCredential.mockResolvedValue({ id: "aaaaaaaa" });
  pool.relistLogin.mockResolvedValue({ id: "eeeeeeee" });
  pool.readAccounts.mockResolvedValue([
    { id: "aaaaaaaa", label: "Work", status: "ok", limitedUntil: null },
    { id: "bbbbbbbb", label: "Personal", status: "ok", limitedUntil: null },
  ]);
  pool.markLimited.mockResolvedValue({ newlyLimited: true, becameAllLimited: false, health: VIEW.health, account: {} });
  pool.setReturnToPrimary.mockResolvedValue(undefined);
  pool.setPickMode.mockResolvedValue(undefined);
  simulateAnthropicLimit.mockReturnValue([]);
  handoff.readHandoffTokens.mockResolvedValue({
    ok: true,
    tokens: { provider: "anthropic", accessToken: ACCESS, refreshToken: REFRESH, expiresIn: 28_800, accountEmail: "max2@example.com", createdAt: Date.now() },
  });
  handoff.clearHandoffTokens.mockResolvedValue(undefined);
  gateway.syncGatewayNow.mockResolvedValue({ status: "ok", code: "already", count: 2 });
  gateway.putChatOnPool.mockImplementation(async (setModel: () => Promise<{ ok: true } | { ok: false; error: string; status: number }>) => {
    const set = await setModel();
    return set.ok ? { ok: true, outcome: { status: "ok", code: "switched", count: 2 } } : { ok: false, code: "model_not_set", error: set.error, status: set.status };
  });
  setDefaultProvider.mockResolvedValue(new Response(JSON.stringify({ ok: true, provider: "anthropic", model: "anthropic/claude-opus-5-5" }), { status: 200 }));
  activeHarness.mockResolvedValue("openclaw");
  openclaw.readConfigStrict.mockResolvedValue({});
  openclaw.runOpenclawConfigUnset.mockResolvedValue(undefined);
  fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const route = await import("@/app/setup-api/anthropic/accounts/route");
  GET = route.GET;
  POST = route.POST;
});

afterEach(() => {
  vi.unstubAllGlobals();
  session.cleanup();
  restore();
});

describe("reading the pool", () => {
  it("answers the owner and the agent's MCP bearer alike — the queue needs it", async () => {
    for (const auth of ["cookie", "bearer"] as const) {
      const res = await GET(req("GET", { auth }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.health).toMatchObject({ healthy: 1, allLimited: false });
      expect(body.accounts.map((a: { label: string }) => a.label)).toEqual(["Work", "Personal"]);
    }
  });

  it("answers nobody else", async () => {
    expect((await GET(req("GET", { auth: "none" }))).status).toBe(401);
  });
});

describe("changing the pool", () => {
  it("refuses the agent's bearer on every write, and touches nothing", async () => {
    for (const body of [{ action: "connect_oauth" }, { action: "add_key", apiKey: KEY }, { action: "remove", id: "aaaaaaaa" }, { action: "simulate_limit", id: "aaaaaaaa" }]) {
      const res = await post(body, { auth: "bearer" });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("owner_only");
    }
    expect(pool.addOAuthAccount).not.toHaveBeenCalled();
    expect(pool.addApiKeyAccount).not.toHaveBeenCalled();
    expect(pool.removeAccount).not.toHaveBeenCalled();
    expect(simulateAnthropicLimit).not.toHaveBeenCalled();
  });

  it("refuses a write fired from another site, even with the owner's cookie", async () => {
    const res = await post({ action: "remove", id: "aaaaaaaa" }, { site: "cross-site" });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("cross_origin");
    expect(pool.removeAccount).not.toHaveBeenCalled();
  });

  it("takes a second Claude account from the box's own sign-in flow, and consumes the handoff only once it is stored", async () => {
    const res = await post({ action: "connect_oauth", label: "Max #2" });
    expect(res.status).toBe(200);
    expect(pool.addOAuthAccount).toHaveBeenCalledWith({
      label: "Max #2",
      email: "max2@example.com",
      tokens: { access: ACCESS, refresh: REFRESH, expires: expect.any(Number) },
    });
    const { tokens } = pool.addOAuthAccount.mock.calls[0][0] as { tokens: { expires: number } };
    expect(tokens.expires).toBeGreaterThan(Date.now() + 7 * 60 * 60_000);
    expect(handoff.clearHandoffTokens).toHaveBeenCalledTimes(1);
    const text = await res.text();
    expect(text).not.toContain(ACCESS);
    expect(text).not.toContain(REFRESH);
    expect(JSON.parse(text).accountId).toBe("cccccccc");
    // TASK-3422: one sign-in is enough for a coding run on it — Anthropic is
    // connected for the coding agent, with no trip to its settings.
    expect(connectAnthropicForCoding).toHaveBeenCalledTimes(1);
  });

  it("keeps the handoff for a retry when the account could not be stored", async () => {
    const { AnthropicAccountError } = await import("@/lib/anthropic-accounts");
    pool.addOAuthAccount.mockRejectedValue(new AnthropicAccountError("store_unavailable", "The store would not write."));
    const res = await post({ action: "connect_oauth" });
    expect(res.status).toBe(503);
    expect(handoff.clearHandoffTokens).not.toHaveBeenCalled();
    expect(connectAnthropicForCoding).not.toHaveBeenCalled();
  });

  it("refuses a sign-in that was not Anthropic's, or that is not there", async () => {
    handoff.readHandoffTokens.mockResolvedValueOnce({ ok: true, tokens: { provider: "openai", accessToken: "x", refreshToken: null, expiresIn: null, accountEmail: null, createdAt: Date.now() } });
    expect((await (await post({ action: "connect_oauth" })).json()).code).toBe("wrong_provider");
    handoff.readHandoffTokens.mockResolvedValueOnce({ ok: false, error: "No pending sign-in. Start it again." });
    const res = await post({ action: "connect_oauth" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("no_sign_in");
    expect(pool.addOAuthAccount).not.toHaveBeenCalled();
  });

  it("refuses a handoff that does not say it is Anthropic's — the device flow's older shape meant OpenAI", async () => {
    handoff.readHandoffTokens.mockResolvedValueOnce({ ok: true, tokens: { provider: null, accessToken: "x", refreshToken: null, expiresIn: null, accountEmail: null, createdAt: Date.now() } });
    const res = await post({ action: "connect_oauth" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("wrong_provider");
    expect(pool.addOAuthAccount).not.toHaveBeenCalled();
    expect(handoff.clearHandoffTokens).not.toHaveBeenCalled();
  });

  it("re-authenticates an account in place", async () => {
    await post({ action: "reauth_oauth", id: "aaaaaaaa" });
    expect(pool.replaceCredential).toHaveBeenCalledWith("aaaaaaaa", { kind: "oauth", tokens: expect.objectContaining({ access: ACCESS }), email: "max2@example.com" });
    expect(pool.addOAuthAccount).not.toHaveBeenCalled();
    expect(handoff.clearHandoffTokens).toHaveBeenCalledTimes(1);
  });

  it("answers a sign-in for a DIFFERENT Claude account with 409, stores nothing, and drops that account's handoff", async () => {
    const { AnthropicAccountError } = await import("@/lib/anthropic-accounts");
    for (const code of ["wrong_account", "duplicate"] as const) {
      handoff.clearHandoffTokens.mockClear();
      const details = { signedIn: "max2@example.com", expected: "work@example.com", label: "Work" };
      pool.replaceCredential.mockRejectedValueOnce(new AnthropicAccountError(code, "That sign-in is max2@example.com, not work@example.com.", details));
      const res = await post({ action: "reauth_oauth", id: "aaaaaaaa" });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.code).toBe(code);
      // The facts go with it, so the owner's card can say it in their language.
      expect(body.details).toEqual(details);
      expect(JSON.stringify(body)).not.toContain(ACCESS);
      // It can never renew this row; left behind it would only hold a live token.
      expect(handoff.clearHandoffTokens).toHaveBeenCalledTimes(1);
    }
    expect(pool.addOAuthAccount).not.toHaveBeenCalled();
  });

  it("keeps the handoff for a retry when a re-authentication could not be stored", async () => {
    const { AnthropicAccountError } = await import("@/lib/anthropic-accounts");
    pool.replaceCredential.mockRejectedValueOnce(new AnthropicAccountError("store_unavailable", "The store would not write."));
    const res = await post({ action: "reauth_oauth", id: "aaaaaaaa" });
    expect(res.status).toBe(503);
    expect(handoff.clearHandoffTokens).not.toHaveBeenCalled();
  });

  it("sends each key action to its own operation", async () => {
    let res = await post({ action: "replace_key", id: "dddddddd", apiKey: KEY });
    expect(res.status).toBe(200);
    expect(pool.replaceCredential).toHaveBeenCalledWith("dddddddd", { kind: "api_key", key: KEY });
    expect(pool.addApiKeyAccount).not.toHaveBeenCalled();
    res = await post({ action: "add_key", apiKey: KEY });
    expect(res.status).toBe(200);
    expect(pool.addApiKeyAccount).toHaveBeenCalledTimes(1);
    expect(pool.replaceCredential).toHaveBeenCalledTimes(1);
  });

  it("adds an API key only once it has the shape of one, and refuses one Anthropic rejects", async () => {
    let res = await post({ action: "add_key", apiKey: "hunter2" });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    res = await post({ action: "add_key", apiKey: KEY });
    expect((await res.json()).code).toBe("rejected");
    expect(pool.addApiKeyAccount).not.toHaveBeenCalled();
    res = await post({ action: "add_key", apiKey: KEY, label: "CI key" });
    expect(res.status).toBe(200);
    expect(pool.addApiKeyAccount).toHaveBeenCalledWith({ label: "CI key", key: KEY });
    const body = await res.json();
    expect(body.verified).toBe(true);
    expect(JSON.stringify(body)).not.toContain(KEY);
  });

  it("answers a pool refusal with its own status and code", async () => {
    const { AnthropicAccountError } = await import("@/lib/anthropic-accounts");
    pool.removeAccount.mockRejectedValue(new AnthropicAccountError("not_found", "There is no Anthropic account with that id on this ClawBox."));
    const res = await post({ action: "remove", id: "zzzzzzzz" });
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("not_found");
    expect((await post({ action: "nope" })).status).toBe(400);
  });

  it("passes the order, the label and a limit's removal through", async () => {
    await post({ action: "reorder", ids: ["bbbbbbbb", "aaaaaaaa"] });
    expect(pool.reorderAccounts).toHaveBeenCalledWith(["bbbbbbbb", "aaaaaaaa"]);
    await post({ action: "rename", id: "aaaaaaaa", label: "Office" });
    expect(pool.renameAccount).toHaveBeenCalledWith("aaaaaaaa", "Office");
    await post({ action: "clear_limit", id: "aaaaaaaa" });
    expect(pool.clearLimit).toHaveBeenCalledWith("aaaaaaaa");
  });
});

describe("the test hook", () => {
  it("interrupts the live runs on that account through the runner, and leaves the recording to their settle", async () => {
    simulateAnthropicLimit.mockReturnValue(["run-abc123"]);
    const res = await post({ action: "simulate_limit", id: "aaaaaaaa", minutes: 20 });
    expect(res.status).toBe(200);
    expect((await res.json()).interrupted).toEqual(["run-abc123"]);
    const [id, until] = simulateAnthropicLimit.mock.calls[0] as [string, number];
    expect(id).toBe("aaaaaaaa");
    expect(until - Date.now()).toBeGreaterThan(19 * 60_000);
    // The run's own settle records the limit and sends the one notice.
    expect(pool.markLimited).not.toHaveBeenCalled();
    expect(announceAnthropicLimit).not.toHaveBeenCalled();
  });

  it("marks the account itself when no run was on it — and leaves the swap and its notice to the pool's move (TASK-1260)", async () => {
    await post({ action: "simulate_limit", id: "aaaaaaaa" });
    expect(pool.markLimited).toHaveBeenCalledWith("aaaaaaaa", expect.any(Number), "session", { source: "owner" });
    // The notice is src/lib/anthropic-swap.ts's, sent once for the move the
    // mark causes (pinned in anthropic-swap.test.ts) — never a second one here.
    expect(announceAnthropicLimit).not.toHaveBeenCalled();
  });
});

describe("the owner's preference (TASK-1260)", () => {
  it("turns \"return to the first account\" on and off, owner-only", async () => {
    expect((await post({ action: "set_return_to_primary", on: true })).status).toBe(200);
    expect(pool.setReturnToPrimary).toHaveBeenCalledWith(true);
    expect((await post({ action: "set_return_to_primary", on: "yes" })).status).toBe(400);
    expect((await post({ action: "set_return_to_primary", on: false }, { auth: "bearer" })).status).toBe(403);
    expect(pool.setReturnToPrimary).toHaveBeenCalledTimes(1);
  });

  it("sets how the next account is picked — the owner's order or the most room — owner-only, and nothing else", async () => {
    expect((await post({ action: "set_pick_mode", mode: "most-room" })).status).toBe(200);
    expect(pool.setPickMode).toHaveBeenCalledWith("most-room");
    expect((await post({ action: "set_pick_mode", mode: "order" })).status).toBe(200);
    expect(pool.setPickMode).toHaveBeenLastCalledWith("order");
    expect((await post({ action: "set_pick_mode", mode: "round-robin" })).status).toBe(400);
    expect((await post({ action: "set_pick_mode" })).status).toBe(400);
    expect((await post({ action: "set_pick_mode", mode: "most-room" }, { auth: "bearer" })).status).toBe(403);
    expect(pool.setPickMode).toHaveBeenCalledTimes(2);
  });

  it("refuses an account that is not there", async () => {
    const res = await post({ action: "simulate_limit", id: "zzzzzzzz" });
    expect(res.status).toBe(404);
    expect(simulateAnthropicLimit).not.toHaveBeenCalled();
  });
});

describe("the chat on the pool's Claude accounts (TASK-1260)", () => {
  it("says whether this box's chat can run on the pool at all", async () => {
    const body = await (await GET(req("GET"))).json();
    expect(body.gateway).toEqual({ following: false, accountId: null, label: null, since: null, available: true });
  });

  it("puts the accounts in, then sets the chat's model through Settings → AI Models' own path", async () => {
    const res = await post({ action: "use_for_chat" });
    expect(res.status).toBe(200);
    expect(gateway.putChatOnPool).toHaveBeenCalledTimes(1);
    expect(setDefaultProvider).toHaveBeenCalledTimes(1);
    const asked = setDefaultProvider.mock.calls[0][0] as Request;
    expect(await asked.json()).toEqual({ provider: "anthropic" });
    expect((await res.json()).model).toBe("anthropic/claude-opus-5-5");
  });

  it("offers and accepts nothing while Hermes is the active harness (a dual box) — the model switch would move Hermes' chat", async () => {
    activeHarness.mockResolvedValue("hermes");
    expect((await (await GET(req("GET"))).json()).gateway.available).toBe(false);
    const res = await post({ action: "use_for_chat" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("no_gateway");
    expect(gateway.putChatOnPool).not.toHaveBeenCalled();
    expect(setDefaultProvider).not.toHaveBeenCalled();
  });

  it("is the owner's alone, from the box's own pages", async () => {
    expect((await post({ action: "use_for_chat" }, { auth: "bearer" })).status).toBe(403);
    expect((await post({ action: "use_for_chat" }, { site: "cross-site" })).status).toBe(403);
    expect(gateway.putChatOnPool).not.toHaveBeenCalled();
  });

  it("answers a refusal with its own code — the model route's in words the owner can act on", async () => {
    setDefaultProvider.mockResolvedValue(new Response(JSON.stringify({ error: "That provider is switched off. Switch it on first.", kind: "provider_disabled", provider: "anthropic" }), { status: 409 }));
    const res = await post({ action: "use_for_chat" });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("model_not_set");
    expect(body.error).toBe("Anthropic is switched off in Settings → Providers. Switch it on first.");
    gateway.putChatOnPool.mockResolvedValue({ ok: false, code: "no_claude_account", error: "No Claude account on this box can answer.", status: 409 });
    expect((await (await post({ action: "use_for_chat" })).json()).code).toBe("no_claude_account");
  });

  it("answers a chat that did move as done, carrying what the box reported about the model write as the card's note", async () => {
    gateway.putChatOnPool.mockResolvedValue({
      ok: true,
      outcome: { status: "ok", code: "switched", count: 2 },
      warning: "The chat now runs on these accounts, but setting its model reported: Failed to switch chat model",
    });
    const res = await post({ action: "use_for_chat" });
    expect(res.status).toBe(200);
    expect((await res.json()).warning).toBe("The chat now runs on these accounts, but setting its model reported: Failed to switch chat model");
  });

  describe("an Anthropic API-key override left for the chat (TASK-3422)", () => {
    const OVERRIDE = { models: { providers: { anthropic: { baseUrl: "https://api.anthropic.com/v1", apiKey: "sk-ant-api03-old-inline-key" } } } };

    it("is removed before the chat's model is set, and the move succeeds", async () => {
      openclaw.readConfigStrict.mockResolvedValue(OVERRIDE);
      openclaw.runOpenclawConfigUnset.mockImplementation(async () => {
        // Removed BEFORE the model is set, inside the move.
        expect(setDefaultProvider).not.toHaveBeenCalled();
      });

      const res = await post({ action: "use_for_chat" });

      expect(res.status).toBe(200);
      expect(openclaw.runOpenclawConfigUnset).toHaveBeenCalledWith("models.providers.anthropic", expect.anything());
      expect(setDefaultProvider).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(await res.json())).not.toContain("sk-ant-api03-old-inline-key");
    });

    it("fails the move in words when it cannot be removed, even when the chat already answers on Claude", async () => {
      openclaw.readConfigStrict.mockResolvedValue(OVERRIDE);
      openclaw.runOpenclawConfigUnset.mockRejectedValue(new Error("config locked"));
      // The gateway reads the chat as on Claude already (the key's own model).
      gateway.putChatOnPool.mockImplementation(async (setModel: () => Promise<{ ok: true } | { ok: false; error: string; status: number }>) => {
        const set = await setModel();
        return set.ok
          ? { ok: true, outcome: { status: "ok", code: "switched", count: 2 } }
          : { ok: true, outcome: { status: "ok", code: "switched", count: 2 }, warning: `The chat now runs on these accounts, but setting its model reported: ${set.error}` };
      });

      const res = await post({ action: "use_for_chat" });

      expect(res.status).toBeGreaterThanOrEqual(400);
      const body = await res.json();
      expect(body.success).toBeUndefined();
      expect(body.error).toMatch(/API key/);
      expect(setDefaultProvider).not.toHaveBeenCalled();
    });

    it("removes nothing when there is no override", async () => {
      const res = await post({ action: "use_for_chat" });

      expect(res.status).toBe(200);
      expect(openclaw.runOpenclawConfigUnset).not.toHaveBeenCalled();
    });
  });

  it("brings the gateway in line at once after a change of the owner's that does not move the active account", async () => {
    await post({ action: "connect_oauth" });
    await post({ action: "rename", id: "aaaaaaaa", label: "Work 2" });
    await post({ action: "remove", id: "aaaaaaaa" });
    expect(gateway.syncGatewayNow).toHaveBeenCalledTimes(2);
  });
});
