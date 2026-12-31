/**
 * Slack in Settings → Connections (TASK-4098) against a stand-in on loopback:
 * the sign-in with PKCE through the relay, renewal, disconnect, what the
 * assistant may do, and who is refused. `box.close()` fails a test in which a
 * token was answered or logged anywhere.
 */
import crypto from "crypto";
import fs from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectionsBox, ORIGIN, SECRET, type Answer, type Asked, type ConnectionsBox } from "@/tests/helpers/connections-box";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const h = vi.hoisted(() => ({ harness: "openclaw", talking: [] as string[] }));
vi.mock("@/lib/harness", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/harness")>()), getActiveHarness: async () => h.harness }));
vi.mock("@/lib/harness/hermes-live-turn", () => ({ liveTurnKeys: () => h.talking.map((sessionKey) => ({ sessionKey })), stoppedTurnKeys: () => [] }));
vi.mock("@/lib/openclaw-gateway-ws", () => ({ gatewayWsActiveSessions: async () => ({ mainSessionKey: "agent:main:main", sessionKeys: h.talking }), gatewayWsStoppedSessions: async () => [] }));

const OWNER = "agent:main:main";
const ACCOUNT = "owner (Acme)";
const TOKEN = "/api/oauth.v2.access";
const HISTORY = "/api/conversations.history";
const INFO = "/api/conversations.info";
const POST = "/api/chat.postMessage";

let box: ConnectionsBox;
let status: (req: Request) => Promise<Response>;
let start: (req: Request) => Promise<Response>;
let callback: (req: Request) => Promise<Response>;
let disconnect: (req: Request) => Promise<Response>;
let assistant: (req: Request) => Promise<Response>;
let connections: (req: Request) => Promise<Response>;

const params = (request: Asked) => Object.fromEntries(new URLSearchParams(request.body));
const user = (turn: number, more: Record<string, unknown> = {}) => ({ id: "U1", access_token: `${SECRET}access-${turn}`, token_type: "user", ...more });
const rotating = (turn: number, seconds = 43_200) => user(turn, { refresh_token: `${SECRET}refresh-${turn}`, expires_in: seconds });
const allowed = (request: Asked, turn: number) => request.headers.authorization === `Bearer ${SECRET}access-${turn}`;
const use = (action: string, more: Record<string, unknown> = {}, conversation = box.named(OWNER)) => box.ask(assistant, "assistant", { action, conversation, ...more }, {});

async function open(clientId = "test-client") {
  h.harness = "openclaw";
  h.talking = [];
  box = await connectionsBox({ CLAWBOX_SLACK_CLIENT_ID: clientId }, "CLAWBOX_SLACK_API_ORIGIN");
  ({ GET: status } = await import("@/app/setup-api/slack/connect/route"));
  ({ POST: start } = await import("@/app/setup-api/slack/connect/start/route"));
  ({ GET: callback } = await import("@/app/setup-api/slack/connect/callback/route"));
  ({ POST: disconnect } = await import("@/app/setup-api/slack/connect/disconnect/route"));
  ({ POST: assistant } = await import("@/app/setup-api/slack/assistant/route"));
  ({ GET: connections } = await import("@/app/setup-api/connections/route"));
  Object.assign(box.routes, { "/setup-api/slack/assistant": assistant });
  box.answers.set("/api/auth.test", () => ({ ok: true, user: "owner", team: "Acme", user_id: "U1" }));
  box.answers.set("/api/auth.revoke", () => ({ ok: true, revoked: true }));
  box.answers.set(INFO, () => ({ ok: true, channel: { is_im: false, is_mpim: false } }));
}

/** Press Connect; what Slack's own page is asked for. */
async function begin(origin = ORIGIN) {
  const started = await box.ask(start, "owner", {}, { origin });
  expect(started.body.state, started.text).toBe("waiting");
  return new URL(String(started.body.url));
}
/** Slack's answer as the relay hands it on: to the address in the state, with Slack's query. */
function answered(url: URL, query: Record<string, string>, by: "owner" | "alice" | "nobody" | "assistant" = "owner") {
  const state = url.searchParams.get("state")!;
  expect(Buffer.from(state.split(".")[1], "base64url").toString()).toBe(ORIGIN);
  return box.ask(callback, by, undefined, {}, `/setup-api/slack/connect/callback?${new URLSearchParams({ state, ...query })}`);
}
async function connect(authed_user: Record<string, unknown> = user(1)) {
  const url = await begin();
  box.answers.set(TOKEN, () => ({ ok: true, authed_user, team: { name: "Acme" } }));
  expect(await answered(url, { code: "slack-code" })).toMatchObject({ status: 200, text: expect.stringContaining(ACCOUNT) });
}

beforeEach(() => open());
afterEach(() => box.close());

describe("signing in through the relay", () => {
  it("asks Slack for a user token with PKCE, exchanges the code without a secret, and is connected", async () => {
    const url = await begin();
    expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2/authorize");
    const asked = Object.fromEntries(url.searchParams);
    expect(asked).toEqual({
      client_id: "test-client", scope: "", user_scope: "search:read,channels:read,groups:read,channels:history,groups:history,users:read,chat:write",
      redirect_uri: "https://clawbox.com/oauth/slack/callback", state: expect.stringMatching(/^v1\.[\w-]+\.[\w-]{43}$/),
      code_challenge: expect.stringMatching(/^[\w-]{43}$/), code_challenge_method: "S256",
    });
    expect(box.mode("slack-connect-state.json")).toBe(0o600);
    const verifier = String(box.kept("slack-connect-state.json").verifier);
    expect(crypto.createHash("sha256").update(verifier).digest("base64url")).toBe(asked.code_challenge);

    box.answers.set(TOKEN, () => ({ ok: true, authed_user: user(1) }));
    const done = await answered(url, { code: "slack-code" });
    expect(done).toMatchObject({ status: 200, text: expect.stringContaining('data-result="connected"') });
    expect(box.asksFor(TOKEN).map(params)).toEqual([{ client_id: "test-client", code: "slack-code", code_verifier: verifier, redirect_uri: "https://clawbox.com/oauth/slack/callback" }]);
    expect(box.said.join("\n")).not.toContain(verifier);
    expect((await box.ask(status, "owner")).body).toEqual({ configured: true, state: "connected", account: ACCOUNT });
    expect(box.files("slack")).toEqual(["slack-connect.json"]);
    expect(box.mode("slack-connect.json")).toBe(0o600);
    expect((await box.ask(connections, "assistant")).body).toEqual({ microsoft: false, slack: true });
    expect((await box.ask(start, "owner", {})).body).toMatchObject({ code: "already_connected" });
  });

  it("still says waiting while the answer is being exchanged, for a card told otherwise stops looking", async () => {
    const seen: unknown[] = [];
    box.answers.set(TOKEN, async () => { seen.push((await box.ask(status, "owner")).body); return { ok: true, authed_user: user(1) }; });
    expect((await answered(await begin(), { code: "slack-code" })).status).toBe(200);
    expect(seen).toEqual([{ configured: true, state: "waiting", account: null }]);
    expect((await box.ask(status, "owner")).body.state).toBe("connected");
  });

  it("takes a state once, only its own, and only in time", async () => {
    box.answers.set(TOKEN, () => ({ ok: false, error: "invalid_code" }));
    const url = await begin();
    const other = new URL(url);
    other.searchParams.set("state", `${url.searchParams.get("state")!.slice(0, -1)}!`);
    expect((await answered(other, { code: "slack-code" })).text).toContain('data-result="failed"');
    // That was not the answer it waits for: it still waits.
    expect((await box.ask(status, "owner")).body.state).toBe("waiting");
    expect(box.asksFor(TOKEN)).toEqual([]);

    expect((await answered(url, { code: "slack-code" })).status).toBe(400);
    expect((await answered(url, { code: "slack-code" })).status).toBe(400);
    expect(box.asksFor(TOKEN)).toHaveLength(1);

    const late = await begin();
    fs.writeFileSync(box.file("slack-connect-state.json"), JSON.stringify({ ...box.kept("slack-connect-state.json"), expiresAt: Date.now() - 1 }));
    expect((await answered(late, { code: "slack-code" })).status).toBe(400);
    expect(box.asksFor(TOKEN)).toHaveLength(1);
    expect((await box.ask(status, "owner")).body.state).toBe("none");
  });

  it.each([
    ["the owner said no at Slack", { error: "access_denied" }, null, "declined"],
    ["Slack wants a client secret", { code: "c" }, { ok: false, error: "bad_client_secret" }, "app_setup"],
    ["the workspace does not let the app in", { code: "c" }, { ok: false, error: "team_access_not_granted" }, "blocked"],
    ["Slack does not answer", { code: "c" }, { status: 503, text: "down" }, "no_answer"],
    ["only a bot token came", { code: "c" }, { ok: true, access_token: `${SECRET}bot` }, "failed"],
  ])("says so when %s, in the browser's language", async (_what, query, answer, problem) => {
    if (answer) box.answers.set(TOKEN, () => answer as Answer);
    const url = await begin();
    const page = await answered(url, query as Record<string, string>);
    expect(page.status).toBe(400);
    expect(page.text).toContain(`data-result="${problem}"`);
    expect((await box.ask(status, "owner")).body).toEqual({ configured: true, state: "none", account: null });
    expect(box.files("slack")).toEqual([]);
  });

  it("keeps the permission Slack gave when only the name cannot be had", async () => {
    const url = await begin();
    box.answers.set(TOKEN, () => ({ ok: true, authed_user: user(1), team: { name: "Acme" } }));
    box.answers.set("/api/auth.test", () => ({ status: 503, text: "down" }));
    expect((await answered(url, { code: "slack-code" })).status).toBe(200);
    expect((await box.ask(status, "owner")).body).toEqual({ configured: true, state: "connected", account: "U1 (Acme)" });
  });

  it("connects only from an address the relay can send the browser back to", async () => {
    // The page is really open there, so the browser names it as Origin and as Host.
    const away = await box.ask(start, "owner", {}, { origin: "https://box.example.com", host: "box.example.com", "x-forwarded-proto": "https" });
    expect(away).toMatchObject({ status: 400, body: { state: "none", problem: "unsupported_address" } });
    expect(box.files("slack")).toEqual([]);
  });

  it("signs in with the built-in id when the box names none", async () => {
    await box.close();
    await open("");
    expect((await box.ask(status, "owner")).body).toEqual({ configured: true, state: "none", account: null });
    expect((await begin()).searchParams.get("client_id")).toBe("4295345919840.13013058614823");
  });

  it("offers nothing when it is switched off", async () => {
    await box.close();
    await open("off");
    expect(await use("channels")).toMatchObject({ status: 409, body: { code: "not_connected" } });
    expect(await box.ask(start, "owner", {})).toMatchObject({ status: 404, body: { code: "not_configured" } });
    expect((await box.ask(status, "owner")).body).toEqual({ configured: false, state: "none", account: null });
    expect(box.asked).toEqual([]);
  });
});

describe("keeping the sign-in", () => {
  const listed = (turn: number) => box.answers.set("/api/users.conversations", (request) => (allowed(request, turn) ? { ok: true, channels: [] } : { ok: false, error: "token_expired" }));

  it("uses a token that does not end as it is, and needs a new sign-in once Slack has ended it", async () => {
    await connect();
    listed(1);
    expect((await use("channels")).status).toBe(200);
    box.answers.set("/api/users.conversations", () => ({ ok: false, error: "token_revoked" }));
    expect(await use("channels")).toMatchObject({ status: 409, body: { code: "sign_in_needed" } });
    const before = box.asked.length;
    expect(await use("channels")).toMatchObject({ status: 409, body: { code: "sign_in_needed" } });
    expect(box.asked).toHaveLength(before);
    expect((await box.ask(status, "owner")).body).toEqual({ configured: true, state: "expired", account: ACCOUNT });
    expect(fs.readFileSync(box.file("slack-connect.json"), "utf-8")).not.toContain(SECRET);
    await connect();
  });

  it("renews once for two questions at a time when Slack gave a refresh token, with the client id alone", async () => {
    await connect(rotating(1, 1));
    // Slack shows a renewed user token at the top of its answer.
    box.answers.set(TOKEN, () => ({ ok: true, ...rotating(2) }));
    listed(2);
    expect((await Promise.all([use("channels"), use("channels")])).map((one) => one.status)).toEqual([200, 200]);
    expect(box.asksFor(TOKEN).slice(1).map(params)).toEqual([{ grant_type: "refresh_token", client_id: "test-client", refresh_token: `${SECRET}refresh-1` }]);
    expect(box.kept("slack-connect.json")).toMatchObject({ account: ACCOUNT, accessToken: `${SECRET}access-2`, refreshToken: `${SECRET}refresh-2` });
  });

  it("needs a new sign-in after a refused renewal, and keeps the old one when Slack only did not answer", async () => {
    await connect(rotating(1, 1));
    const busy: Answer[] = [{ ok: false, error: "ratelimited" }, { ok: false, error: "rate_limited" }, ...[429, 503].map((code) => ({ status: code, json: { ok: false, error: "something_else" } }))];
    for (const answer of busy) {
      box.answers.set(TOKEN, () => answer);
      expect(await use("channels")).toMatchObject({ status: 502, body: { code: "no_answer" } });
    }
    expect(box.kept("slack-connect.json")).toMatchObject({ refreshToken: `${SECRET}refresh-1` });
    expect((await box.ask(status, "owner")).body.state).toBe("connected");
    box.answers.set(TOKEN, () => ({ ok: false, error: "invalid_refresh_token" }));
    expect(await use("channels")).toMatchObject({ status: 409, body: { code: "sign_in_needed" } });
    expect((await box.ask(status, "owner")).body.state).toBe("expired");
  });

  it("ends the permission at Slack on a disconnect, and leaves nothing on the box", async () => {
    await connect();
    expect((await box.ask(disconnect, "owner", {})).body).toEqual({ configured: true, state: "none", account: null, revoked: true });
    expect(box.asksFor("/api/auth.revoke").map((request) => request.headers.authorization)).toEqual([`Bearer ${SECRET}access-1`]);
    expect(box.files("slack")).toEqual([]);
    // Slack ends an access token alone, and the refresh token may outlive it there.
    await connect(rotating(1));
    expect((await box.ask(disconnect, "owner", {})).body).toMatchObject({ state: "none", revoked: false });
    expect(box.files("slack")).toEqual([]);
  });

  it("disconnects the account the card showed, and not another one connected since", async () => {
    await connect();
    expect(await box.ask(disconnect, "owner", { account: "before (Acme)" })).toMatchObject({ status: 409, body: { state: "connected", account: ACCOUNT, problem: "failed" } });
    expect(box.asksFor("/api/auth.revoke")).toEqual([]);
    expect((await box.ask(disconnect, "owner", { account: ACCOUNT })).body).toMatchObject({ state: "none", revoked: true });
  });

  it("disconnects nothing on a request it cannot read", async () => {
    await connect();
    for (const [body, code] of [[[], 400], ["before (Acme)", 400], [{ account: 5 }, 400], [{ account: "x".repeat(5_000) }, 413]] as const) {
      expect((await box.ask(disconnect, "owner", body)).status).toBe(code);
    }
    expect((await box.ask(status, "owner")).body.state).toBe("connected");
  });

  it("removes the token all the same when Slack does not answer, and says that Slack did not confirm", async () => {
    await connect();
    box.answers.set("/api/auth.revoke", () => ({ status: 503, text: "down" }));
    expect((await box.ask(disconnect, "owner", {})).body).toEqual({ configured: true, state: "none", account: null, revoked: false });
    expect(box.files("slack")).toEqual([]);
  });

  it("forgets a sign-in under way when the owner cancels it, and its answer opens nothing any more", async () => {
    const url = await begin();
    expect((await box.ask(disconnect, "owner", {})).body).toEqual({ configured: true, state: "none", account: null });
    expect((await answered(url, { code: "slack-code" })).status).toBe(400);
    expect(box.asked).toEqual([]);
    expect(box.files("slack")).toEqual([]);
  });
});

describe("only the owner", () => {
  it("refuses every route to another person of the box, to nobody, and to the assistant", async () => {
    const url = await begin();
    for (const [handler, body] of [[status], [start, {}], [disconnect, {}]] as const) {
      expect(await box.ask(handler, "alice", body)).toMatchObject({ status: 403, body: { code: "owner_only" } });
      expect((await box.ask(handler, "nobody", body)).status).toBe(401);
      expect([401, 403]).toContain((await box.ask(handler, "assistant", body)).status);
    }
    for (const by of ["alice", "nobody", "assistant"] as const) expect([401, 403], by).toContain((await answered(url, { code: "slack-code" }, by)).status);
    for (const handler of [start, disconnect]) {
      expect(await box.ask(handler, "owner", {}, { origin: "https://elsewhere.example" })).toMatchObject({ status: 403, body: { code: "cross_origin" } });
    }
    expect(box.asked).toEqual([]);
    expect((await box.ask(status, "owner")).body.state).toBe("waiting");
  });

  it("refuses the tools to another person of the box, and does nothing without confirm", async () => {
    await connect();
    const before = box.asked.length;
    const post = { channel: "C1ABC", text: "hello", confirm: true };
    const tool = (name: string, args: Record<string, unknown>, key: string) => box.tool("openclaw", { microsoft: false, slack: true }, name, { ...args, conversation: box.named(key) });
    for (const [name, args] of [["slack_search", { query: "x" }], ["slack_channels", {}], ["slack_read", { channel: "C1ABC" }], ["slack_post", post]] as const) {
      for (const key of ["agent:main:clawbox-user-alice", "agent:main:cron:nightly"]) {
        expect(await tool(name, args, key), name).toMatchObject({ isError: true, error: { code: "AUTH_FAILED", message: expect.stringContaining("box owner's") } });
      }
    }
    expect(await tool("slack_post", { ...post, confirm: undefined }, OWNER)).toMatchObject({ isError: true, error: { message: expect.stringContaining("Nothing was done") } });
    for (const confirm of [undefined, false, "true", 1]) expect(await use("post", { ...post, confirm })).toMatchObject({ status: 400, body: { code: "confirm_required" } });
    expect(box.asked).toHaveLength(before);

    box.answers.set("/api/chat.postMessage", () => ({ ok: true, channel: "C1ABC", ts: "1767600000.000100" }));
    expect(await tool("slack_post", post, OWNER)).toMatchObject({ isError: false, text: expect.stringContaining('"posted": true') });
  });
});

describe("Cancel while Slack is sending the owner back", () => {
  it("lets no sign-in be finished behind it, whose permission would stay at Slack", async () => {
    const url = await begin();
    box.answers.set(TOKEN, () => ({ ok: true, authed_user: user(1), team: { name: "Acme" } }));
    const { oneAtATime } = await import("@/lib/connections/store");
    // Both wait for their turn, Cancel first.
    let go = () => {};
    const busy = oneAtATime("slack", () => new Promise<void>((resolve) => { go = resolve; }));
    const cancelled = box.ask(disconnect, "owner", {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    const back = answered(url, { code: "slack-code" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    go();
    await busy;
    expect((await cancelled).body).toEqual({ configured: true, state: "none", account: null });
    expect((await back).text).toContain('data-result="failed"');
    expect(box.asksFor(TOKEN)).toEqual([]);
    expect(box.files("slack")).toEqual([]);
  });
});

describe("what the assistant can do", () => {
  beforeEach(() => connect());
  const last = () => box.asked[box.asked.length - 1];

  it("searches, newest first, and names the thread of each message", async () => {
    box.answers.set("/api/search.messages", () => ({ ok: true, messages: { pagination: { page: 1, page_count: 3 }, matches: [
      { channel: { id: "C1ABC", name: "sales" }, username: "maria", ts: "1767600060.000200", text: "for <@U2|Ivan> &amp; co", permalink: "https://acme.slack.com/archives/C1ABC/p1?thread_ts=1767600000.000100" },
    ] } }));
    expect((await use("search", { query: "invoice in:sales", limit: 500 })).body).toEqual({
      next_page: "2",
      messages: [{ channel: "C1ABC", channel_name: "sales", thread: "1767600000.000100", time: "2026-01-05T08:01:00.000Z", link: "https://acme.slack.com/archives/C1ABC/p1?thread_ts=1767600000.000100", from: "maria", text: "for @Ivan & co" }],
    });
    expect(params(last())).toEqual({ query: "invoice in:sales", count: "20", page: "1", sort: "timestamp" });
  });

  it("lists the owner's channels, page by page", async () => {
    box.answers.set("/api/users.conversations", () => ({ ok: true, channels: [{ id: "G1ABC", name: "board", is_private: true, purpose: { value: "The board" } }], response_metadata: { next_cursor: "abc=" } }));
    expect((await use("channels")).body).toEqual({ next_page: "abc=", channels: [{ channel: "G1ABC", private: true, name: "board", about: "The board" }] });
    await use("channels", { page: "abc=" });
    expect(params(last())).toMatchObject({ types: "public_channel,private_channel", cursor: "abc=" });
  });

  it("reads a channel and a thread, 15 messages at a time, with people by name", async () => {
    box.answers.set("/api/users.info", (request) => (params(request).user === "U2" ? { ok: true, user: { name: "ivan", profile: { display_name: "Ivan" } } } : { ok: false, error: "user_not_found" }));
    box.answers.set(HISTORY, () => ({ ok: true, messages: [{ user: "U2", ts: "1767600000.000100", text: "ask <@U3>", reply_count: 2, files: [{ name: "plan.pdf" }] }], response_metadata: { next_cursor: "next=" } }));
    expect((await use("read", { channel: "C1ABC" })).body).toEqual({
      next_page: "next=", messages: [{ thread: "1767600000.000100", replies: 2, time: "2026-01-05T08:00:00.000Z", from: "Ivan", text: "ask @U3", files: ["plan.pdf"] }],
    });
    expect(params(box.asksFor(HISTORY)[0])).toEqual({ channel: "C1ABC", limit: "15" });
    box.answers.set("/api/conversations.replies", () => ({ ok: true, messages: [] }));
    await use("read", { channel: "C1ABC", thread: "1767600000.000100" });
    expect(params(last())).toEqual({ channel: "C1ABC", limit: "15", ts: "1767600000.000100" });
  });

  it("asks once when Slack says to wait, and says for how long", async () => {
    box.answers.set(HISTORY, () => ({ status: 429, headers: { "Retry-After": "57" }, json: { ok: false, error: "ratelimited" } }));
    const said = await box.tool("openclaw", { microsoft: false, slack: true }, "slack_read", { channel: "C1ABC", conversation: box.named(OWNER) });
    expect(said).toMatchObject({ isError: true, error: { message: "Slack takes no more requests now: try again in 57 seconds.", next: expect.stringContaining("Do not call it again before that") } });
    expect(box.asksFor(HISTORY)).toHaveLength(1);
  });

  it("posts plain text that calls nobody, in a channel or a thread, and never to a person", async () => {
    box.answers.set("/api/chat.postMessage", () => ({ ok: true, channel: "C1ABC", ts: "1767600000.000100" }));
    expect((await use("post", { channel: "C1ABC", text: "<!channel> a & b", confirm: true })).body).toEqual({ posted: true, channel: "C1ABC", thread: "1767600000.000100" });
    expect(params(last())).toEqual({ channel: "C1ABC", text: "&lt;!channel&gt; a &amp; b" });
    await use("post", { channel: "C1ABC", text: "yes", thread: "1767600000.000100", confirm: true });
    expect(params(last())).toMatchObject({ thread_ts: "1767600000.000100" });
    const before = box.asked.length;
    for (const channel of ["U1ABC", "D1ABC", "#sales", "C1ABC,C2ABC"]) expect(await use("post", { channel, text: "x", confirm: true })).toMatchObject({ status: 400, body: { code: "bad_request", detail: "channel" } });
    expect(box.asked).toHaveLength(before);
  });

  it("has every message or channel of a page in the answer, long ones shortened, for the next page begins after them", async () => {
    const tool = async (name: string, args: Record<string, unknown>) => {
      const said = await box.tool("openclaw", { microsoft: false, slack: true }, name, { ...args, conversation: box.named(OWNER) });
      return JSON.parse(said.isError ? "{}" : said.text) as Record<string, Record<string, string>[]>;
    };
    const page = (texts: string[]) => box.answers.set(HISTORY, () => ({ ok: true, messages: texts.map((text, i) => ({ user: "U2", ts: `17676000${10 + i}.000100`, text })), response_metadata: { next_cursor: "next=" } }));
    page(["short", ...Array.from({ length: 14 }, (_one, i) => `${i} "so"\n`.repeat(5_000))]);
    const { messages, next_page } = await tool("slack_read", { channel: "C1ABC" });
    expect(next_page).toBe("next=");
    expect(messages).toHaveLength(15);
    expect(messages[0].text).toBe("short");
    for (const one of messages.slice(1)) expect(one.text).toMatch(/… \[shortened, \d{5} characters in all\]$/);
    // One that fits is whole.
    page(["x".repeat(15_000)]);
    expect((await tool("slack_read", { channel: "C1ABC" })).messages[0].text).toHaveLength(15_000);

    box.answers.set("/api/users.conversations", () => ({ ok: true, channels: Array.from({ length: 50 }, (_one, i) => ({ id: `C0123ABC${100 + i}`, name: "n".repeat(80), is_private: false, purpose: { value: "p".repeat(250) } })) }));
    expect((await tool("slack_channels", {})).channels).toHaveLength(50);
  });

  it("posts twenty times an hour and no more, and goes on reading", async () => {
    box.answers.set(POST, () => ({ ok: true, channel: "C1ABC", ts: "1767600000.000100" }));
    box.answers.set("/api/users.conversations", () => ({ ok: true, channels: [] }));
    const post = () => use("post", { channel: "C1ABC", text: "x", confirm: true });
    for (let i = 0; i < 20; i++) expect((await post()).status).toBe(200);
    expect(await post()).toMatchObject({ status: 429, body: { code: "box_limit" } });
    expect(box.asksFor(POST)).toHaveLength(20);
    expect((await use("channels")).status).toBe(200);
  });

  it("posts nothing in a group's direct messages, whose id looks like a channel's", async () => {
    box.answers.set(POST, () => ({ ok: true, channel: "C1ABC", ts: "1767600000.000100" }));
    for (const channel of [{ is_im: false, is_mpim: true }, { is_im: true }, {}, undefined]) {
      box.answers.set(INFO, () => ({ ok: true, channel }));
      for (const id of ["C1ABC", "G1ABC"]) expect(await use("post", { channel: id, text: "x", confirm: true })).toMatchObject({ status: 400, body: { code: "bad_request", detail: "channel" } });
    }
    box.answers.set(INFO, () => ({ ok: false, error: "missing_scope" }));
    expect(await use("post", { channel: "G1ABC", text: "x", confirm: true })).toMatchObject({ status: 422, body: { code: "refused" } });
    expect(params(box.asksFor(INFO)[1])).toEqual({ channel: "G1ABC" });
    expect(box.asksFor(POST)).toEqual([]);
  });

  it("does not say to try a post again when Slack's answer to it was lost, as it does for a read", async () => {
    const tool = (name: string, more: Record<string, unknown>) => box.tool("openclaw", { microsoft: false, slack: true }, name, { channel: "C1ABC", conversation: box.named(OWNER), ...more });
    for (const lost of [{ status: 503, text: "busy" }, { ok: false, error: "internal_error" }]) {
      box.answers.set(POST, () => lost);
      box.answers.set(HISTORY, () => lost);
      expect(await tool("slack_post", { text: "x", confirm: true })).toMatchObject({ isError: true, error: { message: "It is not known whether the message was posted.", next: "Do not retry yet: look with slack_read first." } });
      expect(await tool("slack_read", {})).toMatchObject({ isError: true, error: { next: expect.stringContaining("Retry once") } });
    }
    expect(box.asksFor(POST)).toHaveLength(2);
  });

  it("passes on what Slack would not do by its short name", async () => {
    box.answers.set(HISTORY, () => ({ ok: false, error: "missing_scope", needed: "im:history" }));
    expect(await use("read", { channel: "C1ABC" })).toMatchObject({ status: 422, body: { code: "refused", detail: "missing_scope" } });
    box.answers.set(HISTORY, () => ({ ok: false, error: "channel_not_found" }));
    expect(await use("read", { channel: "C1ABC" })).toMatchObject({ status: 404, body: { code: "not_found", detail: "channel_not_found" } });
    // A name that is not one of Slack's own is not passed on: it could be anything.
    for (const error of ["constructor", "something_else"]) {
      box.answers.set(HISTORY, () => ({ ok: false, error }));
      expect((await use("read", { channel: "C1ABC" })).body).toEqual({ error: "The request was refused: refused.", code: "refused" });
    }
  });
});

/**
 * Whatever Slack answers, a token that it was sent never comes out again: not
 * as the name of an error, and not in what was asked for.
 */
describe("a service that repeats the token it was given", () => {
  const TOKENS = [`${SECRET}access-1`, `${SECRET}refresh-1`, `${SECRET}access-2`, `${SECRET}refresh-2`];
  const calls: [string, Record<string, unknown>][] = [["slack_search", { query: "x" }], ["slack_channels", {}], ["slack_read", { channel: "C1ABC" }], ["slack_read", { channel: "C1ABC", thread: "1767600000.000100" }], ["slack_post", { channel: "C1ABC", text: "x", confirm: true }]];
  const paths = ["search.messages", "users.conversations", "conversations.history", "conversations.replies", "users.info", "chat.postMessage", "auth.revoke"].map((method) => `/api/${method}`);
  const everything = async () => {
    for (const [name, args] of calls) {
      const said = await box.tool("openclaw", { microsoft: false, slack: true }, name, { ...args, conversation: box.named(OWNER) });
      expect(JSON.stringify(said), name).not.toContain(SECRET);
      expect((await use(name.replace("slack_", ""), args)).text, name).not.toContain(SECRET);
    }
  };

  it.each([200, 400, 429, 500])("as its error, with a %i", async (status) => {
    await connect(rotating(1));
    for (const token of TOKENS) {
      for (const path of paths) box.answers.set(path, () => ({ status, headers: { "Retry-After": token }, json: { ok: false, error: token, needed: token } }));
      await everything();
    }
    expect((await box.ask(disconnect, "owner", {})).text).not.toContain(SECRET);
  });

  it("in what was asked for, before and after a renewal", async () => {
    const answer = (token: string) => {
      const one = { id: token, name: token, user: token, username: token, text: `…${token}… <@U2>`, ts: token, thread_ts: token, permalink: `https://acme.slack.com/?thread_ts=${encodeURIComponent(token)}`, purpose: { value: token }, files: [{ name: token }], channel: { id: token, name: token } };
      const whole = { ok: true, messages: [one], channels: [one], channel: token, ts: token, user: { name: token, profile: { display_name: token } }, response_metadata: { next_cursor: token } };
      for (const path of paths) box.answers.set(path, () => whole);
      box.answers.set("/api/search.messages", () => ({ ok: true, messages: { matches: [one] } }));
    };
    await connect(rotating(1));
    for (const token of TOKENS.slice(0, 2)) { answer(token); await everything(); }
    expect((await use("read", { channel: "C1ABC" })).text).toContain("[removed]");
    await box.ask(disconnect, "owner", {});
    await connect(rotating(1, 1));
    box.answers.set(TOKEN, () => ({ ok: true, ...rotating(2) }));
    // The question that renews has used both.
    answer(TOKENS.join(" "));
    expect((await use("channels")).status).toBe(200);
    for (const token of TOKENS.slice(2)) { answer(token); await everything(); }
  });

  it("as the owner's name, and as the reason of a refused sign-in or renewal", async () => {
    let url = await begin();
    box.answers.set(TOKEN, () => ({ ok: false, error: `${SECRET}access-1` }));
    expect((await answered(url, { code: "slack-code" })).text).toContain('data-result="failed"');
    url = await begin();
    box.answers.set(TOKEN, () => ({ ok: true, authed_user: rotating(1, 1) }));
    box.answers.set("/api/auth.test", () => ({ ok: true, user: `${SECRET}access-1`, team: `${SECRET}refresh-1` }));
    expect((await answered(url, { code: "slack-code" })).text).toContain("[removed] ([removed])");
    expect((await box.ask(status, "owner")).body.account).toBe("[removed] ([removed])");
    for (const error of ["ratelimited", `${SECRET}refresh-1`]) {
      box.answers.set(TOKEN, () => ({ ok: false, error }));
      await everything();
    }
  });
});
