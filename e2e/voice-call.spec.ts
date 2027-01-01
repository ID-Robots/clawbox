import { expect, test } from "./helpers/coverage";
import { openChatPopup } from "./helpers/clawbox";
import { assistantLevel, fakeMicrophone, gatewayEvent, installFakeCallWorld, micTracks, providerEvent, requested, voiceWav } from "./helpers/fake-call";

/**
 * "Call your assistant" (TASK-3941) in a real browser: the live engine over a
 * stubbed gateway and a fake SDP answer, and the simple one hearing a real
 * microphone stream, with its transcription and voice stubbed. No provider is
 * ever called.
 */

/** Said once, 3 s after the call opens the microphone: the assistant's first line is over by then. */
const SAID = voiceWav([{ quietMs: 3_000 }, { voiceMs: 1_400 }, { quietMs: 20_000 }]);
test.use({ launchOptions: { args: fakeMicrophone(SAID) }, permissions: ["microphone"] });

test("a live call from the desktop chat: works, mutes, and leaves its card", async ({ page }) => {
  await installFakeCallWorld(page);
  const offers: Record<string, string>[] = [];
  await page.route("**/plugins/openai/realtime/calls", async (route) => {
    offers.push(await route.request().allHeaders());
    await route.fulfill({ status: 201, contentType: "application/sdp", body: "v=0" });
  });
  await page.goto("/");
  await openChatPopup(page);
  await page.getByRole("button", { name: "Call Clawby" }).click();

  const status = page.getByTestId("call-status");
  await expect(status).toHaveText("Listening");
  expect(offers).toHaveLength(1);
  expect(offers[0]).toMatchObject({ authorization: "Bearer one-use", "content-type": "application/sdp" });
  await expect(page.getByTestId("call-card")).toBeVisible();
  // The card opens clear of the chat it was placed from: its header can still be used.
  await page.getByTestId("chat-header").getByRole("button").last().click({ trial: true });

  await assistantLevel(page, 0.15);
  await expect(status).toHaveText("Speaking");
  await assistantLevel(page, 0);
  await expect(status).toHaveText("Listening");
  await gatewayEvent(page, "agent", { sessionKey: "somebody-else", stream: "tool", data: {} });
  await gatewayEvent(page, "agent", { sessionKey: "main", stream: "tool", data: {} });
  await expect(status).toHaveText("Working on it…");
  await gatewayEvent(page, "chat", { sessionKey: "main", state: "final" });
  await providerEvent(page, { type: "turn.done", turn: { role: "assistant", transcript: "Leave at five past three." } });
  await expect.poll(() => requested(page, "talk.client.transcript")).toMatchObject([{ sessionKey: "main", voiceSessionId: "vs-1", role: "assistant", text: "Leave at five past three." }]);

  await page.getByRole("button", { name: "Mute", exact: true }).click();
  await expect(status).toHaveText("Muted");
  await page.getByRole("button", { name: "Minimise" }).click();
  await expect(page.getByTestId("call-pill")).toBeVisible();
  expect(await micTracks(page)).toEqual(["live"]);
  await page.getByRole("button", { name: "End", exact: true }).click();
  expect(await micTracks(page)).toEqual(["ended"]);

  await page.getByTestId("call-ended-card").click();
  await expect(page.getByTestId("call-transcript")).toContainText("Leave at five past three.");
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a simple call: hears an utterance, sends it, speaks the answer", async ({ page }) => {
    await installFakeCallWorld(page, { engine: "simple" }, "It is ten past six.");
    let recorded = 0;
    const spoken: { text: string; purpose: string }[] = [];
    await page.route("**/setup-api/chat/transcribe", async (route) => {
      recorded = route.request().postDataBuffer()?.length ?? 0;
      await route.fulfill({ json: { text: "What time is it?" } });
    });
    await page.route("**/setup-api/tts/speak", async (route) => {
      spoken.push(route.request().postDataJSON());
      await route.fulfill({ contentType: "audio/wav", body: voiceWav([{ voiceMs: 1_500 }]) });
    });
    await page.goto("/");
    await page.getByRole("button", { name: "Call Clawby" }).click();

    const status = page.getByTestId("call-status");
    // The assistant has the first word, which is no turn of the chat.
    await expect(status).toHaveText("Speaking");
    await expect(page.getByTestId("call-slow-mode")).toBeVisible();
    await expect(status).toHaveText("Listening");
    expect(recorded).toBe(0);
    await expect(status).toHaveText("Speaking", { timeout: 15_000 });
    await expect(status).toHaveText("Listening");
    // A second of sound as the browser records it, not an empty container.
    expect(recorded).toBeGreaterThan(2_000);
    expect(spoken).toMatchObject([{ text: "Hi! I'm listening.", purpose: "call" }, { text: "It is ten past six.", purpose: "call" }]);
    expect(await requested(page, "chat.send")).toMatchObject([{ sessionKey: "main", message: "What time is it?" }]);

    await page.getByRole("button", { name: "End", exact: true }).click();
    expect(await micTracks(page)).toEqual(["ended"]);
    // The turn is in the chat like any other.
    await expect(page.getByTestId("call-ended-card")).toContainText("It is ten past six.");
  });
});
