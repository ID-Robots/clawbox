import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./helpers/coverage";
import { installClawboxMocks, openChatPopup } from "./helpers/clawbox";
import { installFakeGatewaySocket } from "./helpers/fake-gateway";

/**
 * The desktop's "+" tile and the Create planner window (2026-11-01).
 *
 * The tile closes the icon grid; a press opens the planner as a desktop window
 * of its own — dragged and resized like any other — with the chat still
 * closed. The brief is one live field: a list continues on Enter, bold is bold
 * while it is typed, a pasted picture becomes a thumbnail where it was pasted,
 * and Create hands one message to the chat, which opens for it.
 */

/** The brief as a person sees it, line by line; a list's sign is drawn, so it is in it. */
const seen = (brief: Locator) => brief.locator(".cm-line").allTextContents();
/** The Markdown behind it: what the draft keeps (written 400 ms after the last key). */
const saved = (page: Page) => page.evaluate(() => (JSON.parse(localStorage.getItem("clawbox:create-planner:draft:v1") ?? "{}") as { brief?: string }).brief);

const COMPLETE_SETUP = {
  setup_complete: true,
  wifi_configured: true,
  update_completed: true,
  password_configured: true,
  ai_model_configured: true,
  telegram_configured: true,
};

test("the + tile opens the Create planner as a window, and Create hands the plan to the chat", async ({ page }) => {
  await installClawboxMocks(page, { initialSetup: COMPLETE_SETUP });
  // The Coding Agent is set up and on, so the tile opens the planner rather
  // than the app's wizard. Registered after the shared mocks, so it wins.
  await page.route("**/setup-api/coding-agent/status", (route) =>
    route.fulfill({ json: { enabled: true, setupComplete: true, maxTaskChars: 4000 } }),
  );
  let staged = 0;
  await page.route("**/setup-api/chat/attachments", (route) => {
    staged += 1;
    return route.fulfill({ json: { name: `plan-${staged}.png`, path: `/home/clawbox/.openclaw/media/chat/plan-${staged}.png` } });
  });

  await page.goto("/");
  await expect(page.getByTestId("desktop-root")).toBeVisible();

  const tile = page.getByTestId("desktop-create-app-tile");
  await expect(tile).toBeVisible();
  // Not an icon: never selected, dragged or saved.
  await expect(tile.locator("[data-desktop-icon-id]")).toHaveCount(0);
  await tile.getByRole("button").click();

  const win = page.getByTestId("chrome-window-coding-planner");
  await expect(win).toBeVisible();
  await expect(win.getByText("Create app").first()).toBeVisible();
  // The chat stays closed until the plan is handed over.
  await expect(page.getByTestId("chat-popup")).toHaveCount(0);

  // A window: the title bar drags it, the corner resizes it.
  const before = (await win.boundingBox())!;
  await page.mouse.move(before.x + 120, before.y + 18);
  await page.mouse.down();
  await page.mouse.move(before.x + 60, before.y + 48, { steps: 6 });
  await page.mouse.up();
  const moved = (await win.boundingBox())!;
  expect(Math.round(moved.x)).toBe(Math.round(before.x - 60));
  expect(Math.round(moved.y)).toBe(Math.round(before.y + 30));
  // Seven pixels in: the corner is round, and the ones outside its curve are not the window's.
  await page.mouse.move(moved.x + moved.width - 7, moved.y + moved.height - 7);
  await page.mouse.down();
  await page.mouse.move(moved.x + moved.width - 67, moved.y + moved.height - 47, { steps: 6 });
  await page.mouse.up();
  const resized = (await win.boundingBox())!;
  expect(Math.round(resized.width)).toBe(Math.round(moved.width - 60));

  await win.getByTestId("coding-agent-new-name").fill("Invoices");
  const brief = win.getByTestId("coding-agent-new-what");
  await brief.click();
  await page.keyboard.type("An invoice generator for a small shop that keeps its customers.");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("- Customers");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Invoices with PDF export");
  await expect.poll(() => seen(brief)).toEqual(["An invoice generator for a small shop that keeps its customers.", "", "•Customers", "•Invoices with PDF export"]);
  await expect.poll(() => saved(page)).toBe("An invoice generator for a small shop that keeps its customers.\n\n- Customers\n- Invoices with PDF export");

  // Paste a picture into the brief.
  await brief.evaluate((el) => {
    const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "image.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(win.getByTestId("coding-agent-planner-image")).toHaveCount(1);
  await expect(brief.getByTestId("coding-agent-planner-image")).toHaveCount(1);
  await expect(win.getByTestId("coding-agent-new-create")).toBeEnabled();

  await win.screenshot({ path: test.info().outputPath("planner.png") });

  await win.getByTestId("coding-agent-new-create").click();
  await expect(win).toHaveCount(0);
  const chat = page.getByTestId("chat-popup");
  await expect(chat).toBeVisible();
  // The one message the planner composed, in the conversation: the brief,
  // the picture's path and how the run gets it.
  await expect(chat).toContainText('Create a new ClawBox app called "Invoices"');
  await expect(chat).toContainText("Invoices with PDF export [image 1]");
  // A long message is folded in its bubble; the paths are under "Show more".
  await chat.getByText("Show more").first().click();
  await expect(chat).toContainText("[image 1] /home/clawbox/.openclaw/media/chat/plan-1.png");
});

test("the brief is one live field: styled while typed, undone, composed and pasted into, and it sends plain Markdown", async ({ page }) => {
  await installClawboxMocks(page, { initialSetup: COMPLETE_SETUP });
  await page.route("**/setup-api/coding-agent/status", (route) =>
    route.fulfill({ json: { enabled: true, setupComplete: true, maxTaskChars: 4000 } }),
  );
  await page.goto("/");
  await page.getByTestId("desktop-create-app-tile").getByRole("button").click();
  const win = page.getByTestId("chrome-window-coding-planner");
  await win.getByTestId("coding-agent-new-name").fill("Каса");
  const brief = win.getByRole("textbox", { name: "The brief" });
  await expect(brief).toContainText("Create invoices from a customer list");
  await brief.click();

  // Real keys, Cyrillic, signs that vanish as soon as they mean something.
  await page.keyboard.type("## Цел");
  await expect(brief.locator(".pl-h2")).toHaveText("Цел");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+b");
  await page.keyboard.type("бърза");
  await expect(brief.locator(".pl-strong")).toHaveText("бърза");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type(" каса");
  await expect.poll(() => seen(brief)).toEqual(["Цел", "бърза каса"]);
  await expect.poll(() => saved(page)).toBe("## Цел\n**бърза** каса");

  // Undo and redo, from the keys.
  await page.keyboard.press("Control+z");
  await expect.poll(() => seen(brief)).not.toEqual(["Цел", "бърза каса"]);
  await page.keyboard.press("Control+y");
  await expect.poll(() => seen(brief)).toEqual(["Цел", "бърза каса"]);

  // Composed input, as an input method or a phone keyboard writes it.
  const cdp = await page.context().newCDPSession(page);
  await page.keyboard.press("Enter");
  await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "にほん", selectionStart: 3, selectionEnd: 3 });
  await cdp.send("Input.insertText", { text: "日本" });
  await expect.poll(() => seen(brief)).toEqual(["Цел", "бърза каса", "日本"]);

  // Composed over a selection that starts in a bold and ends past it: nothing is left over, and it carries on in bold.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  for (let i = 0; i < 4; i += 1) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < 4; i += 1) await page.keyboard.press("Shift+ArrowRight");
  await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "日本" });
  await expect.poll(() => seen(brief)).toEqual(["Цел", "бърз日本са", "日本"]);
  await expect.poll(() => saved(page)).toBe("## Цел\n**бърз日本**са\n日本");
  await page.keyboard.press("Control+z");
  await expect.poll(() => seen(brief)).toEqual(["Цел", "бърза каса", "日本"]);
  await page.keyboard.press("Control+End");

  // A web page's HTML: its words, and nothing of its looks or its scripts.
  await page.keyboard.press("Enter");
  await brief.evaluate((el) => {
    const data = new DataTransfer();
    data.setData("text/html", `<p style="color:red" onclick="window.pwned = 1"><font face="Papyrus">Чиста</font> дума</p><img src="x" onerror="window.pwned = 1"><script>window.pwned = 1</script>`);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => seen(brief)).toEqual(["Цел", "бърза каса", "日本", "Чиста дума"]);
  expect(await page.evaluate(() => "pwned" in window)).toBe(false);
  await expect(brief.locator("font, script, [onclick]")).toHaveCount(0);

  // Closed and opened again: the same text, still finished.
  await expect.poll(() => saved(page)).toBe("## Цел\n**бърза** каса\n日本\nЧиста дума");
  await win.getByTestId("coding-agent-new-cancel").click();
  await page.getByTestId("desktop-create-app-tile").getByRole("button").click();
  await expect.poll(() => seen(brief)).toEqual(["Цел", "бърза каса", "日本", "Чиста дума"]);

  await win.getByTestId("coding-agent-new-create").click();
  // The chat draws the Markdown it was sent.
  await expect(page.getByTestId("chat-popup")).toContainText("Чиста дума");
});

// TASK-4058: it used to be centred on the whole screen, half of it under the chat.
test("the planner opens centred in the space a docked chat leaves, follows it, and stays where it was dragged", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await installFakeGatewaySocket(page);
  await installClawboxMocks(page, { initialSetup: COMPLETE_SETUP, timeoutCapMs: 300_000, kvEntries: { "clawbox-mascot-hidden": "1" }, preferences: { ui_mascot_hidden: 1 } });
  await page.route("**/setup-api/coding-agent/status", (route) =>
    route.fulfill({ json: { enabled: true, setupComplete: true, maxTaskChars: 4000 } }),
  );
  await page.goto("/");
  await openChatPopup(page);
  await page.getByTitle("Dock to right").click();
  await expect(page.getByTitle("Undock panel")).toBeVisible();
  const chat = page.getByTestId("chat-popup");
  await page.getByTestId("desktop-create-app-tile").getByRole("button").click();
  const win = page.getByTestId("chrome-window-coding-planner");
  await expect(win).toBeVisible();

  /** How far the window's middle is from the middle of the desktop beside the chat. */
  const offCentre = async () => {
    const w = (await win.boundingBox())!, c = (await chat.boundingBox())!;
    const free = c.x > 100 ? [0, c.x] : [c.x + c.width, 1600];
    return Math.abs(Math.round(w.x + w.width / 2 - (free[0] + free[1]) / 2));
  };
  await expect.poll(offCentre).toBeLessThanOrEqual(2);
  await page.getByTitle("Undock panel").click();
  await page.getByTitle("Dock to left").click();
  await expect.poll(async () => (await chat.boundingBox())!.x).toBeLessThan(100);
  await expect.poll(offCentre).toBeLessThanOrEqual(2);

  const bar = (await win.boundingBox())!;
  await page.mouse.move(bar.x + 120, bar.y + 18);
  await page.mouse.down();
  await page.mouse.move(bar.x + 160, bar.y + 58, { steps: 6 });
  await page.mouse.up();
  const moved = (await win.boundingBox())!;
  expect(Math.round(moved.x)).toBe(Math.round(bar.x + 40));
  await page.getByTitle("Undock panel").click();
  await page.getByTitle("Dock to right").click();
  await expect.poll(async () => (await chat.boundingBox())!.x).toBeGreaterThan(100);
  expect((await win.boundingBox())!.x).toBe(moved.x);
});
