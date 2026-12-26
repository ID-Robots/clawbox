import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { act } from "@testing-library/react";
import { render } from "@/tests/helpers/test-utils";
import ChromeWindow from "@/components/ChromeWindow";
import { StateMark } from "@/components/kit";
import { deskStyleIcon } from "@/components/desk/pack";
import { keepDress, keptDress, readAsk } from "@/lib/holiday-demo/protocol";
import { setDesktopStylePack } from "@/lib/desktop-style";
import { apps } from "@/lib/desktop-apps";

// TASK-3907: the new look opens first and dark, light can be chosen and stays, and both can be read.

describe("how the demo opens", () => {
  it("opens the new look, dark; what was chosen last stays, and an address says more than either", () => {
    const bare = () => readAsk(new URLSearchParams(""), keptDress());
    window.localStorage.clear();
    expect(bare()).toEqual({ look: "classic", theme: "dark", scene: null, run: "0" });
    keepDress({ look: "classic", theme: "light" });
    expect(bare()).toMatchObject({ look: "classic", theme: "light" });
    expect(readAsk(new URLSearchParams("theme=dark"), keptDress())).toMatchObject({ look: "classic", theme: "dark" });
    keepDress({ look: "current", theme: "dark" });
    expect(bare()).toMatchObject({ look: "current", theme: "dark" });
    // Jewel is reached by its address, never by habit; and nonsense in the store is nothing.
    keepDress({ look: "jewel", theme: "dark" });
    expect(bare().look).toBe("classic");
    window.localStorage.setItem("clawbox.holidayDemo.dress", "{");
    expect(bare()).toMatchObject({ look: "classic", theme: "dark" });
  });

  it("keeps the choice in the browser on a phone too, where the pretend box has put its own store over the page's", () => {
    const own = window.localStorage, was = Object.getOwnPropertyDescriptor(window, "localStorage");
    own.clear();
    const kept = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, writable: true, value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } } });
    try {
      keepDress({ look: "classic", theme: "light" });
      expect(kept.size).toBe(0);
    } finally {
      if (was) Object.defineProperty(window, "localStorage", was);
      else delete (window as { localStorage?: Storage }).localStorage;
    }
    expect(window.localStorage).toBe(own);
    expect(own.getItem("clawbox.holidayDemo.dress")).toContain('"theme":"light"');
    expect(readAsk(new URLSearchParams(""), keptDress())).toMatchObject({ look: "classic", theme: "light" });
    own.clear();
  });
});

type Rgb = [number, number, number];
const CSS = readFileSync("src/components/kit/classic.css", "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
const [darkRules, lightRules] = CSS.split('html[data-desk-colours="classic"][data-desk-theme="light"] .k {');
const valuesOf = (css: string) => Object.fromEntries([...css.matchAll(/(--k-[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const DARK = valuesOf(darkRules);
const SETS = { dark: DARK, light: { ...DARK, ...valuesOf(lightRules) } };
function paint(value: string, under: Rgb): Rgb {
  const hex = /^#([0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex) return [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16)) as Rgb;
  const [r, g, b, a] = /^rgba\(([^)]+)\)$/.exec(value)![1].split(",").map(Number);
  return [r, g, b].map((c, i) => c * a + under[i] * (1 - a)) as Rgb;
}
const light = (c: Rgb) => c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: Rgb, b: Rgb) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

describe.each(Object.entries(SETS))("the new look's colours, %s", (_theme, set) => {
  const at = (name: string, under: Rgb = [0, 0, 0]) => paint(set[name], under);

  it("every word reads at 4.5 or better on every ground it stands on", () => {
    const low: string[] = [];
    for (const ground of ["--k-solid", "--k-side", "--k-plate", "--k-raise", "--k-pop", "--k-well", "--k-key", "--k-key-over", "--k-chosen"]) {
      for (const ink of ["--k-ink", "--k-ink-2", "--k-ink-3", "--k-blue", "--k-good", "--k-warn", "--k-bad"]) {
        // The quietest ink is a second line's: never on a chosen row or a pressed key.
        if (ink === "--k-ink-3" && ["--k-chosen", "--k-key-over"].includes(ground)) continue;
        const has = contrast(at(ink), at(ground));
        if (has < 4.5) low.push(`${ink} on ${ground}: ${has.toFixed(2)}`);
      }
    }
    for (const [ink, ground] of [["--k-main-ink", "--k-main"], ["--k-main-ink", "--k-main-over"], ["--k-ruby-ink", "--k-ruby"], ["--k-ruby-ink", "--k-ruby-over"], ["--k-chosen-ink", "--k-chosen"]]) {
      const has = contrast(at(ink), at(ground));
      if (has < 4.5) low.push(`${ink} on ${ground}: ${has.toFixed(2)}`);
    }
    // A state's word on its own wash, and a tag's on its tag, over a plate.
    for (const [ink, wash] of [["--k-good", "--k-good-wash"], ["--k-warn", "--k-warn-wash"], ["--k-bad", "--k-bad-wash"], ["--k-tag-ink", "--k-tag"]]) {
      const has = contrast(at(ink), at(wash, at("--k-plate")));
      if (has < 4.5) low.push(`${ink} on ${wash}: ${has.toFixed(2)}`);
    }
    expect(low).toEqual([]);
  });

  it("its surfaces are slate, white or grey: none is warm", () => {
    const warm = ["--k-solid", "--k-side", "--k-plate", "--k-raise", "--k-pop", "--k-well", "--k-key", "--k-key-over", "--k-chosen", "--k-drawn", "--k-picture"].filter((name) => { const [r, , b] = at(name); return r > b; });
    expect(warm).toEqual([]);
  });

  it("is plain: no gradient, and no light along an edge", () => {
    // A slider's track is painted as a picture, so its one colour is written as a gradient from itself to itself.
    const shiny = Object.entries(set).filter(([name, value]) => (/gradient/.test(value) && !/^linear-gradient\((#[0-9a-f]{6}), \1\)$/.test(value)) || /inset 0 1px/.test(value) || (name === "--k-top" && value !== "transparent"));
    expect(shiny).toEqual([]);
  });
});

describe("the icons", () => {
  it("are the desktop's own: the new look draws none in their place", () => {
    for (const app of apps) expect(deskStyleIcon("classic", app.id), app.id).toBeNull();
  });
});

describe("a state beside a heading", () => {
  it("is a mark only when something needs the owner or is under way, and never a stone", () => {
    const mark = (tone?: "good" | "warn" | "bad" | "busy" | "none") => { const { container, unmount } = render(<StateMark tone={tone} />); const html = container.innerHTML; unmount(); return html; };
    expect(mark()).toBe("");
    expect(mark("good")).toBe("");
    expect(mark("none")).toBe("");
    for (const tone of ["warn", "bad", "busy"] as const) { expect(mark(tone)).toContain(`data-tone="${tone}"`); expect(mark(tone)).not.toMatch(/<svg|gem/i); }
  });
});

describe("a person's initial on the taskbar and in the tray", () => {
  it("reads at 4.5 or better on the owner's orange disc and on anyone else's", () => {
    const css = readFileSync("src/components/desk/styles/classic/colours.css", "utf-8");
    const discs = [...css.matchAll(/--q-person: (#[0-9a-f]{6}); color: (#[0-9a-f]{6})/g)];
    expect(discs).toHaveLength(2);
    for (const [, disc, ink] of discs) expect(contrast(paint(ink, [0, 0, 0]), paint(disc, [0, 0, 0]))).toBeGreaterThanOrEqual(4.5);
  });
});

describe("the look changed under an open window", () => {
  it("paints the frame again both ways, though nothing else about the window changed", () => {
    const noop = () => undefined;
    const { container, unmount } = render(<ChromeWindow title="Files" appId="files" windowId="files-1" isActive zIndex={100} onClose={noop} onFocus={noop} onMinimize={noop}><div>body</div></ChromeWindow>);
    const painted = () => container.innerHTML;
    const today = painted();
    act(() => setDesktopStylePack({ style: "classic", theme: "dark", appIcon: () => null, glyph: () => null, openMenu: () => noop }));
    expect(painted()).not.toBe(today);
    expect(painted()).not.toContain("gradient");
    act(() => setDesktopStylePack(null));
    expect(painted()).toBe(today);
    unmount();
  });
});
