import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import LiveWallpapers from "@/components/settings/LiveWallpapers";
import { I18nProvider } from "@/lib/i18n";
import { PHONE_LAYOUT_MAX_WIDTH, runMobileBack } from "@/lib/mobile-back";

// "Make your own" (TASK-4163): what the dialog says while the AI works and when
// it cannot, and that a new one can be used only after its preview drew something.

const ROUTE = "/setup-api/live-wallpapers";
const PICTURE = "data:image/webp;base64,AAAA";
let own: { id: string; name: string }[] = [];
let asked: { body: { description: string }; signal: AbortSignal; finish: (status: number, body: unknown) => void }[] = [];
let kept: unknown[] = [];
let listStatus = 200;
let saving: Promise<void> | null = null;
const onPick = vi.fn();
const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, headers: new Headers(), json: async () => body });

beforeEach(() => {
  own = []; asked = []; kept = []; listStatus = 200; saving = null;
  onPick.mockReset();
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    if (String(input) !== ROUTE) return answer({});
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (init?.method === "POST") return new Promise((resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      asked.push({ body, signal: init.signal!, finish: (status, said) => resolve(answer(said, status)) });
    });
    if (init?.method === "PUT") { await saving; kept.push(body); own = [...own, { id: body.id, name: "slow waves" }]; }
    return answer(listStatus === 200 ? { wallpapers: own } : { code: "owner_only" }, listStatus);
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const by = (name: string) => screen.getByTestId(`make-live-${name}`) as HTMLButtonElement;
const says = (data: unknown, source: unknown = by("preview").querySelector("iframe")!.contentWindow) => act(() => { window.dispatchEvent(new MessageEvent("message", { data, origin: "null", source: source as Window })); });
async function open() {
  render(<I18nProvider><LiveWallpapers chosen="live:aurora" onPick={onPick} /></I18nProvider>);
  // The words come a moment after the first paint.
  fireEvent.click(await screen.findByRole("button", { name: "Make your own" }));
}
async function create(description = "slow waves") {
  fireEvent.change(by("description"), { target: { value: description } });
  fireEvent.click(by("create"));
  await waitFor(() => expect(asked.length).toBeGreaterThan(0));
}

describe("Make your own", () => {
  it("offers Use only once the preview has drawn, then keeps it and chooses it", async () => {
    await open();
    expect(by("create").disabled).toBe(true);
    await create();
    expect(asked[0].body).toEqual({ description: "slow waves" });
    expect(by("waiting").textContent).toMatch(/making the wallpaper/i);
    await act(async () => asked[0].finish(200, { id: "abc123" }));
    const frame = by("preview").querySelector("iframe")!;
    expect(frame.getAttribute("src")).toBe(`${ROUTE}?id=abc123`);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.style.pointerEvents).toBe("none");
    expect(screen.queryByTestId("make-live-use")).toBeNull();
    // Another window cannot speak for the preview.
    says({ clawboxWallpaper: { picture: PICTURE } }, window);
    expect(screen.queryByTestId("make-live-use")).toBeNull();
    says({ clawboxWallpaper: { picture: PICTURE } });
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.click(by("use"));
    await waitFor(() => expect(onPick).toHaveBeenCalledWith("own:abc123"));
    expect(kept).toEqual([{ id: "abc123", picture: PICTURE }]);
    expect(screen.queryByTestId("make-live-wallpaper")).toBeNull();
    expect(screen.getByRole("button", { name: "slow waves" })).toBeTruthy();
  });

  it("while it is being saved, neither Enter nor the phone's Back does anything", async () => {
    const width = window.innerWidth;
    window.innerWidth = PHONE_LAYOUT_MAX_WIDTH;
    try {
      let saved = () => {};
      saving = new Promise((resolve) => { saved = resolve; });
      await open();
      await create();
      await act(async () => asked[0].finish(200, { id: "abc123" }));
      says({ clawboxWallpaper: { picture: PICTURE } });
      fireEvent.click(by("use"));
      fireEvent.submit(screen.getByTestId("make-live-wallpaper").querySelector("form")!);
      act(() => { expect(runMobileBack()).toBe(true); });
      expect(asked).toHaveLength(1);
      expect(by("preview")).toBeTruthy();
      await act(async () => saved());
      await waitFor(() => expect(onPick).toHaveBeenCalledWith("own:abc123"));
      expect(screen.queryByTestId("make-live-wallpaper")).toBeNull();
    } finally {
      window.innerWidth = width;
    }
  });

  it("Enter while the preview is starting does not throw the new one away for another", async () => {
    await open();
    await create();
    await act(async () => asked[0].finish(200, { id: "abc123" }));
    fireEvent.submit(screen.getByTestId("make-live-wallpaper").querySelector("form")!);
    expect(asked).toHaveLength(1);
    expect(by("preview")).toBeTruthy();
  });

  it("says so when the page draws nothing, throws or never answers, and offers another try", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open();
    await create();
    await act(async () => asked[0].finish(200, { id: "a1" }));
    says({ clawboxWallpaper: { failed: true } });
    expect(by("failure").textContent).toMatch(/did not draw anything/i);
    expect(screen.queryByTestId("make-live-preview")).toBeNull();
    fireEvent.click(by("create"));
    await waitFor(() => expect(asked).toHaveLength(2));
    await act(async () => asked[1].finish(200, { id: "a2" }));
    expect(screen.queryByTestId("make-live-failure")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(by("failure").textContent).toMatch(/did not draw anything/i);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("keeps a finished one while the owner is in another tab, where its page does not draw", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await open();
    await create();
    await act(async () => asked[0].finish(200, { id: "a1" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.queryByTestId("make-live-failure")).toBeNull();
    hidden.mockRestore();
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(by("failure").textContent).toMatch(/did not draw anything/i);
  });

  it.each([
    ["not_linked", /no AI on this ClawBox/i], ["local_only", /Local-only AI is on/i], ["allowance", /allowance is used up/i], ["busy", /AI is busy/i], ["failed", /could not be made/i], ["full", /You have 12 wallpapers/i],
  ])("says %s in one sentence, and nothing changes", async (code, sentence) => {
    await open();
    await create();
    await act(async () => asked[0].finish(503, { code }));
    expect(by("failure").textContent).toMatch(sentence);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("can be cancelled while the AI works, and keeps what was typed", async () => {
    await open();
    await create();
    fireEvent.click(by("cancel"));
    expect(asked[0].signal.aborted).toBe(true);
    expect(screen.queryByTestId("make-live-waiting")).toBeNull();
    expect((screen.getByTestId("make-live-description") as HTMLInputElement).value).toBe("slow waves");
    fireEvent.click(by("cancel"));
    expect(screen.queryByTestId("make-live-wallpaper")).toBeNull();
  });

  it("with twelve kept it says so and makes no other", async () => {
    own = Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, name: `wall ${i}` }));
    await open();
    expect(by("failure").textContent).toMatch(/You have 12 wallpapers of your own/);
    expect(by("create").disabled).toBe(true);
  });

  it("is not offered to somebody the box does not let make one", async () => {
    listStatus = 403;
    render(<LiveWallpapers chosen="" onPick={onPick} />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId("live-wallpaper-make")).toBeNull();
    expect(screen.getAllByTestId("live-wallpaper-tile")).toHaveLength(11);
  });
});
