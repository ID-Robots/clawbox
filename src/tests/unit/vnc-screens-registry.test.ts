import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { execFileSync } from "child_process";

// One case makes a FIFO with the real mkfifo.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The extra VNC screens a box registers (scripts/vnc-screens.js, TASK-3885): one
// small JSON file each, read by the web server and by the upgrade proxy. A file
// that is not exactly as documented is skipped — never an error for the rest.

const registry = createRequire(import.meta.url)("../../../scripts/vnc-screens.js") as {
  MAIN_SCREEN_ID: string;
  readScreens: (options?: { dir?: string; now?: number; reservedPorts?: number[] }) => Array<Record<string, unknown>>;
  findScreen: (id: unknown, options?: { dir?: string }) => Record<string, unknown> | null;
  screenPassword: (screen: Record<string, unknown>) => string | null;
};

let dir: string;
let other: string;

const good = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  label: `Screen ${id}`,
  display: ":121",
  vncPort: 40121,
  cdpPort: 40122,
  ...extra,
});

function put(id: string, data: unknown, mode = 0o600): string {
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data), { mode });
  fs.chmodSync(file, mode);
  return file;
}

const ids = (options: { now?: number } = {}) => registry.readScreens({ dir, ...options }).map((s) => s.id);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-screens-"));
  other = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-screens-other-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
});

describe("the screen registry", () => {
  it("lists a valid file, with the fields as documented and nothing it did not name", () => {
    put("demo", good("demo"));
    expect(registry.readScreens({ dir })).toEqual([
      { id: "demo", label: "Screen demo", display: ":121", vncPort: 40121, cdpPort: 40122, passwordFile: null, until: null },
    ]);
  });

  it("is empty for a folder that is missing, a file that is not a folder, or one others can write to", () => {
    expect(registry.readScreens({ dir: path.join(dir, "nope") })).toEqual([]);
    put("demo", good("demo"));
    fs.chmodSync(dir, 0o777);
    expect(ids()).toEqual([]);
    fs.chmodSync(dir, 0o700);
    expect(ids()).toEqual(["demo"]);
    // A symlink to a good folder is not the folder.
    const link = path.join(other, "link");
    fs.symlinkSync(dir, link);
    expect(registry.readScreens({ dir: link })).toEqual([]);
  });

  it("skips a bad id: the wrong alphabet, a name that is not the file's, the main screen's", () => {
    put("Demo", good("Demo"));
    put("bad.name", good("bad.name"));
    put("main", good("main"));
    put("a", good("b"));
    put("good-one", good("good-one"));
    expect(ids()).toEqual(["good-one"]);
  });

  it("skips a bad port: out of range, not an integer, privileged, shared, or one of ClawBox's own", () => {
    put("low", good("low", { vncPort: 80 }));
    put("high", good("high", { vncPort: 70000 }));
    put("float", good("float", { vncPort: 40001.5 }));
    put("text", good("text", { cdpPort: "40002" }));
    put("same", good("same", { vncPort: 40003, cdpPort: 40003 }));
    put("gateway", good("gateway", { cdpPort: 18789 }));
    put("terminal", good("terminal", { vncPort: 3006 }));
    put("maincdp", good("maincdp", { cdpPort: 18800 }));
    put("ok", good("ok"));
    expect(ids()).toEqual(["ok"]);
  });

  it("skips a port the web server's own environment moved, and one the caller reserves", () => {
    vi.stubEnv("TERMINAL_WS_PORT", "40055");
    put("moved", good("moved", { vncPort: 40055 }));
    put("reserved", good("reserved", { vncPort: 40066, cdpPort: 40067 }));
    put("ok", good("ok"));
    expect(registry.readScreens({ dir, reservedPorts: [40067] }).map((s) => s.id)).toEqual(["ok"]);
    vi.unstubAllEnvs();
  });

  it("keeps the first of two screens that claim the same port", () => {
    put("a", good("a"));
    put("b", good("b", { cdpPort: 40199 }));
    expect(ids()).toEqual(["a"]);
  });

  it("skips a file the server's user does not own, and one that others can write to", () => {
    put("shared", good("shared"), 0o666);
    put("grouped", good("grouped"), 0o620);
    put("ok", good("ok"), 0o644);
    expect(ids()).toEqual(["ok"]);
    const uid = process.getuid!();
    vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    expect(ids()).toEqual([]);
  });

  it("skips a symlink, and a file that is not a regular one", () => {
    const real = path.join(other, "real.json");
    fs.writeFileSync(real, JSON.stringify(good("linked")), { mode: 0o600 });
    fs.symlinkSync(real, path.join(dir, "linked.json"));
    fs.mkdirSync(path.join(dir, "folder.json"));
    // Nobody writes to it: a plain open would wait for ever.
    execFileSync("mkfifo", ["-m", "600", path.join(dir, "pipe.json")]);
    put("ok", good("ok"));
    expect(ids()).toEqual(["ok"]);
  });

  it("skips a file that is not JSON, not an object, too big, or missing a field", () => {
    put("broken", "{ not json");
    put("array", "[1,2]");
    put("huge", JSON.stringify(good("huge", { label: "x".repeat(8000) })));
    put("nolabel", { ...good("nolabel"), label: undefined });
    put("nodisplay", { ...good("nodisplay"), display: "121" });
    put("controls", good("controls", { label: "a\u0007b" }));
    put("ok", good("ok"));
    expect(ids()).toEqual(["ok"]);
  });

  it("drops a screen whose own end has passed, and reports one that is still to come", () => {
    const now = Date.parse("2026-12-23T12:00:00Z");
    put("past", good("past", { until: "2026-12-23T11:59:00Z" }));
    put("soon", good("soon", { cdpPort: 40124, vncPort: 40123, until: "2026-12-23T12:30:00Z" }));
    put("junk", good("junk", { cdpPort: 40126, vncPort: 40125, until: "tomorrow-ish" }));
    expect(registry.readScreens({ dir, now }).map((s) => [s.id, s.until])).toEqual([["soon", Date.parse("2026-12-23T12:30:00Z")]]);
  });

  describe("a password file", () => {
    it("is accepted when it is a regular file of the server's user", () => {
      const secret = path.join(other, "pass");
      fs.writeFileSync(secret, "hunter22\n__BEGIN_VIEWONLY__\nviewonly\n", { mode: 0o600 });
      put("locked", good("locked", { passwordFile: secret }));
      const [screen] = registry.readScreens({ dir });
      expect(screen.id).toBe("locked");
      expect(registry.screenPassword(screen)).toBe("hunter22");
    });

    it("gives out no more than the eight characters VNC authentication uses, whatever file it is", () => {
      const secret = path.join(other, "pass");
      fs.writeFileSync(secret, `${"0123456789abcdef".repeat(4)}\n`, { mode: 0o600 });
      put("locked", good("locked", { passwordFile: secret }));
      const [screen] = registry.readScreens({ dir });
      expect(registry.screenPassword(screen)).toBe("01234567");
    });

    it("is refused when it is a symlink, a folder, missing or relative — and the screen with it", () => {
      const secret = path.join(other, "pass");
      fs.writeFileSync(secret, "hunter22", { mode: 0o600 });
      const link = path.join(other, "link");
      fs.symlinkSync(secret, link);
      put("link", good("link", { passwordFile: link }));
      put("folder", good("folder", { cdpPort: 40132, vncPort: 40131, passwordFile: other }));
      put("missing", good("missing", { cdpPort: 40134, vncPort: 40133, passwordFile: path.join(other, "none") }));
      put("relative", good("relative", { cdpPort: 40136, vncPort: 40135, passwordFile: "pass" }));
      expect(ids()).toEqual([]);
    });

    it("is not handed out once it stopped being a file the server owns, or holds nothing", () => {
      const secret = path.join(other, "pass");
      fs.writeFileSync(secret, "hunter22", { mode: 0o600 });
      put("locked", good("locked", { passwordFile: secret }));
      const [screen] = registry.readScreens({ dir });
      fs.writeFileSync(secret, "\n");
      expect(registry.screenPassword(screen)).toBeNull();
      fs.rmSync(secret);
      fs.symlinkSync(path.join(other, "elsewhere"), secret);
      expect(registry.screenPassword(screen)).toBeNull();
      expect(registry.screenPassword({ ...screen, passwordFile: null })).toBeNull();
    });
  });

  it("finds a screen by the id a client named, and nothing for an id that is not one", () => {
    put("demo", good("demo"));
    expect(registry.findScreen("demo", { dir })?.id).toBe("demo");
    for (const id of ["nope", "../demo", "demo/../demo", "DEMO", "", undefined, 7, "main"]) {
      expect(registry.findScreen(id, { dir })).toBeNull();
    }
  });
});
