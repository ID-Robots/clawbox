import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render as renderBare, screen, waitFor } from "@/tests/helpers/test-utils";
import { I18nProvider } from "@/lib/i18n";
import VoiceOutputPanel, { isVoiceStatus } from "@/components/VoiceOutputPanel";
import { sampleSentence } from "@/lib/voice-catalog";
import { desktopTranslations } from "@/lib/desktop-translations";
import { translations } from "@/lib/translations";

/**
 * Settings → Voice, the compact version: where speech comes from, the
 * language, the voice, and a sentence to hear.
 *
 * Pinned here: every dropdown posts to the route that owns the change and
 * adopts the box's answer (never an optimistic flip — the wait is named
 * instead); an engine the box does not have cannot be picked; the Play button
 * speaks the text in the box with the engine and voice on screen; a refusal
 * is shown in the box's words, or in the owner's language when the box sent a
 * code for it; and a clip does not outlive the controls it was made with.
 */

function engine(over: Record<string, unknown> = {}) {
  return {
    id: "local", providerId: "tts-local-cli", label: "On this box",
    configured: true, detail: "Speaks on the box itself.",
    ...over,
  };
}

function status(over: Record<string, unknown> = {}) {
  return {
    choice: "auto",
    activeProviderId: "openai",
    activeEngine: "cloud",
    preferredEngine: "cloud",
    drifted: false,
    engines: [
      engine(),
      engine({ id: "cloud", providerId: "openai", label: "Online voice", configured: true, detail: "Speaks in the cloud." }),
    ],
    warning: "Privacy notice: Voice uses ClawBox AI cloud TTS. Text sent for speech leaves this ClawBox.",
    disclosure: { kind: "uses-cloud", providers: ["ClawBox AI"], primaryIsLocal: false },
    language: "en",
    voice: { local: "af_heart", cloud: "alloy" },
    ...over,
  };
}

let posts: { url: string; body: unknown }[] = [];

interface MockOptions {
  answer?: unknown;
  /** Hold every tts POST until the returned `release` is called. */
  hold?: boolean;
  refuse?: { status: number; body: Record<string, unknown> };
  sample?: { status: number; body?: Record<string, unknown> };
  /** The NDJSON body /setup-api/tts/install streams back, verdict line included. */
  install?: string;
  /** The status the second GET answers, once the install has run. */
  after?: unknown;
}

function mockFetch(first: unknown, opts: MockOptions = {}) {
  posts = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  // A POST with no body at all is a real shape here — the warm-up sends none —
  // and JSON.parse("undefined") threw where the panel was only being observed.
  const sent = (raw: BodyInit | null | undefined) => {
    if (raw == null) return null;
    try {
      return JSON.parse(String(raw));
    } catch {
      return String(raw);
    }
  };
  let installed = false;
  const fn = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (init?.method === "POST") {
      posts.push({ url, body: sent(init.body) });
      if (url === "/setup-api/tts/sample") {
        if (opts.sample && opts.sample.status !== 200) return json(opts.sample.body ?? {}, opts.sample.status);
        return new Response(new Uint8Array(2048), { status: 200, headers: { "content-type": "audio/wav" } });
      }
      if (url === "/setup-api/tts/install") {
        installed = true;
        return new Response(opts.install ?? "", { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      if (opts.hold) await held;
      if (opts.refuse) return json(opts.refuse.body, opts.refuse.status);
      return json(opts.answer ?? first);
    }
    return json(installed && opts.after !== undefined ? opts.after : first);
  });
  vi.stubGlobal("fetch", fn);
  return { fn, release };
}

// The panel's copy comes through the i18n provider, like every Settings
// panel; the provider's own preference fetch lands on the mock above and
// resolves to English.
const render = (ui: React.ReactElement) => renderBare(<I18nProvider>{ui}</I18nProvider>);

const MEDIA = window.HTMLMediaElement.prototype;
/**
 * What jsdom ships before any test patches it — put back after EVERY test,
 * pass or fail. `vi.stubGlobal("URL", Object.assign(URL, …))` looked like a
 * stub but mutated the real URL, so unstubAllGlobals restored the patched
 * object; and the `play` patch was undone only by the last line of the test
 * that made it, so one failing assertion there left every later test with a
 * player that refused everything.
 */
const original = {
  createObjectURL: URL.createObjectURL,
  revokeObjectURL: URL.revokeObjectURL,
  play: Object.getOwnPropertyDescriptor(MEDIA, "play"),
};

/**
 * jsdom has no object URLs, and its media elements never really play. `play`
 * is patched only when the test says how the browser answers.
 */
function stubAudio(play?: () => Promise<void>) {
  URL.createObjectURL = vi.fn(() => "blob:sample");
  URL.revokeObjectURL = vi.fn();
  if (play) Object.defineProperty(MEDIA, "play", { configurable: true, value: play });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  URL.createObjectURL = original.createObjectURL;
  URL.revokeObjectURL = original.revokeObjectURL;
  if (original.play) Object.defineProperty(MEDIA, "play", original.play);
  else Reflect.deleteProperty(MEDIA, "play");
});

describe("Voice panel", () => {
  it("shows the source, language and voice the box reports, and the sample sentence in that language", async () => {
    mockFetch(status({ language: "de" }));
    render(<VoiceOutputPanel active />);
    expect(await screen.findByTestId("voice-source")).toHaveValue("cloud");
    expect(screen.getByTestId("voice-language")).toHaveValue("de");
    expect(screen.getByTestId("voice-voice")).toHaveValue("alloy");
    expect(screen.getByTestId("voice-sample-text")).toHaveValue(sampleSentence("de"));
    // No privacy notice: the panel used to carry one on every cloud source and
    // it was removed.
    expect(screen.queryByTestId("voice-cloud-warning")).toBeNull();
    // And the labels are the translated ones, not keys.
    expect(await screen.findByText("Where it is made")).toBeInTheDocument();
  });

  it("switches the source through the route and adopts the box's answer", async () => {
    mockFetch(status(), { answer: status({ choice: "local", warning: null, disclosure: null }) });
    render(<VoiceOutputPanel active />);
    fireEvent.change(await screen.findByTestId("voice-source"), { target: { value: "local" } });
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "select", choice: "local" } }));
    await waitFor(() => expect(screen.getByTestId("voice-source")).toHaveValue("local"));
    // The voice list follows the source.
    expect(screen.getByTestId("voice-voice")).toHaveValue("af_heart");
  });

  it("names the wait while the box writes, instead of flipping the select early", async () => {
    // The write is the openclaw CLI's 8-12 s cold start. The select keeps the
    // box's value — the route can refuse — so the panel says what it is doing.
    const { release } = mockFetch(status(), { answer: status({ choice: "local", warning: null, disclosure: null }), hold: true });
    render(<VoiceOutputPanel active />);
    fireEvent.change(await screen.findByTestId("voice-source"), { target: { value: "local" } });
    expect(await screen.findByTestId("voice-saving")).toHaveTextContent("Saving…");
    expect(screen.getByTestId("voice-source")).toHaveValue("cloud");
    release();
    await waitFor(() => expect(screen.getByTestId("voice-source")).toHaveValue("local"));
    expect(screen.queryByTestId("voice-saving")).toBeNull();
  });

  it("stops waiting for a write whose answer never comes, and reads the box again", async () => {
    // The box took the voice, but its answer is lost: every control used to
    // stay disabled under "Saving…" until the tab was left and opened again.
    let written = false;
    const gets: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (init?.method === "POST" && url === "/setup-api/tts") {
        written = true;
        // Like a real fetch: pending until the caller aborts it.
        return await new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }
      if (url === "/setup-api/tts") gets.push(url);
      const body = written ? status({ voice: { local: "af_heart", cloud: "echo" } }) : status();
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }));
    render(<VoiceOutputPanel active />);
    const select = await screen.findByTestId("voice-voice");
    await screen.findByText("Where it is made");
    vi.useFakeTimers();
    fireEvent.change(select, { target: { value: "echo" } });
    expect(screen.getByTestId("voice-saving")).toHaveTextContent("Saving…");
    expect(screen.getByTestId("voice-voice")).toBeDisabled();
    const readsBefore = gets.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(14_000); });
    expect(screen.getByTestId("voice-voice")).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    vi.useRealTimers();
    await waitFor(() => expect(screen.getByTestId("voice-voice")).toHaveValue("echo"));
    expect(gets.length).toBe(readsBefore + 1);
    expect(screen.queryByTestId("voice-saving")).toBeNull();
    expect(screen.getByTestId("voice-voice")).toBeEnabled();
    expect(screen.getByTestId("voice-play")).toBeEnabled();
    // Not an error: the box may well have taken the change, and the panel now
    // shows what it has.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows no privacy notice, in either direction of the fall-through", async () => {
    // The panel used to draw two: an amber one where the cloud speaks first,
    // and a muted line where the box's own voice leads and the cloud stands
    // behind it. Both are gone. The box still SENDS the fact — `disclosure` and
    // `warning` are untouched on the wire — so this pins the UI, not the API.
    mockFetch(status({
      choice: "local", activeProviderId: "tts-local-cli", activeEngine: "local", preferredEngine: "local",
      warning: "Privacy notice: If local speech is unavailable, voice may use ClawBox AI cloud TTS. Text sent for speech may leave this ClawBox.",
      disclosure: { kind: "may-use-cloud", providers: ["ClawBox AI"], primaryIsLocal: true },
    }));
    render(<VoiceOutputPanel active />);
    expect(await screen.findByTestId("voice-source")).toHaveValue("local");
    expect(screen.queryByTestId("voice-cloud-fallback-note")).toBeNull();
    expect(screen.queryByTestId("voice-cloud-warning")).toBeNull();
    expect(screen.queryByText(/Privacy notice/i)).toBeNull();
  });

  it("cannot pick an engine the box does not have", async () => {
    const s = status();
    s.engines[0] = engine({ configured: false });
    mockFetch(s);
    render(<VoiceOutputPanel active />);
    await screen.findByTestId("voice-source");
    const option = await screen.findByRole("option", { name: /The box's own voice/ }) as HTMLOptionElement;
    expect(option.disabled).toBe(true);
    expect(option.textContent).toMatch(/no voice installed/);
  });

  it("posts a voice change for the engine on screen, and a language change with a fresh sample", async () => {
    mockFetch(status(), { answer: status({ voice: { local: "af_heart", cloud: "nova" }, language: "fr" }) });
    render(<VoiceOutputPanel active />);
    fireEvent.change(await screen.findByTestId("voice-voice"), { target: { value: "nova" } });
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "voice", engine: "cloud", voice: "nova" } }));
    fireEvent.change(screen.getByTestId("voice-sample-text"), { target: { value: "my own words" } });
    fireEvent.change(screen.getByTestId("voice-language"), { target: { value: "fr" } });
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "language", language: "fr" } }));
    await waitFor(() => expect(screen.getByTestId("voice-sample-text")).toHaveValue(sampleSentence("fr")));
  });

  it("hands the clip to a real player, with the engine and voice on screen", async () => {
    stubAudio();
    mockFetch(status({ choice: "local", voice: { local: "bm_george", cloud: "alloy" } }));
    render(<VoiceOutputPanel active />);
    fireEvent.change(await screen.findByTestId("voice-sample-text"), { target: { value: "Testing, one two three." } });
    fireEvent.click(screen.getByTestId("voice-play"));
    await waitFor(() => expect(posts).toContainEqual({
      url: "/setup-api/tts/sample",
      body: { text: "Testing, one two three.", engine: "local", voice: "bm_george" },
    }));
    // A player the owner can press, not a detached Audio object the browser
    // may refuse with nothing left to click. Since TASK-782 the transport is
    // ClawBox's own (SpokenReplyPlayer, shared with the chat), so the pressable
    // control is its play button rather than the element's `controls`.
    const player = await screen.findByTestId("voice-sample-audio");
    expect(player).toHaveAttribute("src", "blob:sample");
    expect(await screen.findByTestId("spoken-reply-play")).toBeInTheDocument();
  });

  it("drops the clip when the engine, voice or language changes", async () => {
    // A German cloud clip under a panel now reading "This box / Italiano"
    // reads as a sample of those — and keeps speaking in the old voice if it
    // was still playing.
    stubAudio();
    mockFetch(status(), { answer: status({ language: "it" }) });
    render(<VoiceOutputPanel active />);
    fireEvent.click(await screen.findByTestId("voice-play"));
    await screen.findByTestId("voice-sample-audio");
    fireEvent.change(screen.getByTestId("voice-language"), { target: { value: "it" } });
    await waitFor(() => expect(screen.queryByTestId("voice-sample-audio")).toBeNull());
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:sample");
  });

  it("counts the seconds while the box speaks", async () => {
    // A local sample can take 15 s on a cold Kokoro; "Speaking…" alone for
    // that long reads as a hang.
    stubAudio();
    // Keep the sample pending without making this test itself wait multiple
    // wall-clock seconds. Under full coverage the old 3.5 s real timeout left
    // less than 1.5 s for render + worker contention and hit Vitest's 5 s test
    // ceiling even though the counter was correct.
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.method === "POST" && input.toString() === "/setup-api/tts/sample") {
        return await new Promise<Response>(() => {});
      }
      return new Response(JSON.stringify(status()), { status: 200, headers: { "content-type": "application/json" } });
    }));
    render(<VoiceOutputPanel active />);
    const play = await screen.findByTestId("voice-play");
    // This test can run alone: wait for the provider's async translation chunk
    // instead of relying on an earlier test to have warmed the module cache.
    await screen.findByText("Where it is made");
    vi.useFakeTimers();
    fireEvent.click(play);
    expect(screen.getByText("Speaking… 0s")).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByText("Speaking… 1s")).toBeInTheDocument();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("says the sound was blocked rather than losing the sample, when the browser refuses to start it", async () => {
    // A browser that declines programmatic playback — Safari's rule once the
    // audio arrived after an await.
    stubAudio(() => Promise.reject(new Error("NotAllowedError")));
    mockFetch(status());
    render(<VoiceOutputPanel active />);
    fireEvent.click(await screen.findByTestId("voice-play"));
    expect(await screen.findByTestId("voice-autoplay-blocked")).toBeInTheDocument();
    // ...and the player is still there to press.
    expect(screen.getByTestId("voice-sample-audio")).toBeInTheDocument();
  });

  it("cannot play a sample with an engine the box does not have", async () => {
    // `choice: "cloud"` is a legacy value the panel honours, so the source can
    // be an engine whose own option is greyed out. Play used to ask the box
    // to speak with it anyway, and all it produced was a refusal to read.
    stubAudio();
    const s = status({ choice: "cloud" });
    s.engines[1] = engine({ id: "cloud", providerId: "openai", label: "Online voice", configured: false });
    mockFetch(s);
    render(<VoiceOutputPanel active />);
    const play = await screen.findByTestId("voice-play");
    expect(screen.getByTestId("voice-source")).toHaveValue("cloud");
    expect(play).toBeDisabled();
    fireEvent.click(play);
    await new Promise((r) => setTimeout(r, 20));
    expect(posts.filter((p) => p.url === "/setup-api/tts/sample")).toEqual([]);
    expect(screen.queryByTestId("voice-sample-audio")).toBeNull();
  });

  it("shows the box's refusal in its own words when it sent no code", async () => {
    stubAudio();
    mockFetch(status(), { sample: { status: 409, body: { error: "The cloud voice is not set up on this box." } } });
    render(<VoiceOutputPanel active />);
    fireEvent.click(await screen.findByTestId("voice-play"));
    expect(await screen.findByRole("alert")).toHaveTextContent("The cloud voice is not set up on this box.");
    expect(screen.queryByTestId("voice-sample-audio")).toBeNull();
  });

  it("says the box's reason in the owner's language when it sent a code, numbers included", async () => {
    // The memory guard: a fact about the box, with the figures the owner needs
    // to know how far off it is, translated from the code rather than shown in
    // the box's English.
    stubAudio();
    mockFetch(status(), { sample: { status: 502, body: { error: "The box is short of memory…", code: "local_memory", available: "2.4", needed: "3" } } });
    render(<VoiceOutputPanel active />);
    fireEvent.click(await screen.findByTestId("voice-play"));
    expect(await screen.findByRole("alert")).toHaveTextContent("short of memory for its voice right now (2.4 GB free, needs 3 GB)");
  });

  it("notes that the box's own voice is English only when another language is picked", async () => {
    mockFetch(status({ choice: "local", language: "es" }));
    render(<VoiceOutputPanel active />);
    expect(await screen.findByTestId("voice-local-english-only")).toBeInTheDocument();
  });

  it("moves the box itself when Auto resolves somewhere else, once, and says so while it does", async () => {
    const drifted = status({ drifted: true, activeProviderId: "tts-local-cli", activeEngine: "local" });
    const { release } = mockFetch(drifted, { answer: drifted, hold: true });
    render(<VoiceOutputPanel active />);
    await screen.findByTestId("voice-source");
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "select", choice: "auto" } }));
    // A write the owner did not ask for announces itself while it runs, and
    // only while it runs — the standing status text went on the owner's request.
    expect(await screen.findByTestId("voice-saving")).toHaveTextContent(/Restoring your Auto choice/);
    release();
    await waitFor(() => expect(screen.queryByTestId("voice-saving")).toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(posts.filter((p) => p.url === "/setup-api/tts")).toHaveLength(1);
  });

  it("keeps its last good reading when the box answers something that is not a status", async () => {
    mockFetch(status(), { answer: { engines: [] } });
    render(<VoiceOutputPanel active />);
    fireEvent.change(await screen.findByTestId("voice-voice"), { target: { value: "nova" } });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(screen.getByTestId("voice-voice")).toHaveValue("alloy");
  });
});

describe("status validation", () => {
  it("rejects a payload without the voice each engine speaks with", () => {
    const s = status() as Record<string, unknown>;
    expect(isVoiceStatus(s)).toBe(true);
    expect(isVoiceStatus({ ...s, voice: { local: "af_heart" } })).toBe(false);
    expect(isVoiceStatus({ ...s, language: null })).toBe(false);
  });

  it("rejects a payload whose engines are half a shape", () => {
    const s = status() as Record<string, unknown>;
    expect(isVoiceStatus({ ...s, engines: [{ id: "local" }] })).toBe(false);
  });

  it("accepts a status without the structured notice, and rejects a malformed one", () => {
    const s = status() as Record<string, unknown>;
    expect(isVoiceStatus({ ...s, disclosure: undefined })).toBe(true);
    expect(isVoiceStatus({ ...s, disclosure: null })).toBe(true);
    expect(isVoiceStatus({ ...s, disclosure: { kind: "maybe", providers: [] } })).toBe(false);
  });
  it("says, in amber, when the box settled on the default instead of the pick", async () => {
    mockFetch(status(), { answer: { ...status(), fallback: { requested: "local", reason: "not_installed" } } });
    render(<VoiceOutputPanel active />);
    const source = await screen.findByTestId("voice-source");
    fireEvent.change(source, { target: { value: "local" } });
    const notice = await screen.findByTestId("voice-fallback-notice");
    expect(notice).toHaveTextContent(/default voice/i);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("offers the spoken-replies switch off until the box says it is on", async () => {
    // Off by default (the owner's ruling, 2026-09-15): a status that carries
    // no `autoReply` at all — a server that predates the field — is read as
    // off too, never as on, and the flip the switch offers is the one that
    // turns it ON.
    mockFetch(status(), { answer: { ...status(), autoReply: true } });
    render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-auto-reply");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "autoReply", enabled: true } }));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  });

  it("shows the switch on when the box says so, and posts a flip", async () => {
    mockFetch(status({ autoReply: true }), { answer: { ...status(), autoReply: false } });
    const heard: unknown[] = [];
    const listener = (e: Event) => heard.push((e as CustomEvent).detail);
    window.addEventListener("clawbox:voice-settings-changed", listener);
    try {
      render(<VoiceOutputPanel active />);
      const toggle = await screen.findByTestId("voice-auto-reply");
      expect(toggle).toHaveAttribute("aria-checked", "true");
      fireEvent.click(toggle);
      await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "autoReply", enabled: false } }));
      await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
      // The chat is told the switch AND what the box can speak with, because it
      // decides both whether to speak and whether to offer the button at all.
      expect(heard).toHaveLength(1);
      expect(heard[0]).toMatchObject({ autoReply: false });
      expect((heard[0] as { engines?: unknown }).engines).toEqual(status().engines);
    } finally {
      window.removeEventListener("clawbox:voice-settings-changed", listener);
    }
  });

  /**
   * "Always speak by itself", under the switch it depends on: off by
   * default, and with spoken replies off there is no clip to play, so it is
   * greyed out and says why instead of offering a flip that does nothing.
   */
  it("offers auto-play off by default, greyed out and saying why while spoken replies are off", async () => {
    mockFetch(status());
    render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-auto-play-all");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toBeDisabled();
    expect(screen.getByTestId("voice-auto-play-all-hint")).toHaveTextContent(/Speak its answers/);
    expect(toggle).toHaveAccessibleDescription(/Speak its answers/);
    fireEvent.click(toggle);
    expect(posts).toEqual([]);
  });

  it("keeps auto-play's position while spoken replies are off, so turning them back on brings it back", async () => {
    mockFetch(status({ autoReply: false, autoPlayAll: true }));
    render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-auto-play-all");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toBeDisabled();
  });

  it("posts the auto-play flip once spoken replies are on, adopts the box's answer and tells the chat", async () => {
    mockFetch(status({ autoReply: true }), { answer: { ...status(), autoReply: true, autoPlayAll: true } });
    const heard: unknown[] = [];
    const listener = (e: Event) => heard.push((e as CustomEvent).detail);
    window.addEventListener("clawbox:voice-settings-changed", listener);
    try {
      render(<VoiceOutputPanel active />);
      const toggle = await screen.findByTestId("voice-auto-play-all");
      expect(toggle).not.toBeDisabled();
      expect(toggle).toHaveAttribute("aria-checked", "false");
      expect(screen.getByTestId("voice-auto-play-all-hint")).toHaveTextContent(/typed the question/);
      fireEvent.click(toggle);
      await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "autoPlayAll", enabled: true } }));
      await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
      // The open chat learns it with no reload: the same event `autoReply`
      // rides on, carrying both switches.
      expect(heard).toHaveLength(1);
      expect(heard[0]).toMatchObject({ autoReply: true, autoPlayAll: true });
    } finally {
      window.removeEventListener("clawbox:voice-settings-changed", listener);
    }
  });

  it("follows auto-play when it is moved somewhere else, and only when an event names it", async () => {
    mockFetch(status({ autoReply: true }));
    render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-auto-play-all");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:voice-settings-changed", { detail: { autoPlayAll: true } })); });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    // A writer that names only spoken replies leaves auto-play where it was.
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:voice-settings-changed", { detail: { autoReply: true } })); });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("voice-auto-reply")).toHaveAttribute("aria-checked", "true");
  });

  it("never lets a read that was out when a switch moved put the old position back", async () => {
    // What the box answers at the moment it is ASKED: the held read below
    // carries the state from before the change that lands while it waits.
    let server = status({ autoReply: true, autoPlayAll: false });
    let holdNextRead = false;
    let releaseRead: () => void = () => {};
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      if (input.toString() !== "/setup-api/tts") return json({});
      const answer = server;
      if (holdNextRead) {
        holdNextRead = false;
        await new Promise<void>((resolve) => { releaseRead = resolve; });
      }
      return json(answer);
    }));
    const { rerender } = render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-auto-play-all");
    expect(toggle).toHaveAttribute("aria-checked", "false");

    // The tab is shown again, and its fresh read is still out when auto-play
    // is turned on elsewhere — the box has taken it, and the event says so.
    holdNextRead = true;
    rerender(<I18nProvider><VoiceOutputPanel active={false} /></I18nProvider>);
    rerender(<I18nProvider><VoiceOutputPanel active /></I18nProvider>);
    server = status({ autoReply: true, autoPlayAll: true });
    act(() => {
      window.dispatchEvent(new CustomEvent("clawbox:voice-settings-changed", { detail: { autoReply: true, autoPlayAll: true } }));
    });
    expect(screen.getByTestId("voice-auto-play-all")).toHaveAttribute("aria-checked", "true");

    // The held read answers "off". It is older than the event and loses: the
    // panel asks the box again and keeps "on".
    await act(async () => {
      releaseRead();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(screen.getByTestId("voice-auto-play-all")).toHaveAttribute("aria-checked", "true");
  });

  it("refuses a status whose auto-play switch is not a boolean", () => {
    expect(isVoiceStatus(status({ autoPlayAll: true }))).toBe(true);
    expect(isVoiceStatus(status())).toBe(true);
    expect(isVoiceStatus(status({ autoPlayAll: "yes" }))).toBe(false);
  });

});

/**
 * "Say only the main point", the third switch on spoken replies: off by default
 * (off is exactly what the voice did before it existed — the whole reply is
 * spoken), owner-written through the same route, and greyed out under the
 * same rule as auto-play, because with spoken replies off there is nothing
 * spoken to shorten.
 */
describe("short spoken answers", () => {
  it("offers it off by default, greyed out and saying why while spoken replies are off", async () => {
    // A status from a server that predates the field carries no `shortSpoken`
    // at all, and reads as off — never as on.
    mockFetch(status());
    render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-short-spoken");
    expect(toggle).toHaveAttribute("role", "switch");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toBeDisabled();
    expect(screen.getByTestId("voice-short-spoken-hint")).toHaveTextContent(/Speak its answers/);
    expect(toggle).toHaveAccessibleDescription(/Speak its answers/);
    expect(await screen.findByText("Say only the main point")).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(posts).toEqual([]);
  });

  it("sits in the spoken-replies card, under auto-play", async () => {
    mockFetch(status({ autoReply: true }));
    render(<VoiceOutputPanel active />);
    const row = await screen.findByTestId("voice-short-spoken-row");
    const autoPlayRow = screen.getByTestId("voice-auto-play-all-row");
    expect(row.parentElement).toBe(autoPlayRow.parentElement);
    expect(row.parentElement).toContainElement(screen.getByTestId("voice-auto-reply"));
    expect(autoPlayRow.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps its position while spoken replies are off, so turning them back on brings it back", async () => {
    mockFetch(status({ autoReply: false, shortSpoken: true }));
    render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-short-spoken");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toBeDisabled();
  });

  it("posts the flip once spoken replies are on, adopts the box's answer and tells the chat", async () => {
    mockFetch(status({ autoReply: true }), { answer: { ...status(), autoReply: true, shortSpoken: true } });
    const heard: unknown[] = [];
    const listener = (e: Event) => heard.push((e as CustomEvent).detail);
    window.addEventListener("clawbox:voice-settings-changed", listener);
    try {
      render(<VoiceOutputPanel active />);
      const toggle = await screen.findByTestId("voice-short-spoken");
      expect(toggle).not.toBeDisabled();
      expect(toggle).toHaveAttribute("aria-checked", "false");
      expect(screen.getByTestId("voice-short-spoken-hint")).toHaveTextContent(/starts to speak sooner/);
      fireEvent.click(toggle);
      await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "shortSpoken", enabled: true } }));
      await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
      // The open chat learns it with no reload, on the event the other two
      // switches ride on — all three named, so none is left to a stale read.
      expect(heard).toHaveLength(1);
      expect(heard[0]).toMatchObject({ autoReply: true, autoPlayAll: false, shortSpoken: true });
      expect((heard[0] as { engines?: unknown }).engines).toEqual(status().engines);
    } finally {
      window.removeEventListener("clawbox:voice-settings-changed", listener);
    }
  });

  it("posts the flip back off, and leaves auto-play where it was", async () => {
    mockFetch(status({ autoReply: true, autoPlayAll: true, shortSpoken: true }), {
      answer: { ...status(), autoReply: true, autoPlayAll: true, shortSpoken: false },
    });
    render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-short-spoken");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "shortSpoken", enabled: false } }));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(screen.getByTestId("voice-auto-play-all")).toHaveAttribute("aria-checked", "true");
  });

  it("shows the box's refusal and keeps the switch where the box left it", async () => {
    // Owner-only on the route: without an owner session the box answers 403,
    // and the switch must not pretend the write landed.
    mockFetch(status({ autoReply: true }), { refuse: { status: 403, body: { error: "Only the owner can change this." } } });
    render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-short-spoken");
    fireEvent.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent("Only the owner can change this.");
    expect(toggle).toHaveAttribute("aria-checked", "false");
  });

  it("follows the switch when it is moved somewhere else, and only when an event names it", async () => {
    mockFetch(status({ autoReply: true }));
    render(<VoiceOutputPanel active />);
    const toggle = await screen.findByTestId("voice-short-spoken");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:voice-settings-changed", { detail: { shortSpoken: true } })); });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    // A writer from before the switch existed names only the other two, and
    // must not move it.
    act(() => {
      window.dispatchEvent(new CustomEvent("clawbox:voice-settings-changed", { detail: { autoReply: true, autoPlayAll: true } }));
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    // Nor does a value that is not a boolean.
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:voice-settings-changed", { detail: { shortSpoken: "no" } })); });
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  it("names it on the event the ffmpeg repair sends, too", async () => {
    mockFetch(status({ channels: { supportedOnEdition: true, voiceNoteReady: false }, autoReply: true, shortSpoken: true }), {
      install: '{"success":true}\n',
      after: status({ channels: { supportedOnEdition: true, voiceNoteReady: true }, autoReply: true, shortSpoken: true }),
    });
    const heard: unknown[] = [];
    const listener = (e: Event) => heard.push((e as CustomEvent).detail);
    window.addEventListener("clawbox:voice-settings-changed", listener);
    try {
      render(<VoiceOutputPanel active />);
      fireEvent.click(await screen.findByTestId("voice-channel-voice-notes-fix"));
      await waitFor(() => expect(heard).toHaveLength(1));
      expect(heard[0]).toMatchObject({ autoReply: true, shortSpoken: true });
      expect(screen.getByTestId("voice-short-spoken")).toHaveAttribute("aria-checked", "true");
    } finally {
      window.removeEventListener("clawbox:voice-settings-changed", listener);
    }
  });

  it("refuses a status whose short-answers switch is not a boolean", () => {
    expect(isVoiceStatus(status({ shortSpoken: true }))).toBe(true);
    expect(isVoiceStatus(status({ shortSpoken: false }))).toBe(true);
    expect(isVoiceStatus(status({ shortSpoken: null }))).toBe(true);
    expect(isVoiceStatus(status({ shortSpoken: "yes" }))).toBe(false);
    expect(isVoiceStatus(status({ shortSpoken: 1 }))).toBe(false);
  });

  it("is said in every locale the other voice switches are, never in English by default", () => {
    for (const locale of Object.keys(desktopTranslations) as (keyof typeof desktopTranslations)[]) {
      for (const key of ["settings.voice.shortSpoken", "settings.voice.shortSpokenHint"]) {
        const value = desktopTranslations[locale][key];
        expect(value, `${locale}["${key}"]`).toEqual(expect.any(String));
        expect(value.trim().length, `${locale}["${key}"]`).toBeGreaterThan(0);
        // English and Bulgarian say it in plainer words in Settings (settings-translations.ts).
        if (locale === "en" || locale === "bg") expect(translations[locale][key].length).toBeGreaterThan(0);
        else expect(translations[locale][key], `merged ${locale}["${key}"]`).toBe(value);
        if (locale !== "en") expect(value, `${locale}["${key}"] is still English`).not.toBe(desktopTranslations.en[key]);
      }
      // Beside the auto-play strings it mirrors, in the same table.
      expect(desktopTranslations[locale]["settings.voice.autoPlayAllNeedsSpokenReplies"], locale).toEqual(expect.any(String));
    }
  });
});

/**
 * A voice note on a channel is Opus and Kokoro speaks WAV, so a box without
 * ffmpeg answers every Telegram voice message in the CLOUD voice while every
 * screen still says it speaks for itself. That is the one state in this
 * feature nothing on the box could see.
 */
describe("channel voice notes", () => {
  const channels = (voiceNoteReady: boolean) => ({ channels: { supportedOnEdition: true, voiceNoteReady } });

  it("says which voice the channels will use, and offers the repair", async () => {
    mockFetch(status({ ...channels(false), autoReply: true }));
    render(<VoiceOutputPanel active />);
    const note = await screen.findByTestId("voice-channel-voice-notes");
    expect(note).toHaveTextContent(/cloud voice/i);
    expect(note).toHaveTextContent(/ffmpeg/);
    expect(screen.getByTestId("voice-channel-voice-notes-fix")).toBeInTheDocument();
  });

  it("says nothing when the box can send one, and nothing to a server that has never heard of the question", async () => {
    // An older server answers no `voiceNoteReady` at all; an amber warning
    // invented out of `undefined` would be worse than silence.
    mockFetch(status(channels(true)));
    render(<VoiceOutputPanel active />);
    await screen.findByTestId("voice-source");
    expect(screen.queryByTestId("voice-channel-voice-notes")).toBeNull();

    cleanup();
    mockFetch(status({ channels: { supportedOnEdition: true } }));
    render(<VoiceOutputPanel active />);
    await screen.findByTestId("voice-source");
    expect(screen.queryByTestId("voice-channel-voice-notes")).toBeNull();
  });

  it("keeps quiet while spoken replies are switched off", async () => {
    // Nothing speaks on a channel then, so which voice would have spoken is
    // not a fact the owner needs in amber.
    mockFetch(status({ ...channels(false), autoReply: false }));
    render(<VoiceOutputPanel active />);
    await screen.findByTestId("voice-auto-reply");
    expect(screen.queryByTestId("voice-channel-voice-notes")).toBeNull();
  });

  it("repairs it from here, and the line goes when the box can encode again", async () => {
    // The Local AI tab's Install only appears on a Kokoro that is MISSING, so
    // on a shipped box whose engine is installed this is the only route to the
    // fix — the same root step, which now asks apt for ffmpeg.
    mockFetch(status({ ...channels(false), autoReply: true }), {
      install: '{"status":"Installing the voice on this box (Kokoro)…"}\n{"success":true}\n',
      after: status({ ...channels(true), autoReply: true }),
    });
    render(<VoiceOutputPanel active />);
    fireEvent.click(await screen.findByTestId("voice-channel-voice-notes-fix"));
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts/install", body: {} }));
    // The box is re-read, so the amber line answers to the box rather than to
    // the button having been pressed.
    await waitFor(() => expect(screen.queryByTestId("voice-channel-voice-notes")).toBeNull());
  });

  it("follows a repair already running again when the tab reopens, instead of offering it as idle", async () => {
    // The install is a background task of the box: closing Settings left it
    // running, and pressing the button again would only have followed it.
    let ended = false;
    let finish!: () => void;
    const follow = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"taskId":"k1","kind":"voice-kokoro-install","status":"Installing…"}\n'));
        finish = () => {
          ended = true;
          controller.enqueue(new TextEncoder().encode('{"success":true,"taskId":"k1"}\n'));
          controller.close();
        };
      },
    });
    const running = {
      id: "k1", kind: "voice-kokoro-install", group: "g", title: "Installing the voice", meta: null, state: "running",
      steps: [{ id: "install", label: "Install Kokoro and register the voice", state: "running", weight: 1 }],
      status: "  Installing Kokoro TTS...", completed: null, total: null, startedAt: 1, updatedAt: 2, stepStartedAt: 1,
      finishedAt: null, error: null, result: null, log: [], logCount: 0, runner: "r", dismissed: false,
      cancellable: false, cancelRequested: false, unit: null, adoptedAt: null, label: "Kokoro", lanes: [], needs: null, queuedAt: null, queuedBehind: null, percent: null, etaSeconds: null,
    };
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === "/setup-api/background-jobs/tasks") return json({ tasks: [running] });
      if (url === "/setup-api/background-jobs/tasks/follow?id=k1") return new Response(follow, { status: 200 });
      if (url === "/setup-api/background-jobs/tasks?id=k1") return json({ task: running });
      if (init?.method === "POST") throw new Error(`no POST expected: ${url}`);
      return json(status({ ...channels(ended), autoReply: true }));
    }));
    render(<VoiceOutputPanel active />);

    const button = await screen.findByTestId("voice-channel-voice-notes-fix");
    await waitFor(() => expect(button).toBeDisabled());
    expect(await screen.findByTestId("voice-channel-voice-notes-task")).toHaveTextContent("Installing Kokoro TTS...");
    finish();
    await waitFor(() => expect(screen.queryByTestId("voice-channel-voice-notes")).toBeNull());
  });

  it("says the repair did not finish, rather than clearing the warning it did not fix", async () => {
    mockFetch(status({ ...channels(false), autoReply: true }), {
      install: '{"error":"The voice install did not finish."}\n',
    });
    render(<VoiceOutputPanel active />);
    fireEvent.click(await screen.findByTestId("voice-channel-voice-notes-fix"));
    await screen.findByTestId("voice-channel-voice-notes-failed");
    expect(screen.getByTestId("voice-channel-voice-notes")).toBeInTheDocument();
  });
});

describe("waking the voice on the box", () => {
  it("asks for the model as the owner picks 'This box', not once they press Play", async () => {
    // Kokoro's server stops itself after five idle minutes and the reload is
    // 13-19 s; the pick and the write that follows it cover most of that.
    mockFetch(status(), { answer: status({ choice: "local" }) });
    render(<VoiceOutputPanel active />);
    fireEvent.change(await screen.findByTestId("voice-source"), { target: { value: "local" } });
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts/warm", body: null }));
  });

  it("asks for nothing when the cloud voice is picked", async () => {
    mockFetch(status({ choice: "local", preferredEngine: "local" }), { answer: status() });
    render(<VoiceOutputPanel active />);
    fireEvent.change(await screen.findByTestId("voice-source"), { target: { value: "cloud" } });
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/tts", body: { action: "select", choice: "auto" } }));
    expect(posts.filter((p) => p.url === "/setup-api/tts/warm")).toEqual([]);
  });
});

describe("the cloud voice follows the ClawBox AI plan", () => {
  // A Free box: our token in the slot, no endpoint behind it — what the panel
  // showed as "Online voice — not available" after an upgrade to Max, until
  // the box restarted.
  const unarmed = () => {
    const s = status({ activeProviderId: "tts-local-cli", activeEngine: "local", preferredEngine: "local" });
    s.engines[1] = engine({
      id: "cloud", providerId: "openai", label: "Online voice", configured: false,
      detail: "The cloud voice comes with ClawBox AI Max, and this box is not set up to call one.",
    });
    return s;
  };
  const cloudOption = () =>
    screen.getByTestId("voice-source").querySelector('option[value="cloud"]') as HTMLOptionElement;

  let server: unknown;
  const stubBox = () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const body = input.toString() === "/setup-api/tts" ? server : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }));
  };

  it("reads the box again when the plan changes, and offers the cloud voice the new plan brings", async () => {
    server = unarmed();
    stubBox();
    render(<VoiceOutputPanel active />);
    await waitFor(() => expect(cloudOption()).toHaveTextContent("Online voice — not available"));
    expect(cloudOption()).toBeDisabled();

    server = status();
    act(() => { window.dispatchEvent(new Event("clawbox:clawai-plan-changed")); });
    await waitFor(() => expect(cloudOption()).not.toBeDisabled());
    expect(cloudOption()).toHaveTextContent(/^Online voice$/);
  });

  it("says the box is setting the voice up while it follows the plan, and looks again until it has", async () => {
    server = unarmed();
    stubBox();
    render(<VoiceOutputPanel active />);
    await waitFor(() => expect(cloudOption()).toHaveTextContent("Online voice — not available"));

    vi.useFakeTimers();
    try {
      // The poll recorded Max; the box is restarting its gateway to arm the voice.
      server = { ...unarmed(), cloudPending: true };
      await act(async () => {
        window.dispatchEvent(new Event("clawbox:clawai-plan-changed"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(cloudOption()).toHaveTextContent("Online voice — setting up for your plan…");
      expect(cloudOption()).toBeDisabled();

      // Armed: the next look finds the voice, with no event and no reopen.
      server = status();
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(cloudOption()).not.toBeDisabled();
      expect(cloudOption()).toHaveTextContent(/^Online voice$/);

      // And it stops looking once nothing is pending.
      const calls = vi.mocked(fetch).mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(vi.mocked(fetch).mock.calls.length).toBe(calls);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
