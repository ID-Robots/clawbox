import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { render } from "@/tests/helpers/test-utils";
import { StateMark } from "@/components/kit";

// TASK-3907: the new look, dark and white: both can be read, and both are plain.

type Rgb = [number, number, number];
const [darkRules, lightRules] = readFileSync("src/components/kit/kit.css", "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").split('html[data-desk-theme="light"] .k {');
const valuesOf = (css: string, kind = "k"): Record<string, string> => Object.fromEntries([...css.matchAll(new RegExp(`(--${kind}-[\\w-]+):\\s*([^;]+);`, "g"))].map((m) => [m[1], m[2].trim()]));
const DARK = valuesOf(darkRules);
const SETS = { dark: DARK, light: { ...DARK, ...valuesOf(lightRules) } };
function paint(value: string, under: Rgb): Rgb {
  const name = /^var\((--dark-[\w-]+)\)$/.exec(value)?.[1];
  if (name) return paint(DARK_SURFACES[name], under);
  const mix = /^color-mix\(in srgb, (#[0-9a-f]{6}) (\d+)%, (.+?)\)$/.exec(value);
  if (mix) { const [a, b, part] = [paint(mix[1], under), paint(`${mix[3]}${mix[3].includes("(") && !mix[3].endsWith(")") ? ")" : ""}`, under), Number(mix[2]) / 100]; return a.map((c, i) => c * part + b[i] * (1 - part)) as Rgb; }
  const hex = /^#([0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex) return [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16)) as Rgb;
  const [r, g, b, a] = /^rgba\(([^)]+)\)$/.exec(value)![1].split(",").map(Number);
  return [r, g, b].map((c, i) => c * a + under[i] * (1 - a)) as Rgb;
}
// The dark theme's surfaces are written once (desk/colours.css) and read by name everywhere else.
const surfaces = readFileSync("src/components/desk/colours.css", "utf-8");
const DARK_SURFACES = valuesOf(/:root \{([^}]+)\}/.exec(surfaces)![1], "dark");
const light = (c: Rgb) => c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: Rgb, b: Rgb) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

describe.each(Object.entries(SETS))("the new look's colours, %s", (_theme, set) => {
  const at = (name: string, under: Rgb = [0, 0, 0]) => paint(set[name], under);

  it("every word reads at 4.5 or better on every ground it stands on", () => {
    const low: string[] = [];
    for (const ground of ["--k-solid", "--k-side", "--k-plate", "--k-pop", "--k-well", "--k-key", "--k-key-over", "--k-chosen"]) {
      for (const ink of ["--k-ink", "--k-ink-2", "--k-ink-3", "--k-blue", "--k-good", "--k-warn", "--k-bad"]) {
        // The quietest ink is a second line's: never on a chosen row or a pressed key.
        if (ink === "--k-ink-3" && ["--k-chosen", "--k-key-over"].includes(ground)) continue;
        const has = contrast(at(ink), at(ground));
        if (has < 4.5) low.push(`${ink} on ${ground}: ${has.toFixed(2)}`);
      }
    }
    for (const [ink, ground] of [["--k-ruby-ink", "--k-ruby"], ["--k-ruby-ink", "--k-ruby-over"], ["--k-chosen-ink", "--k-chosen"]]) {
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

  it("its surfaces are near-black, white or grey: none is warm", () => {
    const warm = ["--k-solid", "--k-side", "--k-plate", "--k-pop", "--k-well", "--k-key", "--k-key-over", "--k-chosen", "--k-drawn", "--k-picture"].filter((name) => { const [r, , b] = at(name); return r > b; });
    expect(warm).toEqual([]);
  });

  it("is plain: no gradient, and no light along an edge", () => {
    // A slider's track is painted as a picture, so its one colour is written as a gradient from itself to itself.
    const shiny = Object.entries(set).filter(([name, value]) => (/gradient/.test(value) && !/^linear-gradient\((#[0-9a-f]{6}), \1\)$/.test(value)) || /inset 0 1px/.test(value));
    expect(shiny).toEqual([]);
  });
});

describe("the dark theme's surfaces (TASK-4052)", () => {
  it("are the ground of Deep Space too, the desktop with no picture; light and the shipped look keep today's", () => {
    const deep = readFileSync("src/lib/builtin-wallpapers.ts", "utf-8").match(/gradient: "bg-gradient-to-br ([^"]+)"/)![1];
    expect(deep).toBe("from-[var(--q-space,#0a0f1a)] via-[var(--q-space,#111827)] to-[var(--q-space,#1a1f2e)]");
    expect(surfaces.match(/--q-space:/g)).toHaveLength(1);
    expect(/html\[data-desk\]:not\(\[data-desk-theme="light"\]\) \{([^}]+)\}/.exec(surfaces)![1]).toContain("--q-space: var(--dark-ground);");
  });

  it("are the dark chat's near-black, and no slate is left where slate was", () => {
    expect(DARK_SURFACES).toMatchObject({ "--dark-ground": "#0d1117", "--dark-bar": "#0a0e12", "--dark-raised": "#181c20", "--dark-raised-2": "#1e2227", "--dark-well": "#070a0e", "--dark-line": "rgba(255, 255, 255, 0.06)", "--dark-line-2": "rgba(255, 255, 255, 0.12)" });
    // The surfaces and lines it stood on before, wherever they were written.
    const slate = /#(?:131c2b|1b2536|1f2a3c|0d1420|0f1725|2a374a|344359|2c3a4f|35445a|0b111c|2f3d52|172030)\b|rgba\((?:148, 163, 184|17, 24, 39, 0\.(?:8|93)\b)|rgba\(19, 28, 43/g;
    for (const file of ["desk/colours.css", "desk/theme.css", "kit/kit.css", "../lib/window-chrome.ts", "../lib/terminal-settings.ts", "../../vault/src/ui/app.css", "ChromeShelf.tsx", "../lib/theme.ts", "../app/layout.tsx"]) {
      expect(readFileSync(`src/components/${file}`, "utf-8").match(slate), file).toBeNull();
    }
  });
});

describe("what stands on orange", () => {
  it("is white in both themes: the kit, the chat, the setup and sign-in, the desk's notices and the Vault", () => {
    const chat = readFileSync("src/app/chat.css", "utf-8");
    expect([SETS.dark["--k-main-ink"], SETS.light["--k-main-ink"]]).toEqual(["#ffffff", "#ffffff"]);
    expect([...chat.matchAll(/--chat-on-accent: ([^;]+);/g)].map((m) => m[1])).toEqual(["#ffffff"]);
    expect([...surfaces.matchAll(/--q-on-main: ([^;]+);/g)].map((m) => m[1])).toEqual(["#ffffff"]);
    expect(/\.btn-gradient:hover \{[^}]*?\bcolor: ([^;]+);/.exec(surfaces)![1]).toBe("#ffffff");
    expect(/\.text-white:is\(\.from-orange-500, \.bg-orange-500,.*\{ color: ([^;]+); \}/.exec(surfaces)![1]).toBe("#ffffff");
    expect(/button\[class\*="bg-orange-500"\] \{ background: #f97316; color: ([^;]+);/.exec(readFileSync("src/components/desk/desk.css", "utf-8"))![1]).toBe("#ffffff");
    expect([...readFileSync("vault/src/ui/app.css", "utf-8").matchAll(/--on-accent: ([^;]+);/g)].map((m) => m[1])).toEqual(["#ffffff"]);
  });
});

describe("the dark chat of the new look", () => {
  const css = readFileSync("src/components/desk/colours.css", "utf-8");
  const rule = /:not\(\[data-desk-theme="light"\]\) \.chat-surface \{([^}]+)\}/.exec(css)![1];
  // Its second and third ink are mixed from the desk's (desk.css): never fainter than the desk's third.
  const quiet = /--dk-ink-3: (#[0-9a-f]{6})/.exec(readFileSync("src/components/desk/theme.css", "utf-8"))![1];
  const set: Record<string, string> = { ...valuesOf(readFileSync("src/app/chat.css", "utf-8").split("}")[0], "chat"), "--chat-ink-2": quiet, "--chat-ink-3": quiet, ...valuesOf(rule, "chat") };
  const at = (name: string, under: Rgb = [0, 0, 0]) => paint(set[name], under);

  it("stands on near-black", () => {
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

describe("the chat's sign of work (TASK-4052)", () => {
  const css = readFileSync("src/app/chat.css", "utf-8");
  const colours = (rule: string) => ["rest", "light"].map((name) => new RegExp(`--shimmer-${name}: (#[0-9a-f]{6})`).exec(rule)![1]);
  const [dark, white] = [/\.chat-shimmer \{([^}]+)\}/, /="light"\] \.chat-shimmer \{([^}]+)\}/].map((find) => colours(find.exec(css)![1]));

  it.each([["dark", dark, "--dark-ground"], ["light", white, null]] as const)("every letter of the shimmer reads at 4.5 or better, at rest and in the band, %s", (_theme, pair, ground) => {
    for (const colour of pair) expect(contrast(paint(colour, [0, 0, 0]), ground ? paint(DARK_SURFACES[ground], [0, 0, 0]) : [255, 255, 255]), colour).toBeGreaterThanOrEqual(4.5);
    expect(pair[0]).not.toBe(pair[1]);
  });

  it("stands still under reduced motion, the words in the line's own colour", () => {
    const moving = [...css.matchAll(/@media \(prefers-reduced-motion: no-preference\)[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g)].map((m) => m[0]).join("\n");
    expect(moving).toMatch(/\.chat-spinner \{ animation: spin 0\.8s linear infinite; \}/);
    expect(moving).toMatch(/animation: chat-shimmer 2s linear infinite;/);
    const rest = [...css.matchAll(/@media \(prefers-reduced-motion: no-preference\)[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g)].reduce((left, m) => left.replace(m[0], ""), css);
    expect(rest).not.toMatch(/\.chat-shimmer|chat-spinner[^}]*animation/);
    expect(css).not.toMatch(/chat-mark|chat-jaw/);
  });
});

describe("the bottom bar", () => {
  const css = readFileSync("src/components/desk/theme.css", "utf-8");
  const [dark, light] = css.split('html[data-desk="classic"][data-desk-theme="light"]:root {');
  const fills = (part: string) => [...part.matchAll(/--now-shelf: (rgba\([^)]+\))/g)].map((m) => m[1]);
  const alpha = (fill: string) => Number(fill.split(",")[3].replace(")", ""));

  it.each([["dark", dark, "rgba(10, 14, 18, 0.8)"], ["light", light, "rgba(245, 246, 248, 0.8)"]])("lets the wallpaper through on the desktop and hardly on a phone, %s", (_theme, part, fill) => {
    expect(fills(part)[0]).toBe(fill);
    expect(fills(part)).toHaveLength(2);
    expect(alpha(fills(part)[1])).toBeGreaterThanOrEqual(0.93);
  });

  it.each([["dark", dark], ["light", light]])("is see-through as the phone's dock, and its clock and signs still read over any wallpaper, %s", (_theme, part) => {
    const fill = /--now-dock: (rgba\([^)]+\))/.exec(part)![1];
    expect(alpha(fill)).toBeLessThan(0.8);
    for (const wall of [[0, 0, 0], [255, 255, 255]] as Rgb[]) {
      for (const [ink, least] of [["ink", 4.5], ["ink-2", 3]] as const) {
        const value = new RegExp(`--dk-${ink}: (#[0-9a-f]{6})`).exec(part)![1];
        expect(contrast(paint(value, wall), paint(fill, wall)), `${ink} on ${wall}`).toBeGreaterThanOrEqual(least);
      }
    }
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
  it("is white on the owner's orange disc, and reads at 4.5 or better on anyone else's", () => {
    const css = readFileSync("src/components/desk/colours.css", "utf-8");
    const discs = [...css.matchAll(/--q-person: (#[0-9a-f]{6}); color: (#[0-9a-f]{6})/g)];
    expect(discs).toHaveLength(2);
    expect(discs.map(([, , ink]) => ink)).toEqual(["#ffffff", "#ffffff"]);
    expect(contrast(paint(discs[1][2], [0, 0, 0]), paint(discs[1][1], [0, 0, 0]))).toBeGreaterThanOrEqual(4.5);
  });
});
