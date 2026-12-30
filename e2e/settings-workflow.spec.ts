import { expect, test } from "./helpers/coverage";
import { installClawboxMocks } from "./helpers/clawbox";

// One walk through the desktop's Settings window, page by page: Home (where it
// opens), AI with its two tabs, chat apps, voice, internet, look, health, help —
// then the Coding Agent's own Settings page, which lives in that app.
//
// Connecting an AI is only opened here, down to the page of one, not driven:
// its sign-ins belong in a focused spec.
//
// The assertions that matter most are the NEGATIVE ones on "On this box":
// an engine the box does not have must read as absent and must not come with
// a control, because offering a switch that cannot work is the drift that tab
// was built to end. The helper's mocks describe ONE box, and every surface is
// asserted against the same facts: ClawBox AI is linked (so the cloud voice and
// cloud transcription exist and the on-device model is the fallback), Kokoro is
// installed and speaking, Whisper is absent. One fact is changed on the Voice
// tab and read back on Local AI, to prove the two surfaces are reading the same
// state rather than two copies of it. The unlinked box — where the cloud voice
// must read as unavailable — is the second test below.
test("settings covers home, AI and its box tab, chat apps, voice, internet, look, health, help and the coding agent", async ({ page }) => {
  await installClawboxMocks(page, {
    initialSetup: {
      setup_complete: true,
      wifi_configured: true,
      update_completed: true,
      password_configured: true,
      local_ai_configured: true,
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
      ai_model_configured: true,
      telegram_configured: false,
    },
  });

  await page.goto("/");
  await expect(page.getByTestId("desktop-root")).toBeVisible();

  await page.getByTestId("shelf-app-settings").click();
  const settingsWindow = page.getByTestId("chrome-window-settings");
  await expect(settingsWindow).toBeVisible();

  const open = (page: string) => settingsWindow.getByTestId(`settings-nav-${page}`).click();

  // ── Home: how the box is, in a sentence, and the way to what is asked for most.
  await expect(settingsWindow.getByTestId("settings-home-verdict")).toBeVisible();
  await expect(settingsWindow.getByTestId("settings-fact-ai")).toContainText("ClawBox AI");

  // ── AI: which one answers, the accounts, and connecting another as a page of its own.
  await open("ai");
  await expect(settingsWindow.getByTestId("settings-ai-now")).toContainText("ClawBox AI");
  await expect(settingsWindow.getByTestId("ai-provider-list")).toBeVisible();
  await settingsWindow.getByTestId("settings-ai-connect").click();
  await expect(settingsWindow.getByTestId("ai-provider-list")).toHaveCount(0);
  await settingsWindow.getByTestId("provider-pick-anthropic").click();
  await expect(settingsWindow.getByTestId("ai-connect-anthropic")).toBeVisible();
  await settingsWindow.getByTestId("settings-ai-back").click();
  await expect(settingsWindow.getByTestId("settings-ai-connect")).toBeFocused();

  // ── On this box: the four things it does by itself, friendly names only, the
  // rarer actions behind a per-row menu. No provider picker lives here.
  await settingsWindow.getByTestId("settings-ai-tab-box").click();
  const localAi = settingsWindow.getByTestId("local-ai-panel");
  await expect(localAi).toBeVisible();
  await expect(localAi.getByRole("radiogroup", { name: "AI Provider" })).toHaveCount(0);
  await expect(localAi.getByTestId("local-ai-ollama")).toHaveCount(0);
  await expect(localAi.getByText("gemma4-e2b-it-q4_0")).toHaveCount(0);

  await expect(localAi.getByTestId("local-ai-group-llm")).toContainText("Thinks and answers");
  const gemmaRow = localAi.getByTestId("local-model-llamacpp");
  await expect(gemmaRow).toContainText("Gemma 4");
  // On is said by its switch alone.
  await expect(gemmaRow.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  // ClawBox AI answers first, so the on-device model is the fallback.
  await expect(gemmaRow.getByTestId("local-model-role-llamacpp")).toHaveText(/Stands in/);
  // Local-only mode is offered once the box has a local model to route to.
  await expect(localAi.getByTestId("local-ai-local-only")).toHaveAttribute("aria-checked", "false");

  // The Ollama row is gone: the memory embedder runs on llama.cpp, and Ollama
  // was retired from the provider picker before that.
  await expect(localAi.getByTestId("local-model-ollama")).toHaveCount(0);

  // Memory search is the embedder's own row: Qwen 3 on this box's llama.cpp,
  // woken by the proxy on the first search and asleep in between. It carries
  // no role and no switch — Memory Shard owns it — only the pointer there.
  const memoryRow = localAi.getByTestId("local-model-embeddings");
  await expect(memoryRow).toContainText("Qwen 3 via llama.cpp");
  await expect(memoryRow).toContainText("Disk 609 MB");
  await expect(memoryRow.getByTestId("local-model-role-embeddings")).toHaveCount(0);
  await expect(memoryRow.getByTestId("local-model-manage-embeddings")).toBeVisible();

  await expect(localAi.getByTestId("local-ai-group-tts")).toContainText("Speaks");
  const kokoroRow = localAi.getByTestId("local-model-kokoro");
  await expect(kokoroRow.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  // Cloud-first is the standing voice order, so the voice on the box is the
  // fallback. The Voice tab below flips that, and this row is read again.
  await expect(kokoroRow.getByTestId("local-model-role-kokoro")).toHaveText(/Stands in/);

  // Whisper is not on this box. It must read as absent and carry no role, and
  // since 2026-09-15 — when the update stopped installing engines and Local AI
  // became the one place they are installed from — its ONE control is Install:
  // no switch, no menu, nothing that acts on an engine that is not there.
  await expect(localAi.getByTestId("local-ai-group-stt")).toContainText("Listens");
  const whisperRow = localAi.getByTestId("local-model-whisper");
  await expect(whisperRow.getByText("Not installed", { exact: true })).toBeVisible();
  await expect(whisperRow.getByText("Not installed. Speech is transcribed in the cloud.")).toBeVisible();
  await expect(whisperRow.getByRole("switch")).toHaveCount(0);
  await expect(whisperRow.getByRole("button")).toHaveCount(1);
  await expect(whisperRow.getByTestId("local-model-action-whisper-install")).toBeVisible();
  await expect(whisperRow.getByTestId("local-model-menu-whisper")).toHaveCount(0);
  await expect(whisperRow.getByTestId("local-model-role-whisper")).toHaveCount(0);

  // ── Channels: a hub row per channel; Telegram is configured inside it.
  await open("channels");
  await expect(settingsWindow.getByTestId("settings-channels-list")).toBeVisible();
  await settingsWindow.getByTestId("settings-channel-telegram").click();
  await settingsWindow.locator("#settings-tg-token").fill("123456789:ABCdefGHI");
  await settingsWindow.getByRole("button", { name: /Connect$/ }).click();
  await expect(settingsWindow.getByText("Bot Connected").last()).toBeVisible();
  await settingsWindow.getByTestId("settings-channels-back").click();
  await expect(settingsWindow.getByTestId("settings-channel-telegram")).toContainText("Bot Connected");

  // ── Voice: three selects and a sentence to hear. Both engines are real on
  // this box — Kokoro is installed and the linked ClawBox AI account brings
  // the cloud voice — so neither option is greyed out; the cloud goes first
  // until the owner picks the box, and the voice list follows the engine.
  await open("voice");
  const voice = settingsWindow.getByTestId("voice-panel");
  const source = voice.getByTestId("voice-source");
  await expect(source).toHaveValue("cloud");
  await expect(source.locator("option[value=cloud]")).toHaveJSProperty("disabled", false);
  await expect(source.locator("option[value=local]")).toHaveJSProperty("disabled", false);
  // The privacy notice the panel used to draw under a cloud-first source is
  // gone (src/tests/components/voice-output-panel.test.tsx pins its absence);
  // the box still sends the fact, the settings page just no longer nags.
  await expect(voice.getByTestId("voice-cloud-warning")).toHaveCount(0);
  await expect(voice.getByTestId("voice-voice")).toHaveValue("alloy");
  await expect(voice.getByTestId("voice-language")).toHaveValue("en");

  await source.selectOption("local");
  await expect(source).toHaveValue("local");
  await expect(voice.getByTestId("voice-cloud-warning")).toHaveCount(0);
  await expect(voice.getByTestId("voice-voice")).toHaveValue("af_heart");
  await voice.getByTestId("voice-voice").selectOption("bm_george");
  await expect(voice.getByTestId("voice-voice")).toHaveValue("bm_george");

  // The sample sentence follows the language, and the box's own voice says
  // so when it cannot speak that language.
  await voice.getByTestId("voice-language").selectOption("de");
  await expect(voice.getByTestId("voice-sample-text")).toHaveValue(/^Hallo! Ich bin dein ClawBox-Assistent/);
  await expect(voice.getByTestId("voice-local-english-only")).toBeVisible();

  // Play speaks THAT text with THAT engine and THAT voice — one engine, not
  // the fall-through chain — and hands the clip to a player. The request is
  // the first assertion: it must carry exactly what the three controls show.
  const sampleRequest = page.waitForRequest((req) => req.url().includes("/setup-api/tts/sample") && req.method() === "POST");
  await voice.getByTestId("voice-play").click();
  const sampleBody = (await sampleRequest).postDataJSON() as { engine: string; voice: string; text: string };
  expect(sampleBody.engine).toBe("local");
  expect(sampleBody.voice).toBe("bm_george");
  expect(sampleBody.text).toMatch(/^Hallo! Ich bin dein ClawBox-Assistent/);

  // The second assertion is that the clip then PLAYS. The mock answers a real
  // WAV, and the panel hands it to the player as a blob: URL, which the page's
  // Content-Security-Policy must allow: media falls back to `default-src
  // 'self'` unless `media-src` names blob:, and a policy without it refuses
  // the load in every browser ("Media load rejected by URL safety check") —
  // the player's onError alert fires for real users, not just here. So the
  // spec waits for the element to settle one way or the other and demands the
  // decoded way: no error on the element, no alert in the panel.
  const audio = voice.getByTestId("voice-sample-audio");
  await expect(audio).toBeAttached();
  await expect
    .poll(() => audio.evaluate((element) => {
      const player = element as HTMLAudioElement;
      if (player.error) return `error ${player.error.code}: ${player.error.message}`;
      return player.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA ? "decoded" : "loading";
    }), { message: "the sample clip should decode in the browser (needs media-src 'self' blob: in the CSP)" })
    .toBe("decoded");
  await expect(voice.getByRole("alert")).toHaveCount(0);

  // The order chosen on the Voice tab is the role Local AI reports: one
  // state, read from two places.
  await open("ai");
  await settingsWindow.getByTestId("settings-ai-tab-box").click();
  await expect(settingsWindow.getByTestId("local-model-role-kokoro")).toHaveText(/In use/);

  // ── Internet
  await open("wifi");
  await settingsWindow.getByRole("button", { name: "Available Networks" }).click();
  await settingsWindow.getByRole("button", { name: "Guest Network" }).click();
  await settingsWindow.getByPlaceholder("Enter WiFi password").fill("guest-pass");
  await settingsWindow.getByRole("button", { name: /Connect$/ }).last().click();
  // The box says where it can be found now, and waits for an OK.
  await page.getByTestId("wifi-connected-dialog").getByRole("button", { name: "OK" }).click();
  await expect(settingsWindow.getByText("Guest Network").first()).toBeVisible();

  // ── Look and language
  await open("appearance");
  await settingsWindow.getByRole("button", { name: "Deep Space" }).click();
  await settingsWindow.getByRole("button", { name: "Fit" }).click();
  await settingsWindow.getByRole("slider", { name: /Strength|Opacity/ }).evaluate((element) => {
    const input = element as HTMLInputElement;
    input.value = "72";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  // The picker's rows are `role="option"` inside the `role="listbox"` the
  // trigger promises with aria-haspopup — they were plain buttons, so a screen
  // reader was told to expect a list and found none. Escape closes it.
  await settingsWindow.getByRole("button", { name: /English/ }).first().click();
  const languageList = settingsWindow.getByRole("listbox");
  await expect(languageList.getByRole("option", { name: /Deutsch/ })).toBeVisible();
  await expect(languageList.getByRole("option", { name: /English/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(languageList).toBeHidden();

  // ── Health, and as far down as anyone wants to look
  await open("system");
  await expect(settingsWindow.getByRole("region", { name: "Health" })).toBeVisible();

  // ── Help and about
  await open("about");
  await expect(settingsWindow.getByText("Documentation")).toBeVisible();
  await expect(settingsWindow.getByText("Discord Community")).toBeVisible();

  // ── Coding Agent: its settings live in the Coding Agent app now, behind
  // its own Settings button — not in this window's sidebar. The switch is
  // not optimistic: the panel renders whatever the route answers.
  await page.getByTestId("shelf-app-coding").click();
  const codingWindow = page.getByTestId("chrome-window-coding");
  await expect(codingWindow).toBeVisible();
  // Off and never used, the app opens on its front door; the settings are one of its pages.
  await expect(codingWindow.getByTestId("coding-agent-wizard")).toBeVisible();
  await codingWindow.getByRole("navigation").getByRole("button", { name: "Settings" }).click();
  const codingAgent = codingWindow.getByTestId("coding-agent-settings-panel");
  const agentSwitch = codingAgent.getByRole("switch", { name: "Let the assistant build things" });
  await expect(agentSwitch).toHaveAttribute("aria-checked", "false");
  // The folder is text plus Browse since 2026-10-30 — no field to read a value from.
  // It and how a task is done are folds under Advanced; effort is in the common part, in sight.
  await codingAgent.getByTestId("coding-agent-settings-advanced-open").click();
  await codingAgent.getByTestId("coding-agent-settings-folder").click();
  await expect(codingAgent.getByTestId("coding-agent-folder")).toHaveText("/home/clawbox/projects");
  await codingAgent.getByTestId("coding-agent-settings-how").click();
  await expect(codingAgent.getByTestId("coding-agent-effort")).toContainText("Max");
  await agentSwitch.click();
  await expect(agentSwitch).toHaveAttribute("aria-checked", "true");
});

// The other half of the Voice tab's contract: a cloud voice this box cannot
// call must read as unavailable, not as a choice that would fail on use. The
// helper derives the cloud voice from the same setup fact as every other
// surface, so an unlinked box is asserted end to end — the on-device model
// answers first, and the cloud option is
// greyed out with no privacy notice, because no words can leave this box.
test("settings reads an unlinked box's cloud voice as unavailable", async ({ page }) => {
  await installClawboxMocks(page, {
    initialSetup: {
      setup_complete: true,
      wifi_configured: true,
      update_completed: true,
      password_configured: true,
      local_ai_configured: true,
      local_ai_provider: "llamacpp",
      local_ai_model: "llamacpp/gemma4-e2b-it-q4_0",
      ai_model_configured: false,
      telegram_configured: false,
    },
  });

  await page.goto("/");
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  await page.getByTestId("shelf-app-settings").click();
  const settingsWindow = page.getByTestId("chrome-window-settings");
  await expect(settingsWindow).toBeVisible();
  const open = (page: string) => settingsWindow.getByTestId(`settings-nav-${page}`).click();

  await open("ai");
  await settingsWindow.getByTestId("settings-ai-tab-box").click();
  const localAi = settingsWindow.getByTestId("local-ai-panel");
  await expect(localAi.getByTestId("local-model-role-llamacpp")).toHaveText(/In use/);

  await open("voice");
  const voice = settingsWindow.getByTestId("voice-panel");
  const source = voice.getByTestId("voice-source");
  const cloudOption = source.locator("option[value=cloud]");
  await expect(cloudOption).toHaveJSProperty("disabled", true);
  await expect(cloudOption).toHaveText(/not available/);
  await expect(source.locator("option[value=local]")).toHaveJSProperty("disabled", false);
  await expect(voice.getByTestId("voice-cloud-warning")).toHaveCount(0);

  // The greyed-out option is why no click can send this request, so the mock's
  // answer is asked for directly: the real route refuses a cloud voice this box
  // cannot call with a 409, and a mock that said 200 instead would let a future
  // control that skipped the greying pass against a box it would fail on.
  const refused = await page.evaluate(async () => {
    const res = await fetch("/setup-api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "select", choice: "cloud" }),
    });
    return { status: res.status, body: await res.json() as { error?: string } };
  });
  expect(refused.status).toBe(409);
  expect(refused.body.error).toBe("That voice is not available on this box.");
  await expect(source).toHaveValue("local");
});

// The local row on Providers is whichever engine the box runs, not a fixed
// Gemma 4: the setup mocks can leave Ollama as the local provider, and the
// real route names it "Ollama Local" under the id `ollama`. Unlinked, so that
// row is the default and the line at the top of the page has to say its name.
test("settings names the local engine the box actually runs", async ({ page }) => {
  await installClawboxMocks(page, {
    initialSetup: {
      setup_complete: true,
      wifi_configured: true,
      update_completed: true,
      password_configured: true,
      local_ai_configured: true,
      local_ai_provider: "ollama",
      local_ai_model: "ollama/llama3.2:3b",
      ai_model_configured: false,
      telegram_configured: false,
    },
  });

  // The box answers on its own engine: the status route names it, as the providers' does.
  await page.route("**/setup-api/ai-models/status", (route) => route.fulfill({ json: { connected: true, provider: "ollama", providerLabel: "Ollama Local", model: "ollama/llama3.2:3b", clawaiConfigured: false } }));

  await page.goto("/");
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  await page.getByTestId("shelf-app-settings").click();
  const settingsWindow = page.getByTestId("chrome-window-settings");
  await expect(settingsWindow).toBeVisible();
  await settingsWindow.getByTestId("settings-nav-ai").click();

  const now = settingsWindow.getByTestId("settings-ai-now");
  await expect(now).toContainText("Ollama Local");
  await expect(now).not.toContainText("Gemma 4");
});
