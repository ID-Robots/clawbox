/**
 * /setup-api/browser/setup — the owner's three decisions about the browser app.
 *
 * The properties that matter: the AGENT cannot finish the owner's setup or turn
 * the auto-open switch back on (middleware admits the MCP bearer on every
 * /setup-api path, so the route re-checks for a session cookie), the same
 * origin rule ClawKeep's setup route uses applies here too, and a start page
 * that is not an http(s) address is refused rather than handed to a Chromium
 * running on a screen the agent can screenshot.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/owner-session", () => ({ hasPersonSession: vi.fn(async () => true) }));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: vi.fn(() => true) }));

const store = new Map<string, unknown>();
vi.mock("@/lib/config-store", () => ({
  get: vi.fn(async (key: string) => store.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    if (value === undefined) store.delete(key);
    else store.set(key, value);
  }),
}));

const writeFile = vi.fn(async (...args: unknown[]) => { void args; });
const rename = vi.fn(async (...args: unknown[]) => { void args; });
vi.mock("fs/promises", () => ({
  default: {
    mkdir: vi.fn(async () => undefined),
    writeFile,
    rename,
    rm: vi.fn(async () => undefined),
    // No launch env file yet: the write starts it from nothing.
    readFile: vi.fn(async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); }),
  },
}));

// Settings → Browser's list (src/lib/browser-choices.ts, unit-tested over
// stand-in browsers): two found, ClawBox's own in use, the snap unusable.
const CHOICES = [
  { path: null, label: null, binary: "/pw/chrome", version: "Google Chrome for Testing 153", usable: true, branded: false, inUse: true },
  { path: "/opt/google/chrome/chrome", label: "Google Chrome", binary: "/opt/google/chrome/chrome", version: "Google Chrome 158", usable: true, branded: true, inUse: false },
  { path: "/snap/bin/chromium", label: "Chromium", binary: "/snap/bin/chromium", version: null, usable: false, reason: "snap", branded: false, inUse: false },
];
vi.mock("@/lib/browser-choices", () => ({ listBrowserChoices: vi.fn(async () => CHOICES) }));

// `systemctl is-active clawbox-browser.service`: whether ClawBox's unit runs the browser.
const unitActive = { value: false };
vi.mock("child_process", () => ({
  execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, out?: { stdout: string }) => void) => {
    cb(unitActive.value ? null : new Error("inactive"), { stdout: "" });
  }),
}));

import { hasPersonSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";

const post = async (body: unknown) => {
  const { POST } = await import("@/app/setup-api/browser/setup/route");
  return POST(new Request("http://localhost/setup-api/browser/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
};

describe("/setup-api/browser/setup", () => {
  beforeEach(() => {
    store.clear();
    writeFile.mockClear();
    rename.mockClear();
    unitActive.value = false;
    vi.unstubAllEnvs();
    vi.mocked(hasPersonSession).mockResolvedValue(true);
    vi.mocked(isSameOriginRequest).mockReturnValue(true);
  });

  it("refuses the agent's credential", async () => {
    vi.mocked(hasPersonSession).mockResolvedValue(false);
    const res = await post({ autoOpen: false });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("owner_only");
  });

  it("refuses a request made from another site's page", async () => {
    vi.mocked(isSameOriginRequest).mockReturnValue(false);
    const res = await post({ setupComplete: true });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("cross_origin");
  });

  it("round-trips the three settings", async () => {
    const res = await post({ setupComplete: true, autoOpen: false, startUrl: "https://example.com/start" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ setupComplete: true, autoOpen: false, startUrl: "https://example.com/start" });
    expect(store.get("browser_setup_complete")).toBe(true);
    expect(store.get("browser_auto_open")).toBe(false);
  });

  it("hands the saved start page to the launch script", async () => {
    await post({ startUrl: "https://example.com/start" });
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(String(writeFile.mock.calls[0][0])).toMatch(/\.cache\/clawbox\/browser\.env$/);
    expect(String(writeFile.mock.calls[0][1])).toContain("CLAWBOX_BROWSER_START_URL='https://example.com/start'");
  });

  it("refuses a start page that is not an http(s) address", async () => {
    const res = await post({ startUrl: "file:///etc/shadow" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("bad_start_url");
    expect(store.has("browser_start_url")).toBe(false);
  });

  it("puts the default back when the start page is cleared", async () => {
    store.set("browser_start_url", "https://example.com/start");
    const res = await post({ startUrl: "" });
    expect((await res.json()).startUrl).toBe("about:blank");
    expect(store.has("browser_start_url")).toBe(false);
  });

  it("refuses a setupComplete that is not a boolean", async () => {
    const res = await post({ setupComplete: "yes" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("bad_body");
  });

  it("refuses a body that is not an object with the 400 it promises", async () => {
    // `null`, `[]` and `7` all PARSE, so the catch never ran and reading a
    // field off one of them threw outside this route's own handling — the
    // caller got a framework 500 where a stable `bad_body` was promised.
    const { POST } = await import("@/app/setup-api/browser/setup/route");
    for (const raw of ["null", "[]", "7", '"a string"']) {
      const res = await POST(new Request("http://localhost/setup-api/browser/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      }));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("bad_body");
    }
    expect(writeFile).not.toHaveBeenCalled();
  });
});

describe("/setup-api/browser/setup — which browser (Settings → Browser)", () => {
  beforeEach(() => {
    store.clear();
    writeFile.mockClear();
    rename.mockClear();
    unitActive.value = false;
    vi.unstubAllEnvs();
    vi.mocked(hasPersonSession).mockResolvedValue(true);
    vi.mocked(isSameOriginRequest).mockReturnValue(true);
  });
  const get = async () => {
    const { GET } = await import("@/app/setup-api/browser/setup/route");
    return GET(new Request("http://localhost/setup-api/browser/setup"));
  };
  /** What the pick wrote, from the temp file it renamed into place. */
  const written = () => String(writeFile.mock.calls.at(-1)?.[1] ?? "");

  it("lists the browsers to the owner only", async () => {
    vi.mocked(hasPersonSession).mockResolvedValue(false);
    expect((await get()).status).toBe(403);
    vi.mocked(hasPersonSession).mockResolvedValue(true);
    const body = await (await get()).json();
    expect(body.browsers).toEqual(CHOICES);
    expect(body.locked).toEqual({ executable: false, profileDir: false, cdpPort: false });
    expect(body.startedByClawbox).toBe(false);
  });

  it("writes a listed browser for the next start and says a restart is ClawBox's to offer only for its own", async () => {
    let res = await post({ executable: "/opt/google/chrome/chrome" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ appliesOnNextStart: true, restartOffered: false });
    expect(written()).toContain("CLAWBOX_BROWSER_EXECUTABLE='/opt/google/chrome/chrome'");
    expect(String(rename.mock.calls.at(-1)?.[1])).toMatch(/\.cache\/clawbox\/browser\.env$/);
    unitActive.value = true;
    res = await post({ executable: "/opt/google/chrome/chrome" });
    expect((await res.json()).restartOffered).toBe(true);
  });

  it("puts ClawBox's own Chromium back by removing the key", async () => {
    const res = await post({ executable: null });
    expect(res.status).toBe(200);
    expect(written()).not.toMatch(/^CLAWBOX_BROWSER_EXECUTABLE=/m);
  });

  it("refuses a browser the box did not list, and the snap it listed as unusable", async () => {
    for (const executable of ["/tmp/evil", "/snap/bin/chromium", 7]) {
      const res = await post({ executable });
      expect(res.status).toBe(400);
      expect(["bad_browser", "bad_body"]).toContain((await res.json()).code);
    }
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("refuses to write a key the environment sets, which would win over it anyway", async () => {
    vi.stubEnv("CLAWBOX_BROWSER_EXECUTABLE", "/usr/bin/chromium");
    const res = await post({ executable: null });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("locked");
    expect(writeFile).not.toHaveBeenCalled();
    expect((await (await get()).json()).locked.executable).toBe(true);
  });

  it("takes a pick from this ClawBox's own pages only", async () => {
    vi.mocked(isSameOriginRequest).mockReturnValue(false);
    expect((await post({ executable: null })).status).toBe(403);
    vi.mocked(isSameOriginRequest).mockReturnValue(true);
    vi.mocked(hasPersonSession).mockResolvedValue(false);
    expect((await post({ executable: null })).status).toBe(403);
    expect(writeFile).not.toHaveBeenCalled();
  });
});
