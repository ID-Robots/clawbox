import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@/tests/helpers/test-utils";
import UpdateWhatsNewPanel from "@/components/UpdateWhatsNewPanel";
import WhatsNewCard from "@/components/WhatsNewCard";
import { CLIP_TIMEOUT_MS } from "@/components/WhatsNewClip";
import { SHOWCASE_ADVANCE_MS } from "@/components/UpdateWhatsNewShowcase";
import { claimCallLine } from "@/lib/call/call-state";
import { _resetSpokenReplyPlaybackForTests, claimSpokenReply, releaseSpokenReply } from "@/lib/spoken-reply-playback";
import { releasePageUrl, updateWhatsNewPanel } from "@/lib/update-whats-new";
import { WHATS_NEW_HIGHLIGHTS, WHATS_NEW_RELEASE } from "@/lib/whats-new";

/**
 * TASK-4182: the highlights' short videos, on the What's new card and on the
 * update screen's showcase. Silent until the speaker button is pressed, and
 * the highlight's still wherever a clip cannot or may not play.
 */

// The catalogue's words are other tests' business: here the English floor and the keys do.
vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({ locale: "en", tableLocale: "en", localeResolved: true, setLocale: () => {}, t: (key: string) => key }),
}));

/** Three highlights: two with a clip (the first with captions), then one without. */
vi.mock("@/lib/whats-new", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/whats-new")>();
  const bare = (at: number) => ({ ...real.WHATS_NEW_HIGHLIGHTS[at], video: undefined });
  return {
    ...real,
    WHATS_NEW_HIGHLIGHTS: [
      { ...bare(0), video: "/whats-new/t/one.mp4", captions: "/whats-new/t/one.vtt" },
      { ...bare(1), video: "/whats-new/t/two.mp4" },
      bare(2),
    ],
  };
});

const [ONE, TWO, BARE] = WHATS_NEW_HIGHLIGHTS;
const TARGET = `${WHATS_NEW_RELEASE}.0`;

const speaker = () => screen.getByRole("button", { name: /Play with sound|whatsNew\.clipSound/ });
const noSpeaker = () => expect(screen.queryByRole("button", { name: /Play with sound|whatsNew\.clipSound/ })).toBeNull();

const PAUSE = /Pause the video|whatsNew\.clipPause/;
const PLAY = /Play the video|whatsNew\.clipPlay/;
const pauseButton = () => screen.getByRole("button", { name: PAUSE });
const playButton = () => screen.getByRole("button", { name: PLAY });
const noPauseButton = () => expect(screen.queryByRole("button", { name: new RegExp(`${PAUSE.source}|${PLAY.source}`) })).toBeNull();

function mountCard() {
  return render(<WhatsNewCard state={{ show: true, release: WHATS_NEW_RELEASE, version: TARGET, edition: "openclaw", cta: { paidFeatures: false, editionSwitch: null }, freeMonthCode: null }} onDismiss={() => {}} />);
}
function mountShow() {
  render(<UpdateWhatsNewPanel variant="grid" headingLevel="h3" panel={updateWhatsNewPanel({ version: TARGET, channel: null, source: "none", highlights: [], releaseUrl: releasePageUrl(TARGET) })} />);
  return screen.getByTestId("whats-new-showcase");
}
const slideVideo = () => screen.getByTestId("whats-new-slide").querySelector("video");
const stageVideo = () => screen.getByTestId("whats-new-showcase-stage").querySelector("video");
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
/** The first frame is there, as in a browser that could load the clip. */
const loads = (video: HTMLVideoElement | null) => { fireEvent.loadedData(video!); return video!; };

let hidden = false;
function hidePage() {
  hidden = true;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
}
function reduceMotion() {
  window.matchMedia = ((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)", media: query, addEventListener: () => {}, removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

/** The preference turned on while the page is open: call what it returns. */
function motionPreference() {
  let matches = false;
  const listeners = new Set<() => void>();
  window.matchMedia = ((query: string) => ({
    get matches() { return matches && query === "(prefers-reduced-motion: reduce)"; }, media: query,
    addEventListener: (_: string, listener: () => void) => { listeners.add(listener); },
    removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener); },
  })) as unknown as typeof window.matchMedia;
  return () => act(() => { matches = true; for (const listener of [...listeners]) listener(); });
}

const realMatchMedia = window.matchMedia;
let play: ReturnType<typeof vi.spyOn>;
let pause: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.matchMedia = realMatchMedia;
  _resetSpokenReplyPlaybackForTests();
});

describe("a highlight's clip on the What's new card", () => {
  it("plays muted and inline over today's picture, which is its poster; one without a clip is that picture alone", () => {
    mountCard();
    const video = slideVideo()!;
    expect(video).toHaveAttribute("src", ONE.video);
    expect(video).toHaveAttribute("poster", ONE.image);
    expect(video).toHaveAttribute("playsinline");
    expect([video.muted, video.loop]).toEqual([true, true]);
    expect(play).toHaveBeenCalledTimes(1);
    const track = video.querySelector("track")!;
    expect([track.getAttribute("src"), track.getAttribute("kind"), track.getAttribute("srclang"), track.getAttribute("label")]).toEqual([ONE.captions, "captions", "en", "English"]);
    expect(screen.getByTestId("whats-new-image")).toHaveAttribute("src", ONE.image);

    fireEvent.click(screen.getAllByTestId("whats-new-dot")[2]);
    expect(slideVideo()).toBeNull();
    noSpeaker();
    expect(screen.getByTestId("whats-new-image")).toHaveAttribute("src", BARE.image);
  });

  it("speaks only after a press on the speaker button, from the start, and still on the next highlight", () => {
    mountCard();
    const first = slideVideo()!;
    first.currentTime = 4;
    expect(speaker()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(speaker());
    expect(speaker()).toHaveAttribute("aria-pressed", "true");
    expect([first.muted, first.currentTime, first.loop]).toEqual([false, 0, false]);

    act(() => speaker().focus());
    pause.mockClear();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    // The clip left is stopped and let go of; the next one speaks, and the focus is on its speaker button.
    expect(pause.mock.contexts).toContain(first);
    expect(first.hasAttribute("src")).toBe(false);
    expect(slideVideo()).toHaveAttribute("src", TWO.video);
    expect(slideVideo()!.muted).toBe(false);
    expect(document.activeElement).toBe(speaker());

    fireEvent.click(speaker());
    expect(slideVideo()!.muted).toBe(true);
  });

  it("goes on silently once it has spoken to its end; one press plays it with its voice again, and the next highlight speaks", () => {
    mountCard();
    fireEvent.click(speaker());
    fireEvent.ended(slideVideo()!);
    expect([slideVideo()!.muted, slideVideo()!.loop]).toEqual([true, true]);
    expect(speaker()).toHaveAttribute("aria-pressed", "false");
    slideVideo()!.currentTime = 3;
    fireEvent.click(speaker());
    expect([slideVideo()!.muted, slideVideo()!.currentTime]).toEqual([false, 0]);

    fireEvent.ended(slideVideo()!);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(slideVideo()).toHaveAttribute("src", TWO.video);
    expect(slideVideo()!.muted).toBe(false);
  });

  it("stops loading the next highlight's clip when its slide is left", () => {
    const load = vi.mocked(HTMLMediaElement.prototype.load);
    mountCard();
    load.mockClear();
    fireEvent.click(screen.getAllByTestId("whats-new-dot")[2]);
    // The clip that was on show, and the one loaded ahead.
    expect(load.mock.contexts.filter((video) => !(video as HTMLVideoElement).hasAttribute("src"))).toHaveLength(2);
  });

  it("falls silent when the page is hidden, and stays silent once it is back", () => {
    mountCard();
    fireEvent.click(speaker());
    hidePage();
    expect(slideVideo()!.muted).toBe(true);
    expect(speaker()).toHaveAttribute("aria-pressed", "false");
    hidden = false;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(slideVideo()!.muted).toBe(true);
  });

  it("stops when the card closes", () => {
    const { unmount } = mountCard();
    fireEvent.click(speaker());
    const video = slideVideo()!;
    pause.mockClear();
    unmount();
    expect(pause.mock.contexts).toContain(video);
    expect(video.hasAttribute("src")).toBe(false);
  });

  it("does not speak over a call or a spoken answer", () => {
    mountCard();
    fireEvent.click(speaker());
    const answer = document.createElement("audio");
    act(() => claimSpokenReply(answer, "/reply.wav"));
    expect(slideVideo()!.muted).toBe(true);
    expect(speaker()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(speaker());
    expect(slideVideo()!.muted).toBe(true);
    // The answer over, it does not start again by itself.
    act(() => releaseSpokenReply(answer));
    expect(slideVideo()!.muted).toBe(true);

    fireEvent.click(speaker());
    expect(slideVideo()!.muted).toBe(false);
    let line: ReturnType<typeof claimCallLine> = null;
    act(() => { line = claimCallLine(); });
    expect(slideVideo()!.muted).toBe(true);
    act(() => line?.release());
  });

  it("is the picture again, without a word about it, when the clip fails", () => {
    mountCard();
    const text = document.body.textContent;
    fireEvent.error(slideVideo()!);
    expect(slideVideo()).toBeNull();
    noSpeaker();
    expect(screen.getByTestId("whats-new-image")).toHaveAttribute("src", ONE.image);
    expect(document.body.textContent).toBe(text);
    // Full screen too.
    fireEvent.click(screen.getByTestId("whats-new-expand"));
    expect(screen.getByTestId("whats-new-lightbox-image")).toHaveAttribute("src", ONE.fullImage);
  });

  it("gives a clip its whole time again when the owner comes back to the page, on the card and full screen", () => {
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    const backJustBeforeTheTimer = () => {
      hidePage();
      advance(CLIP_TIMEOUT_MS - 1);
      hidden = false;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      advance(CLIP_TIMEOUT_MS - 1);
    };
    mountCard();
    loads(slideVideo());
    backJustBeforeTheTimer();
    expect(slideVideo()).not.toBeNull();
    fireEvent.click(screen.getByTestId("whats-new-expand"));
    backJustBeforeTheTimer();
    expect(screen.getByTestId("whats-new-lightbox-video")).toBeInTheDocument();
  });

  it("waits for a press where the browser plays nothing by itself: the picture, its speaker button, and the controls full screen", async () => {
    play.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    mountCard();
    await act(async () => {});
    expect(slideVideo()).toBeNull();
    fireEvent.click(speaker());
    expect(slideVideo()!.muted).toBe(false);
    fireEvent.ended(slideVideo()!);
    expect(slideVideo()).toBeNull();
    play.mockClear();
    fireEvent.click(screen.getByTestId("whats-new-expand"));
    expect(screen.getByTestId<HTMLVideoElement>("whats-new-lightbox-video").controls).toBe(true);
    expect(play).not.toHaveBeenCalled();
  });

  it("shows the clip full screen with the browser's controls, the card's own one silent under it", () => {
    mountCard();
    fireEvent.click(speaker());
    pause.mockClear();
    fireEvent.click(screen.getByTestId("whats-new-expand"));
    expect(slideVideo()!.muted).toBe(true);
    expect(pause.mock.contexts).toContain(slideVideo());
    const large = screen.getByTestId<HTMLVideoElement>("whats-new-lightbox-video");
    expect(large).toHaveAttribute("src", ONE.video);
    expect([large.controls, large.muted]).toEqual([true, true]);
    expect(play.mock.contexts.at(-1)).toBe(large);
    // A press on the video is its controls'; its sound is off with the page.
    fireEvent.click(large);
    large.muted = false;
    fireEvent(large, new Event("volumechange"));
    expect(large.muted).toBe(false);
    hidePage();
    expect(large.muted).toBe(true);
  });

  it("full screen too gives way to its picture when it stands still, but not while it is paused", () => {
    const paused = vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(true);
    mountCard();
    fireEvent.click(screen.getByTestId("whats-new-expand"));
    advance(CLIP_TIMEOUT_MS * 3);
    const large = screen.getByTestId("whats-new-lightbox-video");
    paused.mockReturnValue(false);
    fireEvent.play(large);
    advance(CLIP_TIMEOUT_MS - 1);
    fireEvent.timeUpdate(large);
    advance(CLIP_TIMEOUT_MS - 1);
    expect(large).toBeInTheDocument();
    advance(1);
    expect(screen.getByTestId("whats-new-lightbox-image")).toHaveAttribute("src", ONE.fullImage);
  });

  it("with reduced motion shows the picture until the speaker button is pressed, and again on the next highlight", () => {
    reduceMotion();
    mountCard();
    expect(slideVideo()).toBeNull();
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(speaker());
    expect(slideVideo()!.muted).toBe(false);
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getAllByTestId("whats-new-dot")[1]);
    expect(slideVideo()).toBeNull();
    fireEvent.click(screen.getByTestId("whats-new-expand"));
    expect(screen.getByTestId("whats-new-lightbox-video")).toHaveAttribute("poster", TWO.fullImage);
    expect(play).toHaveBeenCalledTimes(1);
  });
});

describe("the pause button on the What's new card", () => {
  it("stops the clip and its voice where it is, and plays it on from there", () => {
    mountCard();
    const video = loads(slideVideo());
    fireEvent.click(speaker());
    video.currentTime = 4;
    pause.mockClear();
    play.mockClear();
    fireEvent.click(pauseButton());
    expect(pause.mock.contexts).toEqual([video]);
    // The browser tells of the pause: it is the owner's, and the sound stays theirs.
    fireEvent.pause(video);
    expect(speaker()).toHaveAttribute("aria-pressed", "true");
    expect(play).not.toHaveBeenCalled();

    fireEvent.click(playButton());
    expect(play.mock.contexts).toEqual([video]);
    expect([video.currentTime, video.muted]).toEqual([4, false]);
    expect(pauseButton()).toBeInTheDocument();
  });

  it("is started again by neither the timer, the return to the page nor the speaker button", () => {
    mountCard();
    const video = loads(slideVideo());
    video.currentTime = 4;
    fireEvent.click(pauseButton());
    play.mockClear();
    advance(CLIP_TIMEOUT_MS * 3);
    hidePage();
    hidden = false;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    advance(CLIP_TIMEOUT_MS * 3);
    fireEvent.click(speaker());
    expect(video.muted).toBe(false);
    fireEvent.click(speaker());
    fireEvent.click(speaker());
    expect(play).not.toHaveBeenCalled();
    expect(slideVideo()).toBe(video);

    // The sound came on meanwhile: the clip still goes on from its place, and now speaks.
    fireEvent.click(playButton());
    expect(play).toHaveBeenCalledTimes(1);
    expect([video.currentTime, video.muted]).toEqual([4, false]);
  });

  it("holds the next highlights too, however slowly they load, until play is pressed; the focus stays on it", () => {
    mountCard();
    act(() => pauseButton().focus());
    fireEvent.click(pauseButton());
    play.mockClear();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(slideVideo()).toHaveAttribute("src", TWO.video);
    expect(document.activeElement).toBe(playButton());
    advance(CLIP_TIMEOUT_MS * 3);
    expect(slideVideo()).not.toBeNull();
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(playButton());
    expect(play.mock.contexts).toEqual([slideVideo()]);
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(play.mock.contexts.at(-1)).toBe(slideVideo());
    expect(pauseButton()).toBeInTheDocument();
  });

  it("holds the clip full screen as well, and it is where it was after that", () => {
    mountCard();
    const video = loads(slideVideo());
    video.currentTime = 4;
    fireEvent.click(pauseButton());
    play.mockClear();
    fireEvent.click(screen.getByTestId("whats-new-expand"));
    expect(screen.getByTestId<HTMLVideoElement>("whats-new-lightbox-video").controls).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "whatsNew.closeFullscreen" }));
    expect(play).not.toHaveBeenCalled();
    fireEvent.click(playButton());
    expect(video.currentTime).toBe(4);
  });

  it("offers to pause again when a media key plays the clip on", () => {
    mountCard();
    fireEvent.click(pauseButton());
    const video = slideVideo()!;
    Object.defineProperty(video, "paused", { value: false });
    fireEvent.play(video);
    expect(pauseButton()).toBeInTheDocument();
  });

  it.each([["the card", mountCard, slideVideo], ["the update screen", mountShow, stageVideo]])("is not undone on %s by the news of a start that came before it", (_, mount, video) => {
    mount();
    fireEvent.click(pauseButton());
    play.mockClear();
    // The browser tells of a start a moment later: by now the clip stands.
    Object.defineProperty(video()!, "paused", { value: true });
    fireEvent.play(video()!);
    expect(playButton()).toBeInTheDocument();
    expect(play).not.toHaveBeenCalled();
  });

  it("does not cover the captions: they keep to the left of the clip's buttons", () => {
    mountCard();
    const track = slideVideo()!.querySelector("track")!;
    const cue = { position: "auto", size: 100 };
    Object.defineProperty(track, "track", { value: { cues: [cue] } });
    fireEvent.load(track);
    expect(cue).toEqual({ position: 30, size: 60 });
  });

  it("is not there without a clip or once the clip failed", () => {
    mountCard();
    fireEvent.error(slideVideo()!);
    noPauseButton();
    fireEvent.click(screen.getAllByTestId("whats-new-dot")[2]);
    noPauseButton();
    fireEvent.click(screen.getAllByTestId("whats-new-dot")[1]);
    expect(pauseButton()).toBeInTheDocument();
  });

  it("is not there with reduced motion, where the speaker button starts and stops the clip", () => {
    reduceMotion();
    mountCard();
    noPauseButton();
    fireEvent.click(speaker());
    expect(slideVideo()).not.toBeNull();
    noPauseButton();
    fireEvent.click(speaker());
    expect(slideVideo()).toBeNull();
  });
});

describe("a paused clip when reduced motion is turned on", () => {
  it.each([["the card", mountCard, slideVideo], ["the update screen", mountShow, stageVideo]])("gives way to its still on %s, and one press plays it with its voice", (_, mount, video) => {
    const reduce = motionPreference();
    mount();
    fireEvent.click(speaker());
    fireEvent.click(pauseButton());
    play.mockClear();
    reduce();
    expect(play).not.toHaveBeenCalled();
    expect(video()).toBeNull();
    fireEvent.click(speaker());
    expect(play.mock.contexts).toEqual([video()]);
    expect(video()!.muted).toBe(false);
  });
});

describe("the pause button on the update screen", () => {
  it("holds the clip and the show with it, and lets both go on from there", () => {
    const show = mountShow();
    const video = loads(stageVideo());
    video.currentTime = 4;
    act(() => pauseButton().focus());
    fireEvent.click(pauseButton());
    expect(pause.mock.contexts).toContain(video);
    play.mockClear();
    advance(CLIP_TIMEOUT_MS * 3);
    fireEvent.click(speaker());
    expect(play).not.toHaveBeenCalled();
    expect(show).toHaveAttribute("data-index", "0");

    fireEvent.click(playButton());
    expect(play.mock.contexts).toEqual([video]);
    expect([video.currentTime, video.muted]).toEqual([4, false]);
    // The focus is still on the button, and does not hold the show.
    fireEvent.ended(video);
    advance(0);
    expect(show).toHaveAttribute("data-index", "1");
    expect(document.activeElement).toBe(pauseButton());
  });

  it("stays on a clip paused after it ended while the show was held, until play is pressed", () => {
    const show = mountShow();
    const video = loads(stageVideo());
    const tab = within(show).getAllByRole("tab")[0];
    fireEvent.click(speaker());
    act(() => tab.focus());
    expect(show).toHaveAttribute("data-paused", "true");
    fireEvent.ended(video);
    fireEvent.click(pauseButton());
    act(() => tab.blur());
    expect(show).toHaveAttribute("data-paused", "false");
    advance(CLIP_TIMEOUT_MS * 3);
    expect(show).toHaveAttribute("data-index", "0");

    fireEvent.click(playButton());
    fireEvent.ended(video);
    advance(0);
    expect(show).toHaveAttribute("data-index", "1");
  });

  it("holds the next clips too, and is not there without a clip or once it failed", () => {
    const show = mountShow();
    fireEvent.click(pauseButton());
    play.mockClear();
    fireEvent.click(within(show).getAllByRole("tab")[1]);
    expect(playButton()).toBeInTheDocument();
    expect(play).not.toHaveBeenCalled();
    fireEvent.error(stageVideo()!);
    noPauseButton();
    fireEvent.click(within(show).getAllByRole("tab")[2]);
    noPauseButton();
  });

  it("has a clip left while it played back at its top, and one left paused where it was", () => {
    const show = mountShow();
    const tab = (at: number) => fireEvent.click(within(show).getAllByRole("tab")[at]);
    const video = loads(stageVideo());
    video.currentTime = 4;
    tab(1);
    fireEvent.click(pauseButton());
    play.mockClear();
    tab(0);
    expect(stageVideo()).toBe(video);
    expect(play).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(0);

    video.currentTime = 3;
    tab(1);
    tab(0);
    expect(video.currentTime).toBe(3);
    fireEvent.click(playButton());
    expect(play.mock.contexts).toEqual([video]);
    expect(video.currentTime).toBe(3);
  });

  it("is not there with reduced motion", () => {
    reduceMotion();
    mountShow();
    noPauseButton();
    fireEvent.click(speaker());
    expect(stageVideo()).not.toBeNull();
    noPauseButton();
  });
});

describe("a highlight's clip on the update screen", () => {
  it("plays muted over today's screenshot, its poster, and loads the next one only", () => {
    const show = mountShow();
    const video = stageVideo()!;
    expect(video).toHaveAttribute("src", ONE.video);
    expect(video).toHaveAttribute("poster", ONE.fullImage);
    expect(video.muted).toBe(true);
    expect(within(show).getByTestId("update-whats-new-image")).toHaveAttribute("src", ONE.fullImage);
    expect([...show.querySelectorAll("video")].map((v) => v.getAttribute("src"))).toEqual([ONE.video, TWO.video]);
    // Only the one on show plays.
    expect(play.mock.contexts).toEqual([video]);

    fireEvent.click(within(show).getAllByRole("tab")[2]);
    expect(stageVideo()).toBeNull();
    noSpeaker();
    expect(within(show).getByTestId("update-whats-new-image")).toHaveAttribute("src", BARE.fullImage);
  });

  it("turns once the clip has ended, never in the middle of it, and keeps the clip for the next round", () => {
    const show = mountShow();
    const first = loads(stageVideo());
    advance(CLIP_TIMEOUT_MS * 3);
    expect(show).toHaveAttribute("data-index", "0");
    fireEvent.ended(first);
    advance(0);
    expect(show).toHaveAttribute("data-index", "1");
    expect(first).toHaveAttribute("src", ONE.video);
    expect(first.isConnected).toBe(true);
  });

  it("turns after a clip that ended while the focus held it, also when its own chip is pressed again", () => {
    const show = mountShow();
    const first = loads(stageVideo());
    const chip = within(show).getAllByRole("tab")[0];
    act(() => chip.focus());
    fireEvent.click(speaker());
    fireEvent.ended(first);
    fireEvent.click(chip);
    act(() => chip.focus());
    expect(show).toHaveAttribute("data-index", "0");
    act(() => chip.blur());
    advance(0);
    expect(show).toHaveAttribute("data-index", "1");
  });

  it("does not give up a clip whose restart was cut short by the show turning", async () => {
    const show = mountShow();
    loads(stageVideo());
    let cut: (reason: DOMException) => void = () => {};
    play.mockImplementationOnce(() => new Promise<void>((_, reject) => { cut = reject; }));
    advance(CLIP_TIMEOUT_MS);
    const [one, two] = within(show).getAllByRole("tab");
    fireEvent.click(two);
    await act(async () => cut(new DOMException("paused", "AbortError")));
    fireEvent.click(one);
    expect(stageVideo()).toHaveAttribute("src", ONE.video);
  });

  it("keeps a clip that plays when its screenshot cannot be loaded, and is the text alone once that fails too", () => {
    const show = mountShow();
    const first = loads(stageVideo());
    fireEvent.error(within(show).getByTestId("update-whats-new-image"));
    expect(stageVideo()).toBe(first);
    expect(speaker()).toBeInTheDocument();
    fireEvent.error(first);
    expect(screen.queryByTestId("whats-new-showcase-stage")).toBeNull();
    noSpeaker();
  });

  it("says a highlight's text once when its screenshot failed and its clip waits for a press", () => {
    reduceMotion();
    const show = mountShow();
    fireEvent.error(within(show).getByTestId("update-whats-new-image"));
    expect(screen.getByTestId("whats-new-showcase-stage")).toHaveAttribute("data-view", "points");
    expect(show.querySelector(".wns-body")).toHaveClass("sr-only");
    fireEvent.click(speaker());
    expect(show.querySelector(".wns-body")).not.toHaveClass("sr-only");
  });

  it("keeps the focus in the show when it goes on to a highlight without a speaker button, and still goes on", () => {
    const show = mountShow();
    fireEvent.click(within(show).getAllByRole("tab")[1]);
    const second = loads(stageVideo());
    act(() => speaker().focus());
    fireEvent.click(speaker());
    fireEvent.ended(second);
    advance(0);
    expect(show).toHaveAttribute("data-index", "2");
    noSpeaker();
    expect(document.activeElement).toBe(within(show).getByRole("tabpanel"));
    advance(SHOWCASE_ADVANCE_MS);
    expect(show).toHaveAttribute("data-index", "0");
  });

  it("starts a clip the system paused again, and gives way to the screenshot when it may not", async () => {
    mountShow();
    const first = loads(stageVideo());
    play.mockClear();
    advance(CLIP_TIMEOUT_MS);
    expect(play.mock.contexts).toEqual([first]);
    play.mockRejectedValueOnce(new DOMException("no", "AbortError"));
    advance(CLIP_TIMEOUT_MS);
    await act(async () => {});
    expect(stageVideo()).toBeNull();
  });

  it("repeats a silent clip while the pointer holds the show", () => {
    const show = mountShow();
    const first = loads(stageVideo());
    fireEvent.mouseEnter(show);
    expect(first.loop).toBe(true);
    fireEvent.mouseLeave(show);
    expect(first.loop).toBe(false);
  });

  it("speaks after a press, goes on to the next highlight at the clip's end with the sound still on, and stops the one it left", () => {
    const show = mountShow();
    const first = loads(stageVideo());
    // The pointer is on the button and the focus in it, and neither holds the show.
    fireEvent.mouseEnter(show);
    act(() => speaker().focus());
    fireEvent.click(speaker());
    expect(first.muted).toBe(false);
    advance(CLIP_TIMEOUT_MS * 3);
    expect(show).toHaveAttribute("data-index", "0");
    fireEvent.ended(first);
    advance(0);
    expect(show).toHaveAttribute("data-index", "1");
    expect(first.muted).toBe(true);
    expect(pause.mock.contexts).toContain(first);
    expect(stageVideo()).toHaveAttribute("src", TWO.video);
    expect(stageVideo()!.muted).toBe(false);
    expect(document.activeElement).toBe(speaker());
    hidePage();
    expect([...show.querySelectorAll("video")].every((v) => v.muted)).toBe(true);
  });

  it("is today's screenshot, and nothing else, when a clip fails or stalls, and the show goes on", () => {
    const show = mountShow();
    const picture = within(show).getByTestId("update-whats-new-image");
    fireEvent.error(stageVideo()!);
    expect(stageVideo()).toBeNull();
    noSpeaker();
    // The very same picture: nothing is asked of a box that is down.
    expect(within(show).getByTestId("update-whats-new-image")).toBe(picture);
    expect(show.textContent).not.toMatch(/error|fail|could not/i);
    fireEvent.click(within(show).getAllByRole("tab")[1]);
    expect(stageVideo()).not.toBeNull();
    advance(CLIP_TIMEOUT_MS);
    expect(stageVideo()).toBeNull();
  });

  it("gives way to the screenshot when a clip stops in the middle, and plays on silently when the browser refuses the sound", async () => {
    mountShow();
    const first = loads(stageVideo());
    play.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    fireEvent.click(speaker());
    await act(async () => {});
    expect(first.muted).toBe(true);
    expect(speaker()).toHaveAttribute("aria-pressed", "false");
    vi.spyOn(first, "paused", "get").mockReturnValue(false);
    advance(CLIP_TIMEOUT_MS - 1);
    fireEvent.timeUpdate(first);
    advance(CLIP_TIMEOUT_MS - 1);
    expect(stageVideo()).toBe(first);
    advance(1);
    expect(stageVideo()).toBeNull();
  });

  it("goes on turning over the screenshots where the browser plays nothing by itself, and plays a clip on a press", async () => {
    play.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    const show = mountShow();
    await act(async () => {});
    expect(stageVideo()).toBeNull();
    expect(within(show).getByTestId("update-whats-new-image")).toHaveAttribute("src", ONE.fullImage);
    advance(SHOWCASE_ADVANCE_MS);
    expect(show).toHaveAttribute("data-index", "1");
    fireEvent.click(speaker());
    expect(stageVideo()!.muted).toBe(false);
  });

  it("with reduced motion loads and plays nothing before a press, and goes back to the screenshot at the end", () => {
    reduceMotion();
    const show = mountShow();
    expect(show.querySelector("video")).toBeNull();
    fireEvent.click(speaker());
    const video = loads(stageVideo());
    expect(video.muted).toBe(false);
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.ended(video);
    expect(show.querySelector("video")).toBeNull();
    expect(show).toHaveAttribute("data-index", "0");
    advance(60_000);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("one clip on the page speaks at a time", () => {
    mountShow();
    fireEvent.click(speaker());
    mountCard();
    fireEvent.click(within(screen.getByTestId("whats-new-card")).getByRole("button", { name: "whatsNew.clipSound" }));
    expect(slideVideo()!.muted).toBe(false);
    expect(stageVideo()!.muted).toBe(true);
  });
});
