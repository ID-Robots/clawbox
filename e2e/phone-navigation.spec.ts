import type { Page } from "@playwright/test";
import { expect, test } from "./helpers/coverage";
import { createDesktopStateMock, installClawboxMocks } from "./helpers/clawbox";

/**
 * The phone layout's navigation (TASK-3302), driven with real touches through
 * Chrome's DevTools protocol (`Input.dispatchTouchEvent`), which the page sees
 * as touch Pointer Events:
 *
 * 1. an app fills the screen — no header line, only the bar's handle strip;
 * 2. a drag in from the left or right edge is Back (over the full-screen chat
 *    too), cancels below its threshold, and with nothing open the edges take
 *    no touch;
 * 3. Recents: a card per open window, newest first, opened by the recents
 *    button or a swipe up that pauses; tap switches, swipe up closes, Back
 *    leaves it, and the app on screen is never remounted;
 * 4. a swipe up from the handle (or a tap on it) is Home: every window
 *    minimized, still in Recents, and the home bar back with the launcher,
 *    the chat crab and power.
 *
 * Screenshots go to the test's output folder, for a human to look at.
 */

const W = 390;
const H = 844;
test.use({ viewport: { width: W, height: H }, hasTouch: true, isMobile: true });

const SETUP_DONE = {
  setup_complete: true,
  wifi_configured: true,
  update_completed: true,
  password_configured: true,
  ai_model_configured: true,
  telegram_configured: true,
};

type SavedWindow = { id: string; appId: string; minimized: boolean };

/** The phone desktop with these windows restored, oldest first; it lands in the chat. */
async function openPhone(page: Page, windows: SavedWindow[]) {
  const desktopState = createDesktopStateMock();
  desktopState.state = { v: 1, savedAt: 1_700_000_000_000, viewport: { width: W, height: H }, windows, focusedId: null };
  await installClawboxMocks(page, {
    initialSetup: SETUP_DONE,
    preferences: { ui_mascot_hidden: 1 },
    desktopState,
    chatFacts: { onboardingArmed: false },
    timeoutCapMs: 300_000,
  });
  await page.goto("/");
  await expect(page.getByTestId("chat-popup")).toBeVisible();
}

type Point = { x: number; y: number };

/** One finger from `from` to `to` in `steps` moves, optionally held still before it lifts. */
async function touchDrag(
  page: Page,
  from: Point,
  to: Point,
  opts: { steps?: number; stepMs?: number; holdMs?: number; beforeLift?: () => Promise<void> } = {},
) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", p?: Point) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: p ? [{ x: Math.round(p.x), y: Math.round(p.y), id: 1 }] : [] });
  const steps = opts.steps ?? 10;
  await send("touchStart", from);
  for (let i = 1; i <= steps; i++) {
    await page.waitForTimeout(opts.stepMs ?? 16);
    await send("touchMove", { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps });
  }
  if (opts.holdMs) await page.waitForTimeout(opts.holdMs);
  if (opts.beforeLift) await opts.beforeLift();
  await send("touchEnd");
  await cdp.detach();
}

/** A full Back swipe in from the left edge, half-way down the screen. */
const edgeBack = (page: Page, opts: { beforeLift?: () => Promise<void> } = {}) =>
  touchDrag(page, { x: 3, y: 400 }, { x: 180, y: 410 }, opts);

const appWindow = (page: Page) => page.getByTestId("mobile-app-window");
const bar = (page: Page) => page.locator("[data-mascot-ground]");
const handleCentre = { x: W / 2, y: H - 10 };

test("an app fills the screen with no header, over a bar collapsed to its handle", async ({ page }, testInfo) => {
  await openPhone(page, [{ id: "files-1700000000001", appId: "files", minimized: false }]);
  // The chat first, which an edge swipe closes like any other level.
  await edgeBack(page);
  await expect(page.getByTestId("chat-popup")).toHaveCount(0);

  const win = appWindow(page);
  await expect(win).toBeVisible();
  await expect(win.getByTestId("files-app")).toBeVisible();
  await expect(page.getByTestId("mobile-window-back")).toHaveCount(0);
  // The whole viewport; the app's content starts at the top and ends on the handle strip.
  await expect.poll(async () => Math.round((await win.boundingBox())?.y ?? -1)).toBe(0);
  const winBox = (await win.boundingBox())!;
  expect(Math.round(winBox.height)).toBe(H);
  const content = (await win.locator(":scope > div").first().boundingBox())!;
  expect(Math.round(content.y)).toBe(0);
  expect(Math.round(content.y + content.height)).toBe(H - 20);
  const files = (await win.getByTestId("files-app").boundingBox())!;
  expect(Math.round(files.y)).toBe(0);

  const barBox = (await bar(page).boundingBox())!;
  expect(Math.round(barBox.height)).toBe(20);
  await expect(page.getByTestId("shelf-phone-nav")).toHaveAttribute("data-compact", "true");
  await expect(page.getByTestId("shelf-launcher-button")).toHaveCount(0);
  // Every gesture has a named button in the strip.
  await expect(page.getByTestId("shelf-home-handle")).toHaveAttribute("aria-label", "Home");
  await expect(page.getByTestId("shelf-recents-button")).toHaveAttribute("aria-label", "Recent apps");
  await expect(page.getByTestId("shelf-back-button")).toHaveAttribute("aria-label", "Back");
  for (const id of ["shelf-home-handle", "shelf-recents-button", "shelf-back-button"]) await expect(page.getByTestId(id)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("phone-1-app-full-screen.png") });
});

test("an edge swipe is Back — from either edge, over the chat too — cancels below the threshold, and leaves the edges alone with nothing open", async ({ page }, testInfo) => {
  await openPhone(page, [
    { id: "settings-1700000000001", appId: "settings", minimized: false },
    { id: "files-1700000000002", appId: "files", minimized: false },
  ]);

  // Over the full-screen chat: the indicator follows the finger, armed past the threshold.
  await edgeBack(page, {
    beforeLift: async () => {
      const indicator = page.getByTestId("phone-back-indicator");
      await expect(indicator).toBeVisible();
      await expect(indicator).toHaveAttribute("data-armed", "true");
      const box = (await indicator.boundingBox())!;
      expect(Math.abs(box.y + box.height / 2 - 410)).toBeLessThanOrEqual(2);
      await page.screenshot({ path: testInfo.outputPath("phone-2-back-over-chat.png") });
    },
  });
  await expect(page.getByTestId("chat-popup")).toHaveCount(0);
  await expect(page.getByTestId("phone-back-indicator")).toHaveCount(0);
  await expect(appWindow(page).getByTestId("files-app")).toBeVisible();

  // A short, slow pull from the right edge and back: nothing closes.
  await touchDrag(page, { x: W - 3, y: 300 }, { x: W - 40, y: 300 }, { steps: 6, stepMs: 60, beforeLift: async () => {
    await expect(page.getByTestId("phone-back-indicator")).toBeVisible();
    await expect(page.getByTestId("phone-back-indicator")).not.toHaveAttribute("data-armed", "true");
  } });
  await expect(page.getByTestId("phone-back-indicator")).toHaveCount(0);
  await expect(appWindow(page).getByTestId("files-app")).toBeVisible();

  // The full swipe from the right edge closes Files; Settings is next.
  await touchDrag(page, { x: W - 3, y: 300 }, { x: W - 200, y: 300 });
  await expect(page.getByTestId("files-app")).toHaveCount(0);
  await expect(appWindow(page)).toBeVisible();
  // And from the left: Settings closes, and the desktop is on screen.
  await edgeBack(page);
  await expect(appWindow(page)).toHaveCount(0);

  // Nothing open: no edge strips, and a touch at the edge reaches the desktop.
  await expect(page.getByTestId("phone-back-edge-left")).toHaveCount(0);
  await expect(page.getByTestId("phone-back-edge-right")).toHaveCount(0);
  const atEdge = await page.evaluate(() => document.elementFromPoint(3, 400)?.closest("[data-testid^='phone-back']") ?? null);
  expect(atEdge).toBeNull();
  await edgeBack(page);
  await expect(appWindow(page)).toHaveCount(0);
  await expect(page.getByTestId("shelf-home-handle")).toBeVisible();
});

test("Recents: cards newest first, opened by the button or a held swipe, tap to switch, swipe up to close, one Back level, and no remount", async ({ page }, testInfo) => {
  await openPhone(page, [
    // Restored minimized: never on screen on this page, so its card is the icon and name.
    { id: "store-1700000000001", appId: "store", minimized: true },
    { id: "settings-1700000000002", appId: "settings", minimized: false },
    { id: "files-1700000000003", appId: "files", minimized: false },
  ]);
  await edgeBack(page);
  await expect(page.getByTestId("chat-popup")).toHaveCount(0);
  await expect(appWindow(page).getByTestId("files-app")).toBeVisible();
  // The window element on screen, to prove it is the same one afterwards.
  await page.evaluate(() => { (window as unknown as { __onScreen: Element | null }).__onScreen = document.querySelector("[data-testid='mobile-app-window']"); });
  const sameWindow = () => page.evaluate(() => document.querySelector("[data-testid='mobile-app-window']") === (window as unknown as { __onScreen: Element | null }).__onScreen);

  // The button.
  await page.getByTestId("shelf-recents-button").tap();
  const overview = page.getByRole("dialog", { name: "Recent apps" });
  await expect(overview).toBeVisible();
  const cards = overview.getByTestId("phone-recents-card");
  await expect(cards).toHaveCount(3);
  await expect.poll(() => cards.evaluateAll((els) => els.map((el) => el.getAttribute("data-window-id")))).toEqual([
    "files-1700000000003", "settings-1700000000002", "store-1700000000001",
  ]);
  await expect(cards.nth(0)).toContainText("Files");
  // The window on screen, as a live copy of it; the store never shown: icon and name.
  await expect(cards.nth(0).locator(".mobile-app-window[inert]")).toHaveCount(1);
  await expect(cards.nth(0).getByTestId("phone-recents-placeholder")).toHaveCount(0);
  await expect(cards.nth(2).getByTestId("phone-recents-placeholder")).toBeVisible();
  // The copy answers for nothing: one mobile-app-window, one files-app.
  await expect(appWindow(page)).toHaveCount(1);
  await expect(page.getByTestId("files-app")).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("phone-3-recents.png") });

  // One Back level: Back leaves the overview, and the app is the same element.
  await edgeBack(page);
  await expect(overview).toHaveCount(0);
  await expect(appWindow(page).getByTestId("files-app")).toBeVisible();
  expect(await sameWindow()).toBe(true);

  // A swipe up from the handle that pauses opens it while the finger is down.
  await touchDrag(page, handleCentre, { x: W / 2, y: H - 110 }, {
    holdMs: 700,
    beforeLift: async () => { await expect(overview).toBeVisible(); },
  });
  await expect(overview).toBeVisible();
  expect(await sameWindow()).toBe(true);

  // Swipe the Settings card up: closed.
  await cards.nth(1).scrollIntoViewIfNeeded();
  const settingsCard = (await cards.nth(1).boundingBox())!;
  const from = { x: settingsCard.x + settingsCard.width / 2, y: settingsCard.y + settingsCard.height * 0.7 };
  await touchDrag(page, from, { x: from.x, y: from.y - 320 }, { steps: 8, stepMs: 12 });
  await expect(cards).toHaveCount(2);
  await expect.poll(() => cards.evaluateAll((els) => els.map((el) => el.getAttribute("data-window-id")))).toEqual([
    "files-1700000000003", "store-1700000000001",
  ]);

  // Tap the Store card: it is restored, in front, and the overview is gone.
  await cards.nth(1).getByTestId("phone-recents-switch").tap();
  await expect(overview).toHaveCount(0);
  await expect(appWindow(page)).toBeVisible();
  // Files stays mounted off screen, hidden, with whatever is in it (TASK-3385).
  await expect(page.getByTestId("files-app")).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath("phone-4-switched-to-store.png") });

  // Close both from the overview: its empty state.
  await page.getByTestId("shelf-recents-button").tap();
  for (const left of [1, 0]) {
    await overview.getByTestId("phone-recents-close").first().tap();
    await expect(cards).toHaveCount(left);
  }
  await expect(overview.getByTestId("phone-recents-empty")).toBeVisible();
  await expect(overview.getByTestId("phone-recents-empty")).toHaveText("No recent apps");
  await page.screenshot({ path: testInfo.outputPath("phone-5-recents-empty.png") });
  await edgeBack(page);
  await expect(overview).toHaveCount(0);
  await expect(appWindow(page)).toHaveCount(0);
});

test("a swipe up from the handle is Home: every window minimized and kept in Recents, over the dock", async ({ page }, testInfo) => {
  await openPhone(page, [
    { id: "settings-1700000000001", appId: "settings", minimized: false },
    { id: "files-1700000000002", appId: "files", minimized: false },
  ]);
  await edgeBack(page);
  await expect(appWindow(page).getByTestId("files-app")).toBeVisible();

  await touchDrag(page, handleCentre, { x: W / 2, y: H - 140 }, { steps: 6, stepMs: 12 });
  await expect(appWindow(page)).toHaveCount(0);
  // Upright the home screen has the dock (TASK-3946), and none of the bar's
  // buttons: they are in the system panel.
  await expect.poll(async () => Math.round((await bar(page).boundingBox())?.height ?? 0)).toBe(80);
  for (const id of ["clawbox", "browser", "files", "settings"]) await expect(page.getByTestId(`phone-dock-${id}`)).toBeVisible();
  for (const id of ["shelf-chat-button", "shelf-power-button", "shelf-home-handle"]) await expect(page.getByTestId(id)).toHaveCount(0);
  await expect(page.getByTestId("shelf-launcher-button")).toHaveCount(0);
  await expect(page.getByTestId("shelf-mobile-apps")).toHaveCount(0);
  await expect(page.getByTestId("phone-back-edge-left")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("phone-6-home.png") });

  // Both windows are still open, in Recents: a swipe up from the dock, from
  // one of its icons too, held.
  const files = (await page.getByTestId("phone-dock-files").boundingBox())!;
  const onFiles = { x: files.x + files.width / 2, y: files.y + files.height / 2 };
  await touchDrag(page, onFiles, { x: onFiles.x, y: onFiles.y - 110 }, { holdMs: 700 });
  const cards = page.getByTestId("phone-recents-card");
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText("Files");
  // The window that left the screen keeps its picture.
  await expect(cards.nth(0).locator(".mobile-app-window[inert]")).toHaveCount(1);
  await cards.nth(0).getByTestId("phone-recents-switch").tap();
  await expect(appWindow(page).getByTestId("files-app")).toBeVisible();

  // A tap on the handle is Home too.
  await page.getByTestId("shelf-home-handle").tap();
  await expect(appWindow(page)).toHaveCount(0);
  await expect(page.getByTestId("phone-dock")).toBeVisible();
});
