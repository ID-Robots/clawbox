import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { render } from "@/tests/helpers/test-utils";
import { StateMark } from "@/components/kit";
import { deskStyleIcon } from "@/components/desk/pack";
import { apps } from "@/lib/desktop-apps";

// TASK-3907: the new look, dark and white: both can be read, and both are plain.

type Rgb = [number, number, number];
const CSS = readFileSync("src/components/kit/classic.css", "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
const [darkRules, lightRules] = CSS.split('html[data-desk-colours="classic"][data-desk-theme="light"] .k {');
const valuesOf = (css: string, kind = "k") => Object.fromEntries([...css.matchAll(new RegExp(`(--${kind}-[\\w-]+):\\s*([^;]+);`, "g"))].map((m) => [m[1], m[2].trim()]));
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

describe("the dark chat of the new look", () => {
  const css = readFileSync("src/components/desk/styles/classic/colours.css", "utf-8");
  const rule = /:not\(\[data-desk-theme="light"\]\) \.chat-surface \{([^}]+)\}/.exec(css)![1];
  // Its second and third ink are mixed from the desk's (desk.css): never fainter than the desk's third.
  const quiet = /--dk-ink-3: (#[0-9a-f]{6})/.exec(readFileSync("src/components/desk/styles/classic/style.css", "utf-8"))![1];
  const set = { ...valuesOf(readFileSync("src/app/chat.css", "utf-8").split("}")[0], "chat"), "--chat-ink-2": quiet, "--chat-ink-3": quiet, ...valuesOf(rule, "chat") };
  const at = (name: string, under: Rgb = [0, 0, 0]) => paint(set[name], under);

  it("stands on near-black, not on the desk's slate", () => {
    expect(at("--chat-ground")).toEqual([0x0d, 0x11, 0x17]);
    const slate = ["--chat-ground", "--chat-bar", "--chat-raised", "--chat-raised-2", "--chat-well", "--chat-user"].filter((name) => { const [r, , b] = at(name); return b - r > 10 || b > 0x28; });
    expect(slate).toEqual([]);
  });

  it("reads at 4.5 or better, the faintest ink and a filled button included", () => {
    const low: string[] = [];
    for (const ground of ["--chat-ground", "--chat-bar", "--chat-raised", "--chat-raised-2"]) {
      for (const fill of ["--chat-fill-1", "--chat-fill-2", "--chat-accent-wash", "--chat-accent-tint"]) {
        for (const ink of ["--chat-ink", "--chat-ink-2", "--chat-ink-3", "--chat-ink-4", "--chat-accent-ink"]) {
          const has = contrast(at(ink), at(fill, at(ground)));
          if (has < 4.5) low.push(`${ink} on ${fill} over ${ground}: ${has.toFixed(2)}`);
        }
      }
    }
    if (contrast(at("--chat-user-ink"), at("--chat-user")) < 4.5) low.push("--chat-user-ink");
    expect(low).toEqual([]);
  });
});

describe("the bottom bar", () => {
  const css = readFileSync("src/components/desk/styles/classic/style.css", "utf-8");
  const [dark, light] = css.split('html[data-desk="classic"][data-desk-theme="light"]:root {');
  const fills = (part: string) => [...part.matchAll(/--now-shelf: (rgba\([^)]+\))/g)].map((m) => m[1]);
  const alpha = (fill: string) => Number(fill.split(",")[3].replace(")", ""));

  it.each([["dark", dark, "rgba(17, 24, 39, 0.8)"], ["light", light, "rgba(245, 246, 248, 0.8)"]])("lets the wallpaper through on the desktop and hardly on a phone, %s", (_theme, part, fill) => {
    expect(fills(part)[0]).toBe(fill);
    expect(fills(part)).toHaveLength(2);
    expect(alpha(fills(part)[1])).toBeGreaterThanOrEqual(0.93);
  });

  it.each([["dark", dark], ["light", light]])("reads at 4.5 or better over the darkest and the lightest wallpaper, %s", (_theme, part) => {
    for (const wall of [[0, 0, 0], [255, 255, 255]] as Rgb[]) {
      for (const ink of ["ink", "ink-2"]) {
        const value = new RegExp(`--dk-${ink}: (#[0-9a-f]{6})`).exec(part)![1];
        expect(contrast(paint(value, wall), paint(fills(part)[0], wall)), `${ink} on ${wall}`).toBeGreaterThanOrEqual(4.5);
      }
    }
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
