import crypto from "crypto";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

/**
 * The owner's own live wallpapers (TASK-4163). The model and which engine the
 * box has are stubbed; the sign-in and the files are the real ones under a
 * temp root.
 */
const mocks = vi.hoisted(() => ({ complete: vi.fn(), engine: vi.fn() }));
vi.mock("@/lib/feature-engine", () => ({ resolveFeatureEngine: mocks.engine }));
vi.mock("@/lib/prime-radiant/flash-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/prime-radiant/flash-client")>()),
  createClawboxAiFlashClient: () => ({ model: "cloud", complete: mocks.complete }),
  createLocalFlashClient: () => ({ model: "local", complete: (request: unknown) => mocks.complete(request, "local") }),
}));

const BOB_SV = "0123456789abcdef";
const URL_BASE = "http://localhost/setup-api/live-wallpapers";
const DRAWING = 'function draw(ctx, w, h, t) { ctx.fillStyle = "#123"; ctx.fillRect(0, 0, w, h); }';

let session: SessionFixture;
let route: typeof import("@/app/setup-api/live-wallpapers/route");
let still: string;

const files = () => (fs.existsSync(path.join(session.root, "data", "live-wallpapers")) ? fs.readdirSync(path.join(session.root, "data", "live-wallpapers")).sort() : []);
const send = (method: "POST" | "PUT" | "DELETE", body: unknown, cookie: string | null = session.cookie, more: { headers?: Record<string, string>; signal?: AbortSignal } = {}) =>
  route[method](new Request(URL_BASE, { method, signal: more.signal, headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}), ...more.headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));
const get = (query = "", cookie: string | null = session.cookie) => route.GET(new Request(`${URL_BASE}${query}`, { headers: cookie ? { cookie } : {} }));
const answers = (text: string, finishReason = "stop") => mocks.complete.mockResolvedValue({ text, finishReason, model: "m", usage: {} });
const make = (description: unknown = "slow waves") => send("POST", { description });
const codeOf = async (res: Response) => [res.status, (await res.json()).code];
async function kept(description = "slow waves"): Promise<string> {
  const { id } = await (await make(description)).json();
  expect((await send("PUT", { id, picture: still })).status).toBe(200);
  return id;
}

/** A signed-in ClawBox user who is not the owner. */
function bobCookie(): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, gen: 0, u: "bob", sv: BOB_SV })).toString("base64url");
  return `clawbox_session=${payload}.${crypto.createHmac("sha256", process.env.SESSION_SECRET!).update(payload).digest("hex")}`;
}

beforeEach(async () => {
  vi.resetModules();
  // The drafts live as long as the process, on purpose; each test is a process of its own.
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("clawbox.process-store")];
  session = installSessionFixture();
  const config = path.join(session.root, "data", "config.json");
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf8")), clawbox_users: [{ username: "bob", createdAt: "2026-11-01T10:00:00.000Z", sv: BOB_SV }] }));
  mocks.complete.mockReset();
  mocks.engine.mockReset().mockResolvedValue({ kind: "clawbox-ai" });
  answers(DRAWING);
  still = `data:image/webp;base64,${(await sharp({ create: { width: 320, height: 200, channels: 3, background: "#124" } }).webp().toBuffer()).toString("base64")}`;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  route = await import("@/app/setup-api/live-wallpapers/route");
});

afterEach(() => {
  vi.restoreAllMocks();
  session.cleanup();
});

describe("who may make, keep, delete and see one", () => {
  it("the owner; nobody else, another ClawBox user nor the agent", async () => {
    const id = await kept();
    const before = files();
    const { getMcpToken } = await import("@/lib/mcp-token");
    const headers = { authorization: `Bearer ${getMcpToken()}` };
    mocks.complete.mockClear();
    for (const [method, body] of [["POST", { description: "x" }], ["PUT", { id, picture: still }], ["DELETE", { id }]] as const) {
      expect((await send(method, body, null)).status).toBe(401);
      expect(await codeOf(await send(method, body, bobCookie()))).toEqual([403, "owner_only"]);
      expect(await codeOf(await send(method, body, null, { headers }))).toEqual([403, "owner_only"]);
    }
    for (const query of ["", `?id=${id}`, `?id=${id}&picture=1`]) {
      expect((await get(query, null)).status).toBe(401);
      // The page itself is on the other user's desktop too, whose look is the box's.
      expect((await get(query, bobCookie())).status).toBe(query === `?id=${id}` ? 200 : 403);
    }
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(files()).toEqual(before);
  });
});

describe("what a write takes", () => {
  it("nothing from another origin, a port or a sandboxed frame of this box included", async () => {
    const id = await kept();
    mocks.complete.mockClear();
    for (const origin of ["http://localhost:8080", "http://elsewhere.example", "null"]) {
      for (const [method, body] of [["POST", { description: "x" }], ["PUT", { id, picture: still }], ["DELETE", { id }]] as const) {
        expect(await codeOf(await send(method, body, session.cookie, { headers: { origin } }))).toEqual([403, "cross_origin"]);
      }
    }
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(files()).toEqual([`${id}.json`, `${id}.webp`]);
    expect((await send("DELETE", { id }, session.cookie, { headers: { origin: "http://localhost" } })).status).toBe(200);
  });

  it("no body larger than a picture needs", async () => {
    expect(await codeOf(await send("POST", { description: "slow waves", more: "x".repeat(512 * 1024) }))).toEqual([400, "bad_description"]);
    expect(mocks.complete).not.toHaveBeenCalled();
  });
});

describe("making one", () => {
  it("asks for the description, shows the draft, and saves nothing before it is kept", async () => {
    answers("```js\nexport function draw(ctx, w, h, t) {}\n```\nEnjoy!");
    const { id } = await (await make("  slow waves  ")).json();
    expect(mocks.complete.mock.calls[0][0].user).toContain("slow waves");
    expect(mocks.complete.mock.calls[0][0].thinking).toBe(false);
    const page = await get(`?id=${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("function draw(ctx, w, h, t) {}");
    expect(html).not.toMatch(/export function|Enjoy|```/);
    expect(files()).toEqual([]);
    expect((await (await get()).json()).wallpapers).toEqual([]);

    expect((await (await send("PUT", { id, picture: still })).json()).wallpapers).toEqual([{ id, name: "slow waves" }]);
    expect(files()).toEqual([`${id}.json`, `${id}.webp`]);
    expect((await get(`?id=${id}&picture=1`)).headers.get("content-type")).toBe("image/webp");
    expect((await (await send("DELETE", { id })).json()).wallpapers).toEqual([]);
    expect(files()).toEqual([]);
    expect((await get(`?id=${id}`)).status).toBe(404);
  });

  it("asks the box's own engine where that is the one it has, and asks anew each time", async () => {
    mocks.engine.mockResolvedValue({ kind: "local", engine: {} });
    await make();
    await make();
    const [first, second] = mocks.complete.mock.calls;
    expect(first[1]).toBe("local");
    expect(first[0].user).not.toBe(second[0].user);
  });

  it.each([
    ["an empty answer", "   ", "stop"],
    ["words and no drawing", "I cannot do that.", "stop"],
    ["one that is too long", `${DRAWING}\n// ${"x".repeat(33 * 1024)}`, "stop"],
    ["one that was cut off", DRAWING, "length"],
  ])("refuses %s, and what is there stays", async (_what, text, finish) => {
    const id = await kept();
    answers(text, finish);
    expect(await codeOf(await make())).toEqual([502, "failed"]);
    expect((await (await get()).json()).wallpapers).toEqual([{ id, name: "slow waves" }]);
  });

  it("says why the AI could not be asked", async () => {
    const { FlashCallError } = await import("@/lib/prime-radiant/flash-client");
    for (const [kind, status, code] of [["no_credential", 503, "not_linked"], ["refused", 503, "not_linked"], ["allowance", 429, "allowance"], ["rate_limited", 429, "busy"], ["server", 502, "failed"]] as const) {
      mocks.complete.mockRejectedValueOnce(new FlashCallError(kind, "no"));
      expect(await codeOf(await make())).toEqual([status, code]);
    }
    mocks.engine.mockResolvedValueOnce({ kind: "none", reason: "no_credential" }).mockResolvedValueOnce({ kind: "none", reason: "cloud_ai_locked" });
    expect(await codeOf(await make())).toEqual([503, "not_linked"]);
    expect(await codeOf(await make())).toEqual([409, "local_only"]);
  });

  it("refuses no description and one that is too long, before asking", async () => {
    for (const description of ["", "  ", 7, null, "x".repeat(301)]) expect(await codeOf(await make(description))).toEqual([400, "bad_description"]);
    expect((await send("POST", "{")).status).toBe(400);
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("makes one at a time, and one that is cancelled leaves nothing", async () => {
    const controller = new AbortController();
    mocks.complete.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ text: DRAWING, finishReason: "stop" }))));
    const first = send("POST", { description: "a" }, session.cookie, { signal: controller.signal });
    await vi.waitFor(() => expect(mocks.complete).toHaveBeenCalledTimes(1));
    expect(await codeOf(await make())).toEqual([429, "busy"]);
    // "Create" again right after "Cancel", before the first has ended: it waits for that, and is made.
    const next = make();
    setTimeout(() => controller.abort(), 150);
    expect(await codeOf(await first)).toEqual([499, "stopped"]);
    expect((await next).status).toBe(200);
  });
});

describe("keeping one", () => {
  it("takes a draft and a picture, and nothing else", async () => {
    const { id } = await (await make()).json();
    expect(await codeOf(await send("PUT", { id: "nosuch", picture: still }))).toEqual([404, "gone"]);
    for (const picture of [undefined, "", "data:text/html;base64,AAAA", "data:image/webp;base64,AAAA", `data:image/webp;base64,${"A".repeat(400_001)}`]) {
      expect(await codeOf(await send("PUT", { id, picture }))).toEqual([502, "failed"]);
    }
    expect(files()).toEqual([]);
    for (const bad of ["../config", "..", "", 7, null]) {
      expect((await send("PUT", { id: bad, picture: still })).status).toBe(404);
      expect((await send("DELETE", { id: bad })).status).toBe(200);
    }
    expect(fs.existsSync(path.join(session.root, "data", "config.json"))).toBe(true);
  });

  it("answers a second try the same, when the answer to the first was lost", async () => {
    const id = await kept();
    const again = await send("PUT", { id, picture: still });
    expect([again.status, (await again.json()).wallpapers]).toEqual([200, [{ id, name: "slow waves" }]]);
    expect(files()).toHaveLength(2);
  });

  it("a deleted one is no longer the box's choice, whichever page deleted it; another choice stays", async () => {
    const { get, set } = await import("@/lib/config-store");
    const id = await kept();
    await set("pref:wp_live", "live:aurora");
    await send("DELETE", { id: "another" });
    expect(await get("pref:wp_live")).toBe("live:aurora");
    await set("pref:wp_live", `own:${id}`);
    expect((await send("DELETE", { id })).status).toBe(200);
    expect(await get("pref:wp_live")).toBe("");
  });

  it("the still picture is not left in the browser for whoever signs in next", async () => {
    const id = await kept();
    const answer = await route.GET(new Request(`${URL_BASE}?id=${id}&picture=1`, { headers: { cookie: session.cookie } }));
    expect([answer.status, answer.headers.get("cache-control")]).toEqual([200, "no-store"]);
  });

  it("refuses the thirteenth instead of deleting one, before anything is spent", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push(await kept(`number ${i}`));
    // Two drafts for the one place that is left.
    const [a, b] = [(await (await make("a")).json()).id, (await (await make("b")).json()).id];
    const both = await Promise.all([send("PUT", { id: a, picture: still }), send("PUT", { id: b, picture: still })]);
    expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
    mocks.complete.mockClear();
    expect(await codeOf(await make())).toEqual([409, "full"]);
    expect(mocks.complete).not.toHaveBeenCalled();
    const { wallpapers } = await (await get()).json();
    expect(wallpapers).toHaveLength(12);
    expect(wallpapers.slice(0, 11).map((one: { id: string }) => one.id).sort()).toEqual([...ids].sort());
    await send("DELETE", { id: ids[0] });
    expect((await make()).status).toBe(200);
  });
});

describe("the page of one", () => {
  it("is served with a policy that leaves it no network, no storage and no origin", async () => {
    const id = await kept();
    const csp = (await get(`?id=${id}`)).headers.get("content-security-policy")!;
    const rules = new Map(csp.split("; ").map((rule) => [rule.split(" ")[0], rule.split(" ").slice(1).join(" ")]));
    expect(rules.get("default-src")).toBe("'none'");
    expect(rules.get("sandbox")).toBe("allow-scripts");
    expect([...rules.keys()]).not.toContain("connect-src");
    expect(csp).not.toMatch(/'self'|https?:|\*|unsafe-eval|allow-same-origin/);
  });

  it("holds the drawing as a string it cannot get out of", async () => {
    answers(`${DRAWING}\n// </script><img src=x onerror=alert(1)><!--`);
    const { id } = await (await make()).json();
    const html = await (await get(`?id=${id}`)).text();
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(html).not.toContain("<img");
  });
});
