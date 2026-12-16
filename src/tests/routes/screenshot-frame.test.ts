import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /setup-api/screenshots/frame (TASK-3124) — the box's own picture of a
 * frame that did not draw itself. The renderer is mocked; this pins the HTTP
 * boundary: owner + same origin before anything is read, ONLY a path the
 * desktop itself frames (never a URL, never another page of the box), a sane
 * size and the pixel budget, a 503 `{ available: false }` when there is no
 * picture, and the PNG passed through as image/png.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const h = vi.hoisted(() => ({
  ownerSession: true,
  sameOrigin: true,
  png: null as Buffer | null,
  renders: [] as Array<{ path: string; width: number; height: number; dpr: number }>,
}));

// A signed-in non-owner is a person but not the owner: `hasOwnerSession` is false for them.
vi.mock("@/lib/owner-session", () => ({
  hasOwnerSession: vi.fn(async () => h.ownerSession),
  hasPersonSession: vi.fn(async () => true),
}));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: vi.fn(() => h.sameOrigin) }));
vi.mock("@/lib/screenshot-frame-render", () => ({
  ownOrigin: () => "http://127.0.0.1:80",
  renderFramePage: vi.fn(async (req: (typeof h.renders)[number]) => {
    h.renders.push(req);
    return h.png;
  }),
}));

import { POST } from "@/app/setup-api/screenshots/frame/route";

const post = (body: unknown) =>
  new Request("http://localhost/setup-api/screenshots/frame", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const frame = (src: unknown, extra: Record<string, unknown> = {}) => post({ src, width: 800, height: 600, dpr: 1, ...extra });

beforeEach(() => {
  h.ownerSession = true;
  h.sameOrigin = true;
  h.png = PNG;
  h.renders = [];
});

describe("POST /setup-api/screenshots/frame", () => {
  it("draws a frame the desktop put there and answers its PNG", async () => {
    const res = await POST(frame("/apps/dashboard/", { dpr: 2 }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
    expect(h.renders).toEqual([{ path: "/apps/dashboard/", width: 800, height: 600, dpr: 2 }]);
  });

  it("takes each of the four frame pages, normalised", async () => {
    for (const [src, path] of [
      ["/apps/dashboard/stats?range=7d#x", "/apps/dashboard/stats?range=7d"],
      ["/app/todo-list", "/app/todo-list"],
      ["/setup-api/webapps?app=todo-list", "/setup-api/webapps?app=todo-list"],
      ["/setup-api/files/Documents/report.pdf", "/setup-api/files/Documents/report.pdf"],
    ]) {
      expect((await POST(frame(src))).status, src).toBe(200);
      expect(h.renders.at(-1)?.path).toBe(path);
    }
  });

  it("is the owner's alone, and our page's alone — checked before anything is read or drawn", async () => {
    h.ownerSession = false;
    const notOwner = await POST(frame("/apps/dashboard/"));
    expect(notOwner.status).toBe(403);
    expect(await notOwner.json()).toMatchObject({ code: "owner_only" });
    h.ownerSession = true;
    h.sameOrigin = false;
    const crossOrigin = await POST(frame("/apps/dashboard/"));
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toMatchObject({ code: "cross_origin" });
    expect(h.renders).toEqual([]);
  });

  it("never loads a URL of the caller's choosing, nor another page of the box", async () => {
    for (const src of [
      "http://127.0.0.1:80/apps/dashboard/",
      "http://evil.example/apps/x/",
      "//evil.example/apps/x/",
      "/\\evil.example/apps/x/",
      "https://169.254.169.254/latest/meta-data",
      "/setup-api/preferences?all=1",
      "/setup-api/kv",
      "/apps/x/../../setup-api/kv",
      "/apps/x/%2e%2e/%2e%2e/setup-api/kv",
      "/setup-api/files?dir=/",
      "/setup-api/files/Documents/page.html",
      "/login",
      "apps/x/",
      "",
      42,
      null,
    ]) {
      const res = await POST(frame(src));
      expect(res.status, String(src)).toBe(400);
      expect(await res.json()).toMatchObject({ code: "invalid_src" });
    }
    expect(h.renders).toEqual([]);
  });

  it("refuses a size no frame has and a body that is not one, and keeps the pixel budget", async () => {
    for (const extra of [{ width: 0 }, { height: -1 }, { width: 4097 }, { width: 10.5 }, { height: "600" }]) {
      const res = await POST(frame("/apps/dashboard/", extra));
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(await res.json()).toMatchObject({ code: "invalid_size" });
    }
    expect((await POST(post("not json"))).status).toBe(400);
    expect((await POST(post([1, 2]))).status).toBe(400);
    expect((await POST(post({ src: "/apps/x/".padEnd(9000, "a"), width: 1, height: 1 }))).status).toBe(413);
    expect(h.renders).toEqual([]);

    // 4096 × 4096 at 2x would be 67 MP: drawn within the 8 MP budget instead.
    await POST(frame("/apps/dashboard/", { width: 4096, height: 4096, dpr: 2 }));
    const big = h.renders.at(-1)!;
    expect(big.width * big.height * big.dpr * big.dpr).toBeLessThanOrEqual(8_000_000 + 1);
    await POST(frame("/apps/dashboard/", { dpr: "2" }));
    expect(h.renders.at(-1)?.dpr).toBe(1);
  });

  it("answers 503 { available: false } when the box has no picture, never a 500", async () => {
    h.png = null;
    const res = await POST(frame("/apps/dashboard/"));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ available: false });
  });
});
