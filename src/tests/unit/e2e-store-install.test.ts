import { afterEach, describe, expect, it, vi } from "vitest";
import { installAppRaw, searchApps, storeInstallDisposition } from "../../../e2e-install/helpers/setup-api";

const box = { slug: "adminer-clawbox", name: "Adminer", category: "clawbox-apps", source: "clawbox", channel: "clawbox", kind: "server", version: "0.1.0" };
const skill = { slug: "weather", name: "Weather", category: "utilities", source: undefined, channel: "official" };
const installed = { ok: true, appId: box.slug, source: "clawbox", version: "0.1.0", kind: "server", registered: true, detail: null };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

describe("E2E Store client uses the catalog and the install verdict", () => {
  it("keeps real package metadata from search through source-aware installation", async () => {
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/apps/store?")) return json({ total: 2, apps: [box, skill] });
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      return body.source === "clawbox" ? json(installed) : json({ clawhub: { success: false, error: "Skill not found" } });
    }));
    const catalog = await searchApps();
    const app = catalog.apps[0];
    expect(app).toEqual(box);
    const outcome = await installAppRaw(app.slug, app);
    expect(requests).toEqual([{ appId: box.slug, source: "clawbox" }]);
    expect(outcome).toMatchObject({ ...installed, status: 200 });
  });

  it.each([skill, { ...skill, source: "clawhub", channel: "community" }, { ...skill, channel: "clawbox", category: "clawbox-apps" }])(
    "sends a skill publisher ref through ClawHub, without guessing source from channel/category: %j", async (app) => {
      const fetch = vi.fn(async () => json({ ok: true, clawhub: { success: true } }));
      vi.stubGlobal("fetch", fetch);
      expect((await installAppRaw("publisher/weather", app)).ok).toBe(true);
      expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/apps/install"), expect.objectContaining({ body: JSON.stringify({ appId: "publisher/weather" }) }));
    },
  );

  it("rejects an HTTP-200 legacy ClawHub failure and retains the actual error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ clawhub: { success: false, error: "Skill not found" } })));
    expect(await installAppRaw(skill.slug, skill)).toMatchObject({ status: 200, ok: false, clawhub: { success: false, error: "Skill not found" } });
  });

  it("rejects files-only success while retaining startup diagnostics and version/kind", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...installed, registered: false, detail: "server was not started: download returned 429" })));
    expect(await installAppRaw(box.slug, box)).toMatchObject({ status: 200, ok: false, registered: false, version: "0.1.0", kind: "server", detail: "server was not started: download returned 429" });
  });

  it.each([{}, null, [], { ok: true }, { ok: true, clawhub: { success: true }, preferenceSyncError: "disk full" }])(
    "does not infer a successful skill install from an incomplete/failed HTTP-200 answer: %j", async (body) => {
      vi.stubGlobal("fetch", vi.fn(async () => json(body)));
      expect((await installAppRaw(skill.slug, skill)).ok).toBe(false);
    },
  );

  it("requires an affirmative Box registration from the Box path", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ ok: true, clawhub: { success: true } })));
    expect((await installAppRaw(box.slug, box)).ok).toBe(false);
  });

  it("keeps the HTTP status authoritative even if a response body names another", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...installed, status: 200 }, 502)));
    expect(await installAppRaw(box.slug, box)).toMatchObject({ status: 502, ok: false });
  });
});

describe("E2E install skip policy reads the actual verdict", () => {
  it.each([
    [box, { ...installed, registered: false, detail: "server start timed out with HTTP 429", code: "upstream", retryable: true }, 200, "failed"],
    [box, { ok: false, source: "clawbox", code: "failed", retryable: true, error: "Unpacking the app failed" }, 500, "failed"],
    [box, { ok: false, source: "clawbox", code: "sha256_mismatch" }, 422, "failed"],
    [box, { ok: false, source: "clawbox", code: "invalid_listing" }, 502, "failed"],
    [box, { ok: false, source: "clawbox", code: "upstream", error: "Store answered HTTP 403" }, 502, "upstream-unavailable"],
    [box, { ok: false, source: "clawbox", code: "upstream", error: "Store answered HTTP 400" }, 502, "failed"],
    [box, { ok: false, source: "clawbox", code: "download_failed", error: "The Store answered HTTP 429 for the package." }, 502, "upstream-unavailable"],
    [box, { ok: false, source: "clawbox", code: "download_failed", error: "The Store sent an empty package." }, 502, "failed"],
    [skill, { clawhub: { success: false, rateLimited: true, error: "Rate limit exceeded" } }, 200, "upstream-unavailable"],
    [skill, { clawhub: { success: false, error: "unrecognized failure" } }, 200, "failed"],
    [skill, { ok: false, code: "rate_limited", clawhub: { success: false } }, 429, "upstream-unavailable"],
    [skill, { ok: false, code: "no_openclaw", retryable: false }, 409, "failed"],
    [skill, { ok: false, code: "review_required", retryable: false }, 422, "next-candidate"],
    [skill, { ok: false, code: "ambiguous", matches: [{ ref: "publisher/weather" }] }, 409, "next-candidate"],
    [skill, { ok: false, code: "failed", retryable: true }, 502, "failed"],
    [skill, { ok: false, clawhub: { success: true }, preferenceSyncError: "disk full" }, 200, "failed"],
  ] as const)("classifies %j / %j / HTTP %s as %s", async (app, body, status, expected) => {
    vi.stubGlobal("fetch", vi.fn(async () => json(body, status)));
    expect(storeInstallDisposition(app, await installAppRaw(app.slug, app))).toBe(expected);
  });
});
