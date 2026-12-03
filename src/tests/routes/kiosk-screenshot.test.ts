import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /setup-api/kiosk/screenshot (TASK-2960) — the kiosk's real-pixel
 * picture. The lib is mocked; this pins the HTTP boundary: owner + same origin
 * before the lib is called, no kiosk a 404 and a dark kiosk a 503, both
 * `{ available: false }` and never a 500, a PNG passed through as image/png.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const h = vi.hoisted(() => ({
  ownerSession: true,
  sameOrigin: true,
  configured: true,
  png: null as Buffer | null,
  captures: 0,
}));

// A signed-in non-owner is a person but not the owner: `hasOwnerSession` is false for them.
vi.mock("@/lib/owner-session", () => ({
  hasOwnerSession: vi.fn(async () => h.ownerSession),
  hasPersonSession: vi.fn(async () => true),
}));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: vi.fn(() => h.sameOrigin) }));
vi.mock("@/lib/kiosk-tabs", () => ({
  kioskConfigured: () => h.configured,
  captureKioskDesktop: vi.fn(async () => {
    h.captures++;
    return h.png;
  }),
}));

import { POST } from "@/app/setup-api/kiosk/screenshot/route";

const post = () => new Request("http://localhost/setup-api/kiosk/screenshot", { method: "POST" });

beforeEach(() => {
  h.ownerSession = true;
  h.sameOrigin = true;
  h.configured = true;
  h.png = PNG;
  h.captures = 0;
});

describe("POST /setup-api/kiosk/screenshot", () => {
  it("answers 404 { available: false } on a box with no kiosk, without trying", async () => {
    h.configured = false;
    const res = await POST(post());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ available: false });
    expect(h.captures).toBe(0);
  });

  it("answers 503 { available: false } when the kiosk does not answer", async () => {
    h.png = null;
    const res = await POST(post());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ available: false });
  });

  it("returns the PNG as image/png, never cached", async () => {
    const res = await POST(post());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it("is the owner's and our page's only", async () => {
    // Another signed-in ClawBox user (a person session, not the owner's).
    h.ownerSession = false;
    const other = await POST(post());
    expect(other.status).toBe(403);
    expect((await other.json()).code).toBe("owner_only");
    h.ownerSession = true;
    h.sameOrigin = false;
    const res = await POST(post());
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("cross_origin");
    expect(h.captures).toBe(0);
  });
});
