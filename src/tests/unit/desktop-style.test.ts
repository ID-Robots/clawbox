import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APP_GLYPHS, apps } from "@/lib/desktop-apps";
import { DESKTOP_STYLE_IDS, parseDesktopStyle } from "@/lib/desktop-style";
import { DESK_APP_IDS } from "@/components/desk/app-icons";
import { DESK_GLYPH_NAMES } from "@/components/desk/glyphs";
import { deskStyleGlyph as deskGlyph, deskStyleIcon as deskAppIcon } from "@/components/desk/pack";
import { spatialNext, typeAheadIndex, wrapIndex } from "@/components/desk/menu-keys";
import { fileIcon } from "@/components/file-icons";

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf8");

describe("the desktop style flag", () => {
  it("reads a direction and its theme, and nothing else", () => {
    expect(parseDesktopStyle("keycap")).toEqual({ style: "keycap", theme: "dark" });
    expect(parseDesktopStyle("drafting-light")).toEqual({ style: "drafting", theme: "light" });
    for (const other of [undefined, null, "", "current", "keycap-blue", "Keycap", "__proto__"]) expect(parseDesktopStyle(other)).toBeNull();
  });
});

describe("every direction draws the whole set", () => {
  // Classic keeps the desktop's own icons (new-look-first.test.tsx).
  it.each(DESKTOP_STYLE_IDS.filter((id) => id !== "classic"))("%s has every built-in app", (style) => {
    for (const app of apps) expect(deskAppIcon(style, app.id), app.id).not.toBeNull();
    for (const id of DESK_APP_IDS) expect(deskAppIcon(style, id), id).not.toBeNull();
    expect(deskAppIcon(style, "no-such-app")).toBeNull();
    expect(deskAppIcon(style, "constructor")).toBeNull();
  });

  it.each(DESKTOP_STYLE_IDS)("%s has every glyph the shell and the Files types name", (style) => {
    const shell = ["src/app/page.tsx", ...["ChromeShelf", "ChromeLauncher", "ChromeWindow", "SystemTray", "PublicAppLink", "ToastHost", "BackgroundTaskProgress", "TerminalApp", "TerminalTabs", "FilesApp"].map((c) => `src/components/${c}.tsx`)];
    const names = new Set<string>(["battery_0_bar", "battery_3_bar", "battery_6_bar", "battery_full", "battery_charging_full"]);
    for (const file of shell) {
      const source = read(file);
      for (const m of source.matchAll(/<DeskGlyph(?: name="([a-z_]+)")?>([\s\S]*?)<\/DeskGlyph>/g)) {
        const text = m[1] ?? />([a-z_]+)<\/span>/.exec(m[2])?.[1];
        if (text) names.add(text);
      }
    }
    for (const name of ["a.pdf", "a.docx", "a.xlsx", "a.pptx", "a.md", "a.png", "a.mp4", "a.mp3", "a.zip", "a.ts", "a.json", "a.yaml", "a.sh", "a"]) names.add(fileIcon(name, "file").icon);
    names.add(fileIcon("a", "directory").icon);
    expect(names.size).toBeGreaterThan(40);
    for (const name of names) {
      expect(deskGlyph(style, name, 16), `${name} at 16`).not.toBeNull();
      expect(deskGlyph(style, name, 36), `${name} at 36`).not.toBeNull();
    }
    for (const name of DESK_GLYPH_NAMES) expect(deskGlyph(style, name, 18), name).not.toBeNull();
    expect(deskGlyph(style, "no_such_glyph", 16)).toBeNull();
    expect(Object.keys(APP_GLYPHS).length).toBeGreaterThan(0);
  });
});

describe("the stylesheet", () => {
  it("matches nothing until a direction is on", () => {
    const css = read("src/components/desk/desk.css").replace(/\/\*[\s\S]*?\*\//g, "").replace(/@(?:font-face|keyframes [\w-]+)\s*\{(?:[^{}]|\{[^{}]*\})*\}/g, "");
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter((s) => !s.startsWith("@"));
    expect(selectors.length).toBeGreaterThan(150);
    // The rest are classes only a direction's own drawings wear.
    for (const s of selectors) expect(s, s).toMatch(/html\[data-desk|^\.(?:dg-|desk-app)/);
  });

  it("puts no blur and no endless animation on the desktop", () => {
    const css = read("src/components/desk/desk.css");
    expect(css).not.toMatch(/infinite/);
    expect(css.replace(/backdrop-filter: none/g, "")).not.toMatch(/backdrop-filter:/);
  });
});

describe("menu keys", () => {
  it("walks round the ends", () => {
    expect(wrapIndex(-1, 1, 4)).toBe(0);
    expect(wrapIndex(-1, -1, 4)).toBe(3);
    expect(wrapIndex(3, 1, 4)).toBe(0);
    expect(wrapIndex(0, -1, 4)).toBe(3);
    expect(wrapIndex(0, 1, 0)).toBe(-1);
  });

  it("finds what was typed, and walks a repeated letter", () => {
    const labels = ["App Store", "Terminal", "Settings", "Select all", "Refresh"];
    expect(typeAheadIndex(labels, "s", -1)).toBe(2);
    expect(typeAheadIndex(labels, "s", 2)).toBe(3);
    expect(typeAheadIndex(labels, "ss", 3)).toBe(2);
    expect(typeAheadIndex(labels, "sel", 2)).toBe(3);
    expect(typeAheadIndex(labels, "x", 0)).toBe(-1);
  });

  it("moves to the nearest icon that way, its own row first", () => {
    const at = (col: number, row: number) => ({ left: col * 100, top: row * 110, width: 80, height: 100 });
    const boxes = [at(0, 0), at(1, 0), at(0, 1), at(1, 1), at(2, 1)];
    expect(spatialNext(at(0, 0), boxes, "ArrowRight")).toBe(1);
    expect(spatialNext(at(0, 0), boxes, "ArrowDown")).toBe(2);
    expect(spatialNext(at(1, 1), boxes, "ArrowUp")).toBe(1);
    expect(spatialNext(at(0, 0), boxes, "ArrowLeft")).toBe(-1);
  });
});
