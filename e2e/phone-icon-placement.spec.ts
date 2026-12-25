import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./helpers/coverage";
import { installClawboxMocks } from "./helpers/clawbox";

/**
 * Free placement of the desktop icons on the phone layout (TASK-3302,
 * src/lib/phone-icon-grid.ts): a long press lifts an icon, the finger drags it
 * to ANY cell, the cell is kept in this browser per user and survives a reload,
 * a drop on the edge of another icon's cell swaps the two (on its middle they
 * go into a folder: phone-folders.spec.ts) — and the desktop layout still reorders
 * densely, exactly as before. Upright the grid is the home screen's pages
 * (TASK-3386): a cell is drawn as a share of its page, page after page.
 */

const SETUP_DONE = {
  setup_complete: true,
  wifi_configured: true,
  update_completed: true,
  password_configured: true,
  ai_model_configured: true,
  telegram_configured: true,
};

const CELL_H = 110;

type Cells = Record<string, { row: number; col: number }>;

/**
 * Where every icon stands, read off its wrapper's own style (the cell React gave
 * it): px on the desktop, a share of its page on the phone's pages.
 */
async function iconCells(page: Page, cellW: number, pages?: { cols: number; rows: number }): Promise<Cells> {
  const raw = await page.$$eval("[data-desktop-icon-id]", (els) =>
    els.map((el) => {
      const style = (el as HTMLElement).style;
      return [el.getAttribute("data-desktop-icon-id") ?? "", style.position, style.left, style.top] as const;
    }),
  );
  const cells: Cells = {};
  for (const [id, position, left, top] of raw) {
    if (position !== "absolute") continue;
    if (pages && left.endsWith("%")) {
      const at = parseFloat(left);
      const onPage = Math.floor((at + 0.01) / 100);
      cells[id] = {
        row: onPage * pages.rows + Math.round(parseFloat(top) / (100 / pages.rows)),
        col: Math.round((at - onPage * 100) / (100 / pages.cols)),
      };
      continue;
    }
    cells[id] = { row: Math.round(parseFloat(top) / CELL_H), col: Math.round(parseFloat(left) / cellW) };
  }
  return cells;
}

/** Every icon's glide into its cell has ended (for a screenshot of where they stand). */
async function settled(page: Page) {
  await expect
    .poll(() => page.$$eval("[data-desktop-icon-id]", (els) => els.reduce((n, el) => n + el.getAnimations({ subtree: true }).length, 0)))
    .toBe(0);
}

function expectNoSharedCell(cells: Cells) {
  const keys = Object.values(cells).map((c) => `${c.row}:${c.col}`);
  expect(new Set(keys).size).toBe(keys.length);
}

/**
 * The page lands in the chat on a phone (src/lib/mobile-chat-first.ts): step
 * out to the desktop. Closed so, the chat stays closed on the next load of an
 * upright phone (TASK-3386): see `showPhoneHome`.
 */
async function showPhoneDesktop(page: Page) {
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  await expect(page.getByTestId("chat-popup")).toHaveCSS("pointer-events", "auto");
  await page.getByTestId("chat-phone-menu-button").click();
  await page.getByTestId("chat-phone-menu-desktop").click();
  await expect(page.getByTestId("chat-popup")).toHaveCount(0);
  await expect(page.locator("[data-desktop-icon-id]").first()).toBeVisible();
}

/** A load after the chat was closed: the home screen, no chat. */
async function showPhoneHome(page: Page) {
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  await expect(page.locator("[data-desktop-icon-id]").first()).toBeVisible();
  await expect(page.getByTestId("chat-popup")).toHaveCount(0);
}

async function gridOrigin(page: Page) {
  const box = await page.locator("[data-desktop-icon-id]").first().locator("xpath=..").boundingBox();
  if (!box) throw new Error("no icon grid");
  return box;
}

function touch(cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", point?: { x: number; y: number }) {
  return cdp.send("Input.dispatchTouchEvent", { type, touchPoints: point ? [{ x: point.x, y: point.y }] : [] });
}

/** A held finger (past the lift), then a drag in small steps, then the release. */
async function longPressDrag(page: Page, cdp: CDPSession, from: { x: number; y: number }, to: { x: number; y: number }) {
  await touch(cdp, "touchStart", from);
  await page.waitForTimeout(800);
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    await touch(cdp, "touchMove", { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps });
  }
  await touch(cdp, "touchEnd");
}

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // 390 px wide: 4 columns across the page; 844 px tall: 6 rows on a page,
  // between the 24 px top and the dots (28 px) over the dock (80 px).
  const COLS = 4;
  const ROWS = 6;
  const CELL_W = 390 / COLS;
  const PAGE_CELL_H = (844 - 24 - 28 - 80) / ROWS;
  const PAGES = { cols: COLS, rows: ROWS };

  test("a long-pressed icon goes to any cell, alone, stays there across a reload, and swaps with an icon it is dropped beside", async ({ page }, testInfo) => {
    await installClawboxMocks(page, { initialSetup: SETUP_DONE });
    await page.goto("/");
    await showPhoneDesktop(page);
    const cdp = await page.context().newCDPSession(page);

    const before = await iconCells(page, CELL_W, PAGES);
    const ids = Object.keys(before).sort((a, b) => before[a].row * COLS + before[a].col - (before[b].row * COLS + before[b].col));
    expect(ids.length).toBeGreaterThanOrEqual(3);
    const [first, second, third] = ids;
    expect(before[first]).toEqual({ row: 0, col: 0 });

    const grid = await gridOrigin(page);
    const center = (cell: { row: number; col: number }) => ({ x: grid.x + cell.col * CELL_W + CELL_W / 2, y: grid.y + cell.row * PAGE_CELL_H + PAGE_CELL_H / 2 });
    // The first page's bottom-right corner, empty (every app is a home icon
    // now, and they fill the first rows).
    const corner = { row: ROWS - 1, col: COLS - 1 };
    expect(Object.values(before).some((c) => c.row === corner.row && c.col === corner.col)).toBe(false);
    const wrapper = page.locator(`[data-desktop-icon-id="${first}"]`);

    // A finger that moves before the long press is not a drag (sideways: down,
    // it would open the system panel).
    await touch(cdp, "touchStart", center(before[first]));
    for (let i = 1; i <= 6; i++) await touch(cdp, "touchMove", { x: center(before[first]).x + i * 30, y: center(before[first]).y + i * 12 });
    await touch(cdp, "touchEnd");
    await page.waitForTimeout(600);
    expect(await iconCells(page, CELL_W, PAGES)).toEqual(before);
    await expect(page.getByTestId("desktop-context-menu")).toHaveCount(0);

    // The long press LIFTS the icon where it is (it leaves the grid and grows)…
    await touch(cdp, "touchStart", center(before[first]));
    await expect.poll(() => wrapper.evaluate((el) => (el as HTMLElement).style.position), { timeout: 3000 }).toBe("fixed");
    await expect.poll(() => wrapper.evaluate((el) => (el as HTMLElement).style.transform)).toContain("scale(");
    await page.screenshot({ path: testInfo.outputPath("phone-1-lifted.png") });
    // …and the finger drags it to the bottom-right cell.
    const to = center(corner);
    const from = center(before[first]);
    for (let i = 1; i <= 12; i++) await touch(cdp, "touchMove", { x: from.x + ((to.x - from.x) * i) / 12, y: from.y + ((to.y - from.y) * i) / 12 });
    await page.screenshot({ path: testInfo.outputPath("phone-2-dragging.png") });
    await touch(cdp, "touchEnd");

    await expect.poll(async () => (await iconCells(page, CELL_W, PAGES))[first]).toEqual(corner);
    let after = await iconCells(page, CELL_W, PAGES);
    expectNoSharedCell(after);
    // Alone: nobody moved into its old cell, and every other icon kept its own.
    for (const id of ids.slice(1)) expect(after[id]).toEqual(before[id]);
    expect(Object.values(after).filter((c) => c.row === ROWS - 1).length).toBe(1);
    await settled(page);
    await page.screenshot({ path: testInfo.outputPath("phone-3-alone-in-corner.png") });

    // Kept in this browser for the signed-in user — never in the box-wide icon_grid.
    const stored = await page.evaluate(() => localStorage.getItem("clawbox:phone-icon-cells:v1:clawbox"));
    expect(JSON.parse(stored ?? "null")).toMatchObject({ cols: COLS, rows: ROWS, cells: { [first]: corner } });
    const prefs = await page.evaluate(() => fetch("/setup-api/preferences").then((r) => r.json()));
    expect(Object.values((prefs.icon_grid ?? {}) as Cells).some((c) => c.row === corner.row && c.col === corner.col)).toBe(false);

    await page.reload();
    await showPhoneHome(page);
    await expect.poll(async () => (await iconCells(page, CELL_W, PAGES))[first]).toEqual(corner);
    after = await iconCells(page, CELL_W, PAGES);
    for (const id of ids.slice(1)) expect(after[id]).toEqual(before[id]);
    await page.screenshot({ path: testInfo.outputPath("phone-4-after-reload.png") });

    // Dropped on the edge of another icon's cell, the two swap.
    const reloadedCdp = await page.context().newCDPSession(page);
    await longPressDrag(page, reloadedCdp, center(before[second]), { x: center(before[third]).x + CELL_W * 0.42, y: center(before[third]).y });
    await expect.poll(async () => (await iconCells(page, CELL_W, PAGES))[second]).toEqual(before[third]);
    after = await iconCells(page, CELL_W, PAGES);
    expect(after[third]).toEqual(before[second]);
    expect(after[first]).toEqual(corner);
    expectNoSharedCell(after);
    await settled(page);
    await page.screenshot({ path: testInfo.outputPath("phone-5-swapped.png") });

    // Held and let go without moving: the icon's menu, as before.
    await touch(reloadedCdp, "touchStart", center(after[third]));
    await page.waitForTimeout(800);
    await touch(reloadedCdp, "touchEnd");
    await expect(page.getByTestId("desktop-context-menu")).toBeVisible();
    expect(await iconCells(page, CELL_W, PAGES)).toEqual(after);
  });
});

test.describe("on a desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("a dragged icon still reorders the icons densely", async ({ page }) => {
    await installClawboxMocks(page, { initialSetup: SETUP_DONE });
    await page.goto("/");
    await expect(page.getByTestId("desktop-root")).toBeVisible();
    const CELL_W = 100;
    await expect(page.locator("[data-desktop-icon-id]").first()).toBeVisible();

    const before = await iconCells(page, CELL_W);
    const ids = Object.keys(before).sort((a, b) => before[a].row - before[b].row);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    // One column, top to bottom, no gaps.
    expect(ids.map((id) => before[id])).toEqual(ids.map((_, i) => ({ row: i, col: 0 })));

    const grid = await gridOrigin(page);
    const center = (row: number, col: number) => ({ x: grid.x + col * CELL_W + CELL_W / 2, y: grid.y + row * CELL_H + CELL_H / 2 });
    // Drag the first icon far to the right, onto an empty cell.
    const from = center(0, 0);
    const to = center(2, 6);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 20, from.y + 10, { steps: 4 });
    await page.mouse.move(to.x, to.y, { steps: 12 });
    await page.mouse.up();

    // Not pinned to the cell it was dropped on: the order changed and the
    // icons closed ranks, still one dense column.
    await expect.poll(async () => (await iconCells(page, CELL_W))[ids[0]]).not.toEqual(before[ids[0]]);
    const after = await iconCells(page, CELL_W);
    expect(Object.values(after).every((c) => c.col === 0)).toBe(true);
    expect(Object.values(after).map((c) => c.row).sort((a, b) => a - b)).toEqual(ids.map((_, i) => i));
    expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("clawbox:phone-icon-cells")))).toEqual([]);
  });
});
