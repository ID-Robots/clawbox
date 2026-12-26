import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/config-store", () => ({
  get: vi.fn(),
  set: vi.fn(),
  getAll: vi.fn().mockResolvedValue({}),
  setMany: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("fs/promises", () => ({
  default: {
    mkdir: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(""),
    writeFile: vi.fn().mockResolvedValue(undefined),
    // `access` is how the route asks whether OpenClaw has already introduced
    // the agent, which is what gates the persona write (personaWritesAllowed).
    access: vi.fn().mockResolvedValue(undefined),
  },
}));

// The route asks this ONE question about who is writing installed_*: cookie or
// not. Mocked so the tests say the answer outright rather than minting a
// session against a secret on disk; the helper's own suite covers the cookie.
vi.mock("@/lib/owner-session", () => ({
  hasPersonSession: vi.fn().mockResolvedValue(false),
  hasOwnerSession: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: vi.fn().mockReturnValue(true) }));

// Who may READ: the route asks `requireSession` (bearer, cookie, test mode —
// middleware's own order) before answering anything wider than the UI
// language. Mocked so a test says "no session" outright; the helper's own
// suite covers the credentials.
vi.mock("@/lib/route-auth", () => ({
  requireSession: vi.fn(),
  // Nobody signed in: the language read and write act on the box default.
  // preferences-language.test.ts covers a user's own language.
  sessionIdentity: vi.fn().mockResolvedValue(null),
}));

import { NextResponse } from "next/server";
import * as config from "@/lib/config-store";
import { requireSession } from "@/lib/route-auth";
import { UI_LANGUAGE_READ } from "@/lib/ui-language-read";

const mockGetAll = vi.mocked(config.getAll);
const mockSetMany = vi.mocked(config.setMany);
const mockRequireSession = vi.mocked(requireSession);

describe("/setup-api/preferences", () => {
  let GET: (req: Request) => Promise<Response>;
  let POST: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mockGetAll.mockResolvedValue({});
    mockSetMany.mockResolvedValue(undefined);
    mockRequireSession.mockResolvedValue(null);
    const fsMod = (await import("fs/promises")).default;
    vi.mocked(fsMod.mkdir).mockResolvedValue(undefined as never);
    vi.mocked(fsMod.readFile).mockResolvedValue("# USER.md\n");
    vi.mocked(fsMod.writeFile).mockResolvedValue(undefined);
    // The steady state of a box in the field: the agent has been introduced,
    // so USER.md is there and the ritual's BOOTSTRAP.md is long gone.
    vi.mocked(fsMod.access).mockImplementation(async (target) => {
      if (String(target).endsWith("BOOTSTRAP.md")) throw new Error("ENOENT");
    });
    const mod = await import("@/app/setup-api/preferences/route");
    GET = mod.GET;
    POST = mod.POST;
  });

  /**
   * /login sits inside the same I18nProvider as the desktop and asks for the
   * box's UI language before anyone has signed in; answered 401, the page fell
   * back to the browser's language (UI sweep 2026-09-07, shell-5). That ONE
   * read is answered to a caller with no session. Everything else the store
   * holds — the owner's name, the wallpaper, the installed apps — is not.
   */
  describe("GET without a session", () => {
    beforeEach(() => {
      mockRequireSession.mockImplementation(async () =>
        NextResponse.json({ error: "Authentication required" }, { status: 401 }));
      mockGetAll.mockResolvedValue({ "pref:ui_language": "de", "pref:ui_user_name": "Alice", "pref:wp_opacity": 80 });
    });

    it("answers the UI language alone, without asking for a session", async () => {
      const res = await GET(new Request(`http://localhost${UI_LANGUAGE_READ.url}`));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ui_language: "de" });
      expect(mockRequireSession).not.toHaveBeenCalled();
    });

    it("has a readable set of exactly the language — the shared object names no second key", () => {
      // The route builds ANONYMOUS_READABLE_KEYS from this list, the
      // middleware its match and the provider its fetch: widening it is a
      // one-place, deliberate change, and this is where it is noticed.
      expect([...UI_LANGUAGE_READ.keys]).toEqual(["ui_language"]);
    });

    it.each([
      "?keys=ui_language,ui_user_name",
      "?keys=ui_user_name",
      "?keys=installed_meta",
      "?all=1",
      "?keys=ui_language&all=1",
      "?keys=",
      "",
    ])("refuses anything wider with the session's own 401 and reads nothing: %s", async (query) => {
      const res = await GET(new Request(`http://localhost/setup-api/preferences${query}`));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Authentication required" });
      expect(mockGetAll).not.toHaveBeenCalled();
    });
  });

  describe("GET", () => {
    it("returns all preferences when all=1", async () => {
      mockGetAll.mockResolvedValue({ "pref:wp_opacity": 80, "pref:ui_theme": "dark", "other": "ignored" });
      const req = new Request("http://localhost/setup-api/preferences?all=1");
      const res = await GET(req);
      const body = await res.json();
      expect(body).toEqual({ wp_opacity: 80, ui_theme: "dark" });
    });

    it("returns specific keys", async () => {
      mockGetAll.mockResolvedValue({ "pref:wp_opacity": 80, "pref:ui_theme": "dark" });
      const req = new Request("http://localhost/setup-api/preferences?keys=wp_opacity");
      const res = await GET(req);
      const body = await res.json();
      expect(body).toEqual({ wp_opacity: 80 });
    });

    it("reads the store once however many keys are named", async () => {
      mockGetAll.mockResolvedValue({ "pref:wp_opacity": 80, "pref:ui_theme": "dark" });
      const req = new Request("http://localhost/setup-api/preferences?keys=wp_opacity,ui_theme");
      const res = await GET(req);
      expect(await res.json()).toEqual({ wp_opacity: 80, ui_theme: "dark" });
      expect(mockGetAll).toHaveBeenCalledTimes(1);
    });

    it("answers 400 when more keys are named than a read may carry", async () => {
      const many = Array.from({ length: 40 }, (_, i) => `ui_key${i}`).join(",");
      const res = await GET(new Request(`http://localhost/setup-api/preferences?keys=${many}`));
      expect(res.status).toBe(400);
      expect(mockGetAll).not.toHaveBeenCalled();
    });

    it("filters out non-allowed keys", async () => {
      mockGetAll.mockResolvedValue({ "pref:wp_opacity": 80, "pref:bad_key": "x" });
      const req = new Request("http://localhost/setup-api/preferences?keys=wp_opacity,bad_key");
      const res = await GET(req);
      const body = await res.json();
      expect(body).toHaveProperty("wp_opacity");
      expect(body).not.toHaveProperty("bad_key");
    });

    it("returns error when no keys or all param", async () => {
      const req = new Request("http://localhost/setup-api/preferences");
      const res = await GET(req);
      expect(res.status).toBe(400);
    });
  });

  describe("POST", () => {
    it("sets allowed preferences", async () => {
      const req = new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ wp_opacity: 80, desktop_theme: "dark", ui_chat_open: 1 }),
      });
      const res = await POST(req);
      const body = await res.json();
      expect(body).toEqual({ ok: true });
      expect(mockSetMany).toHaveBeenCalledWith({
        "pref:wp_opacity": 80,
        "pref:desktop_theme": "dark",
        "pref:ui_chat_open": 1,
      });
    });

    it("filters out non-allowed keys", async () => {
      const req = new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ wp_opacity: 80, bad_key: "x" }),
      });
      await POST(req);
      expect(mockSetMany).toHaveBeenCalledWith({ "pref:wp_opacity": 80 });
    });

    it("handles language change", async () => {
      const req = new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ ui_language: "de" }),
      });
      const res = await POST(req);
      const body = await res.json();
      expect(body).toEqual({ ok: true });
    });

    it("handles English language (removes language section)", async () => {
      const req = new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ ui_language: "en" }),
      });
      const res = await POST(req);
      const body = await res.json();
      expect(body).toEqual({ ok: true });
    });

    // installed_apps / installed_meta decide where a desktop icon OPENS and
    // how (`webappUrl`, `launch: "window"` → a top-level window.open). The
    // middleware admits the MCP bearer to this route, and the bearer is a
    // file anything running as the box's user can read, so a shape check
    // alone let the agent plant an entry that opened its own page as a
    // first-class document with the owner's cookie. Only a browser with the
    // owner's session may write the prefix; the contracted writers
    // (install/uninstall/webapp-registry) write the store directly.
    describe("installed_* writes", () => {
      const planted = {
        installed_meta: {
          evil: {
            name: "My app",
            color: "#f97316",
            iconUrl: "",
            webappUrl: "/setup-api/webapps?app=evil",
            launch: "window",
          },
        },
      };

      it("refuses the whole request from a caller without an owner session", async () => {
        const { hasPersonSession } = await import("@/lib/owner-session");
        vi.mocked(hasPersonSession).mockResolvedValue(false);
        const req = new Request("http://localhost/setup-api/preferences", {
          method: "POST",
          headers: { Authorization: "Bearer not-a-cookie" },
          body: JSON.stringify({ ...planted, wp_opacity: 80 }),
        });
        const res = await POST(req);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: "owner_only" });
        // Whole, not partial: the innocent key in the same body does not land
        // either, so the caller cannot read the 403 as "the rest took".
        expect(mockSetMany).not.toHaveBeenCalled();
      });

      it("lands from the owner's own session", async () => {
        const { hasPersonSession } = await import("@/lib/owner-session");
        vi.mocked(hasPersonSession).mockResolvedValue(true);
        const req = new Request("http://localhost/setup-api/preferences", {
          method: "POST",
          headers: { Cookie: "clawbox_session=owner" },
          body: JSON.stringify(planted),
        });
        const res = await POST(req);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(mockSetMany).toHaveBeenCalledWith({ "pref:installed_meta": planted.installed_meta });
        expect(hasPersonSession).toHaveBeenCalledTimes(1);
      });

      it("never asks about the session for a body that names no installed_* key", async () => {
        // The desktop's ordinary writes (wallpaper, window state) and the
        // agent's `preferences_set` stay exactly as they were.
        const { hasPersonSession } = await import("@/lib/owner-session");
        const req = new Request("http://localhost/setup-api/preferences", {
          method: "POST",
          body: JSON.stringify({ wp_opacity: 80, hidden_installed: ["x"] }),
        });
        const res = await POST(req);
        expect(res.status).toBe(200);
        expect(hasPersonSession).not.toHaveBeenCalled();
        expect(mockSetMany).toHaveBeenCalledWith({ "pref:wp_opacity": 80, "pref:hidden_installed": ["x"] });
      });
    });

    // The experiment a run's skills hang on: switched off by the owner, the
    // agent's bearer must not be able to switch it back on.
    describe("ui_coding_skills writes", () => {
      const write = (body: unknown) => POST(new Request("http://localhost/setup-api/preferences", { method: "POST", body: JSON.stringify(body) }));

      it("refuses the whole request from a caller without the owner's session, another signed-in person included", async () => {
        const { hasOwnerSession, hasPersonSession } = await import("@/lib/owner-session");
        vi.mocked(hasPersonSession).mockResolvedValue(true);
        vi.mocked(hasOwnerSession).mockResolvedValue(false);
        const res = await write({ wp_opacity: 80, ui_coding_skills: true });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: "owner_only" });
        expect(mockSetMany).not.toHaveBeenCalled();
      });

      it("lands from the owner's own session, on and off", async () => {
        const { hasOwnerSession } = await import("@/lib/owner-session");
        vi.mocked(hasOwnerSession).mockResolvedValue(true);
        vi.mocked((await import("@/lib/same-origin")).isSameOriginRequest).mockReturnValue(true);
        for (const on of [true, false]) {
          expect((await write({ ui_coding_skills: on })).status).toBe(200);
          expect(mockSetMany).toHaveBeenLastCalledWith({ "pref:ui_coding_skills": on });
        }
      });

      it("refuses the owner's session when another site's page is asking", async () => {
        const { hasOwnerSession } = await import("@/lib/owner-session");
        const { isSameOriginRequest } = await import("@/lib/same-origin");
        vi.mocked(hasOwnerSession).mockResolvedValue(true);
        vi.mocked(isSameOriginRequest).mockReturnValueOnce(false);
        expect((await write({ ui_coding_skills: true })).status).toBe(403);
        expect(mockSetMany).not.toHaveBeenCalled();
      });

      it("leaves the other experiments' switches as they were", async () => {
        const { hasPersonSession } = await import("@/lib/owner-session");
        vi.mocked(hasPersonSession).mockResolvedValue(false);
        expect((await write({ ui_linked_boxes: true })).status).toBe(200);
        expect(hasPersonSession).not.toHaveBeenCalled();
      });
    });

    it("returns error on invalid JSON", async () => {
      const req = new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: "not json",
      });
      const res = await POST(req);
      expect(res.status).toBe(400);
    });
  });

  /**
   * The KEY half of the rules. `isAllowed` tested a PREFIX and nothing else,
   * so everything after that prefix was free — any length, any character. Both
   * writes in this route put a caller-supplied name onto an object
   * (`result[key]` on the read, `entries["pref:" + key]` on the write), and the
   * write one lands in config.json, so a caller with a session could park
   * unbounded arbitrary names in the owner's store; CodeQL flagged both sinks
   * (js/remote-property-injection, alerts #300 and #301 on main). The name is
   * now rebuilt from a bounded alphabet the way project ids already are, so
   * what reaches the object is made of those characters and no more than that
   * many of them. A name that does not survive the rebuild is skipped, exactly
   * as a name with the wrong prefix already was.
   */
  describe("preference key shape", () => {
    const LONG_KEY = `ui_${"a".repeat(300)}`;
    const ODD_KEY = "ui_a b";

    it("does not serve a stored name longer than a preference name may be", async () => {
      mockGetAll.mockResolvedValue({ "pref:wp_opacity": 80, [`pref:${LONG_KEY}`]: "x" });
      const res = await GET(
        new Request(`http://localhost/setup-api/preferences?keys=wp_opacity,${LONG_KEY}`),
      );
      expect(await res.json()).toEqual({ wp_opacity: 80 });
    });

    it("does not serve a stored name spelled with characters a name may not carry", async () => {
      mockGetAll.mockResolvedValue({ "pref:wp_opacity": 80, [`pref:${ODD_KEY}`]: "x" });
      const res = await GET(
        new Request(
          `http://localhost/setup-api/preferences?keys=wp_opacity,${encodeURIComponent(ODD_KEY)}`,
        ),
      );
      expect(await res.json()).toEqual({ wp_opacity: 80 });
    });

    it("does not serve such a name through all=1 either", async () => {
      mockGetAll.mockResolvedValue({ "pref:wp_opacity": 80, [`pref:${LONG_KEY}`]: "x" });
      const res = await GET(new Request("http://localhost/setup-api/preferences?all=1"));
      expect(await res.json()).toEqual({ wp_opacity: 80 });
    });

    it("refuses the whole write for an over-long name rather than dropping it", async () => {
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ wp_opacity: 80, [LONG_KEY]: "x" }),
      }));
      expect(res.status).toBe(400);
      // Whole, not partial: the legal key beside it did not land either.
      expect(mockSetMany).not.toHaveBeenCalled();
    });

    it("refuses the whole write for a name spelled with characters a name may not carry", async () => {
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ wp_opacity: 80, [ODD_KEY]: "x" }),
      }));
      expect(res.status).toBe(400);
      expect(mockSetMany).not.toHaveBeenCalled();
    });

    it("does not quote the refused name back in the body", async () => {
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ [ODD_KEY]: "x" }),
      }));
      expect(JSON.stringify(await res.json())).not.toContain(ODD_KEY);
    });

    it("still SKIPS a name this door does not own, as it always has", async () => {
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ wp_opacity: 80, "bad prefix": "x" }),
      }));
      expect(await res.json()).toEqual({ ok: true });
      expect(mockSetMany).toHaveBeenCalledWith({ "pref:wp_opacity": 80 });
    });

    it("still stores the one name this product builds at runtime", async () => {
      await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ app_EMoamEEZ73f0CkXaXp7hrann_settings: { autostart: true } }),
      }));
      expect(mockSetMany).toHaveBeenCalledWith({
        "pref:app_EMoamEEZ73f0CkXaXp7hrann_settings": { autostart: true },
      });
    });
  });

  /**
   * The COUNT half of the rules. The name is bounded in shape and the value in
   * size, but until this existed one POST could name as many of them as it
   * liked: the middleware admits the MCP bearer here, and the bearer is a file
   * anything running as the box's user can read, so a prompt-injected turn
   * could park thousands of legal names in config.json — a file `config.get()`
   * re-reads and re-parses synchronously on every call, which is the desktop,
   * Settings and the setup wizard all at once. Two caps, both the shape the
   * read side and the KV route already use.
   */
  describe("write size", () => {
    const bodyOf = (count: number, prefix = "ui_k") =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`${prefix}${i}`, "x"]));
    const storeOf = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`pref:ui_stored${i}`, "x"]));

    it("refuses a body naming more keys than one write may carry", async () => {
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify(bodyOf(33)),
      }));
      expect(res.status).toBe(400);
      // Refused BEFORE the loop, so nothing was validated or accumulated.
      expect(mockSetMany).not.toHaveBeenCalled();
    });

    it("stores a body at exactly that cap", async () => {
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify(bodyOf(32)),
      }));
      expect(res.status).toBe(200);
      expect(mockSetMany).toHaveBeenCalledTimes(1);
    });

    it("counts what the body NAMES, not what survives the prefix filter", async () => {
      // 33 names, only one of which this door owns. The bound is on the work
      // the request asks for, like MAX_KEYS_PER_READ.
      const body = { ...bodyOf(32, "not_a_pref_"), wp_opacity: 80 };
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify(body),
      }));
      expect(res.status).toBe(400);
      expect(mockSetMany).not.toHaveBeenCalled();
    });

    it("refuses a write that would grow the store past the names it may hold", async () => {
      mockGetAll.mockResolvedValue({ ...storeOf(500), other_config_key: 1 });
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ ui_brand_new: "x" }),
      }));
      expect(res.status).toBe(400);
      expect(mockSetMany).not.toHaveBeenCalled();
    });

    it("still stores a name the store ALREADY holds when it is at that cap", async () => {
      // The cap is on new names, not on writes: a box that reached it must
      // still be able to change its wallpaper.
      mockGetAll.mockResolvedValue({ ...storeOf(499), "pref:wp_opacity": 10 });
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ wp_opacity: 80 }),
      }));
      expect(res.status).toBe(200);
      expect(mockSetMany).toHaveBeenCalledWith({ "pref:wp_opacity": 80 });
    });

    it("does not read the store for a body that stores nothing", async () => {
      // A body this door owns no name in never pays for the count.
      mockGetAll.mockClear();
      const res = await POST(new Request("http://localhost/setup-api/preferences", {
        method: "POST",
        body: JSON.stringify({ "not-a-preference": 1 }),
      }));
      expect(res.status).toBe(200);
      expect(mockGetAll).not.toHaveBeenCalled();
    });
  });

});
