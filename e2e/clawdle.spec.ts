import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./helpers/coverage";
import { installClawboxMocks, installClawdleMock, openChatPopup, type ClawdleMock } from "./helpers/clawbox";
import { installFakeGatewaySocket } from "./helpers/fake-gateway";

/**
 * Clawdle, the shared canvas (TASK-2881): the three done-when flows, against
 * the mocked /setup-api (installClawdleMock: the real document model and the
 * real server PNG behind a stateful stand-in for the routes and the stream).
 *
 *   (a) the owner opens Clawdle, draws, and asks about it in the chat: the
 *       turn carries the canvas's picture;
 *   (b) the agent opens Clawdle through the owner-notice ring and draws a
 *       diagram that arrives op by op on the stream, then shows the canvas as
 *       a live chat card that pops out to the window;
 *   (c) the owner sketches a UI element and hands it to Create, whose planner
 *       holds it as [image 1].
 *
 * Screenshots go to the test's output folder, for a human to look at.
 */

const STAGING = "/home/clawbox/.openclaw/media/chat-attachments";

const READY = {
  timeoutCapMs: 300_000,
  initialSetup: {
    setup_complete: true,
    wifi_configured: true,
    update_completed: true,
    password_configured: true,
    ai_model_configured: true,
    telegram_configured: true,
  },
  kvEntries: { "clawbox-mascot-hidden": "1" },
  // Clawdle's icon on the desktop, beside the mock's usual three.
  preferences: { ui_mascot_hidden: 1, desktop_apps: ["settings", "files", "store", "clawdle"] },
};

interface Upload {
  filename: string;
  /** The file's bytes, out of the multipart body. */
  file: Buffer;
  path: string;
}

/**
 * The chat's staging route: every upload kept and answered with a staged
 * path, and the chat's media route serving it back for the sent bubble.
 */
async function stageUploads(page: Page): Promise<Upload[]> {
  const uploads: Upload[] = [];
  await page.route("**/setup-api/chat/attachments", async (route) => {
    const body = route.request().postDataBuffer() ?? Buffer.alloc(0);
    const filename = /filename="([^"]*)"/.exec(body.toString("latin1"))?.[1] ?? "file";
    const start = body.indexOf("\r\n\r\n", body.indexOf("filename=")) + 4;
    const file = body.subarray(start, body.lastIndexOf("\r\n--"));
    const path = `${STAGING}/000${uploads.length + 1}-${filename}`;
    uploads.push({ filename, file, path });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, name: filename, path }) });
  });
  await page.route((url) => url.pathname === "/setup-api/chat/media", async (route) => {
    const asked = new URL(route.request().url()).searchParams.get("path");
    const upload = uploads.find((u) => u.path === asked);
    if (!upload) return route.fallback();
    await route.fulfill({ status: 200, contentType: "image/png", body: upload.file });
  });
  return uploads;
}

/**
 * The owner opens Clawdle from its desktop icon. The click is tried again
 * while the window is not there: one that lands before the desktop has
 * hydrated is lost (the launcher's filtered list, re-rendering under a click,
 * was the flakier way in).
 */
async function openClawdleFromDesktop(page: Page): Promise<Locator> {
  const icon = page.locator('[data-desktop-icon-id="desktop-clawdle"] button');
  await expect(icon).toBeVisible();
  const win = page.getByTestId("chrome-window-clawdle");
  await expect(async () => {
    if (!(await win.isVisible())) await icon.click();
    await expect(win).toBeVisible({ timeout: 3_000 });
  }).toPass();
  return win;
}

/** Drags out a shape on the page, between two fractions of the canvas. */
async function drag(page: Page, canvas: Locator, from: [number, number], to: [number, number]) {
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 8 });
  await page.mouse.up();
}

/** How many pixels of a drawn canvas are not the white page, nor the empty ground beside it. */
function inkOf(canvas: Locator): Promise<number> {
  return canvas.evaluate((el) => {
    const c = el as HTMLCanvasElement;
    const data = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let ink = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 0 && (data[i] < 200 || data[i + 1] < 200 || data[i + 2] < 200)) ink += 1;
    return ink;
  });
}

/** The agent's diagram: three boxes joined by arrows, labelled — what clawdle_draw posts one shape at a time. */
function diagramOps(): Parameters<ClawdleMock["agentDraw"]>[0] {
  const box = (x: number, label: string) => [
    { op: "add" as const, object: { type: "rect" as const, color: "#2563eb", strokeWidth: 6, rect: { x, y: 400, width: 300, height: 180 } } },
    { op: "add" as const, object: { type: "text" as const, color: "#111827", strokeWidth: 4, at: { x: x + 40, y: 460 }, text: label } },
  ];
  const arrow = (x: number) => ({ op: "add" as const, object: { type: "arrow" as const, color: "#111827", strokeWidth: 6, from: { x, y: 490 }, to: { x: x + 140, y: 490 } } });
  return [...box(100, "Sign up"), arrow(420), ...box(580, "Verify"), arrow(900), ...box(1060, "Welcome")];
}

test("(a) the owner draws on a blank canvas and asks about it in the chat, picture attached", async ({ page }) => {
  await installFakeGatewaySocket(page);
  await installClawboxMocks(page, READY);
  const clawdle = await installClawdleMock(page);
  const uploads = await stageUploads(page);

  await page.goto("/");
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  const win = await openClawdleFromDesktop(page);

  // A normal window, not maximised and smaller than the screen.
  await expect(win).not.toHaveAttribute("data-maximized", "true");
  const viewport = page.viewportSize()!;
  const frame = (await win.boundingBox())!;
  expect(frame.width).toBeLessThan(viewport.width);

  // A blank white page.
  const canvas = win.getByTestId("clawdle-canvas");
  await expect(canvas).toHaveAttribute("data-objects", "0");
  await expect.poll(() => inkOf(canvas)).toBe(0);
  expect(clawdle.doc().objects).toHaveLength(0);

  // One row of essentials; the picture tools only come with a picture.
  const toolbar = win.getByTestId("clawdle-toolbar");
  for (const id of ["select", "pen", "line", "arrow", "rect", "ellipse", "text", "eraser", "image", "color", "width", "undo", "redo", "export"]) {
    await expect(toolbar.getByTestId(`clawdle-tool-${id}`)).toBeVisible();
  }
  for (const id of ["blur", "pixelate", "crop"]) await expect(win.getByTestId(`clawdle-tool-${id}`)).toHaveCount(0);

  await win.getByTestId("clawdle-tool-rect").click();
  await drag(page, canvas, [0.3, 0.3], [0.65, 0.7]);
  await expect(canvas).toHaveAttribute("data-objects", "1");
  // On the server, the same rectangle.
  await expect.poll(() => clawdle.doc().objects.map((o) => o.type)).toEqual(["rect"]);
  await expect.poll(() => inkOf(canvas)).toBeGreaterThan(0);
  // The stream stayed open throughout.
  await expect(win.getByTestId("clawdle-reconnecting")).toHaveCount(0);
  await win.screenshot({ path: test.info().outputPath("a-drawn.png") });

  // Ask in chat: the server's PNG, staged, in the composer unsent.
  await win.getByTestId("clawdle-ask-chat").click();
  const chat = page.getByTestId("chat-popup");
  await expect(chat).toBeVisible();
  await expect(chat.getByTestId("chat-attachments")).toContainText("clawdle-");
  expect(uploads).toHaveLength(1);
  const snapshot = clawdle.snapshots.at(-1)!;
  expect(snapshot.objects).toBe(1);
  expect(snapshot.png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  // What was staged IS the canvas's picture.
  expect(uploads[0].file.equals(snapshot.png)).toBe(true);
  // Unsent: the owner asks the question.
  const sendsBefore = await page.evaluate(() => (window as unknown as { __chatSends?: string[] }).__chatSends ?? []);
  expect(sendsBefore.some((s) => s.includes(uploads[0].path))).toBe(false);

  await chat.locator("textarea").last().fill("What did I draw?");
  await chat.getByTitle("Send").click();
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __chatSends?: string[] }).__chatSends ?? []))
    .toContainEqual(expect.stringContaining("What did I draw?"));
  const sent = (await page.evaluate(() => (window as unknown as { __chatSends?: string[] }).__chatSends ?? []))
    .find((s) => s.includes("What did I draw?"))!;
  expect(sent).toContain(uploads[0].path);
  await page.screenshot({ path: test.info().outputPath("a-asked.png") });
});

test("(b) the agent opens Clawdle through the ring, draws a diagram live, and shows it as a chat card that pops out", async ({ page }) => {
  await installFakeGatewaySocket(page);
  await installClawboxMocks(page, READY);
  const clawdle = await installClawdleMock(page);

  await page.goto("/");
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  // The desktop is reading the ring before the agent writes to it.
  await expect.poll(() => clawdle.ringReads()).toBeGreaterThan(0);
  await page.evaluate(() => { (window as unknown as { __sameDocument?: boolean }).__sameDocument = true; });

  // clawdle_open: one open_app notice on the ring, and the window opens.
  clawdle.present("window");
  const win = page.getByTestId("chrome-window-clawdle");
  await expect(win).toBeVisible();
  await expect(win).not.toHaveAttribute("data-maximized", "true");
  const canvas = win.getByTestId("clawdle-canvas");
  await expect(canvas).toHaveAttribute("data-objects", "0");

  // Every count the window shows on the way, to see the drawing grow.
  await canvas.evaluate((el) => {
    const seen: string[] = [el.getAttribute("data-objects") ?? ""];
    (window as unknown as { __objectCounts?: string[] }).__objectCounts = seen;
    new MutationObserver(() => {
      const now = el.getAttribute("data-objects") ?? "";
      if (seen[seen.length - 1] !== now) seen.push(now);
    }).observe(el, { attributes: true, attributeFilter: ["data-objects"] });
  });

  // clawdle_draw: one shape per call, so they come on the stream one by one.
  const ops = diagramOps();
  await clawdle.agentDraw(ops, 250);
  await expect(canvas).toHaveAttribute("data-objects", String(ops.length));
  const counts = (await page.evaluate(() => (window as unknown as { __objectCounts?: string[] }).__objectCounts ?? [])).map(Number);
  expect(counts[0]).toBe(0);
  expect(counts[counts.length - 1]).toBe(ops.length);
  // Never backwards, and seen part-drawn on the way.
  expect(counts.every((n, i) => i === 0 || n > counts[i - 1])).toBe(true);
  expect(counts.filter((n) => n > 0 && n < ops.length).length).toBeGreaterThan(0);
  // No reload: the same document all along.
  expect(await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument)).toBe(true);
  await expect(win.getByTestId("clawdle-reconnecting")).toHaveCount(0);
  await expect.poll(() => inkOf(canvas)).toBeGreaterThan(0);
  await win.screenshot({ path: test.info().outputPath("b-diagram.png") });

  // clawdle_open(mode: "chat"): the window goes away and the canvas is a card in the chat.
  clawdle.present("chat");
  await win.getByRole("button", { name: "Close" }).first().click();
  await expect(win).toHaveCount(0);
  await openChatPopup(page);
  const chat = page.getByTestId("chat-popup");
  await expect(chat).toBeVisible();
  const card = chat.getByTestId("clawdle-chat-card");
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("data-canvas-id", clawdle.current());
  const cardCanvas = card.getByTestId("clawdle-view-canvas");
  await expect.poll(() => inkOf(cardCanvas)).toBeGreaterThan(0);

  // Live: the agent's next shape lands on the card with no reload.
  const before = await inkOf(cardCanvas);
  await clawdle.agentDraw([{ op: "add", object: { type: "ellipse", color: "#dc2626", strokeWidth: 10, rect: { x: 600, y: 120, width: 400, height: 180 } } }]);
  await expect.poll(() => inkOf(cardCanvas)).toBeGreaterThan(before);
  await card.screenshot({ path: test.info().outputPath("b-card.png") });

  // Open pops it out to the Clawdle window, on that canvas.
  await card.getByTestId("clawdle-chat-card-open").click();
  await expect(win).toBeVisible();
  await expect(win.getByTestId("clawdle-canvas")).toHaveAttribute("data-objects", String(ops.length + 1));
});

test("(c) the owner sketches a UI element and hands it to Create, which holds it as [image 1]", async ({ page }) => {
  await installFakeGatewaySocket(page);
  await installClawboxMocks(page, READY);
  // The Coding Agent is set up and on, so Create opens its planner.
  await page.route("**/setup-api/coding-agent/status", (route) =>
    route.fulfill({ json: { enabled: true, setupComplete: true, maxTaskChars: 4000 } }),
  );
  const clawdle = await installClawdleMock(page);
  const uploads = await stageUploads(page);

  await page.goto("/");
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  const win = await openClawdleFromDesktop(page);
  const canvas = win.getByTestId("clawdle-canvas");
  await expect(canvas).toHaveAttribute("data-objects", "0");

  // A button: a box with its label in it.
  await win.getByTestId("clawdle-tool-rect").click();
  await drag(page, canvas, [0.3, 0.4], [0.7, 0.6]);
  await expect(canvas).toHaveAttribute("data-objects", "1");
  await win.getByTestId("clawdle-tool-text").click();
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.42, box.y + box.height * 0.47);
  const words = win.getByTestId("clawdle-text-input");
  await expect(words).toBeFocused();
  await page.keyboard.type("Sign in");
  await page.keyboard.press("Control+Enter");
  await expect(canvas).toHaveAttribute("data-objects", "2");
  await expect.poll(() => clawdle.doc().objects.map((o) => o.type)).toEqual(["rect", "text"]);
  await win.screenshot({ path: test.info().outputPath("c-sketch.png") });

  // Use as app idea: the planner opens with the sketch as its first picture.
  await win.getByTestId("clawdle-app-idea").click();
  const planner = page.getByTestId("chrome-window-coding-planner");
  await expect(planner).toBeVisible();
  await expect(planner.getByTestId("coding-agent-new-what").getByTestId("coding-agent-planner-image")).toHaveCount(1);
  // The picture it holds is the canvas as the server draws it.
  const snapshot = clawdle.snapshots.at(-1)!;
  expect(snapshot.objects).toBe(2);
  await expect.poll(() => uploads.length).toBe(1);
  expect(uploads[0].file.equals(snapshot.png)).toBe(true);
  await planner.screenshot({ path: test.info().outputPath("c-planner.png") });
});
