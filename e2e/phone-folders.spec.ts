import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./helpers/coverage";
import { installClawboxMocks } from "./helpers/clawbox";

/**
 * App folders on the phone's home screen (TASK-3950, src/lib/phone-folders.ts),
 * with a real finger: held on an app and let go on the middle of another, both
 * are in a folder there; it opens, is renamed, gives an app back to the page and
 * is still there after a reload — and the desktop shows every app on its own.
 */

const W = 390;
const H = 844;
const COLS = 4;
const ROWS = 6;
const CELL_W = W / COLS;
const CELL_H = (H - 24 - 28 - 80) / ROWS;
const CELLS_KEY = "clawbox:phone-icon-cells:v1:clawbox";
const FOLDER = "phone-folder:1";

const SETUP_DONE = {
  setup_complete: true,
  wifi_configured: true,
  update_completed: true,
  password_configured: true,
  ai_model_configured: true,
  telegram_configured: true,
};

type Point = { x: number; y: number };

function touch(cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", p?: Point) {
  return cdp.send("Input.dispatchTouchEvent", { type, touchPoints: p ? [{ x: Math.round(p.x), y: Math.round(p.y), id: 1 }] : [] });
}

/** Held past the lift, carried through `stops`, and left down there. */
async function carry(page: Page, cdp: CDPSession, from: Point, ...stops: Point[]) {
  await touch(cdp, "touchStart", from);
  await page.waitForTimeout(700);
  let last = from;
  for (const to of stops) {
    for (let i = 1; i <= 8; i++) await touch(cdp, "touchMove", { x: last.x + ((to.x - last.x) * i) / 8, y: last.y + ((to.y - last.y) * i) / 8 });
    last = to;
  }
}

const middle = (row: number, col: number): Point => ({ x: (col + 0.5) * CELL_W, y: 24 + (row + 0.5) * CELL_H });
const icon = (page: Page, id: string) => page.locator(`[data-desktop-icon-id="${id}"]`);
const kept = (page: Page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null"), CELLS_KEY);

test.describe("on a phone held upright", () => {
  test.use({ viewport: { width: W, height: H }, hasTouch: true, isMobile: true });

  test("two apps make a folder, which opens, is renamed, gives an app back and survives a reload and a turn", async ({ page }, testInfo) => {
    await installClawboxMocks(page, { initialSetup: SETUP_DONE, preferences: { desktop_apps: ["settings", "files", "store", "terminal"], wp_id: "clawbox" } });
    await page.addInitScript(([key]) => {
      if (localStorage.getItem(key)) return;
      localStorage.setItem("clawbox:phone-chat-closed:v1", "1");
      localStorage.setItem(key, JSON.stringify({ cols: 4, rows: 6, cells: { "desktop-store": { row: 0, col: 0 }, "desktop-terminal": { row: 0, col: 1 }, "desktop-clawkeep": { row: 1, col: 0 } } }));
    }, [CELLS_KEY]);
    await page.goto("/");
    if (await page.getByTestId("chat-phone-menu-button").isVisible().catch(() => false)) {
      await page.getByTestId("chat-phone-menu-button").click();
      await page.getByTestId("chat-phone-menu-desktop").click();
    }
    await expect(icon(page, "desktop-store")).toBeVisible();
    const cdp = await page.context().newCDPSession(page);

    await carry(page, cdp, middle(0, 0), middle(1, 1), middle(0, 1));
    await expect(page.getByTestId("phone-drop-folder")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("folder-1-drag-over.png") });
    await touch(cdp, "touchEnd");
    await expect(icon(page, FOLDER)).toBeVisible();
    await expect(icon(page, "desktop-store")).toHaveCount(0);
    expect((await kept(page)).folders).toEqual({ [FOLDER]: { apps: ["desktop-terminal", "desktop-store"] } });

    // One more goes in; then the folder opens and is given a name.
    await carry(page, cdp, middle(1, 0), middle(1, 1), middle(0, 1));
    await touch(cdp, "touchEnd");
    await expect.poll(async () => (await kept(page)).folders[FOLDER].apps.length).toBe(3);
    const at = middle(0, 1);
    await page.touchscreen.tap(at.x, at.y);
    await expect(page.getByTestId("phone-folder")).toBeVisible();
    await page.getByTestId("phone-folder-name").fill("Work");
    await page.getByTestId("phone-folder-name").press("Enter");
    await page.screenshot({ path: testInfo.outputPath("folder-2-open.png") });

    // An app carried out of it stands where it is let go.
    const app = (await icon(page, "desktop-clawkeep").boundingBox())!;
    await carry(page, cdp, { x: app.x + app.width / 2, y: app.y + 30 }, middle(5, 2));
    await touch(cdp, "touchEnd");
    await expect(page.getByTestId("phone-folder")).toHaveCount(0);
    await expect.poll(async () => (await kept(page)).cells["desktop-clawkeep"]).toEqual({ row: 5, col: 2 });

    await page.reload();
    await expect(page.getByRole("button", { name: "Work, folder, 2 apps" })).toBeVisible();
    await page.setViewportSize({ width: 740, height: 360 });
    await expect(page.getByRole("button", { name: "Work, folder, 2 apps" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("folder-3-landscape.png") });

    // The desktop knows no folders, and none reached what it shares.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(icon(page, FOLDER)).toHaveCount(0);
    for (const id of ["desktop-store", "desktop-terminal"]) await expect(icon(page, id)).toBeVisible();
    const prefs = await page.evaluate(() => fetch("/setup-api/preferences").then((r) => r.text()));
    expect(prefs).not.toContain("phone-folder");
  });
});
