import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * POST /plugins/openai/realtime/calls — the page's SDP offer on its way to the
 * gateway. The real `proxyGatewayRequest` runs underneath, so what is asserted
 * is what leaves the box: only the offer, its type and the one-use secret.
 */

type Person = { username: string; isOwner: boolean };
const OWNER: Person = { username: "clawbox", isOwner: true };
const ALICE: Person = { username: "alice", isOwner: false };
/** Whose session cookie the request carries; null for none. */
const person = vi.fn<() => Person | null>();
const orgMode = vi.fn<() => boolean | null>();
const absent = vi.fn();
const harness = vi.fn();
vi.mock("@/lib/owner-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/owner-session")>()),
  personSession: async () => person(),
}));
vi.mock("@/lib/org-mode-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-mode-server")>()),
  readOrgModeStrict: async () => orgMode(),
}));
vi.mock("@/lib/openclaw-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-config")>()),
  openclawIsAbsent: () => absent(),
}));
vi.mock("@/lib/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness")>()),
  getActiveHarness: async () => harness(),
}));

const settings = vi.fn();
const locked = vi.fn();
vi.mock("@/lib/ai-cloud-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai-cloud-lock")>()),
  isCloudAiLocked: async () => locked(),
}));
vi.mock("@/lib/call/settings", () => ({ readCallSettings: () => settings() }));

import * as route from "@/app/plugins/openai/realtime/calls/route";
import { noteCallSecret } from "../../../../scripts/chat-scope.js";

const SECRET = "ek_one_use_secret";
const OFFER = "v=0\r\no=- 1 2 IN IP4 192.0.2.7\r\ns=private-sdp\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const URL_ = "https://box.example/plugins/openai/realtime/calls";

let upstream: { url: string; init: RequestInit; body: string } | null;
let answer: () => Response | Promise<Response>;
const logged: unknown[][] = [];

function offer({ headers = {}, body = OFFER, drop = [] }: { headers?: Record<string, string>; body?: BodyInit; drop?: string[] } = {}) {
  const all = new Headers({
    host: "box.example",
    origin: "https://box.example",
    cookie: "clawbox_session=owner-cookie",
    authorization: `Bearer ${SECRET}`,
    "content-type": "application/sdp",
    "x-forwarded-for": "203.0.113.9",
    "x-forwarded-host": "box.example",
    "x-forwarded-proto": "https",
    "x-real-ip": "203.0.113.9",
    ...headers,
  });
  for (const name of drop) all.delete(name);
  return new NextRequest(URL_, { method: "POST", headers: all, body, ...(typeof body === "string" ? {} : { duplex: "half" }) } as ConstructorParameters<typeof NextRequest>[1]);
}

beforeEach(() => {
  person.mockReturnValue(OWNER);
  orgMode.mockReturnValue(false);
  absent.mockReturnValue(false);
  harness.mockReturnValue("openclaw");
  settings.mockResolvedValue({ preference: "auto", voice: "cove" });
  locked.mockReturnValue(false);
  upstream = null;
  answer = () => new Response("v=0 the answer", { status: 201, headers: { "Content-Type": "application/sdp" } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    upstream = { url: String(url), init, body: await new Response(init.body).text() };
    return answer();
  }));
  logged.length = 0;
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("the offer that goes through", () => {
  it("reaches the gateway's own route with the offer, its type and the secret, and nothing else of the request", async () => {
    const res = await route.POST(offer());
    expect(res.status).toBe(201);
    expect(await res.text()).toBe("v=0 the answer");
    expect(res.headers.get("cache-control")).toBe("no-store");

    expect(upstream!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/plugins\/openai\/realtime\/calls$/);
    expect(upstream!.body).toBe(OFFER);
    const headers = new Headers(upstream!.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(headers.get("content-type")).toBe("application/sdp");
    expect(headers.get("cookie")).toBeNull();
    const names = [...headers.keys()];
    expect(names.filter((name) => name.startsWith("x-forwarded") || name === "x-real-ip" || name === "forwarded")).toEqual([]);
    // `accept-encoding` and `origin` are the proxy's own, the same for every request.
    expect(names.filter((name) => !["accept-encoding", "authorization", "content-type", "origin"].includes(name))).toEqual([]);
  });

  it("never carries a query of the page's along", async () => {
    const request = new NextRequest(`${URL_}?token=x`, { method: "POST", headers: offer().headers, body: OFFER });
    await route.POST(request);
    expect(upstream!.url).not.toContain("?");
  });

  it("hands the gateway's refusal back as it is", async () => {
    answer = () => new Response("ChatGPT authentication failed", { status: 403 });
    const res = await route.POST(offer());
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("ChatGPT authentication failed");
  });
});

/** A secret the relay handed out for a call in `sessionKey`, as an offer carries it. */
function secretFor(sessionKey: string) {
  const secret = `ek_for_${sessionKey}`;
  noteCallSecret(secret, sessionKey);
  return { headers: { authorization: `Bearer ${secret}` } };
}
const ALICES = "agent:main:clawbox-user-alice";

it("a user's offer goes through with the secret of their own conversation, and carries nothing of theirs but that (TASK-4077)", async () => {
  person.mockReturnValue(ALICE);
  for (const key of [ALICES, "agent:main:clawbox-utab-0123456789ab-alice"]) {
    expect((await route.POST(offer(secretFor(key)))).status).toBe(201);
    const headers = new Headers(upstream!.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ek_for_${key}`);
    expect(headers.get("cookie")).toBeNull();
  }
});

describe("the offer that is refused", () => {
  const refused = async (request: NextRequest, status: number, code: string) => {
    const res = await route.POST(request);
    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(code);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(fetch).not.toHaveBeenCalled();
  };

  it("from nobody signed in, a call of their own or not", async () => {
    person.mockReturnValue(null);
    await refused(offer(), 403, "not_allowed");
    await refused(offer(secretFor(ALICES)), 403, "not_allowed");
  });

  it("from a user, for a conversation that is not theirs or a call the relay knows nothing of (TASK-4077)", async () => {
    person.mockReturnValue(ALICE);
    await refused(offer(), 403, "not_your_chat");
    await refused(offer(secretFor("agent:main:clawbox-user-bob")), 403, "not_your_chat");
    await refused(offer(secretFor("agent:main:main")), 403, "not_your_chat");
    person.mockReturnValue(OWNER);
    await refused(offer(secretFor(ALICES)), 403, "not_your_chat");
  });

  it("with a user's secret from longer ago than the gateway takes one (TASK-4077)", async () => {
    person.mockReturnValue(ALICE);
    const old = offer(secretFor(ALICES));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000 + 1_000);
    await refused(old, 403, "not_your_chat");
    vi.mocked(Date.now).mockRestore();
  });

  it("from a member of staff, and while the box cannot say whether they are one (TASK-4077)", async () => {
    person.mockReturnValue(ALICE);
    for (const org of [true, null]) {
      orgMode.mockReturnValue(org);
      await refused(offer(secretFor(ALICES)), 403, "not_allowed");
    }
    // Made one while the offer was still arriving.
    orgMode.mockReturnValue(true).mockReturnValueOnce(false);
    await refused(offer(secretFor(ALICES)), 403, "not_allowed");
  });

  it("from another site's page", async () => {
    await refused(offer({ headers: { origin: "https://evil.example" } }), 403, "cross_origin");
    await refused(offer({ drop: ["origin"], headers: { "sec-fetch-site": "cross-site" } }), 403, "cross_origin");
  });

  it.each(["simple", "clawbox-ai-live"])("while the owner has calls set to %s, whatever the page still believes", async (preference) => {
    settings.mockResolvedValue({ preference, voice: "cove" });
    await refused(offer(), 409, "engine_off");
    person.mockReturnValue(ALICE);
    await refused(offer(secretFor(ALICES)), 409, "engine_off");
  });

  it("under the local-only AI lock: the microphone would go to a cloud model (TASK-4000)", async () => {
    locked.mockReturnValue(true);
    await refused(offer(), 409, "cloud_ai_locked");
    // Switched on while the offer was still arriving.
    locked.mockReturnValueOnce(false);
    await refused(offer(), 409, "cloud_ai_locked");
  });

  it("of another content type", async () => {
    await refused(offer({ headers: { "content-type": "application/json" } }), 415, "bad_type");
    await refused(offer({ drop: ["content-type"], body: new Blob([OFFER]).stream() as unknown as BodyInit }), 415, "bad_type");
  });

  it("without the one-use secret", async () => {
    await refused(offer({ drop: ["authorization"] }), 401, "no_secret");
    await refused(offer({ headers: { authorization: "Basic abc" } }), 401, "no_secret");
  });

  it("over 64 KB, with a stated length and without one", async () => {
    const big = "a".repeat(64 * 1024 + 1);
    await refused(offer({ body: big, headers: { "content-length": String(big.length) } }), 413, "too_large");
    const chunks = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(16 * 1024));
        controller.close();
      },
    });
    await refused(offer({ body: chunks as unknown as BodyInit }), 413, "too_large");
  });

  it("empty", async () => {
    await refused(offer({ body: "  \r\n" }), 400, "bad_offer");
  });

  it("on a box that runs no gateway", async () => {
    harness.mockReturnValue("hermes");
    await refused(offer(), 404, "not_found");
    harness.mockReturnValue("openclaw");
    absent.mockReturnValue(true);
    await refused(offer(), 404, "not_found");
  });
});

it("takes exactly 64 KB", async () => {
  expect((await route.POST(offer({ body: "a".repeat(64 * 1024) }))).status).toBe(201);
});

it("answers POST alone", () => {
  const methods = ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS", "POST"].filter((method) => method in route);
  expect(methods).toEqual(["POST"]);
});

it("never writes the secret or the SDP to the log, whatever happens", async () => {
  await route.POST(offer());
  answer = () => { throw new Error(`connect failed for ${SECRET}`); };
  expect((await route.POST(offer())).status).toBe(502);
  person.mockReturnValue(null);
  await route.POST(offer());
  person.mockReturnValue(OWNER);
  await route.POST(offer({ body: `${OFFER}${"a".repeat(70_000)}` }));
  await route.POST(offer({ headers: { "content-type": "text/plain" } }));
  const text = JSON.stringify(logged);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain("private-sdp");
  expect(text).not.toContain("192.0.2.7");
});
