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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/owner-session", () => {
  const hasPersonSession = vi.fn(async (..._args: unknown[]) => true);
  // The owner is a person: a test that wants someone else signed in makes hasOwnerSession false.
  return { hasPersonSession, hasOwnerSession: vi.fn(async (...args: unknown[]) => hasPersonSession(...args)) };
});
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: vi.fn(() => true) }));

const store = new Map<string, unknown>();
vi.mock("@/lib/config-store", () => ({
  // file-guard.ts (the profile pick's secret-folder check) reads it at import.
  DATA_DIR: "/nonexistent/clawbox/data",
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
// …and the sessions: one Chrome profile open with remote debugging on 9222.
const SESSIONS = [{ path: null, dir: "/x/.config/clawbox-browser", name: "clawbox-browser", kind: "default", usable: true, open: false, debugPort: null, inUse: true }];
const profileState = { value: { open: false, debugPort: null as number | null } };
vi.mock("@/lib/browser-choices", () => ({
  listBrowserChoices: vi.fn(async () => CHOICES),
  listBrowserSessions: vi.fn(async () => SESSIONS),
  inspectProfile: vi.fn(async () => profileState.value),
  // Google Chrome's own default folder (unit-tested in browser-choices.test.ts).
  isChromeDefaultDataDir: vi.fn(async (dir: string) => dir === "/x/.config/google-chrome"),
  findGoogleChrome: vi.fn(async () => null),
  googleChromeArchSupported: vi.fn(() => true),
  vaultExtensionDir: vi.fn(async () => "/srv/vault/extension"),
  unpackedExtensionId: vi.fn(async () => "jocjbochakfephdondgfaiekhffhailb"),
  extensionInProfile: vi.fn(async () => false),
}));

// `systemctl is-active clawbox-browser.service`: whether ClawBox's unit runs the browser.
const unitActive = { value: false };
vi.mock("child_process", () => ({
  execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, out?: { stdout: string }) => void) => {
    cb(unitActive.value ? null : new Error("inactive"), { stdout: "" });
  }),
}));

import { hasOwnerSession, hasPersonSession } from "@/lib/owner-session";
import { isSameOriginRequest } from "@/lib/same-origin";
import { findGoogleChrome } from "@/lib/browser-choices";

/** A launch file already written: `lines`, and one key of the owner's that every write keeps. */
async function launchFile(...lines: string[]) {
  const fs = (await import("fs/promises")).default;
  vi.mocked(fs.readFile).mockImplementation((async (file: unknown) => {
    if (String(file).endsWith("/.cache/clawbox/browser.env")) return ["MY_OWN_SETTING=1", ...lines, ""].join("\n");
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  }) as never);
}
afterEach(async () => {
  vi.mocked((await import("fs/promises")).default.readFile).mockReset();
});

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
    // Chrome missing on a box Google builds it for: the install is offered.
    expect(body.chrome).toMatchObject({ installed: false, archSupported: true });
    // The vault's folder, for the by-hand steps branded Chrome needs.
    expect(body.vault).toEqual({ extensionDir: "/srv/vault/extension", extensionId: "jocjbochakfephdondgfaiekhffhailb", inProfile: false });
  });

  it("says why a new box is not on Google Chrome, or that its own install is running (TASK-3481)", async () => {
    const defaultInstall = async () => (await (await get()).json()).chrome.defaultInstall;
    expect(await defaultInstall()).toBeNull();
    store.set("browser_default_choice", { outcome: "failed", reason: "apt-get install google-chrome-stable failed; Google Chrome not installed", at: "t" });
    expect(await defaultInstall()).toEqual({ outcome: "failed", reason: "apt-get install google-chrome-stable failed; Google Chrome not installed" });
    store.set("browser_default_choice", { outcome: "installing", at: "t" });
    expect(await defaultInstall()).toEqual({ outcome: "installing", reason: null });
    // Nothing to say where Chrome was selected, the owner's browser kept, or Google builds none.
    for (const outcome of ["selected", "kept", "no-build"]) {
      store.set("browser_default_choice", { outcome, at: "t" });
      expect(await defaultInstall(), outcome).toBeNull();
    }
  });

  it("drops an install's failure once Google Chrome is installed, and keeps one about a Chrome that is here (TASK-3481)", async () => {
    const defaultInstall = async () => {
      vi.mocked(findGoogleChrome).mockResolvedValueOnce("/usr/bin/google-chrome-stable");
      return (await (await get()).json()).chrome.defaultInstall;
    };
    // Settings' Install button put Chrome there after the box's own install failed.
    store.set("browser_default_choice", { outcome: "failed", reason: "could not read which architectures Google's repository builds Chrome for; Google Chrome not installed", at: "t" });
    expect(await defaultInstall()).toBeNull();
    store.set("browser_default_choice", { outcome: "pending", reason: "apt-get update failed", at: "t" });
    expect(await defaultInstall()).toBeNull();
    // Chrome was here and was not selected: still why the box is on ClawBox's Chromium.
    const reason = "ClawBox's browser profile was last opened by Chromium 160, newer than this Google Chrome (159).";
    store.set("browser_default_choice", { outcome: "failed", reason, executable: "/opt/google/chrome/chrome", at: "t" });
    expect(await defaultInstall()).toEqual({ outcome: "failed", reason });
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
    await launchFile("CLAWBOX_BROWSER_EXECUTABLE='/opt/google/chrome/chrome'");
    const res = await post({ executable: null });
    expect(res.status).toBe(200);
    expect(written()).not.toMatch(/^CLAWBOX_BROWSER_EXECUTABLE=/m);
    expect(written()).toMatch(/^MY_OWN_SETTING=1$/m);
  });

  it("records the owner's pick, ClawBox's Chromium included, so a new box's default job never replaces it (TASK-3481)", async () => {
    for (const executable of [null, "/opt/google/chrome/chrome"]) {
      store.set("browser_default_choice", { outcome: "installing", at: "t" });
      expect((await post({ executable })).status).toBe(200);
      expect(store.get("browser_default_choice"), String(executable)).toMatchObject({ outcome: "kept" });
    }
    store.delete("browser_default_choice");
    await post({ executable: null });
    expect(store.get("browser_default_choice")).toMatchObject({ outcome: "kept" });
    // A decision already made stays what Settings shows; a session pick records nothing.
    const failed = { outcome: "failed", reason: "apt-get update failed", at: "t" };
    store.set("browser_default_choice", failed);
    await post({ executable: null });
    expect(store.get("browser_default_choice")).toEqual(failed);
    store.set("browser_default_choice", { outcome: "pending", at: "t" });
    await post({ autoOpen: false });
    expect(store.get("browser_default_choice")).toEqual({ outcome: "pending", at: "t" });
  });

  it("saves the owner's pick under the default job's lock, never between its check and write (TASK-3481)", async () => {
    const { withBrowserChoiceLock } = await import("@/lib/browser-default");
    store.set("browser_default_choice", { outcome: "installing", at: "t" });
    let release!: () => void;
    // The job holds the lock: between its check of the record and its write.
    const job = withBrowserChoiceLock(() => new Promise<void>((r) => { release = r; }));
    const saving = post({ executable: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(store.get("browser_default_choice")).toEqual({ outcome: "installing", at: "t" });
    expect(writeFile).not.toHaveBeenCalled();
    release();
    await job;
    expect((await saving).status).toBe(200);
    expect(store.get("browser_default_choice")).toMatchObject({ outcome: "kept" });
    expect(written()).not.toMatch(/^CLAWBOX_BROWSER_EXECUTABLE=/m);
  });

  it("fails the save, browser unchanged, when the owner's pick cannot be recorded (TASK-3481)", async () => {
    const { set } = await import("@/lib/config-store");
    store.set("browser_default_choice", { outcome: "installing", at: "t" });
    vi.mocked(set).mockRejectedValueOnce(new Error("disk full"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await post({ executable: null });
    expect(res.status).toBe(500);
    expect(store.get("browser_default_choice")).toEqual({ outcome: "installing", at: "t" });
    expect(writeFile).not.toHaveBeenCalled();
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

  it("lists and takes the browser and session picks from the owner alone, not another signed-in person", async () => {
    vi.mocked(hasOwnerSession).mockResolvedValueOnce(false);
    expect((await get()).status).toBe(403);
    for (const pick of [{ executable: null }, { profileDir: null }]) {
      vi.mocked(hasOwnerSession).mockResolvedValueOnce(false);
      const res = await post(pick);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("owner_only");
    }
    expect(writeFile).not.toHaveBeenCalled();
    // The settings any signed-in person could change before stay theirs.
    vi.mocked(hasOwnerSession).mockResolvedValue(false);
    try {
      expect((await post({ autoOpen: false })).status).toBe(200);
    } finally {
      vi.mocked(hasOwnerSession).mockReset();
    }
    // The owner still picks.
    expect((await get()).status).toBe(200);
    expect((await post({ executable: null })).status).toBe(200);
    expect((await post({ profileDir: null })).status).toBe(200);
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

describe("/setup-api/browser/setup — which session (Settings → Browser)", () => {
  beforeEach(() => {
    store.clear();
    writeFile.mockClear();
    unitActive.value = false;
    profileState.value = { open: false, debugPort: null };
    vi.unstubAllEnvs();
    vi.mocked(hasPersonSession).mockResolvedValue(true);
    vi.mocked(isSameOriginRequest).mockReturnValue(true);
  });
  const written = () => String(writeFile.mock.calls.at(-1)?.[1] ?? "");
  const line = (key: string) => written().split("\n").filter((l) => l.startsWith(`${key}=`));

  it("lists the sessions and the port in use beside the browsers", async () => {
    const { GET } = await import("@/app/setup-api/browser/setup/route");
    const body = await (await GET(new Request("http://localhost/setup-api/browser/setup"))).json();
    expect(body.sessions).toEqual(SESSIONS);
    expect(body.cdpPort).toBe(18800);
  });

  it("takes the port of a profile that is open with remote debugging, so Open focuses that browser", async () => {
    profileState.value = { open: true, debugPort: 9222 };
    const res = await post({ profileDir: "/srv/profiles/google-chrome" });
    expect(res.status).toBe(200);
    expect((await res.json()).portTaken).toBe(9222);
    expect(line("CLAWBOX_BROWSER_PROFILE_DIR")).toEqual(["CLAWBOX_BROWSER_PROFILE_DIR='/srv/profiles/google-chrome'"]);
    expect(line("CLAWBOX_BROWSER_CDP_PORT")).toEqual(["CLAWBOX_BROWSER_CDP_PORT='9222'"]);
  });

  it("puts the port back to the default for a profile that is closed, or open without remote debugging", async () => {
    await launchFile("CLAWBOX_BROWSER_PROFILE_DIR='/srv/profiles/google-chrome'", "CLAWBOX_BROWSER_CDP_PORT='9222'");
    for (const state of [{ open: false, debugPort: null }, { open: true, debugPort: null }]) {
      profileState.value = state;
      await post({ profileDir: "/srv/profiles/chromium/" });
      expect(line("CLAWBOX_BROWSER_PROFILE_DIR")).toEqual(["CLAWBOX_BROWSER_PROFILE_DIR='/srv/profiles/chromium'"]);
      expect(line("CLAWBOX_BROWSER_CDP_PORT")).toEqual([]);
      expect(line("MY_OWN_SETTING")).toEqual(["MY_OWN_SETTING=1"]);
    }
  });

  it("puts ClawBox's own profile back by removing both keys", async () => {
    await launchFile("CLAWBOX_BROWSER_PROFILE_DIR='/srv/profiles/google-chrome'", "CLAWBOX_BROWSER_CDP_PORT='9222'");
    await post({ profileDir: null });
    expect(line("CLAWBOX_BROWSER_PROFILE_DIR")).toEqual([]);
    expect(line("CLAWBOX_BROWSER_CDP_PORT")).toEqual([]);
    expect(line("MY_OWN_SETTING")).toEqual(["MY_OWN_SETTING=1"]);
  });

  it("refuses a folder the launch rules refuse, and one that holds the box's secrets", async () => {
    for (const profileDir of ["relative/dir", "/srv/My Profile", "/srv/a/../b", "/srv/x/.ssh/profile", "/srv/x/.clawbox-vault/p", 42]) {
      const res = await post({ profileDir });
      expect(res.status, String(profileDir)).toBe(400);
      expect(["bad_profile", "bad_body"]).toContain((await res.json()).code);
    }
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("refuses Google Chrome's own default folder, where Chrome allows no remote debugging, and says so", async () => {
    for (const profileDir of ["/x/.config/google-chrome", "/x/.config/google-chrome/"]) {
      const res = await post({ profileDir });
      expect(res.status, profileDir).toBe(400);
      expect(await res.json()).toEqual({
        error: "Google Chrome does not let the assistant control its default profile. Use ClawBox's own profile or a folder of your own.",
        code: "chrome_default_profile",
      });
    }
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("refuses to write a profile the environment sets, and leaves a port the environment sets alone", async () => {
    vi.stubEnv("CLAWBOX_BROWSER_PROFILE_DIR", "/srv/env-profile");
    expect((await post({ profileDir: "/srv/profiles/chromium" })).status).toBe(409);
    expect(writeFile).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    vi.stubEnv("CLAWBOX_BROWSER_CDP_PORT", "9333");
    profileState.value = { open: true, debugPort: 9222 };
    const res = await post({ profileDir: "/srv/profiles/chromium" });
    expect(res.status).toBe(200);
    expect(line("CLAWBOX_BROWSER_CDP_PORT")).toEqual([]);
    // Nothing was taken, so nothing is said to have been.
    expect((await res.json()).portTaken).toBeNull();
  });
});
