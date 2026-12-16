/**
 * POST /setup-api/trial/login-refresh (TASK-3657): the pool agent's hand-over
 * of a new sign-in link for the claimed box. Only the token's SHA-256 arrives.
 * Inert without trial.env, loopback and JSON only, the box's own claim only, a
 * link of at most 15 minutes; it replaces the record's hash and expiry and
 * clears the used-marker, and the same hash again opens nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsp from "fs/promises";
import type { Stats } from "fs";
import { createHash } from "node:crypto";

const store = vi.hoisted(() => new Map<string, unknown>());
const unreadable = vi.hoisted(() => new Set<string>());

vi.mock("@/lib/config-store", () => ({
  DATA_DIR: "/nonexistent/clawbox-trial-test/data",
  get: vi.fn(async (key: string) => store.get(key)),
  getKnown: vi.fn(async (key: string) => (unreadable.has(key) ? { value: undefined, known: false } : { value: store.get(key), known: true })),
  set: vi.fn(async (key: string, value: unknown) => {
    store.set(key, value);
  }),
  setMany: vi.fn(async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    }
  }),
}));
const catchAll = vi.hoisted(() => ({ GET: vi.fn(async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })) }));
vi.mock("@/app/[...gateway]/route", () => catchAll);

const OLD_TOKEN = "Tq".repeat(22);
const NEW_TOKEN = "Nw".repeat(22);
const sha = (token: string) => createHash("sha256").update(token).digest("hex");
const MINUTE = 60_000;
let trialOn = true;

function record(extra: Record<string, unknown> = {}) {
  return {
    claimId: "claim_1",
    journeyId: "journey_1",
    claimedAt: new Date(Date.now() - 86_400_000).toISOString(),
    loginTokenSha256: sha(OLD_TOKEN),
    loginTokenExpiresAt: new Date(Date.now() - MINUTE).toISOString(),
    owner: { name: "Ivan", locale: "bg" },
    portalUrl: "https://portal.example",
    ...extra,
  };
}

function body(extra: Record<string, unknown> = {}) {
  return { claimId: "claim_1", loginTokenSha256: sha(NEW_TOKEN), loginTokenExpiresAt: new Date(Date.now() + 15 * MINUTE).toISOString(), ...extra };
}

function request(payload: unknown = body(), headers: Record<string, string> = {}) {
  return new Request("http://127.0.0.1/setup-api/trial/login-refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-clawbox-peer": "127.0.0.1", ...headers },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

async function post(req: Request = request()) {
  const { POST } = await import("@/app/setup-api/trial/login-refresh/route");
  const res = await POST(req);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

beforeEach(() => {
  store.clear();
  unreadable.clear();
  store.set("trial", record());
  store.set("trial_password_pending", true);
  store.set("trial_login_used_at", new Date(Date.now() - 3_600_000).toISOString());
  trialOn = true;
  vi.spyOn(fsp, "stat").mockImplementation(async (p) => {
    if (p === "/etc/clawbox/trial.env" && trialOn) return {} as Stats;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  catchAll.GET.mockClear();
});

describe("POST /setup-api/trial/login-refresh", () => {
  it("answers as before it existed on a box without trial.env, and changes nothing", async () => {
    trialOn = false;
    const before = structuredClone(Object.fromEntries(store));
    await expect(post()).resolves.toEqual({ status: 405, body: null });
    const { GET } = await import("@/app/setup-api/trial/login-refresh/route");
    const req = new Request("http://127.0.0.1/setup-api/trial/login-refresh") as unknown as Parameters<typeof GET>[0];
    expect((await GET(req)).status).toBe(404);
    expect(catchAll.GET).toHaveBeenCalledWith(req);
    expect(Object.fromEntries(store)).toEqual(before);
  });

  it("takes this box's own loopback only, and JSON only", async () => {
    for (const headers of [{ "x-clawbox-peer": "" }, { "x-clawbox-peer": "192.0.2.7" }, { "cf-connecting-ip": "203.0.113.9" }] as Record<string, string>[]) {
      await expect(post(request(body(), headers))).resolves.toEqual({ status: 403, body: { ok: false, code: "loopback_only" } });
    }
    // A page in a browser on the box cannot send JSON to it without a preflight.
    await expect(post(request(JSON.stringify(body()), { "Content-Type": "text/plain" }))).resolves.toEqual({ status: 415, body: { ok: false, code: "json_only" } });
    for (const payload of ["not json", "[]", "null"]) {
      await expect(post(request(payload))).resolves.toEqual({ status: 400, body: { ok: false, code: "invalid_body" } });
    }
    expect((store.get("trial") as { loginTokenSha256: string }).loginTokenSha256).toBe(sha(OLD_TOKEN));
  });

  it("replaces the link's hash and expiry, clears the used-marker, and keeps the rest of the record", async () => {
    const asked = body();
    await expect(post(request(asked))).resolves.toEqual({ status: 200, body: { ok: true, already: false } });
    expect(store.get("trial")).toEqual(record({ claimedAt: expect.any(String), loginTokenSha256: sha(NEW_TOKEN), loginTokenExpiresAt: asked.loginTokenExpiresAt }));
    expect(store.has("trial_login_used_at")).toBe(false);
    expect(store.get("trial_password_pending")).toBe(true);
  });

  it("takes the hash in either case and stores it in lower case", async () => {
    await expect(post(request(body({ loginTokenSha256: sha(NEW_TOKEN).toUpperCase() })))).resolves.toMatchObject({ status: 200 });
    expect((store.get("trial") as { loginTokenSha256: string }).loginTokenSha256).toBe(sha(NEW_TOKEN));
  });

  it("opens nothing again for the same hash: a link already spent stays spent", async () => {
    await post();
    store.set("trial_login_used_at", new Date().toISOString());
    await expect(post()).resolves.toEqual({ status: 200, body: { ok: true, already: true } });
    expect(store.get("trial_login_used_at")).toBeTruthy();
  });

  it("refuses a box with no claim, and a claim that is not the box's (409)", async () => {
    for (const claimId of ["claim_2", "", undefined, 1]) {
      await expect(post(request(body({ claimId })))).resolves.toEqual({ status: 409, body: { ok: false, code: "claim_mismatch" } });
    }
    store.delete("trial");
    await expect(post()).resolves.toEqual({ status: 409, body: { ok: false, code: "not_claimed" } });
    expect(store.has("trial_login_used_at")).toBe(true);
  });

  it("refuses a hash that is not 64 hex digits, and an expiry past, unreadable or over 15 minutes ahead (400)", async () => {
    for (const loginTokenSha256 of [undefined, "", sha(NEW_TOKEN).slice(1), `${sha(NEW_TOKEN)}0`, "g".repeat(64), NEW_TOKEN, 5]) {
      await expect(post(request(body({ loginTokenSha256 })))).resolves.toEqual({ status: 400, body: { ok: false, code: "invalid_login_hash" } });
    }
    for (const loginTokenExpiresAt of [undefined, "soon", Date.now() + MINUTE, new Date(Date.now() - 1).toISOString(), new Date(Date.now() + 17 * MINUTE).toISOString(), new Date(Date.now() + 86_400_000).toISOString()]) {
      await expect(post(request(body({ loginTokenExpiresAt })))).resolves.toEqual({ status: 400, body: { ok: false, code: "invalid_login_expiry" } });
    }
    expect((store.get("trial") as { loginTokenSha256: string }).loginTokenSha256).toBe(sha(OLD_TOKEN));
    expect(store.has("trial_login_used_at")).toBe(true);
  });

  it("allows the portal's clock a minute, and cuts the link to 15 minutes", async () => {
    const before = Date.now();
    await expect(post(request(body({ loginTokenExpiresAt: new Date(before + 15 * MINUTE + 30_000).toISOString() })))).resolves.toMatchObject({ status: 200 });
    const expires = Date.parse((store.get("trial") as { loginTokenExpiresAt: string }).loginTokenExpiresAt);
    expect(expires).toBeGreaterThanOrEqual(before + 15 * MINUTE);
    expect(expires).toBeLessThanOrEqual(Date.now() + 15 * MINUTE);
  });

  it("never reopens a link a newer refresh replaced, the claim's own among them (409)", async () => {
    const H1 = "H1".repeat(22);
    const H2 = "H2".repeat(22);
    await expect(post(request(body({ loginTokenSha256: sha(H1) })))).resolves.toMatchObject({ status: 200 });
    store.set("trial_login_used_at", new Date().toISOString());
    await expect(post(request(body({ loginTokenSha256: sha(H2) })))).resolves.toMatchObject({ status: 200 });
    // H1 delivered again after H2 (its ack was lost): refused, H2 and its marker stay.
    for (const old of [H1, OLD_TOKEN]) {
      await expect(post(request(body({ loginTokenSha256: sha(old) })))).resolves.toEqual({ status: 409, body: { ok: false, code: "stale_login_hash" } });
    }
    expect((store.get("trial") as { loginTokenSha256: string }).loginTokenSha256).toBe(sha(H2));
    // The claim's own link is kept for the claim; a refresh's until its expiry and the portal's minute.
    expect(store.get("trial_login_replaced")).toEqual([
      { sha256: sha(OLD_TOKEN), keepUntil: null },
      { sha256: sha(H1), keepUntil: expect.any(Number) },
    ]);
  });

  it("refuses a replaced link delivered again before its expiry however many links came after it", async () => {
    const R = (i: number) => sha(`Rr${String(i).padStart(2, "0")}`.repeat(11));
    const first = body({ loginTokenSha256: R(0) });
    await expect(post(request(first))).resolves.toMatchObject({ status: 200 });
    for (let i = 1; i <= 25; i += 1) {
      await expect(post(request(body({ loginTokenSha256: R(i) }))), `R${i}`).resolves.toEqual({ status: 200, body: { ok: true, already: false } });
    }
    // 25 newer links later, the first one's delivery again (the same body, still before its expiry) opens nothing.
    for (const again of [first, body({ loginTokenSha256: R(1) }), body({ loginTokenSha256: sha(OLD_TOKEN) })]) {
      await expect(post(request(again))).resolves.toEqual({ status: 409, body: { ok: false, code: "stale_login_hash" } });
    }
    expect((store.get("trial") as { loginTokenSha256: string }).loginTokenSha256).toBe(R(25));
    expect(store.get("trial_login_replaced")).toHaveLength(26);
    // Past its expiry and the minute, a delivery again is refused before its hash is looked at, and the next refresh lets it go.
    const keepUntil = (store.get("trial_login_replaced") as { keepUntil: number | null }[])[1].keepUntil as number;
    expect(keepUntil).toBe(Date.parse(first.loginTokenExpiresAt) + MINUTE);
    const real = Date.now;
    // (a minute on, so the links sent a few milliseconds after the first are past theirs too)
    vi.spyOn(Date, "now").mockImplementation(() => keepUntil + MINUTE);
    try {
      await expect(post(request(first))).resolves.toEqual({ status: 400, body: { ok: false, code: "invalid_login_expiry" } });
      await expect(post(request(body({ loginTokenSha256: sha(NEW_TOKEN) })))).resolves.toMatchObject({ status: 200 });
    } finally {
      vi.mocked(Date.now).mockImplementation(real);
    }
    expect(store.get("trial_login_replaced")).toEqual([{ sha256: sha(OLD_TOKEN), keepUntil: null }]);
  });

  it("refuses a new link rather than forget a replaced one still kept (409)", async () => {
    const kept = Array.from({ length: 100 }, (_, i) => ({ sha256: sha(`Kk${String(i).padStart(2, "0")}`.repeat(11)), keepUntil: Date.now() + 10 * MINUTE }));
    store.set("trial_login_replaced", kept);
    store.set("trial", record({ loginTokenExpiresAt: new Date(Date.now() + 10 * MINUTE).toISOString() }));
    await expect(post()).resolves.toEqual({ status: 409, body: { ok: false, code: "too_many_login_links" } });
    expect((store.get("trial") as { loginTokenSha256: string }).loginTokenSha256).toBe(sha(OLD_TOKEN));
    expect(store.get("trial_login_replaced")).toEqual(kept);
    expect(store.has("trial_login_used_at")).toBe(true);
    // One of them gone by its expiry makes room.
    store.set("trial_login_replaced", [{ ...kept[0], keepUntil: Date.now() - 1 }, ...kept.slice(1)]);
    await expect(post()).resolves.toEqual({ status: 200, body: { ok: true, already: false } });
    expect(store.get("trial_login_replaced")).toHaveLength(100);
  });

  it("answers 503 when the claim or its markers cannot be read, and 500 when the link cannot be stored", async () => {
    for (const key of ["trial", "trial_login_used_at", "trial_login_first_at", "trial_login_replaced"]) {
      unreadable.add(key);
      await expect(post(), key).resolves.toEqual({ status: 503, body: { ok: false, code: "claim_state_unknown" } });
      unreadable.clear();
    }
    expect((store.get("trial") as { loginTokenSha256: string }).loginTokenSha256).toBe(sha(OLD_TOKEN));
    expect(store.has("trial_login_used_at")).toBe(true);
    const { setMany } = await import("@/lib/config-store");
    vi.mocked(setMany).mockRejectedValueOnce(new Error("EROFS"));
    await expect(post()).resolves.toEqual({ status: 500, body: { ok: false, code: "store_failed" } });
    expect((store.get("trial") as { loginTokenSha256: string }).loginTokenSha256).toBe(sha(OLD_TOKEN));
  });

  it("never logs the hash", async () => {
    const lines: string[] = [];
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    }
    await post();
    await post(request(body({ claimId: "claim_2" })));
    await post(request(body({ loginTokenExpiresAt: "soon" })));
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [sha(NEW_TOKEN), NEW_TOKEN]) expect(lines.join("\n")).not.toContain(secret);
  });
});
