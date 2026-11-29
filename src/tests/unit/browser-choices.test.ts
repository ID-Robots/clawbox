/**
 * Settings → Browser's list of browsers (src/lib/browser-choices.ts), over
 * stand-in browsers in a temp dir: what is listed, which one is in use, what
 * is shown but cannot be picked (the snap), and branded Google Chrome told
 * apart by what it says it is rather than by its file name.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { isBrandedChromeVersion, listBrowserChoices } from "@/lib/browser-choices";

let tmp = "";
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "browser-choices-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A "browser" that answers --version with `version`. */
function fakeBrowser(name: string, version: string): string {
  const file = path.join(tmp, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = --version ] && echo "${version}"\nexit 0\n`, { mode: 0o755 });
  return file;
}

describe.runIf(process.platform === "linux")("listBrowserChoices", () => {
  it("lists ClawBox's own Chromium first, in use when nothing is configured", async () => {
    const own = fakeBrowser("pw/chrome", "Google Chrome for Testing 153.0.7000.0");
    const chrome = fakeBrowser("opt/chrome", "Google Chrome 158.0.8127.88");
    const list = await listBrowserChoices({ configured: null, defaultBinary: own, known: [{ label: "Google Chrome", path: chrome }] });
    expect(list.map((b) => [b.path, b.inUse, b.usable, b.branded])).toEqual([
      [null, true, true, false],
      [chrome, false, true, true],
    ]);
    expect(list[0]).toMatchObject({ binary: own, version: "Google Chrome for Testing 153.0.7000.0" });
  });

  it("marks the configured browser as the one in use, through a symlink too", async () => {
    const chrome = fakeBrowser("opt/chrome", "Google Chrome 158.0.8127.88");
    const link = path.join(tmp, "google-chrome-stable");
    fs.symlinkSync(chrome, link);
    const list = await listBrowserChoices({ configured: link, defaultBinary: null, known: [{ label: "Google Chrome", path: chrome }] });
    expect(list.find((b) => b.inUse)?.path).toBe(chrome);
    expect(list).toHaveLength(2);
    // Nothing for the default to start: shown, not pickable.
    expect(list[0]).toMatchObject({ path: null, usable: false, reason: "missing", inUse: false });
  });

  it("lists one row for two names of one file", async () => {
    const chromium = fakeBrowser("usr/chromium", "Chromium 146.0.0.0");
    const alias = path.join(tmp, "chromium-browser");
    fs.symlinkSync(chromium, alias);
    const list = await listBrowserChoices({
      configured: null,
      defaultBinary: null,
      known: [{ label: "Chromium", path: chromium }, { label: "Chromium", path: alias }],
    });
    expect(list.filter((b) => b.path !== null)).toHaveLength(1);
  });

  it("shows the snap build but never as a browser to pick", async () => {
    const wrapper = path.join(tmp, "chromium-browser");
    fs.writeFileSync(wrapper, "#!/bin/sh\nexec snap run chromium \"$@\"\n", { mode: 0o755 });
    const list = await listBrowserChoices({ configured: null, defaultBinary: null, known: [{ label: "Chromium", path: wrapper }] });
    expect(list[1]).toMatchObject({ path: wrapper, usable: false, reason: "snap", version: null });
  });

  it("keeps a configured browser that is none of the known ones on the list, as the one in use", async () => {
    const mine = fakeBrowser("custom/my-browser", "Chromium 140.0.0.0");
    const list = await listBrowserChoices({ configured: mine, defaultBinary: null, known: [] });
    expect(list[1]).toMatchObject({ path: mine, label: null, inUse: true, usable: true });
    const gone = path.join(tmp, "not-there");
    const missing = await listBrowserChoices({ configured: gone, defaultBinary: null, known: [] });
    expect(missing[1]).toMatchObject({ path: gone, inUse: true, usable: false, reason: "missing" });
  });

  it("skips a known path that is not there", async () => {
    const list = await listBrowserChoices({ configured: null, defaultBinary: null, known: [{ label: "Brave", path: path.join(tmp, "brave") }] });
    expect(list).toHaveLength(1);
  });
});

describe("isBrandedChromeVersion", () => {
  it("is Google Chrome, not Chromium and not Chrome for Testing", () => {
    expect(isBrandedChromeVersion("Google Chrome 158.0.8127.88")).toBe(true);
    expect(isBrandedChromeVersion("Google Chrome 159.0.8154.33 beta")).toBe(true);
    expect(isBrandedChromeVersion("Google Chrome for Testing 153.0.7000.0")).toBe(false);
    expect(isBrandedChromeVersion("Chromium 146.0.0.0 snap")).toBe(false);
    expect(isBrandedChromeVersion(null)).toBe(false);
  });
});
