import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { UPDATES_APP_ID, updatesIntoSettings } from "@/lib/updates-in-settings";

/** System Update was drawn twice, in a window of its own and in Settings; the window is the Settings page now. */
describe("System Update opens Settings, Updates", () => {
  const win = (id: string, appId: string) => ({ id, appId, x: 40, width: 900 });

  it("brings a saved System Update window back as Settings, in its place", () => {
    const { windows, opened } = updatesIntoSettings([win("a", "files"), win("b", UPDATES_APP_ID)]);
    expect(opened).toBe(true);
    expect(windows).toEqual([win("a", "files"), win("b", "settings")]);
  });

  it("does not make a second Settings window", () => {
    const { windows, opened } = updatesIntoSettings([win("a", UPDATES_APP_ID), win("b", "settings"), win("c", UPDATES_APP_ID)]);
    expect(opened).toBe(true);
    expect(windows).toEqual([win("b", "settings")]);
  });

  it("leaves every other desktop as it was", () => {
    const saved = [win("a", "files"), win("b", "settings")];
    expect(updatesIntoSettings(saved)).toEqual({ windows: saved, opened: false });
  });

  it("is what the desktop and the standalone page use, so the old icon and link still work", () => {
    const desktop = readFileSync("src/app/page.tsx", "utf8");
    expect(desktop).toMatch(/if \(updates\) handoffSettingsSection\(UPDATES_SECTION\);\s*const appId = updates \? "settings" : asked;/);
    expect(desktop).not.toContain('import("@/components/SystemUpdateApp")');
    const page = readFileSync("src/app/app/[id]/page.tsx", "utf8");
    expect(page).toMatch(/id === UPDATES_APP_ID\) \{\s*handoffSettingsSection\(UPDATES_SECTION\)/);
    expect(page).toMatch(/case "system_update":\s*case "settings":/);
  });
});
