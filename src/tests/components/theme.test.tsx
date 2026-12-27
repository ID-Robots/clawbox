import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_SCRIPT, THEME_STORAGE_KEY } from "@/lib/look";

/** One theme for the whole of ClawBox: dark until chosen otherwise, kept in this browser and, for the person, on the box. */
let deviceIsLight = false;
let deviceChanged: () => void = () => {};
const answer = vi.fn();
const shown = () => document.documentElement.dataset.deskTheme;
const fresh = async () => { vi.resetModules(); return import("@/lib/theme"); };
/** What the head's script makes of a page sent in dark. */
const firstPaint = () => { document.documentElement.dataset.deskTheme = "dark"; new Function(THEME_SCRIPT)(); return shown(); };

beforeEach(() => {
  window.localStorage.clear();
  deviceIsLight = false;
  vi.stubGlobal("matchMedia", () => ({ get matches() { return deviceIsLight; }, addEventListener: (_: string, fn: () => void) => { deviceChanged = fn; }, removeEventListener: () => {} }));
  answer.mockReset().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", answer);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete document.documentElement.dataset.deskTheme; });

describe("the theme", () => {
  it("is dark on a fresh start, and a pick changes the page at once and is kept in both places", async () => {
    const { useTheme } = await fresh();
    const { result } = renderHook(() => useTheme());
    expect(result.current[0]).toBe("dark");
    expect(shown()).toBe("dark");
    act(() => result.current[1]("light"));
    expect(shown()).toBe("light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(answer).toHaveBeenCalledWith("/setup-api/preferences", expect.objectContaining({ method: "POST", body: '{"ui_theme":"light"}' }));
  });

  it("follows the device when asked to, also when the device changes its mind", async () => {
    const { useTheme } = await fresh();
    const { result } = renderHook(() => useTheme());
    act(() => result.current[1]("system"));
    expect(shown()).toBe("dark");
    deviceIsLight = true;
    act(() => deviceChanged());
    expect(shown()).toBe("light");
  });

  it("takes what the box remembers for the person, but never over a pick made since", async () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    const { loadTheme, readTheme, writeTheme } = await fresh();
    // Somebody else's copy in this browser: this person never picked, so theirs is dark.
    await loadTheme();
    expect(readTheme()).toBe("dark");
    answer.mockResolvedValueOnce(new Response("no", { status: 401 }));
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    await loadTheme();
    expect(readTheme()).toBe("light");
    writeTheme("system");
    answer.mockResolvedValueOnce(new Response('{"ui_theme":"dark"}'));
    await loadTheme();
    expect(readTheme()).toBe("system");
  });

  it("keeps a pick made in another tab over an answer this one was still waiting for", async () => {
    const { loadTheme, readTheme, useTheme } = await fresh();
    renderHook(() => useTheme());
    let say: (answer: Response) => void = () => {};
    answer.mockReturnValueOnce(new Promise<Response>((done) => { say = done; }));
    const asked = loadTheme();
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: "light" })); });
    say(new Response('{"ui_theme":"dark"}'));
    await asked;
    expect(readTheme()).toBe("light");
    expect(shown()).toBe("light");
  });

  it("sends the picks one after another, so the last one is what the box keeps", async () => {
    const { writeTheme } = await fresh();
    const sent = () => answer.mock.calls.map(([, init]) => (init as RequestInit).body);
    let done: (answer: Response) => void = () => {};
    answer.mockReturnValueOnce(new Promise<Response>((resolve) => { done = resolve; }));
    writeTheme("light");
    writeTheme("system");
    writeTheme("dark");
    expect(sent()).toEqual(['{"ui_theme":"light"}']);
    done(new Response("{}"));
    // The one in between was never the answer.
    await vi.waitFor(() => expect(sent()).toEqual(['{"ui_theme":"light"}', '{"ui_theme":"dark"}']));
  });

  it("says when the box did not take the pick, until it does", async () => {
    const { useTheme } = await fresh();
    const { result } = renderHook(() => useTheme());
    answer.mockResolvedValueOnce(new Response('{"error":"full"}', { status: 400 }));
    act(() => result.current[1]("light"));
    await waitFor(() => expect(result.current[2]).toBe(true));
    expect(shown()).toBe("light");
    act(() => result.current[1]("light"));
    await waitFor(() => expect(result.current[2]).toBe(false));
    answer.mockRejectedValueOnce(new TypeError("offline"));
    act(() => result.current[1]("dark"));
    await waitFor(() => expect(result.current[2]).toBe(true));
  });

  it("takes its listener off the very object it put it on", async () => {
    const on: object[] = [], off: object[] = [];
    vi.stubGlobal("matchMedia", () => { const query = { matches: false, addEventListener: () => { on.push(query); }, removeEventListener: () => { off.push(query); } }; return query; });
    const { useTheme } = await fresh();
    renderHook(() => useTheme()).unmount();
    expect(on).toHaveLength(1);
    expect(off[0]).toBe(on[0]);
  });

  it("is on the page before the first paint", () => {
    expect(firstPaint()).toBe("dark");
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    expect(firstPaint()).toBe("light");
    window.localStorage.setItem(THEME_STORAGE_KEY, "system");
    expect(firstPaint()).toBe("dark");
    deviceIsLight = true;
    expect(firstPaint()).toBe("light");
  });
});
