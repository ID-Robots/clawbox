import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Mascot, { WAKE_REMINDER_MS } from "@/components/Mascot";
import { setWakePage, type WakeListening } from "@/lib/call/wake-listen";
import * as kv from "@/lib/client-kv";
import * as bg from "@/lib/translations-generated/bg";
import * as en from "@/lib/translations-generated/en";
import * as ja from "@/lib/translations-generated/ja";
import * as zh from "@/lib/translations-generated/zh";

/** The crab's reminder that this page listens for the wake phrase (TASK-4244). */

const TABLES = { bg, en, ja, zh };
let locale: keyof typeof TABLES;
vi.mock("@/lib/i18n", () => ({
  useT: () => ({ t: (key: string) => (Object.values(TABLES[locale])[0] as Record<string, string>)[key] ?? key, locale, localeResolved: true }),
}));

const LINE = "Listening for “Hey Mycroft”";
const bubble = () => document.querySelector("[data-speech]")?.textContent ?? "";
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const page = (listening: WakeListening, phrase = "Hey Mycroft") => act(() => setWakePage({ on: true, listening, phrase }));
const crab = () => document.querySelector("[data-mascot]")!;
/** A tap: the crab says a line of its own for three seconds. */
const tap = () => { fireEvent.keyDown(crab(), { key: "Enter" }); };

beforeEach(() => {
  locale = "en";
  vi.useFakeTimers();
  // The crab stands, and has nothing to say by itself.
  vi.spyOn(Math, "random").mockReturnValue(0.99);
  window.localStorage.clear();
  kv.remove("clawbox-mascot-sleep");
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async () => Response.json({ supported: false }));
  setWakePage({ on: false, listening: "off", phrase: "" });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function desktop(props: Parameters<typeof Mascot>[0] = {}) {
  const view = render(<Mascot {...props} />);
  await pass(10);
  expect(crab()).toBeTruthy();
  return view;
}

describe("the crab's reminder that the page listens", () => {
  it("comes soon after the listening starts, goes by itself, and comes back only after minutes", async () => {
    await desktop();
    page("listening");
    await pass(3_000);
    expect(bubble()).toBe(LINE);
    await pass(5_000);
    expect(bubble()).toBe("");
    await pass(WAKE_REMINDER_MS - 8_000);
    expect(bubble()).toBe("");
    await pass(3_000);
    expect(bubble()).toBe(LINE);
  });

  it("never comes while the page does not listen, whatever the switch says", async () => {
    await desktop();
    const others: WakeListening[] = ["off", "starting", "press", "insecure", "denied", "no_mic", "mic_busy", "silent", "no_model", "failed"];
    for (const listening of others) {
      page(listening);
      await pass(WAKE_REMINDER_MS + 3_000);
      expect(bubble(), listening).toBe("");
    }
  });

  it("goes at once when the listening stops, and no timer of it is left", async () => {
    await desktop();
    page("listening");
    await pass(3_000);
    page("off");
    expect(bubble()).toBe("");
    // Stopped before the first one came, too.
    page("listening");
    await pass(1_000);
    page("failed");
    await pass(2 * WAKE_REMINDER_MS);
    expect(bubble()).toBe("");
  });

  it("names the phrase chosen now, and the old one never again", async () => {
    await desktop();
    page("listening");
    await pass(3_000);
    page("starting", "Hey Jarvis");
    expect(bubble()).toBe("");
    page("listening", "Hey Jarvis");
    const seen = new Set<string>();
    for (let s = 0; s < 2 * WAKE_REMINDER_MS / 1000; s += 1) { await pass(1_000); seen.add(bubble()); }
    expect([...seen].sort()).toEqual(["", "Listening for “Hey Jarvis”"]);
  });

  it("is skipped, not put off, while the crab says something else", async () => {
    await desktop();
    page("listening");
    await pass(1_000);
    tap();
    const own = bubble();
    expect(own).not.toBe("");
    await pass(2_000);
    expect(bubble()).toBe(own);
    await pass(60_000);
    expect(bubble()).toBe("");
  });

  it("its end leaves a newer message of the crab alone", async () => {
    await desktop();
    page("listening");
    await pass(3_000);
    expect(bubble()).toBe(LINE);
    tap();
    const own = bubble();
    expect(own).not.toBe(LINE);
    page("off");
    expect(bubble()).toBe(own);
    await pass(2_500);
    expect(bubble()).toBe(own);
    await pass(1_000);
    expect(bubble()).toBe("");
  });

  it("is skipped while the crab's menu is open, and does not come out when it closes", async () => {
    await desktop();
    page("listening");
    fireEvent.contextMenu(crab());
    await pass(2_500);
    expect(document.querySelector("[data-testid=mascot-context-menu]")).toBeTruthy();
    fireEvent.click(document.querySelector("[data-testid=mascot-context-menu]")!);
    expect(document.querySelector("[data-testid=mascot-context-menu]")).toBeNull();
    expect(bubble()).toBe("");
  });

  it("is skipped while the crab sleeps", async () => {
    const { getByTestId } = await desktop();
    fireEvent.contextMenu(crab());
    fireEvent.click(getByTestId("mascot-context-menu").querySelector("button")!);
    // The line it nods off with.
    await pass(4_500);
    expect(bubble()).toBe("");
    page("listening");
    await pass(3_000);
    expect(bubble()).toBe("");
  });

  it("is skipped beside the open chat, and goes when the chat opens", async () => {
    const { rerender } = await desktop({ frozen: true });
    page("listening");
    await pass(3_000);
    expect(bubble()).toBe("");
    rerender(<Mascot frozen={false} />);
    page("off");
    page("listening");
    await pass(3_000);
    expect(bubble()).toBe(LINE);
    rerender(<Mascot frozen />);
    expect(bubble()).toBe("");
  });

  it.each([["bg", "Слуша за „Hey Mycroft“"], ["ja", "「Hey Mycroft」を待っています"], ["zh", "正在等待“Hey Mycroft”"]] as const)("is said in %s, past the crab's language check", async (language, line) => {
    locale = language;
    await desktop();
    page("listening");
    await pass(3_000);
    expect(bubble()).toBe(line);
  });
});
