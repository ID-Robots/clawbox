import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { act } from "@testing-library/react";
import { render } from "@/tests/helpers/test-utils";
import ChromeWindow from "@/components/ChromeWindow";
import { StateMark } from "@/components/kit";
import { flatIcon, FLAT_APP_IDS, TILES } from "@/components/desk/styles/classic/tile";
import { keepDress, keptDress, readAsk } from "@/lib/holiday-demo/protocol";
import { setDesktopStylePack } from "@/lib/desktop-style";
import { earthTile, EARTH } from "@/lib/quiet-look";

// TASK-3907: the new look opens first and dark, light can be chosen and stays, and both can be read.

describe("how the demo opens", () => {
  it("opens the new look, dark, on the box's own picture; what was chosen last stays, and an address says more than either", () => {
    const bare = () => readAsk(new URLSearchParams(""), keptDress());
    window.localStorage.clear();
    expect(bare()).toEqual({ look: "classic", theme: "dark", wall: "current", scene: null, run: "0" });
    keepDress({ look: "classic", theme: "light", wall: "calm" });
    expect(bare()).toMatchObject({ look: "classic", theme: "light", wall: "calm" });
    expect(readAsk(new URLSearchParams("theme=dark"), keptDress())).toMatchObject({ look: "classic", theme: "dark", wall: "calm" });
    keepDress({ look: "current", theme: "dark", wall: "current" });
    expect(bare()).toMatchObject({ look: "current", theme: "dark" });
    // Jewel is reached by its address, never by habit; and nonsense in the store is nothing.
    keepDress({ look: "jewel", theme: "dark", wall: "current" });
    expect(bare().look).toBe("classic");
    window.localStorage.setItem("clawbox.holidayDemo.dress", "{");
    expect(bare()).toMatchObject({ look: "classic", theme: "dark", wall: "current" });
  });

  it("keeps the choice in the browser on a phone too, where the pretend box has put its own store over the page's", () => {
    const own = window.localStorage, was = Object.getOwnPropertyDescriptor(window, "localStorage");
    own.clear();
    const kept = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, writable: true, value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } } });
    try {
      keepDress({ look: "classic", theme: "light", wall: "current" });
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

  it("nothing in it is blue, purple or pink", () => {
    const cold = Object.entries(set).flatMap(([name, value]) => [...value.matchAll(/#[0-9a-f]{6}|rgba\([^)]+\)/gi)].map((m) => [name, m[0]] as const)).filter(([, value]) => {
      const [r, g, b] = paint(value.replace(/,\s*[\d.]+\)$/, ", 1)"), [0, 0, 0]);
      return b > Math.min(r, g) + 6;
    });
    expect(cold).toEqual([]);
  });
});

describe("the flat icons", () => {
  it("are one family: the same box, one line's weight, one plain earth colour each", () => {
    for (const id of FLAT_APP_IDS) {
      const { container, unmount } = render(<>{flatIcon(id)}</>);
      const tile = container.querySelector<HTMLElement>(".desk-app-flat")!;
      expect(Object.keys(TILES), id).toContain(tile.dataset.tile);
      expect(tile.querySelector("svg")!.getAttribute("viewBox"), id).toBe("0 0 56 56");
      expect(tile.style.background, id).not.toMatch(/gradient/);
      expect(tile.style.boxShadow, id).toBe("");
      const lines = new Set([...tile.querySelectorAll(":scope > svg > .sym > path[stroke], .crab > path[stroke]")].map((line) => line.getAttribute("stroke-width")));
      expect([...lines].filter((width) => width !== "3"), id).toEqual([]);
      unmount();
    }
  });

  it("carry their sign, and an app's first letter, at 4.5 or better", () => {
    const low = Object.entries(TILES).map(([name, tile]) => [name, contrast(paint(tile, [0, 0, 0]), paint(["sand", "paper"].includes(name) ? "#2b2620" : "#fbf6ea", [0, 0, 0]))] as const).filter(([, has]) => has < 4.5);
    expect(low).toEqual([]);
  });

  it("gives an installed app's own colour an earth tone, and purple, pink and blue none of theirs", () => {
    expect(earthTile("#8b5cf6")).toBe(EARTH.olive);
    expect(earthTile("#ec4899")).toBe(EARTH.brick);
    expect(earthTile("#3b82f6")).toBe(EARTH.graphite);
    expect(earthTile("#22c55e")).toBe(EARTH.moss);
    expect(earthTile("#6b7280")).toBe(EARTH.graphite);
    expect(earthTile("#0af")).toBe(EARTH.teal);
    expect(earthTile("#22c55eff")).toBe(EARTH.moss);
    expect(earthTile("#0aff")).toBe(EARTH.teal);
    expect(earthTile("rebeccapurple")).toBe(EARTH.graphite);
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
  it("is light on its dark disc in both themes, 4.5 or better", () => {
    const css = readFileSync("src/components/desk/styles/classic/colours.css", "utf-8");
    const ink = /\[data-desk-part="shelf"\] \[style\*="--q-person"\], \[data-desk-part="tray"\] \[style\*="--q-person"\] \{ color: (#[0-9a-f]{6});/.exec(css)?.[1];
    const discs = [...css.matchAll(/--q-person: (#[0-9a-f]{6})/g)].map((found) => found[1]);
    expect(discs).toHaveLength(2);
    for (const disc of discs) expect(contrast(paint(ink ?? "", [0, 0, 0]), paint(disc, [0, 0, 0]))).toBeGreaterThanOrEqual(4.5);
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
