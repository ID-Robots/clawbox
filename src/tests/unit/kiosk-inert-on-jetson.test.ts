import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import nodePath from "node:path";

// One `git ls-files` below starts a real process (test-timeout hygiene).
vi.setConfig({ testTimeout: 15_000, hookTimeout: 15_000 });

/**
 * The kiosk tab work is for the internal x64 kiosk only. Every owner runs
 * ClawBox on a Jetson, installed by install.sh, and NOTHING of it may run or
 * show there. This file pins the gates that make it inert — what the other
 * kiosk suites test in behaviour, held here as the one place a reviewer reads
 * "what does a Jetson get from this":
 *
 *  - the desktop polls the tab list and routes "open" through the kiosk only
 *    on a page that carries the kiosk extension's bar (`inKiosk()`), which a
 *    Jetson never has;
 *  - the kiosk-only app (Web) is hidden off the kiosk, on the desktop and in
 *    the agent's app list;
 *  - the server never dials the kiosk's CDP port on a box with no kiosk.env
 *    (`kioskConfigured`, behaviour in kiosk-tabs.test.ts);
 *  - install.sh and the shared scripts it runs are untouched by it.
 */
const ROOT = nodePath.resolve(__dirname, "../../..");
const read = (f: string) => fs.readFileSync(nodePath.join(ROOT, f), "utf-8");

describe("the kiosk work is inert on a Jetson", () => {
  it("the desktop asks for kiosk tabs only on the kiosk's own page", () => {
    const page = read("src/app/page.tsx");
    expect(page).toContain("const onKiosk = kioskBarInset > 0;");
    // `boxApis`: a signed-in person's box routes (never an organisation box's member of staff).
    expect(page).toContain("const kiosk = useKioskTabs(boxApis && onKiosk);");
    // Every external open goes through openInKiosk, which is plain
    // window.open off the kiosk, decided from the page itself.
    const client = read("src/lib/kiosk-tabs-client.ts");
    expect(client).toMatch(/export function openInKiosk\([^)]*\): void \{\s*if \(!inKiosk\(\)\) \{\s*window\.open\(url, "_blank", features\);\s*return;/);
    expect(client).toContain("return kioskBarInset() > 0;");
  });

  it("hides the kiosk-only apps off the kiosk, on the desktop and for the agent", () => {
    const page = read("src/app/page.tsx");
    expect(page).toContain("...(onKiosk ? [] : apps.filter((a) => a.kioskOnly).map((a) => a.id))");
    expect(read("src/lib/desktop-apps.ts")).toMatch(/id: "web"[^\n]*kioskOnly: true/);
    const mcp = read("mcp/lib/context.ts");
    expect(mcp).toMatch(/web: \{[^\n]*kioskOnly: true/);
    expect(mcp).toContain("(!def.kioskOnly || kiosk)");
  });

  it("gates every CDP call on kiosk.env", () => {
    const lib = read("src/lib/kiosk-tabs.ts");
    for (const fn of ["listKioskTabs", "openKioskTab", "tabVerb"]) {
      expect(lib, fn).toMatch(new RegExp(`function ${fn}\\([^)]*\\)[^{]*\\{\\s*if \\(!kioskConfigured\\(\\)\\)`));
    }
  });

  it("leaves install.sh and the shared scripts it runs alone", () => {
    // Every scripts/**/*.sh is recorded executable in git, as install.sh makes
    // them on a box (TASK-3627), so a box's checkout stays clean. Read from the
    // index, not the working tree: core.fileMode=false would hide a 100644.
    const modes = execFileSync("git", ["ls-files", "-s", "--", "scripts/*.sh"], { cwd: ROOT, encoding: "utf-8" })
      .trim().split("\n").map((l) => l.split(/\s+/));
    expect(modes.length).toBeGreaterThan(0);
    for (const [mode, , , f] of modes) expect(mode, `${f} is recorded executable`).toBe("100755");
    // Nothing install.sh runs knows the kiosk exists.
    expect(read("install.sh")).not.toMatch(/kiosk|x64-migration/);
  });
});
