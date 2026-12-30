import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./helpers/coverage";
import { installClawboxMocks } from "./helpers/clawbox";
import { installFakeGatewaySocket } from "./helpers/fake-gateway";

/**
 * The phone held upright (TASK-3386): the home screen is EVERY app, on pages
 * that fill the screen — a swipe (finger or mouse) turns them with a snap, dots
 * above the bar say where you are — and there is no launcher. Closing the chat
 * is remembered: the next load lands on the home screen. The chat composer's
 * microphone and Send are calm. The desktop and a phone on its side keep the
 * launcher and the grid as before.
 */

const W = 390;
const H = 844;
// 844 px tall: 6 rows on a page between the 24 px top and the dots (28 px)
// over the dock (80 px); 4 columns across the page.
const COLS = 4;
const ROWS = 6;
const CELL_W = W / COLS;
const CELL_H = (H - 24 - 28 - 80) / ROWS;
const CELLS_KEY = "clawbox:phone-icon-cells:v1:clawbox";

const SETUP = {
  timeoutCapMs: 300_000,
  // A linked box: the microphone is offered only where there is a ClawBox AI
  // credential to transcribe with.
  chatFacts: { hasClawaiToken: true },
  initialSetup: {
    setup_complete: true,
    wifi_configured: true,
    update_completed: true,
    password_configured: true,
    ai_model_configured: true,
    telegram_configured: true,
  },
  // Not a fresh install: the one-time greeting is not what opens the chat.
  preferences: { desktop_apps: ["settings", "files", "store"], wp_id: "clawbox" },
};

const DOCK = ["clawbox", "browser", "files", "settings"];

type Point = { x: number; y: number };

const chatOpen = (page: Page) => expect(page.getByTestId("chat-popup")).toHaveCSS("pointer-events", "auto");
const surfaceScroll = (page: Page) => page.getByTestId("desktop-surface").evaluate((el) => el.scrollLeft);
const dots = (page: Page) => page.getByTestId("phone-page-dot");

function touch(cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", p?: Point) {
  return cdp.send("Input.dispatchTouchEvent", { type, touchPoints: p ? [{ x: Math.round(p.x), y: Math.round(p.y), id: 1 }] : [] });
}

/** One finger from `from` to `to` in `steps` moves `stepMs` apart, then lifted. */
async function swipe(page: Page, cdp: CDPSession, from: Point, to: Point, steps: number, stepMs: number) {
  await touch(cdp, "touchStart", from);
  for (let i = 1; i <= steps; i++) {
    await page.waitForTimeout(stepMs);
    await touch(cdp, "touchMove", { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps });
  }
  await touch(cdp, "touchEnd");
}

/** Out of the chat the first load lands in, through its menu. */
async function leaveChat(page: Page) {
  await chatOpen(page);
  await page.getByTestId("chat-phone-menu-button").click();
  await page.getByTestId("chat-phone-menu-desktop").click();
  await expect(page.getByTestId("chat-popup")).toHaveCount(0);
}

test.describe("on a phone held upright", () => {
  test.use({ viewport: { width: W, height: H }, hasTouch: true, isMobile: true });

  test("every app on pages: swipe, snap and dots, no launcher, and the home screen on the load after closing the chat", async ({ page }, testInfo) => {
    // The Terminal kept alone on the second page (TASK-3302's free cells, per page).
    await page.addInitScript((key) => {
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ cols: 4, rows: 6, cells: { "desktop-terminal": { row: 6, col: 0 } } }));
    }, CELLS_KEY);
    await installFakeGatewaySocket(page);
    await installClawboxMocks(page, SETUP);
    await page.goto("/");
    // The first load still lands in the chat.
    await leaveChat(page);

    // Every app is a home icon — also the built-ins the desktop does not show.
    for (const id of ["desktop-store", "desktop-terminal", "desktop-system_update", "desktop-vnc"]) {
      await expect(page.locator(`[data-desktop-icon-id="${id}"]`), id).toHaveCount(1);
    }
    // Four of them in the dock instead (TASK-3946), with the voice message
    // button beside the chat's own (TASK-3967): five across the page.
    const dockLefts = () => page.locator("[data-dock-app]").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().left)));
    await expect.poll(() => page.locator("[data-dock-app]").evaluateAll((els) => els.map((el) => el.getAttribute("data-dock-app")))).toEqual(DOCK);
    for (const id of DOCK) await expect(page.locator(`[data-desktop-icon-id="desktop-${id}"]`), id).toHaveCount(0);
    const docked = await dockLefts();
    const DOCK_W = (CELL_W * 4) / 5;
    const dockLeft = (cell: number) => Math.round(cell * DOCK_W + (DOCK_W - 56) / 2);
    expect(docked).toEqual([0, 2, 3, 4].map(dockLeft));
    expect(Math.round((await page.getByTestId("phone-dock").getByTestId("shelf-voice-button").boundingBox())!.x)).toBe(dockLeft(1));
    // No bar, and no launcher: no button, no drawer with its search.
    await expect(page.getByTestId("shelf-tray")).toHaveCount(0);
    await expect(page.getByTestId("shelf-launcher-button")).toHaveCount(0);
    await expect(page.getByPlaceholder("Search apps and files...")).toHaveCount(0);

    // Two pages; the dots stand above the dock, the first one current.
    await expect(dots(page)).toHaveCount(2);
    await expect(dots(page).nth(0)).toHaveAttribute("aria-current", "true");
    const dotsBox = (await page.getByTestId("phone-page-dots").boundingBox())!;
    const barBox = (await page.locator("[data-mascot-ground]").boundingBox())!;
    expect(dotsBox.y + dotsBox.height).toBeLessThanOrEqual(barBox.y + 0.5);
    expect(dotsBox.y + dotsBox.height).toBeGreaterThan(barBox.y - 2);
    // The grid fills the screen: the first icon in the first cell, the
    // fourth at the right edge's cell.
    const first = (await page.locator('[data-desktop-icon-id="desktop-store"]').boundingBox())!;
    expect(first.x).toBeCloseTo(0, 0);
    expect(first.width).toBeCloseTo(CELL_W, 0);
    expect(first.height).toBeCloseTo(CELL_H, 0);
    const terminal = page.locator('[data-desktop-icon-id="desktop-terminal"]');
    expect((await terminal.boundingBox())!.x).toBeGreaterThanOrEqual(W - 0.5);
    await page.screenshot({ path: testInfo.outputPath("1-home-page-1.png") });

    // A finger flick to the left — starting on an icon — turns to the second
    // page, where the Terminal stands alone. The pages follow the finger, then glide
    // the rest of the way: every frame's place is kept to see both.
    await page.evaluate(() => {
      const w = window as unknown as { __pagerFrames: number[] };
      w.__pagerFrames = [];
      const el = document.querySelector('[data-testid="desktop-surface"]')!;
      const tick = () => {
        w.__pagerFrames.push(el.scrollLeft);
        if (w.__pagerFrames.length < 240) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const cdp = await page.context().newCDPSession(page);
    await swipe(page, cdp, { x: 300, y: 500 }, { x: 80, y: 510 }, 8, 12);
    await expect(dots(page).nth(1)).toHaveAttribute("aria-current", "true");
    await expect.poll(() => surfaceScroll(page)).toBe(W);
    const frames = await page.evaluate(() => (window as unknown as { __pagerFrames: number[] }).__pagerFrames);
    const fingerEnd = 300 - 80;
    // Under the finger…
    expect(frames.some((x) => x > 100 && x <= fingerEnd + 1)).toBe(true);
    // …then the snap, eased over frames rather than a jump.
    expect(frames.filter((x) => x > fingerEnd + 1 && x < W - 1).length).toBeGreaterThanOrEqual(2);
    await expect.poll(async () => (await terminal.boundingBox())!.x).toBeCloseTo(0, 0);
    // The dock stays put while the pages turn.
    expect(await dockLefts()).toEqual(docked);
    // A swipe opens nothing.
    await expect(page.getByTestId("mobile-app-window")).toHaveCount(0);
    await page.waitForTimeout(400);
    await page.screenshot({ path: testInfo.outputPath("2-home-page-2.png") });

    // A short, slow drag snaps back to the page it started on.
    await swipe(page, cdp, { x: 100, y: 700 }, { x: 160, y: 700 }, 12, 50);
    await expect.poll(() => surfaceScroll(page)).toBe(W);
    await expect(dots(page).nth(1)).toHaveAttribute("aria-current", "true");

    // A mouse drags the pages too: back to the first.
    await page.mouse.move(60, 700);
    await page.mouse.down();
    await page.mouse.move(330, 700, { steps: 10 });
    await page.mouse.up();
    await expect(dots(page).nth(0)).toHaveAttribute("aria-current", "true");
    await expect.poll(() => surfaceScroll(page)).toBe(0);
    await expect(page.getByTestId("mobile-app-window")).toHaveCount(0);

    // Past the first page the pages only give a little, and come back.
    await swipe(page, cdp, { x: 60, y: 700 }, { x: 260, y: 700 }, 10, 30);
    await expect.poll(() => surfaceScroll(page)).toBe(0);
    await expect(dots(page).nth(0)).toHaveAttribute("aria-current", "true");
    await expect.poll(() => page.getByTestId("phone-home-pages").evaluate((el) => (el as HTMLElement).style.transform)).toBe("");

    // A dot turns to its page.
    await dots(page).nth(1).click();
    await expect.poll(() => surfaceScroll(page)).toBe(W);

    // The chat was closed: the next load is the home screen, not the chat.
    await page.reload();
    await expect(page.locator("[data-desktop-icon-id]").first()).toBeVisible();
    await expect(page.getByTestId("phone-dock")).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(page.getByTestId("chat-popup")).toHaveCount(0);
    await expect(dots(page)).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath("3-reload-home.png") });

    // On its side the page still lands in the chat — and that does not undo
    // the choice made upright.
    await page.setViewportSize({ width: 740, height: 360 });
    await page.reload();
    await chatOpen(page);
    await page.setViewportSize({ width: W, height: H });
    await page.reload();
    await expect(page.locator("[data-desktop-icon-id]").first()).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(page.getByTestId("chat-popup")).toHaveCount(0);

    // Opened again, the chat is where the next load lands.
    await page.getByTestId("phone-dock-clawbox").click();
    await chatOpen(page);
    await page.reload();
    await chatOpen(page);
  });

  test("a lifted icon held at the screen's side turns the page and stays on the page it is dropped on", async ({ page }, testInfo) => {
    await installFakeGatewaySocket(page);
    await installClawboxMocks(page, SETUP);
    await page.goto("/");
    await leaveChat(page);
    // Every app fits the first page: one page, no dots.
    await expect(page.locator('[data-desktop-icon-id="desktop-store"]')).toBeVisible();
    await expect(page.getByTestId("phone-page-dots")).toHaveCount(0);

    const cdp = await page.context().newCDPSession(page);
    const from = { x: CELL_W / 2, y: 24 + CELL_H / 2 };
    const wrapper = page.locator('[data-desktop-icon-id="desktop-store"]');
    await touch(cdp, "touchStart", from);
    await expect.poll(() => wrapper.evaluate((el) => (el as HTMLElement).style.position), { timeout: 3000 }).toBe("fixed");
    // Carried to the right side and held there: a new, empty page turns in.
    const edge = { x: W - 6, y: 400 };
    for (let i = 1; i <= 10; i++) await touch(cdp, "touchMove", { x: from.x + ((edge.x - from.x) * i) / 10, y: from.y + ((edge.y - from.y) * i) / 10 });
    await expect.poll(() => surfaceScroll(page), { timeout: 5000 }).toBe(W);
    await expect(dots(page)).toHaveCount(2);
    await page.waitForTimeout(400);
    await page.screenshot({ path: testInfo.outputPath("4-icon-carried-to-page-2.png") });
    // Dropped in the second page's third column, third row.
    const to = { x: 2 * CELL_W + CELL_W / 2, y: 24 + 2 * CELL_H + CELL_H / 2 };
    for (let i = 1; i <= 8; i++) await touch(cdp, "touchMove", { x: edge.x + ((to.x - edge.x) * i) / 8, y: edge.y + ((to.y - edge.y) * i) / 8 });
    await touch(cdp, "touchEnd");

    await expect.poll(() => wrapper.evaluate((el) => [(el as HTMLElement).style.left, (el as HTMLElement).style.top].join(" "))).toBe("150% 33.333%");
    const stored = await page.evaluate((key) => localStorage.getItem(key), CELLS_KEY);
    expect(JSON.parse(stored ?? "null")).toMatchObject({ cols: COLS, rows: ROWS, cells: { "desktop-store": { row: ROWS + 2, col: 2 } } });
    await expect(dots(page).nth(1)).toHaveAttribute("aria-current", "true");
    await page.waitForTimeout(400);
    await page.screenshot({ path: testInfo.outputPath("5-icon-dropped-on-page-2.png") });

    // After a long press, a swipe that starts on empty space still turns the page.
    await swipe(page, cdp, { x: 100, y: 700 }, { x: 330, y: 700 }, 8, 12);
    await expect(dots(page).nth(0)).toHaveAttribute("aria-current", "true");
    await expect.poll(() => surfaceScroll(page)).toBe(0);
  });

  test("a swipe down opens the system panel with what the bar held; a sideways one, one on a held icon and one on the dock do not", async ({ page }, testInfo) => {
    await installFakeGatewaySocket(page);
    await installClawboxMocks(page, SETUP);
    await page.goto("/");
    await leaveChat(page);
    await expect(page.getByTestId("phone-dock")).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const panel = page.getByRole("dialog", { name: "System panel" });

    await swipe(page, cdp, { x: 200, y: 300 }, { x: 60, y: 360 }, 8, 12);
    await swipe(page, cdp, { x: 200, y: H - 45 }, { x: 200, y: H - 8 }, 6, 12);
    await touch(cdp, "touchStart", { x: CELL_W / 2, y: 24 + CELL_H / 2 });
    await expect.poll(() => page.locator('[data-desktop-icon-id="desktop-store"]').evaluate((el) => (el as HTMLElement).style.position), { timeout: 3000 }).toBe("fixed");
    for (let y = 150; y <= 500; y += 50) await touch(cdp, "touchMove", { x: CELL_W / 2, y });
    await touch(cdp, "touchEnd");
    await page.waitForTimeout(300);
    await expect(panel).toHaveCount(0);

    // Started on an icon, which does not open.
    await swipe(page, cdp, { x: 300, y: 90 }, { x: 310, y: 330 }, 8, 12);
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("mobile-app-window")).toHaveCount(0);
    for (const id of ["tray-session-user", "tray-clawkeep", "tray-fullscreen", "tray-screenshot"]) await expect(panel.getByTestId(id), id).toBeVisible();
    for (const name of [/Restart$/, /Shut Down$/, /Lock$/]) await expect(panel.getByRole("button", { name })).toBeVisible();
    const box = (await page.getByTestId("system-tray").boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(W);
    expect(box.y).toBeLessThan(24);
    await page.screenshot({ path: testInfo.outputPath("9-system-panel.png") });
    await panel.getByRole("button", { name: "Close" }).click();
    await expect(panel).toHaveCount(0);

    // The tap that follows at once is a tap: Chrome's fling after a fast swipe
    // used to take it. Beside the panel it closes it.
    await swipe(page, cdp, { x: 200, y: 200 }, { x: 200, y: 460 }, 8, 12);
    await expect(panel).toBeVisible();
    await touch(cdp, "touchStart", { x: 200, y: H - 200 });
    await touch(cdp, "touchEnd");
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId("mobile-app-window")).toHaveCount(0);
  });

  test("the composer's microphone wears the accent and Send takes it only with text, in 44px targets", async ({ page }, testInfo) => {
    await installFakeGatewaySocket(page);
    await installClawboxMocks(page, SETUP);
    await page.goto("/");
    await chatOpen(page);
    await expect(page.getByText("Hello from the fake gateway")).toBeVisible();
    await page.waitForTimeout(500);

    const primary = page.getByTestId("chat-composer-primary");
    const mic = primary.getByTestId("voice-record");
    const send = primary.getByTestId("chat-send");
    await expect(mic).toBeEnabled();
    const sendBox = (await send.boundingBox())!;
    expect(sendBox.width).toBe(44);
    expect(sendBox.height).toBe(44);
    // The microphone is the row's one filled control, and says what it is
    // (TASK-3967): as high as Send, and wider by its word.
    await expect(mic.getByText("Voice", { exact: true })).toBeVisible();
    const micBox = (await mic.boundingBox())!;
    expect(micBox.width).toBeGreaterThan(70);
    expect(micBox.height).toBe(44);
    await expect(mic).toHaveCSS("background-color", "rgb(249, 115, 22)");
    // Send draws a 36px disc in its 44px target, and no accent while empty.
    const accent = "rgb(249, 115, 22)";
    await expect(send).toHaveCSS("background-clip", "content-box");
    await expect(send).toHaveCSS("padding-left", "4px");
    await expect(send).toHaveCSS("border-top-left-radius", "9999px");
    await expect(send).not.toHaveCSS("background-color", accent);
    await page.screenshot({ path: testInfo.outputPath("6-composer-empty.png") });

    await primary.locator("textarea").fill("Make the buttons calmer");
    await expect(send).toHaveCSS("background-color", accent);
    await expect(mic).toHaveCSS("background-image", "none");
    await page.screenshot({ path: testInfo.outputPath("7-composer-with-text.png") });
  });
});

test.describe("on its side and on the desktop", () => {
  test("a phone on its side keeps the launcher and the scrolling grid", async ({ page }) => {
    await page.setViewportSize({ width: 740, height: 360 });
    await installClawboxMocks(page, SETUP);
    await page.goto("/");
    // On its side the page lands in the chat as before, with the app strip under
    // it; Home brings back the bar, which keeps its launcher.
    await chatOpen(page);
    await page.getByTestId("shelf-home-handle").click();
    await expect(page.getByTestId("shelf-launcher-button")).toHaveCount(1);
    await expect(page.getByTestId("phone-home-pages")).toHaveCount(0);
    await expect(page.getByTestId("phone-page-dots")).toHaveCount(0);
    await expect(page.locator('[data-desktop-icon-id="desktop-terminal"]')).toHaveCount(0);
  });

  test("the desktop keeps its launcher, its own icons and no pages", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installClawboxMocks(page, SETUP);
    await page.goto("/");
    await expect(page.locator('[data-desktop-icon-id="desktop-settings"]')).toBeVisible();
    // The desktop's own icons only: not every app, as the phone's pages.
    for (const id of ["desktop-terminal", "desktop-system_update", "desktop-vnc"]) {
      await expect(page.locator(`[data-desktop-icon-id="${id}"]`), id).toHaveCount(0);
    }
    await expect(page.getByTestId("phone-home-pages")).toHaveCount(0);
    await expect(page.getByTestId("phone-page-dots")).toHaveCount(0);
    await expect(page.getByTestId("chat-popup")).toHaveCount(0);
    await page.getByTestId("shelf-launcher-button").click();
    await expect(page.getByPlaceholder("Search apps and files...")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("8-desktop-launcher.png") });
  });
});
